/**
 * QQ 管理服务：访问控制与默认模型的**唯一**写入实现。
 *
 * 为什么单独抽出来：这些能力的入口原来只有控制中心（loopback + 令牌）。QQ Tab 要在
 * 宿主里原生编辑同一批配置，如果两边各写一套，就会出现「两处保存语义不同、热更新路径
 * 不同、修订号检查不一致」的经典分叉。GPT 第 107/108 轮裁定要求：先抽离共享业务服务，
 * 再接新 API，最后切换 UI —— 这个文件就是那层共享服务。
 *
 * 纪律：
 * - 不碰 HTTP（不读 request、不写 response），只回 `{ status, body }`，让两个调用方各自决定怎么发。
 * - 校验不过 **零写入**：修订号过期 409、目录不可用 503、表单非法 400，全部在写文件之前返回。
 * - 写成功后同一入口发布新快照（`apply`），保存与热重载必须得到同一个结果。
 */
import { inReplyWindow, nextAllowedReplyAt } from './qq-reply-window.js'
import { sameEffectiveContactLimits } from './qq-contact-policy.js'
import { inspectSnowlumaDir, snowlumaLaunchSpec } from './snowluma-ops.js'
import { normalizeQqWorkspaceDir } from './qq-workspace-dir.js'
import type { QqSlangManagementPort, SlangEntry } from './qq-slang-types.js'
import type { QqModelCatalog } from './qq-model-types.js'
import {
  QqOverlayConflictError,
  QqOverlayCorruptError,
  QqOverlayValidationError,
  normalizeReplyRule,
  normalizeQqBlocked,
  replyTargetKey,
  type QqOverlaySnapshot,
  type QqReplyRule,
  type QqReplyTarget,
  type QqSettingsOverlay,
  validTimeZone,
} from './qq-settings-overlay.js'

/**
 * 运行时能力的抽象（QQ-UI-2c）。
 *
 * 这些不是配置，而是**有副作用的动作**（连桥接、起停 SnowLuma、改工作区显示名）。
 * 它们也归共享服务管：否则控制中心与原生页会各有一套「先检查再动手」的实现，
 * 迟早出现「一边拒绝、一边照做」。
 */
export interface QqRuntimeBridge {
  connect: (isCurrent: () => boolean) => Promise<void> | void
  disconnect: () => Promise<void> | void
  reconnect: (isCurrent: () => boolean) => Promise<void> | void
  snapshot: () => unknown
  blocked?: () => string | null
  /**
   * 可选：桥接**此刻用于判定**的每对象小时上限。
   *
   * 第 165 轮先只暴露「有没有这个能力」，第 166 轮改成把实际生效的值交出来：
   * 只检查方法存在，会把「桥支持应用上限」误报成「这次修改已生效」。管理入口拿它与
   * 覆盖层逐键比对，相等才算 `applied`；不等就说明保存了但运行时没跟上。
   */
  contactLimitsInEffect?: () => Record<string, number>  /**
   * 第 213 轮：对象此刻实际生效的三档上限。缺该方法 = 无法核对分钟/每日这两档，
   * 页面按「未核验」显示；不能用「保存成功」替代。
   */
  quotaLimitsInEffect?: () => Record<
    string,
    { maxPerHour: number | null; maxPerMinute: number | null; maxPerDay: number | null; unlimited: boolean }
  >
}

export interface QqRuntimeWorkspace {
  snapshot: () => Promise<unknown>
  rename: (title: string, assertOwner: () => void) => Promise<unknown>
  /** UI-6c：写入目录覆盖值（下次启动生效）。缺省时该入口回 503。 */
  setDir?: (dir: string) => Promise<unknown>
  /**
   * UI-6c 第 ② 项：按不透明句柄把某个白名单对象的会话建出来/打开（点一次才建）。
   * 句柄由服务端随机生成、内存里绑定登录账号与对象，页面既不能解码也不能伪造。
   * `created` 说明这次是真建还是已经在账上；缺省时该入口回 503。
   */
  openObject?: (handle: string, assertOwner: () => void) => Promise<{ sessionId: string; created: boolean }>
  /**
   * v29.198：只读读取某个白名单对象的会话历史。与 `openObject` 共用句柄与守卫，
   * 但**永不建会话**——页面点「看历史」不会把 Agent 拉起来。缺省时该入口回 503。
   */
  readHistory?: (handle: string, limit: number) => Promise<unknown>
}

/** 只列服务真正用到的那几个方法，避免把整个 ManagedProcess 搬进来。 */
export interface QqRuntimeProcess {
  start: (spec: { name: string; command: string; args: string[]; cwd: string }) => { ok: boolean; error?: string }
  restart: (spec: { name: string; command: string; args: string[]; cwd: string }, isCurrent: () => boolean) => Promise<{ ok: boolean; error?: string }>
  stop: () => Promise<{ ok: boolean; error?: string }>
}

export interface QqRuntimeSnowluma {
  dir: () => string
  setDir: (dir: string) => void
  manager: QqRuntimeProcess
  openBrowser: (url: string) => void
  /** UI-6c 第 ③ 项：起一个原生目录选择器，返回句柄；缺省时不提供该按钮的可用性。 */
  pickDirStart?: () => { id: string }
  /** 轮询选择结果：pending / done(dir) / cancelled / timeout / failed。 */
  pickDirPoll?: (id: string) => { state: string; dir?: string; error?: string }
  checkUpdate?: () => Promise<{ ok: boolean; latest?: string; url?: string; error?: string }>
}


/**
 * UI-5（第 223 轮③）：词条对象 → 该对象的 QQ 会话 id。
 *
 * 只用于「按会话取剩余预算」这一个只读诊断：拿不到合法对象时返回 null，
 * 页面就显示「剩余未知」，不拿别的会话的样本顶替。
 */
function objectSessionId(objectKey: string, accountId: string): string | null {
  const [kind, id] = objectKey.split(':')
  if (id === undefined || id === '') return null
  if (kind !== 'private' && kind !== 'group') return null
  return `qq-${kind}-${accountId}-${id}`
}

function slangViewShape(entry: SlangEntry): Record<string, unknown> {
  return {
    entryId: entry.entryId,
    term: entry.term,
    aliases: entry.aliases,
    meaning: entry.meaning,
    usage: entry.usage,
    example: entry.example,
    source: entry.source,
    status: entry.status,
    enabled: entry.enabled,
    count: entry.count,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    lastSeenAt: entry.lastSeenAt,
    confirmedAt: entry.confirmedAt,
    confirmedBy: entry.confirmedBy,
  }
}
export interface QqAdminRuntime {
  bridge?: QqRuntimeBridge
  workspace?: QqRuntimeWorkspace
  snowluma?: QqRuntimeSnowluma
  /** 宿主配置 `qq.contacts[].maxPerHour` 的键值表（`private:<id>` → 数），供「继承值」显示。 */
  hostContactLimits?: () => Record<string, number>
  /** UI-5：词库（缺省时词库入口返回 available:false）。 */
  slang?: () => QqSlangManagementPort | null
  /** UI-5（第 223 轮③）：该会话这一轮还剩多少字符可注入；null = 样本未知。 */
  slangRemainingChars?: (sessionId?: string | null) => number | null
  /** UI-5（第 224 轮）：该会话这一轮还剩多少 token；页面只用来显示，不参与判定。 */
  slangRemainingTokens?: (sessionId?: string | null) => number | null
  /** UI-5：当前可信登录账号；缺省或为空时词库入口返回 409。 */
  selfId?: () => string | null
}

/** 管理服务依赖的宿主能力（与控制中心原来是同一组，抽出来供两个入口共用）。 */
export interface QqAdminSettings {
  overlay: QqSettingsOverlay
  /** 宿主插件配置里的 allowFrom（覆盖缺失时兜底）。 */
  hostAccess: () => { owner?: string; extra?: string[] } | undefined
  /** 宿主插件配置里的 provider / model / reasoningEffort。 */
  hostModel: () => { provider?: string; model?: string; reasoningEffort?: string } | undefined
  /** 保存成功后让桥接换用新快照（不重连、不重启）。 */
  apply: (snapshot: QqOverlaySnapshot) => void
  /** 迁移 37：写覆盖文件**之前**先记下「打算怎么变」；记不下来整次变更作废。 */
  prepareAccess?: (access: { owner: string; extra: string[] } | null) => void
  reapplyAccess?: () => { ok: boolean; peers: string[] }
  /** 运行时动作（2c）：桥接、SnowLuma 进程、工作区。缺省时对应入口回 503。 */
  runtime?: QqAdminRuntime
  /** 宿主的模型能力目录；缺省时模型编辑整体不可用。 */
  catalog?: QqModelCatalog
  /**
   * 桥接**实际在用**的那份快照（第 112/8 轮：生效状态必须读它，不许再拿 overlay 算一遍）。
   * 缺省 = 运行时状态无法证明，页面必须显示「未验证」，不能推断为允许。
   */
  appliedSnapshot?: () => QqOverlaySnapshot | null
  /** 桥接当前可信状态（C4 失败关闭契约）；不可信时任何「已生效」判断都不成立。 */
  configTrust?: () => { trusted: boolean; reason?: string | null }
  /** 最近一次应用的结果，用于区分「待应用 / 应用失败」。 */
  applyLog?: () => { at: string; ok: boolean; error?: string } | null
}

/** 与 HTTP 无关的返回：状态码 + 响应体。 */
export interface QqAdminResult {
  status: number
  body: Record<string, unknown>
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 覆盖层的三类错误映射成三个状态码，让页面能分别处理（改表单 / 刷新重提交 / 看文件）。 */
export function mapOverlayError(error: unknown): { status: number; code: string; revision?: number } {
  if (error instanceof Error && error.message === 'E_OWNER_RESULT_EXPIRED') {
    return { status: 403, code: error.message }
  }
  if (error instanceof QqOverlayConflictError) {
    return { status: 409, code: 'revision-conflict', revision: error.actual }
  }
  if (error instanceof QqOverlayCorruptError) {
    // 覆盖文件坏了不能「覆盖掉再重建」：那会把用户还没看见的配置直接抹掉。
    return { status: 500, code: 'overlay-corrupt' }
  }
  if (error instanceof QqOverlayValidationError) {
    return { status: 400, code: 'invalid-input' }
  }
  return { status: 500, code: 'write-failed' }
}

/**
 * 第 167 轮：把「已保存」与「运行时真的按这个值判」分开报。
 *
 * - `endpoint` 没实现：`applied: false` / `bridge-unsupported`（能力缺失）。
 * - 宿主上限缺读回：`applied: null` / `host-readback-missing`（算不出预期值，只能「未核验」）。
 * - 两侧读回都有：按 `overlay[key] ?? host[key]` 的预期值核对，并把桥里多出来的键也算错
 *   （「恢复继承」后桥仍留旧值，必须报 false）。
 */
function contactLimitApplied(
  overlay: Record<string, number>,
  host: Record<string, number> | undefined,
  inEffect: (() => Record<string, number>) | undefined,
): { applied: boolean | null; appliedReason: string | null } {
  if (typeof inEffect !== 'function') return { applied: false, appliedReason: 'bridge-unsupported' }
  if (host === undefined) return { applied: null, appliedReason: 'host-readback-missing' }
  let actual: Record<string, number>
  try {
    actual = inEffect()
  } catch {
    return { applied: null, appliedReason: 'bridge-readback-failed' }
  }
  const same = sameEffectiveContactLimits(overlay, host, actual)
  return { applied: same, appliedReason: same ? null : 'bridge-behind' }
}

function failure(error: unknown): QqAdminResult {
  const mapped = mapOverlayError(error)
  return {
    status: mapped.status,
    body: {
      ok: false,
      error: mapped.code,
      message: errorText(error),
      ...(mapped.revision === undefined ? {} : { revision: mapped.revision }),
    },
  }
}

export class QqAdminService {
  readonly #settings: QqAdminSettings | undefined
  readonly #logger: { warn?: (message: string) => void } | undefined

  readonly #runtime: QqAdminRuntime | undefined

  constructor(
    settings?: QqAdminSettings,
    logger?: { warn?: (message: string) => void },
    runtime?: QqAdminRuntime,
  ) {
    this.#settings = settings
    this.#logger = logger
    this.#runtime = runtime ?? settings?.runtime
  }

  get available(): boolean {
    return this.#settings !== undefined
  }

  withWriteAuthority<T>(isCurrent: () => boolean, operation: () => T): T {
    return this.#settings ? this.#settings.overlay.withWriteAuthority(isCurrent, operation) : operation()
  }

  /**
   * 访问控制组的展示视图。
   *
   * 覆盖文件损坏时**不**退回宿主值假装正常：那样用户会以为当前生效的是宿主配置，
   * 而桥接仍可能持有上一次已验证的快照。这里明确标 `corrupt`，让页面显示红色提示。
   */
  accessView(): QqAdminResult {
    const settings = this.#settings
    if (settings === undefined) return { status: 200, body: { ok: true, available: false } }
    try {
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          corrupt: false,
          overlayFile: settings.overlay.file,
          revision: snapshot.revision,
          hasOverride: snapshot.hasAccessOverride,
          source: snapshot.accessSource,
          owner: snapshot.access.owner,
          extra: snapshot.access.extra,
          // QQ-UI-2d：群白名单也要能原生编辑，视图必须把它带出来（以前只回私聊名单）。
          groups: snapshot.access.groups,
          applyStatus: this.applyStateView().body.status,
        },
      }
    } catch (error) {
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          corrupt: true,
          error: errorText(error),
          overlayFile: settings.overlay.file,
        },
      }
    }
  }

  /**
   * 保存访问控制组。
   *
   * 两阶段顺序（迁移 37）：先记「打算怎么变」，再写覆盖文件。反过来做的话，只要覆盖文件
   * 写成功、后面任何一步失败，磁盘上就留下一份「名单已改、没人记得这次变更没走完」的状态。
   * `groups` 必须一起带过去：覆盖层的 normalize 把「缺省」当空数组，少了这一项，
   * 保存私聊名单就会顺手把白名单群清空。请求里没带 = 保留当前生效值，显式传 [] 才是清空。
   */
  async saveAccess(body: unknown): Promise<QqAdminResult> {
    return this.#writeAccess('save', body)
  }

  async clearAccess(body: unknown): Promise<QqAdminResult> {
    return this.#writeAccess('clear', body)
  }

  /**
   * 显式重新授权（第 121/8 轮）：只清「待重新授权」记录，不改白名单。
   *
   * 单独成入口的原因是：普通保存名单时表单会连带提交其他对象，把那份名单当成
   * 「管理员确认恢复」会让被撤权的对象悄悄复活。必须由页面上的「重新授权」按钮
   * 带上明确对象才清。
   */
  async regrantAccess(raw: unknown): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 409, body: { ok: false, error: 'settings-unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const expectedRevision = typeof body.revision === 'number' ? body.revision : Number.NaN
    if (!Number.isSafeInteger(expectedRevision)) {
      return { status: 400, body: { ok: false, error: 'invalid-revision' } }
    }
    const list = Array.isArray(body.targets) ? body.targets : []
    const targets: Array<{ kind: 'private' | 'group'; id: string }> = []
    for (const item of list) {
      const target = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>
      const kind = target.kind
      const id = typeof target.id === 'string' ? target.id : ''
      if ((kind !== 'private' && kind !== 'group') || !/^[1-9][0-9]{0,19}$/.test(id)) {
        return { status: 400, body: { ok: false, error: 'invalid-target' } }
      }
      targets.push({ kind, id })
    }
    if (targets.length === 0) return { status: 400, body: { ok: false, error: 'empty-targets' } }
    try {
      const before = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const stillBlocked = targets.filter((t) =>
        (t.kind === 'private' ? before.blocked.private : before.blocked.groups).includes(t.id),
      )
      if (stillBlocked.length > 0) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'target-still-blocked',
            targets: stillBlocked,
            message: '这些对象还在黑名单里，先解除黑名单再重新授权',
          },
        }
      }
      // 第 122/8 轮补充边界：只能给「同时满足三项」的对象重新授权——
      // 已处于 revoked、在有效白名单里、且不在黑名单里。提前清掉一个还没资格的
      // 对象的撤销记录，等于给它埋了一条将来自动恢复权限的暗线。
      const notRevoked = targets.filter((t) =>
        !(t.kind === 'private' ? before.revoked.private : before.revoked.groups).includes(t.id),
      )
      if (notRevoked.length > 0) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'target-not-revoked',
            targets: notRevoked,
            message: '这些对象当前没有撤销记录，无需重新授权',
          },
        }
      }
      const notInAllow = targets.filter((t) =>
        t.kind === 'private'
          ? !(t.id === before.access.owner || before.access.extra.includes(t.id))
          : !before.access.groups.includes(t.id),
      )
      if (notInAllow.length > 0) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'target-not-in-allowlist',
            targets: notInAllow,
            message: '这些对象不在有效白名单里，先加入白名单再重新授权',
          },
        }
      }
      await settings.overlay.releaseRevoked(targets, expectedRevision)
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const applyFailed = this.#applyAfterSave(snapshot)
      if (applyFailed !== null) return applyFailed
      this.#logger?.warn?.(
        `[psyche][qq] 重新授权 ${targets.map((t) => `${t.kind}:${t.id}`).join(',')}（revision ${snapshot.revision}）`,
      )
      return { status: 200, body: { ok: true, ...this.blockedView().body } }
    } catch (error) {
      return failure(error)
    }
  }

  async #writeAccess(mode: 'save' | 'clear', raw: unknown): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 409, body: { ok: false, error: 'settings-unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const expectedRevision = typeof body.revision === 'number' ? body.revision : Number.NaN
    try {
      const before = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      // 第 116/8 轮 2D-03：只改一项时，没带的字段按当前生效值保留。
      // 以前缺省会被写成空串/空数组，于是「只加一个群」会顺手清掉私聊名单。
      const nextOwner = typeof body.owner === 'string' ? body.owner : before.access.owner
      const nextExtra = Array.isArray(body.extra) ? body.extra.map(String) : before.access.extra
      const nextGroups = Array.isArray(body.groups) ? body.groups.map(String) : before.access.groups
      const proposed = mode === 'clear'
        ? null
        : {
            owner: nextOwner,
            extra: nextExtra,
            groups: nextGroups,
          }
      const prepare = settings.prepareAccess ? () => settings.prepareAccess!(proposed) : undefined
      if (mode === 'clear') {
        await settings.overlay.clearAccess(expectedRevision, prepare)
      } else {
        await settings.overlay.saveAccess(
          {
            owner: nextOwner,
            extra: nextExtra,
            groups: nextGroups,
          },
          expectedRevision,
          prepare,
        )
      }
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const applyFailed = this.#applyAfterSave(snapshot)
      if (applyFailed !== null) return applyFailed
      this.#logger?.warn?.(
        `[psyche][qq-admin] access/${mode} ok，owner=${snapshot.access.owner === '' ? '（空）' : snapshot.access.owner}，extra=${snapshot.access.extra.length} 个`,
      )
      return this.accessView()
    } catch (error) {
      return failure(error)
    }
  }

  /**
   * 保存成功之后发布快照；应用失败**不能**被报成「保存失败」。
   *
   * 第 113/8 轮第 ①条：磁盘已经写成新配置，若这里把 500 当成保存失败，页面就会
   * 提示用户「没保存」，而他再去保存一次时会带旧 revision，得到 409——看起来像
   * 配置永久坏了。所以带上 `saved: true` 与 `revision`，让页面能说清「已保存，但应用失败」。
   */
  #applyAfterSave(snapshot: QqOverlaySnapshot): QqAdminResult | null {
    try {
      this.#settings?.apply(snapshot)
      return null
    } catch (error) {
      this.#logger?.warn?.(`[psyche][qq-admin] 保存成功但应用失败：${errorText(error)}`)
      return {
        status: 500,
        body: {
          ok: false,
          error: 'apply-failed',
          saved: true,
          revision: snapshot.revision,
          message: errorText(error),
        },
      }
    }
  }

  /**
   * 黑名单视图（QQ-UI-2e）。
   *
   * `ownerConflict` 是给页面和诊断用的：正常情况下保存/Owner 保护会挡住这种情况，
   * 但如果覆盖文件被外部改坏，桥会按 fail-closed 停摆，页面必须能说清原因，
   * 而不是显示一份「看起来生效」的黑名单。
   */
  blockedView(): QqAdminResult {
    const settings = this.#settings
    if (settings === undefined) return { status: 200, body: { ok: true, available: false } }
    try {
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const owner = snapshot.access.owner
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          corrupt: false,
          overlayFile: settings.overlay.file,
          revision: snapshot.revision,
          blocked: {
            private: snapshot.blocked.private,
            groups: snapshot.blocked.groups,
          },
          // 第 120/8 轮 BL-08：撤过权、还没被显式重新授权的对象。
          // pendingRegrant 是「撤销记录 ∩ 当前又在白名单里」——这些对象看起来有权限，
          // 实际仍被拒；页面必须显式提示，并给一个「重新授权」的动作。
          revoked: {
            private: snapshot.revoked.private,
            groups: snapshot.revoked.groups,
          },
          pendingRegrant: [
            ...snapshot.revoked.private
              .filter((id) => id === snapshot.access.owner || snapshot.access.extra.includes(id))
              .map((id) => ({ kind: 'private', id } as const)),
            ...snapshot.revoked.groups
              .filter((id) => snapshot.access.groups.includes(id))
              .map((id) => ({ kind: 'group', id } as const)),
          ],
          owner,
          // 第 118/8 轮第 2 条：Owner 同时出现在黑名单里时不得静默忽略，要能看见。
          ownerConflict: owner !== '' && snapshot.blocked.private.includes(owner),
        },
      }
    } catch (error) {
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          corrupt: true,
          error: errorText(error),
          overlayFile: settings.overlay.file,
        },
      }
    }
  }

  /**
   * 保存黑名单。
   *
   * `withdrawFromAllow: true` 时把同一批对象从白名单里一并移除（同一次 revision 内完成，
   * 不允许「先移白名单、再拉黑」两次保存，中间态本身就是漏洞）。
   * 当前 Owner 禁止拉黑：返回 400 且零写入。
   */
  async saveBlocked(body: unknown): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 409, body: { ok: false, error: 'settings-unavailable' } }
    }
    const input = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
    const expectedRevision = typeof input.revision === 'number' ? input.revision : Number.NaN
    try {
      const before = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const blocked = normalizeQqBlocked(input.blocked ?? input)
      const owner = before.access.owner
      if (owner !== '' && blocked.private.includes(owner)) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'owner-protected',
            message: '不能把当前主人 QQ 号加入黑名单',
          },
        }
      }
      const withdraw = input['withdrawFromAllow'] === true
      // BL-01（第 119/8 轮）：普通保存不得留下「既在白名单又在黑名单」的状态；
      // 想同时移除白名单，就必须用原子移入（withdrawFromAllow: true），
      // 不允许靠两次独立保存把中间态暴露出来。
      if (!withdraw) {
        const conflicts: string[] = []
        for (const id of blocked.private) {
          if (before.access.extra.includes(id)) conflicts.push(`私聊 ${id}`)
        }
        for (const id of blocked.groups) {
          if (before.access.groups.includes(id)) conflicts.push(`群 ${id}`)
        }
        if (conflicts.length > 0) {
          return {
            status: 400,
            body: {
              ok: false,
              error: 'conflict-with-allowlist',
              conflicts,
              message: `这些对象仍在白名单里：${conflicts.join('、')}；请使用「拉黑并移出白名单」一次完成`,
            },
          }
        }
      }
      if (withdraw) {
        const blockedPrivate = new Set(blocked.private)
        const blockedGroups = new Set(blocked.groups)
        await settings.overlay.saveBlockedWithAccess(
          blocked,
          {
            owner,
            extra: before.access.extra.filter((id) => !blockedPrivate.has(id)),
            groups: before.access.groups.filter((id) => !blockedGroups.has(id)),
          },
          expectedRevision,
        )
      } else {
        await settings.overlay.saveBlocked(blocked, expectedRevision)
      }
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const applyFailed = this.#applyAfterSave(snapshot)
      if (applyFailed !== null) return applyFailed
      this.#logger?.warn?.(
        `[psyche][qq-admin] blocked/save ok，私聊 ${blocked.private.length} 个、群 ${blocked.groups.length} 个${withdraw ? '（同时从白名单移除）' : ''}`,
      )
      return this.blockedView()
    } catch (error) {
      return failure(error)
    }
  }

  /** 清空黑名单整组（恢复「没有拉黑任何人」）；白名单不动。 */
  async clearBlocked(body: unknown): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 409, body: { ok: false, error: 'settings-unavailable' } }
    }
    const input = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
    const expectedRevision = typeof input.revision === 'number' ? input.revision : Number.NaN
    try {
      await settings.overlay.clearBlocked(expectedRevision)
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const applyFailed = this.#applyAfterSave(snapshot)
      if (applyFailed !== null) return applyFailed
      return this.blockedView()
    } catch (error) {
      return failure(error)
    }
  }

  /** 迁移 37 恢复入口：名单内容可能没变，但上一次变更没走完，需要重新校验并换代。 */
  reapplyAccess(): QqAdminResult {    const settings = this.#settings
    if (settings?.reapplyAccess === undefined) {
      return { status: 503, body: { ok: false, error: 'unavailable' } }
    }
    try {
      const result = settings.reapplyAccess()
      return { status: result.ok ? 200 : 500, body: result as unknown as Record<string, unknown> }
    } catch (error) {
      return {
        status: 500,
        body: { ok: false, error: 'reapply-failed', message: errorText(error) },
      }
    }
  }

  /**
   * 默认模型这一组的视图。
   *
   * 目录不可用时**不能**拿上一次保存值冒充「当前可选」，否则用户会以为保存成功的是
   * 一个可用的模型。这里分开返回 `catalogSource` 与 `saved`，页面据此禁用保存。
   */
  async modelView(): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) return { status: 200, body: { ok: true, available: false } }
    try {
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      // 第 175 轮（3c）：模型页第一行要回答「现在到底在用谁」。
      // 宿主的模型是真在跑的那个；QQ 覆盖只在**新建会话**时生效，已在跑的 Agent 不换模型
      // （`qq-bridge.ts` 的 `applyModelSelection` 注释），所以两者必须分开写，不能合成一个数。
      const hostModel = settings.hostModel() ?? {}
      const hostParts = {
        provider: typeof hostModel.provider === 'string' ? hostModel.provider : '',
        model: typeof hostModel.model === 'string' ? hostModel.model : '',
        ...(typeof hostModel.reasoningEffort === 'string' && hostModel.reasoningEffort !== ''
          ? { reasoningEffort: hostModel.reasoningEffort }
          : {}),
      }
      const body: Record<string, unknown> = {
        ok: true,
        available: true,
        corrupt: false,
        overlayFile: settings.overlay.file,
        revision: snapshot.revision,
        hasOverride: snapshot.hasModelOverride,
        source: snapshot.modelSource,
        host: hostParts,
        nextSession: {
          provider: snapshot.modelSelection.provider ?? '',
          model: snapshot.modelSelection.model ?? '',
          ...(snapshot.modelSelection.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: snapshot.modelSelection.reasoningEffort }),
        },
        appliesTo: 'new-sessions',
        saved: {
          provider: snapshot.modelSelection.provider ?? '',
          model: snapshot.modelSelection.model ?? '',
          ...(snapshot.modelSelection.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: snapshot.modelSelection.reasoningEffort }),
        },
        // effort 在当前版本只保存不生效：loop 构造的请求是 deep-frozen 的，
        // 插件无法在 llm/stream 里改写。页面必须把这点显式告诉用户。
        effortEffective: false,
      }
      if (settings.catalog === undefined) {
        body.catalogSource = 'unavailable'
        body.catalogError = '宿主没有提供模型目录'
        body.catalog = { providers: [], models: [], efforts: [] }
        return { status: 200, body }
      }
      const catalog = await settings.catalog.view()
      body.catalogSource = catalog.available ? 'host' : 'unavailable'
      if (!catalog.available && catalog.error !== undefined) body.catalogError = catalog.error
      body.catalog = {
        providers: catalog.providers,
        models: catalog.models,
        efforts: catalog.efforts,
        ...(catalog.defaultEffort === undefined ? {} : { defaultEffort: catalog.defaultEffort }),
      }
      return { status: 200, body }
    } catch (error) {
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          corrupt: true,
          error: errorText(error),
          overlayFile: settings.overlay.file,
        },
      }
    }
  }

  async saveModel(body: unknown): Promise<QqAdminResult> {
    return this.#writeModel('save', body)
  }

  async clearModel(body: unknown): Promise<QqAdminResult> {
    return this.#writeModel('clear', body)
  }

  /**
   * 保存或恢复默认模型这一组。
   *
   * 校验不过时**零写入**；过期修订返回 409（带当前修订号，页面刷新后重提交）。
   */
  async #writeModel(mode: 'save' | 'clear', raw: unknown): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 409, body: { ok: false, error: 'settings-unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const expectedRevision = typeof body.revision === 'number' ? body.revision : Number.NaN
    const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
    const model = typeof body.model === 'string' ? body.model.trim() : ''
    const reasoningEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
    try {
      if (mode === 'clear') {
        await settings.overlay.clearModelSelection(expectedRevision)
      } else {
        // 目录不可用就没有可信的校验依据，直接拒绝保存（与外部评审的 503 口径一致）。
        if (settings.catalog === undefined) {
          return {
            status: 503,
            body: { ok: false, error: 'catalog-unavailable', message: '宿主没有提供模型目录，无法校验，未保存' },
          }
        }
        const catalog = await settings.catalog.view()
        if (!catalog.available) {
          return {
            status: 503,
            body: {
              ok: false,
              error: 'catalog-unavailable',
              message: `模型目录不可用，无法校验，未保存：${catalog.error ?? '原因未知'}`,
            },
          }
        }
        // 空档位等价于「跟随提供方默认」：既不能带给 validate（会被判成非法档位），
        // 也不能存进覆盖文件（会变成一条看起来在、其实无效的 effort）。
        const selection: { provider: string; model: string; reasoningEffort?: string } = { provider, model }
        if (reasoningEffort !== '') selection.reasoningEffort = reasoningEffort
        const problem = await settings.catalog.validate(selection)
        if (problem !== null) {
          return { status: 400, body: { ok: false, error: 'invalid-selection', message: problem } }
        }
        await settings.overlay.saveModelSelection(selection, expectedRevision)
      }
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const applyFailed = this.#applyAfterSave(snapshot)
      if (applyFailed !== null) return applyFailed
      this.#logger?.warn?.(
        `[psyche][qq-admin] model/${mode} ok，model=${snapshot.modelSelection.provider}/${snapshot.modelSelection.model}`,
      )
      return await this.modelView()
    } catch (error) {
      return failure(error)
    }
  }

  /** 单个 provider/model 的档位。换模型时前端要重新问一次，不能拿首模型的档位凑数。 */
  async efforts(provider: string, model: string): Promise<QqAdminResult> {
    const catalog = this.#settings?.catalog
    if (catalog === undefined) {
      return { status: 200, body: { ok: true, available: false, efforts: [] } }
    }
    return { status: 200, body: { ok: true, ...(await catalog.efforts(provider, model)) } }
  }

  /**
   * 对象级允许回复时段的对象清单（QQ-UI-2b）。
   *
   * 对象来源 = 当前生效的访问名单（owner/私聊白名单/群白名单）∪ 已存规则的对象。
   * 后者可能已经不在名单里——这类条目照样列出，但标 `authorized:false`：
   * 规则本身不增权，撤销授权之后再恢复，旧规则的效力要让人看得见。
   */
  replySchedulesView(): QqAdminResult {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 200, body: { ok: false, available: false, error: 'settings-unavailable' } }
    }
    try {
      const raw = settings.overlay.read()
      const access = settings.overlay.effective(settings.hostAccess(), settings.hostModel()).access
      const schedules = raw.replySchedules ?? {}
      const items: Record<string, unknown>[] = []
      const seen = new Set<string>()
      const add = (target: QqReplyTarget, authorized: boolean): void => {
        const key = replyTargetKey(target)
        if (seen.has(key)) return
        seen.add(key)
        items.push({ kind: target.kind, id: target.id, key, authorized, rule: schedules[key] ?? null })
      }
      if (access.owner !== '') add({ kind: 'private', id: access.owner }, true)
      for (const id of access.extra) add({ kind: 'private', id }, true)
      for (const id of access.groups ?? []) add({ kind: 'group', id }, true)
      for (const key of Object.keys(schedules)) {
        const [kind, id] = key.split(':')
        if (kind !== 'private' && kind !== 'group') continue
        add({ kind, id }, false)
      }
      return { status: 200, body: { ok: true, available: true, revision: raw.revision, items } }
    } catch (error) {
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          corrupt: true,
          error: errorText(error),
          overlayFile: settings.overlay.file,
        },
      }
    }
  }

  /**
   * 保存一条对象级规则；`rule: null` 表示恢复继承（删掉该对象的规则）。
   *
   * 校验全在覆盖层里做（`normalizeReplyRule`），这里只把结果映射成状态码：
   * 非法 400 / 修订冲突 409 / 文件损坏 500 / 其它 500，且**校验不过零写入**。
   */
  async saveReplyRule(raw: unknown): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 409, body: { ok: false, error: 'settings-unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const revision = body.revision
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision)) {
      return { status: 400, body: { ok: false, error: 'invalid-revision' } }
    }
    const source = typeof body.target === 'object' && body.target !== null
      ? body.target as Record<string, unknown>
      : {}
    const kind = source.kind
    const id = typeof source.id === 'string' ? source.id.trim() : ''
    if ((kind !== 'private' && kind !== 'group') || !/^[1-9][0-9]{0,19}$/.test(id)) {
      return {
        status: 400,
        body: { ok: false, error: 'invalid-target', message: '对象必须是 {kind: private|group, id: 数字}' },
      }
    }
    const target: QqReplyTarget = { kind, id }
    let rule: QqReplyRule | null = null
    if (body.rule !== null && body.rule !== undefined) {
      try {
        rule = normalizeReplyRule(body.rule)
      } catch (error) {
        return { status: 400, body: { ok: false, error: 'invalid-rule', message: errorText(error) } }
      }
    }
    try {
      const next = await settings.overlay.saveReplyRule(target, rule, revision)
      // 写完立刻把「生效快照」交给宿主侧，避免发送路径继续用旧规则一整个轮询周期。
      const applyFailed = this.#applyAfterSave(
        settings.overlay.effective(settings.hostAccess(), settings.hostModel()),
      )
      if (applyFailed !== null) return applyFailed
      this.#logger?.warn?.(
        `[psyche][qq-admin] reply-schedule 已保存：${replyTargetKey(target)}，revision=${next}`,
      )
      return this.replySchedulesView()
    } catch (error) {
      return failure(error)
    }
  }

  /**
   * 每对象小时上限的只读视图（第 164/8 轮）。
   *
   * `inherited` 是该对象当前**实际生效**的值：覆盖层里有就用它，没有就取宿主配置
   * `qq.contacts[].maxPerHour`（没有就是 null = 不限）。页面必须能分清这两者。
   */
  contactLimitsView(): QqAdminResult {
    const settings = this.#settings
    if (settings === undefined) return { status: 200, body: { ok: true, available: false } }
    try {
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      // 第 167 轮：这里不再 `?? {}`——「宿主没给读回」与「宿主读回是空表」不是一回事，
      // 前者只能判「未核验」。
      const hostReadback = this.#runtime?.hostContactLimits?.()
      const host = hostReadback ?? {}
      const items: Record<string, unknown>[] = []
      const keys = new Set<string>([...Object.keys(snapshot.contactLimits), ...Object.keys(host)])
      for (const key of keys) {
        const [kind, id] = key.split(':')
        if ((kind !== 'private' && kind !== 'group') || id === undefined || id === '') continue
        const own = snapshot.contactLimits[key]
        items.push({
          kind,
          id,
          key,
          maxPerHour: own ?? null,
          inherited: own ?? host[key] ?? null,
          source: own === undefined ? 'host' : 'overlay',
        })
      }
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          // 第 167 轮：按**预期有效值**核对（独立值 ?? 宿主继承值），并同时检查桥里
          // 多出来的键——「恢复继承」后桥仍留着旧值，正是最该报错的情况。
          // 缺任一读回就报「未核验」，不用 `?? {}` 把缺失当成空表。
          ...contactLimitApplied(
            snapshot.contactLimits,
            hostReadback,
            this.#runtime?.bridge?.contactLimitsInEffect,
          ),
          revision: snapshot.revision,
          items,
        },
      }
    } catch (error) {
      return { status: 500, body: { ok: false, error: 'contact-limits-read-failed', message: errorText(error) } }
    }
  }

  /**
   * 保存一个对象的每小时上限；`maxPerHour: null` = 删掉覆盖、回到继承。
   *
   * 与 `saveReplyRule` 完全同形：校验在覆盖层、CAS 在覆盖层、写完整份快照经同一
   * `apply` 发布——所以「页面显示的值」和 `reserve` 读到的值是同一份。
   */
  async saveContactLimit(raw: unknown): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 409, body: { ok: false, error: 'settings-unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const revision = body.revision
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision)) {
      return { status: 400, body: { ok: false, error: 'invalid-revision' } }
    }
    const source = typeof body.target === 'object' && body.target !== null
      ? body.target as Record<string, unknown>
      : {}
    const kind = source.kind
    const id = typeof source.id === 'string' ? source.id.trim() : ''
    if ((kind !== 'private' && kind !== 'group') || !/^[1-9][0-9]{0,19}$/.test(id)) {
      return { status: 400, body: { ok: false, error: 'invalid-target', message: '对象必须是 {kind: private|group, id: 数字}' } }
    }
    const target: QqReplyTarget = { kind, id }
    const rawLimit = body.maxPerHour
    let maxPerHour: number | null = null
    if (rawLimit !== null && rawLimit !== undefined) {
      if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit)) {
        return { status: 400, body: { ok: false, error: 'invalid-max-per-hour', message: '小时上限必须是整数或 null' } }
      }
      maxPerHour = rawLimit
    }
    try {
      const next = await settings.overlay.saveContactLimit(target, maxPerHour, revision)
      const applyFailed = this.#applyAfterSave(
        settings.overlay.effective(settings.hostAccess(), settings.hostModel()),
      )
      if (applyFailed !== null) return applyFailed
      this.#logger?.warn?.(
        `[psyche][qq-admin] 小时上限已保存：${replyTargetKey(target)} = ${maxPerHour === null ? '继承' : maxPerHour}，revision=${next}`,
      )
      return this.contactLimitsView()
    } catch (error) {
      return failure(error)
    }
  }

  /**
   * 分钟/每日额度的只读视图（第 213 轮）。
   *
   * 每档都给出三件事：**有效值**（对象覆盖 ?? 默认值 ?? 不限）、**来源**
   * （overlay/default/none）与**运行时核验状态**（桥里实际生效的值是否等于预期）。
   * 页面不能只显示「保存了什么」——保存成功而桥没应用正是这一档最危险的缺口。
   */
  quotaView(): QqAdminResult {
    const settings = this.#settings
    if (settings === undefined) return { status: 200, body: { ok: true, available: false } }
    try {
      const snapshot = settings.overlay.effective(settings.hostAccess(), settings.hostModel())
      const hostReadback = this.#runtime?.hostContactLimits?.()
      const host = hostReadback ?? {}
      const defaults = snapshot.quotaDefaults ?? {}
      const zoneValue = defaults.timeZone ?? null
      const timeZone = { value: zoneValue, source: zoneValue === null ? 'default' : 'overlay' }
      const effect = this.#runtime?.bridge?.quotaLimitsInEffect?.()
      const keys = new Set<string>([
        ...Object.keys(snapshot.contactLimits),
        ...Object.keys(snapshot.quotaLimits ?? {}),
        ...Object.keys(host),
        ...Object.keys(effect ?? {}),
      ])
      const items: Record<string, unknown>[] = []
      for (const key of keys) {
        const [kind, id] = key.split(':')
        if ((kind !== 'private' && kind !== 'group') || id === undefined || id === '') continue
        const override = snapshot.quotaLimits?.[key]
        const unlimited = override?.mode === 'unlimited'
        const ownHour = snapshot.contactLimits[key]
        const hourValue = unlimited ? null : typeof ownHour === 'number' ? ownHour : (host[key] ?? null)
        const hourSource = unlimited ? 'overlay' : ownHour !== undefined ? 'overlay' : typeof host[key] === 'number' ? 'host' : 'none'
        const minuteValue =
          unlimited
            ? null
            : override?.mode === 'limited' && typeof override.maxPerMinute === 'number'
              ? override.maxPerMinute
              : typeof defaults.maxPerMinute === 'number'
                ? defaults.maxPerMinute
                : null
        const minuteSource =
          unlimited
            ? 'overlay'
            : override?.mode === 'limited' && typeof override.maxPerMinute === 'number'
              ? 'overlay'
              : typeof defaults.maxPerMinute === 'number'
                ? 'default'
                : 'none'
        const dayValue =
          unlimited
            ? null
            : override?.mode === 'limited' && typeof override.maxPerDay === 'number'
              ? override.maxPerDay
              : typeof defaults.maxPerDay === 'number'
                ? defaults.maxPerDay
                : null
        const daySource =
          unlimited
            ? 'overlay'
            : override?.mode === 'limited' && typeof override.maxPerDay === 'number'
              ? 'overlay'
              : typeof defaults.maxPerDay === 'number'
                ? 'default'
                : 'none'
        // 运行时核验：桥没有读回能力就只能报「未核验」，不能当成通过。
        let applied: Record<string, unknown> | null = null
        if (effect !== undefined) {
          const actual = effect[key]
          // 桥里「没有这一档」等于「不限」，所以缺字段与 null 视为同值；否则 unlimited
          // 与「只设了分钟」的对象都会被误判成桥落后。
          const same = (left: number | undefined | null, right: number | null): boolean => (left ?? null) === (right ?? null)
          applied = {
            maxPerHour: actual === undefined ? null : same(actual.maxPerHour, hourValue),
            maxPerMinute: actual === undefined ? null : same(actual.maxPerMinute, minuteValue),
            maxPerDay: actual === undefined ? null : same(actual.maxPerDay, dayValue),
          }
        }
        // 第 214/8 轮：界面要按四种原因各写一句话，不能只报「未生效」。
        // - bridge-unsupported：配置已落盘，但桥没有 applyQuotaLimits（能力缺失，不能推断成「桥是旧版本」）
        // - readback-missing：桥没有读回能力，或本次读回失败
        // - bridge-behind：桥读回的实际值与配置不一致
        // - applied：三档有效值与运行时一致
        const supportsApply = typeof (this.#runtime?.bridge as { applyQuotaLimits?: unknown } | undefined)?.applyQuotaLimits === 'function'
        const appliedReason = !supportsApply
          ? 'bridge-unsupported'
          : effect === undefined || applied === null
            ? 'readback-missing'
            : Object.values(applied).every((value) => value !== false)
              ? 'applied'
              : 'bridge-behind'
        items.push({
          kind,
          id,
          key,
          unlimited,
          maxPerHour: { value: hourValue, source: hourSource, own: ownHour ?? null },
          maxPerMinute: { value: minuteValue, source: minuteSource, own: override?.mode === 'limited' ? (override.maxPerMinute ?? null) : null },
          maxPerDay: { value: dayValue, source: daySource, own: override?.mode === 'limited' ? (override.maxPerDay ?? null) : null },
          applied,
          appliedReason,
        })
      }
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          revision: snapshot.revision,
          defaults: {
            maxPerMinute: { value: defaults.maxPerMinute ?? null, source: defaults.maxPerMinute === undefined ? 'none' : 'overlay' },
            maxPerDay: { value: defaults.maxPerDay ?? null, source: defaults.maxPerDay === undefined ? 'none' : 'overlay' },
          },
          items,
          // 桥是否具备读回能力；false/缺失时页面必须显示「未核验」而不是「已生效」。
          timeZone,
        verified: effect !== undefined,
        },
      }
    } catch (error) {
      return { status: 500, body: { ok: false, error: 'quota-read-failed', message: errorText(error) } }
    }
  }

  /**
   * 保存分钟/每日额度（第 213 轮）：默认值走 `defaults`，按对象走 `target`。
   *
   * 三档同一次 CAS：小时写 `contactLimits`，分钟/每日写 `quotaLimits`（或默认值），
   * 保存后立刻按新快照应用，再回读核对——所以「页面显示已保存」与「桥里生效」是同一份。
   */
  async saveQuota(raw: unknown): Promise<QqAdminResult> {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 409, body: { ok: false, error: 'settings-unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const revision = body.revision
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision)) {
      return { status: 400, body: { ok: false, error: 'invalid-revision' } }
    }
    const defaultsRaw = typeof body.defaults === 'object' && body.defaults !== null
      ? (body.defaults as Record<string, unknown>)
      : null
    const readLimit = (value: unknown, label: string): { ok: true; value: number | null | undefined } | { ok: false } => {
      if (value === undefined) return { ok: true, value: undefined }
      if (value === null) return { ok: true, value: null }
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return { ok: false }
      void label
      return { ok: true, value }
    }
    try {
      if (defaultsRaw !== null) {
        const minute = readLimit(defaultsRaw.maxPerMinute, 'default-minute')
        const day = readLimit(defaultsRaw.maxPerDay, 'default-day')
        if (!minute.ok || !day.ok) {
          return { status: 400, body: { ok: false, error: 'invalid-defaults', message: '默认额度必须是整数或 null' } }
        }
        // 第 216 轮 C2：自然日时区与默认额度同一次 CAS（空串 = 回到桥的默认时区）。
        const zoneRaw = defaultsRaw.timeZone
        if (zoneRaw !== undefined && zoneRaw !== null && typeof zoneRaw !== 'string') {
          return { status: 400, body: { ok: false, error: 'invalid-time-zone', message: '自然日时区必须是字符串' } }
        }
        const zone = typeof zoneRaw === 'string' ? zoneRaw.trim() : undefined
        let zoneToSave: string | null | undefined = zone
        if (zone !== undefined && zone !== '') {
          // 先在这里校验，非法值要回 400（参数错），不能被下面的写盘异常裹成 500。
          try {
            zoneToSave = validTimeZone(zone)
          } catch (error) {
            return {
              status: 400,
              body: { ok: false, error: 'invalid-time-zone', message: error instanceof Error ? error.message : String(error) },
            }
          }
        } else if (zone === '') {
          zoneToSave = null
        }
        const next = await settings.overlay.saveQuotaDefaults({
          ...(minute.value === undefined ? {} : { maxPerMinute: minute.value }),
          ...(day.value === undefined ? {} : { maxPerDay: day.value }),
          ...(zoneToSave === undefined ? {} : { timeZone: zoneToSave }),
        }, revision)
        const applyFailed = this.#applyAfterSave(
          settings.overlay.effective(settings.hostAccess(), settings.hostModel()),
        )
        if (applyFailed !== null) return applyFailed
        this.#logger?.warn?.(`[psyche][qq-admin] 默认额度已保存：每分钟=${minute.value ?? '继承'} 每日=${day.value ?? '继承'}，revision=${next}`)
        return this.quotaView()
      }
      const source = typeof body.target === 'object' && body.target !== null
        ? (body.target as Record<string, unknown>)
        : {}
      const kind = source.kind
      const id = typeof source.id === 'string' ? source.id.trim() : ''
      if ((kind !== 'private' && kind !== 'group') || !/^[1-9][0-9]{0,19}$/.test(id)) {
        return { status: 400, body: { ok: false, error: 'invalid-target', message: '对象必须是 {kind: private|group, id: 数字}' } }
      }
      const target: QqReplyTarget = { kind, id }
      const hour = readLimit(body.maxPerHour, 'hour')
      const minute = readLimit(body.maxPerMinute, 'minute')
      const day = readLimit(body.maxPerDay, 'day')
      if (!hour.ok || !minute.ok || !day.ok) {
        return { status: 400, body: { ok: false, error: 'invalid-limit', message: '额度必须是整数或 null' } }
      }
      const unlimited = body.unlimited === true
      const next = await settings.overlay.saveQuota(target, {
        ...(hour.value === undefined ? {} : { maxPerHour: hour.value }),
        ...(minute.value === undefined ? {} : { maxPerMinute: minute.value }),
        ...(day.value === undefined ? {} : { maxPerDay: day.value }),
        ...(body.unlimited === undefined ? {} : { unlimited }),
      }, revision)
      const applyFailed = this.#applyAfterSave(
        settings.overlay.effective(settings.hostAccess(), settings.hostModel()),
      )
      if (applyFailed !== null) return applyFailed
      this.#logger?.warn?.(`[psyche][qq-admin] 对象额度已保存：${replyTargetKey(target)} revision=${next}`)
      return this.quotaView()
    } catch (error) {
      return failure(error)
    }
  }

  /** 工作区卡的只读快照（五态由宿主的 `buildQqWorkspaceCard` 决定，这里不重算）。 */
  async workspaceView(): Promise<QqAdminResult> {
    const workspace = this.#runtime?.workspace
    if (workspace === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    try {
      return { status: 200, body: { ok: true, ...(await workspace.snapshot() as Record<string, unknown>) } }
    } catch (error) {
      this.#logger?.warn?.(`[psyche][qq-admin] 读工作区状态失败：${errorText(error)}`)
      return { status: 500, body: { ok: false, error: 'workspace-read-failed', message: errorText(error) } }
    }
  }

  /** 只改显示名。目录、配置来源与会话归属一律只读（P1-F 冻结）。 */
  async renameWorkspace(raw: unknown, assertOwner: () => void = () => {}): Promise<QqAdminResult> {
    const workspace = this.#runtime?.workspace
    if (workspace === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const rawTitle = typeof body.title === 'string' ? body.title.trim() : ''
    // 缺字段与超长分开报：前者是调用方漏传，后者是用户输入过长，前端要显示不同的提示。
    if (rawTitle.length === 0) {
      return { status: 400, body: { ok: false, error: 'missing-title', message: '缺少显示名' } }
    }
    if (rawTitle.length > 40) {
      return { status: 400, body: { ok: false, error: 'invalid-title', message: '显示名需 1–40 个字符' } }
    }
    try {
      assertOwner()
      const snapshot = await workspace.rename(rawTitle, assertOwner)
      assertOwner()
      this.#logger?.warn?.(`[psyche][qq-admin] 工作区显示名已保存：${rawTitle}`)
      return { status: 200, body: { ok: true, ...(snapshot as Record<string, unknown>) } }
    } catch (error) {
      const message = errorText(error)
      this.#logger?.warn?.(`[psyche][qq-admin] 改工作区显示名失败：${message}`)
      // 宿主「还没有工作区」是状态冲突（先要一条真实消息把它建出来），不是服务端故障。
      if (message.includes('还没有')) {
        return { status: 409, body: { ok: false, error: 'workspace-missing', message } }
      }
      return { status: 500, body: { ok: false, error: 'workspace-rename-failed', message } }
    }
  }

  /**
   * UI-6c：保存工作区目录的覆盖值。
   *
   * 只校验并落盘，**不迁移已有会话**、也不改当前生效目录——页面据此显示
   * 「当前生效目录 / 已保存、待重启」两行，重启后才用于新建会话。
   */
  async workspaceSetDir(raw: unknown): Promise<QqAdminResult> {
    const workspace = this.#runtime?.workspace
    if (workspace === undefined || workspace.setDir === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const rawDir = typeof body.dir === 'string' ? body.dir : ''
    const normalized = normalizeQqWorkspaceDir(rawDir)
    if (!normalized.ok) {
      return { status: 400, body: { ok: false, error: normalized.error, message: '工作区目录必须是完整路径' } }
    }
    try {
      const snapshot = await workspace.setDir(normalized.dir)
      const shown = normalized.dir === '' ? '（已清除覆盖）' : normalized.dir
      this.#logger?.warn?.(`[psyche][qq-admin] 工作区目录已保存，重启后生效：${shown}`)
      return { status: 200, body: { ok: true, ...(snapshot as Record<string, unknown>) } }
    } catch (error) {
      const message = errorText(error)
      this.#logger?.warn?.(`[psyche][qq-admin] 保存工作区目录失败：${message}`)
      return { status: 500, body: { ok: false, error: 'workspace-dir-failed', message } }
    }
  }

  /**
   * UI-6c 第 ② 项：把某个白名单对象点开。
   *
   * 页面只传不透明句柄（原号只留在服务端内存里）；句柄失效（切号、重启、撤权）回 400，
   * 由页面提示刷新列表。「已经在账上」返回 `created:false`，重复点击幂等。
   */
  async workspaceOpenObject(raw: unknown, assertOwner: () => void = () => {}): Promise<QqAdminResult> {
    const workspace = this.#runtime?.workspace
    if (workspace === undefined || workspace.openObject === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const handle = typeof body.handle === 'string' ? body.handle.trim() : ''
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(handle)) {
      return { status: 400, body: { ok: false, error: 'handle-invalid', message: '缺少要打开的对象（句柄已失效请刷新）' } }
    }
    try {
      assertOwner()
      const opened = await workspace.openObject(handle, assertOwner)
      assertOwner()
      return { status: 200, body: { ok: true, ...opened } }
    } catch (error) {
      const message = errorText(error)
      this.#logger?.warn?.(`[psyche][qq-admin] 打开对象会话失败：${message}`)
      return { status: 400, body: { ok: false, error: 'session-open-failed', message } }
    }
  }

  /**
   * v29.198：某个白名单对象的会话历史（只读）。
   *
   * 与 `workspaceOpenObject` 用同一条句柄规则；区别是这一路**不建会话**，
   * 所以「还没聊过」只会得到空列表，不会因为看了一眼历史就把 Agent 拉起来。
   * `limit` 夹在 1–200，默认 50——页面只要「最近几条」就够判断这个对象有没有历史。
   */
  async workspaceObjectHistory(raw: unknown): Promise<QqAdminResult> {
    const workspace = this.#runtime?.workspace
    if (workspace === undefined || workspace.readHistory === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const handle = typeof body.handle === 'string' ? body.handle.trim() : ''
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(handle)) {
      return { status: 400, body: { ok: false, error: 'handle-invalid', message: '缺少要查看的对象（句柄已失效请刷新）' } }
    }
    const wanted = Number(body.limit ?? 50)
    const limit = Number.isFinite(wanted) ? Math.min(Math.max(Math.trunc(wanted), 1), 200) : 50
    try {
      const history = await workspace.readHistory(handle, limit)
      return { status: 200, body: { ok: true, ...(history as Record<string, unknown>) } }
    } catch (error) {
      const message = errorText(error)
      this.#logger?.warn?.(`[psyche][qq-admin] 读取对象历史失败：${message}`)
      return { status: 400, body: { ok: false, error: 'history-unavailable', message } }
    }
  }

  /** 桥接的四个动作。`test` 只读快照判连接，不发消息。 */
  async bridgeAction(kind: 'connect' | 'disconnect' | 'reconnect' | 'test', isCurrent = () => true): Promise<QqAdminResult> {
    const bridge = this.#runtime?.bridge
    if (bridge === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    try {
      if (kind === 'disconnect') {
        await bridge.disconnect()
        return { status: 200, body: { ok: true } }
      }
      if (kind === 'connect') await bridge.connect(isCurrent)
      if (kind === 'reconnect') await bridge.reconnect(isCurrent)
      const blocked = bridge.blocked?.()
      if (blocked) return { status: 409, body: { ok: false, error: 'bridge-blocked', reason: blocked } }
      if (kind !== 'test') return { status: 200, body: { ok: true } }
      const snapshot = bridge.snapshot() as Record<string, unknown> | null
      const connection = typeof snapshot?.connection === 'string' ? snapshot.connection : 'unknown'
      return { status: 200, body: { ok: connection === 'connected', connection } }
    } catch (error) {
      this.#logger?.warn?.(`[psyche][qq-admin] 桥接动作 ${kind} 失败：${errorText(error)}`)
      return { status: 500, body: { ok: false, error: 'bridge-failed', message: errorText(error) } }
    }
  }

  /** SnowLuma 目录与进程的只读视图。 */
  snowlumaView(): QqAdminResult {
    const snowluma = this.#runtime?.snowluma
    if (snowluma === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    const info = inspectSnowlumaDir(snowluma.dir())
    return { status: 200, body: { ok: true, available: true, info } }
  }

  /** 改 SnowLuma 目录：先校验（要能看出是 SnowLuma 安装目录），再持久化。 */
  snowlumaSetDir(raw: unknown): QqAdminResult {
    const snowluma = this.#runtime?.snowluma
    if (snowluma === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const dir = typeof body.dir === 'string' ? body.dir.trim() : ''
    const info = inspectSnowlumaDir(dir)
    if (!info.valid) {
      return { status: 400, body: { ok: false, error: info.error } }
    }
    snowluma.setDir(info.dir)
    return { status: 200, body: { ok: true, snowluma: info } }
  }

  /**
   * UI-6c 第 ③ 项：起一次原生目录选择器。
   *
   * 只回句柄、不回路径——路径要等用户真的点完，页面拿句柄轮询。
   * 这里**不落盘、不改配置**：选中只回填输入框，保存仍走 `snowlumaSetDir`。
   */
  snowlumaPickStart(): QqAdminResult {
    const snowluma = this.#runtime?.snowluma
    if (snowluma === undefined || snowluma.pickDirStart === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'picker-unavailable' } }
    }
    const started = snowluma.pickDirStart()
    return { status: 200, body: { ok: true, id: started.id } }
  }

  /** 轮询一次。句柄只接受本进程发出的形态，过期句柄回 404 让页面重开。 */
  snowlumaPickPoll(raw: unknown): QqAdminResult {
    const snowluma = this.#runtime?.snowluma
    if (snowluma === undefined || snowluma.pickDirPoll === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'picker-unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!/^pick-\d+-\d+$/.test(id)) {
      return { status: 400, body: { ok: false, error: 'pick-id-invalid' } }
    }
    const result = snowluma.pickDirPoll(id)
    if (result.state === 'failed' && result.error === 'pick-not-found') {
      return { status: 404, body: { ok: false, error: 'pick-not-found' } }
    }
    const body2: Record<string, unknown> = { ok: true, state: result.state }
    if (result.dir !== undefined) body2.dir = result.dir
    if (result.error !== undefined) body2.error = result.error
    return { status: 200, body: body2 }
  }

  /**
   * SnowLuma 的五个进程动作。
   *
   * 停止与重启必须带 `confirm: true`：这两个动作会打断正在进行的对话，
   * 不该被一次误点或一个拼错的请求触发。
   */
  async snowlumaAction(kind: 'start' | 'restart' | 'stop' | 'webui' | 'check', raw: unknown, isCurrent = () => true): Promise<QqAdminResult> {
    const snowluma = this.#runtime?.snowluma
    if (snowluma === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    if ((kind === 'stop' || kind === 'restart') && body.confirm !== true) {
      return { status: 400, body: { ok: false, error: 'confirmation-required' } }
    }
    if (kind === 'check') {
      if (snowluma.checkUpdate === undefined) {
        return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
      }
      try {
        const result = await snowluma.checkUpdate()
        return { status: 200, body: { ...result, ok: result.ok } }
      } catch (error) {
        return { status: 200, body: { ok: false, error: 'upstream-unavailable', message: errorText(error) } }
      }
    }
    const info = inspectSnowlumaDir(snowluma.dir())
    if (kind === 'webui') {
      if (!info.valid) return { status: 409, body: { ok: false, error: info.error } }
      snowluma.openBrowser(info.webuiUrl)
      return { status: 200, body: { ok: true } }
    }
    if (kind === 'stop') {
      const result = await snowluma.manager.stop()
      if (!result.ok) {
        return { status: result.error === 'not-running' ? 409 : 500, body: { ok: false, error: result.error } }
      }
      return { status: 200, body: { ok: true } }
    }
    if (!info.valid) return { status: 409, body: { ok: false, error: info.error } }
    const spec = snowlumaLaunchSpec(info)
    if (spec === null) return { status: 409, body: { ok: false, error: 'launcher-missing' } }
    const launch = { name: 'snowluma', command: spec.command, args: spec.args, cwd: spec.cwd }
    const result = kind === 'restart'
      ? await snowluma.manager.restart(launch, isCurrent)
      : snowluma.manager.start(launch)
    if (!result.ok) {
      return { status: result.error === 'already-running' ? 409 : 500, body: { ok: false, error: result.error } }
    }
    return { status: 200, body: { ok: true } }
  }

  /**
   * 生效状态读回（QQ-UI-3）。
   *
   * 页面必须能回答「现在到底让不让发、下一次什么时候允许」。第 112/8 轮之后这里读的
   * 是**桥接实际在用的快照**（`appliedSnapshot`），不再拿 overlay 现算——否则页面说允许、
   * 桥接按旧快照拒发，用户分不清是策略还是故障。
   *
   * 运行时状态证明不了时返回 `status:'unknown'` 且不给任何对象判「允许」（C4 失败关闭）。
   */
  replyWindowStatus(at: Date = new Date()): QqAdminResult {
    const settings = this.#settings
    const checkedAt = at.toISOString()
    if (settings === undefined) {
      return { status: 200, body: { ok: true, available: false, status: 'unknown', checkedAt, items: [] } }
    }
    let savedRevision: number | null = null
    try {
      savedRevision = settings.overlay.read().revision
    } catch {
      savedRevision = null
    }
    const applied = settings.appliedSnapshot?.() ?? null
    const trust = settings.configTrust?.() ?? null
    if (applied === null || trust === null) {
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          status: 'unknown',
          checkedAt,
          savedRevision,
          appliedRevision: null,
          items: [],
          note: '运行时状态无法证明，未按允许处理',
        },
      }
    }
    if (!trust.trusted) {
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          status: 'failed',
          checkedAt,
          savedRevision,
          appliedRevision: applied.revision,
          items: [],
          note: trust.reason ?? '桥接不可信，已暂停收发',
        },
      }
    }
    const hostAccess = settings.hostAccess() ?? {}
    const access = applied.hasAccessOverride ? applied.access : {
      owner: hostAccess.owner ?? '',
      extra: hostAccess.extra ?? [],
      groups: [],
    }
    const schedules = applied.replySchedules
    const seen = new Set<string>()
    const objects: Array<{ key: string; kind: 'private' | 'group'; id: string; authorized: boolean }> = []
    const push = (kind: 'private' | 'group', id: string, authorized: boolean) => {
      const key = replyTargetKey({ kind, id })
      if (seen.has(key)) return
      seen.add(key)
      objects.push({ key, kind, id, authorized })
    }
    if (access.owner !== '') push('private', access.owner, true)
    for (const id of access.extra) push('private', id, true)
    for (const id of access.groups) push('group', id, true)
    for (const key of Object.keys(schedules)) {
      const [kind, id] = key.split(':')
      if ((kind === 'private' || kind === 'group') && id !== undefined) push(kind, id, false)
    }
    const items = objects.map((entry) => {
      const rule = schedules[entry.key] ?? null
      const open = inReplyWindow(rule === null ? undefined : rule, at)
      const next = nextAllowedReplyAt(rule === null ? undefined : rule, at)
      return {
        key: entry.key,
        kind: entry.kind,
        id: entry.id,
        authorized: entry.authorized,
        source: rule === null ? 'inherit' : rule.mode === 'paused' ? 'paused' : 'windows',
        inWindow: open,
        nextAllowedAt: next === null ? null : next.toISOString(),
      }
    })
    return {
      status: 200,
      body: {
        ok: true,
        available: true,
        status: 'applied',
        checkedAt,
        savedRevision,
        appliedRevision: applied.revision,
        items,
      },
    }
  }

  /**
   * 配置与应用状态（第 112/8 轮「三份配置事实」收口）。
   *
   * 只回答事实：磁盘上存的是哪一版、桥接实际用的是哪一版、最近一次应用成没成。
   * 不在这里做回滚，也不把「保存成功」当「已生效」。
   */
  applyStateView(): QqAdminResult {
    const settings = this.#settings
    if (settings === undefined) {
      return { status: 200, body: { ok: true, available: false, status: 'unknown' } }
    }
    let savedRevision: number | null = null
    let readError: string | null = null
    try {
      savedRevision = settings.overlay.read().revision
    } catch (error) {
      readError = errorText(error)
    }
    const applied = settings.appliedSnapshot?.() ?? null
    const trust = settings.configTrust?.() ?? null
    const lastApply = settings.applyLog?.() ?? null
    const appliedRevision = applied === null ? null : applied.revision
    let status: 'applied' | 'pending' | 'failed' | 'unknown'
    if (readError !== null) {
      status = 'unknown'
    } else if (lastApply !== null && lastApply.ok === false) {
      // 最近一次应用明确失败：即便运行时状态读不到，也要报「应用失败」而不是「未知」。
      status = 'failed'
    } else if (applied === null || trust === null) {
      status = 'unknown'
    } else if (trust.trusted === false) {
      status = 'failed'
    } else if (savedRevision !== null && appliedRevision !== null && appliedRevision === savedRevision) {
      status = 'applied'
    } else {
      status = 'pending'
    }
    return {
      status: 200,
      body: {
        ok: true,
        available: true,
        savedRevision,
        appliedRevision,
        status,
        trusted: trust === null ? null : trust.trusted,
        trustReason: trust?.reason ?? null,
        lastApply,
        readError,
      },
    }
  }

  /**
   * UI-5：词库只读视图。
   *
   * 只读当前登录账号 + 当前对象；账号缺失不回落到「self」，直接 409 —— 词条归属错一次就是
   * 把别人的黑话喂进另一个对话，宁可页面显示「需要可信账号」。
   */
  slangView(raw: unknown): QqAdminResult {
    const store = this.#runtime?.slang?.() ?? null
    if (store === null) return { status: 200, body: { ok: true, available: false } }
    const accountId = this.#runtime?.selfId?.() ?? null
    if (accountId === null || accountId.trim() === '') {
      return { status: 409, body: { ok: false, error: 'account-unknown' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const objectKey = typeof body.object === 'string' ? body.object : ''
    if (!/^(private|group):[^:*]+$/.test(objectKey)) {
      return { status: 400, body: { ok: false, error: 'invalid-object' } }
    }
    const query = typeof body.q === 'string' ? body.q.trim() : ''
    try {
      const items = store
        .list(accountId, objectKey)
        .filter(
          (entry) =>
            query === '' ||
            entry.term.includes(query) ||
            (entry.meaning ?? '').includes(query) ||
            entry.aliases.some((alias) => alias.includes(query)),
        )
        .map((entry) => slangViewShape(entry))
      const prompt = store.selectForPrompt(accountId, objectKey)
      // UI-5（第 223 轮③）：把「这一轮还剩多少」一并给页面，真机清单才看得出预算有没有生效。
      const sessionId = objectSessionId(objectKey, accountId)
      const remaining = sessionId === null ? null : (this.#runtime?.slangRemainingChars?.(sessionId) ?? null)
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          objectKey,
          items,
          prompt: { chars: prompt.chars, count: prompt.lines.length, remaining },
        },
      }
    } catch (error) {
      return { status: 500, body: { ok: false, error: 'slang-read-failed', message: errorText(error) } }
    }
  }

  /**
   * UI-5：词库写入（手动添加 / 改解释 / 确认 / 拒绝 / 归档 / 启停 / 挂证据）。
   *
   * 只有人工这一条路会动状态：自动提取不在本接口里，确认结论也不会被解释字段的更新撤销。
   */
  saveSlang(raw: unknown, actor: string): QqAdminResult {
    const store = this.#runtime?.slang?.() ?? null
    if (store === null) return { status: 409, body: { ok: false, error: 'slang-unavailable' } }
    const accountId = this.#runtime?.selfId?.() ?? null
    if (accountId === null || accountId.trim() === '') {
      return { status: 409, body: { ok: false, error: 'account-unknown' } }
    }
    const body = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    const objectKey = typeof body.object === 'string' ? body.object : ''
    if (!/^(private|group):[^:*]+$/.test(objectKey)) {
      return { status: 400, body: { ok: false, error: 'invalid-object' } }
    }
    const action = typeof body.action === 'string' ? body.action : ''
    const entryId = typeof body.entryId === 'string' ? body.entryId : ''
    try {
      if (action === 'create') {
        const term = typeof body.term === 'string' ? body.term : ''
        if (term.trim() === '') return { status: 400, body: { ok: false, error: 'term-required' } }
        const entry = store.create({
          accountId,
          objectKey,
          term,
          meaning: typeof body.meaning === 'string' ? body.meaning : undefined,
          usage: typeof body.usage === 'string' ? body.usage : undefined,
          aliases: Array.isArray(body.aliases) ? body.aliases.filter((x): x is string => typeof x === 'string') : undefined,
          source: 'manual',
        })
        return { status: 200, body: { ok: true, entry: slangViewShape(entry) } }
      }
      if (entryId === '') return { status: 400, body: { ok: false, error: 'entry-id-required' } }
      const current = store.get(accountId, objectKey, entryId)
      if (current === null) return { status: 404, body: { ok: false, error: 'entry-not-found' } }
      let changed: SlangEntry | null = null
      if (action === 'update') {
        // 第 223 轮裁定：完整编辑要能改词面；唯一约束只拒绝「同账号同对象已存在的归一化词面」。
        changed = store.update(accountId, objectKey, entryId, {
          term: typeof body.term === 'string' && body.term.trim() !== '' ? body.term : undefined,
          meaning: typeof body.meaning === 'string' ? body.meaning : undefined,
          usage: typeof body.usage === 'string' ? body.usage : undefined,
          example: typeof body.example === 'string' ? body.example : undefined,
          aliases: Array.isArray(body.aliases) ? body.aliases.filter((x): x is string => typeof x === 'string') : undefined,
        })
        if (changed === null) return { status: 409, body: { ok: false, error: 'slang-duplicate-term' } }
      } else if (action === 'confirm') {
        changed = store.confirm(accountId, objectKey, entryId, actor)
      } else if (action === 'reject') {
        changed = store.reject(accountId, objectKey, entryId)
      } else if (action === 'archive') {
        changed = store.archive(accountId, objectKey, entryId)
      } else if (action === 'enable' || action === 'disable') {
        changed = store.setEnabled(accountId, objectKey, entryId, action === 'enable')
      } else if (action === 'attach-evidence') {
        const sourceId = typeof body.sourceId === 'string' ? body.sourceId : ''
        if (sourceId === '') return { status: 400, body: { ok: false, error: 'source-required' } }
        // 第 223 轮②③：来源必须同时属于「本登录账号 + 本对象」，且当前仍可披露（派生结论未受限）。
        // 三种原因分开回，页面才能说清是「不是这个对象/账号的证据」还是「这份证据已经受限」。
        const verdict = store.attachEvidenceVerdict(
          accountId,
          objectKey,
          entryId,
          sourceId,
          typeof body.eventId === 'string' ? body.eventId : '',
        )
        if (!verdict.ok) {
          return {
            status: 409,
            body: {
              ok: false,
              error: verdict.reason === 'disclosure' ? 'evidence-disclosure-restricted' : 'evidence-audience-mismatch',
            },
          }
        }
        changed = store.get(accountId, objectKey, entryId)
      }
      if (changed === null) return { status: 400, body: { ok: false, error: 'invalid-action' } }
      return { status: 200, body: { ok: true, entry: slangViewShape(changed) } }
    } catch (error) {
      return { status: 500, body: { ok: false, error: 'slang-write-failed', message: errorText(error) } }
    }
  }
}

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
import { inspectSnowlumaDir, snowlumaLaunchSpec } from './snowluma.js'
import type { QqModelCatalog } from './qq-model-catalog.js'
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
} from './qq-settings-overlay.js'

/**
 * 运行时能力的抽象（QQ-UI-2c）。
 *
 * 这些不是配置，而是**有副作用的动作**（连桥接、起停 SnowLuma、改工作区显示名）。
 * 它们也归共享服务管：否则控制中心与原生页会各有一套「先检查再动手」的实现，
 * 迟早出现「一边拒绝、一边照做」。
 */
export interface QqRuntimeBridge {
  connect: () => void
  disconnect: () => Promise<void> | void
  reconnect: () => void
  snapshot: () => unknown
  /**
   * 可选：桥接**此刻用于判定**的每对象小时上限。
   *
   * 第 165 轮先只暴露「有没有这个能力」，第 166 轮改成把实际生效的值交出来：
   * 只检查方法存在，会把「桥支持应用上限」误报成「这次修改已生效」。管理入口拿它与
   * 覆盖层逐键比对，相等才算 `applied`；不等就说明保存了但运行时没跟上。
   */
  contactLimitsInEffect?: () => Record<string, number>
}

export interface QqRuntimeWorkspace {
  snapshot: () => Promise<unknown>
  rename: (title: string) => Promise<unknown>
}

/** 只列服务真正用到的那几个方法，避免把整个 ManagedProcess 搬进来。 */
export interface QqRuntimeProcess {
  start: (spec: { name: string; command: string; args: string[]; cwd: string }) => { ok: boolean; error?: string }
  restart: (spec: { name: string; command: string; args: string[]; cwd: string }) => Promise<{ ok: boolean; error?: string }>
  stop: () => Promise<{ ok: boolean; error?: string }>
}

export interface QqRuntimeSnowluma {
  dir: () => string
  setDir: (dir: string) => void
  manager: QqRuntimeProcess
  openBrowser: (url: string) => void
  checkUpdate?: () => Promise<{ ok: boolean; latest?: string; url?: string; error?: string }>
}

export interface QqAdminRuntime {
  bridge?: QqRuntimeBridge
  workspace?: QqRuntimeWorkspace
  snowluma?: QqRuntimeSnowluma
  /** 宿主配置 `qq.contacts[].maxPerHour` 的键值表（`private:<id>` → 数），供「继承值」显示。 */
  hostContactLimits?: () => Record<string, number>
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
      if (settings.prepareAccess !== undefined) settings.prepareAccess(proposed)
      if (mode === 'clear') {
        await settings.overlay.clearAccess(expectedRevision)
      } else {
        await settings.overlay.saveAccess(
          {
            owner: nextOwner,
            extra: nextExtra,
            groups: nextGroups,
          },
          expectedRevision,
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
  async renameWorkspace(raw: unknown): Promise<QqAdminResult> {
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
      const snapshot = await workspace.rename(rawTitle)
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

  /** 桥接的四个动作。`test` 只读快照判连接，不发消息。 */
  async bridgeAction(kind: 'connect' | 'disconnect' | 'reconnect' | 'test'): Promise<QqAdminResult> {
    const bridge = this.#runtime?.bridge
    if (bridge === undefined) {
      return { status: 503, body: { ok: false, available: false, error: 'unavailable' } }
    }
    try {
      if (kind === 'connect') {
        bridge.connect()
        return { status: 200, body: { ok: true } }
      }
      if (kind === 'disconnect') {
        await bridge.disconnect()
        return { status: 200, body: { ok: true } }
      }
      if (kind === 'reconnect') {
        bridge.reconnect()
        return { status: 200, body: { ok: true } }
      }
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
   * SnowLuma 的五个进程动作。
   *
   * 停止与重启必须带 `confirm: true`：这两个动作会打断正在进行的对话，
   * 不该被一次误点或一个拼错的请求触发。
   */
  async snowlumaAction(kind: 'start' | 'restart' | 'stop' | 'webui' | 'check', raw: unknown): Promise<QqAdminResult> {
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
      ? await snowluma.manager.restart(launch)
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
}

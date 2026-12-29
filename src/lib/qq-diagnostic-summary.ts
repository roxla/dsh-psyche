/**
 * QQ Tab 诊断事件的**只读汇总**（QQ-UI-6a 第二批）。
 *
 * 与 `qq-diagnostics.ts`（逐条事件环形缓冲、用于「事件流」列表）分工不同：这里不记事件，
 * 只把八类事实各取一次权威数据源，聚合成一张「当前状态」表。
 *
 * 第 113/8 轮批准「统一只读聚合器」，理由写在这里以免以后被改回多套取数逻辑：每类各写一套
 * 取数，就会长成第二个事实来源，把「配置 / 页面 / 运行时」三份事实的问题扩大到八份。
 *
 * 约束（对应 DG 行为锁）：
 *   - DG-01 八类各读一次权威数据源，`source` 字段原样告诉用户「这个数是哪儿来的」；
 *   - DG-02 单个数据源抛异常只影响它自己：其余七类照常返回，该类标 `unavailable`；
 *   - DG-03 缺数据标 `unavailable` + 「未接入」，**绝不造 0**；
 *   - DG-04 只读：不写配置、不触发 apply（调用方负责把源接成只读读取器）；
 *   - DG-05 运行时不可信时额度不得报「已启用」，改报「未验证」；
 *   - DG-06 不枚举其他聊天对象：对象标识一律掩码，只给数量与结论；
 *   - DG-07 自动摘要生产接线未完成时不得显示「正常」；
 *   - DG-08 区分「进程启动以来累计」与「当前值」，每类都写明口径；
 *   - DG-09 聚合结果里不得出现令牌、密钥等凭证。
 */

import { qqAccountOfSession, qqTargetOf, sameQqAccessProof, type QqBridge } from './qq-bridge.js'

type DigestBridge = Pick<QqBridge, 'accessProof'>
type DigestView = {
  status: string
  pendingTurns: number | null
  blockingReason: string | null
  lastPlanAt: string
}

/** 只保留一份视图。凭据和绑定信息留在闭包中，读时重新核验。 */
export function createQqDigestPlanView() {
  type Allowed = (bindingId: string, sessionRef: string) => boolean
  let current: ((bridge: DigestBridge | null, allowed: Allowed) => DigestView | null) | null = null
  return {
    clear() { current = null },
    remember(bridge: DigestBridge | null, bindingId: string, sessionRef: string, fields: DigestView) {
      current = null
      const account = qqAccountOfSession(sessionRef)
      const target = qqTargetOf(sessionRef)
      if (!bridge || !account || !target) return
      const proof = bridge.accessProof(target)
      if (!proof || proof.accountId !== account) return
      const { status, pendingTurns, blockingReason, lastPlanAt } = fields
      current = (live, allowed) => live === bridge && allowed(bindingId, sessionRef) &&
        sameQqAccessProof(live.accessProof(target), proof)
        ? { status, pendingTurns, blockingReason, lastPlanAt } : null
    },
    read(bridge: DigestBridge | null, allowed: Allowed) {
      try {
        const result = current?.(bridge, allowed) ?? null
        if (result === null) current = null
        return result
      } catch {
        current = null
        return null
      }
    },
  }
}

export type QqSummaryState = 'ok' | 'warn' | 'unavailable'

/** 口径：累计（本进程启动以来）还是当前值（此刻的面）。 */
export type QqSummaryWindow = 'cumulative' | 'current'

export interface QqSummaryItem {
  label: string
  value: string
}

export interface QqSummarySection {
  id: 'bridge' | 'access' | 'policy' | 'quota' | 'workspace' | 'capture' | 'digest' | 'reminder'
  title: string
  state: QqSummaryState
  /** 权威数据源，页面原样显示。 */
  source: string
  window: QqSummaryWindow
  summary: string
  items: QqSummaryItem[]
  /** 取值说明（缺数据的原因写这里，不写成 0）。 */
  note?: string
}

interface BridgeLike {
  running: boolean
  connection: string
  accountOnline: boolean | null
  allowFromOwner: string | null
  allowFromExtra: string[]
  allowFromGroups: string[]
  counts: Record<string, number>
  lastHeartbeatAt: string | null
  lastMessageAt: string | null
}

export interface QqSummarySources {
  bridge?: () => BridgeLike | null
  policy?: () => { status: string; items: Array<{ key: string; inWindow: boolean; source: string }> } | null
  quota?: () => { maxPerHour: number | null; suppressed: number | null; trusted?: boolean; trustReason?: string } | null
  workspace?: () => { state?: string; label?: string; expectedTitle?: string | null; readAt?: string | null } | null
  capture?: () => { received?: number; stored?: number; skipped?: number } | null
  digest?: () => {
    status?: string
    pendingTurns?: number | null
    blockingReason?: string | null
    lastPlanAt?: string | null
    /** 生产接线是否真的接通（C2-2D 未完成时必须 false，不允许假装正常）。 */
    workerWired?: boolean
  } | null
  reminder?: () => { pending?: number; delivered?: number; failed?: number } | null
  /**
   * 权限配置概览（第 122/8 轮：并入「访问权限」诊断，不新增模块）。
   * 只给数量，不给对象——诊断页不该成为第二份联系人列表。
   */
  permission?: () => { blocked: number; revoked: number; pendingRegrant: number; cleanup?: number } | null
}

const UNAVAILABLE = '未接入（不显示推算值）'

function unavailable(
  id: QqSummarySection['id'],
  title: string,
  reason: string,
  window: QqSummaryWindow = 'current',
): QqSummarySection {
  return { id, title, state: 'unavailable', source: reason, window, summary: UNAVAILABLE, items: [] }
}

function numberText(value: number | undefined | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '未接入'
}

/**
 * DG-06：不枚举其他聊天对象。对象键形如 `private:695115698` / `group:70001`，
 * 只保留后 4 位，避免诊断页把整份联系人列表泄露给旁观者。
 */
export function maskTargetKey(key: string): string {
  const at = key.indexOf(':')
  const kind = at < 0 ? '' : key.slice(0, at)
  const id = at < 0 ? key : key.slice(at + 1)
  const label = kind === 'group' ? '群' : kind === 'private' ? '私聊' : '对象'
  const tail = id.length <= 4 ? id.slice(-2) : id.slice(-4)
  return `${label} ***${tail === '' ? '?' : tail}`
}

/** 汇总只读桥接小时限额和抑制计数，分钟及每日设置由联系人策略页提供。 */
export function quotaCapabilityRows(counts: { maxPerHour: number | null; suppressed: number | null; trusted?: boolean } | null): QqSummaryItem[] {
  const hourly = counts?.maxPerHour
  return [
    {
      label: '每小时发言限制',
      value: counts?.trusted === false ? '运行时未核验'
        : hourly == null ? '未配置（基础能力已具备）' : `已启用，上限 ${hourly} 条/小时`,
    },
    { label: '已抑制条数', value: numberText(counts?.trusted === false ? null : counts?.suppressed) },
  ]
}

/**
 * DG-09：异常原文里可能夹着令牌、Bearer、`token=` 查询串或请求头值。
 * 统一在这里脱敏，调用方不许把 `error.message` 原样塞进页面。
 */
export function sanitizeDiagnosticText(text: string): string {
  return text
    .replace(/\b[0-9a-f]{32,}\b/gi, '***')
    .replace(/\bsk-[A-Za-z0-9._-]{6,}\b/gi, '***')
    .replace(/(token|access_token|password|secret|authorization)\s*[:=]\s*\S+/gi, '$1=***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
    .replace(/\bx-psyche-admin(-session)?\b\s*[:=]?\s*\S*/gi, 'x-psyche-admin=***')
}

/**
 * DG-02：一个源抛异常，只能把它自己标成不可用。
 * 不用 try/catch 包整体——那样一处坏掉整页变 500，用户什么都看不到。
 */
function readSource<T>(read: (() => T | null) | undefined, label: string): { ok: true; value: T | null } | { ok: false; reason: string } {
  if (read === undefined) return { ok: true, value: null }
  try {
    return { ok: true, value: read() ?? null }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `${label}读取失败：${sanitizeDiagnosticText(message)}` }
  }
}

/** 八类聚合。顺序固定：页面按这个顺序渲染，测试也按这个顺序断言。 */
export function collectQqDiagnosticSummary(sources: QqSummarySources): QqSummarySection[] {
  const sections: QqSummarySection[] = []

  // 1. QQ 接入
  const bridgeRead = readSource(sources.bridge, '桥接快照')
  if (!bridgeRead.ok) {
    sections.push(unavailable('bridge', 'QQ 接入', bridgeRead.reason))
  } else if (bridgeRead.value === null) {
    sections.push(unavailable('bridge', 'QQ 接入', '桥接快照'))
  } else {
    const bridge = bridgeRead.value
    const st = bridge.counts
    sections.push({
      id: 'bridge',
      title: 'QQ 接入',
      state: bridge.connection === 'connected' ? 'ok' : 'warn',
      source: '桥接快照（SnowLuma / OneBot 连接与桥接计数）',
      window: 'cumulative',
      summary: `连接 ${bridge.connection}${bridge.running ? '' : '（桥未运行）'}`,
      items: [
        { label: '账号在线', value: bridge.accountOnline === null ? '未知' : bridge.accountOnline ? '在线' : '离线' },
        { label: '最近心跳', value: bridge.lastHeartbeatAt ?? '无' },
        { label: '最近入站', value: bridge.lastMessageAt ?? '无' },
        { label: '收到 / 投递', value: `${numberText(st.received)} / ${numberText(st.delivered)}` },
        { label: '发送错误', value: numberText(st.sendErrors) },
      ],
      note: '计数为本进程启动以来累计值。',
    })
  }

  // 2. 访问权限（含黑名单 / 撤权 / 待重新授权；第 122/8 轮要求并入本类，不新增模块）
  const permissionRead = readSource(sources.permission, '权限配置')
  const permission = permissionRead.ok ? permissionRead.value : null
  const permissionItems: QqSummaryItem[] =
    permission === null
      ? []
      : [
          { label: '黑名单', value: String(permission.blocked) },
          { label: '已撤权', value: String(permission.revoked) },
          { label: '待重新授权', value: String(permission.pendingRegrant) },
          // BL-07-C：撤权后待人工复查的会话（宿主无删除/归档 API，只能记账提示）。
          { label: '待复查会话', value: String(permission.cleanup ?? 0) },
        ]
  const pendingRegrant = permission === null ? 0 : permission.pendingRegrant
  const pendingCleanup = permission === null ? 0 : permission.cleanup ?? 0
  const bridgeValue = bridgeRead.ok ? bridgeRead.value : null
  if (!bridgeRead.ok && permission === null) {
    sections.push(unavailable('access', '访问权限', bridgeRead.ok ? '权限配置' : bridgeRead.reason, 'cumulative'))
  } else if (bridgeValue === null && permission === null) {
    sections.push(unavailable('access', '访问权限', '准入计数', 'cumulative'))
  } else {
    const bridge = bridgeValue
    const st = bridge?.counts ?? {}
    const rejected = st.rejected ?? 0
    sections.push({
      id: 'access',
      title: '访问权限',
      state: pendingRegrant > 0 || pendingCleanup > 0 || rejected > 0 ? 'warn' : 'ok',
      source: '桥接准入计数（实际准入 / 拒绝 / 撤销结果）+ 覆盖层权限配置',
      window: 'cumulative',
      summary:
        bridge === null
          ? `桥接未运行 · 黑名单 ${permission?.blocked ?? 0} 个对象`
          : `Owner ${bridge.allowFromOwner === null ? '未配置' : '已配置'} · 私聊白名单 ${bridge.allowFromExtra.length} · 群白名单 ${bridge.allowFromGroups.length}`,
      items: [
        { label: '被拒绝', value: numberText(st.rejected) },
        { label: '拒绝回复', value: numberText(st.rejectReplies) },
        { label: '越界丢弃', value: numberText(st.outOfScopeDrops) },
        ...permissionItems,
      ],
      note:
        pendingRegrant > 0
          ? `有 ${pendingRegrant} 个对象等待重新授权：解除黑名单不会恢复权限，请到联系人策略页逐个确认。只给数量，不列对象——避免把别人暴露在诊断页里。计数为本进程启动以来累计值。`
          : '只给数量，不列被拒对象——避免把别人暴露在诊断页里。计数为本进程启动以来累计值。',
    })
  }

  // 3. 回复策略（读生效状态，不重算）
  const policyRead = readSource(sources.policy, '生效快照')
  if (!policyRead.ok) {
    sections.push(unavailable('policy', '回复策略', policyRead.reason))
  } else if (policyRead.value === null) {
    sections.push(unavailable('policy', '回复策略', '生效快照'))
  } else {
    const policy = policyRead.value
    const blocked = policy.items.filter((entry) => entry.inWindow === false)
    sections.push({
      id: 'policy',
      title: '回复策略',
      state: policy.status === 'applied' ? 'ok' : 'warn',
      source: '桥接实际生效快照 + 回复窗判定',
      window: 'current',
      summary:
        policy.status === 'applied'
          ? `配置已生效 · ${blocked.length}/${policy.items.length} 个对象此刻不在窗内`
          : policy.status === 'failed'
            ? '配置应用失败，已暂停收发'
            : policy.status === 'pending'
              ? '配置待应用'
              : '生效状态未验证',
      items: policy.items.slice(0, 12).map((entry) => ({
        label: maskTargetKey(entry.key),
        value: `${entry.inWindow ? '允许' : '不允许'}（${entry.source}）`,
      })),
      note: policy.items.length > 12 ? `仅列出前 12 个对象（共 ${policy.items.length} 个）。` : undefined,
    })
  }

  // 4. 发言额度
  const quotaRead = readSource(sources.quota, '联系人策略额度')
  if (!quotaRead.ok) {
    sections.push(unavailable('quota', '发言额度', quotaRead.reason, 'cumulative'))
  } else if (quotaRead.value === null) {
    sections.push(unavailable('quota', '发言额度', '联系人策略额度', 'cumulative'))
  } else {
    const quota = quotaRead.value
    const untrusted = quota.trusted === false
    sections.push({
      id: 'quota',
      title: '发言额度',
      state: untrusted ? 'warn' : quota.maxPerHour === null ? 'warn' : 'ok',
      source: '联系人策略 maxPerHour + 桥接抑制计数',
      window: 'cumulative',
      // DG-05：运行时不可信时，磁盘里的「已启用」不能当成正在生效。
      summary: untrusted
        ? `未验证（${quota.trustReason ?? '运行时配置不可信'}）`
        : quota.maxPerHour === null
          ? '小时限额未配置（能力已具备）'
          : `小时限额 ${quota.maxPerHour} 条`,
      items: quotaCapabilityRows(quota),
      note: untrusted
        ? '配置未成功应用或桥接未连接时，页面不按磁盘配置宣称额度已生效；抑制条数也无法确认。'
        : '分钟和每日额度可在「联系人策略」查看。',
    })
  }

  // 5. 会话登记
  const workspaceRead = readSource(sources.workspace, '工作区快照')
  if (!workspaceRead.ok) {
    sections.push(unavailable('workspace', '会话登记', workspaceRead.reason))
  } else if (workspaceRead.value === null) {
    sections.push(unavailable('workspace', '会话登记', '工作区快照'))
  } else {
    const workspace = workspaceRead.value
    sections.push({
      id: 'workspace',
      title: '会话登记',
      state: workspace.state === 'registered' ? 'ok' : workspace.state === 'unavailable' ? 'unavailable' : 'warn',
      source: '工作区卡快照（五态 + 登记回执 + 成员核验）',
      window: 'current',
      summary: workspace.label ?? workspace.state ?? '未知',
      items: [
        { label: '显示名', value: workspace.expectedTitle ?? '未设置' },
        { label: '读回时间', value: workspace.readAt ?? '无' },
      ],
      note: '工作区配置成功不等于目标会话已登记成功；成员核验看会话 ID，不看成员数量。',
    })
  }

  // 6. 记忆采集
  const captureRead = readSource(sources.capture, 'CaptureHost 计数')
  if (!captureRead.ok) {
    sections.push(unavailable('capture', '记忆采集', captureRead.reason, 'cumulative'))
  } else if (captureRead.value === null) {
    sections.push(unavailable('capture', '记忆采集', 'CaptureHost 计数', 'cumulative'))
  } else {
    const capture = captureRead.value
    sections.push({
      id: 'capture',
      title: '记忆采集',
      state: 'ok',
      source: 'CaptureHost 真实采集结果',
      window: 'cumulative',
      summary: `收到 ${numberText(capture.received)} · 落库 ${numberText(capture.stored)}`,
      items: [{ label: '跳过（重复）', value: numberText(capture.skipped) }],
      note: '只统计本进程启动以来的采集调用，属累计值；重启归零，不跨重启累加。',
    })
  }

  // 7. 自动摘要
  const digestRead = readSource(sources.digest, '摘要规划结果')
  if (!digestRead.ok) {
    sections.push(unavailable('digest', '自动摘要', digestRead.reason, 'cumulative'))
  } else if (digestRead.value === null) {
    sections.push(unavailable('digest', '自动摘要', '规划结果与阻塞状态', 'cumulative'))
  } else {
    const digest = digestRead.value
    const blocked = typeof digest.blockingReason === 'string' && digest.blockingReason !== ''
    // DG-07：规划成功 ≠ worker 接通。接线没做完时不许显示「正常」。
    const wired = digest.workerWired !== false
    sections.push({
      id: 'digest',
      title: '自动摘要',
      state: !wired ? 'warn' : blocked ? 'warn' : digest.status === 'ready' ? 'ok' : 'warn',
      source: '实际规划结果、blocking 与执行状态',
      window: 'cumulative',
      summary: blocked
        ? `受阻：${digest.blockingReason}`
        : !wired
          ? '规划可用，生产执行接线未完成（C2-2D 待实施）'
          : `状态 ${digest.status ?? '未知'}`,
      items: [
        { label: '待摘要轮数', value: numberText(digest.pendingTurns) },
        { label: '最近规划', value: digest.lastPlanAt ?? '无' },
      ],
      note: !wired
        ? '有规划记录不代表摘要任务真的会跑：当前没有消费摘要任务的 worker，摘要不会自动完成。'
        : '最近一次规划仅代表入队结论，不代表已完成。规划发生在两处：绑定后符合条件的新采集，以及宿主启动时的积压恢复——绑定之前采集的消息不会自动重扫。',
    })
  }

  // 8. 提醒投递
  const reminderRead = readSource(sources.reminder, '提醒投递状态')
  if (!reminderRead.ok) {
    sections.push(unavailable('reminder', '提醒投递', reminderRead.reason))
  } else if (reminderRead.value === null) {
    sections.push(unavailable('reminder', '提醒投递', 'Reminder / Outbox 投递状态'))
  } else {
    const reminder = reminderRead.value
    sections.push({
      id: 'reminder',
      title: '提醒投递',
      state: (reminder.failed ?? 0) > 0 ? 'warn' : 'ok',
      source: 'Reminder / Outbox 投递状态',
      window: 'current',
      summary: `待投递 ${numberText(reminder.pending)} · 已投递 ${numberText(reminder.delivered)}`,
      items: [{ label: '失败', value: numberText(reminder.failed) }],
      note: '成功 / 失败条数尚未接入时为「未接入」，不是 0。',
    })
  }

  return sections
}

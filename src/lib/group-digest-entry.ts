// C2-2D（群摘要第 5 片）：群采集成功后的**生产规划入口**闸门。
//
// 背景：私聊在采集成功后调 `planDigestFromIngest`（v29.179），群聊直到 v29.189
// 都只在存储侧有可信时间、账号化 `session_ref` 与 `qq-turn` 轮次，**没有任何规划调用**，
// 因此群摘要永远不建作业。
//
// 为什么入口要自带闸门，而不是采集后无条件规划（评审第 37 轮定：无路由不建作业）：
// 1. 采集成功只表示「这条可以落库」，不是「可以建摘要作业」。授权复核
//    （`digest-authz.ts`）在 claim/send 还有两道，但作业一旦建出来，撤销授权后
//    它会一直躺在队列里、被反复领取/延期。
// 2. 群会话平时没有活 Agent，`resolveDigestRoute` 读不到 provider/model；而 worker
//    对「拿不到路由」是 `releaseClaim` 延期（`digest-worker.ts:195`），不是失败。
//    无条件建作业等于造一个永远推不动的 pending，把规划口变成一个积压源。
//    代价是「群一直安静、路由一直回不来」时摘要会延后——这是本版接受的时效边界。
//
// 作用域必须完整：群会话的归属不是网上传的 `selfId`，而是**本次留存来源自己记下的**
// 账号与群号。两者不一致时说明采集与规划之间账号换过（或来源被改），此时不建作业。
// 真正的绑定核对仍在规划器里（`planDigestScopeFromCapture` + `planDigestJob`），
// 这里只保证「送进去的会话 id 是这条来源自己的」。

import type { Db } from './adapter.js'
import { digestGroupAccountMatches } from './digest-authz.js'
import { qqAccountOfSession, qqSessionIdFor, qqTargetOf, qqTrustedAccountId } from './qq-bridge.js'

export type GroupDigestSkipReason =
  /** 同一条消息重放：采集没新增行，不重复规划。 */
  | 'replayed'
  /** 未留存（未 @、未点名、未回复机器人）：没有新增 Source，无素材可摘。 */
  | 'not-retained'
  /** 拿不出可信登录账号：群会话无法账号化，归属不可证。 */
  | 'no-account'
  /** 留存来源记下的账号/群号与本次入站不一致：归属不可信，不建作业。 */
  | 'source-mismatch'
  /** 该群此刻已不在允许处理的白名单里。 */
  | 'group-not-allowed'
  /** 该群会话没有可用模型路由（没有活 Agent / 读不到 provider·model）。 */
  | 'no-route'

/** 留存来源自己记下的归属（不取入站自报值）。 */
export interface RetainedGroupSourceFacts {
  readonly sessionRef: string
  readonly account: string
  readonly groupId: string
}

export interface GroupDigestEntryInput {
  /** 采集结果：是否重放。 */
  readonly replayed: boolean
  /** 采集结果：新增的 Source id（未留存时为 null）。 */
  readonly sourceId: string | null
  /** 入站自报的登录账号（还未过「可信」判定）。 */
  readonly selfId: string | null | undefined
  /** 群号。 */
  readonly groupId: string
  /** 入站自带的原始事件时间；缺失传 null，不要拿接收时间兜底。 */
  readonly eventAt: string | null
  /** 此刻该群是否仍允许处理（`qqBridge.isGroupAllowed`）。 */
  readonly groupAllowed: boolean
  /** 会话是否已有可用模型路由；抛错按「不可用」处理。 */
  readonly routeAvailable: (sessionRef: string) => boolean
  /** 留存来源的归属事实；未留存或读不出时为 null。 */
  readonly sourceFacts: RetainedGroupSourceFacts | null
}

export type GroupDigestEntryDecision =
  | { readonly plan: false; readonly reason: GroupDigestSkipReason }
  | { readonly plan: true; readonly sessionRef: string; readonly eventAt: string | null }

/**
 * 按固定顺序判定「这条群消息要不要触发摘要规划」。
 *
 * 顺序即优先级，且都是失败关闭（评审第 37 轮定的口径）：
 * 重放 → 未留存 → 无可信账号 → 留存来源不符 → 群已撤权 → 无路由 → 可以规划。
 *
 * - 重放排第一：它不会新增素材，先短路掉，避免任何闸门副作用（路由探测）被重复触发。
 * - 撤权排在路由前：授权是「能不能做」，路由只是「现在做不做得动」；
 *   授权都不过时不该去问路由，否则日志会把「已撤权」记成「没路由」。
 * - 来源不符排在撤权前：它先说明「这条来源不属于当前账号的这个群」，
 *   比「群还在不在白名单」更根本。
 */
export function decideGroupDigestEntry(input: GroupDigestEntryInput): GroupDigestEntryDecision {
  if (input.replayed) return { plan: false, reason: 'replayed' }
  if (typeof input.sourceId !== 'string' || input.sourceId.trim() === '') {
    return { plan: false, reason: 'not-retained' }
  }
  const account = qqTrustedAccountId(input.selfId)
  if (account === '') return { plan: false, reason: 'no-account' }
  const facts = input.sourceFacts ?? null
  const groupId = input.groupId.trim()
  if (facts === null || facts.account !== account || facts.groupId !== groupId) {
    return { plan: false, reason: 'source-mismatch' }
  }
  if (input.groupAllowed !== true) return { plan: false, reason: 'group-not-allowed' }
  const sessionRef = qqSessionIdFor({ kind: 'group', groupId }, account)
  if (facts.sessionRef !== sessionRef) return { plan: false, reason: 'source-mismatch' }
  let routeReady = false
  try {
    routeReady = input.routeAvailable(sessionRef) === true
  } catch {
    // 路由探测失败不能当成「有路由」：宁可这一轮不排，也不要建一个跑不动的作业。
    routeReady = false
  }
  if (!routeReady) return { plan: false, reason: 'no-route' }
  const rawAt = typeof input.eventAt === 'string' ? input.eventAt.trim() : ''
  return { plan: true, sessionRef, eventAt: rawAt === '' ? null : rawAt }
}

/**
 * 读「本次留存来源自己记下的归属」。
 *
 * 为什么不直接用入站参数：入站参数是这一次网口上说的，来源是落库时记的；
 * 规划必须用后者，才能保证「给哪个账号的哪个群建作业」有据可查。
 * 读不出或形态不对（旧形态没有账号段）一律返回 null，由闸门按来源不符拒绝。
 */
export function readRetainedGroupSourceFacts(db: Db, sourceId: string): RetainedGroupSourceFacts | null {
  const row = db.get<{ session_ref?: string | null }>('SELECT session_ref FROM sources WHERE source_id = ?', [sourceId])
  if (row === undefined || row === null) return null
  const sessionRef = String(row.session_ref ?? '').trim()
  if (!sessionRef.startsWith('qq-group-')) return null
  const account = qqAccountOfSession(sessionRef)
  const target = qqTargetOf(sessionRef)
  if (account === null || account === '' || target === null || target.kind !== 'group') return null
  const groupId = target.groupId.trim()
  if (groupId === '') return null
  return { sessionRef, account, groupId }
}

export interface GroupDigestRuntime {
  /** 已打开的主库。 */
  readonly db: Db
  /** 会话是否已有可用模型路由；抛错按不可用处理。 */
  readonly routeAvailable: (sessionRef: string) => boolean
  /** 真正建作业：作用域解析与作业资格由调用方（规划器）负责。 */
  readonly plan: (sessionRef: string, eventAt: string | null) => void
  /** 诊断输出；传 null 表示不记录。 */
  readonly log?: { info?(line: string): void; warn?(line: string): void } | null
}

/**
 * 生产入口：读来源归属 → 过闸 → 调规划器。返回值永远只是判定结果。
 *
 * 两条与采集结果的契约：
 * 1. 规划抛错只记日志，**不向调用方抛**——采集已经成功了，不能因为摘要排不出去而回滚；
 * 2. 重放/未留存不记 info，避免群消息密集时把日志刷满。
 */
export function runGroupDigestEntry(
  input: Omit<GroupDigestEntryInput, 'sourceFacts'>,
  runtime: GroupDigestRuntime,
): GroupDigestEntryDecision {
  const sourceFacts =
    typeof input.sourceId === 'string' && input.sourceId.trim() !== ''
      ? readRetainedGroupSourceFacts(runtime.db, input.sourceId)
      : null
  const decision = decideGroupDigestEntry({ ...input, sourceFacts })
  if (!decision.plan) {
    if (decision.reason !== 'replayed' && decision.reason !== 'not-retained') {
      runtime.log?.info?.(`[psyche][digest] 群规划跳过（${decision.reason}）`)
    }
    return decision
  }
  try {
    runtime.plan(decision.sessionRef, decision.eventAt)
  } catch (error) {
    // 规划异常不影响采集结果；这里只留一条 warn，下一轮合格消息会再触发。
    runtime.log?.warn?.(
      `[psyche][digest] 群摘要规划入口异常（不影响采集）：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return decision
}

export interface GroupResumeScopeInput {
  /** 待恢复的绑定所属会话（`qq-group-<账号>-<群号>` 或私聊/桌面会话）。 */
  readonly sessionRef: string
  /** 此刻的可信登录账号；未知时传空串。 */
  readonly currentAccount: string
  /** 「这台机器此刻允许处理哪些群」。 */
  readonly groupAllowed: (groupId: string) => boolean
  /** 该会话是否已有可用模型路由；抛错按不可用处理。 */
  readonly routeAvailable: (sessionRef: string) => boolean
}

/**
 * 启动恢复能不能给这条绑定新建群作业（评审第 38 轮第 1 条）。
 *
 * 与采集后入口的区别：这里没有「本次留存来源」，只能看绑定自己。因此三道都要过，
 * 且顺序与 `digest-worker` 的授权复核一致（账号归属 → 群白名单 → 路由）：
 * - 账号归属：绑定的账号必须等于**当前**可信账号。甲建的绑定、进程后来换上乙的登录态，
 *   乙的白名单不能替甲这份绑定背书（`digest-authz.ts` 的同一判定）；
 * - 旧形态会话（`qq-group-<群号>`）缺账号段 → 不可证 → 跳过；
 * - 当前账号未知 → 跳过（失败关闭）；
 * - 私聊/桌面绑定不归这里管，直接放行。
 */
export function groupResumeScopeAllows(input: GroupResumeScopeInput): boolean {
  if (!input.sessionRef.startsWith('qq-group-')) return true
  const target = qqTargetOf(input.sessionRef)
  if (target === null || target.kind !== 'group') return false
  if (!digestGroupAccountMatches({ sessionRef: input.sessionRef, currentAccount: input.currentAccount })) {
    return false
  }
  try {
    if (input.groupAllowed(target.groupId) !== true) return false
  } catch {
    return false
  }
  try {
    return input.routeAvailable(input.sessionRef) === true
  } catch {
    return false
  }
}

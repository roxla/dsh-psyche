/**
 * Owner 裁决（队列侧）：把「队列行的结论」和「额度行的结论」写进同一个事务。
 *
 * 为什么必须在一个事务里：队列说「已送达」而额度还挂 `unknown`，等于这笔用量永远占着窗口；
 * 反过来，额度退了额而队列还挂着 `unknown`，这条回复就没有结论。任一侧失败就整体回滚。
 *
 * 为什么「查」也在事务里（第 208 轮第 1 条）：先查后写会留下一个窗口——查询时只有一条候选，
 * 写入前另一账号又落了一条，对第一条做状态 CAS 是发现不了的。所以事务里重读队列行、
 * 重算候选、再核对一次「候选的账号 + 原目标 + 投递键」是否与账本里的键**逐字节相等**，
 * 核对通过才写两侧。事务是 `BEGIN IMMEDIATE`（见 `packages/core/src/adapter.ts`），
 * 读进来的这一份在本事务内不会被别人改掉。
 *
 * 为什么可能「拒绝裁决」而不是硬选：队列行里没有登录账号，提醒的额度行要按
 * 「对端号 + `|inreminder:<id>|reminder|s0` 后缀」去找；找到 0 条或多条都说明
 * 无法唯一还原原投递，这时**保持原状态**并回报原因，不许挑一行猜。
 */
import type { QqReplyOutboxRow, QqReplyOutboxStore } from 'dsh-psyche-core'
import { qqReplyDeliveryKey, type QqQuotaLedger } from './qq-quota.js'

/** 只需要事务与读能力；便于单测直接塞真库。 */
export interface OwnerRulingDb {
  transaction<T>(fn: () => T): T
}

export interface OwnerRulingInput {
  db: OwnerRulingDb
  store: Pick<QqReplyOutboxStore, 'get' | 'applyUnknownVerdictWithinTransaction'>
  ledger: Pick<QqQuotaLedger, 'findReminderCandidates' | 'settleUnknownInTx'>
  replyId: string
  verdict: 'received' | 'not-received'
  by: string
  /** 测试用入口栅栏：两个独立执行上下文在这里对齐后再同时进入事务，
   *  用来证明「相反裁决请求在时间上重叠」。生产不传。 */
  entryBarrier?: () => void
  now?: string
}

export type OwnerRulingResult =
  | { status: 'resolved'; replyId: string; reservationId: string; quotaState: 'sent' | 'released' }
  | { status: 'not-found'; reason: string }
  | { status: 'unresolved'; reason: string }
  | { status: 'conflict'; reason: string }

const QUOTA_REASON = { received: 'owner-received', 'not-received': 'owner-not-received' } as const

/** 一条候选是否就是这条队列行自己的那次投递（账号 + 原目标 + 键逐字节相等）。 */
function candidateMatchesRow(
  candidate: { accountId: string; deliveryKey: string },
  row: QqReplyOutboxRow,
): boolean {
  if (row.reminderId === null) return false
  const expected = qqReplyDeliveryKey({
    accountId: candidate.accountId,
    kind: 'private',
    peerId: row.stableUserId,
    inReplyTo: `reminder:${row.reminderId}`,
    purpose: 'reminder',
    segment: 0,
  })
  return candidate.deliveryKey === expected
}

/**
 * 裁决一条待裁决的回复。
 *
 * 全部读写都在同一个事务里：先重读队列行、再重算候选并做键级核对，
 * 核对不通过就**不写任何东西**并回报原因；核对通过才写队列侧与额度侧，
 * 任一侧不成功都抛出去让整笔回滚。
 */
export function resolveOwnerRuling(input: OwnerRulingInput): OwnerRulingResult {
  let outcome: OwnerRulingResult | null = null

  input.entryBarrier?.()

  try {
    input.db.transaction(() => {
      const row: QqReplyOutboxRow | undefined = input.store.get(input.replyId)
      if (row === undefined) {
        outcome = { status: 'not-found', reason: 'reply-missing' }
        return
      }
      if (row.status !== 'unknown') {
        outcome = { status: 'conflict', reason: `reply-${row.status}` }
        return
      }
      if (row.reminderId === null) {
        // 普通回复目前没有可复原的投递身份（没有登录账号落库），不猜。
        outcome = { status: 'unresolved', reason: 'delivery-identity-missing' }
        return
      }

      const candidates = input.ledger.findReminderCandidates(row.stableUserId, row.reminderId)
      if (candidates.length === 0) {
        outcome = { status: 'unresolved', reason: 'quota-row-missing' }
        return
      }
      if (candidates.length > 1) {
        outcome = { status: 'unresolved', reason: 'quota-row-ambiguous' }
        return
      }
      const candidate = candidates[0]!
      if (!candidateMatchesRow(candidate, row)) {
        // 唯一候选的键和这条行算出来的键不一致：说明它不是这笔投递的额度行。
        outcome = { status: 'unresolved', reason: 'quota-identity-mismatch' }
        return
      }
      if (candidate.state !== 'unknown') {
        outcome = { status: 'unresolved', reason: `quota-${candidate.state}` }
        return
      }

      const quotaVerdict: 'sent' | 'released' = input.verdict === 'received' ? 'sent' : 'released'
      input.store.applyUnknownVerdictWithinTransaction(row, input.verdict, input.by, input.now)
      const settled = input.ledger.settleUnknownInTx(
        candidate.reservationId,
        quotaVerdict,
        QUOTA_REASON[input.verdict],
      )
      if (!settled) {
        // 抛出去让队列侧一起回滚：不能出现「队列有结论、额度没结论」。
        throw new Error('quota-settle-missed')
      }
      outcome = {
        status: 'resolved',
        replyId: input.replyId,
        reservationId: candidate.reservationId,
        quotaState: quotaVerdict,
      }
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { status: 'conflict', reason }
  }

  return outcome ?? { status: 'unresolved', reason: 'nothing-decided' }
}

/**
 * Owner 裁决（队列侧）：编排层的行为。
 *
 * 这套用替身对象，锁的是「编排」本身——顺序、唯一性要求、以及任一侧失败时整体回滚。
 * 两侧各自的 SQL 语义已由 `qq-reply-outbox`（队列）与 `qq-quota`（额度）自己的套件覆盖，
 * 这里不重复造真库夹具。
 */
import { resolveOwnerRuling } from '../dist/lib/qq-owner-ruling.js'

let passed = 0
let failed = 0

function check(name: string, ok: boolean): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  console.error(`✗ ${name}`)
}

type Candidate = { reservationId: string; accountId: string; deliveryKey: string; state: string }
type ReplySeed = { replyId: string; status: string; reminderId: string | null; stableUserId: string }

interface Harness {
  input: any
  state: { replyStatus: string; quotaStates: Record<string, string>; writes: string[] }
}

function makeHarness(options: {
  reply: ReplySeed | null
  candidates: Candidate[]
  settleMissed?: boolean
  verdictThrows?: boolean
}): Harness {
  const state = {
    replyStatus: options.reply?.status ?? 'missing',
    quotaStates: Object.fromEntries(options.candidates.map((c) => [c.reservationId, c.state])) as Record<string, string>,
    writes: [] as string[],
  }
  const db = {
    transaction<T>(fn: () => T): T {
      const before = { ...state, quotaStates: { ...state.quotaStates }, writes: [...state.writes] }
      try {
        return fn()
      } catch (error) {
        state.replyStatus = before.replyStatus
        state.quotaStates = before.quotaStates
        state.writes = before.writes
        throw error
      }
    },
  }
  const store = {
    get(id: string): any {
      if (options.reply === null || options.reply.replyId !== id) return undefined
      return { ...options.reply, status: state.replyStatus }
    },
    applyUnknownVerdictWithinTransaction(row: any, verdict: 'received' | 'not-received'): any {
      if (options.verdictThrows === true) throw new Error('verdict-conflict')
      state.replyStatus = verdict === 'received' ? 'sent' : 'failed'
      state.writes.push(`reply:${state.replyStatus}`)
      return { ...row, status: state.replyStatus }
    },
  }
  const ledger = {
    findReminderCandidates(): Candidate[] {
      return options.candidates.map((c) => ({ ...c, state: state.quotaStates[c.reservationId] ?? c.state }))
    },
    settleUnknownInTx(id: string, verdict: 'sent' | 'released'): boolean {
      state.writes.push(`quota:${verdict}`)
      if (options.settleMissed === true) return false
      state.quotaStates[id] = verdict
      return true
    },
  }
  return {
    state,
    input: {
      db,
      store,
      ledger,
      replyId: options.reply?.replyId ?? 'reply-missing',
      verdict: 'received' as const,
      by: 'owner-1',
    },
  }
}

const ROW: ReplySeed = { replyId: 'reply-1', status: 'unknown', reminderId: 'rm_1', stableUserId: '10001' }
const ONE: Candidate[] = [
  {
    reservationId: 'res-1',
    accountId: '99999',
    deliveryKey: '99999|private|10001|inreminder:rm_1|reminder|s0',
    state: 'unknown',
  },
]

// 正常路径与顺序
{
  const h = makeHarness({ reply: ROW, candidates: ONE })
  const result = resolveOwnerRuling(h.input)
  check('R-01 正常路径返回 resolved', result.status === 'resolved')
  check('R-02 两侧都进终态', h.state.replyStatus === 'sent' && h.state.quotaStates['res-1'] === 'sent')
  check('R-03 先写队列再写额度', h.state.writes.join(',') === 'reply:sent,quota:sent')
}

// 未送达
{
  const h = makeHarness({ reply: ROW, candidates: ONE })
  const result = resolveOwnerRuling({ ...h.input, verdict: 'not-received' })
  check('R-04 未送达返回 released', result.status === 'resolved' && result.quotaState === 'released')
  check('R-05 队列 failed、额度 released', h.state.replyStatus === 'failed' && h.state.quotaStates['res-1'] === 'released')
}

// 找不到额度行
{
  const h = makeHarness({ reply: ROW, candidates: [] })
  const result = resolveOwnerRuling(h.input)
  check('R-06 无额度行时拒绝', result.status === 'unresolved' && result.reason === 'quota-row-missing')
  check('R-07 零写入', h.state.writes.length === 0 && h.state.replyStatus === 'unknown')
}

// 候选不唯一
{
  const h = makeHarness({
    reply: ROW,
    candidates: [ONE[0]!, { ...ONE[0]!, reservationId: 'res-2', accountId: '88888' }],
  })
  const result = resolveOwnerRuling(h.input)
  check('R-08 候选多于一笔记歧义', result.status === 'unresolved' && result.reason === 'quota-row-ambiguous')
  check('R-09 歧义时零写入', h.state.writes.length === 0)
}

// 额度行已终结
{
  const h = makeHarness({ reply: ROW, candidates: [{ ...ONE[0]!, state: 'sent' }] })
  const result = resolveOwnerRuling(h.input)
  check('R-10 额度已终结时拒绝', result.status === 'unresolved' && result.reason === 'quota-sent')
  check('R-11 零写入', h.state.writes.length === 0)
}

// 额度侧 CAS 落空 → 队列回滚
{
  const h = makeHarness({ reply: ROW, candidates: ONE, settleMissed: true })
  const result = resolveOwnerRuling(h.input)
  check('R-12 额度没写中时报冲突', result.status === 'conflict' && result.reason === 'quota-settle-missed')
  check('R-13 队列被回滚回 unknown', h.state.replyStatus === 'unknown')
  check('R-14 回滚后写入记录清空', h.state.writes.length === 0)
  check('R-15 额度仍是 unknown', h.state.quotaStates['res-1'] === 'unknown')
}

// 队列侧抛错 → 额度不写
{
  const h = makeHarness({ reply: ROW, candidates: ONE, verdictThrows: true })
  const result = resolveOwnerRuling(h.input)
  check('R-16 队列抛错时报冲突', result.status === 'conflict' && result.reason === 'verdict-conflict')
  check('R-17 额度侧没被写', h.state.quotaStates['res-1'] === 'unknown' && h.state.writes.length === 0)
}

// 普通回复缺投递身份
{
  const h = makeHarness({ reply: { ...ROW, reminderId: null }, candidates: [] })
  const result = resolveOwnerRuling(h.input)
  check('R-18 普通回复拒绝裁决', result.status === 'unresolved' && result.reason === 'delivery-identity-missing')
  check('R-19 零写入', h.state.writes.length === 0)
}

// 行不存在 / 行已终结
{
  const missing = makeHarness({ reply: null, candidates: ONE })
  check('R-20 找不到行返回 not-found', resolveOwnerRuling(missing.input).status === 'not-found')
  const settled = makeHarness({ reply: { ...ROW, status: 'sent' }, candidates: ONE })
  const result = resolveOwnerRuling(settled.input)
  check('R-21 已终结的行不能再裁决', result.status === 'conflict' && result.reason === 'reply-sent')
}

// 同一笔裁决两次：第二次因为额度已 sent 被拒
{
  const h = makeHarness({ reply: ROW, candidates: ONE })
  const first = resolveOwnerRuling(h.input)
  const second = resolveOwnerRuling(h.input)
  check('R-22 第一次裁决成功', first.status === 'resolved')
  check('R-23 第二次同笔被拒', second.status !== 'resolved' && second.reason === 'reply-sent')
}

// 第 208 轮第 1 条：所有读都在事务内（先查后写的窗口已经不存在）
{
  let depth = 0
  const readsOutsideTx: string[] = []
  const state = { replyStatus: 'unknown', quota: 'unknown', writes: [] as string[] }
  const db = {
    transaction<T>(fn: () => T): T {
      depth += 1
      try {
        return fn()
      } finally {
        depth -= 1
      }
    },
  }
  const store = {
    get(): any {
      if (depth === 0) readsOutsideTx.push('store.get')
      return { ...ROW, status: state.replyStatus }
    },
    applyUnknownVerdictWithinTransaction(row: any): any {
      state.replyStatus = 'sent'
      state.writes.push('reply:sent')
      return row
    },
  }
  const ledger = {
    findReminderCandidates(): any[] {
      if (depth === 0) readsOutsideTx.push('ledger.findReminderCandidates')
      return [{ ...ONE[0]!, state: state.quota }]
    },
    settleUnknownInTx(): boolean {
      state.quota = 'sent'
      state.writes.push('quota:sent')
      return true
    },
  }
  const result = resolveOwnerRuling({
    db,
    store,
    ledger,
    replyId: 'reply-1',
    verdict: 'received',
    by: 'owner-1',
  } as any)
  check('R-24 重读与候选查询都发生在事务内', readsOutsideTx.length === 0)
  check('R-25 事务内核对通过后正常裁决', result.status === 'resolved')
}

// 第 208 轮第 1 条：事务内重读发现状态已变 → 拒绝且零写入
{
  let flipped = false
  const state = { replyStatus: 'unknown', writes: [] as string[] }
  const db = {
    transaction<T>(fn: () => T): T {
      // 模拟「进事务前别人先写完了」：事务开始就变了。
      state.replyStatus = 'sent'
      return fn()
    },
  }
  const store = {
    get(): any {
      flipped = true
      return { ...ROW, status: state.replyStatus }
    },
    applyUnknownVerdictWithinTransaction(): any {
      state.writes.push('reply')
      return {}
    },
  }
  const ledger = {
    findReminderCandidates(): any[] {
      return [ONE[0]!]
    },
    settleUnknownInTx(): boolean {
      state.writes.push('quota')
      return true
    },
  }
  const result = resolveOwnerRuling({
    db,
    store,
    ledger,
    replyId: 'reply-1',
    verdict: 'received',
    by: 'owner-1',
  } as any)
  check('R-26 事务内重读后按当场状态判定', flipped && result.status === 'conflict' && result.reason === 'reply-sent')
  check('R-27 当场已终结时零写入', state.writes.length === 0)
}

// 第 208 轮第 1 条：唯一候选的键必须与「它自己的账号 + 原目标 + 提醒 id」逐字节相等
{
  const h = makeHarness({
    reply: ROW,
    // 记录自身不自洽：账号是 77777，键里写的却是 99999 那次投递。
    candidates: [{ ...ONE[0]!, accountId: '77777', deliveryKey: '99999|private|10001|inreminder:rm_1|reminder|s0' }],
  })
  const result = resolveOwnerRuling(h.input)
  check('R-28 候选键与自身账号不一致时拒绝', result.status === 'unresolved' && result.reason === 'quota-identity-mismatch')
  check('R-29 键不一致时零写入', h.state.writes.length === 0 && h.state.replyStatus === 'unknown')
}

console.log(`[qq-owner-ruling] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

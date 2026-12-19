/**
 * QQ-UI-4 A 批：预占账本的契约验收。
 *
 * 对应 `docs/design/qq-ui-4-quota-contract.md` v4：
 * - 发送许可必须是一次成功的 `reserved → dispatching`（提交后才生效）；
 * - 三窗口（分钟/小时/自然日）同一 charged_at；
 * - 派发时按实际时刻重核三窗（预占后停顿 → window-closed → released）；
 * - 结算按前态 CAS，迟到回执只审计；
 * - TTL 只回收从未派发的 reserved，dispatching / unknown 永不自动退额；
 * - 恢复扫描只处置代次更旧的 dispatching（同一代次内的超时不算失效依据）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import {
  QQ_QUOTA_TTL_MS,
  QqQuotaLedger,
  qqQuotaDayWindow,
  qqQuotaWindow,
  resolveQqQuotaLimits,
  type QqQuotaLimits,
  type QqQuotaTarget,
} from '../dist/lib/qq-quota.js'

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
let passed = 0
let failed = 0

function check(name: string, fn: () => void): void {
  try {
    fn()
    passed += 1
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-quota-'))
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger })
migrate(opened.db, logger)
const db = opened.db as never

// 第 198 轮裁定：账本不再暴露读凭据的公开方法。夹具要验「带对凭据才能写」时，
// 直接查 SQLite 取那一行当前的 claim_token —— 这仍然是真实校验，不是绕过。
function tokenOf(reservationId: string): string | null {
  const row = db.get<{ claim_token: string | null }>(
    'SELECT claim_token FROM qq_quota_reservations WHERE reservation_id = ?',
    [reservationId],
  )
  return row?.claim_token ?? null
}

let clock = Date.parse('2026-11-29T12:00:00.000Z')
const accountId = 'qq_10001'
// 账号是额度键的第一段：两个账号互不干扰（QL1）。
const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '17**22' }
const other: QqQuotaTarget = { accountId, scope: 'private', objectId: '18**33' }
const otherAccount: QqQuotaTarget = { accountId: 'qq_20002', scope: 'private', objectId: '17**22' }

const ledger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', now: () => clock, executorId: 'e1' })

const minutes = (n: number): QqQuotaLimits => ({ maxPerMinute: n, maxPerHour: null, maxPerDay: null })
const hours = (n: number): QqQuotaLimits => ({ maxPerMinute: null, maxPerHour: n, maxPerDay: null })
const days = (n: number): QqQuotaLimits => ({ maxPerMinute: null, maxPerHour: null, maxPerDay: n })

function stateOf(reservationId: string): { state: string; reason: string | null; chargedAt: number } {
  const rows = (db as unknown as { all<T>(sql: string, params?: readonly (string | number | null)[]): T[] }).all<{
    state: string
    reason: string | null
    charged_at: number
  }>('SELECT state, reason, charged_at FROM qq_quota_reservations WHERE reservation_id = ?', [reservationId])
  return { state: rows[0].state, reason: rows[0].reason, chargedAt: rows[0].charged_at }
}

// ── 迁移与代次 ────────────────────────────────────────────────────────────────
check('v47 迁移建表并初始化元数据', () => {
  const rows = (db as unknown as { all<T>(sql: string): T[] }).all<{ executor_epoch: number; clock_high_water: number }>(
    'SELECT executor_epoch, clock_high_water FROM qq_quota_meta WHERE id = 1',
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].executor_epoch, 0)
})

check('beginEpoch 抬一代并记住执行者', () => {
  assert.equal(ledger.beginEpoch(), 1)
  const rows = (db as unknown as { all<T>(sql: string): T[] }).all<{ executor_epoch: number; executor_id: string }>(
    'SELECT executor_epoch, executor_id FROM qq_quota_meta WHERE id = 1',
  )
  assert.equal(rows[0].executor_epoch, 1)
  assert.equal(rows[0].executor_id, 'e1')
})

// ── 三窗口 ────────────────────────────────────────────────────────────────────
check('分钟：第 3 条被拒且不写行', () => {
  const before = ledger.used(target, 'minute')
  const a = ledger.reserve({ target, deliveryKey: 'm1', limits: minutes(2) })
  const b = ledger.reserve({ target, deliveryKey: 'm2', limits: minutes(2) })
  const c = ledger.reserve({ target, deliveryKey: 'm3', limits: minutes(2) })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(c.ok, false)
  assert.equal(c.ok === false ? c.reason : '', 'quota-exceeded')
  assert.equal(c.ok === false ? c.period : '', 'minute')
  assert.equal(ledger.used(target, 'minute'), before + 2)
})

check('同投递键幂等：不重复扣减', () => {
  const used = ledger.used(target, 'minute')
  const again = ledger.reserve({ target, deliveryKey: 'm1', limits: minutes(2) })
  assert.equal(again.ok, true)
  assert.equal(again.ok === true ? again.reused : false, true)
  assert.equal(ledger.used(target, 'minute'), used)
})

check('小时：滚动 3600 秒内第 4 条被拒', () => {
  for (const key of ['h1', 'h2', 'h3']) {
    assert.equal(ledger.reserve({ target: other, deliveryKey: key, limits: hours(3) }).ok, true)
  }
  const denied = ledger.reserve({ target: other, deliveryKey: 'h4', limits: hours(3) })
  assert.equal(denied.ok, false)
  assert.equal(denied.ok === false ? denied.period : '', 'hour')
})

check('小时窗口把 61 分钟前的行移出去', () => {
  const saved = clock
  clock += 61 * 60 * 1000
  assert.equal(ledger.used(other, 'hour'), 0)
  assert.equal(ledger.reserve({ target: other, deliveryKey: 'h5', limits: hours(3) }).ok, true)
  clock = saved
  clock += 61 * 60 * 1000
})

check('每日：自然日第 3 条被拒', () => {
  const daily: QqQuotaTarget = { accountId, scope: 'private', objectId: '19**44' }
  assert.equal(ledger.reserve({ target: daily, deliveryKey: 'd1', limits: days(2) }).ok, true)
  assert.equal(ledger.reserve({ target: daily, deliveryKey: 'd2', limits: days(2) }).ok, true)
  const denied = ledger.reserve({ target: daily, deliveryKey: 'd3', limits: days(2) })
  assert.equal(denied.ok, false)
  assert.equal(denied.ok === false ? denied.period : '', 'day')
})

check('额度键含账号：另一个账号同对象不受影响', () => {
  assert.equal(ledger.reserve({ target: otherAccount, deliveryKey: 'x1', limits: minutes(1) }).ok, true)
})

// ── 发送许可 ──────────────────────────────────────────────────────────────────
check('dispatch 拿到唯一许可，第二次不给', () => {
  const reserved = ledger.reserve({ target, deliveryKey: 'g1', limits: { maxPerMinute: null, maxPerHour: 10, maxPerDay: null } })
  assert.equal(reserved.ok, true)
  const id = reserved.ok ? reserved.reservationId : ''
  const grant = ledger.dispatch(id, { limits: { maxPerMinute: null, maxPerHour: 10, maxPerDay: null } , claimToken: tokenOf(id) as string})
  assert.equal(grant.granted, true)
  assert.equal(stateOf(id).state, 'dispatching')
  const second = ledger.dispatch(id, { limits: { maxPerMinute: null, maxPerHour: 10, maxPerDay: null } , claimToken: tokenOf(id) as string})
  assert.equal(second.granted, false)
  assert.equal(second.granted === false ? second.reason : '', 'not-reserved')
})

check('sendOk 结算后变成 sent，迟到回执被拒', () => {
  const reserved = ledger.reserve({ target, deliveryKey: 'g2', limits: hours(10) })
  const id = reserved.ok ? reserved.reservationId : ''
  assert.equal(ledger.dispatch(id, { limits: hours(10) , claimToken: tokenOf(id) as string}).granted, true)
  assert.equal(ledger.settle(id, 'sent', 'send-ok'), true)
  assert.equal(stateOf(id).state, 'sent')
  // 同一条回执再来一次：状态已不是 dispatching，只作审计。
  assert.equal(ledger.settle(id, 'sent', 'send-ok'), false)
})

check('预留后停顿 61 秒：派发时按新时刻重核，两条不同时外发', () => {
  const stall: QqQuotaTarget = { accountId, scope: 'private', objectId: '20**55' }
  const saved = clock
  const limits = minutes(1)
  const a = ledger.reserve({ target: stall, deliveryKey: 'stall-a', limits })
  assert.equal(a.ok, true)
  const aid = a.ok ? a.reservationId : ''
  clock += 61 * 1000
  const b = ledger.reserve({ target: stall, deliveryKey: 'stall-b', limits })
  assert.equal(b.ok, true, 'B 的分钟窗口已空出，应能预占')
  const grant = ledger.dispatch(aid, { limits , claimToken: tokenOf(aid) as string})
  assert.equal(grant.granted, false)
  // 第 187 轮第 4 条：派发时重核发现额度已满，记 quota-exceeded + 命中周期，
  // 与「回复时段关闭」分开——后者才是 window-closed。
  assert.equal(grant.granted === false ? grant.reason : '', 'quota-exceeded')
  assert.equal(grant.granted === false ? grant.period : '', 'minute')
  assert.equal(stateOf(aid).state, 'released')
  assert.equal(stateOf(aid).reason, 'quota-presend-minute')
  const bid = b.ok ? b.reservationId : ''
  assert.equal(ledger.dispatch(bid, { limits , claimToken: tokenOf(bid) as string}).granted, true)
  clock = saved + 61 * 1000
})

check('派发前复核失败（撤权）走 reserved → released', () => {
  const reserved = ledger.reserve({ target, deliveryKey: 'g3', limits: hours(10) })
  const id = reserved.ok ? reserved.reservationId : ''
  const grant = ledger.dispatch(id, { limits: hours(10), beforeDispatch: () => 'revoked' , claimToken: tokenOf(id) as string})
  assert.equal(grant.granted, false)
  assert.equal(stateOf(id).state, 'released')
  assert.equal(stateOf(id).reason, 'revoked')
})

// ── TTL 与恢复 ────────────────────────────────────────────────────────────────
check('TTL 只回收从未派发的 reserved', () => {
  const saved = clock
  const stale = ledger.reserve({ target, deliveryKey: 'ttl-1', limits: hours(100) })
  const keepId = stale.ok ? stale.reservationId : ''
  const dispatched = ledger.reserve({ target, deliveryKey: 'ttl-2', limits: hours(100) })
  const dispId = dispatched.ok ? dispatched.reservationId : ''
  // 先派发第二条（此刻仍在 TTL 内），再把时钟推过 TTL。
  assert.equal(ledger.dispatch(dispId, { limits: hours(100) , claimToken: tokenOf(dispId) as string}).granted, true)
  clock += QQ_QUOTA_TTL_MS + 1000
  assert.equal(ledger.dispatch(keepId, { limits: hours(100) , claimToken: tokenOf(keepId) as string}).granted, false)
  const expired = ledger.expireReserved()
  assert.ok(expired >= 1)
  assert.equal(stateOf(keepId).state, 'expired')
  assert.equal(stateOf(dispId).state, 'dispatching', 'dispatching 不得被 TTL 回收')
  clock = saved
})

check('恢复扫描只处置代次更旧的 dispatching', () => {
  const first = ledger.reserve({ target, deliveryKey: 'rec-1', limits: hours(100) })
  const firstId = first.ok ? first.reservationId : ''
  assert.equal(ledger.dispatch(firstId, { limits: hours(100) , claimToken: tokenOf(firstId) as string}).granted, true)
  // 抬一代：老代次的行失效，新代次的还在跑。
  assert.equal(ledger.beginEpoch(), 2)
  const second = ledger.reserve({ target, deliveryKey: 'rec-2', limits: hours(100) })
  const secondId = second.ok ? second.reservationId : ''
  assert.equal(ledger.dispatch(secondId, { limits: hours(100) , claimToken: tokenOf(secondId) as string}).granted, true)
  const recovered = ledger.recoverStaleDispatching()
  assert.ok(recovered >= 1, '至少处置本代之前的那一条')
  assert.equal(stateOf(firstId).state, 'unknown')
  assert.equal(stateOf(secondId).state, 'dispatching')
  // unknown 不退额，也不能被 TTL 回收。
  assert.equal(ledger.expireReserved() >= 0, true)
  assert.equal(stateOf(firstId).state, 'unknown')
})

check('unknown 由 Owner 裁决，一次为限', () => {
  const unknownRows = (db as unknown as { all<T>(sql: string): T[] }).all<{ reservation_id: string }>(
    "SELECT reservation_id FROM qq_quota_reservations WHERE state = 'unknown' LIMIT 1",
  )
  const id = unknownRows[0].reservation_id
  assert.equal(ledger.resolveUnknown(id, 'sent', 'owner-received'), true)
  assert.equal(stateOf(id).state, 'sent')
  assert.equal(ledger.resolveUnknown(id, 'released', 'owner-not-received'), false)
})

check('迟到成功回执不改 unknown', () => {
  const rows = (db as unknown as { all<T>(sql: string): T[] }).all<{ reservation_id: string }>(
    "SELECT reservation_id FROM qq_quota_reservations WHERE state = 'sent' AND reason = 'owner-received' LIMIT 1",
  )
  assert.equal(ledger.settle(rows[0].reservation_id, 'sent', 'late-ok'), false)
  assert.equal(stateOf(rows[0].reservation_id).state, 'sent')
})

// ── 时钟与窗口函数 ────────────────────────────────────────────────────────────
check('时钟回拨不给额外额度', () => {
  const rollback: QqQuotaTarget = { accountId, scope: 'private', objectId: '21**66' }
  const limits = minutes(1)
  assert.equal(ledger.reserve({ target: rollback, deliveryKey: 'rb-1', limits }).ok, true)
  const highWater = ledger.now()
  clock = highWater - 30 * 60 * 1000
  assert.equal(ledger.now(), highWater, '回拨后记账时刻不后退')
  assert.equal(ledger.reserve({ target: rollback, deliveryKey: 'rb-2', limits }).ok, false)
  clock = highWater
})

check('自然日窗口从当地 00:00 起算', () => {
  const now = Date.parse('2026-11-29T15:30:00.000Z')
  const window = qqQuotaDayWindow(now, 'Asia/Shanghai')
  assert.ok(window.start <= now && now < window.end)
  assert.equal(window.start % 1000, 0)
  const minute = qqQuotaWindow('minute', now, 'Asia/Shanghai')
  assert.equal(minute.end - minute.start, 60 * 1000)
  const hour = qqQuotaWindow('hour', now, 'Asia/Shanghai')
  assert.equal(hour.end - hour.start, 60 * 60 * 1000)
})

check('配置优先级：unlimited 覆盖小时值，limited 缺项按继承', () => {
  assert.deepEqual(resolveQqQuotaLimits({ maxPerHour: 5, quota: { mode: 'unlimited' } }), {
    maxPerMinute: null,
    maxPerHour: null,
    maxPerDay: null,
  })
  assert.deepEqual(resolveQqQuotaLimits({ maxPerHour: 5 }), { maxPerMinute: null, maxPerHour: 5, maxPerDay: null })
  assert.deepEqual(
    resolveQqQuotaLimits({ maxPerHour: 5, quota: { mode: 'limited', maxPerMinute: 2, maxPerDay: 40 } }),
    { maxPerMinute: 2, maxPerHour: 5, maxPerDay: 40 },
  )
})

// ── A 批验收补项：同键并发只有一次外发 / 提交回滚等于 0 次外发
// 这两条是外部评审第 186 轮明确要求写成「可观测结果」的：发送桩的调用次数。
check('A-23 两个执行者竞争同一投递键：只有一个拿到许可，发送桩调用 1 次', () => {
  const raceTarget: QqQuotaTarget = { accountId, scope: 'private', objectId: '23**44' }
  const agentDb = db as unknown as {
    transaction<T>(fn: () => T): T
    all<T>(sql: string, params?: readonly (string | number | null)[]): T[]
  }
  const e1 = new QqQuotaLedger({ db: agentDb as never, timeZone: 'Asia/Shanghai', now: () => clock, executorId: 'race-1' })
  const e2 = new QqQuotaLedger({ db: agentDb as never, timeZone: 'Asia/Shanghai', now: () => clock, executorId: 'race-2' })
  e1.beginEpoch()
  e2.beginEpoch()
  const key = `race-${Math.random().toString(36).slice(2)}`
  const first = e1.reserve({ target: raceTarget, deliveryKey: key, limits: hours(50) })
  const second = e2.reserve({ target: raceTarget, deliveryKey: key, limits: hours(50) })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  // 同投递键幂等：第二个人拿到的是同一行，不会多扣一次。
  assert.equal(second.ok && second.reused, true)
  assert.equal(second.ok && first.ok && second.reservationId === first.reservationId, true)
  // 发送桩：只有真正拿到许可（dispatch 提交成功）的那次才允许调用。
  let stubCalls = 0
  const fire = (ledger: QqQuotaLedger): boolean => {
    const id = first.ok ? first.reservationId : ''
    if (!ledger.dispatch(id, { limits: hours(50) , claimToken: tokenOf(id) as string}).granted) return false
    stubCalls += 1
    return true
  }
  const grantedA = fire(e1)
  const grantedB = fire(e2)
  assert.equal([grantedA, grantedB].filter(Boolean).length, 1)
  assert.equal(stubCalls, 1)
  if (first.ok) assert.equal(stateOf(first.reservationId).state, 'dispatching')
})

check('A-24 许可事务回滚：发送桩调用 0 次，预占仍是 reserved', () => {
  const rollbackTarget: QqQuotaTarget = { accountId, scope: 'private', objectId: '24**55' }
  const agentDb = db as unknown as { transaction<T>(fn: () => T): T }
  const rolled = new QqQuotaLedger({ db: agentDb as never, timeZone: 'Asia/Shanghai', now: () => clock, executorId: 'rollback' })
  rolled.beginEpoch()
  const reserved = rolled.reserve({
    target: rollbackTarget,
    deliveryKey: `rollback-${Math.random().toString(36).slice(2)}`,
    limits: hours(50),
  })
  assert.equal(reserved.ok, true)
  let stubCalls = 0
  // 事务里「更新成功（changes()=1）」之后才抛错，模拟「提交失败」——
  // 发送桩只允许在事务正常返回后调用，所以这一次必须一次都不发。
  const attempt = (): boolean => {
    try {
      return agentDb.transaction(() => {
        const granted = rolled.dispatch(reserved.ok ? reserved.reservationId : '', { limits: hours(50) , claimToken: tokenOf(reserved.ok ? reserved.reservationId : '') as string})
        if (!granted.granted) return false
        throw new Error('rollback-after-dispatch')
      }) === true
    } catch {
      return false
    }
  }
  if (attempt()) stubCalls += 1
  assert.equal(stubCalls, 0)
  assert.equal(reserved.ok ? stateOf(reserved.reservationId).state : '', 'reserved')
})

check('A-25 崩溃序列：派发后中断 → 抬代恢复为 unknown → 迟到回执只审计 → 同键重放不再外发', () => {
  // 前面的用例里别的实例抬过代：先让共享实例重新作为当前执行者启动，再验本条的语义。
  ledger.beginEpoch()
  const crashTarget: QqQuotaTarget = { accountId, scope: 'private', objectId: '25**66' }
  const key = `crash-${Math.random().toString(36).slice(2)}`
  const reserved = ledger.reserve({ target: crashTarget, deliveryKey: key, limits: hours(50) })
  const id = reserved.ok ? reserved.reservationId : ''
  assert.equal(ledger.dispatch(id, { limits: hours(50) , claimToken: tokenOf(id) as string}).granted, true)
  // 进程在写回执前崩溃：行停在 dispatching，没有任何结算。
  assert.equal(stateOf(id).state, 'dispatching')
  // 重启：抬一代 → 老代次的 dispatching 被置 unknown（占额度，不退）。
  const epochBefore = ledger.epoch
  assert.ok(ledger.beginEpoch() > epochBefore)
  assert.ok(ledger.recoverStaleDispatching() >= 1)
  assert.equal(stateOf(id).state, 'unknown')
  // 迟到的成功回执：settle 不接受（只允许从 dispatching 来）。
  assert.equal(ledger.settle(id, 'sent', 'late-ok'), false)
  assert.equal(stateOf(id).state, 'unknown')
  // Owner 裁决一次为限。
  assert.equal(ledger.resolveUnknown(id, 'sent', 'owner-received'), true)
  // 同一逻辑投递键重放：reserve 命中旧行且状态已终结 → 调用方不得再发。
  const replay = ledger.reserve({ target: crashTarget, deliveryKey: key, limits: hours(50) })
  assert.equal(replay.ok, true)
  assert.equal(replay.ok && replay.reused, true)
  assert.equal(replay.ok ? replay.state : '', 'sent')
  assert.equal(replay.ok && replay.reservationId === id, true)
})

check('A-26 拿不到许可的调用者不能释放别人正在发送的预占', () => {
  ledger.beginEpoch()
  const raceTarget: QqQuotaTarget = { accountId, scope: 'private', objectId: '26**77' }
  const reserved = ledger.reserve({ target: raceTarget, deliveryKey: `abandon-${Math.random().toString(36).slice(2)}`, limits: hours(50) })
  const id = reserved.ok ? reserved.reservationId : ''
  assert.equal(ledger.dispatch(id, { limits: hours(50) , claimToken: tokenOf(id) as string}).granted, true)
  // A 已进入 dispatching；B 想退额——abandon 只碰 reserved，settle 只碰 dispatching 但
  // 这里模拟 B 用错前态：对已 dispatching 的行调用 settle(released) 是同代次允许的，
  // 因此真正的护栏是「B 拿不到许可就不会走到 settle」——这里验 abandon 不越界。
  assert.equal(ledger.abandon(id, 'not-mine', tokenOf(id) as string), false)
  assert.equal(stateOf(id).state, 'dispatching')
})

check('A-27 夏令时切换日的自然日窗口仍从当地 00:00 起算', () => {
  // 2026-11-01 美东回拨：当天 01:00-02:00 出现两次。窗口起点仍须是当地 00:00。
  const now = Date.parse('2026-11-01T18:30:00.000Z')
  const window = qqQuotaDayWindow(now, 'America/New_York')
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(window.start))
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? ''
  assert.equal(`${pick('year')}-${pick('month')}-${pick('day')}`, '2026-11-01')
  assert.equal(Number(pick('hour')) % 24, 0)
  assert.equal(pick('minute'), '00')
  assert.ok(window.start <= now && now < window.end)
})

check('A-28 过期预占在额度判定时就被收走，不再占名额', () => {
  const saved = clock
  const staleTarget: QqQuotaTarget = { accountId, scope: 'private', objectId: '28**99' }
  const limits = minutes(1)
  const first = ledger.reserve({ target: staleTarget, deliveryKey: 'exp-1', limits })
  const firstId = first.ok ? first.reservationId : ''
  clock += QQ_QUOTA_TTL_MS + 1000
  // 没有派发过的行过了 TTL：下一次 reserve 会先收一遍，因此这一条能通过。
  const second = ledger.reserve({ target: staleTarget, deliveryKey: 'exp-2', limits })
  assert.equal(second.ok, true)
  assert.equal(stateOf(firstId).state, 'expired')
  clock = saved
})

check('A-29 只读计数也不含超 TTL 的 reserved（预检不能把过期占位算满）', () => {
  const saved = clock
  const peekTarget: QqQuotaTarget = { accountId, scope: 'private', objectId: '29**11' }
  const limits = minutes(1)
  const stale = ledger.reserve({ target: peekTarget, deliveryKey: 'peek-1', limits })
  assert.equal(stale.ok, true)
  assert.equal(ledger.used(peekTarget, 'minute'), 1)
  clock = ledger.now() + QQ_QUOTA_TTL_MS + 1000
  // 关键：这里**只调 used()**（预检路径），不 reserve、不主动扫描。
  // 过期 reserved 必须不再计入，否则预检会先拒绝、永远走不到清理逻辑。
  assert.equal(ledger.used(peekTarget, 'minute'), 0)
  clock = saved
})

check('A-30 旧执行者在抬代后拿不到新派发许可（代次 fencing）', () => {
  const staleLedger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'old-instance' })
  staleLedger.syncEpoch()
  const fenceTarget: QqQuotaTarget = { accountId, scope: 'private', objectId: '30**22' }
  const reserved = staleLedger.reserve({ target: fenceTarget, deliveryKey: 'fence-1', limits: hours(50) })
  const id = reserved.ok ? reserved.reservationId : ''
  // 新执行者启动：抬代。旧实例手里仍握着这条 reserved 行。
  const freshLedger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'new-instance' })
  freshLedger.beginEpoch()
  const denied = staleLedger.dispatch(id, { limits: hours(50) , claimToken: tokenOf(id) as string})
  assert.equal(denied.granted, false)
  assert.equal(denied.granted === false ? denied.reason : '', 'stale-executor')
  // 行仍是 reserved（没被旧实例改成 dispatching，也没被它释放）。
  assert.equal(stateOf(id).state, 'reserved')
  // 旧实例不能靠再抬一次代自我复活：它已不是库里的当前执行者。
  assert.equal(staleLedger.dispatch(id, { limits: hours(50) , claimToken: tokenOf(id) as string}).granted, false)
})

check('A-31 提醒延后算的「下次有名额时刻」按当前有效上限推算', () => {
  const saved = clock
  const busyTarget: QqQuotaTarget = { accountId, scope: 'private', objectId: '31**33' }
  const reserved = ledger.reserve({ target: busyTarget, deliveryKey: 'next-1', limits: minutes(1) })
  assert.equal(reserved.ok, true)
  const at = ledger.now()
  // 分钟上限 1、已用 1：要等这条占用退出窗口。
  assert.equal(ledger.nextAvailableAt(busyTarget, 'minute', 1), at + 60_000)
  // 小时上限 1 时同一条占用决定小时窗口。
  assert.equal(ledger.nextAvailableAt(busyTarget, 'hour', 1), at + 3_600_000)
  // 上限还没用满：现在就有名额。
  assert.equal(ledger.nextAvailableAt(busyTarget, 'minute', 5), at)
  // 自然日窗口整体清空。
  assert.ok(ledger.nextAvailableAt(busyTarget, 'day', 1) > at)

  // 上限被调小的情形：用量 3、上限 1 → 要等第 3 条（最后一条）退出，只剩 0 条才算有空位；
  // 用量 3、上限 2 → 只需等到第 2 条退出（剩 1 条 < 2）。
  const crowded: QqQuotaTarget = { accountId, scope: 'private', objectId: '31**55' }
  const stamps: number[] = []
  for (let i = 0; i < 3; i += 1) {
    const ok = ledger.reserve({ target: crowded, deliveryKey: `crowd-${i}`, limits: minutes(5) })
    assert.equal(ok.ok, true)
    stamps.push(ledger.now())
    clock = ledger.now() + 1000
  }
  const last = stamps[stamps.length - 1]
  assert.equal(ledger.nextAvailableAt(crowded, 'minute', 1), last + 60_000)
  assert.equal(ledger.nextAvailableAt(crowded, 'minute', 2), stamps[1] + 60_000)
  clock = saved
})

// ---------------------------------------------------------------------------
// A-32（第 197 轮裁定）：**同一代次**里的两次领取必须分开。
//
// 代次只区分「哪一代进程」。生产中同一个 worker「延后 → 重领」时 executor_epoch
// 根本不变，所以只能靠每次预占生成的新凭据来区分。这条用例刻意不抬代：
//   1. A 领到 T1；
//   2. 派发前遇限把行置回 released（reason 以 quota-presend- 开头，才允许受限重新预占）；
//   3. B 在同一代次里对同一键重新预占，拿到 T2；
//   4. A 拿 T1 去 dispatch / abandon 都零写入，行仍是 reserved、凭据仍是 T2；
//   5. B 用 T2 派发并结算成 sent。
// ---------------------------------------------------------------------------
check('A-32 同一代次里 A 的旧凭据失效、B 的新凭据才生效', () => {
  // 前面的用例新建过账本并抬过代次，这里先把自己重新登记成当前执行者——
  // A-32 要验的是**同一代次内**的两次领取，代次本身必须是最新的。
  ledger.beginEpoch()
  const at = ledger.now()
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '32**66' }
  const limits = hours(1)

  const first = ledger.reserve({ target, deliveryKey: 'claim-same-epoch', limits, purpose: 'reminder' })
  assert.equal(first.ok, true)
  if (!first.ok) return
  const id = first.reservationId
  const tokenA = first.claimToken as string
  assert.equal(typeof tokenA, 'string')

  db.run(
    `UPDATE qq_quota_reservations SET state = 'released', settled_at = ?, reason = 'quota-presend-hour'
      WHERE reservation_id = ?`,
    [at, id],
  )

  const second = ledger.reserve({ target, deliveryKey: 'claim-same-epoch', limits, purpose: 'reminder' })
  assert.equal(second.ok, true)
  if (!second.ok) return
  const tokenB = second.claimToken as string
  assert.equal(second.reservationId, id)
  assert.equal(second.reused, true)
  assert.ok(tokenB !== tokenA)

  const aDispatch = ledger.dispatch(id, { limits, claimToken: tokenA })
  assert.equal(aDispatch.granted, false)
  assert.equal(aDispatch.granted === false ? aDispatch.reason : '', 'stale-claim')
  assert.equal(ledger.abandon(id, 'stale-claim-try', tokenA), false)
  assert.equal(tokenOf(id), tokenB)

  const bDispatch = ledger.dispatch(id, { limits, claimToken: tokenB })
  assert.equal(bDispatch.granted, true)
  assert.equal(ledger.settle(id, 'sent', 'send-ok'), true)
  assert.equal(stateOf(id).state, 'sent')
})

// A-33：v47 的历史行 claim_token 是 NULL —— NULL 不授予任何派发或放弃权限。
check('A-33 历史行凭据为 NULL 时既不能派发也不能放弃', () => {
  const at = ledger.now()
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '33**77' }
  const legacyId = 'qr_legacy_v47_row'
  db.run(
    `INSERT INTO qq_quota_reservations
       (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch, claim_token)
     VALUES (?, ?, 'private', '33**77', 'legacy-key', 'reserved', ?, 0, NULL)`,
    [legacyId, accountId, at],
  )
  assert.equal(tokenOf(legacyId), null)

  const denied = ledger.dispatch(legacyId, { limits: hours(10), claimToken: '' })
  assert.equal(denied.granted, false)
  assert.equal(denied.granted === false ? denied.reason : '', 'stale-claim')
  assert.equal(ledger.abandon(legacyId, 'legacy-null', ''), false)
  assert.equal(stateOf(legacyId).state, 'reserved')
})

// A-34（第 198 轮裁定）：普通回复的重开一律拒绝。
// 普通回复超限不补发是已冻结的行为；若允许它借「quota-presend」重开，
// 一条入站消息在额度腾出后就会被补发——直接破掉那条契约。
check('A-34 普通回复的 released 行不能被重新预占', () => {
  const at = ledger.now()
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '34**88' }
  const deliveryKey = 'reply-closed-1'
  const first = ledger.reserve({ target, deliveryKey, limits: hours(1), purpose: 'reply' })
  assert.equal(first.ok, true)
  if (!first.ok) return

  db.run(
    `UPDATE qq_quota_reservations SET state = 'released', settled_at = ?, reason = 'quota-presend-hour'
      WHERE reservation_id = ?`,
    [at, first.reservationId],
  )

  const again = ledger.reserve({ target, deliveryKey, limits: hours(1), purpose: 'reply' })
  // 不重开：状态仍是 released，也拿不到新凭据。
  assert.equal(again.ok, true)
  assert.equal(again.ok ? again.state : '', 'released')
  assert.equal(again.ok ? again.claimToken : 'x', null)
  assert.equal(stateOf(first.reservationId).state, 'released')
})

// A-35：进过 dispatching 的行即使 reason 是 quota-presend-*，也不许重开。
check('A-35 已派发过的行不能被重新预占', () => {
  const at = ledger.now()
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '35**99' }
  const deliveryKey = 'reminder-dispatched-1'
  const first = ledger.reserve({ target, deliveryKey, limits: hours(1), purpose: 'reminder' })
  assert.equal(first.ok, true)
  if (!first.ok) return

  db.run(
    `UPDATE qq_quota_reservations
        SET state = 'released', settled_at = ?, reason = 'quota-presend-hour', dispatched_at = ?
      WHERE reservation_id = ?`,
    [at, at, first.reservationId],
  )

  const again = ledger.reserve({ target, deliveryKey, limits: hours(1), purpose: 'reminder' })
  assert.equal(again.ok, true)
  assert.equal(again.ok ? again.state : '', 'released')
  assert.equal(again.ok ? again.claimToken : 'x', null)
  assert.equal(stateOf(first.reservationId).state, 'released')
})

// A-36（第 198 轮裁定第 3 条）：abandon 也要过代次检查。
// 新执行者抬代之后，旧执行者手里的凭据虽然还能匹配行，但它已经无权代表这一代进程写入。
check('A-36 新执行者抬代后，旧持有者放弃预占必须失败', () => {
  ledger.beginEpoch()
  const at = ledger.now()
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '36**11' }
  const held = ledger.reserve({ target, deliveryKey: 'epoch-abandon-1', limits: hours(1), purpose: 'reply' })
  assert.equal(held.ok, true)
  if (!held.ok) return
  const id = held.reservationId
  const tokenA = held.claimToken as string

  // 新执行者启动：抬代（不重领这一行）。
  const successor = new QqQuotaLedger({
    db,
    timeZone: 'Asia/Shanghai',
    executorId: 'test-successor',
    now: () => at,
  })
  successor.beginEpoch()

  assert.equal(ledger.abandon(id, 'stale-epoch-try', tokenA), false)
  assert.equal(stateOf(id).state, 'reserved')

  // 恢复成当前执行者，别影响后续用例。
  ledger.beginEpoch()
})

// A-37..A-39（Owner 裁决片，第一部分）：按投递身份定位 + 同事务收敛。
// 同一对象两笔 unknown，各自有自己的投递键；裁决一笔不能动到另一笔。
check('A-37 按投递身份裁决只收敛对应的那一笔', () => {
  ledger.beginEpoch()
  const at = ledger.now()
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '37**21' }
  const limits = hours(10)

  const one = ledger.reserve({ target, deliveryKey: 'owner-a', limits, purpose: 'reply' })
  const two = ledger.reserve({ target, deliveryKey: 'owner-b', limits, purpose: 'reply' })
  assert.equal(one.ok && two.ok, true)
  if (!one.ok || !two.ok) return

  // 两笔都推进到 dispatching 再进 unknown（模拟崩溃后由恢复扫描置 unknown）。
  for (const id of [one.reservationId, two.reservationId]) {
    assert.equal(ledger.dispatch(id, { limits, claimToken: tokenOf(id) as string }).granted, true)
  }
  db.run(
    `UPDATE qq_quota_reservations SET state = 'unknown', unknown_at = ?
      WHERE reservation_id IN (?, ?)`,
    [at, one.reservationId, two.reservationId],
  )

  assert.equal(ledger.findByDeliveryKey(target, 'owner-a')?.reservationId, one.reservationId)
  const ruled = ledger.resolveUnknownByDeliveryKey(target, 'owner-a', 'sent', 'owner-sent')
  assert.equal(ruled.resolved, true)
  assert.equal(ruled.reservationId, one.reservationId)
  assert.equal(stateOf(one.reservationId).state, 'sent')
  // 另一笔保持 unknown，仍占额度。
  assert.equal(stateOf(two.reservationId).state, 'unknown')
  assert.equal(ledger.used(target, 'hour'), 2)
})

check('A-38 同一笔投递的裁决只有第一次成功', () => {
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '38**22' }
  const limits = hours(10)
  const only = ledger.reserve({ target, deliveryKey: 'owner-c', limits, purpose: 'reply' })
  assert.equal(only.ok, true)
  if (!only.ok) return
  assert.equal(ledger.dispatch(only.reservationId, { limits, claimToken: tokenOf(only.reservationId) as string }).granted, true)
  db.run(`UPDATE qq_quota_reservations SET state = 'unknown' WHERE reservation_id = ?`, [only.reservationId])

  assert.equal(ledger.resolveUnknownByDeliveryKey(target, 'owner-c', 'sent', 'first').resolved, true)
  const again = ledger.resolveUnknownByDeliveryKey(target, 'owner-c', 'released', 'second')
  assert.equal(again.resolved, false)
  assert.equal(stateOf(only.reservationId).state, 'sent')
})

check('A-39 找不到投递身份时不写任何行', () => {
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '39**23' }
  assert.equal(ledger.findByDeliveryKey(target, 'owner-missing'), null)
  const ruled = ledger.resolveUnknownByDeliveryKey(target, 'owner-missing', 'sent', 'noop')
  assert.equal(ruled.resolved, false)
  assert.equal(ruled.reservationId, null)
})

check('A-40 按提醒号找回候选：唯一时命中、两个账号时算歧义', () => {
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '40**11' }
  const limits = hours(10)
  const key = `${accountId}|private|40**11|inreminder:rm_40|reminder|s0`
  const only = ledger.reserve({ target, deliveryKey: key, limits, purpose: 'reminder' })
  assert.equal(only.ok, true)
  const candidates = ledger.findReminderCandidates('40**11', 'rm_40')
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0]?.reservationId, only.ok ? only.reservationId : '')
  assert.equal(candidates[0]?.accountId, accountId)

  // 另一个登录账号上的同一个提醒号：不能再当成同一笔。
  const second = ledger.reserve({ target: { ...target, accountId: 'qq_20002' }, deliveryKey: `${'qq_20002'}|private|40**11|inreminder:rm_40|reminder|s0`, limits, purpose: 'reminder' })
  assert.equal(second.ok, true)
  assert.equal(ledger.findReminderCandidates('40**11', 'rm_40').length, 2)
  // 别的对端号不受影响。
  assert.equal(ledger.findReminderCandidates('41**11', 'rm_40').length, 0)
})

check('A-41 事务内收敛：只有 unknown 能被写中一次', () => {
  const target: QqQuotaTarget = { accountId, scope: 'private', objectId: '42**11' }
  const limits = hours(10)
  const reserved = ledger.reserve({ target, deliveryKey: 'settle-in-tx', limits, purpose: 'reply' })
  assert.equal(reserved.ok, true)
  if (!reserved.ok) return
  // reserved 不是 unknown：事务内收敛必须拒绝。
  assert.equal(ledger.settleUnknownInTx(reserved.reservationId, 'sent', 'owner-received'), false)
  db.run(`UPDATE qq_quota_reservations SET state = 'unknown' WHERE reservation_id = ?`, [reserved.reservationId])
  assert.equal(ledger.settleUnknownInTx(reserved.reservationId, 'sent', 'owner-received'), true)
  assert.equal(stateOf(reserved.reservationId).state, 'sent')
  // 第二次已经不在 unknown：CAS 落空。
  assert.equal(ledger.settleUnknownInTx(reserved.reservationId, 'released', 'owner-not-received'), false)
  assert.equal(stateOf(reserved.reservationId).state, 'sent')
})

await opened.close?.()
try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  // Windows 上 sqlite 句柄可能还占着目录：临时目录不清理不算失败。
}

console.log(`[qq-quota] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

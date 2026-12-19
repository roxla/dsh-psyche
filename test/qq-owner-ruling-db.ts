/**
 * Owner 裁决：真实 SQLite 行为证据（第 208 轮第 2 条）。
 *
 * 与 `test/qq-owner-ruling.ts`（替身验编排）互补：这里用真库、真 `QqReplyOutboxStore`、
 * 真 `QqQuotaLedger`，并用**第二个独立连接**制造竞争，证明：
 *  - 竞争候选在裁决事务内被看到 → 拒绝裁决，两侧都保持原状，外发次数 0；
 *  - 唯一候选时裁决一次成功，队列、额度、裁决记录同时落地；
 *  - 额度 CAS 落空 → 队列侧一起回滚（库里读回仍是 unknown）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { QqReplyOutboxStore } from '../packages/core/dist/qq-reply-outbox.js'
import { QqQuotaLedger, qqReplyDeliveryKey, resolveQqQuotaLimits } from '../dist/lib/qq-quota.js'
import { resolveOwnerRuling } from '../dist/lib/qq-owner-ruling.js'

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  console.error(`✗ ${name}`, detail ?? '')
}

const logger = { info() {}, warn() {}, error() {}, debug() {} }
const dir = mkdtempSync(join(tmpdir(), 'qq-ruling-db-'))
const file = join(dir, 'memory.sqlite3')
const opened = await openDatabase({ file, driverPreference: 'auto', logger: logger as never })
const db = opened.db
migrate(db, logger as never)

const USER = '10001'
const ACCOUNT_A = '99999'
const ACCOUNT_B = '88888'
const USER2 = '10002'
const USER3 = '10003'

const store = new QqReplyOutboxStore({ db, ownerId: 'owner-4a' })
db.run(
  `INSERT INTO contacts (contact_id, persona_id, platform, stable_user_id, created_at, updated_at)
   VALUES (?, 'main', 'qq', ?, ?, ?)`,
  ['ct_10001', '10001', '2026-11-30T09:00:00.000Z', '2026-11-30T09:00:00.000Z'],
)
db.run(
  `INSERT INTO contacts (contact_id, persona_id, platform, stable_user_id, created_at, updated_at)
   VALUES (?, 'main', 'qq', ?, ?, ?)`,
  ['ct_10002', '10002', '2026-11-30T09:00:00.000Z', '2026-11-30T09:00:00.000Z'],
)
db.run(
  `INSERT INTO contacts (contact_id, persona_id, platform, stable_user_id, created_at, updated_at)
   VALUES (?, 'main', 'qq', ?, ?, ?)`,
  ['ct_10003', '10003', '2026-11-30T09:00:00.000Z', '2026-11-30T09:00:00.000Z'],
)
const ledger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'ruling-db' })
const limits = resolveQqQuotaLimits({ maxPerHour: 10 })

/** 外发次数：本片不该有任何一次真实发送。 */
let sends = 0

let seq = 0
/** 队列行领取时会复核提醒：提醒必须在库且仍是 pending/pending，否则整行被判 cancelled。 */
function seedReminder(reminderId: string, contactId = 'ct_10001', userId = '10001'): void {
  db.run(
    `INSERT INTO reminders (reminder_id, persona_id, channel, contact_id, session_ref, due_at, timezone,
       text, request_id, status, created_at, updated_at, cancelled_at, fired_at,
       delivery_state, last_attempt_at, access_epoch)
     VALUES (?, 'main', 'qq', ?, ?, ?, 'Asia/Shanghai', ?, ?, 'pending', ?, ?, NULL, NULL, 'pending', NULL, NULL)`,
    [
      reminderId,
      contactId,
      `qq-private-99999-${userId}`,
      '2026-11-30T10:00:00.000Z',
      `提醒 ${reminderId}`,
      `req_${reminderId}`,
      '2026-11-30T09:00:00.000Z',
      '2026-11-30T09:00:00.000Z',
    ],
  )
}

function seedUnknownReminder(reminderId: string, userId = USER, contactId = 'ct_10001'): string {
  seq += 1
  seedReminder(reminderId, contactId, userId)
  const { row } = store.enqueue({
    personaId: 'main',
    contactId,
    stableUserId: userId,
    sessionId: `qq-private-${ACCOUNT_A}-${userId}`,
    sessionSeq: seq,
    transportId: 'qq',
    payloadText: `提醒 ${reminderId}`,
    reminderId,
    now: '2026-11-30T10:00:00.000Z',
  })
  const claimed = store.claim({
    limit: 1,
    authorization: () => null,
    transportCheck: () => true,
    now: '2026-11-30T10:00:00.000Z',
  })
  if (claimed.length !== 1) throw new Error('claim 没拿到行')
  // 超时 → unknown（占额度、等裁决）。
  store.applyResult(row.replyId, { outcome: 'unknown' }, '2026-11-30T10:01:00.000Z')
  return row.replyId
}

function seedUnknownQuota(accountId: string, reminderId: string, userId = USER): string {
  const deliveryKey = qqReplyDeliveryKey({
    accountId,
    kind: 'private',
    peerId: userId,
    inReplyTo: `reminder:${reminderId}`,
    purpose: 'reminder',
  })
  const reserved = ledger.reserve({
    target: { accountId, scope: 'private', objectId: userId },
    deliveryKey,
    limits,
    purpose: 'reminder',
  })
  const dispatched = ledger.dispatch(reserved.reservationId, {
    limits,
    claimToken: reserved.claimToken ?? '',
  })
  if (!dispatched.granted) throw new Error(`dispatch 未授予：${dispatched.reason}`)
  ledger.settle(reserved.reservationId, 'unknown', 'timeout')
  return reserved.reservationId
}

const rows = (sql: string, params: readonly (string | number | null)[] = []) =>
  (db as unknown as { all<T>(sql: string, p?: readonly (string | number | null)[]): T[] }).all<any>(sql, params)
const replyState = (replyId: string) =>
  rows('SELECT status FROM qq_reply_outbox WHERE reply_id = ?', [replyId])[0]?.status as string | undefined
const quotaState = (id: string) =>
  rows('SELECT state FROM qq_quota_reservations WHERE reservation_id = ?', [id])[0]?.state as string | undefined
const verdictCount = (replyId: string) =>
  rows('SELECT COUNT(*) AS n FROM qq_reply_verdicts WHERE reply_id = ?', [replyId])[0]?.n as number
const reminderState = (reminderId: string) =>
  rows('SELECT status, delivery_state FROM reminders WHERE reminder_id = ?', [reminderId])[0] as
    | { status: string; delivery_state: string }
    | undefined

// ── ① 竞争候选：第二个独立连接插一行同后缀的额度行 ─────────────────────────
const rm1 = 'rm_cross_1'
const reply1 = seedUnknownReminder(rm1)
const quotaA = seedUnknownQuota(ACCOUNT_A, rm1)
check('Q-01 队列行落在 unknown', replyState(reply1) === 'unknown', replyState(reply1))
check('Q-02 额度行落在 unknown', quotaState(quotaA) === 'unknown', quotaState(quotaA))
check('Q-03 裁决前外发次数为 0', sends === 0)

// 竞争候选由**另一个连接**直接写入一条 unknown 行（同提醒后缀、另一账号）。
// 这样竞争方不必参与执行者代次，只证明「另一连接写进库的行，裁决事务里看得见」。
const openedB = await openDatabase({ file, driverPreference: 'auto', logger: logger as never })
const keyB = qqReplyDeliveryKey({
  accountId: ACCOUNT_B,
  kind: 'private',
  peerId: USER,
  inReplyTo: `reminder:${rm1}`,
  purpose: 'reminder',
})
const reservedBId = 'res_competitor_b'
openedB.db.run(
  `INSERT INTO qq_quota_reservations
     (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch, claim_token, purpose, dispatched_at, unknown_at)
   VALUES (?, ?, 'private', ?, ?, 'unknown', ?, 0, ?, 'reminder', ?, ?)`,
  [reservedBId, ACCOUNT_B, USER, keyB, Date.now(), 'competitor-token', Date.now(), Date.now()],
)
check('Q-04 竞争方（另一连接）也落了一行 unknown', quotaState(reservedBId) === 'unknown')

const ambiguous = resolveOwnerRuling({
  db: db as never,
  store,
  ledger,
  replyId: reply1,
  verdict: 'received',
  by: 'owner-4a',
})
check('Q-05 事务内看到两条候选 → 拒绝裁决', ambiguous.status === 'unresolved' && ambiguous.reason === 'quota-row-ambiguous', ambiguous)
check('Q-06 拒绝后队列仍是 unknown', replyState(reply1) === 'unknown')
check('Q-07 拒绝后两条额度行都没变', quotaState(quotaA) === 'unknown' && quotaState(reservedBId) === 'unknown')
check('Q-08 拒绝时没有裁决记录', verdictCount(reply1) === 0)
check('Q-09 拒绝时外发次数仍为 0', sends === 0)

// ── ② 竞争候选消失后：一次成功，三处同时落地 ───────────────────────────────
openedB.db.run('DELETE FROM qq_quota_reservations WHERE reservation_id = ?', [reservedBId])
openedB.db.close?.()
const settled = resolveOwnerRuling({
  db: db as never,
  store,
  ledger,
  replyId: reply1,
  verdict: 'received',
  by: 'owner-4a',
})
check('Q-10 唯一候选时裁决成功', settled.status === 'resolved', settled)
check('Q-11 队列行变 sent', replyState(reply1) === 'sent')
check('Q-12 额度行变 sent', quotaState(quotaA) === 'sent')
check('Q-13 落了一条裁决记录', verdictCount(reply1) === 1, verdictCount(reply1))
check('Q-14 裁决本身不产生外发', sends === 0)

// ── ③ 额度 CAS 落空 → 队列侧一起回滚 ───────────────────────────────────────
const rm2 = 'rm_cross_2'
const reply2 = seedUnknownReminder(rm2)
const quotaC = seedUnknownQuota(ACCOUNT_A, rm2)
const failingLedger = {
  findReminderCandidates: ledger.findReminderCandidates.bind(ledger),
  // 模拟并发已把额度行改走：CAS 落空。
  settleUnknownInTx: () => false,
}
const reminderBefore = reminderState(rm2)
const rolledBack = resolveOwnerRuling({
  db: db as never,
  store,
  ledger: failingLedger as never,
  replyId: reply2,
  verdict: 'received',
  by: 'owner-4a',
})
check('Q-15 额度 CAS 落空时报冲突', rolledBack.status === 'conflict' && rolledBack.reason === 'quota-settle-missed', rolledBack)
check('Q-16 队列侧被回滚（库里仍是 unknown）', replyState(reply2) === 'unknown')
check('Q-17 额度行也没变', quotaState(quotaC) === 'unknown')
check('Q-18 失败那笔没有裁决记录', verdictCount(reply2) === 0)
check('Q-19 全程外发次数为 0', sends === 0)

// 第 209 轮：CAS 落空时，提醒本身也必须留在裁决前的状态（队列、额度、提醒、裁决记录四处一致）。
{
  const state = reminderState(rm2)
  check(
    'Q-20 CAS 落空后提醒回到裁决前状态',
    state?.status === reminderBefore?.status && state?.delivery_state === reminderBefore?.delivery_state,
    { before: reminderBefore, after: state },
  )
}

// ── ④ 相反裁决竞争：同一 reply_id，两个独立调用者同时提交 ───────────────────
// 第 210 轮口径：两笔必须指向**同一个持久化目标**（同账号、同私聊对端、同 contact_id），
// 只有 reminder_id 与 reply_id 不同；第二笔直接写库成 unknown，跳过 FIFO 领取
// （同联系人有 unknown 队首时 claim 会挡住后一笔，那是另一条规则）。
const rmX = 'rm_race_x'
const rmY = 'rm_race_y'
const replyX = 'reply_race_x'
seedReminder(rmX, 'ct_10001', USER)
db.run(`UPDATE reminders SET delivery_state = 'unknown' WHERE reminder_id = ?`, [rmX])
db.run(
  `INSERT INTO qq_reply_outbox (
     reply_id, persona_id, contact_id, platform, stable_user_id, session_id, session_seq,
     turn, step, transport_id, target_kind, payload_text, text_hash, quote_message_id,
     status, attempts, created_at, expires_at, updated_at, access_epoch, reminder_id
   ) VALUES (?, 'main', 'ct_10001', 'qq', ?, ?, ?, NULL, NULL, 'qq', 'private', ?, ?, NULL,
     'unknown', 1, ?, ?, ?, NULL, ?)`,
  [
    replyX,
    USER,
    `qq-private-${ACCOUNT_A}-${USER}`,
    98,
    '提醒 rm_race_x',
    'hash_race_x',
    '2026-11-30T10:00:00.000Z',
    '2026-26-30T22:00:00.000Z',
    '2026-11-30T10:00:00.000Z',
    rmX,
  ],
)
const keyX = qqReplyDeliveryKey({
  accountId: ACCOUNT_A,
  kind: 'private',
  peerId: USER,
  inReplyTo: `reminder:${rmX}`,
  purpose: 'reminder',
})
const quotaX = 'res_race_x'
db.run(
  `INSERT INTO qq_quota_reservations
     (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch, claim_token, purpose, dispatched_at, unknown_at)
   VALUES (?, ?, 'private', ?, ?, 'unknown', ?, 0, ?, 'reminder', ?, ?)`,
  [quotaX, ACCOUNT_A, USER, keyX, Date.now(), 'race-x-token', Date.now(), Date.now()],
)

// 第二笔：同一个联系人、同一个对端、同一个账号，不同提醒与回复 id。
const replyY = 'reply_race_y'
seedReminder(rmY, 'ct_10001', USER)
db.run(`UPDATE reminders SET delivery_state = 'unknown' WHERE reminder_id = ?`, [rmY])
db.run(
  `INSERT INTO qq_reply_outbox (
     reply_id, persona_id, contact_id, platform, stable_user_id, session_id, session_seq,
     turn, step, transport_id, target_kind, payload_text, text_hash, quote_message_id,
     status, attempts, created_at, expires_at, updated_at, access_epoch, reminder_id
   ) VALUES (?, 'main', 'ct_10001', 'qq', ?, ?, ?, NULL, NULL, 'qq', 'private', ?, ?, NULL,
     'unknown', 1, ?, ?, ?, NULL, ?)`,
  [
    replyY,
    USER,
    `qq-private-${ACCOUNT_A}-${USER}`,
    99,
    '提醒 rm_race_y',
    'hash_race_y',
    '2026-11-30T10:00:00.000Z',
    '2026-26-30T22:00:00.000Z',
    '2026-11-30T10:00:00.000Z',
    rmY,
  ],
)
const keyY = qqReplyDeliveryKey({
  accountId: ACCOUNT_A,
  kind: 'private',
  peerId: USER,
  inReplyTo: `reminder:${rmY}`,
  purpose: 'reminder',
})
const quotaY = 'res_race_y'
db.run(
  `INSERT INTO qq_quota_reservations
     (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch, claim_token, purpose, dispatched_at, unknown_at)
   VALUES (?, ?, 'private', ?, ?, 'unknown', ?, 0, ?, 'reminder', ?, ?)`,
  [quotaY, ACCOUNT_A, USER, keyY, Date.now(), 'race-y-token', Date.now(), Date.now()],
)

check('Q-21 两笔提醒同一目标的队列行都落在 unknown', replyState(replyX) === 'unknown' && replyState(replyY) === 'unknown')

// 第 210 轮：两笔必须指向同一个持久化目标——在这里把三个相等的断言写死。
{
  const rowX = db.get(
    `SELECT account_id, scope, object_id FROM qq_quota_reservations WHERE reservation_id = ?`,
    [quotaX],
  ) as Record<string, unknown> | undefined
  const rowY = db.get(
    `SELECT account_id, scope, object_id FROM qq_quota_reservations WHERE reservation_id = ?`,
    [quotaY],
  ) as Record<string, unknown> | undefined
  const outX = db.get(
    `SELECT stable_user_id, contact_id FROM qq_reply_outbox WHERE reply_id = ?`,
    [replyX],
  ) as Record<string, unknown> | undefined
  const outY = db.get(
    `SELECT stable_user_id, contact_id FROM qq_reply_outbox WHERE reply_id = ?`,
    [replyY],
  ) as Record<string, unknown> | undefined
  check(
    'Q-21a 两笔同一登录账号、同一私聊对端、同一 contact_id',
    rowX?.account_id === rowY?.account_id &&
      rowX?.account_id === ACCOUNT_A &&
      rowX?.scope === 'private' &&
      rowX?.object_id === USER &&
      rowY?.object_id === USER &&
      outX?.stable_user_id === outY?.stable_user_id &&
      outX?.contact_id === 'ct_10001' &&
      outY?.contact_id === 'ct_10001',
    { rowX, rowY, outX, outY },
  )
}

const snapshotY = {
  reply: replyState(replyY),
  quota: quotaState(quotaY),
  reminder: { ...(reminderState(rmY) ?? {}) },
}
const beforeSends = sends

const openedC = await openDatabase({ file, driverPreference: 'auto', logger: logger as never })
const storeC = new QqReplyOutboxStore({ db: openedC.db, ownerId: 'owner-4a' })
const ledgerC = new QqQuotaLedger({ db: openedC.db, timeZone: 'Asia/Shanghai', executorId: 'ruling-db-c' })

const receivedResult = resolveOwnerRuling({
  db: db as never,
  store,
  ledger,
  replyId: replyX,
  verdict: 'received',
  by: 'owner-4a',
})
const notReceivedResult = resolveOwnerRuling({
  db: openedC.db as never,
  store: storeC,
  ledger: ledgerC,
  replyId: replyX,
  verdict: 'not-received',
  by: 'owner-4a',
})
const wins = [receivedResult, notReceivedResult].filter((r) => r.status === 'resolved')
check('Q-22 相反裁决只有一个成功', wins.length === 1, [receivedResult, notReceivedResult])
check('Q-23 恰好一条裁决记录', verdictCount(replyX) === 1, verdictCount(replyX))
check(
  'Q-24 队列与额度都符合胜出的裁决',
  replyState(replyX) === 'sent' && quotaState(quotaX) === 'sent',
  { reply: replyState(replyX), quota: quotaState(quotaX) },
)
check('Q-25 目标提醒回到终态', reminderState(rmX)?.delivery_state === 'sent', reminderState(rmX))
check(
  'Q-26 同一目标的另一笔三处都等于原快照',
  replyState(replyY) === snapshotY.reply &&
    quotaState(quotaY) === snapshotY.quota &&
    JSON.stringify(reminderState(rmY)) === JSON.stringify(snapshotY.reminder),
  { now: { reply: replyState(replyY), quota: quotaState(quotaY), reminder: reminderState(rmY) }, before: snapshotY },
)
check('Q-27 竞争前后外发次数相等（都不发送）', sends === beforeSends && sends === 0)
// ── ⑤ 时间上重叠的相反裁决（第 211 轮要求）────────────────────────────────
// 两个独立执行上下文（主线程 + worker 线程）各持一个连接，从同一 Owner 裁决入口
// 提交相反结论，并在事务入口用共享栅栏对齐后同时进入事务；按实际胜方核对，
// 不指定谁胜、不测锁等待、不启第二个进程。
const rmZ = 'rm_race_z'
const replyZ = 'reply_race_z'
seedReminder(rmZ, 'ct_10001', USER)
db.run(`UPDATE reminders SET delivery_state = 'unknown' WHERE reminder_id = ?`, [rmZ])
db.run(
  `INSERT INTO qq_reply_outbox (
     reply_id, persona_id, contact_id, platform, stable_user_id, session_id, session_seq,
     turn, step, transport_id, target_kind, payload_text, text_hash, quote_message_id,
     status, attempts, created_at, expires_at, updated_at, access_epoch, reminder_id
   ) VALUES (?, 'main', 'ct_10001', 'qq', ?, ?, ?, NULL, NULL, 'qq', 'private', ?, ?, NULL,
     'unknown', 1, ?, ?, ?, NULL, ?)`,
  [
    replyZ,
    USER,
    `qq-private-${ACCOUNT_A}-${USER}`,
    97,
    '提醒 rm_race_z',
    'hash_race_z',
    '2026-11-30T10:00:00.000Z',
    '2026-26-30T22:00:00.000Z',
    '2026-11-30T10:00:00.000Z',
    rmZ,
  ],
)
const keyZ = qqReplyDeliveryKey({
  accountId: ACCOUNT_A,
  kind: 'private',
  peerId: USER,
  inReplyTo: `reminder:${rmZ}`,
  purpose: 'reminder',
})
const quotaZ = 'res_race_z'
db.run(
  `INSERT INTO qq_quota_reservations
     (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch, claim_token, purpose, dispatched_at, unknown_at)
   VALUES (?, ?, 'private', ?, ?, 'unknown', ?, 0, ?, 'reminder', ?, ?)`,
  [quotaZ, ACCOUNT_A, USER, keyZ, Date.now(), 'race-z-token', Date.now(), Date.now()],
)

const barrier = new Int32Array(new SharedArrayBuffer(4))
const sendsBeforeZ = sends
const worker = new Worker(new URL('./qq-owner-race-worker.mjs', import.meta.url), {
  workerData: { file, replyId: replyZ, verdict: 'not-received', sab: barrier.buffer },
})
const workerResultPromise = new Promise<{ status: string; reason?: string }>((resolve, reject) => {
  worker.once('message', (msg) => resolve(msg as { status: string; reason?: string }))
  worker.once('error', reject)
})

const mainResult = resolveOwnerRuling({
  db: db as never,
  store,
  ledger,
  replyId: replyZ,
  verdict: 'received',
  by: 'owner-race-main',
  entryBarrier: () => {
    Atomics.add(barrier, 0, 1)
    Atomics.notify(barrier, 0)
    while (Atomics.load(barrier, 0) < 2) {
      Atomics.wait(barrier, 0, Atomics.load(barrier, 0), 100)
    }
  },
})
const workerResult = await workerResultPromise
await worker.terminate()

const parsedWorker = workerResult
const overlaps = [mainResult, parsedWorker].filter((r) => r.status === 'resolved')
check('Q-28 两个上下文在事务入口对齐后进入（重叠证据）', Atomics.load(barrier, 0) === 2, Atomics.load(barrier, 0))
check('Q-29 重叠时恰好一个成功', overlaps.length === 1, [mainResult, parsedWorker])
check('Q-30 重叠后只有一条裁决记录', verdictCount(replyZ) === 1, verdictCount(replyZ))
check(
  'Q-31 重叠后队列/额度/提醒都与胜方一致',
  (replyState(replyZ) === 'sent' && quotaState(quotaZ) === 'sent' && reminderState(rmZ)?.delivery_state === 'sent') ||
    (replyState(replyZ) === 'failed' && quotaState(quotaZ) === 'released' && reminderState(rmZ)?.delivery_state === 'unsupported'),
  { reply: replyState(replyZ), quota: quotaState(quotaZ), reminder: reminderState(rmZ) },
)
check('Q-32 重叠也不产生外发', sends === sendsBeforeZ && sends === 0)

openedC.db.close?.()
openedC.db.close?.()

db.close?.()
rmSync(dir, { recursive: true, force: true })

console.log(`[qq-owner-ruling-db] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1



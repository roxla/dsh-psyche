// QQ-UI-4 A 批第 189 轮：`replyOutbox.enabled=true` 时的普通私聊入口也必须走额度账本。
//
// 第 189 轮裁定：outbox 是普通私聊已支持的发送路径，worker 只有在
// `reserve → dispatch` 事务提交、取得派发许可之后才允许调 `transport.send`。
// 这里验的是 worker 与账本的接线（账本算法本身在 test/qq-quota.ts）：
// ① 第一条排队回复拿到许可 → transport 发出一次、账本落 sent；
// ② 第二条不同入站的回复因小时额度已满被挡下 → transport 未被调用、队列行按 permanent 收敛；
// ③ 同一入站 message_id 的第二条排队行 → 被投递身份挡住（delivery-duplicate）；
// ④ 队列行没有入站身份 → 不发（delivery-identity-missing）。
// ⑤ 崩溃序列（第 190 轮第 1 条）：transport 已发出、结算未写入 → 重启后队列与账本都必须是
//    unknown，跨出口重放合计外发次数不涨。
// ⑥ 上海午夜的日额度归属（第 190 轮第 3 条）。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { setActivityBudgetPolicy } from '../packages/core/dist/activity-budget.js'
import { Core } from '../packages/core/dist/store.js'
import { createReminder } from '../packages/core/dist/reminders.js'
import { enqueueReminderReply } from '../packages/core/dist/reminder-outbox.js'
import { QqReplyOutboxStore, refreshDeferredReplies } from '../packages/core/dist/qq-reply-outbox.js'
import type { QqReplyWorker } from '../packages/core/dist/qq-reply-worker.js'
import { QqQuotaLedger, qqReplyDeliveryKey, resolveQqQuotaLimits } from '../dist/lib/qq-quota.js'
import { QqBridge } from '../dist/lib/qq-bridge.js'

let passed = 0
let failed = 0
function ok(label: string, value: unknown, extra?: unknown): void {
  if (value) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label} ${JSON.stringify(extra)}`)
  }
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-quota-outbox-'))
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
const ledger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'test-outbox' })
ledger.beginEpoch()

const USER = '10007'
// 队列行对联系人/人格有外键：先建档，再入队。
const core = new Core({ db, config: {}, logger, dataDir: dir })
const contact = await core.resolveContact({ platform: 'qq', stableUserId: USER, displayName: 'outbox-4a' })
// 桶里的账号：桥接的额度键与限额解析都在这里，worker 只负责「拿许可再发」。
const bridge = new QqBridge(
  {
    enabled: true,
    wsUrl: 'ws://127.0.0.1:1',
    accessToken: '',
    provider: 'probe',
    model: 'probe',
    allowFrom: { owner: USER, extra: ['10008', '10010', '10011'] },
    contacts: [
      { stableUserId: USER, maxPerHour: 1 },
      { stableUserId: '10008', maxPerHour: 1 },
      { stableUserId: '10010', maxPerHour: 1 },
      { stableUserId: '10011', maxPerHour: 1 },
    ],
  },
  {
    host: {
      agents: {
        get: () => undefined,
        resume: async () => {
          throw new Error('no session')
        },
        create: async () => ({ agent: { followup: () => {} } }),
      },
      on: () => () => {},
    } as never,
    adapter: { announce: () => {}, forget: () => {}, size: () => 0 },
    logger,
    webSocket: class {} as never,
    allowLegacyAgentCreate: true,
    isSessionBound: () => false,
    quota: ledger,
  } as never,
)

const sent: Array<{ text: string }> = []
const transport = {
  id: 'qq',
  platform: 'qq',
  status: () => 'connected',
  send: async (_target: unknown, payload: { text: string }) => {
    const who = (_target as { stableUserId?: string; userId?: string } | null)?.stableUserId
      ?? (_target as { userId?: string } | null)?.userId
    if (who === '10010') {
      // 发送之后才出问题（超时/断连一类）：这条消息「可能已经发出去了」。
      sent.push({ text: payload.text })
      throw new Error('socket reset after write')
    }
    sent.push({ text: payload.text })
    return { outcome: 'accepted' as const }
  },
}
bridge.attachTransport(transport as never)

const store = new QqReplyOutboxStore({ db, ownerId: 'owner-4a' })
const worker = bridge.attachReplyOutbox(store, { enabled: true }) as QqReplyWorker | null
ok('开启 outbox 后能拿到 worker', worker !== null)
// Worker 只在「已启动」时才领取：这里直接起它（桥接实例本身不必连 socket）。
worker?.start()
await flush()

const enqueue = (seq: number, text: string, quoteMessageId: string | null): string => {
  const row = store.enqueue({
    personaId: 'main',
    contactId: contact.contactId,
    stableUserId: USER,
    sessionId: `qq-private-${contact.contactId}`,
    sessionSeq: seq,
    transportId: 'qq',
    payloadText: text,
    quoteMessageId,
    accessEpoch: bridge.accessEpochOf({ kind: 'private', userId: USER }),
  })
  return row.row.replyId
}

const quotaRows = (): Array<{ state: string; delivery_key: string; object_id: string }> =>
  (db as unknown as {
    all<T>(sql: string, params?: readonly (string | number | null)[]): T[]
  }).all<{ state: string; delivery_key: string; object_id: string }>(
    'SELECT state, delivery_key, object_id FROM qq_quota_reservations ORDER BY charged_at ASC',
    [],
  )

const firstId = enqueue(1, '第一条排队回复', 'in-1001')
ok('队列里有第一条', store.get(firstId)?.status === 'pending')

// ① 第一条：拿到许可 → 发出 → 结算 sent
await worker?.tick()
await flush()
ok('第一条经 worker 发出一次', sent.length === 1, { sent: sent.length })
ok('发送内容就是队列里的正文', sent[0]?.text === '第一条排队回复', sent[0])
const afterFirst = quotaRows()
ok('账本记了一行', afterFirst.length === 1, afterFirst.length)
ok('该行结算为 sent（不是 dispatching）', afterFirst[0]?.state === 'sent', afterFirst[0])

// ② 第二条不同入站：小时额度已满 → transport 不再被调用
const secondId = enqueue(2, '第二条排队回复', 'in-1002')
await worker?.tick()
await flush()
ok('第二条没有发出去（transport 仍 1 次）', sent.length === 1, { sent: sent.length })
const secondRow = store.get(secondId)
ok('被挡下的队列行按 permanent 收敛', secondRow?.status === 'failed', secondRow?.status)
ok('原因写的是额度窗口', secondRow?.lastErrorCode === 'quota-hour', secondRow?.lastErrorCode)

// ③ 同一入站 message_id：新的队列行也拿不到第二个键
const dupId = enqueue(3, '同一入站的第二条', 'in-1001')
await worker?.tick()
await flush()
ok('同一入站的重放不再外发', sent.length === 1, { sent: sent.length })
const dupRow = store.get(dupId)
ok(
  '同一入站被投递身份挡下',
  dupRow?.status === 'failed' && dupRow?.lastErrorCode === 'delivery-duplicate',
  { status: dupRow?.status, errorCode: dupRow?.lastErrorCode },
)

// ④ 没有入站身份：队列行不许发
const noId = enqueue(4, '没有入站身份', null)
await worker?.tick()
await flush()
ok('缺入站身份的队列行不发', sent.length === 1, { sent: sent.length })
const noIdRow = store.get(noId)
ok(
  '缺身份记为 delivery-identity-missing',
  noIdRow?.status === 'failed' && noIdRow?.lastErrorCode === 'delivery-identity-missing',
  { status: noIdRow?.status, errorCode: noIdRow?.lastErrorCode },
)
ok('账本里没有多出预占行', quotaRows().length === 1, quotaRows().length)

// ⑤ 崩溃序列（第 190 轮第 1 条）：发出去了，结算却没写进来 —— 重启后两侧都必须是 unknown，
//    而且经 worker 重领和直发入口重放，合计外发次数不许再涨。
const USER2 = '10008'
const contact2 = await core.resolveContact({ platform: 'qq', stableUserId: USER2, displayName: 'outbox-4a-2' })
const crashId = store.enqueue({
  personaId: 'main',
  contactId: contact2.contactId,
  stableUserId: USER2,
  sessionId: `qq-private-${contact2.contactId}`,
  sessionSeq: 10,
  transportId: 'qq',
  payloadText: '崩溃前发出的一条',
  quoteMessageId: 'in-2001',
  accessEpoch: bridge.accessEpochOf({ kind: 'private', userId: USER2 }),
}).row.replyId
// 复现 worker 当时的顺序：领行 → 拿许可 → 调 transport.send → 进程在这里没了（结果与结算都没落）。
const crashClaim = store.claim({ limit: 1, authorization: () => null, transportCheck: () => true })
ok('崩溃前领到的就是这一行', crashClaim.length === 1 && crashClaim[0]?.replyId === crashId, crashClaim.length)
const crashTarget = { accountId: 'self', scope: 'private' as const, objectId: USER2 }
const crashLimits = resolveQqQuotaLimits({ maxPerHour: 1 })
const crashKey = qqReplyDeliveryKey({
  accountId: 'self',
  kind: 'private',
  peerId: USER2,
  inReplyTo: 'in-2001',
  purpose: 'reply',
  segment: 0,
})
const crashReserved = ledger.reserve({ target: crashTarget, deliveryKey: crashKey, limits: crashLimits })
ok('崩溃前预占成功', crashReserved.ok === true && crashReserved.reused === false, crashReserved)
const crashReservationId = crashReserved.ok ? crashReserved.reservationId : ''
ok('崩溃前取得派发许可', ledger.dispatch(crashReservationId, { limits: crashLimits , claimToken: tokenOf(crashReservationId) as string}).granted === true)
sent.push({ text: '崩溃前发出的一条' })
const sentAfterCrash = sent.length

// —— 重启：同一条持久库，按生产路径的两个恢复入口各跑一次
const recoveredQueue = store.recoverInflight()
ok('重启把队列行收敛为 unknown', recoveredQueue >= 1 && store.get(crashId)?.status === 'unknown', {
  recoveredQueue,
  status: store.get(crashId)?.status,
})
const ledger2 = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'test-outbox-2' })
ledger2.beginEpoch()
const recoveredLedger = ledger2.recoverStaleDispatching()
ok('重启把账本行收敛为 unknown', recoveredLedger >= 1, recoveredLedger)
const stateOf = (id: string): string =>
  (db as unknown as { get<T>(sql: string, params?: readonly (string | number | null)[]): T | undefined })
    .get<{ state: string }>('SELECT state FROM qq_quota_reservations WHERE reservation_id = ?', [id])?.state ?? 'missing'
ok('账本那一行确实是 unknown', stateOf(crashReservationId) === 'unknown', stateOf(crashReservationId))
ok('窗口内仍占 1 条（unknown 不退额）', ledger2.used(crashTarget, 'hour') === 1, ledger2.used(crashTarget, 'hour'))
// 迟到的成功回执：只许留审计，不许改结论
const lateSettle = ledger2.settle(crashReservationId, 'sent', 'send-ok')
ok('迟到成功回执不覆盖 unknown', lateSettle === false)
ok('迟到回执之后状态仍是 unknown', stateOf(crashReservationId) === 'unknown', stateOf(crashReservationId))

// 跨出口重放 A：worker 重领 + 直发入口各来一次，合计外发次数不许涨
// （重启时旧实例已被新代次顶掉，这里让它作为当前执行者重新登记，后面的出口才拿得到许可）
ledger.beginEpoch()
const replayId = store.enqueue({
  personaId: 'main',
  contactId: contact2.contactId,
  stableUserId: USER2,
  sessionId: `qq-private-${contact2.contactId}`,
  sessionSeq: 11,
  transportId: 'qq',
  payloadText: '重放同一条入站',
  quoteMessageId: 'in-2001',
  accessEpoch: bridge.accessEpochOf({ kind: 'private', userId: USER2 }),
}).row.replyId
await worker?.tick()
await flush()
const replayRow = store.get(replayId)
ok('worker 重领同一入站也发不出去', sent.length === sentAfterCrash, { sent: sent.length })
// 队列自己的 FIFO 语义：同一联系人队首还是那条 unknown，整条联系人都被阻塞，
// 所以这一行连领取都轮不到——它既不会发出，也不会被记成别的结论。
ok('重领的行仍停在 pending（被队首 unknown 阻塞）', replayRow?.status === 'pending', replayRow?.status)
const directReplay = await bridge.sendReplyText(
  { kind: 'private', platform: 'qq', userId: USER2 } as never,
  '直发重放同一条入站',
  'in-2001',
)
ok('直发入口重放也被挡', directReplay.ok === false, directReplay)
ok('两个出口合计外发次数没有增加', sent.length === sentAfterCrash, { sent: sent.length })

// ⑥ 上海午夜的日额度归属（第 190 轮第 3 条）：A 批把 Asia/Shanghai 当唯一有效额度时区。
// 先把单行高水位清零：前面的用例用真实时钟跑过，高水位会把「现在」抬到 11-30，
// 那样 23:59 的预占会被记进次日窗口，这条用例就变成「取决于今天几点跑」。
db.run('UPDATE qq_quota_meta SET clock_high_water = 0')
let dayClock = Date.parse('2026-11-29T15:59:00Z') // 上海 23:59
const dayLedger = new QqQuotaLedger({
  db,
  timeZone: 'Asia/Shanghai',
  executorId: 'test-outbox-day',
  now: () => dayClock,
})
dayLedger.beginEpoch()
const dayTarget = { accountId: 'self', scope: 'private' as const, objectId: '10009' }
const dayReserved = dayLedger.reserve({
  target: dayTarget,
  deliveryKey: 'day-1',
  limits: resolveQqQuotaLimits({ maxPerDay: 1 }),
})
ok('上海 23:59 记下的日额度是 1', dayReserved.ok === true && dayLedger.used(dayTarget, 'day') === 1, dayLedger.used(dayTarget, 'day'))
dayClock = Date.parse('2026-11-29T16:01:00Z') // 上海次日 00:01
ok('过了上海午夜，日额度归零', dayLedger.used(dayTarget, 'day') === 0, dayLedger.used(dayTarget, 'day'))

// ⑦ 发送之后才失败：结果只能记 unknown（不许当成「没发出去」退额），第 190 轮第 2 条
// ⑥ 的日窗口用例自己起了一个新执行者，这里让主账本重新登记为当前执行者。
ledger.beginEpoch()
const USER3 = '10010'
const contact3 = await core.resolveContact({ platform: 'qq', stableUserId: USER3, displayName: 'outbox-4a-3' })
const postSendId = store.enqueue({
  personaId: 'main',
  contactId: contact3.contactId,
  stableUserId: USER3,
  sessionId: `qq-private-${contact3.contactId}`,
  sessionSeq: 20,
  transportId: 'qq',
  payloadText: '发出之后连接断了',
  quoteMessageId: 'in-3001',
  accessEpoch: bridge.accessEpochOf({ kind: 'private', userId: USER3 }),
}).row.replyId
const beforePostSend = sent.length
await worker?.tick()
await flush()
ok('这条确实调用过 transport', sent.length === beforePostSend + 1, { sent: sent.length, row: store.get(postSendId) })
const postSendTarget = { accountId: 'self', scope: 'private' as const, objectId: USER3 }
ok('发送后失败的用量记成 unknown 仍占额度', ledger.used(postSendTarget, 'hour') === 1, ledger.used(postSendTarget, 'hour'))
const postSendState = quotaRows().filter((row) => row.state === 'unknown')
ok('账本里为这条留下 unknown 行（不是 released）', postSendState.length >= 1, postSendState.length)
ok('队列行按真实结果收敛为 unknown', store.get(postSendId)?.status === 'unknown', store.get(postSendId)?.status)

// ⑧ B 批：提醒因额度不足延后 —— 保留原队列行与提醒身份，不判死、不发送；
// 普通对话回复没有延后通道（在 test/qq-reply-worker.ts 里另有反证）。
ledger.beginEpoch()
const USER4 = '10011'
const contact4 = await core.resolveContact({ platform: 'qq', stableUserId: USER4, displayName: 'outbox-4a-4' })
const reminderLimits = resolveQqQuotaLimits({ maxPerHour: 1 })
const reminderTarget = { accountId: 'self', scope: 'private' as const, objectId: USER4 }
// 先把这个小额度用掉一条：等价于「这个对象这个小时已经回复过一次」。
const filled = ledger.reserve({ target: reminderTarget, deliveryKey: 'fill-10011', limits: reminderLimits })
const filledId = filled.ok ? filled.reservationId : ''
ok('先把 10011 的小时额度用掉一条', filled.ok && ledger.dispatch(filledId, { limits: reminderLimits , claimToken: tokenOf(filledId) as string}).granted)
ledger.settle(filledId, 'sent', 'send-ok')

const createdReminder = createReminder({
  db: db as never,
  personaId: 'main',
  receiver: { channel: 'qq', contactId: contact4.contactId },
  dueAt: new Date().toISOString(),
  timezone: 'Asia/Shanghai',
  text: '提醒：这条只能等到额度腾出名额',
  requestId: 'req-quota-defer-1',
  now: new Date(),
})
const reminder = createdReminder.reminder
ok('提醒登记成功', reminder !== undefined, createdReminder.status)
// 提醒派发链路默认写 delivery_state='unsupported'（自动发送尚未启用）；
// 这里手动改成 pending，模拟「派发已启用、只差额度」的那一刻。
;(db as unknown as { run(sql: string, params?: readonly unknown[]): unknown }).run(
  'UPDATE reminders SET delivery_state = ? WHERE reminder_id = ?',
  ['pending', (reminder as { reminder_id: string }).reminder_id],
)
const enqueuedReminder = enqueueReminderReply({
  db: db as never,
  ownerId: 'owner-4a',
  personaId: 'main',
  reminder: reminder as never,
  transportId: 'qq',
  accessEpoch: bridge.accessEpochOf({ kind: 'private', userId: USER4 }),
  now: new Date().toISOString(),
})
const reminderRowId = enqueuedReminder.replyId
ok('提醒进了队列且带提醒身份', store.get(reminderRowId)?.reminderId !== null, store.get(reminderRowId))

const beforeReminder = sent.length
await worker?.tick()
await flush()
const reminderRow = store.get(reminderRowId)
ok('额度已满时这条提醒没有发出', sent.length === beforeReminder, { sent: sent.length })
ok('提醒行仍是 pending（没被判死）', reminderRow?.status === 'pending', reminderRow?.status)
ok('原因写明是等额度（quota-wait）', reminderRow?.lastErrorCode === 'quota-wait', reminderRow?.lastErrorCode)
const retryAtMs = reminderRow?.retryAt === null || reminderRow?.retryAt === undefined
  ? 0
  : Date.parse(reminderRow.retryAt)
ok('下次尝试时刻被排到了未来（额度窗口腾出之后）', retryAtMs > Date.now(), reminderRow?.retryAt)
// 第 194 轮第 1 条：不只断言「在未来」，还要从队列行读回的时刻与账本算出的最早可用时刻一致。
const expectedRetryAt = ledger.nextAvailableAt(reminderTarget, 'hour', 1)
ok(
  '读回的 retry_at 等于账本按当前上限算出的最早可用时刻',
  Math.abs(retryAtMs - expectedRetryAt) < 5 * 60 * 1000,
  { retryAtMs, expectedRetryAt, deltaMs: retryAtMs - expectedRetryAt },
)

// ⑨ 延后之后到点重领：同一笔提醒恰好发出一次（第 192 轮第 2 条）。
// 用改库代替等一小时：把这个对象的小时占用挪到 2 小时前（小时窗口不再计入），
// 再把这条队列行的 retry_at 拨到过去——等价于「额度腾出来了，时间也到了」。
const reminderDb = db as unknown as {
  run(sql: string, params?: readonly unknown[]): { changes?: number } | number
}
reminderDb.run('UPDATE qq_quota_reservations SET charged_at = charged_at - 7200000 WHERE object_id = ?', [USER4])
const pastIso = new Date(Date.now() - 60_000).toISOString()
reminderDb.run('UPDATE qq_reply_outbox SET retry_at = ?, updated_at = ? WHERE reply_id = ?', [
  pastIso,
  new Date().toISOString(),
  reminderRowId,
])
const beforeRetry = sent.length
await worker?.tick()
await flush()
ok('到点后这笔提醒只发出一次', sent.length === beforeRetry + 1, { sent: sent.length })
ok('发完后队列行按真实结果收敛为 sent', store.get(reminderRowId)?.status === 'sent', store.get(reminderRowId)?.status)
await worker?.tick()
await flush()
ok('再跑一轮不再重复外发', sent.length === beforeRetry + 1, { sent: sent.length })

// ⑩ 第 193 轮第 1 条：额度可用时刻必须是「找回复时段」的起点。
// 场景：允许时段每日 18:00–23:00，现在 22:50（在窗内），额度 23:10 才腾出（已在窗外）。
// 从「现在」找窗口得到 null（窗内），算出来的时刻就会落在窗外；从 23:10 找才会到次日 18:00。
const USER5 = '10012'
let windowClock = Date.parse('2026-11-29T14:50:00Z') // 上海 2026-11-29 22:50
const windowLedger = new QqQuotaLedger({
  db,
  timeZone: 'Asia/Shanghai',
  executorId: 'test-outbox-window',
  now: () => windowClock,
})
windowLedger.beginEpoch()
const bridge2 = new QqBridge(
  {
    enabled: true,
    wsUrl: 'ws://127.0.0.1:1',
    accessToken: '',
    provider: 'probe',
    model: 'probe',
    allowFrom: { owner: USER, extra: [USER5] },
    contacts: [{ stableUserId: USER5, maxPerHour: 1 }],
  },
  {
    host: {
      agents: {
        get: () => undefined,
        resume: async () => {
          throw new Error('no session')
        },
        create: async () => ({ agent: { followup: () => {} } }),
      },
      on: () => () => {},
    } as never,
    adapter: { announce: () => {}, forget: () => {}, size: () => 0 },
    logger,
    webSocket: class {} as never,
    allowLegacyAgentCreate: true,
    isSessionBound: () => false,
    quota: windowLedger,
    now: () => windowClock,
  } as never,
)
bridge2.applyReplySchedules({
  [`private:${USER5}`]: {
    mode: 'windows',
    timeZone: 'Asia/Shanghai',
    windows: [{ days: [1, 2, 3, 4, 5, 6, 7], startMinute: 1080, endMinute: 1380 }],
  },
})
const quotaAt = Date.parse('2026-11-29T15:10:00Z') // 上海 23:10
ok('从「现在」找窗口会误判为窗内', bridge2.nextPrivateSendAt(USER5, new Date(windowClock)) === null)
const fromQuota = bridge2.nextPrivateSendAt(USER5, new Date(quotaAt))
ok('从额度腾出时刻找窗口会推到次日 18:00',
  fromQuota instanceof Date && fromQuota.toISOString() === '2026-11-30T10:00:00.000Z',
  fromQuota instanceof Date ? fromQuota.toISOString() : fromQuota)
// 上面证明的是 API 语义，还要证明 defer 真的把额度时刻当起点（否则接线写回「从现在找」照样过）。
const bridgeSource = readFileSync(new URL('../packages/qq/src/business/qq-bridge.ts', import.meta.url), 'utf8')
ok('延后时刻用的是「额度可用那一刻」作起点，不是此刻',
  bridgeSource.includes('this.nextPrivateSendAt(row.stableUserId, new Date(until === 0 ? this.#clock() : until))'))

// ⑪ 第 193 轮第 2 条：先拿到 reserved、派发复核时才遇限的分支。
// 用「预占时上限宽、派发时上限被调小」复现，验证 abandon 之后名额不再被白占。
const USER6 = '10013'
const shrinkTarget = { accountId: 'self', scope: 'private' as const, objectId: USER6 }
const wideLimits = resolveQqQuotaLimits({ maxPerHour: 5 })
const narrowLimits = resolveQqQuotaLimits({ maxPerHour: 1 })
const shrinkFill = windowLedger.reserve({ target: shrinkTarget, deliveryKey: 'shrink-fill-1', limits: wideLimits })
const shrinkFillId = shrinkFill.ok ? shrinkFill.reservationId : ''
windowLedger.dispatch(shrinkFillId, { limits: wideLimits , claimToken: tokenOf(shrinkFillId) as string})
windowLedger.settle(shrinkFillId, 'sent', 'send-ok')
const shrinkReserved = windowLedger.reserve({ target: shrinkTarget, deliveryKey: 'shrink-old-1', limits: wideLimits, purpose: 'reminder' })
const shrinkReservedId = shrinkReserved.ok ? shrinkReserved.reservationId : ''
ok('旧领取者在宽上限下拿到了预占', shrinkReserved.ok)
const shrinkDenied = windowLedger.dispatch(shrinkReservedId, { limits: narrowLimits , claimToken: tokenOf(shrinkReservedId) as string})
ok('上限调小后派发复核拒绝这一轮许可', shrinkDenied.granted === false, shrinkDenied)
ok('拒绝原因是额度不足并指明周期', shrinkDenied.granted === false && shrinkDenied.reason === 'quota-exceeded'
  && shrinkDenied.period === 'hour', shrinkDenied)
// dispatch 自己就在同一事务里把这行置成 released（第 187 轮口子：不许别人替它退额）。
const shrinkAfter = quotaRows().filter((row) => row.delivery_key === 'shrink-old-1')[0]
ok('被拒的那行由 dispatch 自己收敛为 released', shrinkAfter !== undefined && shrinkAfter.state === 'released', shrinkAfter)
ok('再放弃一次是幂等的（前态已不是 reserved）', windowLedger.abandon(shrinkReservedId, 'dispatch-quota-exceeded', tokenOf(shrinkReservedId) as string) === false)
ok('旧领取者拿不回这一轮的许可', windowLedger.dispatch(shrinkReservedId, { limits: narrowLimits , claimToken: tokenOf(shrinkReservedId) as string}).granted === false)
ok('该对象此刻只剩真实占用的一条', windowLedger.used(shrinkTarget, 'hour') === 1, windowLedger.used(shrinkTarget, 'hour'))

// ⑫ 第 194 轮第 1 条（账本层）：B 重新预占之后，旧领取者 A 既拿不到许可、也退不了额。
// 只有「能证明从未进入 dispatching」的 released 行（reason = quota-presend-*）才允许重新预占。
db.run("UPDATE qq_quota_reservations SET charged_at = charged_at - 7200000 WHERE delivery_key = 'shrink-fill-1'")
windowClock = Date.parse('2026-11-30T10:00:00Z') // 上海次日 18:00
const claimerB = new QqQuotaLedger({
  db,
  timeZone: 'Asia/Shanghai',
  executorId: 'test-claimer-b',
  now: () => windowClock,
})
claimerB.beginEpoch()
const reopened = claimerB.reserve({ target: shrinkTarget, deliveryKey: 'shrink-old-1', limits: narrowLimits, purpose: 'reminder' })
ok('新领取者 B 用同一投递键重新预占成功', reopened.ok && reopened.state === 'reserved', reopened)
const reopenedId = reopened.ok ? reopened.reservationId : ''
ok('重新预占沿用同一 reservation_id（审计链不断）', reopenedId === shrinkReservedId, {
  reopenedId,
  shrinkReservedId,
})
const aDispatch = windowLedger.dispatch(reopenedId, { limits: narrowLimits , claimToken: tokenOf(reopenedId) as string})
ok('旧领取者 A 在 B 重新预占后拿不到许可', aDispatch.granted === false && aDispatch.reason === 'stale-executor', aDispatch)
const bDispatch = claimerB.dispatch(reopenedId, { limits: narrowLimits , claimToken: tokenOf(reopenedId) as string})
ok('新领取者 B 取得许可', bDispatch.granted === true, bDispatch)
ok('旧领取者 A 退不掉 B 的额度', windowLedger.abandon(reopenedId, 'dispatch-quota-exceeded', tokenOf(reopenedId) as string) === false)
ok('B 的预占仍然有效（已 dispatching）',
  quotaRows().filter((row) => row.delivery_key === 'shrink-old-1')[0]?.state === 'dispatching',
  quotaRows().filter((row) => row.delivery_key === 'shrink-old-1')[0])
claimerB.settle(reopenedId, 'sent', 'send-ok')
ok('B 结算后该键为 sent，且仍只占一条',
  quotaRows().filter((row) => row.delivery_key === 'shrink-old-1')[0]?.state === 'sent' &&
    claimerB.used(shrinkTarget, 'hour') === 1,
  { rows: quotaRows().filter((row) => row.delivery_key === 'shrink-old-1'), used: claimerB.used(shrinkTarget, 'hour') })

// ⑬ 第 195 轮第 2 条：一条真实提醒贯通「额度腾出 → 找时段起点 → 到点只发一次」。
// 场景：允许时段每日 18:00–23:00；占用计费在 22:10，小时上限 1 → 23:10 才腾出；
// 而 23:10 已在窗外，所以正确的唤醒时刻是次日 18:00（上海）= 2026-11-30T10:00Z。
// 三条时钟（桥接判定、队列 claim、额度账本）在这里共用同一份可注入时钟；
// 只注入账本就会出现「按 23:10 算额度、按真实时间判窗外」的假结果（差三个小时的旧 bug）。
const EVE_FILL_CHARGED = Date.parse('2026-11-29T14:10:00Z') // 上海 22:10
const EVE_REMINDER_AT = Date.parse('2026-11-29T14:50:00Z') // 上海 22:50
const EVE_NEXT_WINDOW = '2026-11-30T10:00:00.000Z' // 上海次日 18:00
// 队列的 now 契约是 ISO 字符串：传 Date 会在 deferForQuota 里抛「now 必须是非空 ISO 时间」。
const winStore = new QqReplyOutboxStore({ db, ownerId: 'owner-4a', now: () => new Date(windowClock).toISOString() })
db.run('UPDATE qq_quota_meta SET clock_high_water = 0')
// 账本把时钟高水位缓存在实例里：直接把库里的高水位改小之后必须读回一次，
// 否则 still 用 ⑫ 段抬到的未来时刻当「现在」（本次失败的真正原因）。
windowLedger.syncEpoch()
db.run("DELETE FROM qq_quota_reservations WHERE object_id = ?", [USER5])
windowClock = EVE_FILL_CHARGED
bridge2.applyReplySchedules({
  [`private:${USER5}`]: {
    mode: 'windows',
    timeZone: 'Asia/Shanghai',
    windows: [{ days: [1, 2, 3, 4, 5, 6, 7], startMinute: 1080, endMinute: 1380 }],
  },
})
const eveningTarget = { accountId: 'self', scope: 'private' as const, objectId: USER5 }
const eveningLimits = resolveQqQuotaLimits({ maxPerHour: 1 })
const eveningFill = windowLedger.reserve({ target: eveningTarget, deliveryKey: 'evening-fill-1', limits: eveningLimits })
const eveningFillId = eveningFill.ok ? eveningFill.reservationId : ''
ok('场景前置：22:10 的占用真的写进去了', eveningFill.ok, eveningFill)
if (eveningFillId !== '') {
  windowLedger.dispatch(eveningFillId, { limits: eveningLimits , claimToken: tokenOf(eveningFillId) as string})
  windowLedger.settle(eveningFillId, 'sent', 'send-ok')
}
const contact5 = await core.resolveContact({ platform: 'qq', stableUserId: USER5, displayName: '窗外提醒对象' })
windowClock = EVE_REMINDER_AT
const eveningCreated = createReminder({
  db: db as never,
  personaId: 'main',
  receiver: { channel: 'qq', contactId: contact5.contactId },
  dueAt: new Date(windowClock).toISOString(),
  timezone: 'Asia/Shanghai',
  text: '窗外提醒正文',
  requestId: 'req-quota-window-evening',
  now: new Date(windowClock),
})
const eveningReminder = eveningCreated.reminder as unknown as { reminder_id: string }
db.run("UPDATE reminders SET delivery_state = 'pending' WHERE reminder_id = ?", [eveningReminder.reminder_id])
const eveningEnqueued = enqueueReminderReply({
  db: db as never,
  ownerId: 'owner-4a',
  personaId: 'main',
  reminder: eveningCreated.reminder as never,
  transportId: 'qq',
  accessEpoch: bridge2.accessEpochOf({ kind: 'private', userId: USER5 }),
  now: new Date(windowClock).toISOString(),
})
const windowSent: Array<{ text: string }> = []
const windowTransport = {
  id: 'qq',
  platform: 'qq',
  status: () => 'connected',
  send: async (_target: unknown, payload: { text: string }) => {
    windowSent.push({ text: payload.text })
    return { outcome: 'accepted' as const }
  },
}
bridge2.attachTransport(windowTransport as never)
const windowWorker = bridge2.attachReplyOutbox(winStore, { enabled: true })
ok('第二个桥接拿到了 worker', windowWorker !== null)
windowWorker?.start()
await windowWorker?.tick()
const deferredRow = winStore.get(eveningEnqueued.replyId)
ok('提醒在派发前遇限时被延后而不是判死',
  deferredRow?.status === 'pending' && deferredRow?.lastErrorCode === 'quota-wait', deferredRow)
ok('队列实际写入的 retry_at 是次日上海 18:00', deferredRow?.retryAt === EVE_NEXT_WINDOW, deferredRow?.retryAt)
ok('22:50 那一轮没有外发', windowSent.length === 0, windowSent.length)
windowClock = Date.parse('2026-11-29T15:10:00Z') // 上海 23:10：额度刚腾出，但已在窗外
await windowWorker?.tick()
ok('23:10 只推进时钟时不外发', windowSent.length === 0, windowSent.length)
windowClock = Date.parse(EVE_NEXT_WINDOW)
await windowWorker?.tick()
ok('次日 18:00 之后这条提醒恰好发出一次', windowSent.length === 1, windowSent.length)
const eveningAfter = winStore.get(eveningEnqueued.replyId)
ok('原提醒行收敛为 sent', eveningAfter?.status === 'sent', eveningAfter?.status)
const eveningQuota = quotaRows().filter((row) => row.object_id === USER5)
ok('该对象只剩真实发出的一条额度行', eveningQuota.length === 2 && eveningQuota.every((row) => row.state === 'sent'),
  eveningQuota.map((row) => [row.delivery_key, row.state]))
await windowWorker?.tick()
ok('再 tick 不会重复外发', windowSent.length === 1, windowSent.length)

windowClock = Date.parse('2026-11-30T11:15:00Z')
const budgetNow = () => new Date(windowClock).toISOString()
const budgetReminder = createReminder({
  db: db as never, personaId: 'main', receiver: { channel: 'qq', contactId: contact5.contactId },
  dueAt: budgetNow(), timezone: 'Asia/Shanghai', text: '共享预算提醒', requestId: 'req-activity-budget', now: new Date(windowClock),
})
const budgetReminderId = (budgetReminder.reminder as unknown as { reminder_id: string }).reminder_id
db.run("UPDATE reminders SET delivery_state='pending' WHERE reminder_id=?", [budgetReminderId])
const budgetReply = enqueueReminderReply({
  db: db as never, ownerId: 'owner-4a', personaId: 'main', reminder: budgetReminder.reminder as never, transportId: 'qq',
  accessEpoch: bridge2.accessEpochOf({ kind: 'private', userId: USER5 }), now: budgetNow(),
})
const countQuotaBeforeBudget = quotaRows().length
const sentBudgetCount = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM activity_budget_runs WHERE action='proactive-send' AND state='consumed'")?.n
const consumptionBefore = sentBudgetCount()
setActivityBudgetPolicy(db, { actions: 0, concurrency: 4 })
await windowWorker?.tick()
const waitingBudget = winStore.get(budgetReply.replyId)
ok('共享额度不足不发提醒也不拿 QQ 额度', windowSent.length === 1 && quotaRows().length === countQuotaBeforeBudget)
ok('同一队列行延后且不消耗发送尝试', waitingBudget?.status === 'pending' && waitingBudget.lastErrorCode === 'activity-budget-wait' &&
  waitingBudget.attempts === 0 && waitingBudget.retryAt === '2026-11-30T11:16:00.000Z', waitingBudget)
refreshDeferredReplies({ db, now: budgetNow(), plan: () => ({ kind: 'open' }) })
ok('时段恢复扫描不清除共享预算的退避', winStore.get(budgetReply.replyId)?.retryAt === waitingBudget?.retryAt)
setActivityBudgetPolicy(db, { actions: 256, concurrency: 4 })
await windowWorker?.tick()
ok('退避期内保持零额外发送', windowSent.length === 1)
windowClock += 60_000
await windowWorker?.tick()
ok('共享及 QQ 额度都通过后原提醒发出一次', windowSent.length === 2 && winStore.get(budgetReply.replyId)?.status === 'sent')
ok('一次发送恰好结算一条共享主动消息', sentBudgetCount() === (consumptionBefore ?? 0) + 1)
await windowWorker?.stop()
await worker?.stop()
await opened.close?.()
try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  // Windows 上 sqlite 句柄可能还占着目录：临时目录不清不算失败。
}

console.log(`[qq-quota-outbox] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

// QQ-UI-4 A 批：额度账本接进桥接发送路径的端到端证据。
//
// 这里验的是「接线」，不是账本算法本身（那在 test/qq-quota.ts）：
// ① 第一条私聊外发占用额度、结算为 sent；
// ② 第二条在发送前被账本挡下——socket 上没有第二次发送，库里也没有多出预占行；
// ③ 拒绝事件写的是 `quota-presend-hour`（能看出是哪个窗口满的）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { QqBridge } from '../dist/lib/qq-bridge.js'
import { QqQuotaLedger } from '../dist/lib/qq-quota.js'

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

class Socket {
  static all: Socket[] = []
  listeners = new Map<string, Array<(event?: unknown) => void>>()
  sent: Array<{ action: string; params: Record<string, unknown>; echo: string }> = []
  constructor(_url: string) {
    Socket.all.push(this)
  }
  addEventListener(name: string, callback: (event?: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(callback)
    this.listeners.set(name, list)
  }
  emit(name: string, value?: unknown): void {
    for (const callback of this.listeners.get(name) ?? []) callback(value)
  }
  message(value: unknown): void {
    this.emit('message', { data: JSON.stringify(value) })
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text))
  }
  close(): void {
    this.emit('close')
  }
}

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-quota-bridge-'))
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
const ledger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'test-bridge' })
ledger.beginEpoch()

const bridge = new QqBridge(
  {
    enabled: true,
    wsUrl: 'ws://127.0.0.1:1',
    accessToken: '',
    provider: 'probe',
    model: 'probe',
    allowFrom: { owner: '10001', extra: [] },
    // 只给对象级小时上限：账本是唯一能持久化并原子预占的执行者。
    contacts: [{ stableUserId: '10001', maxPerHour: 1 }, { stableUserId: '10003', maxPerHour: 5 }],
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
    webSocket: Socket as never,
    allowLegacyAgentCreate: true,
    isSessionBound: () => true,
    quota: ledger,
  } as never,
)

bridge.start()
await flush()
const socket = Socket.all.at(-1)!
socket.emit('open')
await flush()

const target = { kind: 'private' as const, userId: '10001' }

// ① 第一条：预占 → 派发 → 后端接受 → 结算 sent
let firstDone = false
const first = bridge.sendOutgoingText(target, '第一条').then((result) => {
  firstDone = true
  return result
})
await flush()
ok('第一条真的发出去了（socket 上有一次 send_private_msg）', socket.sent.length === 1, { sent: socket.sent.length })
ok('发的是私聊接口', socket.sent[0]?.action === 'send_private_msg', socket.sent[0]?.action)
socket.message({ status: 'ok', retcode: 0, data: { message_id: 'ack-1' } })
const firstResult = await first
ok('第一条结果 ok', firstDone && firstResult.ok === true, firstResult)
const rows = (db as unknown as { all<T>(sql: string, params?: readonly (string | number | null)[]): T[] }).all<{
  state: string
  reason: string | null
}>('SELECT state, reason FROM qq_quota_reservations WHERE object_id = ?', ['10001'])
ok('库里只有一行预占', rows.length === 1, rows.length)
ok('第一条已结算为 sent', rows[0]?.state === 'sent', rows[0])

// ② 第二条：小时额度已满，发送前被挡下
const second = await bridge.sendOutgoingText(target, '第二条')
ok('第二条没有发出去（socket 仍是 1 次）', socket.sent.length === 1, { sent: socket.sent.length })
ok('第二条返回额度拒绝', second.ok === false && second.error === 'quota-exceeded', second)
const rowsAfter = (db as unknown as { all<T>(sql: string, params?: readonly (string | number | null)[]): T[] }).all<{
  state: string
}>('SELECT state FROM qq_quota_reservations WHERE object_id = ?', ['10001'])
ok('被拒的那条没有写预占行', rowsAfter.length === 1, rowsAfter.length)

// ③ 拒绝事件带窗口周期：诊断里应有 result=rate_limited + quota-presend-hour
const diag = bridge.diagnosticPage({
  limit: 20,
  before: null,
  direction: null,
  target: null,
  results: ['rate_limited'],
  contactRef: null,
  roomRef: null,
  from: null,
  to: null,
})
const rejected = diag.items as Array<{ errorCode: string | null }>
ok(
  '拒绝事件写明是发送前、小时窗口满',
  rejected.some((item) => item.errorCode === 'quota-presend-hour'),
  rejected.map((item) => item.errorCode),
)

// ④ 第 187 轮第 1 条：同一逻辑投递键重放不再外发。
// 用一条有小时上限、额度宽松的对象，单独验「键复用」这条护栏。
const dupTarget = { kind: 'private' as const, userId: '10003' }
const beforeDup = socket.sent.length
const dupFirstPromise = bridge.sendOutgoingText(dupTarget, '重复键-1', { deliveryId: 'dup-1' })
await flush()
ok('带固定投递键的第一条发出一次', socket.sent.length === beforeDup + 1, { sent: socket.sent.length })
socket.message({ status: 'ok', retcode: 0, data: { message_id: 'ack-dup' } })
const dupFirst = await dupFirstPromise
ok('第一条结算成功', dupFirst.ok === true, dupFirst)
const sentAfterFirst = socket.sent.length
const dupSecond = await bridge.sendOutgoingText(dupTarget, '重复键-2', { deliveryId: 'dup-1' })
ok('同一投递键重放：不再外发', socket.sent.length === sentAfterFirst, { sent: socket.sent.length })
ok(
  '重放返回 delivery-duplicate',
  dupSecond.ok === false && dupSecond.error === 'delivery-duplicate',
  dupSecond,
)

// ⑤ 第 187 轮边界①：继承上限也走持久账本——重启后用量仍在。
const restarted = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'test-bridge-2' })
restarted.beginEpoch()
const restartedBridge = new QqBridge(
  {
    enabled: true,
    wsUrl: 'ws://127.0.0.1:1',
    accessToken: '',
    provider: 'probe',
    model: 'probe',
    allowFrom: { owner: '10001', extra: [] },
    contacts: [
      { stableUserId: '10001', maxPerHour: 1 },
      { stableUserId: '10003', maxPerHour: 5 },
      { stableUserId: '10004', maxPerHour: 5 },
      { stableUserId: '10005', maxPerHour: 1 },
      { stableUserId: '10006', maxPerHour: 5 },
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
    webSocket: Socket as never,
    allowLegacyAgentCreate: true,
    isSessionBound: () => true,
    quota: restarted,
  } as never,
)
restartedBridge.start()
await flush()
const socket2 = Socket.all[Socket.all.length - 1]!
socket2.emit('open')
await flush()
const beforeRestartSend = socket2.sent.length
const afterRestart = await restartedBridge.sendOutgoingText(target, '重启后')
ok('重启后用量仍在：仍被额度挡下', afterRestart.ok === false && afterRestart.error === 'quota-exceeded', afterRestart)
ok('重启后没有多发出消息', socket2.sent.length === beforeRestartSend, { sent: socket2.sent.length })
ok('本地投递号跨实例单调', ledger.nextDeliveryId() !== restarted.nextDeliveryId(), true)

// ⑥ 第 188 轮第 2 条：真实普通回复入口——同一条入站消息重试只外发一次。
// 不手工传 deliveryId：键由 bridge 从「入站 message_id + 账号 + 对象」自己算。
const replyTarget = { kind: 'private' as const, userId: '10004' }
const beforeReply = socket2.sent.length
const firstReplyPromise = restartedBridge.sendReplyText(replyTarget, '回复-1', 'in-777')
await flush()
ok('普通回复入口发出一次', socket2.sent.length === beforeReply + 1, { sent: socket2.sent.length })
// 回执暂挂：这一行此刻仍在 dispatching，重放不能拿到第二次许可。
const replayWhilePending = await restartedBridge.sendReplyText(replyTarget, '回复-1-重试', 'in-777')
ok('回执暂挂期间重放不再外发', socket2.sent.length === beforeReply + 1, { sent: socket2.sent.length })
ok(
  '重放返回 delivery-duplicate',
  replayWhilePending.ok === false && replayWhilePending.error === 'delivery-duplicate',
  replayWhilePending,
)
socket2.message({ status: 'ok', retcode: 0, data: { message_id: 'ack-reply' } })
const firstReply = await firstReplyPromise
ok('普通回复结算成功', firstReply.ok === true, firstReply)

// ⑦ 缺入站 message_id：普通回复必须在外发前停止，不产生任何 socket 调用。
const beforeNoId = socket2.sent.length
const noId = await restartedBridge.sendReplyText({ kind: 'private' as const, userId: '10004' }, '没有入站身份', '  ')
ok('缺少入站身份时不再外发', socket2.sent.length === beforeNoId, { sent: socket2.sent.length })
ok(
  '返回 delivery-identity-missing',
  noId.ok === false && noId.error === 'delivery-identity-missing',
  noId,
)

// ⑧ 第 188 轮第 3 条：模型前预检不能把超 TTL 的未派发预占算成「已用满」。
// 造一条过期的 reserved 行（小时上限 1），不重启、不手动清扫，普通回复入口必须放行。
const staleTargetUser = '10005'
const staleNow = Date.now()
const staleSql = `INSERT INTO qq_quota_reservations
  (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch)
  VALUES (?, ?, 'private', ?, ?, 'reserved', ?, 0)`
;(db as unknown as { run(sql: string, params?: readonly (string | number | null)[]): unknown }).run(staleSql, [
  'stale-reservation-1',
  'self',
  staleTargetUser,
  'stale-key-1',
  staleNow - 10 * 60 * 1000 - 60 * 1000,
])
const beforeStalePass = socket2.sent.length
const staleReplyPromise = restartedBridge.sendReplyText(
  { kind: 'private' as const, userId: staleTargetUser },
  '过期预占之后的回复',
  'in-888',
)
await flush()
ok('过期预占不再占名额：新回复能发出', socket2.sent.length === beforeStalePass + 1, {
  sent: socket2.sent.length,
})
socket2.message({ status: 'ok', retcode: 0, data: { message_id: 'ack-stale' } })
await staleReplyPromise

// ⑩ B 批 QL2：群额度按「登录账号 + group + 群号」计量——同群不同成员共用一份，
// 不同群各自独立（成员身份不进群额度的键）。
const groupId = '88**11'
const otherGroupId = '88**22'
restartedBridge.applyContactLimits({ [`group:${groupId}`]: 1 })
const beforeGroup = socket2.sent.length
const groupFirst = restartedBridge.sendOutgoingText({ kind: 'group' as const, groupId }, '群里第一条')
await flush()
ok('群消息第一条真的发出去了', socket2.sent.length === beforeGroup + 1, { sent: socket2.sent.length })
socket2.message({ status: 'ok', retcode: 0, data: { message_id: 'ack-g1' } })
await groupFirst
const groupSecond = await restartedBridge.sendOutgoingText({ kind: 'group' as const, groupId }, '群里第二条（另一个成员）')
ok('同群第二个成员被同一份额度挡下', groupSecond.ok === false && groupSecond.error === 'quota-exceeded', groupSecond)
ok('挡下时 socket 没有多一次', socket2.sent.length === beforeGroup + 1, { sent: socket2.sent.length })
const groupRows = (db as unknown as { all<T>(sql: string, params?: readonly (string | number | null)[]): T[] }).all<{
  state: string
  object_id: string
}>('SELECT state, object_id FROM qq_quota_reservations WHERE object_id = ?', [groupId])
ok('群额度只记一行（成员不各算一份）', groupRows.length === 1 && groupRows[0]?.state === 'sent', groupRows)
const beforeOther = socket2.sent.length
const otherGroupFirst = restartedBridge.sendOutgoingText({ kind: 'group' as const, groupId: otherGroupId }, '另一个群的第一条')
await flush()
ok('另一个群不受这个群额度限制', socket2.sent.length === beforeOther + 1, { sent: socket2.sent.length })
socket2.message({ status: 'ok', retcode: 0, data: { message_id: 'ack-g2' } })
await otherGroupFirst

// ⑪ 第 194 轮第 2 条：群额度的跨账号证据——同一持久库，账号甲把群 G 用满 1 条，
// 桥接切到账号乙后，对同一群 G 仍能发出；账本里甲、乙各有一行。
socket2.message({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: '20002', status: { good: true } })
await flush()
const beforeAccountSwitch = socket2.sent.length
const accountSecond = restartedBridge.sendOutgoingText({ kind: 'group' as const, groupId }, '账号乙对同一个群的第一条')
await flush()
ok('换账号后同一个群仍能发出（额度按账号各算一份）', socket2.sent.length === beforeAccountSwitch + 1, {
  sent: socket2.sent.length,
})
socket2.message({ status: 'ok', retcode: 0, data: { message_id: 'ack-g3' } })
await accountSecond
const accountRows = (db as unknown as { all<T>(sql: string, params?: readonly (string | number | null)[]): T[] }).all<{
  account_id: string
  state: string
}>('SELECT account_id, state FROM qq_quota_reservations WHERE object_id = ? ORDER BY account_id', [groupId])
ok(
  '账本里甲、乙在各自账号下各有一条群 G 记录',
  accountRows.length === 2 && accountRows.every(row => row.state === 'sent') &&
    accountRows[0]?.account_id !== accountRows[1]?.account_id,
  accountRows,
)

// ⑨ 第 188 轮第 2 条（崩溃序列）：外发后回执丢失 → 重启抬代置 unknown → 同一条入站重放不再发。
const crashUser = '10006'
const beforeCrash = socket2.sent.length
const crashReply = restartedBridge.sendReplyText({ kind: 'private' as const, userId: crashUser }, '崩溃前发出的回复', 'in-999')
await flush()
ok('崩溃前那次确实发出去了', socket2.sent.length === beforeCrash + 1, { sent: socket2.sent.length })
// 回执永不到达：模拟进程退出，由新代执行者收尾。
const crashLedger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'test-bridge-crash' })
crashLedger.beginEpoch()
ok('旧代次的 dispatching 被置 unknown 等裁决', crashLedger.recoverStaleDispatching() >= 1)
const crashState = (db as unknown as { all<T>(sql: string, params?: readonly (string | number | null)[]): T[] }).all<{
  state: string
}>('SELECT state FROM qq_quota_reservations WHERE object_id = ?', [crashUser])
ok('该行现在是 unknown（仍占额度，不自动退）', crashState[0]?.state === 'unknown', crashState[0])
const beforeReplay = socket2.sent.length
const crashReplay = await restartedBridge.sendReplyText(
  { kind: 'private' as const, userId: crashUser },
  '重放的同一回复',
  'in-999',
)
ok('同一入站消息重放：socket 累计仍只多这一次', socket2.sent.length === beforeReplay, {
  sent: socket2.sent.length,
})
ok('重放被挡下', crashReplay.ok === false, crashReplay)
void crashReply

await opened.close?.()
try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  // Windows 上 sqlite 句柄可能还占着目录：临时目录不清不算失败。
}

console.log(`[qq-quota-bridge] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

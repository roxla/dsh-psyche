// C2-2D D3（第 24 轮）：群消息的时间口径与私聊对齐。
//
// 有可信事件时间（OneBot 入站的 `time`）时，`captured_at` 记事件时间、
// `metadata.dsh.timeSource='event'` 且落 `eventAt` / `receivedAt`；没有时退回
// 接收时刻并标 `capture`。摘要封存、词条注入都只认这个口径。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../packages/core/dist/adapter.js'
import { Core } from '../packages/core/dist/store.js'
import { groupCapturePolicies, groupMessageForCapture } from '../dist/lib/qq-group-ingress.js'
import { oneBotEventTimeIso } from '../dist/lib/qq-bridge.js'

let passed = 0
let failed = 0
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    passed += 1
    console.log('  ok ' + label)
  } else {
    failed += 1
    console.error('  FAIL ' + label, { actual, expected })
  }
}

const log = { info() {}, debug() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-group-time-'))
const file = join(dir, 'memory.sqlite3')
const { db } = await openDatabase({ file, logger: log })
const core = new Core({ db, config: {}, logger: log, dataDir: dir })

const RECEIVED = '2026-12-01T15:00:00.000Z'
const EVENT_AT = '2026-12-01T11:00:00.000Z'
const input = (messageId: string, overrides: Record<string, unknown> = {}) => ({
  externalRoomId: '41001',
  stableUserId: '31001',
  messageId,
  selfId: '39999',
  mentions: ['39999'],
  text: 'GROUP-TIME-BODY',
  captureMode: 'mentioned_only' as const,
  at: RECEIVED,
  ...overrides,
})

// ① 有事件时间：captured_at 记事件时间，metadata 标 event 并带 eventAt / receivedAt
const withEvent = await core.ingestGroupMessage(input('g-event', { eventAt: EVENT_AT }))
const withEventRow = db.get('SELECT captured_at, metadata FROM sources WHERE source_id = ?', [withEvent.sourceId])
const withEventMeta = JSON.parse(String(withEventRow.metadata)).dsh
eq('有事件时间时 captured_at 记事件时间', withEventRow.captured_at, EVENT_AT)
eq('有事件时间时标记 event', withEventMeta.timeSource, 'event')
eq('eventAt 与 captured_at 同刻', withEventMeta.eventAt, EVENT_AT)
eq('receivedAt 保留接收时刻', withEventMeta.receivedAt, RECEIVED)

// ② 无事件时间：退回接收时刻并标 capture
const withoutEvent = await core.ingestGroupMessage(input('g-capture'))
const withoutRow = db.get('SELECT captured_at, metadata FROM sources WHERE source_id = ?', [withoutEvent.sourceId])
const withoutMeta = JSON.parse(String(withoutRow.metadata)).dsh
eq('无事件时间时 captured_at 记接收时刻', withoutRow.captured_at, RECEIVED)
eq('无事件时间时标记 capture', withoutMeta.timeSource, 'capture')
eq('无事件时间时不落 eventAt', Object.prototype.hasOwnProperty.call(withoutMeta, 'eventAt'), false)

// ③ 原有群字段不被覆盖（policy 缺失时仍要有 dsh 一段）
eq('群来源 metadata 仍保留 dsh 段', typeof withEventMeta, 'object')

// ④ 桥接层：OneBot 的秒级 time 换算成 ISO 并塞进采集输入
const policies = groupCapturePolicies({ enabled: true, allowed: [{ externalRoomId: '41001', captureMode: 'mentioned_only', silence: { timezone: 'UTC' } }] })
const event = {
  post_type: 'message',
  message_type: 'group',
  sub_type: 'normal',
  self_id: '39999',
  user_id: '31001',
  group_id: '41001',
  message_id: 42001,
  raw_message: 'GROUP-TIME-BODY',
  time: Math.floor(Date.parse(EVENT_AT) / 1000),
}
const captured = groupMessageForCapture(event, policies, 'GROUP-TIME-BODY', RECEIVED, oneBotEventTimeIso(event.time))
eq('群采集输入带上事件时间', captured?.eventAt, EVENT_AT)
eq('群采集输入仍保留接收时刻', captured?.at, RECEIVED)

// ⑤ 事件时间缺失时不伪造
const noTime = groupMessageForCapture({ ...event, message_id: 42002, time: undefined }, policies, 'GROUP-TIME-BODY', RECEIVED, null)
eq('没有 time 字段时不落 eventAt', Object.prototype.hasOwnProperty.call(noTime ?? {}, 'eventAt'), false)

// ⑥ 非法事件时间按缺失处理
eq('非法秒级时间返回 null', oneBotEventTimeIso('nope'), null)
eq('负数秒级时间返回 null', oneBotEventTimeIso(-1), null)
eq('过大秒级时间返回 null', oneBotEventTimeIso(1e15), null)

db.close?.()
console.log(`\nqq-group-time: ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

// QQ-UI-4 C1：分钟/每日额度真的进了发送路径（第 213 轮冻结前要求的回归）。
//
// 场景按裁定写死：选一个**没有小时上限**的对象，只设每分钟 1 条。
// 旧桥接只在「存在 maxPerHour」时才进账本，所以这条用例正是那个缺口的反向证明：
// 若 `#quotaLimitsOf` 还以小时上限为进入条件，第一条之后第二条仍会发出去。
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
const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-quota-minute-'))
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger })
migrate(opened.db, logger)
const db = opened.db as never
const ledger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'test-minute' })
ledger.beginEpoch()

// 关键：这几个对象**都没有 maxPerHour**。小时上限为空时也必须进账本。
const bridge = new QqBridge(
  {
    enabled: true,
    wsUrl: 'ws://127.0.0.1:1',
    accessToken: '',
    provider: 'probe',
    model: 'probe',
    allowFrom: { owner: '20001', extra: ['20002', '20003', '20004'] },
    contacts: [],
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

/** 发一条并让后端回 ack；返回结果。 */
async function send(userId: string, text: string): Promise<{ ok: boolean; error?: string }> {
  const target = { kind: 'private' as const, userId }
  const promise = bridge.sendOutgoingText(target, text)
  await flush()
  socket.message({ status: 'ok', retcode: 0, data: { message_id: `ack-${socket.sent.length}` } })
  return (await promise) as { ok: boolean; error?: string }
}

// ── ① 只设每分钟 1 条（没有小时上限）──────────────────────────────────────
bridge.applyQuotaLimits({ 'private:20001': { mode: 'limited', maxPerMinute: 1 } }, {})
const beforeA = socket.sent.length
const a1 = await send('20001', '分钟-1')
ok('只设分钟上限时第一条照样发出', a1.ok === true && socket.sent.length === beforeA + 1, {
  result: a1,
  sent: socket.sent.length - beforeA,
})
const a2 = await send('20001', '分钟-2')
ok('同一分钟第二条被挡下（对外发次数不变）', a2.ok === false && a2.error === 'quota-exceeded', a2)
ok('第二条没有产生 socket 发送', socket.sent.length === beforeA + 1, socket.sent.length - beforeA)
const diagMinute = bridge.diagnosticPage({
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
ok(
  '诊断写明是分钟窗口满（quota-presend-minute）',
  (diagMinute.items as Array<{ errorCode: string | null }>).some((item) => item.errorCode === 'quota-presend-minute'),
  (diagMinute.items as Array<{ errorCode: string | null }>).map((item) => item.errorCode),
)

// 读回：桥必须报出 20001 的分钟上限是 1（管理入口算 applied 就用这份）。
{
  const effectA = bridge.quotaLimitsInEffect()
  ok(
    '读回里 20001 的分钟上限是 1',
    effectA['private:20001']?.maxPerMinute === 1,
    effectA['private:20001'],
  )
}

// ── ② 另一个对象不受影响 ───────────────────────────────────────────────────// ── ② 另一个对象不受影响 ───────────────────────────────────────────────────
const b1 = await send('20002', '另一个对象-1')
ok('另一个对象照常发出', b1.ok === true, b1)

// ── ③ 每日单档也能独立触发 ─────────────────────────────────────────────────
bridge.applyQuotaLimits(
  { 'private:20001': { mode: 'limited', maxPerMinute: 1 }, 'private:20003': { mode: 'limited', maxPerDay: 1 } },
  {},
)
const c1 = await send('20003', '每日-1')
ok('只设每日上限时第一条发出', c1.ok === true, c1)
const c2 = await send('20003', '每日-2')
ok('每日额度用尽后第二条被挡下', c2.ok === false && c2.error === 'quota-exceeded', c2)

// ── ④ 默认值：没有对象覆盖时按默认分钟上限拦截 ─────────────────────────────
bridge.applyQuotaLimits({}, { maxPerMinute: 1 })
const d1 = await send('20002', '默认分钟-1')
ok('默认值下第一条发出', d1.ok === true, d1)
const d2 = await send('20002', '默认分钟-2')
ok('默认分钟上限生效，第二条被挡', d2.ok === false && d2.error === 'quota-exceeded', d2)

// ── ⑤ 不限对象：默认值再紧也照发 ──────────────────────────────────────────// ── ⑤ 不限对象：默认值再紧也照发 ──────────────────────────────────────────
bridge.applyQuotaLimits({ 'private:20004': { mode: 'unlimited' } }, { maxPerMinute: 1 })
const e1 = await send('20004', '不限-1')
const e2 = await send('20004', '不限-2')
ok('不限对象的连续两条都能发出', e1.ok === true && e2.ok === true, { e1, e2 })

// ── ⑥ 桥的读回与覆盖层一致（管理入口算 applied 用）────────────────────────
const effect = bridge.quotaLimitsInEffect()
ok(
  '读回里 20004 标记为不限、三档皆空',
  effect['private:20004']?.unlimited === true &&
    effect['private:20004']?.maxPerMinute === null &&
    effect['private:20004']?.maxPerHour === null,
  effect['private:20004'],
)


try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  // Windows 上 sqlite 句柄可能还没释放；清不掉不影响结论。
}
console.log(`[qq-quota-minute] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)

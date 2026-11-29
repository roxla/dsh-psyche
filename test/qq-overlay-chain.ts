// 第 60/8 轮第 2 条：QQ-CONFIG-RELOAD 的**生产链路**行为锁。
//
// 纯函数判定在 test/qq-overlay-reload.ts；这里接真的应用器（createOverlayApplier）
// 与真的桥（QqBridge），验证五件事：
// ① 热重载触发撤权后，直发与旧 Outbox 的 transport 调用都为 0；
// ② 应用中途失败时，不恢复可信、不推进水位，故障解除后能正常恢复；
// ②b 代次落库失败：失败期间直发与 Outbox 都发不出去；恢复后代次真的落库、新任务能投递；
// ④ 生成开始 → 撤权 → 生成完成 → 直接发送：transport 为 0；
// ⑤ 生产回复链路（入站 → 宿主生成 → 撤权 → 释放模型结果）：transport 为 0；
// ③ 控制中心保存 / 文件热重载 / 模拟重启三条**生产入口**结果一致。
import { join } from 'node:path'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { QqBridge } from '../dist/lib/qq-bridge.js'
import { QqSettingsOverlay } from '../dist/lib/qq-settings-overlay.js'
import { createOverlayApplier } from '../dist/lib/qq-overlay-applier.js'
import { createOverlayWiring } from '../dist/lib/qq-overlay-wiring.js'
import { QqReplyOutboxStore } from '../packages/core/dist/qq-reply-outbox.js'
import { QqReplyWorker } from '../packages/core/dist/qq-reply-worker.js'
import { openDatabase, migrate } from '../packages/core/dist/adapter.js'

let passed = 0
let failed = 0
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label} ${JSON.stringify({ actual, expected })}`)
  }
}
function ok(label: string, value: unknown, extra?: unknown): void {
  if (value) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label} ${JSON.stringify({ actual: value, extra })}`)
  }
}
const flush = async (rounds = 20): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

class Socket {
  static all: Socket[] = []
  listeners = new Map<string, Array<(event?: unknown) => void>>()
  sent: unknown[] = []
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
  open(): void {
    this.emit('open')
  }
  pushMessage(value: unknown): void {
    this.emit('message', { data: JSON.stringify(value) })
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text))
  }
  close(): void {
    this.emit('close')
  }
}

const NOW = '2026-05-01T00:00:00.000Z'
const logger = { info() {}, warn() {}, error() {} }
const HOST = { owner: '10001', extra: ['10002'] }
const HOST_MODEL = { provider: 'probe', model: 'probe' }

function writeOverlay(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

function makeTransport(id: string, sends: string[]) {
  return {
    id,
    platform: 'qq' as const,
    sends,
    async send(): Promise<{ outcome: 'accepted'; messageId: string }> {
      sends.push('worker')
      return { outcome: 'accepted', messageId: `mock-${sends.length}` }
    },
    status: () => 'connected' as const,
    async waitConnected(): Promise<boolean> {
      return true
    },
  }
}

/** 只有传输层、没有宿主 Agent 的桥（够用于直发/Outbox 断言）。 */
function bridgeHarness(): QqBridge {
  return new QqBridge(
    {
      enabled: true,
      wsUrl: 'ws://127.0.0.1:1',
      accessToken: '',
      provider: 'probe',
      model: 'probe',
      allowFrom: HOST,
    },
    {
      host: {
        agents: {
          get: () => undefined,
          resume: async () => undefined,
          create: async () => ({ agent: { followup() {} } }),
        },
        on: () => () => {},
      },
      adapter: { announce() {}, forget() {}, size: () => 0 },
      logger,
      webSocket: Socket as never,
      allowLegacyAgentCreate: true,
      isSessionBound: () => true,
    },
  )
}

async function openOutbox(dir: string, transportId: string, dbName: string) {
  const opened = await openDatabase({ file: join(dir, dbName), driverPreference: 'auto', logger })
  const db = opened.db
  migrate(db)
  const store = new QqReplyOutboxStore({
    db: db as never,
    ownerId: 'owner',
    now: () => NOW,
    nextAllowedAt: () => null,
  })
  return { db, store }
}

function contact(db: { run(sql: string, params?: unknown[]): unknown }, contactId: string, stableUserId: string) {
  db.run(
    "INSERT OR IGNORE INTO contacts (contact_id, persona_id, platform, stable_user_id, display_name, relation_label, created_at, updated_at) VALUES (?, 'main', 'qq', ?, ?, 'friend', ?, ?)",
    [contactId, stableUserId, stableUserId, NOW, NOW],
  )
}

console.log('QQ 覆盖配置热重载（生产链路）')

// ── ① 热重载撤权：直发与旧 Outbox 都发不出去 ──────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'psyche-overlay-chain-'))
  const file = join(dir, 'qq-overrides.json')
  writeOverlay(file, { revision: 4, access: { owner: '10001', extra: ['10003'], groups: [] } })
  const overlay = new QqSettingsOverlay({ file, logger })
  const bridge = bridgeHarness()
  const applier = createOverlayApplier({ bridge: () => bridge, logger })

  ok('首次热重载应用成功', applier.apply(overlay.effective(HOST, HOST_MODEL)))
  eq('水位记为 revision 4', applier.state().revision, 4)
  ok('桥已被标记可信', bridge.configTrust().trusted)
  await bridge.start()

  // 主人把 10003 从白名单删掉，revision 递增后由热重载读入。
  writeOverlay(file, { revision: 5, access: { owner: '10001', extra: [], groups: [] } })
  ok('撤权后的热重载应用成功', applier.apply(overlay.effective(HOST, HOST_MODEL)))
  eq('水位推进到 5', applier.state().revision, 5)

  const direct = await bridge.sendOutgoingText({ kind: 'private', userId: '10003' }, '你好', { accessEpoch: 0 })
  eq('直发被拒，原因是撤权', direct.error, 'access-revoked')

  const { db, store } = await openOutbox(dir, 'probe-transport', 'chain.sqlite3')
  contact(db, 'ct_revoked', '10003')
  const enqueued = store.enqueue({
    personaId: 'main',
    contactId: 'ct_revoked',
    stableUserId: '10003',
    sessionId: 'qq-private-10003',
    sessionSeq: 1,
    transportId: 'probe-transport',
    payloadText: '撤权前入队',
    ttlMs: 10 * 60_000,
    accessEpoch: 0,
    now: NOW,
  })
  const sends: string[] = []
  const worker = new QqReplyWorker({
    store,
    transport: makeTransport('probe-transport', sends) as never,
    targetOf: (row) => ({ kind: 'private', platform: 'qq', stableUserId: row.stableUserId }),
    authorization: (row) => bridge.authorizeOutboxRow(row),
    logger,
    now: () => NOW,
  })
  // worker.tick() 在未 start() 时直接返回——不 start 就等于什么都没验证。
  worker.start()
  await worker.tick()
  eq('撤权后 worker 一次 transport 都没调用', sends.length, 0)
  ok('队列行仍在（没被判死）', enqueued.row.replyId !== '')
  await worker.stop()
}

// ── ② 中途应用失败：从可信开始，应用器自己切断可信、不推进水位 ────────────
{
  const probe = (() => {
    let trusted = true
    let failSchedules = false
    const seen: { access: unknown; model: unknown; schedules: unknown } = { access: null, model: null, schedules: null }
    const api = {
      configTrust: () => ({ trusted }),
      applyAccess: (access: unknown) => {
        seen.access = access
      },
      applyModelSelection: (model: unknown) => {
        seen.model = model
      },
      applyReplySchedules: (schedules: unknown) => {
        if (failSchedules) throw new Error('模拟写入失败')
        seen.schedules = schedules
      },
      markConfigTrusted: () => {
        trusted = true
      },
      markConfigUntrusted: () => {
        trusted = false
      },
    }
    return { api, setFail: (value: boolean) => { failSchedules = value } }
  })()
  const applier = createOverlayApplier({ bridge: () => probe.api as never, logger })
  const base = {
    revision: 4,
    hasAccessOverride: true,
    hasModelOverride: true,
    access: { owner: '10001', extra: ['10002'], groups: [] },
    modelSelection: { provider: 'probe', model: 'probe' },
    accessSource: 'overlay' as const,
    modelSource: 'overlay' as const,
    replySchedules: {},
  }
  ok('健康时应用成功', applier.apply(base as never))
  eq('水位 4', applier.state().revision, 4)
  ok('应用成功后桥可信', probe.api.configTrust().trusted)

  // 关键：**不预先置不可信**。桥原本是健康的，是「应用中途抛错」把它推进不可信。
  probe.setFail(true)
  let threw = false
  try {
    applier.apply({ ...base, revision: 5, replySchedules: { 'private:10001': { mode: 'paused' } } } as never)
  } catch {
    threw = true
  }
  ok('中途失败会抛出', threw)
  ok('失败后桥被应用器自己标成不可信（不是测试预置的）', !probe.api.configTrust().trusted)
  eq('失败后水位没推进', applier.state().revision, 4)

  probe.setFail(false)
  ok(
    '故障解除后重新应用成功',
    applier.apply({ ...base, revision: 5, replySchedules: { 'private:10001': { mode: 'paused' } } } as never),
  )
  eq('恢复后水位推进到 5', applier.state().revision, 5)
  ok('恢复后桥重新可信', probe.api.configTrust().trusted)
}

// ── ②b 代次落库失败（真实桥 + 注入 commit 失败）──────────
{
  const dir = mkdtempSync(join(tmpdir(), 'psyche-overlay-epoch-'))
  const file = join(dir, 'qq-overrides.json')
  writeOverlay(file, { revision: 4, access: { owner: '10001', extra: ['10003'], groups: [] } })
  const overlay = new QqSettingsOverlay({ file, logger })

  let failCommit = false
  const epochs = new Map<string, number>()
  const epochStore = {
    load: () => new Map(epochs),
    save: (next: ReadonlyMap<string, number>) => {
      if (failCommit) throw new Error('模拟代次落库失败')
      epochs.clear()
      for (const [key, value] of next) epochs.set(key, value)
    },
    commit: (next: ReadonlyMap<string, number>) => {
      if (failCommit) throw new Error('模拟代次落库失败')
      epochs.clear()
      for (const [key, value] of next) epochs.set(key, value)
    },
    loadPending: () => new Map<string, number>(),
  }
  const bridge = new QqBridge(
    {
      enabled: true,
      wsUrl: 'ws://127.0.0.1:1',
      accessToken: '',
      provider: 'probe',
      model: 'probe',
      allowFrom: HOST,
    },
    {
      host: {
        agents: {
          get: () => undefined,
          resume: async () => undefined,
          create: async () => ({ agent: { followup() {} } }),
        },
        on: () => () => {},
      },
      adapter: { announce() {}, forget() {}, size: () => 0 },
      logger,
      webSocket: Socket as never,
      allowLegacyAgentCreate: true,
      isSessionBound: () => true,
      accessEpochStore: epochStore as never,
    },
  )
  const sends: string[] = []
  bridge.attachTransport(makeTransport('epoch-transport', sends) as never)
  const applier = createOverlayApplier({ bridge: () => bridge, logger })
  ok('首次应用（健康）成功', applier.apply(overlay.effective(HOST, HOST_MODEL)))
  eq('水位 4', applier.state().revision, 4)
  await bridge.start()

  const { db, store } = await openOutbox(dir, 'epoch-transport', 'epoch.sqlite3')
  contact(db, 'ct_epoch', '10003')
  const enqueued = store.enqueue({
    personaId: 'main',
    contactId: 'ct_epoch',
    stableUserId: '10003',
    sessionId: 'qq-private-10003',
    sessionSeq: 1,
    transportId: 'epoch-transport',
    payloadText: '失败期间不该发出去',
    ttlMs: 10 * 60_000,
    accessEpoch: 0,
    now: NOW,
  })
  const worker = new QqReplyWorker({
    store,
    transport: makeTransport('epoch-transport', sends) as never,
    targetOf: (row) => ({ kind: 'private', platform: 'qq', stableUserId: row.stableUserId }),
    authorization: (row) => bridge.authorizeOutboxRow(row),
    logger,
    now: () => NOW,
  })
  // 同样必须先 start()，否则 tick() 直接返回，测出来的「0 次调用」没有意义。
  worker.start()

  failCommit = true
  writeOverlay(file, { revision: 5, access: { owner: '10001', extra: [], groups: [] } })
  let threw = false
  try {
    applier.apply(overlay.effective(HOST, HOST_MODEL))
  } catch {
    threw = true
  }
  ok('代次落库失败时应用抛错（失败关闭）', threw)
  ok('桥没有恢复可信', !bridge.configTrust().trusted)
  eq('水位没有推进', applier.state().revision, 4)
  ok('桥自己报告代次落库失败', bridge.accessEpochPersistFailed())

  // 失败期间：直发与 Outbox 都不允许真的走到 transport。
  const directFailed = await bridge.sendOutgoingText({ kind: 'private', userId: '10003' }, '失败期间直发', {})
  eq('失败期间直发被拒（配置不可信）', directFailed.error, 'config-corrupt')
  await worker.tick()
  eq('失败期间 Outbox 一次 transport 都没调用', sends.length, 0)
  ok('失败期间队列行还在（没被判死）', enqueued.row.replyId !== '')

  failCommit = false
  // 反例（第 63/8 轮第 2 条）：配置**内容不变**（revision 5 仍然撤权），只解除 commit 故障，
  // 也必须能完成恢复：水位到 5、代次持久化、pending 清除，但被撤权对象依旧发不出去。
  ok('仅解除落库故障、名单不变时也能恢复', applier.apply(overlay.effective(HOST, HOST_MODEL)))
  eq('恢复后水位推进到 5', applier.state().revision, 5)
  ok('恢复后桥重新可信', bridge.configTrust().trusted)
  ok('恢复后代次已持久化', (epochs.get('private:10003') ?? 0) >= 1)
  ok('恢复后代次落库失败标志已清除', !bridge.accessEpochPersistFailed())
  ok(
    '被撤权对象仍然发不出去（恢复不等于重新授权）',
    bridge.authorizeOutboxRow({ ...enqueued.row, accessEpoch: bridge.accessEpochOf({ kind: 'private', userId: '10003' }) }) !== null,
  )

  // 未受影响的授权对象：代次不变、授权照常通过。
  const ownerEpochBefore = bridge.accessEpochOf({ kind: 'private', userId: '10001' })
  contact(db, 'ct_owner', '10001')
  const ownerRow = store.enqueue({
    personaId: 'main',
    contactId: 'ct_owner',
    stableUserId: '10001',
    sessionId: 'qq-private-10001',
    sessionSeq: 1,
    transportId: 'epoch-transport',
    payloadText: '未受影响的对象',
    ttlMs: 10 * 60_000,
    accessEpoch: ownerEpochBefore,
    now: NOW,
  })
  eq('未受影响对象代次没被无故推进', bridge.accessEpochOf({ kind: 'private', userId: '10001' }), ownerEpochBefore)
  eq('未受影响对象授权通过', bridge.authorizeOutboxRow(ownerRow.row), null)
  // 这条只为验授权，不让它参与后面的投递断言（否则 worker 会先取它）。
  db.run("UPDATE qq_reply_outbox SET status = 'failed' WHERE reply_id = ?", [ownerRow.row.replyId])

  // 然后才是「主人把配置改回允许 10003」这条正常恢复路径。
  writeOverlay(file, { revision: 6, access: { owner: '10001', extra: ['10003'], groups: [] } })
  ok('重新授权后应用成功', applier.apply(overlay.effective(HOST, HOST_MODEL)))
  eq('水位推进到 6', applier.state().revision, 6)
  ok('重新授权后桥仍然可信', bridge.configTrust().trusted)

  // 恢复后：新任务要能真的投递（先把失败期间那条按终态收掉，别占着队首）。
  db.run("UPDATE qq_reply_outbox SET status = 'failed' WHERE reply_id = ?", [enqueued.row.replyId])
  const fresh = store.enqueue({
    personaId: 'main',
    contactId: 'ct_epoch',
    stableUserId: '10003',
    sessionId: 'qq-private-10003',
    sessionSeq: 2,
    transportId: 'epoch-transport',
    payloadText: '恢复后的新任务',
    ttlMs: 10 * 60_000,
    accessEpoch: bridge.accessEpochOf({ kind: 'private', userId: '10003' }),
    now: NOW,
  })
  ok('恢复后有新任务入队', fresh.row.replyId !== '')
  const auth = bridge.authorizeOutboxRow(fresh.row)
  ok(`恢复后新任务授权通过（实际：${String(auth)}）`, auth === null, auth)
  await worker.tick()
  await flush(60)
  const after = store.get(fresh.row.replyId)
  ok(`恢复后新任务已投递（状态 ${String(after?.status)}，sends=${sends.length}）`, after?.status === 'sent', after?.status)
  ok('恢复后 worker 能投递（transport 真的被调用）', sends.length >= 1, sends.length)
  await worker.stop()
}

// ── ④ 生成开始 → 撤权 → 生成完成 → 直接发送：transport 必须为 0 ─────
{
  const dir = mkdtempSync(join(tmpdir(), 'psyche-overlay-race-'))
  const file = join(dir, 'qq-overrides.json')
  writeOverlay(file, { revision: 4, access: { owner: '10001', extra: ['10004'], groups: [] } })
  const overlay = new QqSettingsOverlay({ file, logger })
  const bridge = bridgeHarness()
  const sends: string[] = []
  bridge.attachTransport({
    id: 'race-transport',
    sendPrivate: async () => {
      sends.push('private')
    },
    sendGroup: async () => {
      sends.push('group')
    },
  } as never)
  const applier = createOverlayApplier({ bridge: () => bridge, logger })
  ok('生成前配置健康', applier.apply(overlay.effective(HOST, HOST_MODEL)))
  await bridge.start()

  const { db, store } = await openOutbox(dir, bridge.transportId, 'race.sqlite3')
  contact(db, 'ct_race', '10004')
  const enqueued = store.enqueue({
    personaId: 'main',
    contactId: 'ct_race',
    stableUserId: '10004',
    sessionId: 'qq-private-10004',
    sessionSeq: 1,
    transportId: bridge.transportId,
    payloadText: '生成中要发的话',
    ttlMs: 10 * 60_000,
    accessEpoch: 0,
    now: NOW,
  })
  ok('入队成功（撤权前线程仍有效）', enqueued.row.replyId !== '')

  // 「生成完成」这一刻：热重载先把人撤权，再尝试发送。
  writeOverlay(file, { revision: 5, access: { owner: '10001', extra: [], groups: [] } })
  ok('撤权热重载生效', applier.apply(overlay.effective(HOST, HOST_MODEL)))
  const direct = await bridge.sendOutgoingText({ kind: 'private', userId: '10004' }, '生成完毕', { accessEpoch: 0 })
  eq('生成完成后的发送被拒', direct.error, 'access-revoked')
  eq('撤权后 transport 实际调用为 0', sends.length, 0)
}

// ── ⑤ 生产回复链路：入站 → 宿主生成 → 撤权 → 释放模型结果 → transport 为 0 ──
{
  const dir = mkdtempSync(join(tmpdir(), 'psyche-overlay-reply-'))
  const file = join(dir, 'qq-overrides.json')
  writeOverlay(file, { revision: 4, access: { owner: '10001', extra: ['10003'], groups: [] } })
  const overlay = new QqSettingsOverlay({ file, logger })

  const listeners = new Set<(session: unknown, event: unknown) => void>()
  const followups: Array<Record<string, unknown>> = []
  const sends: string[] = []
  const bridge = new QqBridge(
    {
      enabled: true,
      wsUrl: 'ws://127.0.0.1:1',
      accessToken: '',
      provider: 'probe',
      model: 'probe',
      allowFrom: { owner: '10001', extra: ['10003'] },
    },
    {
      host: {
        agents: {
          get: () => undefined,
          resume: async () => {
            throw new Error('session not found')
          },
          create: async () => ({ agent: { followup: (message: unknown) => followups.push(message as never) } }),
        },
        on: (_name: string, callback: (session: unknown, event: unknown) => void) => {
          listeners.add(callback)
          return () => {
            listeners.delete(callback)
          }
        },
      },
      adapter: { announce() {}, forget() {}, size: () => 0 },
      logger,
      webSocket: Socket as never,
      allowLegacyAgentCreate: true,
      isSessionBound: () => true,
    },
  )
  bridge.attachTransport({
    id: 'reply-transport',
    sendPrivate: async () => {
      sends.push('private')
    },
    sendGroup: async () => {
      sends.push('group')
    },
  } as never)
  const applier = createOverlayApplier({ bridge: () => bridge, logger })
  ok('生成前配置健康', applier.apply(overlay.effective(HOST, HOST_MODEL)))
  await bridge.start()
  const socket = Socket.all.at(-1)!
  socket.open()
  await flush(5)

  // ① 入站：桥把消息交给宿主 Agent（= 模型开始生成）。
  socket.pushMessage({
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    self_id: '99999',
    user_id: '10003',
    sender: { user_id: '10003' },
    message_id: 'race-reply-1',
    raw_message: '在吗',
  })
  await flush()
  ok('消息已交给宿主（生成开始）', followups.length === 1, followups.length)

  // 宿主把这一轮回放给桥（id 就是桥喂进去的那条），完成「轮次 ↔ 入站」绑定。
  const fed = followups[0] as { id?: string; message?: { id?: string } }
  const fedId = fed.id ?? fed.message?.id ?? 'msg_qq_race-reply-1'
  for (const listener of listeners) {
    listener({ id: 'qq-private-10003' }, {
      type: 'user/message',
      data: { id: fedId, role: 'user', content: [{ type: 'text', text: '在吗' }], source: { kind: 'user' } },
    })
  }
  await flush(5)

  // ② 生成期间热重载撤权。
  writeOverlay(file, { revision: 5, access: { owner: '10001', extra: [], groups: [] } })
  ok('撤权热重载生效', applier.apply(overlay.effective(HOST, HOST_MODEL)))

  // ③ 释放模型生成结果：生产回复处理链路去发消息，必须被拦。
  for (const listener of listeners) {
    listener({ id: 'qq-private-10003' }, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { id: 'a-race-1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '收到' }] },
      },
    })
  }
  await flush()
  eq('生成完成后的生产回复链路 transport 调用为 0', sends.length, 0)
}

// ── ③ 三条**生产入口**（wiring.load / recheck / save）结果一致 ────────────
{
  const fileValue = {
    revision: 6,
    access: { owner: '10001', extra: ['10007'], groups: [] },
    model: { provider: 'probe', model: 'probe-reasoner' },
    replySchedules: { 'private:10001': { mode: 'paused' } },
  }
  const results: Array<{ access: unknown; model: unknown; schedules: unknown }> = []
  for (const entry of ['boot', 'reload', 'control'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `psyche-wiring-${entry}-`))
    const file = join(dir, 'qq-overrides.json')
    writeOverlay(file, fileValue)
    const seen = { access: null as unknown, model: null as unknown, schedules: null as unknown }
    const api = {
      configTrust: () => ({ trusted: true }),
      applyAccess: (access: unknown) => {
        seen.access = access
      },
      applyModelSelection: (model: unknown) => {
        seen.model = model
      },
      applyReplySchedules: (schedules: unknown) => {
        seen.schedules = schedules
      },
      markConfigTrusted: () => {},
      markConfigUntrusted: () => {},
    }
    let overlay: QqSettingsOverlay | null = null
    const applier = createOverlayApplier({ bridge: () => api as never, logger })
    const wiring = createOverlayWiring({
      applier,
      overlay: () => overlay,
      setOverlay: (next) => {
        overlay = next
      },
      dataDir: () => dir,
      hostAccess: () => HOST,
      hostModel: () => HOST_MODEL,
      onUnreadable: () => {},
      logger,
    })
    if (entry === 'control') {
      // 保存入口吃的是「主人提交的那份快照」，这里先用同一份文件求快照再保存。
      const reader = new QqSettingsOverlay({ file, logger })
      ok('control 入口保存成功', wiring.save(reader.effective(HOST, HOST_MODEL)))
    } else {
      ok(`${entry} 入口应用成功`, entry === 'boot' ? wiring.load() : wiring.recheck())
    }
    results.push(seen)
  }
  eq('启动加载与热重载的名单一致', results[0].access, results[1].access)
  eq('热重载与控制中心保存的名单一致', results[1].access, results[2].access)
  eq('三条入口的模型一致', results[0].model, results[2].model)
  eq('三条入口的时段一致', results[0].schedules, results[2].schedules)
  ok('名单确实带上了 10007', JSON.stringify(results[0].access).includes('10007'))
}

// ── ⑥ 群权限只读判定（第 138 轮 BL-07-C：补挂前按群复核，不能只凭成员号）────
{
  const bridge = bridgeHarness()
  eq('宿主没配群白名单 → 群不放行', bridge.isGroupAllowed('70001'), false)
  eq('空群号一律不放行', bridge.isGroupAllowed(''), false)
  bridge.applyAccess({ owner: '10001', extra: [], groups: ['70001'] })
  eq('群进允许名单 → 放行', bridge.isGroupAllowed('70001'), true)
  eq('名单外的群仍不放行', bridge.isGroupAllowed('79999'), false)
  bridge.applyBlocked({ private: [], groups: ['70001'] })
  eq('群被拉黑 → 不放行', bridge.isGroupAllowed('70001'), false)
  bridge.applyBlocked(null)
  eq('解除拉黑 → 回到名单判定', bridge.isGroupAllowed('70001'), true)
  bridge.applyRevoked({ private: [], groups: ['70001'] })
  eq('群待重新授权 → 不放行', bridge.isGroupAllowed('70001'), false)
  bridge.applyRevoked(null)
  eq('重新授权后恢复放行', bridge.isGroupAllowed('70001'), true)
}

// ── ⑦ 权限恢复事件（第 138 轮 2：重新授权实际生效后要能结清待复查记录）────
{
  const revoked: string[] = []
  const restored: string[] = []
  const bridge = new QqBridge(
    { enabled: true, wsUrl: 'ws://127.0.0.1:1', accessToken: '', provider: 'probe', model: 'probe', allowFrom: HOST },
    {
      host: { agents: { get: () => undefined, resume: async () => undefined, create: async () => ({ agent: { followup() {} } }) }, on: () => () => {} },
      adapter: { announce() {}, forget() {}, size: () => 0 },
      logger,
      webSocket: Socket as never,
      allowLegacyAgentCreate: true,
      isSessionBound: () => true,
      onAccessRevoked: (peers) => { for (const peer of peers) revoked.push(peer.key) },
      onAccessRestored: (peers) => { for (const peer of peers) restored.push(peer.key) },
    },
  )
  bridge.applyAccess({ owner: '10001', extra: ['10002'], groups: [] })
  eq('授权名单没变时不报任何变化', [revoked.length, restored.length], [0, 0])
  // 撤权：10002 从白名单移出。
  bridge.applyAccess({ owner: '10001', extra: [], groups: [] })
  eq('撤权报 onAccessRevoked（成员号）', revoked, ['private:10002'])
  // 重新授权：同一条路径把 10002 放回来 = 权限实际生效。
  bridge.applyAccess({ owner: '10001', extra: ['10002'], groups: [] })
  eq('重新授权实际生效时报 onAccessRestored', restored, ['private:10002'])
  // 群维度同样对称。
  bridge.applyAccess({ owner: '10001', extra: ['10002'], groups: ['70001'] })
  eq('群进名单报恢复', restored, ['private:10002', 'group:70001'])
  bridge.applyAccess({ owner: '10001', extra: ['10002'], groups: [] })
  eq('群出名单报撤权', revoked, ['private:10002', 'group:70001'])
}

console.log(`\n${passed} 通过 / ${failed} 失败`)
// 桥里还挂着重连计时器等句柄，测试跑到这里就该结束，不要等进程自然退出。
process.exit(failed > 0 ? 1 : 0)

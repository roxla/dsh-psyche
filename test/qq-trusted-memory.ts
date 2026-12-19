import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, RuntimeInputStore, migrate, openDatabase, quarantineSource } from 'dsh-psyche-core'
import { createQqAdapter } from 'dsh-psyche-qq'
import { HostChannelRegistry } from '../dist/lib/host-channels.js'
import { normalizeSessionEvent } from '../dist/lib/capture-host.js'
import { QqBridge, qqSessionIdFor } from '../dist/lib/qq-bridge.js'
import { createMemoryAccessResolver, createMemoryToolCore, createQqRememberEvidence } from '../dist/lib/qq-memory-access.js'
import { QqObjectAccess } from '../dist/lib/qq-object-access.js'
import { buildTools } from '../dist/lib/tools.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-trusted-memory-'))
const logger = { warn() {}, info() {}, debug() {}, error() {} }
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3') })
migrate(db, logger)
const scopedAliases: { surface: 'private' | 'group'; targetId: string; qqAccountId: string; terms: string[] }[] = []
const core = new Core({ db, dataDir: dir, config: { recallScopedAliases: scopedAliases } })
const inputs = new RuntimeInputStore()
const adapter = createQqAdapter()
const channels = new HostChannelRegistry()
channels.register('qq-snowluma', adapter.definition)
channels.register('host-desktop', {
  adapterId: 'host-desktop', platform: 'desktop', allowedSurfaces: ['personal', 'private'],
  resolveIdentity: () => ({ kind: 'personal', stableUserId: 'local-desktop' }),
})

class Socket extends EventEmitter {
  static last: Socket
  constructor() { super(); Socket.last = this }
  addEventListener(name: string, handler: (...args: unknown[]) => void) { this.on(name, handler) }
  close() { this.emit('close') }
  send() { throw new Error('test must not send QQ messages') }
  receive(event: object) { this.emit('message', { data: JSON.stringify(event) }) }
}
const events = new EventEmitter()
const account = '99001'
const otherAccount = '99002'
const left = { kind: 'private' as const, userId: '70001' }
const right = { kind: 'private' as const, userId: '70002' }
const group = { kind: 'group' as const, groupId: '71001' }
const bind = (sessionId: string, platformHint: 'qq' | 'desktop') => channels.resolve({
  db, store: inputs, resolveContact: (input) => core.resolveContact(input),
}, { sessionId, agentId: sessionId, platformHint })
const deliveries: { sessionId: string; turn: number; source: Promise<{ sourceId: string }> }[] = []
let turn = 0
let archiveFailure = false
let guardAvailable = true
let capturesWithoutGuard = 0
const bridge = new QqBridge({
  enabled: true, provider: 'fixture', model: 'fixture', wsUrl: 'ws://127.0.0.1:1',
  allowFrom: { owner: '70001', extra: ['70002'], groups: ['71001', '71002'] },
}, {
  adapter, logger, webSocket: Socket as never, toolGuardAvailable: () => guardAvailable, captureEnabled: true,
  async ingestPrivateMessage(input, isCurrent) {
    if (!isCurrent()) return null
    capturesWithoutGuard += 1
    return core.ingestPrivateMessage(input)
  },
  async unarchiveSession() { if (archiveFailure) throw new Error('fixture archived session') },
  isSessionBound: (id) => inputs.read(id) !== null,
  host: {
    on(name, listener) { events.on(name, listener); return () => { events.off(name, listener) } },
    agents: {
      get: () => undefined,
      async resume({ resumeSessionId: id }) {
        await bind(id, 'qq')
        return { agent: { followup(message: object) {
          const session = { id }
          const current = ++turn
          events.emit('session/event', session, { type: 'turn/start', data: { turn: current } })
          const event = { type: 'user/message', seq: current * 2, data: message }
          events.emit('session/event', session, event)
          const normalized = normalizeSessionEvent(session, event, {
            resolveSender: () => inputs.read(id)?.contactId ?? null,
            resolveQqAccount: (sessionId, messageId) => bridge.admittedAccount(sessionId, messageId),
          })
          assert.ok(normalized)
          deliveries.push({ sessionId: id, turn: current, source: core.capture(normalized.input) })
        } } }
      },
    },
  },
} as never)

const exec = (id: string) => ({ agent: { id, session: { id } } })
let groupAccess: { sessionId: string; groupId: string; accountId: string; identity: object } | null = null
const tools = buildTools(createMemoryToolCore(() => core) as never, {
  memoryAccess: createMemoryAccessResolver({
    read: (agent) => inputs.readForAgent(agent), bridge: () => bridge, enabled: () => guardAvailable,
    groupTurn: (agent, target) => groupAccess?.sessionId === agent.id && groupAccess.groupId === target.groupId &&
      bridge.accessProof(target)?.accountId === groupAccess.accountId ? groupAccess : null,
  }),
  qqRememberEvidence: createQqRememberEvidence(() => core),
}) as { name: string; execute(args: unknown, exec: unknown): Promise<any> }[]
const call = (name: string, args: object, id: string) => tools.find((tool) => tool.name === `psyche_${name}`)!.execute(args, exec(id))
const recall = (id: string) => call('recall', { query: 'SCOPEMARK' }, id)
const fetchIds = (id: string, ...ids: string[]) => call('fetch', { ids: ids.join(',') }, id)
const remember = (id: string, mark: string, extra = {}) => call('remember', { kind: 'fact', statement: `SCOPEMARK ${mark} 标记`, ...extra }, id)
const snapshot = () => ['sources', 'events', 'artifacts', 'artifact_revisions', 'artifact_evidence', 'event_sources', 'operations']
  .map((table) => db.get(`SELECT COUNT(*) AS count FROM ${table}`))
let passed = 0
const check = (label: string, condition: boolean) => { assert.ok(condition, label); passed += 1; console.log(`ok ${label}`) }
const flush = async () => { for (let index = 0; index < 12; index++) await new Promise(setImmediate) }
const switchAccount = (self_id: string) => Socket.last.receive({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id, status: { online: true, good: true } })
function send(accountId: string, userId: string, id: string) {
  Socket.last.receive({ post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: accountId,
    user_id: userId, message_id: id, raw_message: `SCOPEMARK body ${id}`, time: 1796342400 })
}
async function receive(accountId: string, userId: string, id: string) {
  const count = deliveries.length
  send(accountId, userId, id)
  await flush()
  assert.equal(deliveries.length, count + 1)
  const delivery = deliveries.at(-1)!
  return { ...delivery, sourceId: (await delivery.source).sourceId }
}
const end = (delivery: { sessionId: string; turn: number }) =>
  events.emit('session/event', { id: delivery.sessionId }, { type: 'turn/end', data: { turn: delivery.turn } })

try {
  bridge.start()
  Socket.last.emit('open')
  switchAccount(account)
  const handles = new QqObjectAccess(() => bridge)
  const initialHandle = handles.issue(account, left)
  check('正常句柄走账号化会话', handles.resolve(initialHandle).sessionId === qqSessionIdFor(left, account))

  const a = await receive(account, left.userId, '001')
  const b = await receive(account, right.userId, '002')
  const aMemory = await remember(a.sessionId, 'alpha')
  const bMemory = await remember(b.sessionId, 'beta', { source_ids: b.sourceId, roomId: 'rm_forged', subject: 'foreign', sessionRef: 'fake' })
  check('MW-01 A 在生产工具写入与召回命中', aMemory.artifactId && (await recall(a.sessionId)).results.some((row) => row.artifactId === aMemory.artifactId))
  check('MW-07 B 可指定本对象来源而归属字段不能伪造', bMemory.artifactId && bMemory.sourceIds[0] === b.sourceId &&
    db.get('SELECT 1 FROM events WHERE event_id = ? AND session_id = ? AND room_id IS NULL', [bMemory.eventId, b.sessionId]) !== undefined)
  check('同账号 A/B 同词召回隔离且双方记忆非空', (await recall(a.sessionId)).results.every((row) => row.artifactId !== bMemory.artifactId) &&
    (await recall(b.sessionId)).results.some((row) => row.artifactId === bMemory.artifactId) &&
    (await recall(b.sessionId)).results.every((row) => row.artifactId !== aMemory.artifactId))
  check('已知外域原文和结论 ID 不可读', (await fetchIds(b.sessionId, a.sourceId, aMemory.artifactId)).items.every((item) => item.type === 'missing'))
  const aliasLookup = async (session: string) => {
    const result = await call('recall', { text: '专属代称指的是什么？', matching: 'expanded' }, session)
    assert.ok(result.ok)
    return result.results.map((row: { artifactId: string }) => row.artifactId)
  }
  scopedAliases.push({ surface:'private', qqAccountId:account, targetId:inputs.read(a.sessionId)!.contactId!,
    terms:['专属代称', 'SCOPEMARK'] })
  check('别名仅限绑定的当前联系人', (await aliasLookup(a.sessionId)).includes(aMemory.artifactId) &&
    (await aliasLookup(b.sessionId)).length === 0)
  const before = snapshot()
  check('MW-02 外域显式证据拒绝', (await remember(a.sessionId, 'foreign', { sourceIds: b.sourceId })).ok === false)
  check('MW-05 伪造、缺身份和冲突别名均拒绝',
    !(await remember(a.sessionId, 'unknown', { sourceIds: 'src_forged' })).ok &&
    !(await remember(a.sessionId, 'ambiguous', { sourceIds: a.sourceId, source_ids: b.sourceId })).ok &&
    !(await remember('qq-private-99001-71099', 'unbound')).ok && !(await recall('qq-private-99001-71099')).ok)
  check('MW-06 所有拒绝前后 SQLite 业务表与审计表无增量', JSON.stringify(before) === JSON.stringify(snapshot()))

  end(a)
  archiveFailure = true
  const renewed = await receive(account, left.userId, '003')
  archiveFailure = false
  check('重建得到真实不同会话且可读旧结论和来源', renewed.sessionId !== a.sessionId &&
    (await recall(renewed.sessionId)).results.some((row) => row.artifactId === aMemory.artifactId) &&
    (await fetchIds(renewed.sessionId, a.sourceId)).items[0].type === 'source')
  check('同对象新会话写入而 B 仍无法读取', (await remember(renewed.sessionId, 'renewed')).ok &&
    (await fetchIds(b.sessionId, renewed.sourceId)).items[0].type === 'missing')
  quarantineSource(db, { sourceId: renewed.sourceId })
  check('当前来源被隔离后无显式来源写入拒绝', !(await remember(renewed.sessionId, 'quarantined')).ok)

  let resolveHistory!: (value: string) => void
  const read = handles.read(initialHandle, () => new Promise<string>((resolve) => { resolveHistory = resolve }))
  const readRejected = assert.rejects(read, /授权|失效/)
  switchAccount(otherAccount)
  const c = await receive(otherAccount, left.userId, '004')
  check('MW-03 异账号同对端显式来源被拒绝', !(await remember(c.sessionId, 'other', { sourceIds: a.sourceId })).ok)
  const cMemory = await remember(c.sessionId, 'charlie')
  check('异账号同对端原词可见，别名无效', Boolean(cMemory.artifactId) &&
    (await recall(c.sessionId)).results.some(row => row.artifactId === cMemory.artifactId) &&
    (await aliasLookup(c.sessionId)).length === 0)
  switchAccount(account)
  resolveHistory('old-account-history')
  await readRejected
  check('在途历史切号再切回时没有正文', await handles.read(initialHandle, async () => 'wrong').then(() => false, () => true))
  check('旧轮次在切回后也不能继续读写', !(await recall(b.sessionId)).ok && !(await remember(renewed.sessionId, 'stale')).ok)

  const sameRoom = async (accountId: string, messageId: string) => core.ingestGroupMessage({
    selfId: accountId, externalRoomId: group.groupId, messageId, stableUserId: '79999',
    captureMode: 'all_visible_messages', text: `SCOPEMARK group ${messageId}`, at: '2026-12-04T01:01:00.000Z',
  } as never)
  const ga = await sameRoom(account, '201')
  const gb = await sameRoom(otherAccount, '202')
  const groupId = qqSessionIdFor(group, account)
  adapter.announce(groupId, { kind: 'group', stableUserId: '79999', externalRoomId: group.groupId })
  await bind(groupId, 'qq')
  groupAccess = { sessionId: groupId, groupId: group.groupId, accountId: account, identity: {} }
  const gm = await remember(groupId, 'group', { sourceIds: ga.sourceId })
  check('MW-04 群内显式来源可写，发送者无需在私聊名单', Boolean(ga.sourceId && gm.artifactId))
  check('MW-04 同群异账号和私聊来源均拒绝', Boolean(gb.sourceId) &&
    !(await remember(groupId, 'alien-group', { sourceIds: gb.sourceId })).ok &&
    !(await remember(groupId, 'alien-private', { sourceIds: a.sourceId })).ok &&
    (await fetchIds(groupId, ga.sourceId!, gb.sourceId!)).items.map((row) => row.type).join(',') === 'source,missing')
  check('私聊别名不进入群聊', (await aliasLookup(groupId)).length === 0)
  const roomAlias = { surface:'group' as const, qqAccountId:otherAccount, targetId:ga.roomId!, terms:['专属代称', 'SCOPEMARK'] }
  scopedAliases.push(roomAlias)
  check('同群其他账号的别名不生效', (await aliasLookup(groupId)).length === 0)
  roomAlias.qqAccountId = account
  check('同群当前账号别名可查', (await aliasLookup(groupId)).includes(gm.artifactId))
  groupAccess = null

  const renewedHandle = handles.issue(account, right)
  bridge.applyAccess({ owner: left.userId, extra: [], groups: [group.groupId, '71002'] })
  bridge.applyAccess({ owner: left.userId, extra: [right.userId], groups: [group.groupId, '71002'] })
  check('撤权后恢复列表不会复活旧句柄', renewedHandle !== '' && await handles.read(renewedHandle, async () => 'wrong').then(() => false, () => true))
  const corrupt = handles.issue(account, left)
  bridge.markConfigUntrusted('fixture')
  check('配置损坏的对象无读权限', await handles.read(corrupt, async () => 'wrong').then(() => false, () => true))
  bridge.markConfigTrusted()
  guardAvailable = false
  bridge.attachTransport({ id: 'fixture-qq', platform: 'qq', status: () => 'connected' } as never)
  check('守卫缺失时已排队的普通回复也被拒绝', bridge.authorizeOutboxRow({ transportId: 'fixture-qq', reminderId: null } as never) === 'qq-tool-guard-unavailable')
  const count = deliveries.length
  send(account, right.userId, '005')
  await flush()
  check('守卫缺失仍独立采集，未投递 Agent', deliveries.length === count && capturesWithoutGuard === 1)
  guardAvailable = true
  end(b)
  const afterGuard = await receive(account, right.userId, '006')
  check('守卫恢复只处理新入站', (await remember(afterGuard.sessionId, 'restored')).ok)

  const desktop = 'local-session'
  await bind(desktop, 'desktop')
  check('MW-07 已绑定桌面允许既有自述兜底', (await remember(desktop, 'desktop')).ok)
  check('桌面不能直接取 QQ 私聊来源', (await fetchIds(desktop, a.sourceId)).items[0].type === 'missing')
} finally {
  await bridge.stop()
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
console.log(`${passed} 通过 / 0 失败`)

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Core, openDatabase, QqReplyOutboxStore, readActivityBudgetLimits, runBudgetedActivity } from 'dsh-psyche-core'
import { createVoiceParticipant } from '../packages/voice/dist/plugin.js'
import { inspectPcmWave } from '../packages/voice/dist/index.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { prepareQqRecord } from '../packages/qq/dist/business/qq-inbound-voice.js'
import { createLocalVoiceOutput, speechSegments } from '../dist/lib/ecosystem-voice.js'
import { QqBridge } from '../dist/lib/qq-bridge.js'
import { createQqTransport } from '../dist/lib/qq-transport.js'
import { QqQuotaLedger } from '../dist/lib/qq-quota.js'
import { oneBotFixture } from './helpers/proactive-onebot.mjs'

const logger = { info() {}, warn() {}, error() {} }
const longReply = '这是测试完整语音消息的句子。'.repeat(7)
const recorded = []
const synth = {
  instance: () => 'voice-1',
  segments: text => speechSegments(text, 24),
  async synthesize(key, text) {
    recorded.push(text)
    const wave = Buffer.alloc(44 + 3200)
    wave.write('RIFF')
    wave.writeUInt32LE(wave.length - 8, 4)
    wave.write('WAVEfmt ', 8)
    wave.writeUInt32LE(16, 16)
    wave.writeUInt16LE(1, 20)
    wave.writeUInt16LE(1, 22)
    wave.writeUInt32LE(16000, 24)
    wave.writeUInt32LE(32000, 28)
    wave.writeUInt16LE(2, 32)
    wave.writeUInt16LE(16, 34)
    wave.write('data', 36)
    wave.writeUInt32LE(3200, 40)
    wave.fill(recorded.length, 44)
    return wave.toString('base64')
  },
}
const renderRecord = (provider, valid = () => true) =>
  prepareQqRecord(provider, 'voice-1', longReply, new AbortController().signal, valid)
const complete = Buffer.from(await renderRecord(synth), 'base64')
assert.equal(recorded.join(''), longReply)
assert.ok(recorded.length > 1)
assert.equal(inspectPcmWave(complete).durationMs, recorded.length * 100)
recorded.forEach((_, i) => assert.equal(complete[44 + i * 3200], i + 1))
recorded.length = 0
assert.equal(await renderRecord(synth, () => recorded.length < 2), undefined)
assert.equal(recorded.length, 2)
recorded.length = 0
assert.equal(await renderRecord({ ...synth, async synthesize(...args) {
  const wave = Buffer.from(await synth.synthesize(...args), 'base64')
  if (recorded.length === 2) {
    wave.writeUInt32LE(8000, 24)
    wave.writeUInt32LE(16000, 28)
  }
  return wave.toString('base64')
} }), undefined)
assert.equal(recorded.length, 2)

const dir = mkdtempSync(join(tmpdir(), 'lb-outbound-voice-'))
const file = join(dir, 'memory.sqlite3')
let { db } = await openDatabase({ file })
let store = new QqReplyOutboxStore({ db, ownerId: 'main' })
const core = new Core({ db, config: {}, dataDir: dir })
const { contactId } = await core.resolveContact({ platform: 'qq', stableUserId: '10001', displayName: 'QQ 语音夹具' })
const sessionId = 'qq-private-39999-10001'
const legacy = store.enqueue({ personaId: 'main', contactId, stableUserId: '10001', sessionId, sessionSeq: 1,
  transportId: 'historical-fixture', payloadText: 'Existing textual reply', quoteMessageId: 'old-id', accessEpoch: 0 }).row
db.exec(`DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events; ALTER TABLE qq_reply_outbox DROP COLUMN prefer_voice; DELETE FROM schema_migrations WHERE version>=61; PRAGMA user_version=60;
  CREATE TRIGGER fail_v61 BEFORE INSERT ON schema_migrations WHEN NEW.version=61 BEGIN SELECT RAISE(ABORT,'migration fixture'); END`)
db.close()
await assert.rejects(openDatabase({ file }), /migration fixture/)
const rolledBack = new DatabaseSync(file)
assert.equal(rolledBack.prepare('PRAGMA user_version').get().user_version, 60)
assert.ok(!rolledBack.prepare('PRAGMA table_info(qq_reply_outbox)').all().some(column => column.name === 'prefer_voice'))
rolledBack.exec('DROP TRIGGER fail_v61')
rolledBack.close()
const upgraded = await openDatabase({ file })
db = upgraded.db
assert.equal(db.userVersion(), 66)
assert.ok(upgraded.applied.find(({ version }) => version === 61)?.backupFile)
store = new QqReplyOutboxStore({ db, ownerId: 'main' })
assert.equal(store.get(legacy.replyId).preferVoice, undefined)
assert.throws(() => db.run('UPDATE qq_reply_outbox SET prefer_voice=1 WHERE reply_id=?', [legacy.replyId]), /immutable/)

let canVoice = true
let capabilityAccount
let delayRecordAck = false
let releaseRecordAck
let dropAck = false
let holdCapability = false
let replyCapability
let listener
const received = []
const transmissions = []
const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true,
  activityBudget: (action, signal, invoke, controls) => runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, invoke, controls) })
const registration = runtime.register(createVoiceParticipant())
await runtime.authorize(registration.registrationId, 1)
const server = await oneBotFixture('accepted', '39999', { standard: true, handleAction(action, send) {
  if (action.action === 'can_send_record') {
    const reply = () => send({ status: 'ok', retcode: 0, echo: action.echo, self_id: capabilityAccount, data: { yes: canVoice } })
    if (holdCapability) replyCapability = reply
    else reply()
    return true
  }
  if (action.action !== 'send_private_msg') return false
  transmissions.push(action.params.message)
  const message_id = `ack-${transmissions.length}`
  const acknowledge = () => send({ status:'ok',retcode:0,echo:action.echo,data:{message_id} })
  if (delayRecordAck && action.params.message[0].type === 'record') releaseRecordAck = acknowledge
  else if (!dropAck) acknowledge()
  return true
} })
const ledger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'voice-test' })
ledger.beginEpoch()
const bridge = new QqBridge({ enabled: true, connectionProvider: 'onebot11', expectedAccountId: '39999', wsUrl: server.wsUrl,
  accessToken: server.token, provider: 'fixture', model: 'fixture', singleConnection: true, sendTimeoutMs: 350,
  resolveContactId: () => contactId, allowFrom: { owner: '10001', extra: [] }, contacts: [{ stableUserId: '10001', maxPerHour: 20 }] }, {
  host: { on(_event, callback) { listener = callback; return () => {} }, agents: { get: () => ({ followup: message => received.push(message) }) } },
  adapter: { announce() {}, forget() {}, size: () => 0 }, logger, isSessionBound: () => true, quota: ledger,
  voiceOutput: createLocalVoiceOutput(runtime),
})
bridge.attachTransport(createQqTransport({ status: () => bridge.transportStatus(),
  waitConnected: limit => bridge.transportWaitConnected(limit), sendText: (target, text, replyToMessageId, isActive, preferVoice) =>
    bridge.sendOutgoingText(target, text, { replyToMessageId, isActive, preferVoice }) }, { id: bridge.configuredTransportId() }))

async function until(check) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = check()
    if (value) return value
    await delay(25)
  }
  assert.fail('Timed out waiting for QQ voice path')
}
async function generate(seq, request, answer) {
  server.emit({ post_type: 'message', message_type: 'private', sub_type: 'friend', message_id: seq,
    user_id: 10001, self_id: 39999, message: [{ type: 'text', data: { text: request } }] })
  const inbound = await until(() => received.find(item => item.id === `msg_qq_${seq}` || item.id?.endsWith(`:${seq}`)))
  listener({ id: sessionId }, { type: 'turn/start', data: { turn: seq } })
  listener({ id: sessionId }, { type: 'user/message', data: { message: inbound } })
  listener({ id: sessionId }, { type: 'assistant/message', seq, data: { turn: seq,
    message: { id: `reply-${seq}`, content: [{ type: 'text', text: answer }], source: { kind: 'model' } } } })
  listener({ id: sessionId }, { type: 'turn/end', data: { turn: seq } })
}
const quotaRows = () => db.all('SELECT state, delivery_key FROM qq_quota_reservations WHERE account_id=?', ['39999'])
try {
  bridge.start()
  assert.ok(await bridge.transportWaitConnected(850))
  const useVoice = process.platform === 'win32'
  await generate(41, '/voice 问候', '你好。很高兴见到你。')
  await until(() => transmissions.length === 1)
  await until(() => quotaRows().some(row => row.state === 'sent'))
  if (useVoice) {
    assert.deepEqual(transmissions[0].map(segment => segment.type), ['record'])
    const wave = Buffer.from(transmissions[0][0].data.file.slice('base64://'.length), 'base64')
    assert.ok(inspectPcmWave(wave).durationMs > 0)
    assert.equal(bridge.capabilities().voice.observation.evidence, 'send-ack')
  } else assert.deepEqual(transmissions[0].map(segment => segment.type), ['text'])

  const worker = bridge.attachReplyOutbox(store, { enabled: true })
  canVoice = false
  await generate(42, '/voice 问候', '保留原有文字。')
  const row = await until(() => store.list().find(item => item.sessionSeq === 42))
  assert.equal(row.preferVoice, true)
  await worker.tick()
  await until(() => store.get(row.replyId)?.status === 'sent')
  assert.equal(transmissions[1].at(-1).data.text, '保留原有文字。')
  assert.equal(quotaRows().length, 2, 'One quota dispatch per delivered reply')
  if (useVoice) {
    assert.equal(bridge.capabilities().voice.effective,'unavailable')
    assert.equal(bridge.capabilities().voice.reason,'voice-denied')
  }

  canVoice = true
  const probes = server.actions.filter(action => action.action === 'can_send_record').length
  const code = '```ts\nconst result = 42\n```'
  await generate(43, '/voice 代码', code)
  const codeRow = await until(() => store.list().find(item => item.sessionSeq === 43))
  await worker.tick()
  await until(() => store.get(codeRow.replyId)?.status === 'sent')
  assert.equal(transmissions[2].at(-1).data.text, code)
  assert.equal(server.actions.filter(action => action.action === 'can_send_record').length, probes)

  if (useVoice) {
    holdCapability = true
    await generate(44, '/voice 问候', '撤销后不能发出这条。')
    const revoked = await until(() => store.list().find(item => item.sessionSeq === 44))
    const dispatching = worker.tick()
    await until(() => replyCapability)
    bridge.applyAccess({ owner: '10002', extra: [] })
    bridge.applyAccess({ owner: '10001', extra: [] })
    replyCapability()
    await dispatching
    await until(() => ['cancelled', 'failed'].includes(store.get(revoked.replyId)?.status))
    assert.equal(transmissions.length, 3)
    assert.equal(quotaRows().length, 3)
    holdCapability = false
  }

  dropAck = true
  await generate(45, '/voice 问候', '这一条的结果未知。')
  const uncertain = await until(() => store.list().find(item => item.sessionSeq === 45))
  await worker.tick()
  await until(() => store.get(uncertain.replyId)?.status === 'unknown')
  assert.equal(quotaRows().length, 4)
  assert.equal(quotaRows().find(item => item.delivery_key.endsWith(`|in${uncertain.quoteMessageId}|reply|s0`))?.state, 'unknown')
  await worker.tick()
  assert.equal(transmissions.length, 4)
  dropAck = false

  await generate(46, '/voice 后续问候', '这条等前一条裁决。')
  const next = await until(() => store.list().find(item => item.sessionSeq === 46))
  await worker.tick()
  assert.equal(store.get(next.replyId)?.status, 'pending')
  assert.equal(transmissions.length, 4)
  if (useVoice) {
    const target = {kind:'private',userId:'10001'}
    const sendPreferred = id => bridge.sendReplyText(target,'这是一条语音。',id,
      {preferVoice:true,isActive:()=>true})
    delayRecordAck = true
    const original = sendPreferred('47')
    await until(()=>releaseRecordAck)
    canVoice = false
    assert.equal((await sendPreferred('48')).ok,true)
    assert.equal(bridge.capabilities().voice.reason,'voice-denied')
    releaseRecordAck()
    assert.equal((await original).ok,true)
    assert.equal(bridge.capabilities().voice.reason,'voice-denied')
    canVoice = true
    delayRecordAck = false
    assert.equal((await sendPreferred('49')).ok,true)
    assert.equal(bridge.capabilities().voice.observation.evidence,'send-ack')
    assert.deepEqual(transmissions.slice(4).map(parts=>parts.at(-1).type),['record','text','record'])
    capabilityAccount = 49999
    const result = await bridge.sendReplyText(target,'错误身份不应触发文本回退。','50',
      {preferVoice:true,isActive:()=>true})
    assert.equal(result.error,'inactive-before-send')
    assert.equal(bridge.accessProof(target),null)
    assert.equal(transmissions.length,7)
    assert.equal(quotaRows().length,7)
  }
  console.log('QQ outbound voice development PASS: v60 snapshot, real TTS, persisted preferences, quota and unknown receipts')
} finally {
  await bridge.stop()
  await server.close()
  await runtime.dispose()
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

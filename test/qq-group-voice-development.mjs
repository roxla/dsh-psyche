import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Core, openDatabase, groupPartsText } from 'dsh-psyche-core'
import { createWindowsVoiceProvider } from '../packages/voice/dist/index.js'
import { createVoiceParticipant } from '../packages/voice/dist/plugin.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { createQqVoiceInput } from '../dist/lib/ecosystem-voice.js'
import { QqBridge } from '../dist/lib/qq-bridge.js'
import { oneBotFixture } from './helpers/proactive-onebot.mjs'

const account = '39999'
const local = createWindowsVoiceProvider()
const dir = mkdtempSync(join(tmpdir(), 'lb-group-voice-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3') })
const core = new Core({ db, config: {}, dataDir: dir })
const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true })
const provider = runtime.register(createVoiceParticipant())
await runtime.authorize(provider.registrationId, 1)
const received = new Map()
let audio
let release
const server = await oneBotFixture('accepted', account, { standard: true, handleAction(action, send) {
  if (action.action !== 'get_record') return false
  const deliver = () => send({ status: 'ok', retcode: 0, echo: action.echo, self_id: account, data: { base64: audio } })
  if (action.params.file === 'late.silk') release = deliver
  else deliver()
  return true
} })
const rooms = [{ externalRoomId: '41001', captureMode: 'all_visible_messages' }, { externalRoomId: '41002', captureMode: 'mentioned_only' }]
const voice = createQqVoiceInput(runtime)
const logger = { info() {}, warn() {}, error() {} }
let holdingCapture = false
const releaseCapture = Promise.withResolvers()
const bridge = new QqBridge({ enabled: true, connectionProvider: 'onebot11', expectedAccountId: account, wsUrl: server.wsUrl,
  accessToken: server.token, provider: 'fixture', model: 'fixture', singleConnection: true, accountScopedGroups: true,
  allowFrom: { owner: '10001', extra: [] }, groups: { enabled: true, allowed: rooms.map(room => ({ ...room, names: ['星期一'], silence: { timezone: 'UTC' } })) } }, {
  host: { on() { return () => {} } }, adapter: { announce() { assert.fail('Group audio must not create an agent') }, forget() {}, size: () => 0 },
  logger, groupVoiceInput: { ...voice, eligible: async (input, current) => current() && core.groupVoiceCaptureEligible(input) },
  async ingestGroupMessage(input, current) {
    const result = await core.ingestGroupMessage(input, () => { if (!current()) throw new Error('GROUP_ACCESS_EXPIRED') })
    if (input.messageId.endsWith('held-media')) {
      holdingCapture = true
      await releaseCapture.promise
    }
    received.set(input.messageId, { result, input })
    return result
  },
})
function inbound(id, room = '41001', extras = [], file = 'message.silk') {
  return { post_type: 'message', message_type: 'group', sub_type: 'normal', group_id: room, user_id: '31001',
    message_id: id, self_id: account, message: [...extras, { type: 'record', data: { file } }] }
}
const find = (id) => [...received].find(([key]) => key === id || key.endsWith(`:${id}`))?.[1]
const reads = () => server.actions.filter(action => action.action === 'get_record').length
async function until(check) {
  for (let index = 0; index < 110; index++) {
    const value = check()
    if (value) return value
    await delay(25)
  }
  assert.fail('Timed out waiting for guarded group intake')
}
try {
  bridge.start()
  assert.ok(await bridge.transportWaitConnected(800))
  if (process.platform === 'win32') {
    const recognizer = (await local.listRecognizers()).find(item => /^zh(?:-|$)/iu.test(item.culture))
    const speaker = (await local.list()).find(item => item.culture === recognizer?.culture)
    assert.ok(speaker)
    audio = (await local.synthesize({ text: '你好。今天是星期一。', voice: speaker.name })).wave.toString('base64')
  }

  const policyOnly = { kind: 'group', groupId: '41001' }
  assert.equal(bridge.capabilities().groupIntake.effective, 'available')
  assert.equal(bridge.accessProof(policyOnly), null)
  const beforeRevocation = bridge.accessEpochOf(policyOnly)
  bridge.applyAccess({ owner: '10001', extra: [], groups: [] })
  assert.equal(bridge.capabilities().groupIntake.reason, 'disabled')
  bridge.applyAccess(null)
  assert.equal(bridge.accessEpochOf(policyOnly), beforeRevocation + 2)
  bridge.applyAccess({ owner: '10001', extra: [], groups: ['41001'] })
  assert.ok(bridge.accessProof(policyOnly))
  bridge.applyAccess(null)
  assert.equal(bridge.accessEpochOf(policyOnly), beforeRevocation + 4)
  assert.equal(bridge.accessProof(policyOnly), null)
  server.emit(inbound('ordinary', '41002'))
  const omitted = await until(() => find('ordinary'))
  assert.equal(omitted.result.retained, false)
  assert.equal(reads(), 0)
  server.emit(inbound('recorded'))
  const captured = await until(() => find('recorded'))
  assert.equal(captured.result.retained, true)
  const source = db.get('SELECT text, session_ref, metadata FROM sources WHERE source_id=?', [captured.result.sourceId])
  assert.equal(source.session_ref, `qq-group-${account}-41001`)
  assert.equal(captured.input.text, groupPartsText(captured.input.parts))
  assert.deepEqual(JSON.parse(source.metadata).reasons, [])
  assert.deepEqual(JSON.parse(source.metadata).media, [{ type: 'record', count: 1 }])
  assert.doesNotMatch(source.metadata, /message\.silk/u)
  assert.equal(db.get('SELECT COUNT(*) n FROM room_triggers').n, 0)
  if (process.platform === 'win32') assert.match(source.text, /语音转写.*你好/u)
  else assert.equal(source.text, '[非文本内容]')
  assert.equal(bridge.capabilities().inboundVoice.observation.intake, 'group-capture')
  const observation = bridge.capabilities().inboundVoice.observation
  const earlier = reads()
  server.emit(inbound('recorded'))
  await until(() => find('recorded')?.result.replayed)
  assert.equal(reads(), earlier)
  assert.deepEqual(bridge.capabilities().inboundVoice.observation, observation)
  assert.equal(find('recorded').result.sourceId, captured.result.sourceId)
  const changedParts = [{ type: 'text', text: source.text }]
  if (process.platform === 'win32') await assert.rejects(core.ingestGroupMessage({ ...captured.input, voiceTranscript: undefined,
    parts: changedParts, text: groupPartsText(changedParts) }), /原始内容/u)

  server.emit(inbound('mentioned', '41002', [{ type: 'at', data: { qq: account } }]))
  const mentioned = await until(() => find('mentioned'))
  assert.equal(mentioned.result.retained, true)
  const trigger = db.get('SELECT state,reason FROM room_triggers WHERE source_id=?', [mentioned.result.sourceId])
  assert.equal(trigger.state, 'suppressed')
  const voiceMention = await core.ingestGroupMessage({ ...captured.input, messageId: 'native-voice-name', voiceTranscript: '星期一' })
  assert.equal(voiceMention.retained, true)
  assert.equal(db.get('SELECT COUNT(*) n FROM room_triggers WHERE source_id=?', [voiceMention.sourceId]).n, 0)
  const voiceUnmentioned = await core.ingestGroupMessage({ ...omitted.input, messageId: 'voice-not-an-original-mention', voiceTranscript: '星期一' })
  assert.equal(voiceUnmentioned.retained, false)

  if (process.platform === 'win32') {
    server.emit(inbound('late', '41001', [], 'late.silk'))
    await until(() => release)
    bridge.applyAccess({ owner: '10001', extra: [], groups: ['41002'] })
    release()
    server.emit(inbound('barrier', '41002'))
    await until(() => find('barrier'))
    assert.equal(find('late'), undefined)
    assert.equal(db.get("SELECT COUNT(*) n FROM sources WHERE message_id LIKE '%late'").n, 0)
  }
  const media = { ...inbound('held-media', '41002'), message: [
    { type: 'at', data: { qq: account } }, { type: 'image', data: { file: 'held.png' } },
  ] }
  server.emit(media)
  await until(() => holdingCapture)
  bridge.applyAccess({ owner: '10001', extra: [], groups: [] })
  assert.equal(bridge.capabilities().groupIntake.reason, 'disabled')
  assert.equal(bridge.capabilities().groupIntake.observed, false)
  assert.equal(bridge.capabilities().inboundVoice.observed, false)
  releaseCapture.resolve()
  await until(() => find('held-media'))
  assert.equal(bridge.capabilities().inboundImage.observed, false)
  bridge.applyAccess({ owner: '10001', extra: [], groups: ['41002'] })
  bridge.applyRevoked({ private: ['10001'], groups: [] })
  assert.equal(bridge.capabilities().privateIntake.reason, 'disabled')
  assert.equal(bridge.capabilities().inboundQuote.effective, 'unknown')
  server.emit({ ...media, message_id: 'fresh-media', message: [
    { type: 'reply', data: { id: 'prior-message-123' } }, ...media.message,
  ] })
  await until(() => bridge.capabilities().inboundImage.observed)
  assert.equal(bridge.capabilities().inboundImage.observation.intake, 'group-capture')
  const retained = find('fresh-media').result.sourceId
  const details = JSON.parse(db.get('SELECT metadata FROM sources WHERE source_id=?', [retained]).metadata)
  assert.deepEqual(details.media, [{ type: 'image', count: 1 }, { type: 'reply', count: 1 }, { type: 'at', count: 1 }])
  assert.equal(bridge.capabilities().inboundQuote.effective, 'available')
  assert.equal(bridge.capabilities().inboundQuote.observation.intake, 'group-capture')
  assert.equal(bridge.capabilities().inboundMention.effective, 'available')
  assert.equal(bridge.capabilities().inboundImage.reason, 'metadata-only')
  bridge.applyBlocked({ private: [], groups: ['41002'] })
  assert.equal(bridge.capabilities().groupIntake.reason, 'disabled')
  assert.equal(bridge.capabilities().inboundImage.observed, false)
  assert.equal(bridge.capabilities().inboundQuote.reason, 'disabled')
  assert.equal(bridge.capabilities().inboundQuote.observed, false)
  assert.equal(bridge.capabilities().inboundMention.reason, 'disabled')
  bridge.applyRevoked({ private: [], groups: ['41002'] })
  assert.equal(bridge.capabilities().privateIntake.effective, 'available')
  assert.equal(bridge.capabilities().inboundQuote.effective, 'unknown')
  bridge.applyBlocked(null)
  assert.equal(bridge.capabilities().groupIntake.reason, 'disabled')
  bridge.applyRevoked(null)
  assert.equal(bridge.capabilities().groupIntake.effective, 'available')
  assert.equal(bridge.capabilities().groupIntake.observed, false)
  assert.equal(server.actions.some(action => /send_(private|group)_msg/.test(action.action)), false)
  console.log('QQ group voice development PASS: existing capture scope, authentic ASR, immutable replay and no voice-triggered group reply')
} finally {
  await bridge.stop()
  await server.close()
  await runtime.dispose()
  await local.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

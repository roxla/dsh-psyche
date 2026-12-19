import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createWindowsVoiceProvider } from '../packages/voice/dist/index.js'
import { createVoiceParticipant } from '../packages/voice/dist/plugin.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { createQqVoiceInput } from '../dist/lib/ecosystem-voice.js'
import { QqBridge } from '../dist/lib/qq-bridge.js'
import { oneBotFixture } from './helpers/proactive-onebot.mjs'

function inbound(messageId, file, user = 10001) {
  return { post_type: 'message', message_type: 'private', sub_type: 'friend', message_id: messageId, user_id: user,
    self_id: '39999', message: [{ type: 'record', data: { file, url: 'https://example.com/unneeded-media' } }] }
}

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = check()
    if (value) return value
    await delay(25)
  }
  assert.fail('Timed out waiting for private intake')
}

const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true })
const local = createWindowsVoiceProvider()
const inputs = []
const captured = []
let guardAvailable = true
let bindingPending = false
let bindingChecked = false
let audio
let lateReply
let afterWindowReply
const server = await oneBotFixture('accepted', '39999', { standard: true, handleAction(action, send) {
  if (action.action !== 'get_record') return false
  assert.equal(action.params.out_format, 'wav')
  assert.match(action.echo, /^qq-media-/u)
  if (action.params.file === 'stale.silk') {
    lateReply = () => send({ status: 'ok', retcode: 0, echo: action.echo, self_id: '39999', data: { base64: audio } })
  } else if (action.params.file === 'after-window.silk') {
    afterWindowReply = () => send({ status: 'ok', retcode: 0, echo: action.echo, data: { base64: audio } })
  } else if (action.params.file === 'wrong-account.silk') {
    send({ status: 'ok', retcode: 0, echo: action.echo, self_id: '89999', data: { base64: audio } })
  } else {
    assert.deepEqual(action.params, { file: 'speech.silk', out_format: 'wav' })
    send({ status: 'ok', retcode: 0, echo: action.echo, data: { base64: audio, file: 'unused-record.wav' } })
  }
  return true
} })
const bridge = new QqBridge({ enabled: true, connectionProvider: 'onebot11', expectedAccountId: '39999', wsUrl: server.wsUrl,
  accessToken: server.token, provider: 'fixture', model: 'fixture', singleConnection: true, allowFrom: { owner: '10001', extra: [] } }, {
  host: { on() { return () => {} }, agents: { get: () => ({ followup: message => inputs.push(message) }) } },
  adapter: { announce() {}, forget() {}, size: () => 0 }, logger: { info() {}, warn() {}, error() {} },
  isSessionBound: () => {
    if (bindingPending) bindingChecked = true
    return !bindingPending
  }, voiceInput: createQqVoiceInput(runtime),
  toolGuardAvailable: () => guardAvailable, captureEnabled: true,
  async ingestPrivateMessage(input, current) {
    assert.equal(current(), true)
    captured.push(input)
    return { sourceId: 'fixture', eventId: null, replayed: input.messageId.endsWith('90') }
  },
})
const textOf = messageId => {
  const message = inputs.find(item => item.id === `msg_qq_${messageId}` || item.id?.endsWith(`:${messageId}`))
  return message?.content[0]?.text
}
try {
  const voice = runtime.register(createVoiceParticipant())
  await runtime.authorize(voice.registrationId, 1)
  bridge.start()
  assert.ok(await bridge.transportWaitConnected(800))
  const readCount = () => server.actions.filter(item => item.action === 'get_record').length
  assert.equal(bridge.capabilities().inboundVoice.reason, 'metadata-only')
  guardAvailable = false
  server.emit({ ...inbound(90), message: [{ type: 'file', data: { file: 'existing.txt' } }] })
  await until(() => captured.length)
  assert.equal(bridge.capabilities().inboundFile.observed, false)
  assert.equal(bridge.capabilities().privateIntake.observed, false)
  server.emit({ ...inbound(89), message: '[CQ:reply,id=42][CQ:at,qq=10002][CQ:image,file=hidden.png]你好' })
  await until(() => captured.length === 2)
  assert.equal(captured[1].text, '@某人[图片]你好')
  assert.deepEqual(captured[1].media, [{ type: 'image', count: 1 }])
  assert.equal(bridge.capabilities().inboundImage.observed, false)
  assert.equal(bridge.capabilities().inboundMention.observed, false)
  assert.equal(bridge.capabilities().inboundQuote.observed, false)
  server.emit({ ...inbound(88), message: [
    { type: 'image', data: {} }, { type: 'file', data: { file: '  ' } },
    { type: 'face', data: { id: -1 } }, { type: 'record' },
  ] })
  await until(() => captured.length === 3)
  assert.equal(captured.at(-1).text, '[图片][文件][表情][语音]')
  for (const id of ['inboundImage', 'inboundFile', 'inboundEmoji', 'inboundVoice']) {
    assert.equal(bridge.capabilities()[id].observed, false)
  }
  server.emit({ ...inbound(87), message: [
    { type: 'reply', data: { id: 'prior-message-123' } }, { type: 'at', data: { qq: '12345678' } },
    { type: 'file', data: { file_id: 'sample-private-id' } }, { type: 'face', data: { id: 0 } },
  ] })
  await until(() => bridge.capabilities().inboundFile.observed)
  assert.equal(bridge.capabilities().inboundEmoji.observed, true)
  assert.equal(bridge.capabilities().inboundFile.reason, 'metadata-only')
  assert.doesNotMatch(JSON.stringify(captured.at(-1)), /sample-private-id|12345678|prior-message-123/)
  assert.deepEqual(captured.at(-1).media.slice(-2), [{ type: 'reply', count: 1 }, { type: 'at', count: 1 }])
  assert.equal(bridge.capabilities().inboundMention.observed, true)
  assert.equal(bridge.capabilities().inboundQuote.observed, true)
  server.emit({ ...inbound(91), message: [{ type: 'image', data: { file_id: 'inbound-private.png' } }] })
  await until(() => bridge.capabilities().inboundImage.observed)
  assert.equal(bridge.capabilities().inboundImage.reason, 'metadata-only')
  assert.equal(bridge.capabilities().inboundImage.observation.intake, 'private-capture')
  assert.equal(bridge.capabilities().image.effective, 'unavailable')
  assert.equal(textOf(91), undefined)
  assert.deepEqual(captured.at(-1).media, [{ type: 'image', count: 1 }])
  assert.doesNotMatch(JSON.stringify(captured.at(-1)), /inbound-private\.png/u)
  assert.equal(JSON.stringify(bridge.capabilities()).includes('inbound-private.png'), false)
  server.emit({ ...inbound(92), message: [
    ...Array.from({ length: 101 }, () => ({ type: 'image', data: { file_id: 'hidden' } })),
    ...['face', 'file', 'video', 'forward', 'dice', 'poke', 'json'].map(type => ({ type })),
    { type: 'reply', data: { id: 'prior' } },
    ...Array.from({ length: 100 }, () => ({ type: 'at', data: { qq: 'all' } })),
  ] })
  await until(() => captured.at(-1)?.text.includes('[骰子]'))
  const mixed = captured.at(-1).media
  assert.equal(mixed.length, 8)
  assert.deepEqual(mixed[0], { type: 'image', count: 99 })
  assert.deepEqual(mixed.slice(-2), [{ type: 'reply', count: 1 }, { type: 'at', count: 99 }])
  guardAvailable = true
  server.emit({ ...inbound(99), message: [{ type: 'text', data: { text: '看看' } },
    { type: 'reply', data: { id: 98989 } }, { type: 'at', data: { qq: 'all' } }] })
  await until(() => textOf(99))
  assert.deepEqual(inputs.at(-1).source.psyche.media, [{ type: 'reply', count: 1 }, { type: 'at', count: 1 }])
  server.emit(inbound(100, 'C:/not-an-opaque-id.wav'))
  assert.equal(await until(() => textOf(100)), '[语音]')
  assert.equal(bridge.capabilities().inboundVoice.observation.intake, 'private-session')
  assert.equal(readCount(), 0)

  if (process.platform === 'win32') {
    const recognizer = (await local.listRecognizers()).find(item => /^zh(?:-|$)/iu.test(item.culture))
    const speaker = (await local.list()).find(item => item.culture === recognizer?.culture)
    assert.ok(speaker)
    const sample = await local.synthesize({ text: '你好。今天是星期一。', voice: speaker.name })
    audio = sample.wave.toString('base64')

    server.emit(inbound(101, 'speech.silk', 10002))
    server.emit(inbound(102, 'speech.silk'))
    assert.match(await until(() => textOf(102)), /语音转写.*你好.*星期一/u)
    assert.equal(readCount(), 1)
    assert.equal(bridge.capabilities().inboundVoice.observation.evidence, 'voice-transcription')
    assert.equal(bridge.capabilities().inboundVoice.effective, 'available')
    assert.equal(bridge.capabilities().inboundVoice.observation.intake, 'private-session')

    server.emit(inbound(103, 'wrong-account.silk'))
    assert.equal(await until(() => textOf(103)), '[语音]')
    server.emit(inbound(104, 'stale.silk'))
    await until(() => lateReply)
    bridge.applyAccess({ owner: '10002', extra: [] })
    bridge.applyAccess({ owner: '10001', extra: [] })
    lateReply()
    server.emit(inbound(105, 'C:/not-an-opaque-id.wav'))
    assert.equal(await until(() => textOf(105)), '[语音]')
    assert.equal(textOf(104), undefined)

    server.emit(inbound(107, 'after-window.silk'))
    await until(() => afterWindowReply)
    guardAvailable = false
    afterWindowReply()
    const intake = await until(() => captured.find(item => item.messageId === '107' || item.messageId.endsWith(':107')))
    assert.equal(intake.accountId, '39999')
    assert.match(intake.text, /语音转写.*星期一/u)
    assert.equal(textOf(107), undefined)
    assert.equal(bridge.capabilities().inboundVoice.observation.intake, 'private-capture')
    guardAvailable = true

    bindingPending = true
    server.emit(inbound(108, 'speech.silk'))
    await until(() => bindingChecked)
    await voice.dispose()
    bindingPending = false
    assert.equal(await until(() => textOf(108)), '[语音]')
    assert.equal(bridge.capabilities().inboundVoice.observation.evidence, 'onebot-event')
    assert.equal(bridge.capabilities().inboundVoice.reason, 'metadata-only')
    server.emit(inbound(106, 'speech.silk'))
    assert.equal(await until(() => textOf(106)), '[语音]')
    assert.equal(readCount(), 5)
  }
  console.log('QQ inbound voice development PASS: eligible PCM, real Windows ASR, exact RPC and access fencing')
} finally {
  await bridge.stop()
  await server.close()
  await runtime.dispose()
  await local.close()
}

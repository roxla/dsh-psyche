import assert from 'node:assert/strict'
import { PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'
import { prepareSpeechWave } from '../packages/voice/dist/wave.js'
import { apply } from '../packages/voice/dist/plugin.js'
import { inspectPcmWave } from '../packages/voice/dist/index.js'
import { createLocalVoiceOutput, readEcosystemVoices, readVoiceCloneStatus, synthesizeEcosystemVoice } from '../dist/lib/ecosystem-voice.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'

for (const width of [1, 2, 3, 4]) {
  const wave = Buffer.alloc(56 + 80 * width)
  wave.write('RIFF')
  wave.writeUInt32LE(wave.length - 8, 4)
  wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20)
  wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(8000, 24)
  wave.writeUInt32LE(8000 * width, 28)
  wave.writeUInt16LE(width, 32)
  wave.writeUInt16LE(width * 8, 34)
  wave.write('JUNK', 36)
  wave.writeUInt32LE(4, 40)
  wave.write('meta', 44)
  wave.write('data', 48)
  wave.writeUInt32LE(80 * width, 52)
  if (width === 1) wave.fill(128, 56)
  assert.throws(() => prepareSpeechWave(wave), /SILENT_OUTPUT/)
  assert.equal(prepareSpeechWave(wave, true).silent, true)
  const scale = 2 ** (8 * width - 1)
  const center = width === 1 ? 128 : 0
  const read = i => width === 1 ? wave[56 + i] - center : wave.readIntLE(56 + i * width, width)
  if (width === 1) wave.set([0, 255, 148], 56)
  else {
    wave.writeIntLE(-scale, 56, width)
    wave.writeIntLE(scale - 1, 56 + width, width)
    wave.writeIntLE(20, 56 + width * 2, width)
  }
  assert.equal(prepareSpeechWave(wave).silent, false)
  assert.ok(read(0) < 0 && read(0) >= -Math.ceil(scale * 0.9))
  assert.ok(read(1) > 0 && read(1) <= Math.ceil(scale * 0.9))
  assert.equal(read(2), 20)
  assert.equal(wave.toString('ascii', 44, 48), 'meta')
}

// Older components omit issues. Only fixed setting names may cross the owner boundary.
async function cloneStatus(issues) {
  const participant = {
    list: () => [{ id: 'local', instanceId: 'voice', component: 'roxla.psyche-voice', peerFingerprint: null,
      status: 'active', capabilities: [{ ...PSYCHE_PROTOCOLS.media, available: true, operations: ['voice-clone-status'] }] }],
    invokePublic: async () => ({
      output: { provider: 'moss-tts-nano-onnx-cpu', ready: false, reason: 'not-configured', diagnostics: null,
        ...(issues === undefined ? {} : { issues }) },
      authorize() {},
    }),
  }
  return readVoiceCloneStatus(participant, 'local', 'voice')
}
assert.deepEqual((await cloneStatus()).issues, [])
assert.deepEqual((await cloneStatus(['PSYCHE_MOSS_MODELS'])).issues, ['PSYCHE_MOSS_MODELS'])
for (const invalid of [['C:/sensitive/path'], ['PSYCHE_MOSS_PYTHON', 'PSYCHE_MOSS_PYTHON'], 'python', [null]]) {
  await assert.rejects(cloneStatus(invalid), /ECOSYSTEM_VOICE_UNAVAILABLE/)
}

let mood = 'quiet'
const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true,
  personaPresence: () => ({ mood, activity: 'idle' }) })
let unload
apply({ psycheEcosystem: runtime.service, effect(setup) { unload = setup() } })
try {
  const candidate = runtime.list()[0]
  await assert.rejects(readEcosystemVoices(runtime, candidate.id, 'unapproved'), /VOICE_UNAVAILABLE/)
  await runtime.authorize(candidate.id, candidate.revision)
  const active = runtime.list()[0]
  if (process.platform === 'win32') {
    const { voices } = await readEcosystemVoices(runtime, active.id, active.instanceId)
    const voice = voices.find(item => item.culture === 'zh-CN')
    assert.ok(voice)
    await assert.rejects(synthesizeEcosystemVoice(runtime, active.id, active.instanceId, '', voice.name), /VOICE_INVALID_REQUEST/)
    const preview = await synthesizeEcosystemVoice(runtime, active.id, active.instanceId, '试听测试：检查本机返回的音频。', voice.name)
    assert.deepEqual(preview.voice, voice)
    const speech = createLocalVoiceOutput(runtime)
    const phrase = '今天下午我们一起去花园走走，看看新开的花。'
    assert.deepEqual(runtime.dailySpeechExpression(phrase), { rate: -1, volume: 88 })
    const speak = async () => inspectPcmWave(Buffer.from(
      await speech.synthesize(speech.instance(), phrase, new AbortController().signal), 'base64')).durationMs
    const quiet = await speak()
    mood = 'bright'
    assert.deepEqual(runtime.dailySpeechExpression(phrase), { rate: 1, volume: 100 })
    const bright = await speak()
    assert.ok(quiet > bright, JSON.stringify({ quiet, bright }))
    console.log('Windows speech duration (ms)', { quiet, bright })
    assert.equal(runtime.dailySpeechExpression('检查接口参数和 npm 日志。'), undefined)
    mood = null
    assert.equal(runtime.dailySpeechExpression(phrase), undefined)
    await assert.rejects(synthesizeEcosystemVoice(runtime, active.id, active.instanceId,
      phrase, voice.name, undefined, { rate: 9, volume: 105 }), /VOICE_INVALID_REQUEST/)
    assert.equal(inspectPcmWave(Buffer.from(preview.wave, 'base64')).durationMs, preview.durationMs)
  } else {
    assert.equal(active.capabilities[0].available, false)
  }

  let request
  const status = PSYCHE_PROTOCOLS.state
  const consumer = runtime.service.register({ manifest: {
    $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
    manifestVersion: '0.15', id: 'fixture.voice-consumer', name: 'Fixture voice consumer', version: '0.0.1',
    facets: { host: { entry: 'dist/plugin.js', apiVersion: 'v1alpha1' } },
    permissions: [{ name: 'capability.public', scope: 'public' }], requires: { contracts: [PSYCHE_PROTOCOLS.media] },
    contributes: { 'x-psyche.capabilities': [{ ...status, id: 'fixture.voice-consumer.state', name: 'state', spec: { operations: ['get'] } }] },
  }, activate(context) { request = context.requestPublic; return { invoke: () => null } } })
  if (process.platform === 'win32') {
    // 2026-12-17 GPT 第 1/8 轮：15fe0e4 把 Owner-only 语音操作的拒绝提前到依赖协商；原断言
    // （authorize 成功后再 requestPublic 被 ECOSYSTEM_PERMISSION_DENIED 拒绝）已过期。
    // 仅存在 Owner-only voice provider 时，requires media 的不可信参与者不能绑定；失败不得激活/产生副作用。
    await assert.rejects(runtime.authorize(consumer.registrationId, 1), /ECOSYSTEM_DEPENDENCY_UNAVAILABLE/)
    assert.equal(request, undefined)
    // 独立断言：提供非 Owner 媒体操作后参与者可以绑定，但直接请求 Owner-only 语音操作仍必须被拒。
    const helper = runtime.service.register({ manifest: {
      $schema: 'https://example.invalid/dsh-plugin-0.15.schema.json', manifestVersion: '0.15',
      id: 'fixture.media-helper', name: 'Fixture media helper', version: '0.0.1',
      facets: { host: { entry: 'dist/plugin.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }],
      contributes: { 'x-psyche.capabilities': [{ ...PSYCHE_PROTOCOLS.media, id: 'fixture.media-helper.media', name: 'media', spec: { operations: ['normalize-subtitles'] } }] },
    }, activate() { return { invoke: () => null } } })
    await runtime.authorize(helper.registrationId, 1)
    await runtime.authorize(consumer.registrationId, 1)
    await assert.rejects(request(PSYCHE_PROTOCOLS.media, 'voice-list', null), /ECOSYSTEM_PERMISSION_DENIED/)
  }
  await unload()
  assert.equal(runtime.list().some(item => item.id === active.id), false)
  await assert.rejects(readEcosystemVoices(runtime, active.id, active.instanceId), /VOICE_UNAVAILABLE/)
  console.log('Voice preview development PASS: independent plugin activation, authorized WAV, public request denial, unload')
} finally { await runtime.dispose() }

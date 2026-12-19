import assert from 'node:assert/strict'
import { defineParticipant, PSYCHE_PROTOCOLS } from '../packages/sdk/dist/index.js'
import { createVoiceParticipant } from '../packages/voice/dist/plugin.js'
import { inspectPcmWave } from '../packages/voice/dist/index.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'

const media = PSYCHE_PROTOCOLS.media
const operation = 'voice-transcribe'
const base = { version: '1.0.0', entry: 'dist/index.js' }
const pcm = Buffer.alloc(204)
pcm.write('RIFF')
pcm.writeUInt32LE(pcm.length - 8, 4)
pcm.write('WAVEfmt ', 8)
pcm.writeUInt32LE(16, 16)
pcm.writeUInt16LE(1, 20)
pcm.writeUInt16LE(1, 22)
pcm.writeUInt32LE(8000, 24)
pcm.writeUInt32LE(16000, 28)
pcm.writeUInt16LE(2, 32)
pcm.writeUInt16LE(16, 34)
pcm.write('data', 36)
pcm.writeUInt32LE(pcm.length - 44, 40)
const input = { wave: pcm.toString('base64') }

for (const revoked of ['consumer', 'provider']) {
  const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true })
  const item = id => runtime.list().find(row => row.id === id)
  const register = spec => runtime.service.register(defineParticipant({ ...base, ...spec })).registrationId
  const started = Promise.withResolvers()
  const blocked = Promise.withResolvers()
  let context
  let calls = 0
  const provider = allow => register({
    id: allow ? 'example.provider' : 'example.unapproved', name: 'Speech',
    voice: allow ? { provide: [operation] } : undefined,
    operations: { media: [operation, 'voice-list', 'voice-private'] },
    activate: () => ({ media: {
      [operation]: async call => {
        assert.deepEqual(call.input, input)
        if (++calls === 2) { started.resolve(); await blocked.promise }
        return { text: '测试转写' }
      },
      'voice-list': () => null, 'voice-private': () => null,
    } }),
  })
  const consumer = allow => register({
    id: allow ? 'example.reader' : 'example.denied', name: 'Recorder',
    voice: allow ? { use: [operation] } : undefined,
    requires: [{ domain: 'media', operations: [operation] }],
    operations: { state: ['report'] },
    activate(ctx) { context = ctx; return { state: { report: () => null } } },
  })
  try {
    const a = provider(false)
    await runtime.authorize(a, 1)
    assert.deepEqual(item(a).capabilities[0].dependencyOperations, [])
    const reader = consumer(true)
    await assert.rejects(runtime.authorize(reader, 1), /DEPENDENCY_UNAVAILABLE/)
    const speech = provider(true)
    await runtime.authorize(speech, 1)
    assert.deepEqual(item(speech).capabilities[0].dependencyOperations, [operation])
    await assert.rejects(runtime.authorize(consumer(false), 1), /DEPENDENCY_UNAVAILABLE/)
    await runtime.authorize(reader, 1)
    assert.deepEqual(context.discoverPublic()[0].operations, [operation])
    await assert.rejects(context.requestPublic(media, 'voice-list', null), /PERMISSION_DENIED/)
    await assert.rejects(context.requestPublic(media, operation, { ...input, path: 'private' }), /INVALID_REQUEST/)
    assert.equal(calls, 0)
    assert.deepEqual(await context.requestPublic(media, operation, input), { text: '测试转写' })
    const late = assert.rejects(context.requestPublic(media, operation, input), /CANCELLED|EXPIRED/)
    await started.promise
    const id = revoked === 'consumer' ? reader : speech
    const stopping = runtime.revoke(id, item(id).revision)
    blocked.resolve()
    await Promise.all([late, stopping])
    await assert.rejects(context.requestPublic(media, operation, input), /EXPIRED|CANCELLED/)
    assert.equal(calls, 2)
  } finally {
    blocked.resolve()
    await runtime.dispose()
  }
}
if (process.platform === 'win32') {
  const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true })
  try {
    const local = runtime.service.register(createVoiceParticipant())
    const operations = ['voice-synthesize', 'voice-transcribe']
    let voice
    const reader = runtime.service.register(defineParticipant({
      ...base, id: 'example.speaker', name: 'Speaker', voice: { use: operations },
      requires: [{ domain: 'media', operations }], operations: { state: ['report'] },
      activate(ctx) { voice = ctx; return { state: { report: () => null } } },
    }))
    await assert.rejects(runtime.authorize(reader.registrationId, 1), /DEPENDENCY_UNAVAILABLE/)
    await runtime.authorize(local.registrationId, 1)
    await runtime.authorize(reader.registrationId, 1)
    assert.deepEqual(voice.discoverPublic()[0].operations, operations)
    const audio = await voice.requestPublic(media, 'voice-synthesize', { text: '今天天气很好。' })
    assert.deepEqual(Object.keys(audio), ['wave'])
    assert.ok(inspectPcmWave(Buffer.from(audio.wave, 'base64')).durationMs > 0)
    const transcript = await voice.requestPublic(media, 'voice-transcribe', audio)
    assert.deepEqual(Object.keys(transcript), ['text'])
    assert.ok(transcript.text.length)
    await assert.rejects(voice.requestPublic(media, 'clone-voice-preview', null), /PERMISSION_DENIED/)
  } finally { await runtime.dispose() }
}
console.log('Voice media permissions passed for negotiation, invocation, both revocations and late results')

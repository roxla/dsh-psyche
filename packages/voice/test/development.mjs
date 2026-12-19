import assert from 'node:assert/strict'
import { createWindowsVoiceProvider, inspectPcmWave, MAX_SPEECH_CHARACTERS } from '../dist/index.js'

const provider = createWindowsVoiceProvider()
try {
  assert.throws(() => inspectPcmWave(Buffer.alloc(44)), /INVALID_PCM_WAVE/)
  await assert.rejects(provider.synthesize({ text: '字'.repeat(MAX_SPEECH_CHARACTERS + 1) }), /INVALID_INPUT/)
  await assert.rejects(provider.list(AbortSignal.abort()), /VOICE_CANCELLED/)
  if (process.platform !== 'win32') {
    await assert.rejects(provider.list(), /ENGINE_UNAVAILABLE/)
    console.log('Voice development PASS: input validation and unsupported platform readback')
  } else {
    const listStarted = performance.now()
    const selection = await provider.list()
    const listMs = Math.round(performance.now() - listStarted)
    const voice = selection.find(entry => entry.culture.toLowerCase().startsWith('zh'))
    assert.ok(voice, 'The development Windows profile must contain a Chinese system voice')
    await assert.rejects(provider.synthesize({ text: '测试', voice: 'psyche-fixture-missing-voice' }), /VOICE_NOT_INSTALLED/)
    const started = performance.now()
    const pending = provider.synthesize({ text: '你好，这是心灵的本机语音合成验证。', voice: voice.name })
    await assert.rejects(provider.list(), /VOICE_BUSY/)
    const spoken = await pending
    const synthesisMs = Math.round(performance.now() - started)
    assert.deepEqual(spoken.voice, voice)
    assert.deepEqual(inspectPcmWave(spoken.wave), spoken.format)
    assert.ok(spoken.format.durationMs > 800)
    assert.ok(spoken.wave.subarray(1024).some(byte => byte !== 0))
    const broken = Buffer.from(spoken.wave)
    broken.writeUInt32LE(0, 4)
    assert.throws(() => inspectPcmWave(broken), /INVALID_PCM_WAVE/)

    const cancel = new AbortController()
    const cancelled = provider.synthesize({ text: '这一段测试取消语音合成。'.repeat(10), voice: voice.name }, cancel.signal)
    cancel.abort()
    await assert.rejects(cancelled, /VOICE_CANCELLED/)
    assert.ok((await provider.list()).some(entry => entry.name === voice.name))
    console.log(JSON.stringify({ status: 'VOICE_WINDOWS_DEVELOPMENT_PASS', voice: voice.name,
      format: spoken.format, bytes: spoken.wave.length, listMs, synthesisMs,
      realtimeFactor: +(synthesisMs / spoken.format.durationMs).toFixed(3) }))
  }
} finally { await provider.close() }
await assert.rejects(provider.list(), /VOICE_CANCELLED/)

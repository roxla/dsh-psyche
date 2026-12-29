import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VoiceProfiles } from '../dist/lib/voice-profile.js'
import { createLocalVoiceOutput, speechSegments } from '../dist/lib/ecosystem-voice.js'
import { PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'

const directory = mkdtempSync(join(tmpdir(), 'daily-voice-'))
const file = join(directory, 'voice-profile.json')
const sample = join(directory, 'ref.wav')
const bytes = Buffer.alloc(128, 12)
const coordinate = { id: 'local', instanceId: 'generation-1' }
const item = { ...coordinate, peerFingerprint: null, component: 'roxla.psyche-voice', status: 'active',
  revision: 1, capabilities: [{ ...PSYCHE_PROTOCOLS.media, available: true,
    operations: ['voice-list', 'synthesize-preview', 'clone-voice-preview'] }] }
const started = Promise.withResolvers()
const finish = Promise.withResolvers()
const runtime = {
  list: () => [item],
  mediaLifetime: () => owner.signal,
  async invokePublic(id, instance, protocol, op, input, signal) {
    assert.equal(op, 'clone-voice-preview')
    assert.equal(input.wave, bytes.toString('base64'))
    started.resolve(signal)
    await finish.promise
    signal.throwIfAborted()
    throw new Error('expected cancellation')
  },
}
const owner = { id: 'owner', signal: new AbortController().signal }
let identity = 'locked'
const profiles = new VoiceProfiles(runtime, file, () => identity, undefined, () => owner.id)
try {
  writeFileSync(sample, bytes)
  writeFileSync(file, JSON.stringify({ revision: 'original', identity, ownerId: owner.id, state: 'enabled',
    reference: { file: sample, label: 'test.wav', digest: createHash('sha256').update(bytes).digest('hex'), durationMs: 1200 } }))
  const output = createLocalVoiceOutput(runtime, profiles)
  const original = output.instance()
  assert.ok(original)
  assert.equal(profiles.daily(coordinate), null)
  const profile = profiles.change(owner, coordinate, 'original', 'use-daily')
  assert.equal(profile.dailyCurrent, true)
  const key = output.instance()
  assert.ok(key && key !== original)
  assert.equal(output.limit(), 24)
  const pinned = readFileSync(file, 'utf8')
  const saved = JSON.parse(pinned)
  assert.match(saved.modelBinding, /^moss-tts-nano-onnx-cpu\/[a-f0-9]{64}\/[a-f0-9]{64}$/)
  for (const modelBinding of [undefined, 'different']) {
    writeFileSync(file, JSON.stringify({ ...saved, modelBinding }))
    assert.equal(output.instance(), null)
    assert.equal(profiles.view(owner, coordinate).dailyCurrent, false)
    assert.equal(profiles.view(owner, coordinate).modelChanged, true)
  }
  writeFileSync(file, pinned)
  identity = 'different'
  assert.equal(output.instance(), null)
  identity = 'locked'
  item.instanceId = 'generation-2'
  assert.equal(output.instance(), null)
  item.instanceId = coordinate.instanceId
  writeFileSync(sample, Buffer.alloc(128, 13))
  await assert.rejects(output.synthesize(key, '样本已变更', owner.signal), /FILE_CHANGED/)
  writeFileSync(sample, bytes)
  // A provider can change configuration without changing its instance.
  let lease = new AbortController()
  let revision = 4
  const rotate = () => {
    revision++
    lease.abort()
    lease = new AbortController()
  }
  const checked = { durationMs: 1200, bitsPerSample: 16, channels: 1, sampleRate: 24000 }
  let checks = 0
  let selectedSignal
  let picker = async signal => { selectedSignal = signal; return sample }
  const changing = {
    list: () => [{ ...item, revision, capabilities: [{ ...item.capabilities[0],
      operations: [...item.capabilities[0].operations, 'voice-reference-check'] }] }],
    mediaLifetime(id, instanceId, expected) {
      assert.equal(expected, revision)
      return lease.signal
    },
    async invokePublic(id, instanceId, protocol, operation, input, signal, prepare, emit) {
      if (operation === 'voice-reference-check') {
        checks++
        return { output: checked, authorize() {} }
      }
      assert.equal(operation, 'clone-voice-preview')
      if (emit) await emit(Buffer.alloc(50), 0, new AbortController().signal)
      signal.throwIfAborted()
      throw Error('unexpected completion')
    },
  }
  const sessions = new VoiceProfiles(changing, file, () => identity, signal => picker(signal), () => owner.id)
  const current = () => ({ ...coordinate, voiceRevision: revision })
  const stale = { ...coordinate, voiceRevision: revision - 1 }
  try {
    assert.throws(() => sessions.start(owner, stale), /VOICE_UNAVAILABLE/)
    assert.throws(() => sessions.change(owner, stale, profile.revision, 'use-daily'), /VOICE_UNAVAILABLE/)
    await assert.rejects(sessions.preview(owner, stale, profile.revision, '旧服务'), /VOICE_UNAVAILABLE/)
    assert.equal(readFileSync(file, 'utf8'), pinned)
    const token = sessions.start(owner, coordinate).token
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(sessions.poll(owner, token).state, 'selected')
    rotate()
    assert.equal(selectedSignal.aborted, true)
    assert.throws(() => sessions.poll(owner, token), /SELECTION_EXPIRED/)
    assert.throws(() => sessions.save(owner, current(), { token, revision: profile.revision, referenceAuthorized: true }), /SELECTION_EXPIRED/)
    const pendingPick = Promise.withResolvers()
    picker = async () => pendingPick.promise
    const pendingToken = sessions.start(owner, current()).token
    rotate()
    pendingPick.resolve(sample)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(checks, 1)
    assert.throws(() => sessions.poll(owner, pendingToken), /SELECTION_EXPIRED/)
    const daily = sessions.daily(coordinate)
    const frame = Promise.withResolvers()
    const released = Promise.withResolvers()
    const playback = assert.rejects(daily.synthesize('播放中切换', owner.signal, async (wave, index, signal) => {
      frame.resolve(signal)
      await released.promise
    }), /TASK_CANCELLED|abort/i)
    const playing = await frame.promise
    rotate()
    assert.equal(playing.aborted, true)
    assert.equal(daily.signal.aborted, true)
    released.resolve()
    await playback
    await assert.rejects(daily.synthesize('迟到请求', owner.signal), /TASK_CANCELLED/)
    assert.equal(sessions.change(owner, stale, profile.revision, 'revoke').state, 'revoked')
  } finally {
    await sessions.dispose()
    writeFileSync(file, pinned)
  }
  const delayed = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const probe = new VoiceProfiles({...runtime, async invokePublic(id, instance, protocol, op, input, signal) {
    entered.resolve(signal)
    await delayed.promise
    signal.throwIfAborted()
    throw Error('unexpected completion')
  }}, file, () => identity, undefined, () => owner.id)
  const preview = id => probe.preview(owner,coordinate,profile.revision,'测试',id)
  assert.equal(probe.stop(owner,coordinate,'first'),false)
  await assert.rejects(preview('first'),/TASK_CANCELLED/)
  await assert.rejects(preview(''),/INVALID_REQUEST/)
  const pending = assert.rejects(preview('second'),/abort/i)
  const active = await entered.promise
  assert.equal(probe.stop(owner,coordinate,'first'),false)
  assert.equal(probe.stop(owner,coordinate),false)
  assert.equal(probe.stop({...owner,id:'other'},coordinate,'second'),false)
  assert.equal(probe.stop(owner,{...coordinate,instanceId:'other'},'second'),false)
  assert.equal(active.aborted,false)
  assert.equal(probe.stop(owner,coordinate,'second'),true)
  assert.equal(active.aborted,true)
  delayed.resolve()
  await pending
  await assert.rejects(preview('second'),/TASK_CANCELLED/)
  await probe.dispose()
  const result = assert.rejects(output.synthesize(key, '测试', owner.signal), /abort/i)
  const signal = await started.promise
  profiles.change(owner, coordinate, profile.revision, 'preview-only')
  assert.ok(signal.aborted)
  finish.resolve()
  await result
  assert.equal(output.instance(), original)
  await assert.rejects(output.synthesize(key, '迟到', owner.signal), /UNAVAILABLE/)
  for (const limit of [24, 72, 200, 320]) {
    const text = '今天讨论音频，明天检查版本。一起测试 Psyche 语音 🎶。'.repeat(50)
    const chunks = speechSegments(text, limit)
    assert.ok(chunks.every(part => [...part].length <= limit))
    assert.equal(chunks.join('').replace(/\s/gu, ''), text.replace(/\s/gu, ''))
  }
  console.log('Daily profile generation, old profile, late cancellation, file change and mixed-language segmentation passed')
} finally {
  finish.resolve()
  await profiles.dispose()
  rmSync(directory, { recursive: true, force: true })
}

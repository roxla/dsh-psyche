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

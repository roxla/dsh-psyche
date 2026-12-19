import assert from 'node:assert/strict'
import { VoicePlayback } from '../dist/lib/voice-playback.js'

import { incrementalSpeechSegments, speechPrefix, speechSegments } from '../dist/lib/ecosystem-voice.js'

const original = '这段回复可以先朗读。后半段还在生成，包含 emoji 🌳 和 3.14 个单位。One line. Next line!'
for (const limit of [8, 24, 200]) {
  let spoken = []
  for (let n = 1; n <= original.length; n++) {
    const ready = incrementalSpeechSegments(original.slice(0, n), limit, false)
    assert.deepEqual(ready.slice(0, spoken.length), spoken)
    assert.equal(speechPrefix(ready, spoken.length), speechPrefix(spoken, spoken.length))
    assert.ok(ready.every(segment => [...segment].length <= limit && segment.isWellFormed()))
    spoken = ready
  }
  const final = incrementalSpeechSegments(original, limit, true)
  assert.deepEqual(final.slice(0, spoken.length), spoken)
  assert.equal(final.join('').replaceAll(' ', ''), original.replaceAll(' ', ''))
}
assert.deepEqual(incrementalSpeechSegments('还没说完', 24, false), [])
assert.deepEqual(incrementalSpeechSegments('还没说完', 24, true), ['还没说完'])

for (const word of ['v29.440', '3.14159', 'readFileSync', 'node.js', 'UTF-8']) {
  const text = '中'.repeat(19) + word + '的内容。'
  const ready = speechSegments(text, 24)
  assert.ok(ready.some(part => part.includes(word)), word)
  let prior = []
  for (let n = 1; n <= text.length; n++) {
    const parts = incrementalSpeechSegments(text.slice(0, n), 24, n === text.length)
    assert.deepEqual(parts.slice(0, prior.length), prior)
    prior = parts
  }
  assert.equal(prior.join(''), text)
  assert.ok(prior.some(part => part.includes(word)), word)
}
const longIdentifier = 'q'.repeat(120)
assert.deepEqual(incrementalSpeechSegments(longIdentifier, 24, true), Array(5).fill('q'.repeat(24)))

const owner = new AbortController()
const stop = new AbortController()
let released = 0
const queue = new VoicePlayback(stop, owner.signal, () => released++)
const frames = []
const signal = new AbortController().signal
const production = queue.produce(async emit => {
  for (const frame of [0, 1]) {
    frames.push(frame)
    await emit(Buffer.from('audio' + frame), frame, signal)
  }
  return 'full'
})
const one = queue.pull(0)
await assert.rejects(queue.pull(0), /INVALID_REQUEST/)
assert.equal((await one).wave, Buffer.from('audio0').toString('base64'))
await assert.rejects(queue.pull(0), /INVALID_REQUEST/)
await assert.rejects(queue.pull(2), /INVALID_REQUEST/)
assert.deepEqual(frames, [0])
assert.equal((await queue.pull(1)).frame, 1)
assert.deepEqual(frames, [0, 1])
assert.deepEqual(await queue.pull(2), { frame: 2, done: true })
await production
await assert.rejects(queue.pull(3), /INVALID_REQUEST/)
stop.abort()
assert.equal(released, 1)
await assert.rejects(queue.pull(3), /INVALID_REQUEST/)

for (const revoke of ['profile', 'owner', 'user']) {
  const owner = new AbortController()
  const stop = new AbortController()
  const profile = new AbortController()
  let closed = 0
  const queue = new VoicePlayback(stop, owner.signal, () => closed++)
  const task = queue.produce(async emit => {
    await emit(Buffer.from('partial'), 0, profile.signal)
    throw new Error('stale')
  })
  assert.equal((await queue.pull(0)).done, false)
  ;({ profile, owner, user: stop })[revoke].abort()
  await task
  await assert.rejects(queue.pull(1))
  assert.equal(closed, 1)
}
const fallback = new VoicePlayback(new AbortController(), owner.signal, () => {})
await fallback.produce(async () => 'whole')
await assert.rejects(fallback.produce(async () => 'duplicate'), /INVALID_REQUEST/)
assert.deepEqual(await fallback.pull(0), { frame: 0, done: true, wave: 'whole' })
await assert.rejects(fallback.pull(1), /INVALID_REQUEST/)
owner.abort()
const closed = new VoicePlayback(new AbortController(), owner.signal, () => {})
let dispatched = false
await closed.produce(async () => {dispatched = true; return 'late'})
assert.equal(dispatched,false)
console.log('Voice playback PASS: ordered pulls, backpressure, full fallback and cancellation')

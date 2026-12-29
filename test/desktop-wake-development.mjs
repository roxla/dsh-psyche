import assert from 'node:assert/strict'
import { CompactionContinuity } from '../dist/lib/compaction-continuity.js'
import { activeContinuity, continuitySection, retiredContext } from '../dist/lib/continuity-surface.js'

const host = new CompactionContinuity()
const identity = {}
const session = 'private-session'
const turn = 'turn@9'
const input = section => ({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: section }] })
const usable = (grant, section = grant.section) => activeContinuity([input(section)], grant) !== null
const get = () => host.desktopWake(session, identity, turn)
const emit = (type, seq, data, extra) => host.observe(session, identity, { type, seq, data, ...extra }, () => null, turn)
const start = seq => emit('compaction/start', seq, { compactionId: 'private-id-' + seq, turn: 7 })
const finish = seq => {
  const compactionId = 'private-id-' + seq
  emit('compaction/summary', seq + 1, { compactionId, shadowedRange: { start: 1, end: 4 }, shadowedSeqs: [1, 4] })
  emit('user/message', seq + 2, {}, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 }, sourceEventSeqs: [seq, seq + 1, 1, 4] })
  assert.equal(emit('compaction/end', seq + 3, { compactionId, turn: 7 }), true)
}
const originalClock = Date.now
let now = originalClock()
try {
  Date.now = () => now
  const first = get()
  assert.ok(usable(first))
  assert.equal(get().section, first.section)
  host.observe('another', {}, { type: 'compaction/start', seq: 10, data: { compactionId: 'other', turn: 7 } }, () => null)
  assert.ok(usable(first))
  start(10)
  assert.equal(usable(first), false, 'a new start invalidates the initial desktop card')
  finish(10)
  const a = get()
  const plain = host.hint(session, identity, null, turn)
  assert.match(plain, /2 个上下文节点/u)
  assert.ok(usable(a))
  assert.equal(get().section, a.section)
  assert.doesNotMatch(a.section, /private-id|private-session/)
  start(10)
  assert.ok(usable(a), 'duplicate event')
  start(20)
  assert.equal(usable(a), false)
  finish(20)
  const b = get()
  assert.equal(host.hint(session, identity, null, turn), plain)
  assert.equal(usable(a), false)
  assert.equal(usable(b, a.section), false, 'old input must not borrow the new grant when wording is identical')
  assert.equal(usable(b, continuitySection(plain)), false)
  assert.ok(usable(b))
  assert.equal(activeContinuity([input(b.section), input(b.section)], b), null)
  const retired = retiredContext(input('before' + a.section + continuitySection('legacy') + 'after'))
  assert.equal(retired.content[0].text, 'beforeafter')
  assert.equal(retiredContext({ ...input(a.section), source: { kind: 'user' } }), null)
  assert.equal(usable(b, b.section.replace('节点', '资料')), false)
  now += 3600000
  assert.equal(usable(b), false, 'expiry cannot fall back to the initial card')
  start(30)
  finish(30)
  const c = get()
  assert.ok(usable(c))
  emit('turn/end', 34, { turn: 7 })
  assert.equal(usable(c), false)
  host.clear()
  const cleared = get()
  assert.ok(usable(cleared))
  host.clear()
  const renewed = get()
  assert.equal(usable(cleared), false)
  assert.equal(usable(renewed, cleared.section), false)
  assert.ok(usable(renewed))
  assert.equal(host.desktopWake(session, identity, null), null)
  console.log('Desktop wake PASS: exact replacement, new start, duplicate, expiry, turn end, clear, old-format cleanup and user isolation')
} finally {
  Date.now = originalClock
}

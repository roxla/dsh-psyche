import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, bindSession, ensureProject, openDatabase, readCheckpointRevision, saveCheckpoint } from 'dsh-psyche-core'
import { CompactionContinuity } from '../dist/lib/compaction-continuity.js'
import { createCompactionProofStore } from '../dist/lib/compaction-proof-store.js'
import { activeContinuity, continuitySection } from '../dist/lib/continuity-surface.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-wake-journal-'))
const file = join(dir, 'synthetic.sqlite')
let { db } = await openDatabase({ file })
const point = { projectId: 'prj_journal', bindingId: 'bdg_journal', generation: 'rev-1', revision: 1 }
const id = 'fixture-session'
const events = new Map()
const reads = new Map()
let through = 0
const session = { id, eventAt(seq) {
  reads.set(seq, (reads.get(seq) ?? 0) + 1)
  return events.get(seq)
} }
const store = () => createCompactionProofStore(() => db, () => 'a'.repeat(64), () => ({ session, through }))
const wake = (seq = 9) => new CompactionContinuity(store()).projectWake(id, point, 'turn@' + seq)
const reopen = async () => {
  db.close()
  ;({ db } = await openDatabase({ file }))
}
const record = e => {
  events.set(e.seq, e)
  through = Math.max(through, e.seq)
}
const compact = (seq, turn, refs) => {
  const tracker = new CompactionContinuity(store())
  const push = e => {
    record(e)
    return tracker.observe(id, session, e, () => point, turn === null ? null : 'turn@9')
  }
  const data = { compactionId: 'fixture', turn }
  push({ type: 'compaction/start', seq, data })
  push({ type: 'request/header', seq: seq + 1 })
  push({ type: 'compaction/summary', seq: seq + 2, data: { ...data,
    shadowedRange: { start: refs[0], end: refs.at(-1) }, shadowedSeqs: refs,
    get summary() { throw Error('summary body accessed') } } })
  push({ type: 'user/message', seq: seq + 3, surfaceOp: { op: 'replace', startSeq: refs[0], endSeq: refs.at(-1) },
    sourceEventSeqs: [seq, seq + 2, ...refs], get data() { throw Error('message body accessed') } })
  assert.equal(push({ type: 'compaction/end', seq: seq + 4, data }), true)
}
const claim = () => db.get('SELECT wake_start_seq AS wake, consumed_at AS retired FROM project_compaction_receipts')
const refs = [8, 2, 6, 4]
try {
  ensureProject(db, { projectId: point.projectId, canonicalName: 'Journal fixture' })
  bindSession(db, { bindingId: point.bindingId, projectId: point.projectId,
    grantGeneration: point.generation, platform: 'desktop', sessionRef: id })
  const captured = await new Core({ db, dataDir: dir }).capture({
    platform: 'desktop', channel: 'desktop', sessionRef: id, origin: 'user', text: 'Local test' })
  const saved = saveCheckpoint(db, { projectId: point.projectId, bindingId: point.bindingId, mode: 'manual',
    requestId: 'journal', fromSeq: 1, toSeq: 1, algorithmVersion: 'manual-v1',
    digest: { bodyJson: '{}', sourceIds: [captured.sourceId] }, revision: { currentGoal: 'Continue test', generator: 'manual' } })
  point.checkpointId = saved.checkpointId
  record({ type: 'turn/start', seq: 9, data: { turn: 3 } })
  compact(20, 3, refs)
  const original = wake()
  assert.match(original.text, /4 个上下文节点/)
  const section = continuitySection(original.text, original.stamp)
  const valid = () => activeContinuity([{ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: section }] }],
    { section, current: () => wake()?.stamp === original.stamp }) !== null
  assert.ok(valid())
  await reopen()
  const header = events.get(21)
  const summary = events.get(22)
  const replacement = events.get(23)
  const change = (list, range = { start: list[0], end: list.at(-1) }) => {
    events.set(22, { ...summary, data: { compactionId: 'fixture', turn: 3, shadowedRange: range, shadowedSeqs: list } })
    events.set(23, { type: 'user/message', seq: 23, surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
      sourceEventSeqs: [20, 22, ...list] })
  }
  const restore = () => { events.set(21, header); events.set(22, summary); events.set(23, replacement) }
  for (const [name, alter] of [
    ['interrupted turn', () => events.set(21, { type: 'turn/end', seq: 21, data: { turn: 3 } })],
    ['competing summary', () => events.set(21, { ...summary, seq: 21 })],
    ['wrong owner', () => { change(refs); events.get(22).data.turn = 4 }],
    ['future reference', () => change([8, 2, 20, 4])],
    ['missing summary', () => events.delete(22)],
    ['missing replacement', () => events.delete(23)],
    ['wrong summary reference', () => { change(refs); events.get(23).sourceEventSeqs[1] = 21 }],
    ['different compaction', () => { change(refs); events.get(22).data.compactionId = 'another' }],
    ['different bounds', () => change([8, 1, 6, 4])],
    ['different count', () => change([8, 2, 4])],
    ['duplicate references', () => change([8, 2, 2, 4])],
    ['wrong replace operation', () => { change(refs); events.get(23).surfaceOp.op = 'append' }],
    ['wrong surface order', () => { change(refs); events.get(23).sourceEventSeqs = [20, 22, 8, 6, 2, 4] }],
  ]) {
    alter()
    assert.equal(valid(), false, name + ' accepted a stale grant after reopen')
    assert.equal(wake(), null, name)
    assert.equal(claim().retired, null)
    restore()
    assert.ok(valid(), name + ' damaged the original receipt')
  }
  change([8, 6, 2, 4])
  assert.equal(valid(), false, 'old frame cannot match another internally consistent reference order')
  restore()
  assert.ok(valid())
  assert.equal(readCheckpointRevision(db, point).projectId, point.projectId)
  const row = db.get('SELECT * FROM project_compaction_receipts')
  assert.equal(row.shadow_first, 2)
  assert.equal(row.shadow_last, 8)
  assert.equal(row.shadow_count, 4)

  compact(30, null, refs)
  const committed = events.get(33)
  events.delete(33)
  record({ type: 'turn/start', seq: 35, data: { turn: 4 } })
  await reopen()
  store().turn(id, 'turn/start', 35, 4)
  assert.equal(claim().wake, null, 'no assignment before replacement evidence is readable')
  events.set(33, committed)
  reads.clear()
  store().turn(id, 'turn/start', 35, 4)
  assert.equal(claim().wake, 35)
  assert.equal(Math.max(...reads.values()), 1, 'a single verification reads each event once')
  reads.clear()
  assert.ok(wake(35))
  assert.equal(Math.max(...reads.values()), 1)
  events.delete(33)
  assert.equal(wake(35), null, 'no cache across verifications')
  events.set(33, committed)
  assert.ok(wake(35))
  const gap = events.get(31)
  events.delete(31)
  assert.equal(wake(35), null)
  events.set(31, gap)
  assert.ok(wake(35))
  through = 34 + 2049
  reads.clear()
  assert.equal(wake(35), null)
  assert.equal(reads.size, 0)
  console.log('PASS: restart journal, missing evidence, reference order, stamp, delayed claim, bounded reads and retained checkpoint')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

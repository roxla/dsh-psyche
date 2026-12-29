import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, bindSession, ensureProject, openDatabase, readCheckpointRevision, saveCheckpoint } from 'dsh-psyche-core'
import { CompactionContinuity } from '../dist/lib/compaction-continuity.js'
import { createCompactionProofStore } from '../dist/lib/compaction-proof-store.js'
import { activeContinuity, continuitySection } from '../dist/lib/continuity-surface.js'

const persona = () => 'a'.repeat(64)
const interrupted = { type: 'compaction/start', seq: 24, data: { compactionId: 'second', turn: 3 } }
if (process.argv[2] === '--writer' && process.send) {
  const { db } = await openDatabase({ file: process.argv[3] })
  const run = db.run.bind(db)
  db.run = (sql, args) => {
    const result = run(sql, args)
    if (sql.includes('UPDATE project_compaction_receipts SET consumed_at')) {
      const row = db.get("SELECT consumed_at FROM project_compaction_receipts WHERE binding_id='bdg_alpha'")
      assert.ok(row.consumed_at)
      process.send('updated-not-committed')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000)
      throw new Error('writer timeout')
    }
    return result
  }
  createCompactionProofStore(() => db, persona, () => undefined).supersede('alpha', interrupted.seq)
  throw new Error('retirement never reached UPDATE')
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-wake-crash-'))
const file = join(dir, 'test.sqlite3')
let { db } = await openDatabase({ file })
const histories = new Map()
const points = new Map()
const history = id => histories.get(id)
const store = () => createCompactionProofStore(() => db, persona, history)
const read = (id, seq = 9) => store().read(id, points.get(id), seq)
const retired = () => db.get("SELECT consumed_at FROM project_compaction_receipts WHERE binding_id='bdg_alpha'").consumed_at
const reopen = async () => {
  db.close()
  ;({ db } = await openDatabase({ file }))
}
const record = (id, e) => {
  const h = history(id)
  h.events.set(e.seq, e)
  h.through = Math.max(h.through, e.seq)
}
const compact = (id, seq, turn = 3) => {
  const tracker = new CompactionContinuity(store())
  const push = e => {
    record(id, e)
    return tracker.observe(id, history(id).session, e, () => points.get(id), turn === null ? null : 'turn@9')
  }
  const data = { compactionId: 'first', turn }
  push({ type: 'compaction/start', seq, data })
  push({ type: 'compaction/summary', seq: seq + 1, data: { ...data, shadowedRange: { start: 1, end: 4 }, shadowedSeqs: [1, 4] } })
  push({ type: 'user/message', seq: seq + 2, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 },
    sourceEventSeqs: [seq, seq + 1, 1, 4] })
  assert.equal(push({ type: 'compaction/end', seq: seq + 3, data }), true)
}
const frame = stamp => continuitySection('same text', stamp)
const accepts = (section, stamp) => activeContinuity([{ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: section }] }],
  { section: frame(stamp), current: () => read('alpha')?.stamp === stamp }) !== null
try {
  for (const id of ['alpha', 'beta']) {
    const p = { projectId: 'prj_' + id, bindingId: 'bdg_' + id, generation: 'gen-' + id, revision: 1 }
    ensureProject(db, { projectId: p.projectId, canonicalName: id })
    bindSession(db, { bindingId: p.bindingId, projectId: p.projectId, grantGeneration: p.generation, platform: 'desktop', sessionRef: id })
    const captured = await new Core({ db, dataDir: dir }).capture({
      platform: 'desktop', channel: 'desktop', sessionRef: id, origin: 'user', text: 'Local fixture' })
    const saved = saveCheckpoint(db, { projectId: p.projectId, bindingId: p.bindingId, mode: 'manual',
      requestId: 'wake-' + id, fromSeq: 1, toSeq: 1, algorithmVersion: 'manual-v1',
      digest: { bodyJson: '{}', sourceIds: [captured.sourceId] }, revision: { currentGoal: 'Continue', generator: 'manual' } })
    points.set(id, { ...p, checkpointId: saved.checkpointId })
    const events = new Map()
    histories.set(id, { session: { id, eventAt: seq => events.get(seq) }, events, through: 0 })
    record(id, { type: 'turn/start', seq: 9, data: { turn: 3 } })
    compact(id, 20)
  }
  const { stamp } = read('alpha')
  const beta = read('beta')
  assert.ok(beta && accepts(frame(stamp), stamp))
  record('alpha', interrupted)
  const writer = fork(new URL(import.meta.url), ['--writer', file], { windowsHide: true })
  const exit = once(writer, 'exit')
  try {
    const [marker] = await Promise.race([once(writer, 'message', { signal: AbortSignal.timeout(15000) }), exit])
    assert.equal(marker, 'updated-not-committed')
    assert.equal(retired(), null)
    assert.ok(writer.kill('SIGKILL'))
  } finally {
    if (writer.exitCode === null && !writer.killed) writer.kill('SIGKILL')
    await exit
  }
  await reopen()
  assert.equal(retired(), null)
  console.log('Child terminated after SQLite UPDATE; uncommitted retirement rolled back on reopen')
  db.run("CREATE TEMP TRIGGER frozen BEFORE UPDATE OF consumed_at ON project_compaction_receipts BEGIN SELECT RAISE(IGNORE); END")
  assert.equal(accepts(frame(stamp), stamp), false, 'old token revived after interrupted retirement')
  assert.equal(read('alpha'), null)
  assert.equal(retired(), null)
  await reopen()
  assert.equal(read('alpha'), null)
  const consumed = retired()
  assert.ok(consumed)
  assert.equal(readCheckpointRevision(db, points.get('alpha')).projectId, 'prj_alpha')
  await reopen()
  assert.equal(read('alpha'), null)
  assert.equal(retired(), consumed)
  assert.deepEqual(read('beta'), beta)
  compact('alpha', 25)
  const replacement = read('alpha')
  assert.ok(replacement && replacement.stamp !== stamp)
  assert.equal(accepts(frame(stamp), replacement.stamp), false)
  assert.ok(accepts(frame(replacement.stamp), replacement.stamp))
  store().supersede('alpha', 24)
  await reopen()
  assert.deepEqual(read('alpha'), replacement)
  const h = history('alpha')
  histories.delete('alpha')
  assert.equal(read('alpha'), null)
  histories.set('alpha', history('beta'))
  assert.equal(read('alpha'), null)
  histories.set('alpha', h)
  h.events.set(29, { type: 'compaction/start', seq: 29, data: interrupted.data })
  assert.equal(read('alpha'), null, 'host journal advanced ahead of callback')
  h.events.delete(29)
  h.through = 29
  assert.equal(read('alpha'), null, 'history gap')
  record('alpha', { type: 'turn/end', seq: 29, data: { turn: 3 } })
  assert.equal(read('alpha'), null)
  compact('alpha', 30, null)
  record('alpha', { ...interrupted, seq: 34, data: { ...interrupted.data, turn: null } })
  record('alpha', { type: 'turn/start', seq: 35, data: { turn: 4 } })
  await reopen()
  store().turn('alpha', 'turn/start', 35, 4)
  assert.equal(read('alpha', 35), null)
  assert.ok(retired(), 'reconcile before assigning a previously unclaimed receipt')
  assert.equal(db.get("SELECT wake_turn FROM project_compaction_receipts WHERE binding_id='bdg_alpha'").wake_turn, null)
  compact('alpha', 36, null)
  record('alpha', { type: 'turn/start', seq: 40, data: { turn: 5 } })
  for (let i = 0; i < 2; i++) {
    await reopen()
    store().turn('alpha', 'turn/start', 40, 5)
    assert.ok(read('alpha', 40))
  }
  record('alpha', { ...interrupted, seq: 41, data: { ...interrupted.data, turn: 5 } })
  record('alpha', { type: 'turn/start', seq: 42, data: { turn: 6 } })
  await reopen()
  store().turn('alpha', 'turn/start', 42, 6)
  assert.ok(retired(), 'restart on the next turn retires an interrupted prior assignment')
  assert.equal(read('alpha', 42), null)
  assert.equal(db.get("SELECT wake_turn FROM project_compaction_receipts WHERE binding_id='bdg_alpha'").wake_turn, 5)
  assert.deepEqual(read('beta'), beta)
  console.log('PASS: denial during failed reconciliation, durable retirement, checkpoint intact, session isolation, fresh grant, late start, history gaps and repeated restart/claim')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

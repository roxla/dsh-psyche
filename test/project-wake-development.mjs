import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, bindSession, ensureProject, openDatabase, quarantineSource, saveCheckpoint } from 'dsh-psyche-core'
import { CompactionContinuity } from '../dist/lib/compaction-continuity.js'
import { createCompactionProofStore } from '../dist/lib/compaction-proof-store.js'
import { activeContinuity, continuitySection, retiredContext } from '../dist/lib/continuity-surface.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-project-wake-'))
const file = join(dir, 'memory.sqlite3')
let { db } = await openDatabase({ file })
const session = 'private-session'
const identity = {}
const project = { projectId: 'prj_wake', bindingId: 'bdg_wake', generation: 'private-generation', revision: 1 }
const turnId = 'turn@9'
let writable = true
const events = new Map([[9, { type: 'turn/start', seq: 9, data: { turn: 3 } }]])
const history = () => ({ session: { id: session, eventAt: seq => events.get(seq) }, through: Math.max(...events.keys()) })
const store = createCompactionProofStore(() => writable ? db : null, () => 'a'.repeat(64), history)
const tracker = new CompactionContinuity(store)
const feed = start => {
  const push = event => {
    events.set(event.seq, event)
    return tracker.observe(session, identity, event, () => project, turnId)
  }
  const data = { compactionId: 'private-compaction', turn: 3 }
  push({ type: 'compaction/start', seq: start, data })
  push({ type: 'compaction/summary', seq: start + 1, data: { ...data, shadowedRange: { start: 1, end: 4 }, shadowedSeqs: [1, 4] } })
  push({ type: 'user/message', seq: start + 2, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 },
    sourceEventSeqs: [start, start + 1, 1, 4] })
  assert.equal(push({ type: 'compaction/end', seq: start + 3, data }), true)
}
const read = () => store.read(session, project, 9)
const assemble = () => {
  const wake = tracker.projectWake(session, project, turnId)
  assert.ok(wake)
  return { section: continuitySection(wake.text + '\nRead only', wake.stamp),
    current: () => tracker.projectWake(session, project, turnId)?.stamp === wake.stamp }
}
const message = section => ({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: section }] })
const valid = (grant, section = grant.section) => activeContinuity([message(section)], grant) !== null
try {
  ensureProject(db, { projectId: project.projectId, canonicalName: 'Local fixture' })
  bindSession(db, { bindingId: project.bindingId, projectId: project.projectId,
    grantGeneration: project.generation, platform: 'desktop', sessionRef: session })
  const captured = await new Core({ db, dataDir: dir }).capture({
    platform: 'desktop', channel: 'desktop', sessionRef: session, origin: 'user', text: 'Read only' })
  const saved = saveCheckpoint(db, { projectId: project.projectId, bindingId: project.bindingId, mode: 'manual',
    requestId: 'project-wake', fromSeq: 1, toSeq: 1, algorithmVersion: 'manual-v1',
    digest: { bodyJson: '{}', sourceIds: [captured.sourceId] }, revision: { currentGoal: 'Continue task', generator: 'manual' } })
  project.checkpointId = saved.checkpointId
  feed(20)
  const a = read()
  assert.ok(a)
  const text = tracker.hint(session, identity, project, turnId)
  assert.match(text, /2 个上下文节点/)
  const previous = assemble()
  assert.ok(valid(previous))
  assert.equal(assemble().section, previous.section)
  assert.doesNotMatch(previous.section, /private-|prj_wake|bdg_wake/)
  feed(30)
  const b = read()
  assert.equal(tracker.hint(session, identity, project, turnId), text)
  assert.notDeepEqual(a, b, 'distinct persisted receipts must remain distinguishable even for identical turns, counts and compaction names')
  assert.ok(b)
  const current = assemble()
  assert.equal(valid(previous), false)
  assert.equal(valid(current, previous.section), false)
  assert.equal(valid(current, continuitySection(text + '\nRead only')), false)
  assert.equal(retiredContext(message(previous.section)).content[0].text, '')
  assert.ok(valid(current))
  db.close()
  ;({ db } = await openDatabase({ file }))
  assert.deepEqual(read(), b)
  assert.equal(assemble().section, current.section)
  assert.equal(valid(current, previous.section), false)
  assert.ok(valid(current))
  assert.equal(store.read(session, project, 8), null)
  assert.equal(store.read(session, { ...project, generation: 'rebound' }, 9), null)
  assert.equal(store.read('different', project, 9), null)
  const start = seq => tracker.observe(session, identity, {
    type: 'compaction/start', seq, data: { compactionId: 'interrupted', turn: 3 },
  }, () => project, turnId)
  db.run(`CREATE TEMP TRIGGER stop_retirement BEFORE UPDATE OF consumed_at ON project_compaction_receipts
    BEGIN SELECT RAISE(ABORT, 'transient failure'); END`)
  start(40)
  assert.equal(valid(current), false, 'failed retirement must block an already assembled grant')
  assert.equal(tracker.projectWake(session, project, turnId), null)
  assert.equal(db.get('SELECT consumed_at FROM project_compaction_receipts').consumed_at, null)
  db.run('DROP TRIGGER stop_retirement')
  db.run(`CREATE TEMP TRIGGER ignore_retirement BEFORE UPDATE OF consumed_at ON project_compaction_receipts
    BEGIN SELECT RAISE(IGNORE); END`)
  assert.equal(valid(current), false, 'a silently ignored write must not clear the pending retirement')
  db.run('DROP TRIGGER ignore_retirement')
  assert.equal(read(), null, 'a recovered database cannot revive a superseded proof')
  assert.ok(db.get('SELECT consumed_at FROM project_compaction_receipts').consumed_at)
  db.close()
  ;({ db } = await openDatabase({ file }))
  assert.equal(createCompactionProofStore(() => db, () => 'a'.repeat(64), history).read(session, project, 9), null)
  feed(50)
  const recovered = assemble()
  assert.ok(valid(recovered))
  writable = false
  start(60)
  writable = true
  assert.equal(valid(recovered), false, 'a write freeze cannot preserve the old proof')
  feed(70)
  const latest = assemble()
  assert.ok(valid(latest))
  assert.equal(valid(latest, recovered.section), false)
  quarantineSource(db, { sourceId: captured.sourceId, reason: 'revoked' })
  assert.equal(read(), null)
  assert.equal(valid(latest), false)
  assert.equal(valid(current), false)
  console.log('Retirement PASS: SQLite abort, read barrier, recovery, reopen, frozen writes and subsequent compaction')
  console.log('Project wake PASS: repeated count and name, original identity, SQLite reopen, wrong turn, scope and revocation')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

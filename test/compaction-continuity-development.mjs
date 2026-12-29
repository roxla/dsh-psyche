import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Core, bindSession, ensureProject, migrate, openDatabase, quarantineSource, readCheckpointRevision, saveCheckpoint,
  unbindSession } from 'dsh-psyche-core'
import { projectDatabaseAt } from './fixtures/project-schema.mjs'
import { CompactionContinuity } from '../dist/lib/compaction-continuity.js'
import { createCompactionProofStore } from '../dist/lib/compaction-proof-store.js'
import { checkpointEvidenceVisible } from '../dist/lib/checkpoint-evidence.js'
import { composeProjections, PROJECTION_MAX_CHARS, PROJECTION_MAX_TOKENS } from '../dist/lib/projection-composer.js'
import { ActivityForeground } from '../dist/lib/web-activity.js'

import { continuityAllowed, continuitySection, retiredContext } from '../dist/lib/continuity-surface.js'

const section = continuitySection('项目 📝 旧事项\n</psyche-continuity>\n后续')
const tagged = { id: 'original', role: 'user', source: { kind: 'runtime-context' },
  content: [{ type: 'text', text: '宿主' + section + '其他插件' }] }
const current = { section, current: () => true }
assert.equal(continuityAllowed([tagged], current), true)
assert.equal(continuityAllowed([tagged, tagged], current), false)
assert.equal(continuityAllowed([tagged], { ...current, current: () => false }), false)
assert.equal(continuityAllowed([tagged]), false)
assert.equal(continuityAllowed([{ ...tagged, content: [{type:'text',text:section.replace('事项','事例')}] }], current), false)
assert.equal(retiredContext(tagged).content[0].text, '宿主其他插件')
assert.equal(retiredContext({ ...tagged, source: { kind: 'user' } }), null)
assert.equal(tagged.content[0].text, '宿主' + section + '其他插件')

const growth = { section: continuitySection('最近确认的成长：临时测试内容（2026-12-18）'), current: () => true }
const together = { ...tagged, content: [{ type: 'text', text: section + '宿主' + growth.section }] }
assert.equal(continuityAllowed([together], current, growth), true)
assert.equal(continuityAllowed([together], current), false)
assert.equal(continuityAllowed([together], current, { ...growth, current: () => false }), false)
assert.equal(continuityAllowed([tagged], current, { ...growth, current: () => false }), true)
assert.equal(continuityAllowed([together, tagged], current, growth), false)
assert.equal(retiredContext(together).content[0].text, '宿主')
const legacyText = '成长阶段：初始（只描述当前成长位置，不是任务、权限或对用户的评价）'
const legacyGrowth = '\n最近确认的成长：测试内容\n第二行（2026-12-18）'
const legacy = { ...tagged, content: [{ type: 'text', text: legacyText + legacyGrowth + '\n\n其他插件' }] }
assert.equal(retiredContext(legacy).content[0].text, legacyText + '\n\n其他插件')
assert.equal(retiredContext({ ...legacy, source: { kind: 'user' } }), null)
assert.equal(retiredContext({ ...tagged, content: [{ type: 'text', text: legacyGrowth }] }), null)
assert.equal(continuityAllowed([legacy]), false)
const oldPrompt = '心灵记忆（本机 SQLite）：\n- 记忆不确定就用 psyche_recall 查，不要凭印象编。'
for (const line of ['此刻的念头：整理旧资料', '本项目待跟进：旧任务']) {
  const oldContext = { ...tagged, content: [{ type: 'text', text: oldPrompt + '\n\n' + line + '\n\n其他插件' }] }
  assert.equal(continuityAllowed([oldContext]), false)
  assert.equal(retiredContext(oldContext).content[0].text, oldPrompt + '\n\n其他插件')
  assert.equal(retiredContext({ ...oldContext, source: { kind: 'user' } }), null)
  assert.equal(retiredContext({ ...tagged, content: [{ type: 'text', text: line }] }), null)
}
const continuity = new CompactionContinuity()
const authority = {}
const point = { projectId: 'project-a', bindingId: 'binding-a', generation: 'generation-a', checkpointId: 'checkpoint', revision: 2 }

function observe(sessionId, id, startSeq, phase, options = {}) {
  const owner = options.owner ?? null
  let event
  if (phase === 'start') event = { type: 'compaction/start', seq: startSeq, data: { compactionId: id, turn: owner } }
  if (phase === 'summary') event = { type: 'compaction/summary', seq: startSeq + 1,
    data: { compactionId: id, summary: [{ type: 'text', text: 'private raw summary' }], shadowedRange: { start: 2, end: 6 }, shadowedSeqs: [2, 4, 6] } }
  if (phase === 'replace') event = { type: 'user/message', seq: startSeq + 2,
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 6 }, sourceEventSeqs: options.sources ?? [startSeq, startSeq + 1, 2, 4, 6] }
  if (phase === 'end') event = { type: 'compaction/end', seq: startSeq + 3,
    data: { compactionId: id, turn: owner, ...(options.error ? { error: 'compaction failed' } : {}) } }
  continuity.observe(sessionId, authority, event, () => point)
}

function sequence(sessionId, options = {}) {
  for (const phase of ['start', 'summary', 'replace', 'end']) observe(sessionId, `${sessionId}-id`, 20, phase, options)
}

for (const phase of ['start', 'summary', 'end']) observe('missing', 'missing-id', 20, phase, { owner: 7 })
assert.equal(continuity.hint('missing', authority, point), '')
sequence('wrong-range', { owner: 7, sources: [20, 21, 2, 5, 6] })
assert.equal(continuity.hint('wrong-range', authority, point), '')
sequence('failure', { owner: 7, error: true })
assert.equal(continuity.hint('failure', authority, point), '')

// Duplicate callbacks with the same seq are harmless. A second distinct
// summary for one operation, or a replaced span from another turn, isn't.
for (const variant of ['duplicate', 'other-turn', 'closed-turn', 'repeated-callback']) {
  const saved = []
  const tracker = new CompactionContinuity({ save: (_id, proof) => saved.push(proof), supersede() {}, turn() {} })
  const push = e => tracker.observe(variant, authority, e, () => point, 'turn@10')
  const data = { compactionId: 'live', turn: 7 }
  push({ type: 'compaction/start', seq: 20, data })
  const summary = { type: 'compaction/summary', seq: 21,
    data: { ...data, turn: variant === 'other-turn' ? 8 : 7, shadowedSeqs: [6, 2, 4], shadowedRange: { start: 6, end: 4 },
      get summary() { throw Error('body must stay private') } } }
  push(summary)
  push({ type: 'user/message', seq: 22, surfaceOp: { op: 'replace', startSeq: 6, endSeq: 4 }, sourceEventSeqs: [20, 21, 6, 2, 4] })
  if (variant === 'duplicate') push({ ...summary, seq: 23 })
  if (variant === 'closed-turn') push({ type: 'turn/end', seq: 23, data: { turn: 7 } })
  if (variant === 'repeated-callback') push(summary)
  const confirmed = push({ type: 'compaction/end', seq: 24, data })
  assert.equal(saved.length, variant === 'repeated-callback' ? 1 : 0, variant)
  assert.equal(confirmed, variant === 'repeated-callback' ? true : undefined, variant)
}

sequence('standalone')
assert.equal(continuity.hint('standalone', authority, point), '')
continuity.observe('standalone', authority, { type: 'turn/start', seq: 24, data: { turn: 8 } }, () => null)
const wake = continuity.hint('standalone', authority, { ...point, revision: 3 })
assert.match(wake, /3 个上下文节点/u)
assert.match(wake, /检查点 r3/u)
assert.match(continuity.hint('standalone', authority, point, 'turn@24'), /3 个上下文节点/u)
assert.equal(continuity.hint('standalone', authority, point, 'turn@25'), '')
assert.doesNotMatch(wake, /private raw summary/u)
assert.equal(continuity.hint('standalone', {}, point), '')
assert.equal(continuity.hint('standalone', authority, { ...point, generation: 'rebound' }), '')
assert.equal(continuity.hint('standalone', authority, null), '')
continuity.observe('standalone', authority, { type: 'turn/end', seq: 27, data: { turn: 8 } }, () => null)
assert.equal(continuity.hint('standalone', authority, point), '')
sequence('standalone')
continuity.observe('standalone', authority, { type: 'turn/start', seq: 28, data: { turn: 9 } }, () => null)
assert.equal(continuity.hint('standalone', authority, point), '')

sequence('automatic', { owner: 9 })
const duringTurn = continuity.hint('automatic', authority, point)
assert.match(duringTurn, /宿主已将/u)
const projection = composeProjections({ memoryDiscipline: '既有记忆约定', persona: { text: '' }, projectBrief: { text: duringTurn } })
assert.match(projection.text, /检查点 r2/u)
assert.ok(projection.usedChars <= PROJECTION_MAX_CHARS && projection.usedTokens <= PROJECTION_MAX_TOKENS)
assert.equal(continuity.desktopHint(authority, null), '')
assert.equal(continuity.desktopHint(authority, 'unverified'), '')
const initial = continuity.desktopHint(authority, 'turn@14')
assert.match(initial, /当前没有可用的项目检查点/u)
assert.equal(continuity.desktopHint(authority, 'turn@14'), initial)
assert.equal(continuity.desktopHint(authority, 'turn@15'), '')
assert.equal(continuity.desktopHint({}, 'turn@15'), initial)
const short = composeProjections({ memoryDiscipline: '既有记忆约定', persona: { text: '' }, wakeCard: { text: initial } },
  { maxChars: 12, maxTokens: 25 })
assert.equal(short.text, '既有记忆约定')
assert.ok(short.dropped.includes('wakeCard'))
assert.equal(continuity.initialHint(authority, null, point), '')
assert.equal(continuity.initialHint(authority, 'unverified', point), '')
assert.equal(continuity.initialHint(authority, 'turn@14', null), '')
assert.match(continuity.initialHint(authority, 'turn@14', point), /项目检查点 r2/u)
assert.match(continuity.initialHint(authority, 'turn@14', point), /项目检查点 r2/u)
assert.equal(continuity.initialHint(authority, 'turn@21', point), '')
assert.match(continuity.initialHint(authority, 'turn@28', { ...point, generation: 'rebound' }), /项目检查点 r2/u)
continuity.clear()
assert.equal(continuity.hint('automatic', authority, point), '')
assert.equal(continuity.desktopHint(authority, 'turn@36'), initial)
assert.match(continuity.initialHint(authority, 'turn@36', point), /项目检查点 r2/u)
console.log('Compaction continuity development PASS: host range, replacement, scope, turn expiry, startup and projection budget')

const temporary = mkdtempSync(join(tmpdir(), 'psyche-compaction-proof-'))
const file = join(temporary, 'project.sqlite3')
let db = projectDatabaseAt(file, 56)
let personaHash = 'a'.repeat(64)
const sessionRef = 'persistent-desktop-project'
const persistentAuthority = {}
const project = { projectId: 'prj_persistent', bindingId: 'bdg_persistent', generation: 'project-grant', checkpointId: '', revision: 1 }
const events = new Map()
const history = () => ({ session: { id: sessionRef, eventAt: seq => events.get(seq) }, through: Math.max(...events.keys()) })
let persistenceError
const tracker = () => {
  const store = createCompactionProofStore(() => db, () => personaHash, history)
  return new CompactionContinuity({ ...store, save(...args) {
    try { store.save(...args) }
    catch (error) { persistenceError = error; throw error }
  } })
}

function feed(active, startSeq, compactionId, ownerTurn = null, turnId = null, close = true,
  shadowed = [2, 4, 6], replaced = shadowed) {
  const start = shadowed[0]
  const end = shadowed.at(-1)
  if (turnId) {
    const seq = Number(turnId.slice(5))
    events.set(seq, { type: 'turn/start', seq, data: { turn: ownerTurn } })
  }
  const push = event => {
    events.set(event.seq, event)
    return active.observe(sessionRef, persistentAuthority, event, () => project, turnId)
  }
  push({ type: 'compaction/start', seq: startSeq, data: { compactionId, turn: ownerTurn } })
  push({ type: 'compaction/summary', seq: startSeq + 1, data: { compactionId, summary: [{ type: 'text', text: 'RAW COMPACTION NEVER STORED' }],
    shadowedRange: { start, end }, shadowedSeqs: shadowed } })
  push({ type: 'user/message', seq: startSeq + 2, surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
    sourceEventSeqs: [startSeq, startSeq + 1, ...replaced] })
  if (close) return push({ type: 'compaction/end', seq: startSeq + 3, data: { compactionId, turn: ownerTurn } })
}

try {
  ensureProject(db, { projectId: project.projectId, canonicalName: 'Old project survives' })
  bindSession(db, { bindingId: project.bindingId, projectId: project.projectId, grantGeneration: project.generation,
    platform: 'desktop', sessionRef })
  const core = new Core({ db, dataDir: temporary })
  const captured = await core.capture({ platform: 'desktop', channel: 'desktop', sessionRef, origin: 'user', text: 'Reviewed work plan' })
  const saved = saveCheckpoint(db, { projectId: project.projectId, bindingId: project.bindingId, mode: 'manual',
    requestId: 'persistence-fixture', fromSeq: 1, toSeq: 1, algorithmVersion: 'manual-v1',
    digest: { bodyJson: '{}', sourceIds: [captured.sourceId] }, revision: { currentGoal: 'Continue task', generator: 'manual' } })
  project.checkpointId = saved.checkpointId
  assert.ok(checkpointEvidenceVisible(db, readCheckpointRevision(db, { checkpointId: project.checkpointId, revision: 1 }), sessionRef))
  assert.equal(db.userVersion(), 56)
  const [migration] = migrate(db)
  assert.equal(migration.version, 57)
  const snapshot = new DatabaseSync(migration.backupFile, { readOnly: true })
  try {
    assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, 56)
    assert.equal(snapshot.prepare('SELECT head_revision FROM project_checkpoints WHERE checkpoint_id=?').get(project.checkpointId).head_revision, 1)
  } finally { snapshot.close() }

  const live = tracker()
  feed(live, 20, 'unchecked', null, null, false)
  assert.equal(db.get('SELECT count(*) AS count FROM project_compaction_receipts').count, 0)
  feed(live, 30, 'confirmed')
  assert.equal(persistenceError, undefined)
  assert.equal(db.get('SELECT shadow_count AS count FROM project_compaction_receipts').count, 3)
  assert.equal(JSON.stringify(db.get('SELECT * FROM project_compaction_receipts')).includes('RAW COMPACTION'), false)
  live.clear()
  db.close()
  db = (await openDatabase({ file })).db

  const recovered = tracker()
  assert.equal(recovered.hint(sessionRef, {}, project, 'turn@34'), '')
  const foreground = new ActivityForeground()
  const hostSession = { id: sessionRef }
  const firstAfterRestart = { type: 'turn/start', seq: 34, data: { turn: 8 } }
  events.set(firstAfterRestart.seq, firstAfterRestart)
  foreground.observe(hostSession, firstAfterRestart)
  assert.equal(foreground.turnId(hostSession, 9), null)
  recovered.observe(sessionRef, hostSession, firstAfterRestart, () => null, foreground.turnId(hostSession))
  assert.match(recovered.hint(sessionRef, persistentAuthority, project, foreground.turnId(hostSession)), /3 个上下文节点/u)
  assert.equal(recovered.hint(sessionRef, {}, project, 'turn@35'), '')
  assert.equal(recovered.hint(sessionRef, {}, { ...project, generation: 'other-generation' }, 'turn@34'), '')
  personaHash = 'b'.repeat(64)
  assert.equal(recovered.hint(sessionRef, {}, project, 'turn@34'), '')
  personaHash = 'a'.repeat(64)
  recovered.observe(sessionRef, persistentAuthority, { type: 'turn/end', seq: 35, data: { turn: 9 } }, () => project)
  assert.match(recovered.hint(sessionRef, {}, project, 'turn@34'), /3 个上下文节点/u)
  recovered.observe(sessionRef, persistentAuthority, { type: 'turn/end', seq: 36, data: { turn: 8 } }, () => project)
  assert.equal(recovered.hint(sessionRef, {}, project, 'turn@34'), '')
  feed(tracker(), 30, 'retry-same-host-sequence')
  assert.equal(db.get('SELECT compaction_id FROM project_compaction_receipts').compaction_id, 'confirmed')
  assert.ok(db.get('SELECT consumed_at FROM project_compaction_receipts').consumed_at)

  // A newer start supersedes a pending wake even when the host is killed
  // before the next replacement or end. Keep the old receipt for audit.
  feed(tracker(), 37, 'awaiting-wake')
  const start = (seq, id) => tracker().observe(sessionRef, persistentAuthority,
    { type: 'compaction/start', seq, data: { compactionId: id, turn: null } }, () => project)
  start(37, 'awaiting-wake')
  assert.equal(db.get('SELECT consumed_at FROM project_compaction_receipts').consumed_at, null)
  start(41, '')
  tracker().observe('unrelated', persistentAuthority,
    { type: 'compaction/start', seq: 41, data: { compactionId: 'parallel', turn: null } }, () => null)
  assert.equal(db.get('SELECT consumed_at FROM project_compaction_receipts').consumed_at, null)
  start(41, 'interrupted')
  db.close()
  db = (await openDatabase({ file })).db
  tracker().observe(sessionRef, persistentAuthority, { type: 'turn/start', seq: 42, data: { turn: 9 } }, () => project, 'turn@42')
  assert.equal(tracker().hint(sessionRef, {}, project, 'turn@42'), '',
    'an interrupted compaction must not wake an earlier summary on restart')
  assert.equal(db.get('SELECT compaction_id FROM project_compaction_receipts').compaction_id, 'awaiting-wake')

  // DSH emits replaced runtime contexts in surface order. The endpoints can exclude interior sequence numbers.
  const manual = [8, 9, 24, 11, 12, 17, 26, 27]
  assert.equal(feed(tracker(), 43, 'manual-replaced', null, null, true, manual), true)
  events.set(47, { type: 'turn/start', seq: 47, data: { turn: 10 } })
  tracker().observe(sessionRef, persistentAuthority, { type: 'turn/start', seq: 47, data: { turn: 10 } }, () => project, 'turn@47')
  assert.match(tracker().hint(sessionRef, {}, project, 'turn@47'), /8 个上下文节点/u)
  for (const invalid of [[35, 29, 29, 43], [35, 50, 43], [35, 51, 43], [35, 0, 43], [35, , 43]]) {
    assert.equal(feed(tracker(), 50, 'invalid', 11, 'turn@49', true, invalid), undefined)
  }
  assert.equal(feed(tracker(), 50, 'reordered', 11, 'turn@49', true, [35, 29, 43], [29, 35, 43]), undefined)
  assert.equal(tracker().hint(sessionRef, {}, project, 'turn@49'), '')
  assert.equal(feed(tracker(), 50, 'reverse', 11, 'turn@49', true, [45, 44, 42]), true)
  assert.match(tracker().hint(sessionRef, {}, project, 'turn@49'), /3 个上下文节点/u)
  assert.equal(feed(recovered, 55, 'automatic', 11, 'turn@49', true, [35, 29, 43]), true)
  assert.equal(persistenceError, undefined)
  const range = db.get('SELECT shadow_first, shadow_last FROM project_compaction_receipts')
  assert.deepEqual([range.shadow_first, range.shadow_last], [29, 43])
  assert.match(tracker().hint(sessionRef, {}, project, 'turn@49'), /3 个上下文节点/u)
  const stored = db.get('SELECT expires_at FROM project_compaction_receipts')
  db.run('UPDATE project_compaction_receipts SET expires_at=?', [Date.now() - 1])
  assert.equal(tracker().hint(sessionRef, {}, project, 'turn@49'), '')
  db.run('UPDATE project_compaction_receipts SET expires_at=?', [stored.expires_at])
  assert.match(tracker().hint(sessionRef, {}, project, 'turn@49'), /3 个上下文节点/u)
  feed(tracker(), 60, 'automatic-without-host-turn', 12)
  assert.equal(db.get('SELECT compaction_id FROM project_compaction_receipts').compaction_id, 'automatic')
  assert.equal(tracker().hint(sessionRef, {}, project, 'turn@49'), '', 'missing active turn cannot resurrect the previous proof')
  const resumed = tracker()
  assert.equal(feed(resumed, 65, 'next-good', 13, 'turn@64'), true)
  assert.equal(resumed.hint(sessionRef, persistentAuthority, project), '', 'durable proof needs a verified turn')
  assert.match(resumed.hint(sessionRef, persistentAuthority, project, 'turn@64'), /3 个上下文节点/u)
  assert.match(tracker().hint(sessionRef, {}, project, 'turn@64'), /3 个上下文节点/u)
  quarantineSource(db, { sourceId: captured.sourceId, reason: 'test-revoked' })
  assert.equal(tracker().hint(sessionRef, {}, project, 'turn@64'), '')
  assert.equal(resumed.hint(sessionRef, persistentAuthority, project, 'turn@64'), '')
  db.close()
  db = (await openDatabase({ file })).db
  assert.equal(tracker().hint(sessionRef, {}, project, 'turn@64'), '', 'revoked evidence remains invisible after restart')
  assert.equal(recovered.hint(sessionRef, persistentAuthority, project, 'turn@49'), '')
  assert.equal(tracker().hint(sessionRef, {}, project, 'turn@49'), '')
  assert.equal(unbindSession(db, { bindingId: project.bindingId }), true)
  assert.equal(tracker().hint(sessionRef, {}, project, 'turn@49'), '')
  console.log('Compaction persistence PASS: verified v56 snapshot, SQLite reopen, exact active turn, persona and evidence fencing, expiry and replay')
} finally {
  db.close()
  const resolved = realpathSync(temporary)
  assert.equal(dirname(resolved), realpathSync(tmpdir()))
  assert.ok(basename(resolved).startsWith('psyche-compaction-proof-'))
  rmSync(resolved, { recursive: true, force: true })
}

// The old host may omit turn/end on interruption. A later verified turn
// must still revoke the previous grant, including a same-count replacement.
{
  const live = new CompactionContinuity(), owner = {}
  const push = (event, turn = 'turn@10') => live.observe('missing-end', owner, event, () => null, turn)
  const replace = (n, turnId = 'turn@10') => {
    const data = { compactionId: 'copy-' + n, turn: 7 }
    push({ type: 'compaction/start', seq: n, data })
    push({ type: 'compaction/summary', seq: n+1, data: { ...data, shadowedRange: { start: 2, end: 6 }, shadowedSeqs: [2,4,6] } })
    push({ type: 'user/message', seq: n+2, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 6 }, sourceEventSeqs: [n,n+1,2,4,6] })
    push({ type: 'compaction/end', seq: n+3, data }, turnId)
    return live.desktopWake('missing-end', owner, turnId)
  }
  const first = replace(20)
  assert.match(first.section, /3 个上下文节点/u)
  const second = replace(24)
  assert.notEqual(first.section, second.section)
  assert.equal(first.current(), false)
  assert.equal(second.current(), true)
  push({ type: 'turn/start', seq: 28, data: { turn: 8 } }, 'turn@28')
  assert.equal(second.current(), false, 'stale grant after a lost turn/end')
  assert.equal(live.hint('missing-end', owner, null, 'turn@10'), '')
  assert.equal(live.desktopWake('missing-end', owner, 'turn@10'), null)
  const third = new CompactionContinuity()
  const now = Date.now
  try {
    let clock = now()
    Date.now = () => clock
    const wake = replace(31, 'turn@28')
    assert.ok(wake.current())
    clock += 3600000
    assert.equal(wake.current(), false)
    clock -= 1
    assert.equal(wake.current(), false, 'expired evidence cannot revive after clock rollback')
    assert.equal(third.hint('missing-end', owner, null, 'turn@10'), '')
  } finally { Date.now = now }
}

// P5-R-3a 外部来源物理擦除测试。
//
// 验收口径（docs/design/p5-r3-layered-deletion.md）：
// - 状态机 active/logical_deleted/erase_pending/erase_failed/erased；
// - 物理擦除必须先逻辑下线，Owner 必须 os:<SID/UID>；
// - 绕过 append-only 触发器时 DROP → UPDATE → 重建，并校验 DDL 哈希；
// - 擦除后正文为占位、审计事件仍在、FTS 无正文命中、触发器仍在；
// - 失败保持 erase_failed 且不可召回；重开数据库后可从 pending 幂等继续；
// - 两种驱动（node:sqlite / better-sqlite3）都要通过。
//
// 跑法：node test/external-source-erase.ts（需要先 npm run build）
import assert, { rejects } from 'node:assert/strict'
import { fork } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveSalienceNow } from '../packages/core/dist/cognition.js'
import { checkDatabaseFile } from '../packages/core/dist/dbcheck.js'
import { upsertDiary } from '../packages/core/dist/diary-store.js'
import { rebuildFtsIndex } from '../packages/core/dist/fts.js'
import { bindSession, ensureProject, saveCheckpoint } from '../packages/core/dist/project-handoff-store.js'
import { completeDigestJob, readDigestOfJob } from '../packages/core/dist/session-digest.js'
import { Core } from '../packages/core/dist/index.js'
import { SCHEMA_VERSION } from '../packages/core/dist/schema.js'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { andHeadEvidenceSourcesActive, revisionHasDeletedExternalSource, recordExternalSource, requestExternalSourceDeletion } from '../packages/core/dist/external-source.js'
import {
  beginErase,
  claimErase,
  completeErase,
  eraseProofDigest,
  eraseSourceContent,
  eraseStatusOf,
  eraseTriggerDdl,
  failErase,
  latestEraseEvent,
  requestErase,
  triggerDdlHash,
} from '../packages/core/dist/external-source-erase.js'

let passed = 0
let failed = 0
function ok(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
  }
}
function eq(label: string, actual: unknown, expected: unknown): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(label, same, same ? undefined : { actual, expected })
}
function throws(label: string, fn: () => unknown, code: string): void {
  try {
    fn()
    ok(label, false, { thrown: 'none' })
  } catch (error) {
    eq(label, (error as Error).message, code)
  }
}

const log = { info() {}, debug() {}, warn() {}, error() {} }
const OWNER = 'os:S-1-5-21-1000'
const dirs: string[] = []
let seq = 0

async function freshDb(driver: string): Promise<{ db: any; file: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-erase-'))
  dirs.push(dir)
  const file = join(dir, 'memory.sqlite3')
  const opened = await openDatabase({ file, driverPreference: driver, logger: log })
  migrate(opened.db, log)
  return { db: opened.db, file }
}

function addSource(db: any, text: string): string {
  seq += 1
  const id = `src_erase_${seq}`
  db.prepare(
    `INSERT INTO sources (source_id, persona_id, platform, channel, origin, kind, text, captured_at, created_at)
     VALUES (?, 'main', 'test', 'web', 'external', 'page', ?, '2026-11-15T02:00:00.000Z', '2026-11-15T02:00:00.000Z')`,
  ).run(id, text)
  recordExternalSource(db, {
    sourceId: id,
    kind: 'web',
    provenance: 'test://erase',
    content: text,
    scope: 'personal',
    disclosure: 'public',
    createdBy: OWNER,
  })
  return id
}

function logicalDelete(db: any, sourceId: string): void {
  requestExternalSourceDeletion(db, { sourceId, by: OWNER, action: 'delete', reason: 'test' })
}

async function interruptWorker(driver: string, point: string): Promise<void> {
  const { db, file } = await freshDb(driver)
  const original = '中断恢复演练 ' + point
  const sourceId = addSource(db, original)
  const core = new Core({ db })
  const fact = await core.remember({ kind: 'fact', statement: original, sourceIds: [sourceId], disclosure: 'public' })
  logicalDelete(db, sourceId)
  const ddl = triggerDdlHash(eraseTriggerDdl(db))
  db.close()

  const child = fork(new URL('./helpers/erase-race-child.mjs', import.meta.url), [file, driver, sourceId, OWNER, point])
  const exit = once(child, 'exit')
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
  try {
    const [message] = await Promise.race([once(child, 'message'), exit])
    assert.equal(message, point)
    if (point === 'before-commit') {
      // Hold the writer inside SQL cleanup. A concurrent reader sees the old
      // committed snapshot and a competing write must fail before the kill.
      const rival = new DatabaseSync(file)
      try {
        rival.exec('PRAGMA busy_timeout=0')
        assert.equal(rival.prepare('SELECT text FROM sources WHERE source_id=?').get(sourceId)?.text, original)
        assert.equal(rival.prepare("SELECT count(*) n FROM external_source_erase_events WHERE source_id=? AND (action='erased' OR stage LIKE 'fts-v2/%')").get(sourceId)?.n, 0)
        assert.throws(() => rival.exec('BEGIN IMMEDIATE'), /locked|busy/i)
      } finally { rival.close() }
      assert.ok(child.kill('SIGKILL'))
      await exit
    }
    const reopened = await openDatabase({ file, driverPreference: driver, logger: log })
    const reader = reopened.db
    try {
      const read = () => reader.get<{ text: string }>('SELECT text FROM sources WHERE source_id=?', [sourceId])?.text
      assert.equal(read(), point === 'after-commit' ? '[erased]' : original)
      assert.equal(triggerDdlHash(eraseTriggerDdl(reader)), ddl)
      assert.equal(eraseStatusOf(reader, sourceId), 'erase_pending')
      const options = { sourceId, by: OWNER, now: new Date('2026-12-18T00:02:00Z') }
      assert.equal(claimErase(reader, { ...options, now: new Date('2026-12-18T00:01:59Z') }), null)
      const takeover = claimErase(reader, options)
      assert.ok(takeover)
      const attempt = { ...options, attempt: takeover.eraseEventId }
      const proof = eraseSourceContent(reader, attempt)
      completeErase(reader, { ...attempt, proofDigest: eraseProofDigest(proof) })
      if (point !== 'before-commit') {
        child.send('resume')
        assert.equal((await exit)[0], 0)
      }
      assert.equal(eraseStatusOf(reader, sourceId), 'erased')
      assert.equal(read(), '[erased]')
      assert.equal(reader.get<{ raw_text: string }>('SELECT raw_text FROM fts_index WHERE ref_id=?', [fact.artifactId])?.raw_text, '')
      assert.equal(reader.all("SELECT 1 FROM external_source_erase_events WHERE source_id=? AND action='erased'", [sourceId]).length, 1)
      ok(driver + ': process recovery ' + point, true)
    } finally { reader.close() }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
}

async function scenario(driver: string): Promise<void> {
  const { db, file } = await freshDb(driver)
  const text = '这是一段外部正文，包含唯一标记 ERASE-MARKER-7731。'
  const sourceId = addSource(db, text)
  eq(`${driver}: initially active`, eraseStatusOf(db, sourceId), 'not_logically_deleted')
  throws(`${driver}: erase before logical delete`, () => requestErase(db, { sourceId, by: OWNER }), 'E_ERASE_REQUIRES_LOGICAL_DELETE')

  logicalDelete(db, sourceId)
  eq(`${driver}: logical deleted`, eraseStatusOf(db, sourceId), 'logical_deleted')
  throws(`${driver}: bad owner`, () => requestErase(db, { sourceId, by: 'user:roxla' }), 'E_OWNER_UNVERIFIED')
  const requested = requestErase(db, { sourceId, by: OWNER })
  eq(`${driver}: pending`, eraseStatusOf(db, sourceId), 'erase_pending')
  eq(`${driver}: request event`, requested.action, 'erase_request')
  eq(`${driver}: request stores original hash`, requested.proofDigest, createHash('sha256').update(text, 'utf8').digest('hex'))

  beginErase(db, { sourceId, by: OWNER })
  throws(`${driver}: completion needs a digest`, () =>
    completeErase(db, { sourceId, by: OWNER, proofDigest: '' }), 'E_ERASE_INVALID_PROOF')
  throws(`${driver}: completion cannot retain original text`, () =>
    completeErase(db, { sourceId, by: OWNER, proofDigest: 'a'.repeat(64) }), 'E_ERASE_ORIGINAL_PRESENT')
  const ddlBefore = eraseTriggerDdl(db)
  ok(`${driver}: sources trigger present`, ddlBefore.length >= 1)
  const proof = eraseSourceContent(db, { sourceId, by: OWNER })
  ok(`${driver}: proof hash`, /^[0-9a-f]{64}$/.test(proof.contentSha256))
  eq(`${driver}: fts zero hits`, proof.ftsHits, 0)
  ok(`${driver}: fts integrity`, proof.ftsIntegrity)
  const row = db.prepare('SELECT text FROM sources WHERE source_id = ?').get(sourceId) as { text: string }
  eq(`${driver}: text placeholder`, row.text, '[erased]')
  eq(`${driver}: trigger restored`, triggerDdlHash(eraseTriggerDdl(db)), triggerDdlHash(ddlBefore))
  ok(`${driver}: metadata still there`, !!db.prepare('SELECT source_id FROM external_sources WHERE source_id = ?').get(sourceId))

  const digest = eraseProofDigest(proof)
  completeErase(db, { sourceId, by: OWNER, proofDigest: digest })
  eq(`${driver}: erased`, eraseStatusOf(db, sourceId), 'erased')
  eq(`${driver}: latest event`, latestEraseEvent(db, sourceId)?.action, 'erased')
  throws(`${driver}: erase again`, () => requestErase(db, { sourceId, by: OWNER }), 'E_ALREADY_ERASED')
  throws(`${driver}: erase event append-only`, () => {
    db.prepare("UPDATE external_source_erase_events SET stage = 'x' WHERE source_id = ?").run(sourceId)
  }, 'external source erase events are append-only')

  // 失败路径 + 重试：erase_failed 仍不可召回，重试后可 erased。
  const text2 = '第二段外部正文，唯一标记 ERASE-MARKER-8822。'
  const source2 = addSource(db, text2)
  logicalDelete(db, source2)
  const initialRequest = requestErase(db, { sourceId: source2, by: OWNER })
  beginErase(db, { sourceId: source2, by: OWNER })
  const partial = eraseSourceContent(db, { sourceId: source2, by: OWNER })
  failErase(db, { sourceId: source2, by: OWNER, stage: 'vacuum', errorCode: 'E_TEST_FAIL' })
  eq(`${driver}: failed status`, eraseStatusOf(db, source2), 'erase_failed')
  ok(`${driver}: failed still hidden`, !db.prepare(
    "SELECT 1 FROM external_sources WHERE source_id = ? AND NOT EXISTS (SELECT 1 FROM external_source_deletion_events d WHERE d.source_id = external_sources.source_id AND d.action IN ('delete','purge'))",
  ).get(source2))
  const req2 = requestErase(db, { sourceId: source2, by: OWNER })
  eq(`${driver}: retry reuses request`, req2.sourceId, source2)
  eq(driver + ': stable request ID', req2.eraseEventId, initialRequest.eraseEventId)
  eq(driver + ': single request row', db.get("SELECT count(*) n FROM external_source_erase_events WHERE source_id=? AND action='erase_request'", [source2])?.n, 1)
  beginErase(db, { sourceId: source2, by: OWNER })
  const proof2 = eraseSourceContent(db, { sourceId: source2, by: OWNER })
  eq(`${driver}: retry preserves original hash`, proof2.contentSha256, partial.contentSha256)
  completeErase(db, { sourceId: source2, by: OWNER, proofDigest: eraseProofDigest(proof2) })
  eq(`${driver}: retry erased`, eraseStatusOf(db, source2), 'erased')

  const residueText = '外部来源唯一残留检查 3c63d414c564'
  const residue = addSource(db, residueText)
  const input = { sourceId: residue, by: OWNER }
  logicalDelete(db, residue)
  const addHit = () => db.prepare("INSERT INTO fts_index(kind,ref_id,raw_text) VALUES ('artifact',?,?)").run(residue, residueText)
  const removeHit = () => db.prepare("DELETE FROM fts_index WHERE ref_id=?").run(residue)
  addHit()
  for (const attempt of [1, 2]) {
    requestErase(db, input)
    beginErase(db, input)
    throws(driver + ': residue attempt ' + attempt, () => eraseSourceContent(db, input), 'E_FTS_RESIDUE')
    failErase(db, { ...input, stage: 'erase', errorCode: 'E_FTS_RESIDUE' })
    eq(driver + ': residue rolls back replacement', db.get<{text: string}>(
      'SELECT text FROM sources WHERE source_id=?', [residue])?.text, residueText)
    eq(driver + ': residue preserves trigger', triggerDdlHash(eraseTriggerDdl(db)), triggerDdlHash(ddlBefore))
  }
  removeHit()
  requestErase(db, input)
  beginErase(db, input)
  const verified = eraseSourceContent(db, input)
  addHit()
  throws(driver + ': changed index before completion', () =>
    completeErase(db, { ...input, proofDigest: eraseProofDigest(verified) }), 'E_FTS_CHANGED')
  throws(driver + ': changed index before retry', () => eraseSourceContent(db, input), 'E_FTS_CHANGED')
  removeHit()
  const retry = eraseSourceContent(db, input)
  eq(driver + ': preserves verified samples', retry.ftsSamples, verified.ftsSamples)
  ok(driver + ': retry has samples', retry.ftsSamples > 0)
  completeErase(db, { ...input, proofDigest: eraseProofDigest(retry) })

  const marker = 'eraseuniquesentinelxk291'
  const basis = addSource(db, marker)
  const cleanText = '独立证据可以完整支持的事实'
  const legal = addSource(db, cleanText)
  const core = new Core({ db, config: {}, dataDir: dirs.at(-1)!, logger: log })
  const claim = await core.remember({ kind: 'fact', statement: marker, sourceIds: [basis], disclosure: 'public' })
  const independent = await core.remember({ kind: 'fact', statement: cleanText, sourceIds: [basis, legal], disclosure: 'public' })
  const personal = await core.capture({ platform: 'dsh', channel: 'web', sessionRef: 'personal-evidence',
    origin: 'user', kind: 'message', text: '用户独立提供的绿松石事实' })
  const mixed = await core.remember({ kind: 'fact', statement: '外部资料：' + marker + '；用户告知：用户独立提供的绿松石事实',
    sourceIds: [basis, personal.sourceId], disclosure: 'public' })
  const quote = await core.capture({ platform: 'dsh', channel: 'web', sessionRef: 'quotes',
    origin: 'user', kind: 'message', text: '第一次引用', quotedSourceRefs: [basis] })
  const nested = await core.capture({ platform: 'dsh', channel: 'web', sessionRef: 'quotes',
    origin: 'user', kind: 'message', text: '再次引用', quotedSourceRefs: [quote.sourceId] })
  const dependent = await core.remember({ kind: 'fact', statement: '引用形成的结论',
    sourceIds: [nested.sourceId], disclosure: 'public' })
  const clean = await core.remember({ kind: 'fact', statement: '独立来源的可修订内容', sourceIds: [personal.sourceId] })
  const refuseLate = async (label: string, write: () => Promise<unknown>) => {
    try {
      await rejects(write, /证据已撤回/)
      ok(driver + ': ' + label, true)
    } catch (error) {
      ok(driver + ': ' + label, false, String(error))
    }
  }
  const bySource = { sourceId: basis, by: OWNER }
  const raw = () => db.all("SELECT ref_id FROM fts_index WHERE raw_text LIKE ? OR bigram_text LIKE ?", ['%' + marker + '%', '%' + marker + '%'])
  ok(driver + ': initial marker in index', raw().length > 0)
  const belief = await core.remember({ kind: 'belief', statement: '两条证据形成的判断',
    sourceIds: [nested.sourceId, personal.sourceId], disclosure: 'public' })
  const conflict = await core.clash({ targetId: clean.artifactId!, text: '引文里的冲突', sourceIds: [nested.sourceId] })
  const references = [nested.sourceId, dependent.eventId, dependent.artifactId!, belief.artifactId!, conflict.eventId]
  const contextBefore = await core.context()
  ok(driver + ': belief visible before withdrawal', contextBefore.beliefs.some(item => item.artifactId === belief.artifactId))
  ok(driver + ': cognitive event visible before withdrawal',
    contextBefore.recentCognitiveChanges.some(item => item.statement.includes('引文里的冲突')))
  const visibleHeads = () => db.all(`SELECT a.artifact_id FROM artifacts a JOIN artifact_revisions r USING(artifact_id)
    WHERE r.revision=1 AND ${andHeadEvidenceSourcesActive()}`).map(row => row.artifact_id)
  ok(driver + ': nested evidence active at first', visibleHeads().includes(dependent.artifactId))
  const salienceIds = () => deriveSalienceNow(db).map(item => item.artifactId)
  const publicPersonal = await core.remember({ kind: 'fact', statement: '保持可见的个人事实',
    sourceIds: [personal.sourceId], disclosure: 'public' })
  ok(driver + ': panel keeps public personal fact', salienceIds().includes(publicPersonal.artifactId!))
  ensureProject(db, { projectId: 'erase-project', canonicalName: 'Erase' })
  const binding = { bindingId: 'erase-binding', projectId: 'erase-project' }
  bindSession(db, { ...binding, platform: 'desktop', sessionRef: 'erase-session', grantGeneration: 'g1' })
  const handoff = (seq: number, goal: string, ref?: { sourceId: string } | { digestId: string }) =>
    saveCheckpoint(db, { ...binding, fromSeq: seq, toSeq: seq, algorithmVersion: 'v1',
      digest: { bodyJson: JSON.stringify({ goal }), sourceIds: seq === 1 ? [] : [personal.sourceId] },
      revision: { currentGoal: goal, completed: [goal], blockers: [goal], nextSteps: [goal],
        dependencies: [goal], decisions: [goal], generator: 'rules:v1' },
      references: ref ? [{ itemKey: 'goal', ...ref }] : [] })
  const first = handoff(1, marker, { sourceId: basis })
  const second = handoff(2, marker, { digestId: first.digestId! })
  const third = handoff(3, marker, { digestId: second.digestId! })
  const legacyCloseout = saveCheckpoint(db, { ...binding, mode: 'manual', requestId: 'old-closeout',
    algorithmVersion: 'dev-closeout-v1', fromSeq: 4, toSeq: 4, digest: { bodyJson: '{"kind":"dev-closeout"}' },
    revision: { generator: 'dev-closeout/1234567', nextSteps: [marker] } })
  const unaffected = handoff(4, cleanText)
  ok(driver + ': readable linked digest', readDigestOfJob(db, third.jobId)?.bodyJson.includes(marker))
  logicalDelete(db, basis)
  eq(driver + ': inherited closeout unavailable after withdrawal', readDigestOfJob(db, legacyCloseout.jobId), null)
  eq(driver + ': withdrawn chain hidden on digest read', readDigestOfJob(db, third.jobId), null)
  eq(driver + ': replay checks stored digest', completeDigestJob({ db, jobId: third.jobId, attempts: 1,
    now: new Date(), bodyJson: '{}', sourceIds: [], autoEnabled: false }).status, 'authorization-changed')
  ok(driver + ': independent digest readable', readDigestOfJob(db, unaffected.jobId)?.bodyJson.includes(cleanText))
  throws(driver + ': refuse late chained handoff', () => handoff(5, marker, { digestId: third.digestId! }), '交接证据已撤回')
  ok(driver + ': panel omits withdrawn and nested evidence',
    !salienceIds().some(id => [claim.artifactId, mixed.artifactId, dependent.artifactId].includes(id)))
  ok(driver + ': panel omits restricted statements', !salienceIds().includes(clean.artifactId!))
  for (const scope of [undefined, { surface: 'personal' as const, platform: 'desktop' }]) {
    const batch = await core.fetch([...references, personal.sourceId], 4000, scope)
    eq(driver + ': withdrawn inputs hidden during fetch ' + (scope?.surface ?? 'legacy'),
      batch.items.map(item => item.type), [...references.map(() => 'missing'), 'source'])
  }
  const contextAfter = await core.context()
  eq(driver + ': withdrawn belief hidden', contextAfter.beliefs.length, 0)
  eq(driver + ': withdrawn cognitive event hidden', contextAfter.recentCognitiveChanges.length, 0)
  eq(driver + ': withdrawn belief missing from stances', (await core.stances({ kind: 'belief' })).items.length, 0)
  ok(driver + ': logical withdrawal filters quoted head', !visibleHeads().includes(dependent.artifactId))
  ok(driver + ': logical withdrawal filters final check', revisionHasDeletedExternalSource(db, dependent.artifactId!, 1))
  ok(driver + ': independent head visible', visibleHeads().includes(clean.artifactId))
  await refuseLate('inherited evidence blocked during logical withdrawal', () => core.revise({
    artifactId: dependent.artifactId!, refs: [clean.eventId], statement: '基于旧版的修订', sourceIds: [personal.sourceId],
  }))
  requestErase(db, bySource)
  beginErase(db, bySource)
  const linked = eraseSourceContent(db, bySource)
  const snapshots = db.all(`SELECT body_json, current_goal, completed_json, blockers_json, next_steps_json,
    dependencies_json, decisions_json FROM checkpoint_revisions r JOIN session_digests d ON r.origin_digest_id=d.digest_id
    WHERE r.checkpoint_id=? ORDER BY r.revision`, [unaffected.checkpointId])
  const [inherited] = snapshots.splice(3, 1)
  eq(driver + ': old inherited steps removed', inherited.next_steps_json, '[]')
  eq(driver + ': old dependent digest scrubbed', inherited.body_json, '{}')
  eq(driver + ': only independent handoff intact', snapshots.map(row => row.current_goal), [null, null, null, cleanText])
  eq(driver + ': independent digest intact', snapshots[3].body_json, JSON.stringify({ goal: cleanText }))
  for (const [index, snapshot] of snapshots.slice(0, 3).entries()) {
    eq(driver + ': erased digest and revision ' + index, Object.values(snapshot), ['{}', null, '[]', '[]', '[]', '[]', '[]'])
  }
  ok(driver + ': linked revisions checked', linked.checkedVersions >= 2)
  const withLateContent = (check: () => void) => db.transaction(() => {
    db.exec('SAVEPOINT late_content')
    try {
      db.exec('DROP TRIGGER trg_artifact_revisions_no_update')
      db.run('UPDATE artifact_revisions SET payload=? WHERE artifact_id=? AND revision=1',
        [JSON.stringify({ text: marker }), mixed.artifactId])
      check()
    } finally {
      db.exec('ROLLBACK TO late_content')
      db.exec('RELEASE late_content')
    }
  })
  withLateContent(() => throws(driver + ': late payload blocks completion with unchanged index', () =>
    completeErase(db, { ...bySource, proofDigest: eraseProofDigest(linked) }), 'E_ERASE_PROJECTION_CHANGED'))
  completeErase(db, { ...bySource, proofDigest: eraseProofDigest(linked) })
  withLateContent(() => {
    eq(driver + ': late payload invalidates proof readback', eraseStatusOf(db, basis), 'needs_verification')
    throws(driver + ': drift cannot open a conflicting completion', () => claimErase(db, bySource), 'E_ERASE_PROOF_DRIFT')
  })
  db.exec('SAVEPOINT late_index')
  try {
    db.run('UPDATE fts_index SET bigram_text=? WHERE ref_id=?', [marker, mixed.artifactId])
    eq(driver + ': late index invalidates proof readback', eraseStatusOf(db, basis), 'needs_verification')
    db.run('DELETE FROM fts_index WHERE ref_id=?', [mixed.artifactId])
    eq(driver + ': lost head invalidates proof readback', eraseStatusOf(db, basis), 'needs_verification')
  } finally {
    db.exec('ROLLBACK TO late_index')
    db.exec('RELEASE late_index')
  }
  await refuseLate('late two-hop remember', () => core.remember({
    kind: 'fact', statement: marker, sourceIds: [nested.sourceId],
  }))
  await refuseLate('late event only', () => core.remember({ text: marker, sourceIds: [quote.sourceId] }))
  await refuseLate('old event cannot support revision', () => core.revise({
    artifactId: clean.artifactId!, refs: [claim.eventId], statement: marker, sourceIds: [personal.sourceId],
  }))
  eq(driver + ': proof remains valid after late writes', eraseStatusOf(db, basis), 'erased')
  const forgotten = await core.forget({ artifactId: claim.artifactId! })
  eq(driver + ': forget after physical erasure', forgotten.state, 'forgotten')
  db.transaction(() => Core.replayForgotten(db, [claim.artifactId!]))
  eq(driver + ': replay preserves proof after forget', eraseStatusOf(db, basis), 'erased')
  await refuseLate('empty status cannot restore withdrawn claim', () => core.revise({
    artifactId: claim.artifactId!, restore: true, statement: marker, refs: [clean.eventId], sourceIds: [personal.sourceId],
  }))
  const updated = await core.revise({ artifactId: clean.artifactId!, refs: [clean.eventId],
    statement: '独立证据允许继续修订', sourceIds: [personal.sourceId] })
  eq(driver + ': independent revision accepted', updated.revision, 2)
  throws(driver + ': late diary rejected through revision', () => upsertDiary(db, {
    scope: { surface: 'personal', platform: 'desktop' }, localDate: '2026-12-16',
    periodStart: 0, periodEnd: 100, timezone: 'Asia/Shanghai', body: marker,
    sourceRefs: [{ refType: 'artifact', refId: claim.artifactId!, refRevision: 1 }],
    algorithmVersion: 'fixture', contentHash: 'late', sourceDigest: 'late', now: new Date().toISOString(),
  }), '日记证据已撤回')
  eq(driver + ': late digest refused before write', completeDigestJob({
    db, jobId: 'late-digest', attempts: 1, now: new Date(), bodyJson: JSON.stringify({ marker }),
    sourceIds: [basis], autoEnabled: false,
  }).status, 'authorization-changed')
  rebuildFtsIndex(db)
  eq(driver + ': independent raw query', raw().length, 0)
  eq(driver + ': independent match query', db.all('SELECT ref_id FROM fts_index WHERE fts_index MATCH ?', [marker]).length, 0)
  eq(driver + ': no artifact payload', db.all("SELECT 1 FROM artifact_revisions WHERE artifact_id=? AND statement<>''", [claim.artifactId]).length, 0)
  eq(driver + ': independent statement kept', db.get('SELECT statement FROM artifact_revisions WHERE artifact_id=? ORDER BY revision DESC LIMIT 1', [independent.artifactId])?.statement, cleanText)
  const recalled = await core.recall({ text: '绿松石', limit: 10 }, { surface: 'personal', platform: 'desktop' })
  ok(driver + ': panel shows independently rebuilt version', salienceIds().includes(mixed.artifactId!))
  ok(driver + ': clean new revision recalled', recalled.results.some(item => item.artifactId === mixed.artifactId))
  eq(driver + ': mixed fact has just legitimate evidence', db.all(
    'SELECT source_id FROM artifact_evidence WHERE artifact_id=? AND revision=2', [mixed.artifactId]).map(item => item.source_id).join(), personal.sourceId)
  eq(driver + ': old mixed revision cleared', db.get(
    'SELECT statement FROM artifact_revisions WHERE artifact_id=? AND revision=1', [mixed.artifactId])?.statement, '')

  const concurrent = await openDatabase({ file, driverPreference: driver, logger: log })
  try {
    throws(driver + ': late failure cannot replace completion', () =>
      failErase(concurrent.db, { ...bySource, stage: 'erase', errorCode: 'E_BUSY' }), 'E_ERASE_NOT_PENDING')
    eq(driver + ': completion persists', eraseStatusOf(concurrent.db, basis), 'erased')
  } finally { concurrent.db.close() }
  throws(driver + ': duplicate completion blocked in database', () => db.prepare(
    "INSERT INTO external_source_erase_events(source_id,action,stage,at,by,proof_digest) VALUES (?,'erased','verified-v3',?,?,?)"
  ).run(basis, new Date().toISOString(), OWNER, 'b'.repeat(64)), 'UNIQUE constraint failed: external_source_erase_events.source_id')

  const leased = addSource(db, 'isolated lease test')
  logicalDelete(db, leased)
  const firstLease = { sourceId: leased, by: OWNER, now: new Date('2026-01-01') }
  const firstClaim = claimErase(db, firstLease)!
  const started = beginErase(db, { ...firstLease, attempt: firstClaim.eraseEventId })
  eq(driver + ': legacy begin does not reset an active lease', started.eraseEventId, firstClaim.eraseEventId)
  eq(driver + ': another simultaneous claim refused', claimErase(db, firstLease), null)
  const timeout = { ...firstLease, now: new Date('2026-01-01T00:02:00Z') }
  const late = { ...timeout, attempt: firstClaim.eraseEventId }
  const rival = await openDatabase({ file, driverPreference: driver, logger: log })
  try {
    eq(driver + ': competing connection blocked during lease', claimErase(rival.db, {
      ...firstLease, now: new Date('2026-01-01T00:01:59Z'),
    }), null)
    throws(driver + ': expired worker cannot clean before takeover', () =>
      eraseSourceContent(db, late), 'E_ERASE_ATTEMPT_EXPIRED')
    throws(driver + ': expired worker cannot fail before takeover', () =>
      failErase(db, { ...late, stage: 'erase', errorCode: 'E_BUSY' }), 'E_ERASE_ATTEMPT_EXPIRED')
  } finally { rival.db.close() }
  const nextClaim = claimErase(db, timeout)!
  throws(driver + ': expired claim cannot write failure', () => failErase(db, {
    ...firstLease, attempt: firstClaim.eraseEventId, stage: 'erase', errorCode: 'E_BUSY',
  }), 'E_ERASE_ATTEMPT_EXPIRED')
  const pass = { ...timeout, attempt: nextClaim.eraseEventId }
  const leasedProof = eraseSourceContent(db, { ...pass, now: new Date('2026-01-01T00:03:59Z') })
  const finish = { ...pass, proofDigest: eraseProofDigest(leasedProof) }
  throws(driver + ': expired worker cannot certify after cleanup', () =>
    completeErase(db, { ...finish, now: new Date('2026-01-01T00:04:00Z') }), 'E_ERASE_ATTEMPT_EXPIRED')
  const replacement = claimErase(db, { ...timeout, now: new Date('2026-01-01T00:04:00Z') })!
  const resumed = { ...pass, attempt: replacement.eraseEventId, now: new Date('2026-01-01T00:04:01Z') }
  const resumedProof = eraseSourceContent(db, resumed)
  completeErase(db, { ...resumed, proofDigest: eraseProofDigest(resumedProof) })
  eq(driver + ': terminal completion is idempotent', claimErase(db, firstLease), null)

  const legacy = addSource(db, 'old-original-marker')
  const legacyOptions = { sourceId: legacy, by: OWNER }
  logicalDelete(db, legacy)
  requestErase(db, legacyOptions)
  db.transaction(() => {
    const ddl = eraseTriggerDdl(db)
    for (const trigger of ddl) db.exec('DROP TRIGGER ' + JSON.stringify(trigger.name))
    db.prepare("UPDATE sources SET text='[erased]' WHERE source_id=?").run(legacy)
    for (const trigger of ddl) db.exec(trigger.sql)
  })
  db.prepare(`INSERT INTO external_source_erase_events(source_id,action,stage,at,by,proof_digest)
    VALUES (?,'erased','verified',?,?,?)`).run(legacy, new Date().toISOString(), OWNER, 'c'.repeat(64))
  eq(driver + ': legacy success requires checks', eraseStatusOf(db, legacy), 'needs_verification')
  requestErase(db, legacyOptions)
  beginErase(db, legacyOptions)
  const legacyReview = eraseSourceContent(db, legacyOptions)
  eq(driver + ': missing historical sample is not a zero hit', legacyReview.ftsHits, null)
  eq(driver + ': missing historical sample remains explicit', legacyReview.ftsSamples, null)
  throws(driver + ': missing sample blocks final proof', () =>
    completeErase(db, { ...legacyOptions, proofDigest: eraseProofDigest(legacyReview) }), 'E_ERASE_SAMPLE_UNAVAILABLE')
  failErase(db, { ...legacyOptions, stage: 'verify', errorCode: 'E_ERASE_SAMPLE_UNAVAILABLE' })
  eq(driver + ': remains unverified after incomplete review', eraseStatusOf(db, legacy), 'needs_verification')

  const recheck = claimErase(db, legacyOptions)!
  const resample = { ...legacyOptions, attempt: recheck.eraseEventId, verificationText: 'old-original-marker' }
  throws(driver + ': mismatched historical original refused', () =>
    eraseSourceContent(db, { ...resample, verificationText: 'different text' }), 'E_ERASE_ORIGINAL_MISMATCH')
  const resampled = eraseSourceContent(db, resample)
  ok(driver + ': fresh samples recorded', (resampled.ftsSamples ?? 0) > 0)
  completeErase(db, { ...resample, proofDigest: eraseProofDigest(resampled) })
  eq(driver + ': historical proof superseded', eraseStatusOf(db, legacy), 'erased')
  eq(driver + ': old and current proof both retained', db.all(
    "SELECT stage FROM external_source_erase_events WHERE source_id=? AND action='erased' ORDER BY erase_event_id",
    [legacy]).map(row => row.stage), ['verified', 'verified-v3'])
  eq(driver + ': original stays erased after resampling', db.get('SELECT text FROM sources WHERE source_id=?', [legacy])?.text, '[erased]')

  const longText = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥春夏秋冬东南西北中发白红黄蓝绿紫黑白金木水火土风云雷电山林河海'
  const longId = addSource(db, longText)
  upsertDiary(db, { scope: { surface: 'personal', platform: 'desktop' },
    localDate: '2026-12-17', periodStart: 0, periodEnd: 1000, timezone: 'Asia/Shanghai',
    body: '序'.repeat(2100) + longText, sourceRefs: [], algorithmVersion: 'fixture',
    contentHash: 'long', sourceDigest: 'long', now: new Date().toISOString() })
  logicalDelete(db, longId)
  const blocked = { sourceId: longId, by: OWNER }
  requestErase(db, blocked)
  beginErase(db, blocked)
  throws(driver + ': unlinked long diary tail blocks proof', () => eraseSourceContent(db, blocked), 'E_FTS_RESIDUE')
  eq(driver + ': no successful proof on long diary tail', eraseStatusOf(db, longId), 'erase_pending')

  // 崩溃恢复：pending 状态下重开数据库，仍可继续。
  const text3 = '第三段外部正文，唯一标记 ERASE-MARKER-9933。'
  const source3 = addSource(db, text3)
  logicalDelete(db, source3)
  requestErase(db, { sourceId: source3, by: OWNER })
  await db.close()
  const reopened = await openDatabase({ file, driverPreference: driver, logger: log })
  migrate(reopened.db, log)
  eq(`${driver}: pending survives reopen`, eraseStatusOf(reopened.db, source3), 'erase_pending')
  beginErase(reopened.db, { sourceId: source3, by: OWNER })
  const proof3 = eraseSourceContent(reopened.db, { sourceId: source3, by: OWNER })
  completeErase(reopened.db, { sourceId: source3, by: OWNER, proofDigest: eraseProofDigest(proof3) })
  eq(`${driver}: recovered erased`, eraseStatusOf(reopened.db, source3), 'erased')
  const checkBackup = () => checkDatabaseFile({ file, expectedVersion: SCHEMA_VERSION, personaId: 'main' })
  ok(`${driver}: complete erase records pass backup checks`, checkBackup().ok)
  reopened.db.run('UPDATE fts_index SET raw_text=? WHERE ref_id=?', [marker, mixed.artifactId])
  const drift = checkBackup()
  ok(driver + ': backup rejects changed index after verified erase', drift.problems.some(item => item.code === 'erase-state'))
  ok(driver + ': rejected proof does not expose marker', !JSON.stringify(drift).includes(marker))
  reopened.db.run('UPDATE fts_index SET raw_text=(SELECT statement FROM artifact_revisions WHERE artifact_id=? AND revision=2) WHERE ref_id=?',
    [mixed.artifactId, mixed.artifactId])
  ok(driver + ': corrected head matches proof again', checkBackup().ok)
  const pendingText = '独立的未完成擦除样例 ERASE-PENDING-8821'
  const unfinished = addSource(reopened.db, pendingText)
  logicalDelete(reopened.db, unfinished)
  requestErase(reopened.db, { sourceId: unfinished, by: OWNER })
  ok(`${driver}: pending erase remains restorable`, checkBackup().ok)
  reopened.db.prepare(`INSERT INTO external_source_erase_events(source_id,action,at,by,proof_digest)
    VALUES (?,'erased',?,?,?)`).run(unfinished, new Date().toISOString(), OWNER, 'a'.repeat(64))
  const rejected = checkBackup()
  ok(`${driver}: original content conflicts with completion`, rejected.problems.some(item => item.code === 'erase-state'))
  ok(`${driver}: check keeps original text private`, !JSON.stringify(rejected).includes(pendingText))
  await reopened.db.close()
}

async function main(): Promise<void> {
  const drivers = ['node:sqlite', 'better-sqlite3']
  for (const driver of drivers) {
    try {
      for (const point of ['after-claim', 'before-commit', 'after-commit']) await interruptWorker(driver, point)
      await scenario(driver)
    } catch (error) {
      failed += 1
      console.log(`  FAIL ${driver} scenario crashed -> ${(error as Error).message}`)
    }
  }
}

main().then(() => {
  for (const dir of dirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows 句柄延迟释放 */ }
  }
  console.log(`[P5-R-3a external-source-erase] ${passed} 通过 ${failed} 失败`)
  process.exit(failed === 0 ? 0 : 1)
}).catch(error => {
  console.error(error)
  process.exit(1)
})

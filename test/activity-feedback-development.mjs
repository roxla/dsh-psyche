import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Core, dispatchWebActivity, migrate, openDatabase, readActivityReflections, readActivityTrace, reconcileIntentions,
  requestExternalSourceDeletion, writeActivityFeedback } from 'dsh-psyche-core'

const dir = mkdtempSync(join(tmpdir(), 'psyche-activity-feedback-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3') })
try {
  const core = new Core({ db, dataDir: dir, config: {} })
  const seed = await core.importWebSource({ url: 'https://example.com/feedback-seed', title: '案例依据', text: '反馈开发测试依据。',
    fetchedAt: new Date().toISOString(), publishedAt: null, extraction: 'text/plain', createdBy: 'os:fixture' })
  const intentionId = 'int:activity-feedback'
  const now = Date.now()
  reconcileIntentions(db, { personaId: 'main', now: new Date(now).toISOString(), candidates: [{ intentionId,
    attentionId: 'att:activity-feedback', kind: 'open-plan', scope: { kind: 'personal' }, title: '选择适合的阅读方式', score: 0.8,
    evidenceIds: [seed.sourceId], createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 3600_000).toISOString() }],
  decisions: [{ intentionId, choice: 'internal', reason: 'selected' }] })

  const legacy = randomUUID()
  db.exec(`ALTER TABLE activity_runs DROP COLUMN policy_adoption; ALTER TABLE activity_runs DROP COLUMN policy_id;
    DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events; ALTER TABLE qq_reply_outbox DROP COLUMN prefer_voice; DROP TABLE web_activity_schedule; DROP TABLE activity_budget_runs; DROP TABLE activity_budget_policy; DROP TABLE project_compaction_receipts; DROP TABLE project_checkpoint_submissions; DROP TABLE activity_read_policies; DROP TABLE activity_feedback; ALTER TABLE activity_runs DROP COLUMN execution_mode;
    DELETE FROM schema_migrations WHERE version>=54; PRAGMA user_version=53;`)
  db.run(`INSERT INTO activity_runs (activity_id,persona_id,intention_id,intention_revision,action,provider,request_key,goal_hash,status,
    started_at,deadline,finished_at) VALUES (?,'main',?,1,'read-public-page','fixture','legacy','legacy','unknown',?,?,?)`,
  [legacy, intentionId, now - 30_000, now - 500, now - 900])
  db.exec('CREATE TABLE activity_feedback(test_conflict)')
  assert.throws(() => migrate(db), /already exists/iu)
  assert.equal(db.userVersion(), 53)
  assert.equal(db.get("SELECT name FROM pragma_table_info('activity_runs') WHERE name='execution_mode'"), undefined)
  db.exec('DROP TABLE activity_feedback')
  const [migrated] = migrate(db)
  assert.equal(migrated.version, 54)
  const backup = new DatabaseSync(migrated.backupFile, { readOnly: true })
  try {
    assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 53)
    assert.ok(backup.prepare('SELECT 1 FROM activity_runs WHERE activity_id=?').get(legacy))
  } finally { backup.close() }
  assert.equal(readActivityTrace(db, now).items.find(item => item.id === legacy).executionMode, null)

  let count = 0
  const owner = `host:owner:${'a'.repeat(64)}`
  const authorize = () => {}
  const rate = (id, rating, revision = 0) => writeActivityFeedback(db, { id, rating, revision, ownerId: owner }, authorize)
  const write = async (executionMode, slug, text, rating) => {
    const url = `https://example.com/${slug}`
    const launched = now - 5_000 + count++
    const run = dispatchWebActivity(db, { personaId: 'main', intentionId, intentionRevision: 1, provider: 'fixture', url,
      goal: '核对反馈', now: launched, limit: 20, executionMode }, authorize)
    const result = await core.importWebSource({ url, title: slug, text, fetchedAt: new Date().toISOString(), publishedAt: null,
      extraction: 'text/plain', createdBy: 'os:fixture', provider: run.provider }, authorize, run)
    assert.equal(rate(run.id, rating).revision, 1)
    return { id: run.id, sourceId: result.sourceId }
  }
  assert.throws(() => rate(legacy, 'helpful'), /ECOSYSTEM_ACTIVITY_UNAVAILABLE/u)
  const first = await write('immediate', 'first', '第一份有根据的内容', 'helpful')
  assert.equal(readActivityReflections(db, now)[0].status, 'observing')
  await write('immediate', 'second', '第二份有根据的内容', 'unhelpful')
  const third = await write('scheduled', 'third', '第三份有根据的内容', 'helpful')
  await write('scheduled', 'fourth', '第四份有根据的内容', 'helpful')
  const result = readActivityReflections(db, now)[0]
  assert.equal(result.status, 'ready-for-review')
  assert.equal(result.outcomes.scheduled.helpful, 2)
  assert.equal(result.outcomes.immediate.helpful, 1)
  assert.equal(result.samples.length, 4)
  await write('scheduled', 'uncertain', '一份需要继续观察的内容', 'uncertain')
  await write('scheduled', 'duplicate', '第四份有根据的内容', 'helpful')
  assert.deepEqual(readActivityReflections(db, now)[0].outcomes.scheduled, { helpful: 2, unhelpful: 0, uncertain: 1 })
  assert.throws(() => rate(first.id, 'unhelpful'), /ECOSYSTEM_REVISION_CONFLICT/u)
  assert.throws(() => db.run('DELETE FROM activity_feedback WHERE activity_id=?', [first.id]), /append-only/iu)
  assert.deepEqual(rate(first.id, 'withdrawn', 1), { revision: 2, rating: 'withdrawn' })
  assert.equal(readActivityReflections(db, now)[0].status, 'observing')

  requestExternalSourceDeletion(db, { sourceId: third.sourceId, action: 'delete', by: 'os:fixture' })
  assert.ok(readActivityReflections(db, now)[0].samples.every(sample => sample.id !== third.id))
  assert.equal(readActivityTrace(db, now).items.find(item => item.id === third.id).feedback, null)
  assert.throws(() => rate(third.id, 'unhelpful', 1), /ECOSYSTEM_ACTIVITY_UNAVAILABLE/u)
  assert.equal(rate(third.id, 'withdrawn', 1).revision, 2)
  assert.equal(db.get('PRAGMA foreign_key_check'), undefined)
  console.log('Activity feedback development PASS: v53 snapshot, rollback, append-only feedback, comparison, deduplication and withdrawal')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

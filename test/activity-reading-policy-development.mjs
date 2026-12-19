import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Core, migrate, openDatabase, readActivityReadingPolicy, readActivityReadingPolicyReview, reconcileIntentions,
  writeActivityFeedback, writeActivityReadingPolicy } from 'dsh-psyche-core'
import { createWebParticipant } from 'dsh-psyche-web'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { ActivityForeground, prepareDeferredWebActivity, runWebActivity, webActivityReflectionExport,
  WEB_ACTIVITY_PROVIDER } from '../dist/lib/web-activity.js'

const root = mkdtempSync(join(tmpdir(), 'psyche-reading-rule-'))
const { db } = await openDatabase({ file: join(root, 'memory.sqlite3') })
const core = new Core({ db, dataDir: root, config: {} })
const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true })
const foreground = new ActivityForeground()
const target = { intentionId: 'int:reading-policy', provider: WEB_ACTIVITY_PROVIDER }
const owner = `host:owner:${'a'.repeat(64)}`
const now = () => Date.now()
const current = () => true
const authorize = () => {}
const set = (revision, preferredMode, reviewHash) => writeActivityReadingPolicy(db, { ...target, revision, preferredMode,
  reviewHash, ownerId: owner }, authorize)
try {
  db.exec(`ALTER TABLE activity_runs DROP COLUMN policy_adoption; ALTER TABLE activity_runs DROP COLUMN policy_id;
    DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events; ALTER TABLE qq_reply_outbox DROP COLUMN prefer_voice; DROP TABLE web_activity_schedule; DROP TABLE activity_budget_runs; DROP TABLE activity_budget_policy; DROP TABLE project_compaction_receipts; DROP TABLE project_checkpoint_submissions; DROP TABLE activity_read_policies; DELETE FROM schema_migrations WHERE version>=55; PRAGMA user_version=54;`)
  const migration = migrate(db)[0]
  const copy = new DatabaseSync(migration.backupFile, { readOnly: true })
  try {
    assert.equal(copy.prepare('PRAGMA user_version').get().user_version, 54)
    assert.equal(copy.prepare("SELECT name FROM pragma_table_info('activity_runs') WHERE name='policy_id'").get(), undefined)
  } finally { copy.close() }

  const evidence = await core.importWebSource({ url: 'https://example.com/rule-seed', title: '实际用法依据', text: '这里是用于核对的来源。',
    createdBy: 'os:fixture', extraction: 'text/plain', publishedAt: null, fetchedAt: new Date().toISOString() })
  const start = new Date()
  reconcileIntentions(db, { personaId: 'main', now: start.toISOString(), candidates: [{ intentionId: target.intentionId,
    attentionId: 'att:reading-policy', kind: 'open-plan', scope: { kind: 'personal' }, title: '核对适当的阅读时机', score: 0.8,
    evidenceIds: [evidence.sourceId], createdAt: start.toISOString(), expiresAt: new Date(+start + 3600_000).toISOString() }],
  decisions: [{ intentionId: target.intentionId, choice: 'internal', reason: 'selected' }] })

  const web = createWebParticipant()
  let calls = 0
  const registration = runtime.register({ manifest: web.manifest, activate: () => ({ invoke(call) {
    calls++
    const { url } = call.input
    return { url, title: `结果 ${calls}`, text: `这次实际返回的不同内容 ${calls}。`, publishedAt: null, extraction: 'text/plain' }
  } }) }, true)
  await runtime.authorize(registration.registrationId, 1)
  const participant = runtime.list().find(row => row.id === registration.registrationId)
  const input = (name) => ({ participantRevision: participant.revision, intentionId: target.intentionId, intentionRevision: 1,
    goal: '核对真实读取方式', url: `https://example.com/${name}` })
  const run = (name, executionMode, overridePolicyId) => runWebActivity({ ...input(name), core, runtime, foreground, current,
    id: participant.id, instanceId: participant.instanceId, executionMode, overridePolicyId, limit: 20, validateTarget: async url => url })
  const rate = (id, revision, rating) => writeActivityFeedback(db, { id, rating, revision, ownerId: owner }, authorize)

  assert.throws(() => set(0, 'scheduled', 'absent'), /ECOSYSTEM_ACTIVITY_POLICY_EVIDENCE/u)
  const samples = []
  for (const mode of ['immediate', 'immediate', 'scheduled', 'scheduled']) {
    const value = await run(`sample-${samples.length}`, mode)
    samples.push(value.activityId)
    rate(value.activityId, 0, 'helpful')
  }
  const review = readActivityReadingPolicyReview(db, target, now())
  assert.equal(review.evidence.length, 4)
  assert.throws(() => set(0, 'scheduled', 'stale'), /ECOSYSTEM_ACTIVITY_POLICY_EVIDENCE/u)
  const preferred = set(0, 'scheduled', review.hash)
  assert.equal(preferred.state, 'active')
  assert.throws(() => set(0, 'immediate', review.hash), /ECOSYSTEM_REVISION_CONFLICT/u)
  await assert.rejects(run('not-approved-as-immediate', 'immediate'), /ECOSYSTEM_ACTIVITY_POLICY_PREFERS_SCHEDULE/u)
  await assert.rejects(run('stale-override', 'immediate', 'stale'), /ECOSYSTEM_ACTIVITY_POLICY_PREFERS_SCHEDULE/u)
  assert.equal(calls, 4)
  prepareDeferredWebActivity(core, runtime, participant.id, participant.instanceId, input('selected-schedule'), 20)
  const adopted = await run('selected-schedule', 'scheduled')
  const audit = id => db.get('SELECT policy_id, policy_adoption FROM activity_runs WHERE activity_id=?', [id])
  assert.deepEqual({ ...audit(adopted.activityId) }, { policy_id: preferred.id, policy_adoption: 'applied' })
  const overridden = await run('explicit-override', 'immediate', preferred.id)
  assert.deepEqual({ ...audit(overridden.activityId) }, { policy_id: preferred.id, policy_adoption: 'overridden' })
  rate(adopted.activityId, 0, 'helpful')
  rate(overridden.activityId, 0, 'unhelpful')
  const exported = () => webActivityReflectionExport(db, now()).content.trim().split('\n').map(line => JSON.parse(line))
  const activeExport = exported()
  const policyRecord = activeExport.find(row => row.kind === 'reading-policy')
  assert.deepEqual(policyRecord.adoptedEvidence, review.evidence)
  const reflectionRecord = activeExport.find(row => row.kind === 'behavior-reflection')
  assert.equal(reflectionRecord.samples.find(item => item.id === adopted.activityId).policyAdoption, 'applied')
  assert.equal(reflectionRecord.samples.find(item => item.id === overridden.activityId).policyAdoption, 'overridden')
  assert.equal(reflectionRecord.samples.find(item => item.id === adopted.activityId).policyRevision, 1)
  assert.ok(!JSON.stringify(activeExport).includes(review.hash))
  rate(samples[0], 1, 'withdrawn')
  assert.equal(readActivityReadingPolicy(db, target, now()).state, 'unavailable')
  assert.equal(exported().find(row => row.kind === 'reading-policy').adoptedEvidence, undefined)
  assert.ok(exported().find(row => row.kind === 'behavior-reflection').samples.every(sample => sample.id !== samples[0]))
  const later = await run('no-current-basis', 'immediate')
  assert.equal(audit(later.activityId).policy_id, null)
  assert.equal(set(1, null).state, 'revoked')
  assert.equal(exported().find(row => row.kind === 'reading-policy').state, 'revoked')
  assert.equal(db.get('PRAGMA foreign_key_check'), undefined)
  console.log('Activity reading policy development PASS: confirmed revisions, production gate, adoption and evidence withdrawal')
} finally {
  foreground.stop()
  await runtime.dispose()
  db.close()
  rmSync(root, { recursive: true, force: true })
}

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ActivityBudgetExceededError, Core, migrate, openDatabase, readActivityBudget, readActivityBudgetLimits,
  runBudgetedActivity, setActivityBudgetPolicy } from 'dsh-psyche-core'

const folder = mkdtempSync(join(tmpdir(), 'psyche-unified-budget-'))
const file = join(folder, 'memory.sqlite3')
const { db } = await openDatabase({ file })
let peer
let child
const idle = new AbortController().signal
const use = (database, action, invoke, controls, signal = idle) =>
  runBudgetedActivity(database, () => readActivityBudgetLimits(database), action, signal, invoke, controls)
const view = () => readActivityBudget(db, readActivityBudgetLimits(db)).used

try {
  db.exec('DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events; ALTER TABLE qq_reply_outbox DROP COLUMN prefer_voice; DROP TABLE web_activity_schedule; DROP TABLE activity_budget_runs; DROP TABLE activity_budget_policy; DELETE FROM schema_migrations WHERE version>=58; PRAGMA user_version=57;')
  const core = new Core({ db, config: {}, dataDir: folder })
  const source = await core.importWebSource({ url: 'https://example.com/activity-budget-evidence', title: 'Prior evidence',
    text: 'Existing source must survive the migration.', fetchedAt: new Date().toISOString(), publishedAt: null,
    extraction: 'text/plain', createdBy: 'os:1000' })
  const [upgrade] = migrate(db)
  assert.equal(upgrade.version, 58)
  const backup = new DatabaseSync(upgrade.backupFile, { readOnly: true })
  try {
    assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 57)
    assert.equal(backup.prepare('SELECT source_id FROM sources WHERE source_id=?').get(source.sourceId).source_id, source.sourceId)
  } finally { backup.close() }
  assert.equal(db.get('SELECT source_id FROM sources WHERE source_id=?', [source.sourceId]).source_id, source.sourceId)
  assert.equal(db.tableCount(), 101)

  peer = (await openDatabase({ file })).db
  setActivityBudgetPolicy(db, { actions: 16, concurrency: 1 })
  assert.equal(readActivityBudgetLimits(peer).concurrency, 1)
  const pending = Promise.withResolvers()
  const controller = new AbortController()
  const running = use(db, 'voice-clone', () => pending.promise, undefined, controller.signal)
  assert.equal(view().concurrency, 1)
  setActivityBudgetPolicy(peer, { actions: 1, concurrency: 2 })
  await assert.rejects(use(peer, 'read-public-page', () => assert.fail('held action budget bypassed')),
    error => error instanceof ActivityBudgetExceededError && error.limit === 'concurrency')
  setActivityBudgetPolicy(peer, { actions: 16, concurrency: 1 })
  controller.abort()
  await assert.rejects(use(peer, 'read-public-page', () => assert.fail('second operation entered')), ActivityBudgetExceededError)
  pending.resolve('late')
  await assert.rejects(running, { name: 'AbortError' })
  assert.equal(view().concurrency, 0)
  assert.equal(view().audioGenerations, 1)
  assert.equal(view().unknown, 1)

  await assert.rejects(use(peer, 'read-public-page', () => assert.fail('pre-dispatch operation entered'), {
    prepare() { throw new Error('authority-revoked') },
  }), /authority-revoked/)
  assert.equal(view().web, 0)
  assert.equal(await use(db, 'video-probe', () => 'metadata'), 'metadata')
  assert.equal(view().videos, 1)
  await use(db, 'proactive-send', () => 'known rejected', { outcome: () => ({ state: 'refunded' }) })
  assert.equal(view().proactiveMessages, 0)
  await use(peer, 'model-call', () => '', {
    modelReservation: { modelTokens: 200, estimatedMicroCny: null },
    outcome: () => ({ state: 'consumed', modelUsage: { modelTokens: 40, estimatedMicroCny: null } }),
  })
  assert.equal(view().modelCalls, 1)
  assert.equal(view().modelTokens, 40)
  assert.equal(view().modelPriceUnknown, 1)
  assert.throws(() => peer.run("UPDATE activity_budget_runs SET state='unknown' WHERE state='consumed'"), /invalid activity budget transition/)

  const worker = `
    import { openDatabase, readActivityBudgetLimits, runBudgetedActivity } from 'dsh-psyche-core';
    const { db } = await openDatabase({ file: process.argv[1] });
    await runBudgetedActivity(db, readActivityBudgetLimits(db), 'proactive-send', new AbortController().signal, () => {
      process.send('dispatched');
      return new Promise(resolve => setTimeout(resolve, 60_000));
    });
  `
  child = spawn(process.execPath, ['--input-type=module', '-e', worker, file], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const closed = once(child, 'exit')
  const [message] = await Promise.race([once(child, 'message'), closed.then(() => { throw new Error('child exited before dispatch') })])
  assert.equal(message, 'dispatched')
  await assert.rejects(use(peer, 'read-public-page', () => assert.fail('cross-process operation entered')), ActivityBudgetExceededError)
  child.kill()
  await closed
  child = undefined
  assert.equal(await use(peer, 'read-public-page', () => 'read'), 'read')
  assert.equal(view().proactiveMessages, 1)
  assert.equal(view().unknown, 2)
  assert.equal(view().concurrency, 0)
  assert.deepEqual(db.all('SELECT state FROM activity_budget_runs ORDER BY rowid').map(row => row.state),
    ['unknown', 'refunded', 'consumed', 'refunded', 'consumed', 'unknown', 'consumed'])
  setActivityBudgetPolicy(peer, { actions: view().actions, concurrency: 3 })
  await assert.rejects(use(db, 'video-frame', () => assert.fail('global exhausted budget bypassed')),
    error => error instanceof ActivityBudgetExceededError && error.limit === 'daily')
  console.log('activity budget: migration, policy, shared limits, refund, settlement and cross-process recovery pass')
} finally {
  child?.kill()
  peer?.close()
  db.close()
  rmSync(folder, { recursive: true, force: true })
}

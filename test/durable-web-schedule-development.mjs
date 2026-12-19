import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { Core, dispatchWebActivity, migrate, openDatabase, reconcileIntentions, readActivityBudgetLimits,
  runBudgetedActivity, WEB_ACTIVITY_NO_PROGRESS } from 'dsh-psyche-core'
import { createWebParticipant } from 'dsh-psyche-web'
import { DurableWebSchedule } from '../dist/lib/durable-web-schedule.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { ActivityForeground, currentWebActivityProvider, runWebActivity } from '../dist/lib/web-activity.js'

const folder = mkdtempSync(join(tmpdir(), 'psyche-durable-web-'))
const file = join(folder, 'memory.sqlite3')
const day = 86_400_000
const actualNow = Date.now
let now = actualNow()
Date.now = () => now
const timers = new Map()
const clock = { now: () => now, after(ms, wake) {
  const id = Symbol()
  timers.set(id, { at: now + ms, wake })
  return () => timers.delete(id)
} }
const advance = async ms => {
  now += ms
  for (const [id, { at, wake }] of [...timers]) {
    if (at <= now && timers.delete(id)) wake()
  }
  await setImmediate()
}
const owner = 'host:owner:' + 'a'.repeat(64)
const identity = 'locked-persona-and-data-generation'
const target = { intentionId: 'int:durable-web', intentionRevision: 1, goal: 'Read approved resource',
  url: 'https://example.com/schedule?ref=fixture' }
const profiles = []
let calls = 0
let validations = 0
const start = async ({ path = file, root = folder, persona = identity, ownerId = owner, activate = true } = {}) => {
  const { db } = await openDatabase({ file: path })
  const core = new Core({ db, config: {}, dataDir: root })
  const foreground = new ActivityForeground()
  const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true, activityBudget: (action, signal, invoke, controls) =>
    runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, invoke, controls) })
  const participant = runtime.register({ manifest: createWebParticipant().manifest, activate: () => ({
    invoke(call) {
      calls++
      return { url: call.input.url, title: 'Observed page', text: 'A verified provider response.',
        extraction: 'text/plain', publishedAt: null }
    },
  }) }, true)
  const grant = async () => runtime.authorize(participant.registrationId, runtime.list()[0].revision)
  if (activate) await grant()
  const controller = new DurableWebSchedule({
    enabled: () => true, authority: () => ({ db, dataDir: root, owner: ownerId, identity: persona }),
    provider: () => currentWebActivityProvider(runtime),
    blocked: () => foreground.signal.aborted ? 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY' : null,
    run: ({ provider, signal, ...input }) => runWebActivity({ ...input, core, runtime, foreground, stop: signal,
      id: provider.id, instanceId: provider.instanceId, participantRevision: provider.revision, executionMode: 'scheduled',
      validateTarget: async value => { validations++; return new URL(value).href } }),
  }, clock)
  controller.wake()
  let closed = false
  const profile = { db, core, controller, grant, runtime,
    plan: (repeat = 1, repeatHours = 1) => controller.schedule(ownerId, target, currentWebActivityProvider(runtime), 1, repeat, repeatHours),
    async close() { if (!closed) { closed = true; await controller.dispose(); await runtime.dispose(); db.close() } },
  }
  profiles.push(profile)
  return profile
}
const dispatch = (db, job) => dispatchWebActivity(db, { ...target, personaId: 'main', now, provider: 'roxla.psyche-web',
  executionMode: 'scheduled', occurrence: { seriesId: job.id, index: 1 } }, () => undefined)

try {
  const first = await start()
  const evidence = await first.core.importWebSource({ url: 'https://example.com/evidence', title: 'Seed evidence',
    text: 'Evidence for the selected appointment.', fetchedAt: new Date(now).toISOString(), publishedAt: null,
    extraction: 'text/plain', createdBy: 'os:fixture' })
  reconcileIntentions(first.db, { personaId: 'main', now: new Date(now).toISOString(), candidates: [{
    intentionId: target.intentionId, attentionId: 'att:durable', kind: 'open-plan', scope: { kind: 'personal' },
    title: 'Read webpage', score: .8, evidenceIds: [evidence.sourceId], createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 12 * day).toISOString(),
  }], decisions: [{ intentionId: target.intentionId, choice: 'internal', reason: 'selected' }] })
  const initialProvider = currentWebActivityProvider(first.runtime)
  first.plan(2)
  first.controller.recheckIntention()
  assert.equal(first.controller.pendingState, 'scheduled')
  first.db.transaction(() => {
    first.db.run('UPDATE intentions SET revision=revision+1 WHERE intention_id=?', [target.intentionId])
    first.controller.recheckIntention()
    assert.equal(first.controller.hasPending, false)
    assert.equal(first.controller.view(owner).state, 'cancelled')
    assert.equal(first.controller.view(owner).reason, 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
    first.db.run('UPDATE intentions SET revision=revision-1 WHERE intention_id=?', [target.intentionId])
  })
  const plan = first.plan(2)
  const encrypted = first.db.get('SELECT consent FROM web_activity_schedule').consent
  assert.ok(!encrypted.includes(target.url) && !encrypted.includes(target.goal) && !encrypted.includes(owner))
  assert.equal(first.controller.view('other-owner'), null)
  await first.close()
  const restarting = await start({ activate: false })
  await advance(60_000)
  assert.equal(restarting.controller.view(owner).state, 'waiting')
  assert.equal(calls, 0)
  await restarting.grant()
  assert.notEqual(currentWebActivityProvider(restarting.runtime).instanceId, initialProvider.instanceId)
  const rival = await start()
  await advance(15_000)
  assert.equal(calls, 1, 'only one connection can claim the first occurrence')
  assert.equal(restarting.controller.view(owner).occurrence, 2)
  assert.equal(restarting.controller.view(owner).id, plan.id)
  await restarting.close()
  await rival.close()
  const recovered = await start()
  await advance(60 * 60_000)
  assert.equal(calls, 2)
  assert.equal(recovered.controller.view(owner).state, 'completed')

  const known = recovered.plan(2)
  await recovered.close()
  const crashed = (await openDatabase({ file })).db
  now += 60_000
  const knownRun = dispatch(crashed, known)
  const imported = new Core({ db: crashed, config: {}, dataDir: folder })
  await imported.importWebSource({ url: target.url, title: 'Committed before scheduler failure',
    text: 'Unique confirmed data.', fetchedAt: new Date(now).toISOString(), publishedAt: null,
    extraction: 'text/plain', createdBy: 'os:fixture', provider: 'roxla.psyche-web' }, () => undefined, knownRun)
  crashed.close()
  const settled = await start()
  await advance(1)
  assert.equal(settled.controller.view(owner).occurrence, 2)
  assert.equal(calls, 2, 'receipt advances without another provider call')
  assert.equal(settled.controller.cancel(owner, known.id), true)

  settled.plan(2)
  settled.db.run('UPDATE web_activity_schedule SET occurrence=2')
  await advance(60_000)
  assert.equal(settled.controller.view(owner).state, 'cancelled', 'the next occurrence requires the actual earlier success')
  assert.equal(calls, 2)

  const lost = settled.plan()
  await settled.close()
  const orphaned = (await openDatabase({ file })).db
  now += 60_000
  const orphan = dispatch(orphaned, lost)
  orphaned.close()
  const stopped = await start()
  await advance(61_000)
  assert.equal(stopped.controller.view(owner).state, 'unknown')
  assert.equal(stopped.db.get('SELECT status FROM activity_runs WHERE activity_id=?', [orphan.id]).status, 'unknown')
  assert.equal(calls, 2)
  assert.equal(validations, 2, 'unknown receipts stop before URL validation')

  stopped.plan()
  const backupFile = join(folder, 'snapshot.sqlite3')
  stopped.db.exec(`VACUUM INTO '${backupFile.replaceAll("'", "''")}'`)
  await stopped.close()
  const copied = await start({ path: backupFile, root: join(folder, 'restored') })
  await advance(60_000)
  assert.equal(copied.controller.view(owner), null)
  assert.equal(copied.db.get('SELECT state FROM web_activity_schedule').state, 'cancelled')
  await copied.close()
  const newOwner = await start({ ownerId: 'host:owner:' + 'b'.repeat(64) })
  await advance(1)
  assert.equal(newOwner.db.get('SELECT state FROM web_activity_schedule').state, 'cancelled')
  assert.equal(calls, 2)
  await newOwner.close()
  const timed = await start()
  timed.plan(2, 24)
  await advance(60_000)
  assert.equal(timed.controller.view(owner).occurrence, 2)
  await advance(day)
  assert.equal(calls, 3, 'expired intentions must not trigger the next occurrence')
  assert.equal(timed.controller.view(owner).reason, 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
  await timed.close()

  await advance(day)
  const repeated = await start()
  const authorizeSeries = (db, id, title) => {
    target.intentionId = id
    reconcileIntentions(db, { personaId: 'main', now: new Date(now).toISOString(), candidates: [{
      intentionId: id, attentionId: id.replace('int:', 'att:'), kind: 'open-plan', scope: { kind: 'personal' },
      title, score: .8, evidenceIds: [evidence.sourceId], createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + day).toISOString(),
    }], decisions: [{ intentionId: id, choice: 'internal', reason: 'selected' }] })
  }
  authorizeSeries(repeated.db, 'int:repeated-web', 'Verify page changes')
  const beforeRepeats = calls
  const validationsBeforeRepeats = validations
  const repetition = repeated.plan(4)
  await advance(60_000)
  await advance(60 * 60_000)
  await advance(60 * 60_000)
  assert.equal(repeated.controller.view(owner).occurrence, 4)
  await repeated.close()
  const repetitionAfterRestart = await start()
  await advance(60 * 60_000)
  assert.equal(calls, beforeRepeats + 3)
  assert.equal(validations, validationsBeforeRepeats + 3, 'the stall is detected before DNS validation')
  assert.equal(repetitionAfterRestart.controller.view(owner).id, repetition.id)
  assert.equal(repetitionAfterRestart.controller.view(owner).state, 'skipped')
  assert.equal(repetitionAfterRestart.controller.view(owner).reason, WEB_ACTIVITY_NO_PROGRESS)
  assert.equal(repetitionAfterRestart.db.get('SELECT COUNT(*) n FROM activity_runs WHERE intention_id=?', [target.intentionId]).n, 3)
  assert.throws(() => dispatchWebActivity(repetitionAfterRestart.db, { ...target,
    personaId: 'main', now, provider: 'roxla.psyche-web', executionMode: 'scheduled',
    occurrence: { seriesId: repetition.id, index: 4 },
  }, () => undefined), new RegExp(WEB_ACTIVITY_NO_PROGRESS))

  await advance(day)
  const callsBeforeChange = calls
  authorizeSeries(repetitionAfterRestart.db, 'int:repeated-web-changed', 'Recheck after material changes')
  repetitionAfterRestart.plan(4)
  await advance(60_000)
  await advance(60 * 60_000)
  await advance(60 * 60_000)
  await advance(1000)
  const newSource = await repetitionAfterRestart.core.importWebSource({ url: target.url, title: 'A changed snapshot',
    text: 'Independently observed newer evidence for the same page.', fetchedAt: new Date(now).toISOString(), publishedAt: null,
    extraction: 'text/plain', createdBy: 'os:fixture' })
  assert.equal(newSource.imported, true)
  await advance(60 * 60_000 - 1000)
  assert.equal(calls, callsBeforeChange + 4)
  assert.equal(repetitionAfterRestart.controller.view(owner).state, 'completed')
  await repetitionAfterRestart.close()

  const migrationFile = join(folder, 'previous.sqlite3')
  const { db: migrationDb } = await openDatabase({ file: migrationFile })
  try {
    migrationDb.exec(`DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events; ALTER TABLE qq_reply_outbox DROP COLUMN prefer_voice; DROP TABLE web_activity_schedule; DELETE FROM schema_migrations WHERE version>=60; PRAGMA user_version=59;
      CREATE TRIGGER stop_v60 BEFORE INSERT ON schema_migrations WHEN NEW.version=60 BEGIN SELECT RAISE(ABORT, 'blocked migration'); END`)
    assert.throws(() => migrate(migrationDb), /blocked migration/)
    assert.equal(migrationDb.userVersion(), 59)
    assert.equal(migrationDb.get("SELECT name FROM sqlite_master WHERE name='web_activity_schedule'"), undefined)
    migrationDb.exec('DROP TRIGGER stop_v60')
    const [applied] = migrate(migrationDb)
    const backup = new DatabaseSync(applied.backupFile, { readOnly: true })
    try { assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 59) } finally { backup.close() }
    assert.equal(migrationDb.userVersion(), 66)
  } finally { migrationDb.close() }
  console.log('Durable web scheduling development PASS: restart, authorization, cross-connection claims, receipts and migration rollback')
} finally {
  for (const profile of profiles.reverse()) await profile.close()
  Date.now = actualNow
  rmSync(folder, { recursive: true, force: true })
}

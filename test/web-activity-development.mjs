import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ACTIVITY_MAX_READS, Core, dispatchWebActivity, openDatabase, readActivityTrace, readDiaryReview, readWebActivity,
  readActivityBudgetLimits, reconcileIntentions, requestExternalSourceDeletion, runBudgetedActivity, setActivityBudgetPolicy } from 'dsh-psyche-core'
import { createWebParticipant } from 'dsh-psyche-web'
import { PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'
import { ecosystemRoute } from '../dist/lib/ecosystem-http.js'
import { runIntentionTick } from '../dist/lib/intention-tick.js'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { createCoreStateParticipant } from '../dist/lib/ecosystem-state.js'
import { authenticatedOwner, OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { AdminTokenHolder, checkAdminRequest, createAdminToken } from '../dist/lib/qq-admin-auth.js'
import { ActivityForeground, runWebActivity, WebActivityExecution, webActivityAvailability, webActivityStatus,
  webActivityTrace } from '../dist/lib/web-activity.js'
import { createOwnerHttpClient } from '../tools/lib/owner-http-client.mjs'

const root = mkdtempSync(join(tmpdir(), 'psyche-activity-'))
const file = join(root, 'memory.sqlite3')
let { db } = await openDatabase({ file })
const initial = new Core({ db, config: {}, dataDir: root })
const evidence = await initial.importWebSource({ url: 'https://example.com/evidence', title: 'Seed evidence',
  text: 'Publication that suggests a verifiable next step.', fetchedAt: new Date().toISOString(), publishedAt: null,
  extraction: 'text/plain', createdBy: 'os:1000' })
const intentionId = 'int:read-spec'
reconcileIntentions(db, { personaId: 'main', now: new Date().toISOString(),
  candidates: [{ intentionId, attentionId: 'att:open-plan:read-spec', kind: 'open-plan', scope: { kind: 'personal' },
    title: '查看后续章节', score: 0.8, evidenceIds: [evidence.sourceId], createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  decisions: [{ intentionId, choice: 'internal', reason: 'selected' }] })

db.close()
const prior = new DatabaseSync(file)
prior.exec(`DROP TABLE activity_feedback; DROP TABLE self_usage_calls; DROP TABLE activity_runs; DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events; ALTER TABLE qq_reply_outbox DROP COLUMN prefer_voice; DROP TABLE web_activity_schedule; DROP TABLE activity_budget_runs; DROP TABLE activity_budget_policy; DROP TABLE project_compaction_receipts; DROP TABLE project_checkpoint_submissions; DROP TABLE activity_read_policies;
  DELETE FROM schema_migrations WHERE version>=51; PRAGMA user_version=50;`)
prior.close()
const upgraded = await openDatabase({ file })
db = upgraded.db
assert.deepEqual(upgraded.applied.map(row => row.version), [51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66])
assert.equal(db.tableCount(), 101)
assert.equal(db.get('SELECT count(*) n FROM sources').n, 1)
assert.equal(db.get('SELECT count(*) n FROM intentions').n, 1)

let current = true
let limit
let validatedTargets = 0
const core = new Core({ db, config: {}, dataDir: root })
const foreground = new ActivityForeground()
const runtime = new EcosystemRuntime({ ready: () => current, permits: () => true,
  activityBudget: (action, signal, invoke, controls) => runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, invoke, controls) })
const web = createWebParticipant()
let calls = 0
let held = null
let heldValidation = null
const execution = new WebActivityExecution()
const handle = runtime.register({ manifest: web.manifest, activate() {
  return { async invoke(call) {
    calls++
    assert.deepEqual(Object.keys(call.input), ['url'])
    const pending = held
    if (pending) { pending.entered.resolve(); await pending.resume.promise }
    return { url: call.input.url, title: 'Read from the test Web provider', text: 'These actual result bytes are provider-scoped.',
      extraction: 'text/plain', publishedAt: null }
  } }
} }, true)
await runtime.authorize(handle.registrationId, runtime.list()[0].revision)
const participant = runtime.list()[0]
const stateId = runtime.register(createCoreStateParticipant(() => ({ initialized: true, writesFrozen: core.writesFrozen }),
  () => webActivityAvailability(runtime, current && !core.writesFrozen, limit)), true).registrationId
await runtime.authorize(stateId, 1)
const state = runtime.list().find(item => item.id === stateId)
const availability = async () => (await runtime.invokePublic(stateId, state.instanceId, PSYCHE_PROTOCOLS.activity,
  'availability', null)).output
const keys = generateKeyPairSync('ed25519')
const owner = new EcosystemOwner(keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'))
const admin = createAdminToken()
const route = ecosystemRoute({ runtime, current: () => current, owner,
  guard(request, response) {
    if (authenticatedOwner(request)?.isCurrent() || checkAdminRequest(request, { token: admin }).ok) return true
    response.writeHead(403).end('{}')
    return false
  },
  activityStatus: async () => ({ ...webActivityStatus(core, foreground, limit), requestId: execution.requestId }),
  activityTrace: async body => webActivityTrace(core, foreground, body, limit),
  activityReflectionDb: () => db,
  webLearningCore: () => core,
  diary: { database: () => db, canWrite: () => false },
  activityFeedbackDb: () => db,
  cancelActivity: requestId => execution.cancel(requestId),
  runActivity: (id, instanceId, body, stillCurrent, ownerSignal) => execution.run(body.requestId, stop => runWebActivity({
    core, runtime, foreground, current: stillCurrent, id, instanceId, stop: ownerSignal ? AbortSignal.any([stop, ownerSignal]) : stop,
    participantRevision: body.revision, intentionId: body.intentionId, intentionRevision: body.intentionRevision,
    goal: body.goal, url: body.url, limit,
    validateTarget: async (url, signal) => {
      const validating = heldValidation
      if (validating) { validating.entered.resolve(); await validating.resume.promise }
      signal.throwIfAborted()
      validatedTargets++
      return new URL(url).href
    } })),
})
const authority = new OwnerHttpAuthority(owner, new AdminTokenHolder())
authority.register(route)
const gateway = authority.gateway()
const server = createServer((req, res) => {
  const handler = req.url !== route.path || req.headers['x-psyche-owner-proof'] ? gateway : route
  void handler.handler(req, res)
})
await once(server.listen(0, '127.0.0.1'), 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
const ownerClient = createOwnerHttpClient(keys.privateKey, async (path, method, body, headers) => {
  const response = await fetch(`${origin}${path}`, { method, body: JSON.stringify(body), headers: { origin, ...headers } })
  return { status: response.status, body: await response.json() }
})

const command = async (operation, input) => (await ownerClient.call(route.path, { method: 'POST', token: await ownerClient.session(),
  body: { action: 'activity', protocol: PSYCHE_PROTOCOLS.activity, operation, input } })).body

async function post(command) {
  const response = await fetch(`${origin}${route.path}`, { method: 'POST', body: JSON.stringify(command),
    headers: { origin, 'content-type': 'application/json', 'x-psyche-admin': admin } })
  return response.json()
}

async function act(command) {
  const { epoch, deadline } = await post({ action: 'owner-challenge' })
  const nonce = randomUUID()
  const bytes = Buffer.from(JSON.stringify(['psyche-ecosystem-owner/v1', epoch, deadline, nonce, command]))
  return post({ ...command, ownerProof: { epoch, deadline, nonce, signature: sign(null, bytes, keys.privateKey).toString('base64url') } })
}

const action = (slug, extra = {}) => ({ action: 'run-web-activity', id: participant.id, instanceId: participant.instanceId,
  revision: participant.revision, intentionId, intentionRevision: 1,
  goal: 'Check the next verified step', url: `https://example.com/${slug}`, ...extra })
const execute = (slug, requestId = randomUUID()) => {
  const { action: _legacy, ...task } = action(slug, { requestId })
  return command('execute', task)
}
const countEvents = () => db.get("SELECT COUNT(*) n FROM events WHERE type='action_result'").n

try {
  const ownerManagement = { path: '/api/psyche/ecosystem', operations: ['status', 'execute', 'schedule', 'cancel', 'trace', 'reflection-export'] }
  assert.deepEqual(await availability(), { mode: 'manual', webReading: true, limit: ACTIVITY_MAX_READS, ownerManagement })
  await assert.rejects(runtime.invokePublic(stateId, state.instanceId, PSYCHE_PROTOCOLS.activity,
    'availability', { intentionId }), /INVALID_STATE_REQUEST/)
  await assert.rejects(runtime.invokePublic(stateId, state.instanceId, PSYCHE_PROTOCOLS.activity,
    'execute', { url: 'https://example.com/' }), /CAPABILITY_NOT_DECLARED/)
  assert.equal((await post(action('unsigned'))).error, 'ECOSYSTEM_OWNER_PROOF_REQUIRED')
  assert.equal((await post({ action: 'activity-status' })).error, 'ECOSYSTEM_OWNER_PROOF_REQUIRED')
  assert.equal((await act({ action: 'activity-reflection-export' })).error, 'ECOSYSTEM_OWNER_PROOF_REJECTED')
  assert.equal((await command('reflection-export', { reviewHash: 'caller-supplied' })).error, 'ECOSYSTEM_ACTIVITY_INVALID')
  assert.equal((await command('reflection-export', null)).artifact.count, 0)
  assert.equal((await act(action('stale-intention', { intentionRevision: 2 }))).error, 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
  assert.equal((await act(action('stale-provider', { revision: participant.revision + 1 }))).error, 'ECOSYSTEM_ACTIVITY_UNAVAILABLE')
  assert.equal(calls, 0)
  assert.deepEqual((await act({ action: 'activity-status' })).activity.intentions.map(entry => entry.intentionId), [intentionId])
  limit = 0
  assert.equal((await act({ action: 'activity-status' })).activity.limit, 0)
  assert.deepEqual(await availability(), { mode: 'manual', webReading: false, limit: 0, ownerManagement })
  assert.equal((await act(action('disabled', { limit: 100 }))).error, 'ECOSYSTEM_ACTIVITY_BUDGET')
  assert.equal(validatedTargets, 0)
  limit = 1
  setActivityBudgetPolicy(db, { actions: 0, concurrency: 4 })
  assert.equal((await act(action('shared-budget-blocked'))).error, 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET')
  assert.equal(db.get('SELECT count(*) n FROM activity_runs').n, 0)
  assert.equal(calls, 0)
  setActivityBudgetPolicy(db, { actions: 256, concurrency: 4 })
  const result = await execute('completed')
  assert.equal(result.ok, true, result.error)
  assert.ok(result.sourceId && result.activityId)
  const activity = db.get('SELECT status, source_id, event_id, started_at FROM activity_runs WHERE activity_id=?', [result.activityId])
  assert.equal(activity.status, 'succeeded')
  assert.equal(activity.source_id, result.sourceId)
  assert.equal(db.get("SELECT type FROM events WHERE event_id=?", [activity.event_id]).type, 'action_result')
  assert.equal(db.get('SELECT source_id FROM event_sources WHERE event_id=?', [activity.event_id]).source_id, result.sourceId)
  const ownerTrace = await command('trace', { status: 'succeeded', range: 1 })
  assert.equal(ownerTrace.trace.activity.providerAvailable, true)
  assert.equal(ownerTrace.trace.activity.scheduled, null)
  assert.equal(ownerTrace.trace.activity.budgetAvailableAt, activity.started_at + 86400000)
  const trace = webActivityTrace(core, foreground, { status: 'succeeded', range: 1 }, limit)
  assert.equal(trace.items.length, 1)
  assert.equal(trace.items[0].id, result.activityId)
  assert.deepEqual(trace.items[0].evidence, { result: '已读取公开网页', domain: 'example.com', title: 'Read from the test Web provider' })
  const learning = body => ownerClient.call(route.path, { method: 'POST', token: learningToken,
    body: { action: 'web-learning', ...body } })
  const learningToken = await ownerClient.session()
  assert.equal((await act({ action: 'web-learning', operation: 'list', page: 1 })).error, 'ECOSYSTEM_OWNER_PROOF_REJECTED')
  const pages = await learning({ operation: 'list', page: 1 })
  assert.equal(pages.status, 200)
  const entry = pages.body.result.items.find(row => row.sourceId === result.sourceId)
  assert.ok(entry)
  const preview = await learning({ operation: 'preview', sourceId: entry.sourceId, digest: entry.digest })
  assert.equal(preview.status, 200)
  assert.ok(preview.body.result.text)
  const feedback = await ownerClient.call(route.path, { method: 'POST', token: await ownerClient.session(),
    body: { action: 'activity-feedback', activityId: result.activityId, rating: 'helpful', revision: 0 } })
  assert.equal(feedback.status, 200)
  const eventTime = db.get('SELECT at FROM events WHERE event_id=?', [activity.event_id]).at
  const reviewDate = eventTime.slice(0, 10)
  const localDay = new Date(Date.parse(eventTime) + 8 * 3600000).toISOString().slice(0, 10)
  const journal = async () => (await ownerClient.call(route.path, { method: 'POST', token: await ownerClient.session(),
    body: { action: 'diary-export', date: localDay, period: 'day' } })).body.artifact
  const markdown = await journal()
  assert.equal(markdown.filename, 'daily-journal.md')
  assert.ok(markdown.content.includes(result.activityId) && !markdown.content.includes(result.sourceId))
  const review = period => readDiaryReview(db, { scope: { surface: 'personal', platform: 'desktop' },
    date: reviewDate, timezone: 'UTC', period })
  for (const period of ['day', 'week']) {
    const day = review(period).days.find(entry => entry.date === reviewDate)
    assert.equal(day.activities[0].id, result.activityId)
    assert.equal(day.activities[0].rating, 'helpful')
    assert.deepEqual(day.activities[0].evidence, trace.items[0].evidence)
    assert.ok(!JSON.stringify(day).includes(result.sourceId))
  }
  const exported = (await command('reflection-export', null)).artifact
  assert.equal(exported.filename, 'reflection-trace.jsonl')
  assert.ok(exported.content.endsWith('\n') && !exported.content.includes(result.sourceId))
  const exportedRow = JSON.parse(exported.content.trim())
  assert.equal(exportedRow.samples[0].id, result.activityId)
  assert.equal(exportedRow.samples[0].rating, 'helpful')
  assert.ok(!JSON.stringify(trace).includes(result.sourceId))
  assert.deepEqual(webActivityTrace(core, foreground, { before: result.activityId }).items, [])
  assert.throws(() => webActivityTrace(core, foreground, { range: 90 }), /ECOSYSTEM_ACTIVITY_INVALID/)
  assert.equal((await act(action('completed', { goal: 'Another goal' }))).error, 'ECOSYSTEM_ACTIVITY_DUPLICATE')
  assert.equal((await act(action('configured-limit'))).error, 'ECOSYSTEM_ACTIVITY_BUDGET')
  assert.equal(calls, 1)
  assert.equal((await act({ action: 'activity-status' })).activity.used, 1)
  limit = undefined
  assert.equal((await act({ action: 'activity-status' })).activity.used, 1)

  const firstTurn = {}
  foreground.observe(firstTurn, { seq: 1, type: 'turn/start', data: { turn: 1 } })
  assert.equal((await act(action('busy'))).error, 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY')
  foreground.observe(firstTurn, { seq: 2, type: 'turn/end', data: { turn: 0 } })
  assert.equal(foreground.signal.aborted, true)
  foreground.observe(firstTurn, { seq: 3, type: 'turn/end', data: { turn: 1 } })
  assert.equal(foreground.signal.aborted, false)

  held = { entered: Promise.withResolvers(), resume: Promise.withResolvers() }
  const active = act(action('cancelled-by-foreground'))
  await held.entered.promise
  assert.equal((await act(action('concurrent'))).error, 'ECOSYSTEM_ACTIVITY_BUSY')
  foreground.observe(firstTurn, { seq: 4, type: 'turn/start', data: { turn: 2 } })
  assert.equal((await active).error, 'ECOSYSTEM_ACTIVITY_UNKNOWN')
  held.resume.resolve()
  held = null
  foreground.release(firstTurn)
  assert.equal(countEvents(), 1)
  assert.equal((await act(action('cancelled-by-foreground'))).error, 'ECOSYSTEM_ACTIVITY_DUPLICATE')

  heldValidation = { entered: Promise.withResolvers(), resume: Promise.withResolvers() }
  const beforeDispatch = randomUUID()
  const cancelling = execute('cancel-before-dispatch', beforeDispatch)
  await heldValidation.entered.promise
  const cancel = id => command('cancel', { target: 'execution', id })
  assert.equal((await post({ action: 'cancel-web-activity', requestId: beforeDispatch })).error, 'ECOSYSTEM_OWNER_PROOF_REQUIRED')
  assert.equal((await cancel(randomUUID())).cancelled, false)
  const beforeCancel = readWebActivity(db, 'main', Date.now()).used
  assert.equal((await cancel(beforeDispatch)).cancelled, true)
  heldValidation.resume.resolve()
  heldValidation = null
  assert.equal((await cancelling).error, 'ECOSYSTEM_ACTIVITY_CANCELLED')
  assert.equal(readWebActivity(db, 'main', Date.now()).used, beforeCancel)
  assert.equal((await cancel(beforeDispatch)).cancelled, false)

  held = { entered: Promise.withResolvers(), resume: Promise.withResolvers() }
  const afterDispatch = randomUUID()
  const stopping = act(action('cancel-after-dispatch', { requestId: afterDispatch }))
  await held.entered.promise
  assert.equal((await act({ action: 'activity-status' })).activity.requestId, afterDispatch)
  assert.equal((await cancel(beforeDispatch)).cancelled, false)
  assert.equal((await cancel(afterDispatch)).cancelled, true)
  assert.equal((await stopping).error, 'ECOSYSTEM_ACTIVITY_UNKNOWN')
  held.resume.resolve()
  held = null
  assert.equal(countEvents(), 1)
  assert.equal(readWebActivity(db, 'main', Date.now()).used, beforeCancel + 1)

  held = { entered: Promise.withResolvers(), resume: Promise.withResolvers() }
  const revoked = act(action('revoked-after-call'))
  await held.entered.promise
  requestExternalSourceDeletion(db, { sourceId: evidence.sourceId, by: 'os:1000' })
  held.resume.resolve()
  held = null
  assert.equal((await revoked).error, 'ECOSYSTEM_ACTIVITY_UNKNOWN')
  assert.equal(countEvents(), 1)
  assert.equal(db.get('SELECT count(*) n FROM sources').n, 2)
  assert.deepEqual((await act({ action: 'activity-status' })).activity.intentions, [])

  const topicSources = []
  for (let offset = 1; offset <= 3; offset++) {
    const source = await core.importWebSource({ title: '海风', url: 'https://example.com/wind/' + offset,
      text: '海风记录 ' + offset, extraction: 'text/plain', publishedAt: null,
      fetchedAt: new Date(Date.now() - offset * 86400000).toISOString(), createdBy: 'os:test' })
    topicSources.push(source.sourceId)
  }
  const memory = await core.remember({ sourceIds: topicSources, kind: 'fact', statement: '海风观测', disclosure: 'public' })
  const topic = { action: 'activity-topic', key: memory.artifactId, revision: 1, decisionId: 0, following: true }
  assert.equal((await act(topic)).error, 'ECOSYSTEM_OWNER_PROOF_REJECTED')
  const followed = await ownerClient.call(route.path, { method: 'POST', token: learningToken, body: topic })
  assert.equal(followed.status, 200, JSON.stringify(followed.body))
  assert.equal(webActivityTrace(core, foreground, { status: 'all', range: 1 }, limit).activity.topics[0].followed, true)
  const tickResult = runIntentionTick({ db, personaId: 'main', now: new Date().toISOString() })
  assert.equal(tickResult.error, undefined)
  const selected = webActivityTrace(core, foreground, { status: 'all', range: 1 }, limit).activity.intentions[0]
  const abandon = { action: 'activity-intention', intentionId: selected.intentionId, revision: selected.revision, decision: 'abandon' }
  assert.equal((await act(abandon)).error, 'ECOSYSTEM_OWNER_PROOF_REJECTED')
  const dropped = await ownerClient.call(route.path, { method: 'POST', token: learningToken, body: abandon })
  assert.equal(dropped.status, 200)
  const reviewed = webActivityTrace(core, foreground, { status: 'all', range: 1 }, limit).activity
  assert.equal(reviewed.decisions[0].reason, 'owner-abandoned')
  assert.deepEqual(reviewed.intentions, [])
  const clock = Date.now() + 1000
  const extendedLimit = ACTIVITY_MAX_READS + 1
  const reserve = (slug, now, provider = 'candidate-a') => dispatchWebActivity(db, { personaId: 'main', intentionId,
    intentionRevision: 1, provider, url: `https://example.com/${slug}`, goal: 'Check budget', now, limit: extendedLimit }, () => undefined)
  reserve('expired-after-restart', clock)
  const otherConnection = (await openDatabase({ file })).db
  try {
    const afterLease = clock + 61_000
    assert.equal(readWebActivity(otherConnection, 'main', afterLease).recent[0].status, 'unknown')
    reserve('fifth', afterLease, 'candidate-b')
    assert.equal(readWebActivity(otherConnection, 'main', afterLease).used, extendedLimit)
    const dayMs = 86400000
    assert.equal(readWebActivity(otherConnection, 'main', afterLease, 2).budgetAvailableAt, clock + dayMs)
    assert.equal(readWebActivity(otherConnection, 'main', clock + dayMs, 2).budgetAvailableAt, null)
    assert.equal(readWebActivity(otherConnection, 'main', afterLease, 0).budgetAvailableAt, null)
    assert.throws(() => reserve('over-limit', afterLease + 61_000, 'candidate-c'), /ACTIVITY_BUDGET/)
  } finally { otherConnection.close() }
  assert.equal(db.get('PRAGMA foreign_key_check'), undefined)
  const expired = readActivityTrace(db, clock + 61_000, { status: 'unknown' })
  assert.ok(expired.items.length >= 1 && expired.items.every(item => item.evidence === null))
  requestExternalSourceDeletion(db, { sourceId: result.sourceId, by: 'os:1000' })
  assert.ok(!(await journal()).content.includes(result.activityId))
  assert.ok(!JSON.stringify(review('week')).includes(result.activityId))
  assert.ok(!JSON.stringify(review('day')).includes('Read from the test Web provider'))
  const withdrawn = webActivityTrace(core, foreground, { status: 'succeeded', range: 'all' })
  assert.equal(withdrawn.items.find(item => item.id === result.activityId)?.evidence, null)
  assert.equal((await command('reflection-export', null)).artifact.count, 0)
  const seriesId = randomUUID()
  const daily = 24 * 60 * 60_000
  const repeat = (index, after, executionMode = 'scheduled', connection = db) => dispatchWebActivity(connection, {
    personaId: 'main', intentionId, intentionRevision: 1, provider: 'fixture-recurring',
    url: 'https://example.com/repeated', goal: 'Repeat approved page', now: clock + after,
    executionMode, occurrence: { seriesId, index },
  }, () => undefined)
  const first = repeat(1, daily * 2)
  assert.throws(() => repeat(1, daily * 2 + 1_000), /ACTIVITY_BUSY/)
  const resumed = (await openDatabase({ file })).db
  try {
    assert.throws(() => repeat(1, daily * 2 + 61_000, 'scheduled', resumed), /ACTIVITY_UNKNOWN/)
  } finally { resumed.close() }
  assert.equal(db.get('SELECT status FROM activity_runs WHERE activity_id=?', [first.id]).status, 'unknown')
  const second = repeat(2, daily * 3 + 61_000)
  assert.notEqual(first.id, second.id)
  assert.throws(() => repeat(3, daily * 4, 'immediate'), /ACTIVITY_INVALID/)
  console.log('Web activity development PASS: v50 migration, signed action, capability readback, atomic evidence, cancellation, revocation and configurable durable budget')
} finally {
  foreground.stop()
  await runtime.dispose()
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  db.close()
  rmSync(root, { recursive: true, force: true })
}

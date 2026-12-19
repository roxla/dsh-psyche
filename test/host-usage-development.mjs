import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS, migrate, openDatabase, readActivityBudgetLimits, runBudgetedActivity, setActivityBudgetPolicy } from 'dsh-psyche-core'
import { budgetManagedModelStream, hostUsageIdentity, observeHostUsage } from '../dist/lib/host-usage.js'
import { UsageWriter, readSelfUsage, recordSelfCall } from '../dist/lib/self-usage.js'
import { aggregateUsage } from '../dist/lib/usage.js'
import { DEFAULT_PRICE_TABLE } from '../dist/lib/pricing.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-attributed-usage-'))
const file = join(dir, 'memory.sqlite3')
let db = null
try {
  db = (await openDatabase({ file })).db
  const baseline = MIGRATIONS.find(item => item.version === 52)
  db.exec(`ALTER TABLE activity_runs DROP COLUMN policy_adoption; ALTER TABLE activity_runs DROP COLUMN policy_id;
    DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events; ALTER TABLE qq_reply_outbox DROP COLUMN prefer_voice; DROP TABLE web_activity_schedule; DROP TABLE activity_budget_runs; DROP TABLE activity_budget_policy; DROP TABLE project_compaction_receipts; DROP TABLE project_checkpoint_submissions; DROP TABLE activity_read_policies; DROP TABLE activity_feedback; ALTER TABLE activity_runs DROP COLUMN execution_mode;
    DROP TABLE self_usage_calls; DELETE FROM schema_migrations WHERE version>=53; PRAGMA user_version=52;`)
  db.exec(baseline.sql)
  db.run(`INSERT INTO self_usage_calls VALUES ('legacy',1,'deepseek-flash','digest',50,10,0,5,2)`)
  db.exec('CREATE INDEX self_usage_category_time ON self_usage_calls(started_at)')
  assert.throws(() => migrate(db), /index.*already exists/iu)
  assert.equal(db.userVersion(), 52)
  assert.equal(db.get("SELECT name FROM pragma_table_info('self_usage_calls') WHERE name='category'"), undefined)
  assert.equal(db.get('SELECT count(*) n FROM self_usage_calls').n, 1)
  db.exec('DROP INDEX self_usage_category_time')
  const applied = migrate(db)
  assert.deepEqual(applied.map(row => row.version), [53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66])
  const copy = new DatabaseSync(applied[0].backupFile, { readOnly: true })
  try {
    assert.equal(copy.prepare('PRAGMA user_version').get().user_version, 52)
    assert.equal(copy.prepare('SELECT count(*) n FROM self_usage_calls').get().n, 1)
  } finally { copy.close() }
  assert.deepEqual(migrate(db), [])
  assert.equal(readSelfUsage(db, 0, 1).unpriced, 1, 'a historical model name does not reconstruct a price snapshot')
  assert.equal(readSelfUsage(db, 0, 1).legacyCachedCalls, 1)

  const personaText = '心灵人格原文\n以审慎回应相处。'
  const desktop = { platform: 'desktop', sessionId: 'fixture-desktop', delegated: false, personaText }
  const runtimeMessage = text => ({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text }] })
  const opts = { sessionId: desktop.sessionId, model: 'deepseek-flash', provider: 'fixture', messages: [runtimeMessage(`本轮上下文\n\n${personaText}`)] }
  const identity = hostUsageIdentity(opts, desktop)
  assert.equal(identity.category, 'desktop')
  assert.equal(hostUsageIdentity({ ...opts, messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: personaText }] }] }, desktop), null)
  assert.equal(hostUsageIdentity({ ...opts, messages: [...opts.messages, runtimeMessage('新快照没有人格')] }, desktop), null)
  assert.equal(hostUsageIdentity({ ...opts, system: personaText, messages: [] }, desktop).category, 'desktop')
  assert.equal(hostUsageIdentity(opts, { ...desktop, delegated: true }), null)
  assert.equal(hostUsageIdentity({ ...opts, sessionId: 'another' }, desktop), null)
  assert.equal(hostUsageIdentity(opts, { ...desktop, platform: 'pet' }).category, 'pet')
  assert.equal(hostUsageIdentity({ ...opts, sessionId: undefined }, desktop), null, 'separate internal invocation has its own writer')

  const sessionId = 'qq-fixture-session'
  const qq = { kind: 'qq', accountId: '39999', scope: { sessionRef: sessionId, surface: 'private' }, isCurrent: () => true }
  const qqOptions = { ...opts, sessionId }
  const qqInput = { platform: 'qq', sessionId, delegated: false, qq }
  const privateIdentity = hostUsageIdentity(qqOptions, qqInput)
  assert.equal(privateIdentity.category, 'qq-private')
  const groupIdentity = hostUsageIdentity(qqOptions, { ...qqInput, qq: { ...qq, scope: { ...qq.scope, surface: 'group' } } })
  assert.equal(groupIdentity.category, 'qq-group')
  assert.equal(hostUsageIdentity(qqOptions, { ...qqInput, qq: { ...qq, isCurrent: () => false } }), null)
  assert.equal(hostUsageIdentity(qqOptions, { ...qqInput, qq: { ...qq, scope: { ...qq.scope, sessionRef: 'another' } } }), null)
  assert.equal(hostUsageIdentity(qqOptions, { ...qqInput, qq: null }), null)

  async function* modelRun() {
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 10 } }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 8, reasoningTokens: 10 } }
    yield { type: 'finish' }
  }
  const warn = () => assert.fail('unexpected accounting failure')
  const attempt = observeHostUsage(modelRun(), opts, identity, () => db, warn)
  assert.equal((await Array.fromAsync(attempt)).length, 3)
  assert.equal((await Array.fromAsync(attempt)).length, 0)
  await Array.fromAsync(observeHostUsage(modelRun(), qqOptions, privateIdentity, () => db, warn))
  await Array.fromAsync(observeHostUsage((async function* () { yield { type: 'finish' } })(), qqOptions, groupIdentity, () => db, warn))
  const failed = (async function* () { yield { type: 'block-start' }; throw new Error('fixture provider error') })()
  await assert.rejects(Array.fromAsync(observeHostUsage(failed, qqOptions, groupIdentity, () => db, warn)), /fixture provider error/u)

  const lower = readSelfUsage(db, 0, Date.now(), { category: 'desktop', provider: 'fixture' })
  const summary = aggregateUsage(lower.samples)
  assert.equal(lower.samples.length, 1)
  assert.equal(summary.totals.tokens, 158)
  assert.equal(summary.totals.buckets.reasoning, 10)
  assert.equal(summary.totals.buckets.cacheMiss, 100)
  assert.equal(lower.legacyCachedCalls, 0)
  assert.equal(summary.totals.cost.pricedCalls, 1)
  assert.ok(summary.totals.cost.total > 0)
  assert.equal(readSelfUsage(db, 0, Date.now(), { accountKey: privateIdentity.accountKey }).samples.length, 1)
  assert.equal(readSelfUsage(db, 0, Date.now(), { category: 'qq-group' }).unavailable, 2)
  assert.notEqual(privateIdentity.accountKey, qq.accountId)

  const changed = { ...DEFAULT_PRICE_TABLE, version: 999, currency: 'USD', symbol: '$' }
  const receipt = { id: 'priced-foreign', at: Date.now(), model: 'deepseek-flash', purpose: 'digest', usage: { inputTokens: 3, outputTokens: 2 } }
  recordSelfCall(db, receipt, changed)
  recordSelfCall(db, receipt, DEFAULT_PRICE_TABLE)
  recordSelfCall(db, { ...receipt, id: 'unknown-price', model: 'no-price' })
  const cached = { inputTokens: 0, cacheReadTokens: 200, outputTokens: 10, totalTokens: 210 }
  recordSelfCall(db, { ...receipt, id: 'fully-cached', purpose: 'video-discussion', usage: cached })
  recordSelfCall(db, { ...receipt, id: 'inconsistent', usage: { ...cached, totalTokens: 100 } })
  const original = db.get("SELECT price_snapshot AS snapshot FROM self_usage_calls WHERE call_id='priced-foreign'").snapshot
  const { price } = JSON.parse(original)
  const legacyPrice = value => db.run("UPDATE self_usage_calls SET price_snapshot=? WHERE call_id='legacy'", [JSON.stringify(value)])
  legacyPrice(price)
  assert.equal(readSelfUsage(db, 0, 1).pricedTotals[0].total, price.cost.total)
  for (const broken of [false, 'old', { cost: {} }, { tokenAccounting:'future', price },
    { cost: { ...price.cost, total: -1 } }, { cost: { ...price.cost, total: price.cost.total + 1 } },
    { cost: { ...price.cost, cacheMiss: 'invalid' } }, { cost: { ...price.cost, currency: {} } }]) {
    legacyPrice(broken)
    const historical = readSelfUsage(db, 0, 1)
    assert.equal(historical.unpriced, 1)
    assert.equal(historical.samples[0].costSnapshot, null)
    assert.equal(aggregateUsage(historical.samples).totals.tokens, 65)
    assert.equal(readSelfUsage(db, 0, Date.now()).pricedTotals.length, 2)
  }
  db.run("UPDATE self_usage_calls SET price_snapshot=NULL WHERE call_id='legacy'")
  const all = readSelfUsage(db, 0, Date.now())
  assert.equal(all.unpriced, 2)
  assert.equal(all.samples.find(item => item.purpose === 'video-discussion').usage.cacheHit, 200)
  assert.equal(all.unavailable, 3)
  assert.deepEqual(all.pricedTotals.map(item => item.currency).sort(), ['CNY', 'USD'])
  assert.equal(aggregateUsage(all.samples).totals.cost.pricedCalls, 0, 'currencies are never added together')
  const internalCosts = all.categories.find(row => row.category === 'internal').pricedTotals
  assert.deepEqual(internalCosts.map(row => row.currency).sort(), ['CNY', 'USD'])
  assert.deepEqual(all.categories.find(row => row.category === 'qq-group').pricedTotals, [])
  assert.deepEqual(lower.categories.find(row => row.category === 'desktop').pricedTotals, lower.pricedTotals)
  const currencies = all.pricedTotals.map(({ currency, total }) => {
    const known = all.categories.flatMap(row => row.pricedTotals).filter(row => row.currency === currency)
    assert.ok(Math.abs(known.reduce((sum, item) => sum + item.total, 0) - total) < 1e-10)
    const view = aggregateUsage(all.samples, { detailCurrency: currency })
    assert.equal(view.totals.cost.currency, currency)
    assert.equal(view.totals.cost.total, total)
    assert.equal(view.byHour.reduce((sum, entry) => sum + entry.cost, 0), total)
    assert.equal(view.bySession.reduce((sum, entry) => sum + entry.cost.total, 0), total)
    assert.equal(view.totals.calls, all.samples.length)
    return view.totals.tokens
  })
  assert.equal(currencies[0], currencies[1])
  const mixed = [{ ...all.samples[0], costSnapshot: undefined }, all.samples.find(row => row.costSnapshot?.currency === 'USD')]
  assert.equal(aggregateUsage(mixed).totals.cost.pricedCalls, 0)
  assert.equal(aggregateUsage(mixed, { detailCurrency: 'USD' }).totals.cost.pricedCalls, 1)
  db.close(); db = null
  db = (await openDatabase({ file })).db
  const reopened = readSelfUsage(db, 0, Date.now(), { category: 'desktop' })
  assert.equal(aggregateUsage(reopened.samples, { table: changed }).totals.cost.total, summary.totals.cost.total)
  assert.equal(db.get('SELECT count(*) n FROM self_usage_calls').n, 9)
  for (const purpose of ['compaction', 'session-title']) {
    assert.deepEqual(hostUsageIdentity({ ...opts, purpose }, desktop), identity)
  }
  for (const purpose of ['chat', 'digest', 'unknown']) {
    assert.equal(hostUsageIdentity({ ...opts, purpose }, desktop), null)
  }
  const beforeReply = async function* (error) { throw error }
  const track = (stream, entered = true) => observeHostUsage(stream, opts, identity, () => db, warn, () => entered)
  await assert.rejects(track(beforeReply(new Error('preflight')), false).next(), /preflight/)
  assert.equal(db.get('SELECT count(*) n FROM self_usage_calls').n, 9)
  for (const error of [new Error('disconnected'), new DOMException('cancelled', 'AbortError')]) {
    const pending = track(beforeReply(error))
    await assert.rejects(pending.next(), error)
    assert.deepEqual(await Array.fromAsync(pending), [])
  }
  for (const kind of ['aborted', 'error']) {
    const finish = { type: 'finish', reason: { kind } }
    assert.deepEqual(await Array.fromAsync(track([finish])), [finish])
  }
  await Array.fromAsync(track([]))
  const uncertain = readSelfUsage(db, 0, Date.now())
  assert.equal(uncertain.unconfirmedDispatches, 5)
  assert.equal(uncertain.outstanding.find(row => row.category === 'desktop').unconfirmedDispatches, 5)
  assert.equal(uncertain.outstanding.find(row => row.category === 'qq-private').unconfirmedDispatches, 0)
  assert.deepEqual(uncertain.categories, all.categories)
  assert.deepEqual(uncertain.pricedTotals, all.pricedTotals)
  assert.equal(uncertain.unavailable, all.unavailable)
  assert.equal(uncertain.unpriced, all.unpriced)
  assert.equal(readSelfUsage(db, 0, Date.now(), { accountKey: privateIdentity.accountKey }).unconfirmedDispatches, 0)
  await Array.fromAsync(track(modelRun()))
  db.close()
  db = (await openDatabase({ file })).db
  const retried = readSelfUsage(db, 0, Date.now(), { provider: 'fixture', sessionKey: identity.sessionKey })
  assert.equal(retried.unconfirmedDispatches, 5)
  assert.equal(retried.samples.length, 2)
  assert.equal(aggregateUsage(retried.samples).totals.cost.total, 2 * summary.totals.cost.total)
  let writable = true
  const warnings = []
  const writer = new UsageWriter(db, () => writable, code => warnings.push(code))
  const counter = () => readSelfUsage(db, 0, Date.now(), { category: 'desktop' })
  const lock = new DatabaseSync(file)
  const timeout = db.get('PRAGMA busy_timeout').timeout
  try {
    const stream = observeHostUsage(modelRun(), opts, identity, () => db, warn, () => true, writer)
    await stream.next()
    assert.equal(counter().pendingReceipts, 1)
    assert.equal(counter().outstanding.find(row => row.category === 'desktop').pendingReceipts, 1)
    lock.exec('BEGIN IMMEDIATE')
    assert.equal((await Array.fromAsync(stream)).length, 2)
    assert.deepEqual(warnings, ['USAGE_WRITE_DEFERRED'])
    assert.equal(db.get('PRAGMA busy_timeout').timeout, timeout)
    assert.equal(counter().samples.length, 2)
    const delayed = { ...receipt, id: 'lock-and-price', usage: { inputTokens: 9, outputTokens: 15 } }
    writer.begin(delayed)
    writer.record(delayed, changed)
    delayed.usage.outputTokens = 900
    writer.record(delayed)
    lock.exec('ROLLBACK')
    for (let check = 0; check < 50 && counter().pendingReceipts; check++) {
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    assert.equal(counter().pendingReceipts, 0)
    assert.equal(counter().outstanding.find(row => row.category === 'desktop').pendingReceipts, 0)
    assert.equal(counter().samples.length, 3)
    writer.flush()
    writer.record(delayed)
    const original = db.get("SELECT output, price_snapshot FROM self_usage_calls WHERE call_id='lock-and-price'")
    assert.equal(original.output, 15)
    assert.equal(JSON.parse(original.price_snapshot).price.cost.currency, 'USD')
    const last = { ...receipt, id: 'last-in-flight' }
    writer.begin(last)
    writer.record({ ...last, model: 'wrong-model' })
    writable = false
    writer.record(last)
    writer.flush()
    assert.equal(readSelfUsage(db, 0, Date.now()).pendingReceipts, 1)
    writable = true
    writer.close()
    assert.equal(readSelfUsage(db, 0, Date.now()).pendingReceipts, 0)
    writer.record({ ...receipt, id: 'late' })
    assert.equal(db.get("SELECT call_id FROM self_usage_calls WHERE call_id='late'"), undefined)
    const interrupted = new UsageWriter(db, () => writable, code => warnings.push(code))
    const pendingReceipt = { ...receipt, id: 'unresolved' }
    interrupted.begin(pendingReceipt)
    lock.exec('BEGIN IMMEDIATE')
    interrupted.record(pendingReceipt)
    interrupted.close()
    lock.exec('ROLLBACK')
    assert.equal(warnings.at(-1), 'USAGE_WRITE_UNRESOLVED')
    db.close()
    db = (await openDatabase({ file })).db
    assert.equal(readSelfUsage(db, 0, Date.now()).pendingReceipts, 1)
    recordSelfCall(db, pendingReceipt)
    assert.equal(readSelfUsage(db, 0, Date.now()).pendingReceipts, 0)
  } finally {
    writer.close()
    lock.close()
  }
  const budget = (action, signal, invoke, controls) =>
    runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, invoke, controls)
  const options = { ...opts, maxTokens: 1024 }
  const active = new AbortController()
  let calls = 0
  let canRun = true
  const authorize = () => { if (!canRun) throw new Error('persona no longer authorized') }
  const provider = async function* () {
    calls++
    yield { type: 'text-delta', text: 'first' }
    yield { type: 'usage', usage: cached }
    yield { type: 'finish' }
  }
  const run = (signal = active.signal) => budgetManagedModelStream(provider(), options, signal, budget, authorize)
  setActivityBudgetPolicy(db, { actions: 30, concurrency: 1 })
  const streamed = run()
  assert.equal((await streamed.next()).value.text, 'first')
  assert.equal(db.get("SELECT state FROM activity_budget_runs WHERE action='model-call'").state, 'dispatched')
  await assert.rejects(run().next(), /ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET/)
  assert.equal(calls, 1, 'budget refusal occurs before provider iteration')
  assert.equal((await Array.fromAsync(streamed)).length, 2)
  const actual = db.get("SELECT state,consumption FROM activity_budget_runs WHERE action='model-call' AND state='consumed'")
  assert.equal(JSON.parse(actual.consumption).modelTokens, 210)
  const abandoned = run()
  await abandoned.next()
  await abandoned.return()
  assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE state='unknown'").n, 1)
  // Revoke after prepare has succeeded but before the first asynchronous pull.
  const beforePull = run().next()
  canRun = false
  await assert.rejects(beforePull, /persona no longer authorized/)
  assert.equal(calls, 2, 'revocation must precede the provider call')
  canRun = true
  const cancelled = new AbortController()
  const beforeStart = run(cancelled.signal).next()
  cancelled.abort()
  await assert.rejects(beforeStart, { name: 'AbortError' })
  assert.equal(calls, 2)
  assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE state='refunded'").n, 2)
  let rechecks = 0
  const stale = budgetManagedModelStream(provider(), options, active.signal, budget, authorize, () => {
    rechecks++
    throw new Error('stale receipt')
  })
  await assert.rejects(stale.next(), /stale receipt/)
  assert.equal(rechecks, 1)
  assert.equal(calls, 2)
  const revoked = new AbortController()
  const inFlight = run(revoked.signal)
  await inFlight.next()
  revoked.abort()
  await assert.rejects(inFlight.next(), { name: 'AbortError' })
  assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE state='unknown'").n, 2)
  canRun = false
  await assert.rejects(run().next(), /persona no longer authorized/)
  assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE state='refunded'").n, 4)
  assert.equal(calls, 3)
  await assert.rejects(budgetManagedModelStream(provider(), { ...options, maxTokens: undefined }, active.signal, budget, authorize)
    .next(), /ECOSYSTEM_PERSONA_MODEL_BUDGET_UNAVAILABLE/)
  assert.equal(calls, 3)
  console.log('Host usage development PASS: scoped routes, actual stream receipts, idempotent accounting, snapshot pricing and migration rollback')
  console.log('Managed model budget PASS: streaming, per-attempt concurrency, usage settlement and revoked/abandoned results')
} finally {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
}

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDigestSummarizer } from '../dist/lib/digest-summarizer.js'
import { openDatabase, runBudgetedActivity, readActivityBudget, readActivityBudgetLimits,
  setActivityBudgetPolicy } from 'dsh-psyche-core'
import { recordSelfCall, readSelfUsage } from '../dist/lib/self-usage.js'

const input = { jobId: 'fixture', bindingId: 'binding', sessionRef: 'synthetic', fromSeq: 1, toSeq: 1, turnCount: 1,
  turns: [{ turnId: 't', lines: ['user: sample'] }], sourceIds: ['source'] }
const route = { provider: 'fixture', model: 'local' }
const first = { type: 'usage', usage: { inputTokens: 8, outputTokens: 3 } }
const late = { type: 'usage', usage: { inputTokens: 100, outputTokens: 200 } }
const body = { type: 'text-delta', index: 0, text: '{"goal":"synthetic result"}' }
const stop = { type: 'finish', reason: { kind: 'stop' } }
const dir = mkdtempSync(join(tmpdir(), 'psyche-digest-terminal-'))
const { db } = await openDatabase({ file: join(dir, 'test.sqlite3') })
try {
  setActivityBudgetPolicy(db, { actions: 30, concurrency: 1 })
  const failures = []
  let calls = 0
  for (const kind of ['error', 'aborted', 'max-tokens', 'tool-calls', 'other', 'missing']) {
    const usage = []
    let returned = false
    const summarize = createDigestSummarizer({
      stream: { async *stream() {
        try {
          yield first
          yield { type: 'finish', reason: kind === 'missing' ? undefined : { kind } }
          yield late
          yield body
          yield stop
        } finally { returned = true }
      } },
      activityBudget: (action, signal, run, controls) =>
        runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, run, controls),
      recordUsage: receipt => { usage.push(receipt); recordSelfCall(db, receipt) },
    })
    const outcome = await summarize(input, route).then(() => 'accepted', e => e.message)
    calls++
    assert.equal(returned, true)
    assert.equal(usage.length, 1)
    assert.deepEqual(usage[0].usage, first.usage)
    console.log(kind, outcome === 'digest-model-incomplete' ? 'rejected' : outcome === 'accepted' ? 'accepted' : 'unexpected error',
      'receipts', usage.length, 'tokens', usage[0].usage.inputTokens + usage[0].usage.outputTokens)
    if (outcome !== 'digest-model-incomplete') failures.push(kind)
  }
  assert.deepEqual(failures, [], 'a failed finish cannot be replaced by later JSON and stop')
  const { used } = readActivityBudget(db, readActivityBudgetLimits(db))
  assert.equal(used.modelCalls, calls)
  assert.equal(used.modelTokens, 11 * calls)
  assert.equal(readSelfUsage(db, 0, Date.now()).samples.length, calls)
  console.log('SQLite budget and usage agree:', calls, 'calls,', used.modelTokens, 'tokens')

  for (const abortWhen of ['before-body', 'after-stop', 'never', 'duplicate-stop']) {
    const ctrl = new AbortController()
    const receipts = []
    const summarize = createDigestSummarizer({ signal: ctrl.signal, recordUsage: item => receipts.push(item),
      stream: { async *stream() {
        yield first
        if (abortWhen === 'before-body') ctrl.abort()
        yield body
        yield stop
        if (abortWhen === 'after-stop') ctrl.abort()
        if (abortWhen === 'duplicate-stop') yield stop
      } } })
    if (abortWhen === 'never') assert.equal((await summarize(input, route)).goal, 'synthetic result')
    else if (abortWhen === 'duplicate-stop') await assert.rejects(summarize(input, route), /digest-model-incomplete/)
    else await assert.rejects(summarize(input, route), { name: 'AbortError' })
    assert.equal(receipts.length, 1)
    assert.deepEqual(receipts[0].usage, first.usage)
  }
  console.log('PASS: cancellation before text and after finish, valid completion, duplicate stop')

  // Cancellation can happen while next() is pending. A usage frame already
  // delivered to this consumer still belongs to this attempt, not the next.
  for (const prior of [false, true]) {
    const ctrl = new AbortController()
    const receipts = []
    const before = readActivityBudget(db, readActivityBudgetLimits(db)).used
    let advanced = false
    const summarize = createDigestSummarizer({
      signal: ctrl.signal,
      stream: { async *stream() {
        if (prior) yield first
        ctrl.abort()
        yield late
        advanced = true
        yield body
        yield stop
      } },
      activityBudget: (action, signal, run, controls) =>
        runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, run, controls),
      recordUsage: receipt => { receipts.push(receipt); recordSelfCall(db, receipt) },
    })
    await assert.rejects(summarize(input, route), { name: 'AbortError' })
    assert.equal(advanced, false, 'never drain a cancelled stream for accounting')
    assert.equal(receipts.length, 1)
    assert.deepEqual(receipts[0].usage, late.usage, 'the delivered cumulative usage must survive cancellation')
    assert.equal(receipts[0].dispatchUnconfirmed, false)
    const after = readActivityBudget(db, readActivityBudgetLimits(db)).used
    assert.equal(after.modelCalls - before.modelCalls, 1)
    // A cancelled invocation has no final cost confirmation. Keep its full
    // reservation even when a partial usage receipt is available.
    const unknown = db.get("SELECT consumption, reservation FROM activity_budget_runs WHERE state='unknown' ORDER BY rowid DESC LIMIT 1")
    assert.ok(unknown)
    assert.equal(unknown.consumption, unknown.reservation)
    assert.equal(after.modelTokens - before.modelTokens, JSON.parse(unknown.reservation).modelTokens)
  }
  console.log('PASS: first and revised usage on cancellation, no extra read, one unresolved reservation each')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

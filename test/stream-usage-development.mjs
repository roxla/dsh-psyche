import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, migrate } from '../dist/lib/adapter.js'
import { observeHostUsage } from '../dist/lib/host-usage.js'
import { StreamUsage, UsageWriter, readSelfUsage, recordSelfCall } from '../dist/lib/self-usage.js'

const dir = mkdtempSync(join(tmpdir(), 'stream-usage-'))
const { db } = await openDatabase({ file: join(dir, 'ledger.sqlite') })
migrate(db)
const writer = new UsageWriter(db, () => true, code => assert.fail(code))
const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
const usage = { type: 'usage', usage: zero }
const http = { type: 'finish', reason: { kind: 'error', failure: { status: 400 } } }
const stop = { type: 'finish', reason: { kind: 'stop' } }
const invoke = async events => {
  const stream = observeHostUsage(events, { model: 'test' }, { category: 'desktop', sessionKey: 's' },
    () => db, () => assert.fail(), () => true, writer)
  assert.deepEqual(await Array.fromAsync(stream), events)
}
try {
  await invoke([usage, http])
  await invoke([http])
  await invoke([{ type: 'text-delta', text: 'x' }, usage, { type: 'finish', reason: { kind: 'aborted' } }])
  await invoke([usage, { type: 'finish', reason: { kind: 'aborted' } }])
  await invoke([usage, stop])
  await invoke([{ type: 'usage', usage: { inputTokens: 8, outputTokens: 3 } }, http])
  await invoke([stop])
  recordSelfCall(db, { id: 'direct', at: Date.now(), model: 'test', purpose: 'digest', usage: zero })
  const ledger = readSelfUsage(db, 0, Date.now())
  assert.equal(ledger.unconfirmedDispatches, 1)
  assert.equal(ledger.unavailable, 4)
  assert.equal(ledger.pendingReceipts, 0)
  assert.equal(ledger.samples.length, 3)
  const desktop = ledger.categories.find(row => row.category === 'desktop')
  assert.deepEqual([desktop.calls, desktop.tokens], [6, 11])
  for (const kind of ['pi-ai', 'deepseek-messages']) {
    const finish = { ...stop, replayState: { response: { kind } } }
    await invoke([usage, finish])
    await invoke([{ type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } }, finish])
  }
  const checked = readSelfUsage(db, 0, Date.now())
  assert.equal(checked.samples.length, 5)
  assert.equal(checked.unverifiedZeros, 2)
  assert.equal(checked.unavailable, 6)
  assert.equal(readSelfUsage(db, 0, Date.now(), { category: 'internal' }).unverifiedZeros, 0)
  const delayed = { id: 'late-zero', at: Date.now(), model: 'test', purpose: 'chat' }
  writer.record({ ...delayed, usage: null, unverifiedZero: true })
  assert.equal(readSelfUsage(db, 0, Date.now()).unverifiedZeros, 3)
  writer.record({ ...delayed, usage: zero })
  const settled = readSelfUsage(db, 0, Date.now())
  assert.equal(settled.unverifiedZeros, 2)
  assert.equal(settled.samples.length, 6)
  // Match the production boundary: register the attempt immediately before next().
  let begin
  const early = async function* (enter, error) {
    if (enter) begin()
    throw error
  }
  const run = stream => observeHostUsage(stream, { model: 'test', provider: 'boundary' },
    { category: 'desktop', sessionKey: 's' }, () => db, () => assert.fail(), undefined, writer,
    register => { begin = register })
  const boundary = () => readSelfUsage(db, 0, Date.now(), { provider: 'boundary' })
  await assert.rejects(run(early(false, new Error('denied'))).next(), /denied/)
  assert.equal(db.get("SELECT count(*) n FROM self_usage_calls WHERE provider='boundary'").n, 0)
  for (const error of [new Error('early'), new DOMException('cancelled', 'AbortError')]) {
    await assert.rejects(run(early(true, error)).next(), error)
  }
  const cancelled = { type: 'finish', reason: { kind: 'aborted' } }
  for (const events of [
    [{ type: 'queued' }, cancelled], [{ type: 'text-delta', text: '' }, cancelled],
    [usage, { type: 'finish', reason: { kind: 'preparation' } }],
    [{ type: 'finish', reason: { kind: 'error', failure: { status: '400' } } }],
  ]) assert.deepEqual(await Array.fromAsync(run(events)), events)
  assert.equal(boundary().unconfirmedDispatches, 6)
  assert.equal(boundary().pendingReceipts, 0)
  assert.equal(boundary().unavailable, 0)
  assert.equal(boundary().samples.length, 0)
  const positive = { type: 'usage', usage: { inputTokens: 8, outputTokens: 3 } }
  await Array.fromAsync(run([{ type: 'reasoning-delta', text: 'x' }, cancelled]))
  await Array.fromAsync(run([positive, usage, stop]))
  await Array.fromAsync(run([positive, { type: 'usage', usage: {} }, stop]))
  assert.equal(boundary().unavailable, 3, 'corrupt or contradictory final counters cannot prove zero')
  assert.equal(boundary().samples.length, 0)
  const frame = (inputTokens, outputTokens, cacheReadTokens = 0) =>
    ({ type: 'usage', usage: { inputTokens, outputTokens, cacheReadTokens } })
  for (const frames of [
    [positive, frame(1, 1)],
    [positive, frame(7, 9)],
    [positive, frame(16, 2)],
    [positive, usage, frame(2, 1)],
    [positive, frame(2, 1), frame(4, 2)],
  ]) await Array.fromAsync(run([...frames, stop]))
  assert.equal(boundary().unavailable, 8, 'a decreasing cumulative count cannot establish final usage')
  assert.equal(boundary().samples.length, 0)
  await Array.fromAsync(run([positive, frame(6, 3, 2), frame(6, 4, 2), stop]))
  await Array.fromAsync(run([positive, frame(1, 1), frame(9, 4), stop]))
  assert.equal(boundary().samples.length, 2)
  assert.equal(boundary().categories.find(row => row.category === 'desktop').tokens, 25)
  const meter = new StreamUsage()
  for (const event of [positive, stop, usage, cancelled]) meter.observe(event)
  assert.deepEqual(meter.usage, positive.usage, 'budget and ledger use the same terminal receipt')
  console.log('Stream receipts passed: HTTP failures, real and unverified zero, partial, missing, abort and late receipt')
} finally {
  writer.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

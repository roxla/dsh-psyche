import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createDigestSummarizer } from '../dist/lib/digest-summarizer.js'
import { observeHostUsage } from '../dist/lib/host-usage.js'
import { openDatabase } from '../dist/lib/adapter.js'
import { readSelfUsage, UsageWriter } from '../dist/lib/self-usage.js'

const identity = 'fixture-identity'
const receipt = { id: 'fixture', category: 'desktop', model: 'test', purpose: 'chat', at: 100 }
const usage = { inputTokens: 8, outputTokens: 3 }
const make = (db, warnings = [], persona = identity) => new UsageWriter(db, () => true, code => warnings.push(code), persona)
if (process.send) {
  const [file, mode] = process.argv.slice(2)
  const { db } = await openDatabase({ file })
  const writer = make(db)
  const lock = new DatabaseSync(file)
  const hold = () => {
    process.send({ deferred: writer.deferred, incomplete: writer.incomplete })
    setInterval(() => {}, 1000)
  }
  const chunks = [{ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'usage', usage }, { type: 'finish', reason: { kind: 'stop' } }]
  if (mode === 'host-finish') {
    const stream = observeHostUsage(chunks, { model: 'test' }, { category: 'desktop', sessionKey: 'session' },
      () => db, () => assert.fail(), () => true, writer)
    await stream.next()
    lock.exec('BEGIN IMMEDIATE')
    await stream.next()
    assert.equal((await stream.next()).value.type, 'finish')
    // Stop at the consumer boundary without requesting the iterator's done value.
    hold()
  } else if (mode === 'digest-finish') {
    const summarize = createDigestSummarizer({
      beginUsage: attempt => writer.begin(attempt),
      recordUsage: result => writer.record(result),
      stream: { async *stream() {
        lock.exec('BEGIN IMMEDIATE')
        yield* chunks
        hold()
        await new Promise(() => {})
      } },
    })
    await summarize({ jobId: 'synthetic', fromSeq: 1, toSeq: 2, turnCount: 1, turns: [] },
      { provider: 'local', model: 'test' })
  } else if (mode === 'retry-disk' || mode === 'close-disk' || mode === 'batch-disk') {
    lock.exec('BEGIN IMMEDIATE')
    const queue = file + '.usage-retry'
    if (mode === 'batch-disk') {
      for (let i = 0; i < 33; i++) writer.record({ ...receipt, id: 'durable-' + i, usage })
    }
    writer.begin(receipt)
    renameSync(queue, queue + '.offline')
    writeFileSync(queue, 'temporarily unavailable')
    writer.record({ ...receipt, usage })
    writer.record({ ...receipt, id: 'no-pending', usage })
    assert.equal(writer.incomplete, true)
    unlinkSync(queue)
    renameSync(queue + '.offline', queue)
    if (mode === 'close-disk') writer.close()
    else writer.flush(32)
    // The queue is available again but SQLite is still locked. Stop here.
    hold()
  } else {
    if (mode === 'both') lock.exec('BEGIN IMMEDIATE')
    writer.begin(receipt)
    if (mode === 'settle') lock.exec('BEGIN IMMEDIATE')
    writer.record({ ...receipt, usage })
    hold()
  }
} else {
  const dir = mkdtempSync(join(tmpdir(), 'usage-retry-'))
  const read = db => readSelfUsage(db, 0, 10000)
  const interrupt = async (file, mode) => {
    const child = fork(new URL(import.meta.url), [file, mode], { windowsHide: true })
    const exit = once(child, 'exit')
    try {
      const [result] = await once(child, 'message', { signal: AbortSignal.timeout(15000) })
      if (mode === 'retry-disk') assert.deepEqual(result, { deferred: 2, incomplete: true })
      else if (mode === 'batch-disk') assert.deepEqual(result, { deferred: 35, incomplete: true })
      else if (mode === 'close-disk') assert.deepEqual(result, { deferred: 0, incomplete: true })
      else assert.deepEqual(result, { deferred: 1, incomplete: false })
    } finally {
      child.kill('SIGKILL')
      await exit
    }
  }
  try {
    for (const mode of ['settle', 'both']) {
      const file = join(dir, mode + '.db')
      await interrupt(file, mode)
      const { db } = await openDatabase({ file })
      const other = make(db, [], 'different')
      assert.equal(read(db).samples.length, 0)
      other.close()
      const writer = make(db)
      assert.equal(read(db).samples.length, 1)
      assert.equal(read(db).pendingReceipts, 0)
      writer.record({ ...receipt, usage: { ...usage, outputTokens: 50 } })
      writer.record({ ...receipt, usage })
      assert.equal(read(db).categories.find(row => row.category === 'desktop').tokens, 11)
      writer.close()
      db.close()
    }
    for (const mode of ['retry-disk', 'close-disk', 'batch-disk']) {
      const expected = mode === 'batch-disk' ? 35 : 2
      const file = join(dir, mode + '.db')
      await interrupt(file, mode)
      for (let restart = 0; restart < 2; restart++) {
        const { db } = await openDatabase({ file })
        const recovered = make(db)
        try {
          const view = read(db)
          assert.deepEqual([view.pendingReceipts, view.samples.length], [0, expected], mode)
          assert.equal(view.categories.find(row => row.category === 'desktop').tokens, expected * 11, mode)
        } finally {
          recovered.close()
          db.close()
        }
      }
    }
    const interrupted = []
    for (const mode of ['host-finish', 'digest-finish']) {
      const file = join(dir, mode + '.db')
      await interrupt(file, mode)
      for (let restart = 0; restart < 2; restart++) {
        const { db } = await openDatabase({ file })
        const restored = make(db)
        try {
          const view = readSelfUsage(db, 0, Date.now())
          interrupted.push([mode, restart, view.pendingReceipts, view.samples.length,
            view.categories.reduce((sum, row) => sum + row.tokens, 0)])
        } finally {
          restored.close()
          db.close()
        }
      }
    }
    assert.deepEqual(interrupted, [
      ['host-finish', 0, 0, 1, 11], ['host-finish', 1, 0, 1, 11],
      ['digest-finish', 0, 0, 1, 11], ['digest-finish', 1, 0, 1, 11],
    ])
    // An adapter can finish its stream after the plugin has closed the DB.
    // Recover only the receipt for the attempt that actually began.
    const retiringFile = join(dir, 'retiring.db')
    let retiring = (await openDatabase({ file: retiringFile })).db
    const previous = make(retiring)
    const observed = observeHostUsage([{ type: 'text-delta', text: 'synthetic' }, { type: 'usage', usage },
      { type: 'finish', reason: { kind: 'stop' } }], { model: 'test' },
      { category: 'desktop', sessionKey: 'session' }, () => retiring, () => assert.fail(), () => true, previous)
    await observed.next()
    assert.equal(readSelfUsage(retiring, 0, Date.now()).pendingReceipts, 1)
    previous.close()
    retiring.close()
    retiring = null
    previous.record({ ...receipt, id: 'not-started', usage })
    await Array.fromAsync(observed)
    for (let i = 0; i < 2; i++) {
      const resumed = (await openDatabase({ file: retiringFile })).db
      const restored = make(resumed)
      try {
        const view = readSelfUsage(resumed, 0, Date.now())
        assert.equal(view.pendingReceipts, 0)
        assert.equal(view.samples.length, 1)
        assert.equal(view.categories.find(row => row.category === 'desktop').tokens, 11)
      } finally {
        restored.close()
        resumed.close()
      }
    }
    // Simulate process termination after flushing the bytes but before
    // publishing the name. A torn sibling must never be counted.
    // Retire the writer and DB after dispatch but before the very first frame.
    // Both production entry points must spool their late outcome under the original attempt.
    for (const lane of ['host', 'digest']) {
      const path = join(dir, lane + '-close.db')
      const active = (await openDatabase({ file: path })).db
      const current = make(active)
      let calls = 0
      let begin
      const stream = async function* () {
        begin?.()
        calls++
        assert.equal(readSelfUsage(active, 0, Date.now()).pendingReceipts, 1)
        current.close()
        active.close()
        yield { type: 'text-delta', text: '{"goal":"local"}' }
        yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      if (lane === 'host') {
        const tracked = observeHostUsage(stream(), { model: 'test' }, { category: 'desktop', sessionKey: 's' },
          () => null, () => assert.fail(), undefined, current, register => { begin = register })
        await Array.fromAsync(tracked)
      } else {
        const summarize = createDigestSummarizer({
          beginUsage: attempt => current.begin(attempt),
          recordUsage: result => current.record(result),
          stream: { stream },
        })
        const result = await summarize({ jobId: 'local', fromSeq: 1, toSeq: 2, turnCount: 1, turns: [] },
          { provider: 'local', model: 'test' })
        assert.equal(result.goal, 'local')
      }
      assert.equal(current.incomplete, false)
      for (let restart = 0; restart < 2; restart++) {
        const reopened = (await openDatabase({ file: path })).db
        const restored = make(reopened)
        try {
          const view = readSelfUsage(reopened, 0, Date.now())
          assert.deepEqual([view.pendingReceipts, view.unconfirmedDispatches, view.samples.length], [0, 0, 1])
          const category = lane === 'host' ? 'desktop' : 'internal'
          assert.equal(view.categories.find(row => row.category === category).tokens, 11)
          assert.equal(calls, 1)
        } finally {
          restored.close()
          reopened.close()
        }
      }
    }
    const stageFile = join(dir, 'staging.db')
    const staging = (await openDatabase({ file: stageFile })).db
    const suspended = new UsageWriter(staging, () => false, () => {}, identity)
    suspended.record({ ...receipt, usage })
    suspended.close()
    const folder = stageFile + '.usage-retry'
    const scope = join(folder, readdirSync(folder)[0])
    const name = readdirSync(scope)[0]
    const temporary = '.00000000-0000-4000-8000-000000000000.tmp'
    renameSync(join(scope, name), join(scope, name + temporary))
    writeFileSync(join(scope, '0'.repeat(64) + '.json' + temporary), '{')
    const notices = []
    const recovered = make(staging, notices)
    try {
      assert.equal(read(staging).samples.length, 1)
      assert.ok(recovered.incomplete && notices.includes('USAGE_RETRY_INVALID'))
      assert.equal(readdirSync(scope).length, 1)
    } finally {
      recovered.close()
      staging.close()
    }
    // A kill after final publication but before pending cleanup leaves
    // two valid files for one attempt. Startup can encounter either first.
    const overlapFile = join(dir, 'overlap.db')
    const overlap = (await openDatabase({ file: overlapFile })).db
    try {
      const held = new UsageWriter(overlap, () => false, () => {}, identity)
      const attempts = Array.from({ length: 12 }, (_, i) => ({ ...receipt, id: 'overlap-' + i }))
      for (const attempt of attempts) held.begin(attempt)
      const base = overlapFile + '.usage-retry'
      const queue = join(base, readdirSync(base)[0])
      const pending = readdirSync(queue).map(name => [name, readFileSync(join(queue, name))])
      for (const attempt of attempts) held.record({ ...attempt, usage })
      held.close()
      for (const [name, bytes] of pending) writeFileSync(join(queue, name), bytes)
      assert.equal(readdirSync(queue).length, attempts.length * 2)
      overlap.exec(`WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM i WHERE n < 5000)
        INSERT INTO self_usage_calls(call_id, started_at, model, purpose)
        SELECT 'newer-' || n, n + 100, 'test', 'digest' FROM i`)
      const recovering = make(overlap)
      recovering.close()
      assert.equal(read(overlap).pendingReceipts, 0, 'settled calls must stay retired after trimming')
      assert.equal(readdirSync(queue).length, 0)
      assert.equal(overlap.get('SELECT count(*) n FROM self_usage_calls').n, 5000)
    } finally {
      overlap.close()
    }
    const file = join(dir, 'late.db')
    const { db } = await openDatabase({ file })
    const writer = make(db)
    writer.record({ ...receipt, usage: null, dispatchUnconfirmed: true })
    writer.record({ ...receipt, model: 'other', usage })
    assert.equal(read(db).unconfirmedDispatches, 1)
    writer.record({ ...receipt, usage: null })
    assert.equal(read(db).unavailable, 1)
    writer.record({ ...receipt, usage })
    assert.equal(read(db).samples.length, 1)
    writer.begin({ ...receipt, id: 'pending', at: 1 })
    db.exec(`WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM i WHERE n < 5000)
      INSERT INTO self_usage_calls(call_id, started_at, model, purpose)
      SELECT 'completed-' || n, n + 100, 'test', 'digest' FROM i`)
    writer.record({ ...receipt, id: 'trim', at: 8000, usage })
    assert.equal(read(db).pendingReceipts, 1)
    assert.equal(db.get('SELECT count(*) n FROM self_usage_calls').n, 5001)
    const lock = new DatabaseSync(file)
    lock.exec('BEGIN IMMEDIATE')
    writer.record({ ...receipt, id: 'interrupted', at: 9000, usage })
    writer.close()
    lock.exec('ROLLBACK')
    lock.close()
    db.close()
    renameSync(file, file + '.old')
    const replacement = (await openDatabase({ file })).db
    const warnings = []
    const fresh = make(replacement, warnings)
    assert.equal(read(replacement).samples.length, 0)
    const busy = new DatabaseSync(file)
    busy.exec('BEGIN IMMEDIATE')
    renameSync(file + '.usage-retry', file + '.saved')
    writeFileSync(file + '.usage-retry', 'unwritable')
    fresh.record({ ...receipt, usage })
    assert.ok(fresh.incomplete && warnings.includes('USAGE_DURABILITY_UNAVAILABLE'))
    busy.close()
    fresh.close()
    replacement.close()
    console.log('Usage recovery passed: kill after host and digest finish, settlement and dual lock, replay, scope, retention, late evidence, I/O failure')
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

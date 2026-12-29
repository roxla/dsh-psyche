import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { Core, openDatabase, reflectGrowthCandidates } from 'dsh-psyche-core'

async function compete(file, now) {
  const latch = new Int32Array(new SharedArrayBuffer(4))
  const workers = [1, 2].map(() => new Worker(new URL(import.meta.url), { workerData: { file, now, latch } }))
  try {
    await Promise.all(workers.map(worker => once(worker, 'message', { signal: AbortSignal.timeout(15000) })))
    const results = workers.map(worker => once(worker, 'message', { signal: AbortSignal.timeout(15000) }))
    Atomics.store(latch, 0, 1)
    Atomics.notify(latch, 0)
    return (await Promise.all(results)).map(([result]) => result)
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
}

if (!isMainThread) {
  const { file, now, latch } = workerData
  const { db } = await openDatabase({ file })
  try {
    parentPort.postMessage('ready')
    assert.notEqual(Atomics.wait(latch, 0, 0, 15000), 'timed-out')
    const result = reflectGrowthCandidates(db, { now, minBatch: 1, globalDaily: 1, perContactDaily: 1 })
    db.close()
    parentPort.postMessage(result)
  } catch (error) {
    db.close()
    throw error
  }
} else {
  const dataDir = mkdtempSync(join(tmpdir(), 'growth-race-'))
  const file = join(dataDir, 'memory.sqlite3')
  const { db } = await openDatabase({ file })
  const now = Date.now()
  const day = index => new Date(now + index * 86400000)
  const core = new Core({ db, dataDir, config: {} })
  const add = sessionRef => core.capture({ origin: 'user', platform: 'desktop', channel: 'desktop',
    sessionRef, text: '仅用于窗口竞争的合成消息' })
  try {
    await add('spent')
    assert.equal(reflectGrowthCandidates(db, { now: day(0), minBatch: 1 }).status, 'no_change')
    await add('deferred')
    const pair = await compete(file, day(0))
    assert.deepEqual(pair.map(row => row.status), ['skipped_budget', 'skipped_budget'])
    assert.ok(pair[0].reflectionId)
    assert.equal(pair[0].reflectionId, pair[1].reflectionId)
    assert.equal(db.get('SELECT count(*) n FROM growth_reflections').n, 2)
    // A new group arrives every day. The older group takes the restored
    // quota and the newer one has exactly one durable reservation.
    let previous = pair[0].reflectionId
    for (const index of [1, 2, 3, 4]) {
      await add('fresh-' + index)
      const outcomes = await compete(file, day(index))
      const resumed = outcomes.find(row => row.status === 'no_change')
      const deferred = outcomes.find(row => row.status === 'skipped_budget')
      assert.equal(resumed?.reflectionId, previous)
      assert.ok(deferred?.reflectionId && deferred.reflectionId !== previous)
      previous = deferred.reflectionId
      assert.equal(db.get("SELECT count(*) n FROM growth_reflections WHERE status='skipped_budget'").n, 1)
      assert.equal(db.get('SELECT count(*) n FROM growth_reflection_processed_sources').n, index + 1)
    }
    const last = await compete(file, day(5))
    assert.deepEqual(last.map(row => row.status).sort(), ['no_change', 'no_source'])
    assert.equal(last.find(row => row.status === 'no_change').reflectionId, previous)
    assert.equal(db.get('SELECT count(*) n FROM growth_reflections').n, 6)
    assert.equal(db.get('SELECT count(*) n FROM growth_reflection_processed_sources').n, 6)
    console.log('Growth competition passed: six windows, two connections each, six distinct settlements')
  } finally {
    db.close()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 })
  }
}

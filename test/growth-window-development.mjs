import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, openDatabase, reflectGrowthCandidates } from 'dsh-psyche-core'

const dataDir = mkdtempSync(join(tmpdir(), 'growth-window-'))
const file = join(dataDir, 'memory.sqlite3')
let { db } = await openDatabase({ file })
const now = Date.now()
const run = (day, extra = {}) => reflectGrowthCandidates(db, {
  minBatch: 1, now: new Date(now + 86400000 * day), ...extra,
})
async function add(sessionRef, count = 1) {
  const core = new Core({ db, dataDir, config: {} })
  for (let i = 0; i < count; i++) {
    await core.capture({ origin: 'user', channel: 'desktop', platform: 'desktop', sessionRef, text: sessionRef + i })
  }
}
try {
  const core = new Core({ db, dataDir, config: {} })
  await core.capture({ origin: 'external', channel: 'web', platform: 'web', sessionRef: 'import', text: '孤立导入' })
  assert.equal(run(0).status, 'no_source')
  await add('first')
  assert.equal(run(0).status, 'no_change')
  await add('deferred')
  const held = run(0)
  assert.equal(held.reason, 'daily_budget')
  for (let i = 0; i < 3; i++) assert.equal(run(0).reflectionId, held.reflectionId)
  db.close()
  db = (await openDatabase({ file })).db
  assert.equal(run(0).reflectionId, held.reflectionId)
  assert.equal(db.get('SELECT count(*) n FROM growth_reflections').n, 2)
  await add('third')
  assert.equal(run(1, { globalDaily: 0 }).reason, 'global_budget')
  const resumed = run(2, { minBatch: 50 })
  assert.equal(resumed.reflectionId, held.reflectionId)
  assert.equal(resumed.status, 'no_change')
  assert.equal(run(2, { globalDaily: 1, perContactDaily: 10 }).reason, 'global_budget')
  assert.equal(run(3).status, 'no_change')
  await add('waiting-small')
  for (const day of [4, 5, 6]) {
    await add('busy' + day, 3)
    run(day, { minBatch: 3 })
    if (day === 4) assert.equal(db.get(`SELECT count(*) n FROM growth_reflection_processed_sources p
      JOIN sources s ON s.source_id=p.source_id WHERE s.session_ref='waiting-small'`).n, 1)
  }
  assert.equal(db.get(`SELECT count(*) n FROM growth_reflections WHERE status='skipped_budget'`).n, 0)
  console.log('Growth windows passed: import, repeated skip, restart, retry quota, execution day and small group')
} finally {
  db.close()
  rmSync(dataDir, { recursive: true, force: true })
}

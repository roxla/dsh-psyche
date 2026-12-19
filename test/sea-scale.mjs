import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from 'dsh-psyche-core'
import { buildSeaScene, buildSeaSceneV4 } from '../dist/lib/sea.js'
import { seaEventVisible } from '../dist/lib/sea-visibility.js'

const runs = Number(process.argv[2] ?? 20)
assert.ok(Number.isInteger(runs) && runs > 0 && runs <= 100)
for (const size of [10_000, 50_000]) {
  const project = process.argv.includes('--v4') ? db => buildSeaSceneV4(db, {}, 'fixture-persona') : buildSeaScene
  const dir = mkdtempSync(join(tmpdir(), 'psyche-sea-scale-'))
  const { db } = await openDatabase({ file: join(dir, 'isolated.sqlite') })
  try {
    db.transaction(() => db.exec(`
      CREATE TEMP TABLE samples AS WITH RECURSIVE numbers(i) AS (
        SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i < ${size}
      ) SELECT i, strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', i||' seconds') AS at,
          json_array('topic:海域'||(i%20)) AS subjects FROM numbers;
      INSERT INTO sources(source_id,persona_id,platform,channel,session_ref,origin,kind,text,captured_at,created_at)
        SELECT 's'||i,'main','dsh-session','desktop','session-'||(i%5),'user','message','样例'||i,at,at FROM samples;
      INSERT INTO events(event_id,persona_id,kind,type,at,subject_refs,text,created_at)
        SELECT 'e'||i,'main','interaction','conversation',at,subjects,'事件'||i,at FROM samples;
      INSERT INTO event_sources SELECT 'e'||i,'s'||i FROM samples;
      INSERT INTO artifacts(artifact_id,persona_id,kind,created_at,updated_at)
        SELECT 'a'||i,'main','fact',at,at FROM samples WHERE i > ${size}-500;
      INSERT INTO artifact_revisions(artifact_id,revision,state,statement,subject_refs,confidence,basis_count,
        independent_evidence_count,disclosure,created_at,updated_at)
        SELECT 'a'||i,1,'active','样例'||i,subjects,'medium',1,1,'public',at,at FROM samples WHERE i > ${size}-500;
      INSERT INTO artifact_evidence(artifact_id,revision,source_id,relation,confidence,independence_key,created_at)
        SELECT 'a'||i,1,'s'||i,'supports','medium','k'||i,at FROM samples WHERE i > ${size}-500;
      INSERT INTO artifact_trigger_events SELECT 'a'||i,1,'e'||i FROM samples WHERE i > ${size}-500;
      DROP TABLE samples;
    `))
    const plan = db.all('EXPLAIN QUERY PLAN SELECT count(*) FROM events e WHERE ' + seaEventVisible('e'))
    console.log(size, plan.map(row => row.detail).filter(item => /^(SCAN|LIST SUBQUERY|SEARCH (t|es|ss) )/.test(item)).join(' / '))
    const before = process.memoryUsage().rss
    const times = []
    for (let i = 0; i <= runs; i++) {
      const start = performance.now()
      const scene = project(db)
      if (i) times.push(performance.now() - start)
      assert.equal(scene.stats.totalEvents, size)
      assert.equal(scene.stats.totalArtifacts, 500)
      assert.equal(scene.stats.artifacts, 420)
      assert.equal(scene.stats.events, 600)
      assert.equal(scene.edges.filter(edge => edge.kind === 'trigger').length, 420)
    }
    const rssDeltaMiB = Math.round((process.memoryUsage().rss - before) / 1048576)
    if (process.argv.includes('--browser')) {
      const { measureSea } = await import('./sea-browser.mjs')
      console.log(size, await measureSea(project(db)))
    }
    times.sort((a, b) => a - b)
    const percentile = k => Math.round(times[Math.ceil(k * runs) - 1])
    console.log({ size, runs, p50: percentile(.5), p95: percentile(.95), rssDeltaMiB })
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

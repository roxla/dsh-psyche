import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Core, openDatabase, reflectGrowthCandidates, revokeGrowthSource, listGrowthCandidates, searchFts,
  decideGrowthCandidate, growthCandidateContentHash, readConfirmedGrowthChanges,
} from 'dsh-psyche-core'
import { privacyRecords, replayRestorePrivacy } from '../packages/core/dist/restore-privacy.js'

const statement = '用户习惯在每周五下午整理本周的项目工作记录。'
const actor = 'host:owner:development'
const renewals = ['withdraw', 'same-key', 'same-message', 'mirror', 'chain', 'independent', 'renew-forgotten', 'paraphrase']
const separate = ['new-claim-quote', 'new-claim-chain', 'new-claim-delayed', 'new-claim-fresh', 'different-fact']
const scenarios = ['secret', 'before', 'deferred', 'proposed', 'confirmed', 'quote', 'shared', 'restore',
  ...renewals, ...separate]
for (const scenario of scenarios) {
  const dataDir = mkdtempSync(join(tmpdir(), 'growth-consent-'))
  const file = join(dataDir, 'memory.sqlite3')
  let { db } = await openDatabase({ file })
  try {
    const core = new Core({ dataDir, db, config: {} })
    const capture = async (sessionRef, text, quotedSourceRefs = []) => (await core.capture({
      sessionRef, text, quotedSourceRefs, origin: 'user', channel: 'desktop', platform: 'desktop',
    })).sourceId
    const first = (await core.capture({ sessionRef: 'original', text: statement, origin: 'user',
      channel: 'desktop', platform: 'desktop', messageId: 'first-event', captureKey: 'original-event' })).sourceId
    let sources = [first]
    let denied = first
    if (scenario === 'quote') {
      const next = await capture('original', '引用之前的内容', [first])
      sources = [await capture('original', '引用第二次', [next])]
    }
    if (scenario === 'shared') {
      denied = await capture('other', statement + '（第二份证据）')
      sources.push(denied)
    }
    const { artifactId } = await core.remember({ statement, kind: 'fact', sourceIds: sources, disclosure: 'public' })
    const run = (globalDaily = 10) => reflectGrowthCandidates(db, { minBatch: 1, perContactDaily: 10, globalDaily })
    const revoke = () => revokeGrowthSource(db, denied, actor)
    const project = () => readConfirmedGrowthChanges(db, { requirePersonalEvidence: true })
    if (scenario === 'secret') {
      await core.revise({ artifactId, statement, sourceIds: sources, refs: [artifactId], disclosure: 'secret' })
    }
    if (scenario === 'before' || scenario === 'deferred') {
      if (scenario === 'deferred') assert.equal(run(0).status, 'skipped_budget')
      assert.throws(() => revokeGrowthSource(db, denied, 'user'), /E_GROWTH_DENIED/)
      assert.equal(revoke(), true)
      assert.equal(run().candidates, 0)
      assert.equal(db.get("SELECT count(*) n FROM growth_reflections WHERE status='skipped_budget'").n, 0)
      assert.equal(searchFts(db, '项目工作记录', { scope: { surface: 'personal' } }).length, 1)
      continue
    }
    assert.equal(run().candidates, 1, scenario)
    const [{ candidateId, scope }] = listGrowthCandidates(db)
    assert.equal(scope, 'personal')
    const expectedHash = growthCandidateContentHash(db, candidateId).hash
    const decide = decision => decideGrowthCandidate(db, { decision, candidateId, expectedHash, decidedBy: 'os:development' })
    if (scenario !== 'proposed') decide('confirm')
    if (scenario === 'secret') {
      assert.equal(readConfirmedGrowthChanges(db).length, 1)
      assert.equal(project().length, 0)
      continue
    }
    if (separate.includes(scenario)) {
      decide('withdraw')
      const quote = scenario === 'new-claim-quote' || scenario === 'new-claim-chain'
      const fact = scenario === 'different-fact'
      const fresh = scenario === 'new-claim-fresh'
      const claim = quote ? '用户习惯每周五下午整理本周的工作日志。'
        : fact ? '用户计划每周二上午给花园里的植物浇水。' : statement
      const parent = scenario === 'new-claim-chain' ? await capture('original', '转述原话', [first]) : first
      const { sourceId } = await core.capture({
        sessionRef: quote || fact ? 'original' : 'other', channel: 'desktop', platform: 'desktop', origin: 'user',
        text: claim, messageId: 'other-event', quotedSourceRefs: quote ? [parent] : [],
        at: new Date(Date.now() + (scenario === 'new-claim-delayed' ? -3600000 : fact ? 1000 : 3600000)).toISOString(),
      })
      const separateFact = await core.remember({ statement: claim, kind: 'fact', sourceIds: [sourceId], disclosure: 'public' })
      assert.ok(separateFact.artifactId && separateFact.artifactId !== artifactId)
      const allowed = fresh || fact
      assert.equal(run().candidates, allowed ? 1 : 0, scenario)
      assert.equal(listGrowthCandidates(db).length, allowed ? 1 : 0, scenario)
      assert.equal(project().length, 0)
      if (allowed) {
        const [next] = listGrowthCandidates(db)
        assert.notEqual(next.candidateId, candidateId)
        assert.equal(next.statement, claim)
        const hash = growthCandidateContentHash(db, next.candidateId).hash
        decideGrowthCandidate(db, { candidateId: next.candidateId, decision: 'confirm', decidedBy: 'os:development', expectedHash: hash })
        assert.equal(project().length, 1)
      }
      continue
    }
    if (renewals.includes(scenario)) {
      decide('withdraw')
      const history = () => db.all('SELECT * FROM growth_confirmations WHERE candidate_id=? ORDER BY rowid', [candidateId])
      const decisions = history()
      assert.equal(decisions.length, 2)
      assert.equal(run().candidates, 0)
      const independent = scenario === 'independent' || scenario === 'renew-forgotten'
      const at = new Date(Date.now() + (scenario === 'withdraw' ? 1000 : 3600000)).toISOString()
      let other
      if (scenario === 'same-key') {
        other = 'repeated-key'
        db.run(`INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind,
            text, metadata, captured_at, created_at, independence_key)
          SELECT ?, persona_id, platform, channel, 'duplicate', origin, kind, text, metadata, ?, ?, activity_window_key
          FROM sources WHERE source_id=?`, [other, at, at, first])
      } else {
        const quote = scenario === 'chain' ? await capture('original', '转述', [first]) : first
        other = (await core.capture({ sessionRef: independent ? 'additional' : 'original', origin: 'user',
          channel: 'desktop', platform: 'desktop', at, captureKey: 'new-event',
          messageId: scenario === 'same-message' ? 'first-event' : 'second-event',
          text: scenario === 'withdraw' ? statement + '（补充）' : statement,
          quotedSourceRefs: ['mirror', 'chain', 'paraphrase'].includes(scenario) ? [quote] : [] })).sourceId
      }
      const claim = scenario === 'paraphrase' ? '用户习惯在每周五下午整理本周的项目工作日志。' : statement
      await core.revise({ artifactId, statement: claim, sourceIds: [other], refs: [artifactId] })
      assert.equal(run().candidates, independent ? 1 : 0, scenario)
      assert.equal(listGrowthCandidates(db).length, independent ? 1 : 0)
      assert.equal(project().length, 0)
      if (independent) {
        const [renewed] = listGrowthCandidates(db)
        assert.notEqual(renewed.candidateId, candidateId)
        assert.equal(renewed.scope, scope)
        assert.equal(renewed.status, 'proposed')
        const links = db.all('SELECT source_id FROM growth_candidate_sources WHERE candidate_id=?', [renewed.candidateId])
        assert.deepEqual(links.map(row => row.source_id), [other])
        const confirm = hash => decideGrowthCandidate(db, { candidateId: renewed.candidateId,
          expectedHash: hash, decision: 'confirm', decidedBy: 'os:development' })
        assert.throws(() => confirm(expectedHash), /E_CONFIRM_HASH_MISMATCH/)
        const fresh = growthCandidateContentHash(db, renewed.candidateId).hash
        if (scenario === 'renew-forgotten') {
          await core.forget({ artifactId })
          assert.throws(() => confirm(fresh), /E_GROWTH_EVIDENCE_INACTIVE/)
        } else {
          confirm(fresh)
          assert.equal(project().length, 1)
        }
      }
      assert.deepEqual(history(), decisions)
      assert.equal(db.get('SELECT status FROM growth_candidates WHERE candidate_id=?', [candidateId]).status, 'withdrawn')
      continue
    }
    if (scenario !== 'proposed') assert.equal(project().length, 1, scenario)
    const staged = join(dataDir, 'backup')
    const previous = join(staged, 'memory.sqlite3')
    if (scenario === 'restore') {
      mkdirSync(staged)
      db.close()
      copyFileSync(file, previous)
      db = (await openDatabase({ file })).db
    }
    assert.equal(revoke(), true)
    assert.equal(revoke(), true)
    if (scenario === 'restore') {
      db.close()
      replayRestorePrivacy(dataDir, staged, privacyRecords(dataDir))
      assert.deepEqual(privacyRecords(staged), privacyRecords(dataDir))
      db = (await openDatabase({ file: previous })).db
    }
    assert.equal(listGrowthCandidates(db, { status: scenario === 'proposed' ? 'proposed' : 'confirmed' }).length, 0)
    assert.throws(() => decide('confirm'), /E_GROWTH_EVIDENCE_INACTIVE/)
    assert.equal(readConfirmedGrowthChanges(db).length, 0)
    assert.equal(project().length, 0)
    assert.equal(run().candidates, 0)
  } finally {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}
console.log('Growth authorization passed:', scenarios.length, 'isolated scenarios')

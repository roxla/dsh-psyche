import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Core, openDatabase, searchPersonalMemories, memoryPriorities, setMemoryPriority, PreStepInjector, RuntimeInputStore,
  reviewSimilarMemories, mergeArtifacts, recentRecallUse, setRecallUse, rankPersonalUse, recordRecallResponse, cleanupRecallRuns, searchFts } from 'dsh-psyche-core'

import { observeRecallResponse } from '../dist/lib/host-usage.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-priority-'))
const file = join(dir, 'memory.sqlite3')
let { db } = await openDatabase({ file })
const owner = 'host:owner:' + 'a'.repeat(64)
try {
  db.exec(`DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events;
    DELETE FROM schema_migrations WHERE version>=62;
    PRAGMA user_version=61;
    CREATE TRIGGER deny_v62 BEFORE INSERT ON schema_migrations WHEN NEW.version=62
      BEGIN SELECT RAISE(ABORT,'priority migration rollback'); END`)
  db.close()
  await assert.rejects(openDatabase({ file }), /priority migration rollback/)
  const prior = new DatabaseSync(file)
  assert.equal(prior.prepare('PRAGMA user_version').get().user_version, 61)
  assert.equal(prior.prepare("SELECT name FROM sqlite_master WHERE name='memory_priority_events'").get(), undefined)
  prior.exec('DROP TRIGGER deny_v62')
  prior.close()
  const upgraded = await openDatabase({ file })
  db = upgraded.db
  assert.equal(db.userVersion(), 66)
  assert.equal(db.tableCount(), 101)
  const snapshot = new DatabaseSync(upgraded.applied[0].backupFile, { readOnly: true })
  assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, 61)
  assert.equal(snapshot.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  snapshot.close()

  db.exec(`DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events;
    DELETE FROM schema_migrations WHERE version>=63;
    PRAGMA user_version=62;
    CREATE TRIGGER deny_v63 BEFORE INSERT ON schema_migrations WHEN NEW.version=63
      BEGIN SELECT RAISE(ABORT,'use migration rollback'); END`)
  db.close()
  await assert.rejects(openDatabase({ file }), /use migration rollback/)
  const rolledBack = new DatabaseSync(file)
  assert.equal(rolledBack.prepare('PRAGMA user_version').get().user_version, 62)
  assert.equal(rolledBack.prepare("SELECT name FROM sqlite_master WHERE name='recall_use_events'").get(), undefined)
  rolledBack.exec('DROP TRIGGER deny_v63')
  rolledBack.close()
  const migrated = await openDatabase({ file })
  db = migrated.db
  const original = new DatabaseSync(migrated.applied[0].backupFile, { readOnly: true })
  assert.equal(original.prepare('PRAGMA user_version').get().user_version, 62)
  assert.equal(original.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  original.close()

  const core = new Core({ db, dataDir: dir, config: {} })
  const term = '海盐计划'
  for (const [num, suffix] of ['要保留日志。', '请保持小屏布局。', '不允许公开数据文件。'].entries()) {
    const statement = term + suffix
    const sourceIds = []
    for (const idx of [1, 2]) sourceIds.push((await core.capture({ origin: 'user', platform: 'desktop',
      channel: 'desktop', sessionRef: 'evidence-' + num + '-' + idx, text: statement + idx })).sourceId)
    await core.remember({ kind: 'fact', statement, disclosure: 'public', sourceIds })
  }
  const scope = { surface: 'personal', platform: 'desktop' }
  const hits = searchFts(db, term, { scope })
  assert.equal(hits.length, 3)
  const search = text => searchPersonalMemories(db, text)
  assert.deepEqual(new Set(search('  海盐计划 ').map(x => x.artifactId)), new Set(hits.map(x => x.artifactId)))
  assert.equal(search('保留日志。1').length, 0, 'no lookup through source text')
  for (const bad of ['', '  ', null, 1, {}, 'a'.repeat(81), '海盐\0', 'a\nb']) {
    assert.throws(() => search(bad), /INVALID_MEMORY_QUERY/)
  }
  for (const text of ['%', '_', "' OR 1=1 --"]) assert.deepEqual(search(text), [])
  assert.equal(db.get('SELECT count(*) n FROM memory_priority_events').n, 0)
  const select = (query = term, maxChars = 800, surface = scope) => new PreStepInjector({
    db, runtimeInputs: new RuntimeInputStore(), maxItems: 1, maxChars,
  }).inject({ id: 'test' }, [{ role: 'user', content: query }], { turn: 1, step: 0 },
    { scope: surface, isCurrent: () => true }).composed?.items[0]?.artifactId
  assert.equal(select(), hits[0].artifactId)
  const artifactId = hits[2].artifactId
  const confirm = { artifactId, revision: 1, eventId: 0, category: 'constraint' }
  let valid = true
  assert.throws(() => setMemoryPriority(db, confirm, owner, () => {
    const ok = valid
    valid = false
    return ok
  }), /OWNER_RESULT_EXPIRED/)
  assert.equal(memoryPriorities(db).length, 0)
  const [pinned] = setMemoryPriority(db, confirm, owner, () => true)
  assert.equal(select(), artifactId)
  assert.equal(select(term, 30), hits[0].artifactId)
  assert.equal(select('无关关键词'), undefined)
  assert.equal(select(term, 800, { surface: 'group', platform: 'qq', qqAccountId: '123456' }), undefined)
  assert.throws(() => setMemoryPriority(db, confirm, owner, () => true), /REVISION_CONFLICT/)
  assert.throws(() => db.exec("UPDATE memory_priority_events SET category='decision'"), /immutable/)
  assert.throws(() => db.exec('DELETE FROM memory_priority_events'), /immutable/)
  const [removed] = setMemoryPriority(db, { ...confirm, eventId: pinned.eventId, category: 'withdraw' }, owner, () => true)
  assert.equal(select(), hits[0].artifactId)
  setMemoryPriority(db, { ...confirm, eventId: removed.eventId }, owner, () => true)
  const inject = turn => new PreStepInjector({
    db, runtimeInputs: new RuntimeInputStore(), maxItems: 1, receipt: { dataDir: dir },
  }).inject({ id: 'feedback' }, [{ role: 'user', content: term }], { turn, step: 0 },
    { scope, isCurrent: () => true }).manifest
  const first = inject(3)
  assert.equal(recentRecallUse(db).length, 0)
  const retry = { ...inject(3), purpose: 'chat' }
  const record = () => recordRecallResponse(db, retry, () => true)
  recordRecallResponse(db, first, () => true)
  recordRecallResponse(db, { ...retry, purpose: 'compaction' }, () => true)
  recordRecallResponse(db, { ...retry, sessionId: 'foreign' }, () => true)
  recordRecallResponse(db, retry, () => false)
  const stream = async function* (text) {
    yield { type: 'usage' }
    yield { type: 'text-delta', text }
    yield { type: 'finish' }
  }
  await Array.fromAsync(observeRecallResponse(stream(' '), record, assert.fail))
  assert.equal(recentRecallUse(db).length, 0)
  assert.equal((await Array.fromAsync(observeRecallResponse(stream('reply'), record, assert.fail))).length, 3)
  record()
  assert.equal(recentRecallUse(db).length, 1)
  const feedback = { eventId: recentRecallUse(db)[0].eventId, confirmed: true }
  assert.deepEqual(rankPersonalUse(db, hits), hits)
  let checks = 0
  assert.throws(() => setRecallUse(db, feedback, owner, () => ++checks < 2), /RESULT_EXPIRED/)
  const [used] = setRecallUse(db, feedback, owner, () => true)
  assert.equal(used.kind, 'confirmed')
  assert.throws(() => setRecallUse(db, feedback, owner, () => true), /REVISION_CONFLICT/)
  assert.equal(rankPersonalUse(db, hits)[1].artifactId, artifactId)
  const later = Date.now() + 29 * 86_400_000
  assert.deepEqual(rankPersonalUse(db, hits, later), hits)
  const [withdrawn] = setRecallUse(db, { eventId: used.eventId, confirmed: false }, owner, () => true)
  assert.deepEqual(rankPersonalUse(db, hits), hits)
  setRecallUse(db, { eventId: withdrawn.eventId, confirmed: true }, owner, () => true)
  recordRecallResponse(db, inject(4), () => true)
  const [second] = setRecallUse(db, { eventId: recentRecallUse(db)[0].eventId, confirmed: true }, owner, () => true)
  assert.equal(rankPersonalUse(db, hits)[0].artifactId, artifactId)
  await core.forget({ artifactId })
  assert.ok(!search(term).some(row => row.artifactId === artifactId))
  assert.deepEqual(recentRecallUse(db), [])
  assert.throws(() => setRecallUse(db, { eventId: second.eventId, confirmed: false }, owner, () => true), /REVISION_CONFLICT/)
  cleanupRecallRuns(db, { now: new Date(Date.now() + 32 * 86_400_000) })
  assert.equal(db.get('SELECT count(*) n FROM recall_use_events').n, 0)
  const addReviewFact = async (statement) => {
    const sourceIds = []
    for (const idx of [1, 2]) sourceIds.push((await core.capture({ origin: 'user', platform: 'desktop',
      channel: 'desktop', sessionRef: 'review-' + idx, text: statement + idx })).sourceId)
    return (await core.remember({ kind: 'fact', statement, sourceIds, disclosure: 'public' })).artifactId
  }
  const shared = '为保证自动归档任务的可恢复性，项目每周需要保留最近 30 天的完整本地备份'
  const left = await addReviewFact(shared + '。')
  const right = await addReviewFact(shared + '文件。')
  await addReviewFact(shared.replace('30', '31'))
  await addReviewFact(shared.replace('需要', '不需要'))
  const pairs = reviewSimilarMemories(db)
  assert.equal(pairs.length, 1)
  assert.equal(pairs[0].identical, false)
  assert.deepEqual(new Set([pairs[0].left.artifactId, pairs[0].right.artifactId]), new Set([left, right]))
  assert.throws(() => mergeArtifacts(db, left, right, { by: 'os:owner' }), /E_NOT_DUPLICATE/)
  assert.equal(db.get('SELECT count(*) n FROM memory_merge_events').n, 0)
  db.run("INSERT INTO artifact_relations VALUES (?,1,?,1,'contradicts',?)", [left, right, new Date().toISOString()])
  assert.equal(reviewSimilarMemories(db).length, 0)
  const cli = (...args) => spawnSync(process.execPath, ['tools/psyche-memory.mjs', 'similar', '--data-dir', dir, ...args],
    { encoding: 'utf8' })
  const osId = process.platform === 'win32'
    ? execFileSync('whoami', ['/user'], { encoding: 'utf8' }).match(/S-1-5-[\d-]+/)[0]
    : String(process.getuid())
  const query = ['--owner', osId, '--qq-account', '20001']
  const privateTarget = ['--contact', '30001']
  const groupTarget = ['--group', '50001']
  const personalMatches = search(shared)
  assert.equal(personalMatches.length, 2)
  assert.ok(personalMatches.every(row => memoryPriorities(db, row.artifactId)[0]?.eligible === false))
  assert.ok(personalMatches.every(row => Object.keys(row).sort().join(',') === 'artifactId,revision,statement'))
  const expected = { private: [], group: [] }
  for (const account of ['20001', '20002']) {
    for (const surface of ['private', 'group']) {
      for (const suffix of ['。', '文件。']) {
        const sourceIds = []
        let roomId = null
        const sessionRef = surface === 'group' ? `qq-group-${account}-50001` : `qq-private-${account}-30001`
        for (const day of ['01', '02']) {
          const input = { stableUserId: '30001', messageId: surface + suffix.length + day,
            text: shared + suffix + day, at: `2026-11-${day}T12:00:00.000Z` }
          const source = surface === 'group'
            ? await core.ingestGroupMessage({ ...input, selfId: account, externalRoomId: '50001', captureMode: 'all_visible_messages' })
            : await core.ingestPrivateMessage({ ...input, accountId: account, sessionRef })
          roomId = source.roomId ?? null
          sourceIds.push(source.sourceId)
        }
        const artifact = await core.remember({ kind: 'fact', statement: shared + suffix, sessionRef, roomId, sourceIds, disclosure: 'public' })
        if (account === '20001') expected[surface].push(artifact.artifactId)
      }
    }
  }
  assert.deepEqual(search(shared), personalMatches, 'QQ group and direct messages stay out of desktop results')
  for (const [target, ids] of [[privateTarget, expected.private], [groupTarget, expected.group]]) {
    const result = cli(...query, ...target)
    assert.equal(result.status, 0, result.stderr)
    const rows = result.stdout.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    assert.deepEqual(rows.map(row => row.artifactId).sort(), ids.sort())
  }
  assert.doesNotMatch(cli().stdout, /artifactId/)
  assert.equal(cli('--qq-account', '20001', ...privateTarget).status, 2)
  assert.equal(cli(...query, ...privateTarget, ...groupTarget).status, 2)
  assert.equal(cli(...query, '--group', '50002').status, 2)
  const reviewGroup = { surface: 'group', platform: 'qq', sessionRef: 'qq-group-20001-50001',
    qqAccountId: '20001', roomId: db.get("SELECT room_id FROM rooms WHERE external_room_id='50001'").room_id }
  let reviewChecks = 0
  assert.deepEqual(reviewSimilarMemories(db, reviewGroup), [])
  assert.deepEqual(reviewSimilarMemories(db, { ...reviewGroup, isCurrent: () => ++reviewChecks === 1 }), [])
  assert.equal(reviewChecks, 2)
  db.run('UPDATE rooms SET active=0 WHERE room_id=?', [reviewGroup.roomId])
  assert.equal(cli(...query, ...groupTarget).status, 2)
  assert.equal(db.get('SELECT count(*) n FROM memory_merge_events').n, 0)
  const empty = mkdtempSync(join(dir, 'missing-'))
  const missing = spawnSync(process.execPath, ['tools/psyche-memory.mjs', 'similar', '--data-dir', empty])
  assert.equal(missing.status, 2)
  assert.equal(existsSync(join(empty, 'memory.sqlite3')), false)
  const created = []
  for (let i = 0; i < 22; i++) created.push(await addReviewFact('按字面匹配 Local_SQL% 序号 ' + i))
  const listed = search('local_SQL%')
  assert.equal(listed.length, 20)
  assert.deepEqual(listed.map(r => r.artifactId), search('Local_SQL%').map(r => r.artifactId))
  assert.ok(listed.every(row => created.includes(row.artifactId)))
  assert.deepEqual(search('LocalXSQL%'), [])
  console.log('Personal search PASS: current evidence, literal, scoped, read only, limited')
  console.log('Similar memory review PASS: owner, account, peer, room, revocation and read-only database')
  console.log('Recall use PASS: v63 rollback, retry, binding, model text, owner feedback, decay, revocation, expiry')
  assert.equal(memoryPriorities(db).length, 0)
  assert.equal(select(), hits[0].artifactId)
  assert.throws(() => setMemoryPriority(db, confirm, owner, () => true), /REVISION_CONFLICT/)
  console.log('Memory priority PASS: rollback, snapshot, current authorization, CAS, relevance, budget, withdrawal, forget')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

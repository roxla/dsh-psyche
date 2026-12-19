import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { decidePersonalIntention, setTopicFollow } from '../dist/lib/topic-follow.js'
import { currentVideoInterest, selectVideoCandidate } from '../dist/lib/video-interest.js'
import { recurringThemes } from '../dist/lib/intention-providers.js'
import { Core, openDatabase, requestExternalSourceDeletion, listIntentions } from 'dsh-psyche-core'
import { ActivityForeground, webActivityStatus, webActivityTrace } from '../dist/lib/web-activity.js'
import { runIntentionTick } from '../dist/lib/intention-tick.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-topic-'))
const file = join(dir, 'test.sqlite')
let { db } = await openDatabase({ file })
let core = new Core({ db, dataDir: dir })
const foreground = new ActivityForeground()
const status = () => webActivityStatus(core, foreground)
const trace = () => webActivityTrace(core, foreground, { status: 'all', range: 'all' }).activity
try {
  db.exec(`DROP TABLE topic_follow_events;
    DELETE FROM schema_migrations WHERE version>=65;
    PRAGMA user_version=64;
    CREATE TRIGGER deny_v65 BEFORE INSERT ON schema_migrations WHEN NEW.version=65
      BEGIN SELECT RAISE(ABORT,'topic migration rollback'); END`)
  db.close()
  await assert.rejects(openDatabase({ file }), /topic migration rollback/)
  const original = new DatabaseSync(file)
  assert.equal(original.prepare('PRAGMA user_version').get().user_version, 64)
  assert.equal(original.prepare("SELECT name FROM sqlite_master WHERE name='topic_follow_events'").get(), undefined)
  original.exec('DROP TRIGGER deny_v65')
  original.close()
  const upgraded = await openDatabase({ file })
  db = upgraded.db
  core = new Core({ db, dataDir: dir })
  assert.equal(db.userVersion(), 66)
  const snapshot = new DatabaseSync(upgraded.applied[0].backupFile, { readOnly: true })
  assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, 64)
  assert.equal(snapshot.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  snapshot.close()
  const now = new Date(Date.now() - 60_000).toISOString()
  const sources = []
  for (const part of ['a', 'b', 'c?key=private']) {
    const fetchedAt = new Date(Date.parse(now) - (3 - sources.length) * 86400000).toISOString()
    const item = await core.importWebSource({ title: '风车', url: 'https://example.com/' + part,
      text: '风车资料 ' + part, extraction: 'text/plain', publishedAt: null, fetchedAt, createdBy: 'os:test' })
    sources.push(item.sourceId)
  }
  const memory = await core.remember({ sourceIds: sources, kind: 'fact', statement: '风车与气流的关系', disclosure: 'public' })
  assert.ok(memory.artifactId)
  assert.equal(trace().topics[0].count, 3)
  assert.equal(status().intentions.length, 0)
  assert.equal(runIntentionTick({ db, personaId: 'main', now }).created, 1)
  const task = status().intentions[0]
  assert.deepEqual(task.pages.sort(), ['https://example.com/a', 'https://example.com/b'])
  assert.ok(task.expiresAt > Date.now())
  assert.equal(trace().topics[0].statement, '风车与气流的关系')
  assert.equal(status().used, 0)
  const decide = (item, decision) => decidePersonalIntention(db, { ...item, decision }, () => {})
  assert.equal(currentVideoInterest(core), null)
  const restore = new Error('restore initial topic')
  assert.throws(() => db.transaction(() => {
    setTopicFollow(db, { ...trace().topics[0], following: true }, 'host:owner:' + 'a'.repeat(64), () => {})
    const interest = currentVideoInterest(core)
    assert.equal(interest.intentionId, task.intentionId)
    assert.equal(interest.revision, task.revision)
    assert.equal(interest.decisionId, trace().topics[0].decisionId)
    assert.equal(interest.statement, '风车与气流的关系')
    assert.deepEqual(selectVideoCandidate(['其他.mov', '风车.mp4', '风车.mp4'], interest),
      { path: '风车.mp4', count: 2, matches: ['风车'] })
    assert.throws(() => selectVideoCandidate([join('风车', '海.mp4')], interest), /NO_MATCH/)
    assert.throws(() => selectVideoCandidate(['风车.mp4', '气流.mov'], interest), /NO_MATCH/)
    assert.throws(() => selectVideoCandidate(Array(9).fill('风车.mp4'), interest), /PICKER_UNAVAILABLE/)
    decide(task, 'defer')
    assert.equal(currentVideoInterest(core), null)
    throw restore
  }), error => error === restore)
  decide(task, 'defer')
  assert.deepEqual(status().intentions, [])
  assert.throws(() => decide(task, 'abandon'), /INTENTION_EXPIRED/)
  const deferred = trace().decisions[0]
  assert.equal(deferred.reason, 'owner-deferred')
  const evaluate = time => runIntentionTick({ db, personaId: 'main', now: new Date(time).toISOString() })
  assert.equal(evaluate(deferred.reevaluateAt - 1).error, undefined)
  assert.equal(listIntentions(db, { statuses: ['internal'] }).length, 0)
  assert.equal(evaluate(deferred.reevaluateAt).error, undefined)
  const resumed = listIntentions(db, { statuses: ['internal'] })[0]
  assert.equal(resumed.intentionId, task.intentionId)
  assert.ok(resumed.revision > task.revision)
  assert.equal(resumed.expiresAt, task.expiresAt)
  const topic = trace().topics[0]
  const follow = (item, following, authorize = () => {}) => setTopicFollow(db, { ...item, following },
    'host:owner:' + 'a'.repeat(64), authorize)
  const future = new Date(Date.now() + 30 * 86400000).toISOString()
  assert.deepEqual(recurringThemes(db, 'main', future), [])
  let calls = 0
  assert.throws(() => follow(topic, true, () => { if (++calls === 2) throw Error('revoked') }), /revoked/)
  assert.equal(trace().topics[0].decisionId, 0)
  follow(topic, true)
  assert.throws(() => follow(topic, true), /ACTIVITY_INVALID/)
  db.close()
  db = (await openDatabase({ file })).db
  core = new Core({ db, dataDir: dir })
  assert.equal(trace().topics[0].followed, true)
  assert.equal(recurringThemes(db, 'main', future)[0].lastSeenAt, topic.lastSeenAt)
  assert.equal(listIntentions(db, { statuses: ['internal'] })[0].expiresAt, task.expiresAt)
  follow(trace().topics[0], false)
  assert.deepEqual(status().intentions, [])
  assert.equal(trace().topics[0].stopped, true)
  assert.equal(currentVideoInterest(core), null)
  assert.deepEqual(recurringThemes(db, 'main', future), [])
  assert.equal(listIntentions(db, { statuses: ['abandoned'] })[0].reasonCode, 'topic-stopped')
  follow(trace().topics[0], true)
  const tick = date => runIntentionTick({ db, personaId: 'main', now: date })
  tick(new Date().toISOString())
  assert.equal(status().intentions.length, 0)
  const updated = new Date(Date.now() + 1000).toISOString()
  const importChange = (path, text) => core.importWebSource({ url: 'https://example.com/' + path, title: '风车新版',
    text, extraction: 'text/plain', publishedAt: null, fetchedAt: updated, createdBy: 'os:test' })
  await importChange('a?query=other', '同路径的其他内容')
  assert.equal(recurringThemes(db, 'main', future)[0].update, undefined)
  const changed = await importChange('a', '风车新版资料')
  assert.equal((await importChange('a', '风车新版资料')).imported, false)
  const revised = recurringThemes(db, 'main', future)[0]
  assert.equal(revised.update.sourceId, changed.sourceId)
  assert.equal(revised.update.digest, changed.hash)
  assert.equal(revised.count, 3)
  assert.equal(revised.evidenceIds.filter(id => id === changed.sourceId).length, 1)
  assert.equal(tick(future).error, undefined)
  const next = listIntentions(db, { statuses: ['internal'] }).find(row => row.type === 'recurring-theme')
  assert.ok(next && next.intentionId !== task.intentionId)
  assert.ok(next.expiresAt <= Date.parse(future) + 86400000)
  assert.ok(next.evidenceIds.includes(changed.sourceId))
  requestExternalSourceDeletion(db, { sourceId: changed.sourceId, by: 'os:test' })
  assert.equal(recurringThemes(db, 'main', future)[0].update, undefined)
  assert.equal(status().used, 0)
  assert.throws(() => db.run('DELETE FROM topic_follow_events'), /immutable/)
  const previous = trace().topics[0]
  requestExternalSourceDeletion(db, { sourceId: sources[0], by: 'os:test' })
  assert.throws(() => follow(previous, false), /ACTIVITY_INVALID/)
  assert.deepEqual(recurringThemes(db, 'main', future), [])
  assert.deepEqual(trace().decisions, [])
  assert.deepEqual(trace().topics, [])
  assert.deepEqual(status().intentions, [])
  console.log('Web topic PASS: v65 rollback and snapshot, restart, follow, cooldown, new intention, filtered choices and withdrawal')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

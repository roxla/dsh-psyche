import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Core, migrate, openDatabase } from 'dsh-psyche-core'
import { recallMemory } from '../packages/core/dist/recall.js'
import { upsertDiary } from '../packages/core/dist/diary-store.js'
import { SCOPED_DIARY_ALGORITHM } from '../packages/core/dist/diary-visibility.js'
import { verifyFtsIndex } from '../packages/core/dist/fts.js'

const folder = mkdtempSync(join(tmpdir(), 'psyche-fts-nfkc-'))
const file = join(folder, 'memory.sqlite3')
const { db } = await openDatabase({ file })
const scope = { surface: 'personal', platform: 'desktop', contactId: 'ct_alice' }

try {
  const core = new Core({ db, dataDir: folder })
  const label = 'ＮＥＢＵＬＡ　ＣＡＣＨＥ'
  const date = '2026-11-13'
  const at = `${date}T12:00:00.000Z`
  const collect = kind => recallMemory(db, {
    text: 'Nebula Cache', matching: 'expanded', kind, includeDiaries: kind === 'diary',
  }, scope).items
  const sourceIds = []
  for (const sessionRef of ['nfkc-a', 'nfkc-b']) {
    const item = await core.capture({ platform: 'desktop', channel: 'desktop', sessionRef, origin: 'user', kind: 'message', text: label })
    sourceIds.push(item.sourceId)
  }
  const makeFact = (disclosure, suffix) => core.remember({ statement: `${label} ${suffix}`, sourceIds, kind: 'fact', disclosure })
  const visible = await makeFact('public', 'published')
  const hidden = await makeFact('restricted', 'restricted')
  assert.ok(visible.artifactId && hidden.artifactId)
  const diary = upsertDiary(db, { scope, localDate: date, periodStart: Date.parse(`${date}T00:00:00Z`),
    periodEnd: Date.parse(`${date}T00:00:00Z`) + 86_400_000, timezone: 'Asia/Shanghai',
    body: `${label} note`, sourceRefs: [{ refType: 'source', refId: sourceIds[0] }],
    algorithmVersion: SCOPED_DIARY_ALGORITHM, contentHash: 'nfkc-diary-hash', sourceDigest: 'nfkc-diary-evidence', now: at })
  const row = id => db.get('SELECT rowid, kind, ref_id, bigram_text, raw_text FROM fts_index WHERE ref_id=?', [id])
  assert.deepEqual(collect('fact').map(item => item.artifactId), [visible.artifactId])
  assert.deepEqual(collect('diary').map(item => item.diaryId), [diary.diaryId])
  db.run('UPDATE fts_index SET bigram_text=? WHERE ref_id=?', ['published', visible.artifactId])
  db.run('UPDATE fts_index SET bigram_text=? WHERE ref_id=?', ['restricted', hidden.artifactId])
  db.run('UPDATE fts_index SET bigram_text=? WHERE ref_id=?', ['note', diary.diaryId])
  const old = [visible.artifactId, hidden.artifactId, diary.diaryId].map(row)
  db.exec('DROP TABLE topic_follow_events; DROP TABLE skill_review_events; DROP TABLE recall_use_events; DROP TABLE memory_priority_events; ALTER TABLE qq_reply_outbox DROP COLUMN prefer_voice; DROP TABLE web_activity_schedule; DELETE FROM schema_migrations WHERE version>=59; PRAGMA user_version=58')
  assert.deepEqual(collect('fact'), [])
  assert.deepEqual(collect('diary'), [])

  db.exec(`CREATE TRIGGER fixture_rollback BEFORE INSERT ON schema_migrations WHEN NEW.version=59
    BEGIN SELECT RAISE(ABORT, 'fixture abort'); END;`)
  assert.throws(() => migrate(db), /fixture abort/)
  assert.equal(db.userVersion(), 58)
  assert.deepEqual(old.map(item => row(item.ref_id)), old)
  db.exec('DROP TRIGGER fixture_rollback')

  const [upgrade] = migrate(db)
  const before = new DatabaseSync(upgrade.backupFile, { readOnly: true })
  try {
    assert.equal(upgrade.version, 59)
    assert.equal(before.prepare('PRAGMA user_version').get().user_version, 58)
    assert.equal(before.prepare('SELECT bigram_text FROM fts_index WHERE ref_id=?').get(visible.artifactId).bigram_text, 'published')
  } finally { before.close() }
  assert.deepEqual(collect('fact').map(item => item.artifactId), [visible.artifactId])
  assert.deepEqual(collect('diary').map(item => item.diaryId), [diary.diaryId])
  for (const item of old) {
    const { bigram_text: _tokens, ...after } = row(item.ref_id)
    const { bigram_text: _prior, ...expected } = item
    assert.deepEqual(after, expected)
  }
  assert.deepEqual(verifyFtsIndex(db).contentMismatch, [])
  assert.deepEqual(migrate(db), [])
  console.log('FTS normalization development PASS: protected backfill, rollback, stable row IDs, exact originals and scope')
} finally {
  db.close()
  rmSync(folder, { recursive: true, force: true })
}

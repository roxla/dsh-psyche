import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Core, Db, MIGRATIONS, migrate, openDatabase, quarantineSource, roomPolicy } from 'dsh-psyche-core'
import { groupHash } from '../packages/core/dist/group-policy.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-account-ledger-'))
const file = join(dir, 'memory.sqlite3')
const restored = join(dir, 'restored.sqlite3')
const db = new Db({ handle: new DatabaseSync(file), driver: 'node:sqlite', file })
db.applyBasePragmas()
for (const step of MIGRATIONS.filter(({ version }) => version <= 49)) {
  db.transaction(() => {
    db.exec(step.sql)
    step.seed?.(db, new Date().toISOString())
    db.run('INSERT INTO schema_migrations(version,name,applied_at) VALUES (?,?,?)', [step.version, step.name, new Date().toISOString()])
    db.exec(`PRAGMA user_version=${step.version}`)
  })
}
const core = new Core({ db, dataDir: dir })
const now = Date.now()
const makeInput = (selfId, messageId, text, extra = {}) => ({
  externalRoomId: '50001', stableUserId: '30001', captureMode: 'all_visible_messages',
  selfId, messageId, text, at: new Date(now).toISOString(), ...extra,
})

try {
  const initial = makeInput('20001', 'same', '甲账号的旧记录。', { opId: 'ingest-a-stable' })
  const original = await core.ingestGroupMessage(initial)
  const unknown = await core.ingestGroupMessage(makeInput(null, 'unknown', '未知账号的旧记录。'))
  const omitted = await core.ingestGroupMessage(makeInput('20001', 'omitted', '甲未获采集许可。', { captureMode: 'mentioned_only' }))
  assert.equal(omitted.sourceId, null)
  // Exercise the v49 foreign-key address and receipt retention through the table rebuild.
  db.run(`INSERT INTO room_seq_confirmations(room_id,room_seq,disposition,confirmed_ms) VALUES (?,?,'policy_omitted',?)`,
    [omitted.roomId, omitted.roomSeq, now])
  await assert.rejects(core.ingestGroupMessage(makeInput('20002', 'same', '甲账号的旧记录。')), /GROUP_RECEIPT_ACCOUNT_UNVERIFIED/)
  assert.equal(db.userVersion(), 49)
  const migrated = await openDatabase({ file, driverPreference: 'node:sqlite' })
  const backup = migrated.applied.find(({ version }) => version === 50)?.backupFile
  assert.ok(backup && backup.includes('.schema-backups'))
  migrated.db.close()
  assert.deepEqual(migrate(db), [], 'an up-to-date database does not migrate again')
  assert.equal(db.get("SELECT COUNT(*) AS n FROM room_message_seq WHERE account_key<>''").n, 1)
  assert.equal(db.get("SELECT COUNT(*) AS n FROM room_message_seq WHERE account_key=''").n, 2)
  assert.equal(db.userVersion(), 66)
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [])
  assert.equal(db.get('SELECT COUNT(*) AS n FROM room_seq_confirmations').n, 1)

  const bravo = await core.ingestGroupMessage(makeInput('20002', 'same', '乙账号可以独立保留另一份正文。'))
  assert.ok(bravo.retained && !bravo.replayed && bravo.sourceId !== original.sourceId)
  assert.equal((await core.ingestGroupMessage(makeInput('20001', 'same', '甲账号的旧记录。'))).sourceId, original.sourceId)
  assert.equal((await core.ingestGroupMessage(makeInput('20002', 'same', '乙账号可以独立保留另一份正文。'))).sourceId, bravo.sourceId)
  assert.notEqual((await core.ingestGroupMessage(makeInput('20002', 'unknown', '乙的新记录。'))).sourceId, unknown.sourceId)
  assert.ok((await core.ingestGroupMessage(makeInput('20002', 'omitted', '乙的采集许可独立。'))).retained)

  const self = await core.capture({ platform: 'qq', channel: 'group', roomId: original.roomId, messageId: 'self-a',
    sessionRef: 'qq-group-20001-50001', origin: 'self', text: '甲的回复。', metadata: { qqAccountId: '20001' } })
  const foreignReply = await core.ingestGroupMessage(makeInput('20002', 'quote-b', '乙引用甲。', {
    captureMode: 'mentioned_only', replyToMessageId: 'self-a',
  }))
  assert.equal(foreignReply.retained, false)
  const ownReply = await core.ingestGroupMessage(makeInput('20001', 'quote-a', '甲引用甲。', {
    captureMode: 'mentioned_only', replyToMessageId: 'self-a',
  }))
  assert.deepEqual(JSON.parse(db.get('SELECT quoted_source_refs FROM sources WHERE source_id=?', [ownReply.sourceId]).quoted_source_refs), [self.sourceId])

  quarantineSource(db, { sourceId: original.sourceId })
  assert.equal((await core.ingestGroupMessage(makeInput('20001', 'same', '甲账号的旧记录。'))).sourceId, null)
  assert.equal((await core.ingestGroupMessage(initial)).sourceId, null)
  assert.equal((await core.ingestGroupMessage(makeInput('20002', 'same', '乙账号可以独立保留另一份正文。'))).sourceId, bravo.sourceId)

  const policy = roomPolicy({ externalRoomId: '50001', names: ['心灵'], silence: { timezone: 'UTC' }, reply: { enabled: true } })
  const ownerId = 'prototype'
  const { epoch } = await core.groupSchedule({ kind: 'start', ownerId, now })
  const trigger = (account, label) => {
    const text = `心灵，${label}的运行记录。`
    return core.ingestGroupMessage(makeInput(account, 'schedule', text, {
      parts: [{ type: 'text', text }], policy, captureMode: policy.captureMode, schedulingReady: true,
    }))
  }
  const triggeredA = await trigger('20001', '甲账号')
  const triggeredB = await trigger('20002', '乙账号')
  const seal = (account) => core.groupSchedule({ kind: 'seal', ownerId, epoch, now: now + 9000,
    roomId: original.roomId, policy, accountKey: groupHash(account), transportId: 'qq-onebot',
    provider: 'local', model: 'smoke' })
  const sealedA = await seal('20001')
  const sealedB = await seal('20002')
  assert.equal(sealedA.status, 'queued')
  assert.equal(sealedB.status, 'queued')
  const batchA = core.readGroupBatch(sealedA.batchId)
  const batchB = core.readGroupBatch(sealedB.batchId)
  assert.equal(batchA.batch.session_id, 'qq-group-20001-50001')
  assert.equal(batchB.batch.session_id, 'qq-group-20002-50001')
  assert.ok(batchA.members.some((member) => member.source_id === triggeredA.sourceId))
  assert.ok(batchA.members.every((member) => member.source_id !== triggeredB.sourceId && member.source_id !== bravo.sourceId))
  assert.ok(batchB.members.some((member) => member.source_id === triggeredB.sourceId))
  assert.ok(batchB.members.every((member) => member.source_id !== triggeredA.sourceId && member.source_id !== ownReply.sourceId))
  assert.deepEqual(db.all('SELECT account_key AS key FROM room_account_watermarks ORDER BY key').map((row) => row.key),
    [groupHash('20001'), groupHash('20002')].sort())

  copyFileSync(backup, restored)
  const rollback = new Db({ handle: new DatabaseSync(restored), driver: 'node:sqlite', file: restored })
  rollback.applyBasePragmas()
  try {
    assert.equal(rollback.userVersion(), 49)
    assert.deepEqual(rollback.all('PRAGMA foreign_key_check'), [])
    assert.equal(rollback.get('SELECT COUNT(*) AS n FROM room_message_seq').n, 3)
    rollback.exec('PRAGMA foreign_keys=OFF')
    rollback.run("INSERT INTO room_seq_confirmations(room_id,room_seq,disposition,confirmed_ms) VALUES (?,999,'policy_omitted',?)",
      [original.roomId, now])
    rollback.exec('PRAGMA foreign_keys=ON')
    assert.throws(() => migrate(rollback), /GROUP_ACCOUNT_MIGRATION_FOREIGN_KEYS/)
    assert.equal(rollback.userVersion(), 49)
    assert.equal(rollback.get('PRAGMA foreign_keys').foreign_keys, 1)
    assert.equal(rollback.get("SELECT 1 FROM pragma_table_info('room_message_seq') WHERE name='account_key'"), undefined)
    assert.equal(rollback.get('SELECT COUNT(*) AS n FROM room_message_seq').n, 3)
    assert.equal(db.userVersion(), 66)
    assert.ok(db.get('SELECT 1 FROM room_message_seq WHERE source_id=?', [bravo.sourceId]))
  } finally { rollback.close() }

  console.log('[group-account-receipt-prototype] migration, isolation and snapshot rollback checks passed')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

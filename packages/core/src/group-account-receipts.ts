import type { Db } from './adapter.js'
import { groupHash } from './group-policy.js'
import { snapshotSchema } from './schema-backup.js'

interface AccountEvidence {
  session_ref: string | null
  metadata: string | null
}

/** Backfill only receipts with an account proved by both captured metadata and the account-scoped session. */
export function groupReceiptAccount(source: AccountEvidence, externalRoomId: string): string | null {
  try {
    const meta = JSON.parse(source.metadata ?? '{}')
    const account: unknown = meta?.qqAccountId
    if (typeof account !== 'string' || !/^[1-9][0-9]{0,19}$/.test(account)) return null
    if (source.session_ref !== `qq-group-${account}-${externalRoomId}`) return null
    const hash = groupHash(account)
    return meta.accountKey == null || meta.accountKey === hash ? hash : null
  } catch {
    return null
  }
}

const ready = new WeakSet<Db>()

export function usesGroupAccountReceipts(db: Db): boolean {
  if (ready.has(db)) return true
  if (db.userVersion() < 50) return false
  if (!db.get("SELECT 1 FROM pragma_table_info('room_message_seq') WHERE name='account_key'") ||
      !db.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_account_watermarks'") ||
      !db.get('SELECT 1 FROM schema_migrations WHERE version=50 AND name=?', ['qq-group-account-receipts'])) {
    throw new Error('GROUP_ACCOUNT_MIGRATION_INCOMPLETE')
  }
  ready.add(db)
  return true
}

/** Back up a v49 database, then rebuild its sequence and watermarks in one write transaction. */
export function migrateGroupAccountReceipts(db: Db, options: { name: string; fresh: boolean }): {
  known: number; unknown: number; backupFile: string | null
} {
  if (db.userVersion() !== 49 || db.inTransaction) throw new Error('GROUP_ACCOUNT_MIGRATION_BASELINE_REQUIRED')
  const priorRevision = db.pragma('data_version')
  if (db.pragma('quick_check') !== 'ok') throw new Error('GROUP_ACCOUNT_MIGRATION_INTEGRITY')
  const backupFile = options.fresh || db.file === ':memory:' ? null : snapshotSchema(db, 49, 'GROUP_ACCOUNT_BACKUP_INVALID')
  const foreignKeys = db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys === 1
  db.exec('PRAGMA foreign_keys=OFF')
  try {
    if (db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys !== 0) throw new Error('GROUP_ACCOUNT_MIGRATION_TRANSACTION_OPEN')
    const counts = db.transaction(() => {
      if (db.userVersion() !== 49 || db.pragma('data_version') !== priorRevision) {
        throw new Error('GROUP_ACCOUNT_MIGRATION_DB_CHANGED')
      }
      const triggers = db.all<{ name: string; sql: string }>(
        "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND (tbl_name='room_message_seq' OR instr(sql,'room_message_seq')>0)",
      )
      const indexes = db.all<{ sql: string }>(
        "SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name='room_message_seq' AND sql IS NOT NULL",
      )
      db.exec(`CREATE TABLE room_message_seq_v50 (
        room_id TEXT NOT NULL REFERENCES rooms(room_id), platform TEXT NOT NULL, message_id TEXT NOT NULL,
        account_key TEXT NOT NULL DEFAULT '', room_seq INTEGER NOT NULL CHECK(room_seq>0),
        source_id TEXT UNIQUE REFERENCES sources(source_id), event_id TEXT REFERENCES events(event_id), received_at TEXT NOT NULL,
        PRIMARY KEY(room_id,room_seq), UNIQUE(platform,room_id,account_key,message_id),
        CHECK(event_id IS NULL OR source_id IS NOT NULL))`)
      // Preserve the timeline and its foreign-key addresses. Old receipts with no proof remain in the legacy namespace.
      let lastRow: number | null = null
      let copied = 0
      for (;;) {
        const page: [number | null, number | null] = [lastRow, lastRow]
        const rows = db.all<AccountEvidence & {
          row_id: number; room_id: string; platform: string; message_id: string; room_seq: number;
          source_id: string | null; event_id: string | null; received_at: string; external_room_id: string;
        }>(`SELECT m.rowid AS row_id,m.*,r.external_room_id,s.session_ref,s.metadata
          FROM room_message_seq m JOIN rooms r ON r.room_id=m.room_id
          LEFT JOIN sources s ON m.platform='qq' AND r.platform='qq'
            AND s.source_id=m.source_id AND s.room_id=m.room_id AND s.persona_id=r.persona_id
            AND s.platform='qq' AND s.channel='group' AND s.origin='user'
          WHERE (? IS NULL OR m.rowid>?) ORDER BY m.rowid LIMIT 500`, page)
        if (rows.length === 0) break
        for (const row of rows) {
          db.run(`INSERT INTO room_message_seq_v50(room_id,platform,message_id,account_key,room_seq,source_id,event_id,received_at)
            VALUES (?,?,?,?,?,?,?,?)`, [row.room_id,row.platform,row.message_id,groupReceiptAccount(row,row.external_room_id) ?? '',
            row.room_seq,row.source_id,row.event_id,row.received_at])
          lastRow = row.row_id
        }
        copied += rows.length
      }
      if (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM room_message_seq')?.n !== copied) {
        throw new Error('GROUP_ACCOUNT_MIGRATION_COPY_INCOMPLETE')
      }
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name.replace(/"/g, '""')}"`)
      db.exec('DROP TABLE room_message_seq; ALTER TABLE room_message_seq_v50 RENAME TO room_message_seq;')
      for (const schema of [...triggers, ...indexes]) db.exec(schema.sql)
      db.exec(`CREATE INDEX idx_room_message_account_seq ON room_message_seq(room_id,account_key,room_seq);
        CREATE TABLE room_account_watermarks (
        room_id TEXT NOT NULL REFERENCES rooms(room_id), account_key TEXT NOT NULL CHECK(account_key <> ''),
        read_through_seq INTEGER NOT NULL CHECK(read_through_seq >= 0), PRIMARY KEY(room_id,account_key))`)
      db.exec(`INSERT INTO room_account_watermarks(room_id,account_key,read_through_seq)
        SELECT m.room_id,m.account_key,COALESCE(MIN(CASE WHEN c.room_seq IS NULL THEN m.room_seq-1 END),MAX(m.room_seq))
          FROM room_message_seq m LEFT JOIN room_seq_confirmations c ON c.room_id=m.room_id AND c.room_seq=m.room_seq
         WHERE m.account_key<>'' GROUP BY m.room_id,m.account_key`)
      if (db.get('PRAGMA foreign_key_check')) throw new Error('GROUP_ACCOUNT_MIGRATION_FOREIGN_KEYS')
      db.run('INSERT INTO schema_migrations(version,name,applied_at) VALUES (50,?,?)', [options.name, new Date().toISOString()])
      db.exec('PRAGMA user_version=50')
      return db.get<{ known: number; unknown: number }>(`SELECT COUNT(CASE WHEN account_key<>'' THEN 1 END) AS known,
        COUNT(CASE WHEN account_key='' THEN 1 END) AS unknown FROM room_message_seq`)!
    }, { important: true })
    return { ...counts, backupFile }
  } finally {
    db.exec(foreignKeys ? 'PRAGMA foreign_keys=ON' : 'PRAGMA foreign_keys=OFF')
  }
}

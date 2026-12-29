import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

/** A restored snapshot cannot establish whether a queued delivery subsequently reached the platform. */
function retireRestoredDeliveries(db: DatabaseSync, version: number, now: Date): void {
  const at = now.toISOString()
  if (version >= 21) {
    db.prepare(`UPDATE proactive_outbox SET status='unknown', last_error_code='backup_restore',
      retry_at=NULL, updated_at=? WHERE status IN ('pending','dispatching')`).run(at)
  }
  if (version >= 24) {
    db.prepare(`UPDATE qq_reply_outbox SET status='unknown', last_error_code='backup_restore',
      retry_at=NULL, updated_at=? WHERE status IN ('pending','dispatching')`).run(at)
  }
  if (version >= 34) {
    const result = version >= 40 ? ", delivery_result='unknown'" : ''
    const retry = version >= 41 ? ', next_attempt_at=NULL' : ''
    db.prepare(`UPDATE reminders SET delivery_state='unknown', updated_at=?${result}${retry}
      WHERE channel='qq' AND status='pending' AND delivery_state IN ('unsupported','pending')`).run(at)
  }
  if (version >= 47) {
    db.prepare(`UPDATE qq_quota_reservations SET state='unknown', unknown_at=?, reason='backup-restore'
      WHERE state IN ('reserved','dispatching')`).run(now.getTime())
  }
}

/** One-use disclosure decisions and pending sends belong to the original database lifetime. */
export function retireRestoredAuthorizations(dataDir: string, version: number, now: Date): void {
  const db = new DatabaseSync(join(dataDir, 'memory.sqlite3'))
  try {
    if (version < 7) return
    db.exec('BEGIN IMMEDIATE')
    if (db.prepare("SELECT 1 FROM pragma_table_info('disclosure_grants') WHERE name='revoked_at'").get()) {
      db.prepare(`UPDATE disclosure_grants SET revoked_at=?, revoked_by='system:restore'
        WHERE used_at IS NULL AND revoked_at IS NULL`).run(now.toISOString())
      if (db.prepare('SELECT 1 FROM disclosure_grants WHERE used_at IS NULL AND revoked_at IS NULL LIMIT 1').get()) {
        throw new Error('恢复后仍有未失效的披露授权')
      }
    } else {
      // Schema v7 predates revocation. Expire outstanding grants before the normal upgrade.
      db.prepare('UPDATE disclosure_grants SET expires_at=? WHERE used_at IS NULL').run(new Date(0).toISOString())
    }
    // A snapshot cannot prove whether a saved handoff has already been consumed.
    if (db.prepare("SELECT 1 FROM operations WHERE tool IN ('continuation-save','continuation-policy') LIMIT 1").get()) {
      const at = now.toISOString()
      db.prepare(`INSERT INTO operations(op_id,persona_id,tool,args_hash,status,source,created_at,finished_at)
        VALUES(?, 'main', 'continuation-reset', '', 'ok', 'system:restore', ?, ?)`).run('resume-reset:' + randomUUID(), at, at)
    }
    retireRestoredDeliveries(db, version, now)
    if (version >= 51) {
      db.prepare(`UPDATE activity_runs SET status='unknown', finished_at=MAX(started_at,?)
        WHERE status='dispatched'`).run(now.getTime())
    }
    if (version >= 58) {
      db.prepare(`UPDATE activity_budget_runs SET state='refunded', finished_at=MAX(reserved_at,?)
        WHERE state='reserved'`).run(now.getTime())
      db.prepare(`UPDATE activity_budget_runs SET state='unknown', consumption=reservation, finished_at=MAX(dispatched_at,?)
        WHERE state='dispatched'`).run(now.getTime())
    }
    if (version >= 60) {
      db.exec(`UPDATE web_activity_schedule SET version=version+1, reason='ECOSYSTEM_ACTIVITY_BACKUP_RESTORED',
        state=CASE WHEN state='running' THEN 'unknown' ELSE 'cancelled' END
        WHERE state IN ('scheduled','waiting','running')`)
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

export function readUserVersionFromFile(dbFile: string): number | null {
  const db = new DatabaseSync(dbFile, { readOnly: true })
  try {
    const row = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined
    return row ? Number(Object.values(row)[0]) : null
  } finally {
    db.close()
  }
}

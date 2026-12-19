import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Db } from './adapter.js'
import { Core } from './store.js'
import { requestExternalSourceDeletion } from './external-source.js'
import { claimErase, completeErase, eraseProofDigest, eraseSourceContent, eraseStatusOf } from './external-source-erase.js'

const by = 'os:restore'
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** Only open the staged copy for writing. The live database stays read-only here. */
export function replayRestorePrivacy(current: string, staged: string, records: Set<string>): void {
  const file = join(staged, 'memory.sqlite3')
  const native = new DatabaseSync(file)
  const db = new Db({ driver: 'node:sqlite', file, handle: native as unknown as Db['handle'] })
  try {
    db.exec('PRAGMA foreign_keys=ON')
    db.exec('PRAGMA secure_delete=ON')
    const previous = new DatabaseSync(join(current, 'memory.sqlite3'), { readOnly: true })
    const eraseIds: string[] = []
    try {
      previous.exec('BEGIN')
      db.transaction(() => {
        const forgotten = [...records].filter(key => key.startsWith('forget:')).map(key => key.slice(7))
        if (forgotten.length) Core.replayForgotten(db, forgotten)
        for (const key of records) {
          if (!key.startsWith('withdraw:')) continue
          const sourceId = key.slice('withdraw:'.length)
          const identity = `SELECT kind,provenance,content_sha256,scope,scope_ref FROM external_sources WHERE source_id=?`
          const original = previous.prepare(identity).get(sourceId)
          const incoming = native.prepare(identity).get(sourceId)
          if (!original || JSON.stringify(original) !== JSON.stringify(incoming)) throw new Error('E_RESTORE_SOURCE_MISMATCH')
          const deletion = previous.prepare(`SELECT action FROM external_source_deletion_events
            WHERE source_id=? ORDER BY event_id DESC LIMIT 1`).get(sourceId)
          if (!deletion) throw new Error('E_RESTORE_DELETION_MISSING')
          if (eraseStatusOf(db, sourceId) === 'not_logically_deleted' || deletion.action === 'purge') {
            requestExternalSourceDeletion(db, { sourceId, by, action: deletion.action === 'purge' ? 'purge' : 'delete' })
          }
          const request = previous.prepare(`SELECT proof_digest FROM external_source_erase_events
            WHERE source_id=? AND action='erase_request' ORDER BY erase_event_id LIMIT 1`).get(sourceId)
          if (!request) continue
          const text = native.prepare('SELECT text FROM sources WHERE source_id=?').get(sourceId)?.text
          if (typeof text !== 'string') throw new Error('E_RESTORE_SOURCE_MISSING')
          const prior = native.prepare(`SELECT proof_digest FROM external_source_erase_events
            WHERE source_id=? AND action='erase_request' ORDER BY erase_event_id LIMIT 1`).get(sourceId)
          if (!request.proof_digest || (prior && prior.proof_digest !== request.proof_digest) ||
              (text !== '[erased]' && digest(text) !== request.proof_digest)) throw new Error('E_RESTORE_CONTENT_MISMATCH')
          if (eraseStatusOf(db, sourceId) === 'erased') {
            if (text !== '[erased]') throw new Error('E_RESTORE_INVALID_PROOF')
          } else {
            if (text === '[erased]' && !prior) throw new Error('E_RESTORE_MISSING_PROOF')
            eraseIds.push(sourceId)
          }
        }
      }, { important: true })
    } finally {
      previous.close()
    }
    for (const sourceId of eraseIds) {
      const claim = claimErase(db, { sourceId, by })
      if (!claim) throw new Error('E_RESTORE_ERASE_BUSY')
      const attempt = { sourceId, by, attempt: claim.eraseEventId }
      const proof = eraseSourceContent(db, attempt)
      db.exec('VACUUM')
      if (db.get('PRAGMA wal_checkpoint(TRUNCATE)')?.busy !== 0) throw new Error('E_RESTORE_BUSY')
      completeErase(db, { ...attempt, proofDigest: eraseProofDigest(proof) })
      if (eraseStatusOf(db, sourceId) !== 'erased') throw new Error('E_RESTORE_ERASE_INCOMPLETE')
    }
  } finally {
    db.close()
  }
}

export function privacyRecords(dir: string): Set<string> {
  const rows = new Set<string>()
  const file = join(dir, 'memory.sqlite3')
  if (!existsSync(file)) return rows
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('BEGIN')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    if (tables.has('artifact_revisions')) {
      for (const row of db.prepare(`SELECT artifact_id FROM artifact_revisions r
        WHERE state IN ('forgotten','retracted','deprecated')
        AND revision=(SELECT MAX(revision) FROM artifact_revisions h WHERE h.artifact_id=r.artifact_id)`).iterate()) {
        rows.add('forget:' + row.artifact_id)
      }
    }
    if (tables.has('topic_follow_events')) {
      for (const row of db.prepare(`SELECT artifact_id, revision FROM topic_follow_events t
        WHERE following=0 AND id=(SELECT MAX(id) FROM topic_follow_events h
          WHERE h.artifact_id=t.artifact_id AND h.revision=t.revision)`).iterate()) {
        rows.add('stop-topic:' + row.revision + ':' + row.artifact_id)
      }
    }
    if (tables.has('external_source_deletion_events')) {
      for (const row of db.prepare('SELECT DISTINCT source_id FROM external_source_deletion_events').iterate()) {
        rows.add('withdraw:' + row.source_id)
      }
    }
    if (tables.has('external_source_erase_events')) {
      const reader = new Db({ driver: 'node:sqlite', file, handle: db as unknown as Db['handle'] })
      for (const row of db.prepare(`SELECT e.source_id, e.action, e.stage, s.text='[erased]' AS placeholder
        FROM external_source_erase_events e JOIN sources s ON s.source_id=e.source_id
        WHERE e.erase_event_id=(SELECT MAX(h.erase_event_id) FROM external_source_erase_events h
          WHERE h.source_id=e.source_id)`).iterate()) {
        let level = row.action === 'erased' || row.placeholder ? 1 : 0
        if (row.action === 'erased' && row.stage === 'verified-v3' &&
            eraseStatusOf(reader, String(row.source_id)) === 'erased') level = 2
        rows.add('erase:' + row.source_id + ':' + level)
      }
    }
    return rows
  } finally {
    db.close()
  }
}

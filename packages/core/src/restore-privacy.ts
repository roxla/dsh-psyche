import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Db } from './adapter.js'
import { Core } from './store.js'
import { growthCandidateContentHash } from './growth-confirmation.js'
import { requestExternalSourceDeletion } from './external-source.js'
import { claimErase, completeErase, eraseProofDigest, eraseSourceContent, eraseStatusOf } from './external-source-erase.js'

const by = 'os:restore'
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

const growthDecisions = `SELECT confirmation_id, candidate_id, persona_id, decision, decided_by,
  decided_at, content_hash, scope, evidence_count, sources_hash, created_at FROM growth_confirmations`

// Keep the original ledger prefix. Replay a missing confirm only together with its
// withdrawal, inside the staging transaction. Never copy live memory text.
function replayGrowthDecision(previous: DatabaseSync, db: Db, candidateId: string): void {
  const journal = growthDecisions + ' WHERE candidate_id=? ORDER BY rowid'
  const original = previous.prepare(journal).all(candidateId)
  const staged = db.all(journal, [candidateId])
  const last = original.at(-1)
  const sequence = original.map(row => row.decision).join(',')
  if (!last || (sequence !== 'reject' && sequence !== 'confirm,withdraw') ||
      staged.length > original.length || staged.some((row, i) => JSON.stringify(row) !== JSON.stringify(original[i]))) {
    throw new Error('E_RESTORE_GROWTH_HISTORY_CONFLICT')
  }
  const candidate = db.get(`SELECT status, statement FROM growth_candidates
    WHERE candidate_id=? AND persona_id='main'`, [candidateId])
  const status = last.decision === 'reject' ? 'rejected' : 'withdrawn'
  const expectedStatus = staged.length === original.length ? status : staged.length ? 'confirmed' : 'proposed'
  if (candidate?.status !== expectedStatus) throw new Error('E_RESTORE_GROWTH_STATE_CONFLICT')
  const snapshot = growthCandidateContentHash(db, candidateId)
  const redacted = candidate.statement === '' && staged.length === original.length &&
    previous.prepare('SELECT statement FROM growth_candidates WHERE candidate_id=?').get(candidateId)?.statement === ''
  for (const row of original) {
    if (row.persona_id !== 'main' || row.sources_hash !== snapshot.sourcesHash ||
        row.evidence_count !== snapshot.evidenceCount || (!redacted && row.content_hash !== snapshot.hash)) {
      throw new Error('E_RESTORE_GROWTH_CONTENT_MISMATCH')
    }
  }
  if (staged.length === original.length) return
  for (const row of original.slice(staged.length)) {
    db.run(`INSERT INTO growth_confirmations
      (confirmation_id, candidate_id, persona_id, decision, decided_by, decided_at,
       content_hash, statement, scope, evidence_count, sources_hash, created_at)
      VALUES (?, ?, 'main', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.confirmation_id, candidateId, row.decision, row.decided_by, row.decided_at,
       row.content_hash, candidate.statement, row.scope, row.evidence_count, row.sources_hash, row.created_at])
  }
  db.run('UPDATE growth_candidates SET status=?, updated_at=? WHERE candidate_id=?',
    [status, last.decided_at, candidateId])
}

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
        if ([...records].some(key => key.startsWith('growth-decision:'))) {
          for (const row of previous.prepare(`${growthDecisions}
            WHERE persona_id='main' AND decision IN ('reject','withdraw') ORDER BY rowid`).iterate()) {
            replayGrowthDecision(previous, db, String(row.candidate_id))
          }
        }
        for (const key of records) {
          if (key.startsWith('restrict:') || key.startsWith('secret:')) {
            const artifactId = key.slice(key.indexOf(':') + 1)
            Core.replayDisclosure(db, artifactId, key.startsWith('secret:') ? 'secret' : 'restricted')
            continue
          }
          if (key.startsWith('growth-revoke:')) {
            const proof = previous.prepare(`SELECT args_hash,source,created_at,finished_at FROM operations
              WHERE op_id=? AND tool='growth-revoke' AND persona_id='main' AND status='ok'`).get(key)
            if (!proof) throw new Error('E_RESTORE_GROWTH_PROOF_MISSING')
            native.prepare(`INSERT INTO operations(op_id,persona_id,tool,args_hash,status,source,created_at,finished_at)
              VALUES(?,'main','growth-revoke',?,'ok',?,?,?) ON CONFLICT(op_id) DO NOTHING`)
              .run(key, proof.args_hash, proof.source, proof.created_at, proof.finished_at)
            continue
          }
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

export function privacyRecords(dir: string, inspectArchive = false): Set<string> {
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
    // A live restriction is relevant if a previous revision was more permissive.
    // An incoming head may already be more restrictive, even in its first revision.
    if (tables.has('artifact_revisions') &&
        db.prepare("SELECT 1 FROM pragma_table_info('artifact_revisions') WHERE name='disclosure'").get()) {
      for (const row of db.prepare(`SELECT artifact_id, disclosure, state FROM artifact_revisions r
        WHERE revision=(SELECT MAX(revision) FROM artifact_revisions h WHERE h.artifact_id=r.artifact_id)
          AND (? OR (r.disclosure<>'public' AND r.state NOT IN ('forgotten','retracted','deprecated','superseded')
            AND EXISTS (SELECT 1 FROM artifact_revisions p WHERE p.artifact_id=r.artifact_id
              AND p.revision<r.revision AND (p.disclosure='public' OR
                (p.disclosure='restricted' AND r.disclosure='secret')))))`).iterate(Number(inspectArchive))) {
        const inactive = ['forgotten','retracted','deprecated','superseded'].includes(String(row.state))
        if (inactive || row.disclosure === 'secret') rows.add('secret:' + row.artifact_id)
        if (row.disclosure === 'restricted' || (inspectArchive && (inactive || row.disclosure === 'secret'))) {
          rows.add('restrict:' + row.artifact_id)
        }
      }
    }
    if (tables.has('growth_confirmations')) {
      for (const row of db.prepare(`${growthDecisions}
        WHERE persona_id='main' AND decision IN ('reject','withdraw')`).iterate()) {
        const candidate = db.prepare('SELECT status FROM growth_candidates WHERE candidate_id=? AND persona_id=?')
          .get(row.candidate_id, row.persona_id)
        const expected = row.decision === 'reject' ? 'rejected' : 'withdrawn'
        if (candidate?.status !== expected) throw new Error('E_RESTORE_GROWTH_STATE_CONFLICT')
        rows.add('growth-decision:' + digest(JSON.stringify(row)))
      }
    }
    if (tables.has('operations')) {
      for (const row of db.prepare(`SELECT op_id FROM operations WHERE op_id GLOB 'growth-revoke:*'
        AND persona_id='main' AND tool='growth-revoke' AND status='ok'`).iterate()) rows.add(String(row.op_id))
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

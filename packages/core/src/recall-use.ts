import type { Db } from './adapter.js'
import { derivedArtifactVisible } from './derived-access.js'
import type { FtsHit } from './fts.js'
import type { InjectionManifest } from './injection-manifest.js'
import { RECALL_RETENTION_DAYS } from './recall-receipt.js'

const retention = RECALL_RETENTION_DAYS * 86_400_000
const personal = derivedArtifactVisible('r.artifact_id', 'r.revision', { surface: 'personal', platform: 'desktop' })

/** Only called after a checked model request emits text. Replay of the same turn counts once. */
export function recordRecallResponse(db: Db, manifest: InjectionManifest, current: () => boolean): void {
  const { runId, requestId, sessionId, turn, items } = manifest
  if (!sessionId || !runId || !items.length || (manifest.purpose !== null && manifest.purpose !== 'chat') || !current()) return
  db.transaction(() => {
    const at = Date.now()
    for (const item of items) {
      db.run(`INSERT INTO recall_use_events(run_id,artifact_id,revision,kind,recorded_at)
        SELECT c.run_id,c.artifact_id,c.revision,'response',?
        FROM recall_candidates c JOIN recall_runs u ON c.run_id=u.run_id
        WHERE u.run_id=? AND u.request_id=? AND u.session_ref=? AND u.turn=?
          AND u.composition_status='completed' AND u.query_mode='pre-step' AND u.abstained=0
          AND c.artifact_id=? AND c.revision=? AND c.eligible=1 AND c.selected=1 AND c.composed=1
        ON CONFLICT DO NOTHING`, [at, runId, requestId, sessionId, turn, item.artifactId, item.revision])
    }
    if (!current()) throw new Error('RECALL_RESPONSE_EXPIRED')
  })
}

interface UseRow {
  eventId: number
  turn: number
  recordedAt: number
  statement: string
  kind: 'response' | 'confirmed' | 'withdrawn'
}

const latest = `e.id=(SELECT max(f.id) FROM recall_use_events f WHERE f.run_id=e.run_id
  AND f.artifact_id=e.artifact_id AND f.revision=e.revision)`

export function recentRecallUse(db: Db, now = Date.now()): UseRow[] {
  return db.all<UseRow>(`SELECT e.id AS eventId,u.turn,seen.recorded_at AS recordedAt,r.statement,e.kind
    FROM recall_use_events seen
    JOIN recall_runs u ON u.run_id=seen.run_id
    JOIN recall_use_events e ON e.run_id=seen.run_id AND e.artifact_id=seen.artifact_id AND e.revision=seen.revision
    JOIN artifact_revisions r ON r.artifact_id=e.artifact_id AND r.revision=e.revision
    WHERE seen.kind='response' AND seen.recorded_at BETWEEN ? AND ?
      AND u.scope_type='personal' AND u.persona_id='main' AND ${latest}
      AND r.revision=(SELECT max(h.revision) FROM artifact_revisions h WHERE h.artifact_id=r.artifact_id)
      AND r.state='active' AND (${personal.sql})
    ORDER BY seen.id DESC LIMIT 20`, [now - retention, now, ...personal.params])
}

export function setRecallUse(db: Db, input: { eventId?: unknown; confirmed?: unknown },
  ownerId: string, current: () => boolean): UseRow[] {
  const { eventId, confirmed } = input
  if (typeof eventId !== 'number' || !Number.isSafeInteger(eventId) || typeof confirmed !== 'boolean' ||
      !/^host:owner:[a-f0-9]{64}$/.test(ownerId)) throw new Error('ECOSYSTEM_INVALID_FEEDBACK')
  return db.transaction(() => {
    if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    const row = recentRecallUse(db).find(item => item.eventId === eventId)
    if (!row || (row.kind === 'confirmed') === confirmed) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    db.run(`INSERT INTO recall_use_events(run_id,artifact_id,revision,kind,owner_id,recorded_at)
      SELECT run_id,artifact_id,revision,?,?,? FROM recall_use_events WHERE id=?`,
      [confirmed ? 'confirmed' : 'withdrawn', ownerId, Date.now(), eventId])
    const items = recentRecallUse(db)
    if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    return items
  })
}

/** Recent confirmations can advance a hit at most two positions within its admitted window. */
export function rankPersonalUse(db: Db, hits: FtsHit[], now = Date.now()): FtsHit[] {
  if (hits.length < 2) return hits
  const ranked = hits.map((hit, index) => {
    if (hit.state !== 'active') return { hit, rank: index }
    const confirmations = db.all<{ at: number }>(`SELECT seen.recorded_at AS at FROM recall_use_events e
      JOIN recall_runs u ON u.run_id=e.run_id
      JOIN recall_use_events seen ON seen.run_id=e.run_id AND seen.artifact_id=e.artifact_id AND seen.revision=e.revision
      WHERE e.artifact_id=? AND e.revision=? AND e.kind='confirmed' AND ${latest}
        AND u.scope_type='personal' AND u.persona_id='main' AND seen.kind='response'
        AND seen.recorded_at BETWEEN ? AND ? ORDER BY seen.recorded_at DESC LIMIT 3`,
      [hit.artifactId, hit.revision, now - retention, now])
    const weight = confirmations.reduce((sum, row) => sum + 1 - (now - row.at) / retention, 0)
    return { hit, rank: index - Math.min(2.5, 1.5 * weight) }
  })
  return ranked.sort((a, b) => a.rank - b.rank).map(row => row.hit)
}

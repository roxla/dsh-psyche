import type { Db } from './adapter.js'

// Withdrawal retires the evidence supporting this claim. The same words
// can be proposed again only from a later, independently attributable event.
export function independentAfterWithdrawal(
  db: Db, personaId: string, semanticKey: string, statement: string, scope: string,
  sources: string[], proposedAt?: string,
): boolean {
  const incoming = JSON.stringify(sources)
  // Another artifact can carry a reworded quotation of the withdrawn material.
  // Follow explicit links, without disqualifying unrelated facts in that session.
  const retired = db.all<{ candidate_id: string; decided_at: string; semantic_key: string; scope: string }>(
    `WITH RECURSIVE quoted(source_id) AS (
       SELECT ref.value FROM sources s JOIN json_each(s.quoted_source_refs) ref
        WHERE s.source_id IN (SELECT value FROM json_each(?))
       UNION
       SELECT ref.value FROM quoted q JOIN sources s ON s.source_id=q.source_id
         JOIN json_each(s.quoted_source_refs) ref
     )
     SELECT c.candidate_id, w.decided_at, c.semantic_key, w.scope
       FROM growth_confirmations w JOIN growth_candidates c ON c.candidate_id=w.candidate_id
      WHERE w.persona_id=? AND w.decision='withdraw'
        AND (w.statement=? OR c.semantic_key=? OR w.candidate_id IN (
          SELECT g.candidate_id FROM quoted q JOIN growth_candidate_sources g ON g.source_id=q.source_id
        ))`,
    [incoming, personaId, statement, semanticKey],
  )
  if (!retired.length) return true
  // A new ID does not make a late event fresh. Preserve independent claims
  // already assessed in another scope or before this withdrawal.
  const sameClaim = retired.filter(row => row.semantic_key === semanticKey ||
    (row.scope === scope && (!proposedAt || row.decided_at <= proposedAt)))
  if (sameClaim.length) {
    const last = sameClaim.reduce((latest, row) => Math.max(latest, Date.parse(row.decided_at)), -Infinity)
    if (!Number.isFinite(last)) return false
    const fresh = db.get<{ n: number }>(
      `SELECT count(*) n FROM sources WHERE source_id IN (SELECT value FROM json_each(?))
          AND persona_id=? AND origin='user' AND julianday(captured_at)>julianday(?)
          AND coalesce(nullif(independence_key,''), nullif(activity_window_key,'')) IS NOT NULL`,
      [incoming, personaId, new Date(last).toISOString()],
    )
    if (fresh?.n !== sources.length) return false
  }
  // Follow both sides, including a mirror of the original quotation.
  // UNION terminates even if a historical import contains a cycle.
  const overlap = db.get(
    `WITH RECURSIVE lineage(retired, source_id) AS (
       SELECT 0, value FROM json_each(?)
       UNION
       SELECT 1, source_id FROM growth_candidate_sources WHERE candidate_id IN (SELECT value FROM json_each(?))
       UNION
       SELECT l.retired, ref.value FROM lineage l JOIN sources q ON q.source_id=l.source_id
         JOIN json_each(q.quoted_source_refs) ref
     ), evidence AS (
       SELECT l.retired, s.source_id, s.platform, s.session_ref, s.activity_window_key, s.capture_key,
              s.message_id, s.turn_id, s.metadata, coalesce(nullif(s.independence_key,''), s.activity_window_key) AS evidence_key
         FROM lineage l JOIN sources s ON s.source_id=l.source_id
     )
     SELECT 1 FROM evidence a JOIN evidence b ON a.retired=0 AND b.retired=1
       WHERE a.source_id=b.source_id OR a.evidence_key=b.evidence_key OR a.activity_window_key=b.activity_window_key
         OR (a.platform=b.platform AND a.session_ref=b.session_ref AND (
           a.capture_key=b.capture_key OR a.message_id=b.message_id OR a.turn_id=b.turn_id
           OR (json_valid(a.metadata) AND json_valid(b.metadata)
             AND json_extract(a.metadata,'$.dsh.seq')=json_extract(b.metadata,'$.dsh.seq'))
         ))
       LIMIT 1`,
    [incoming, JSON.stringify(retired.map(row => row.candidate_id))],
  )
  return !overlap
}

export function growthRenewalAllowed(db: Db, candidateId: string): boolean {
  const row = db.get<{
    persona_id: string; semantic_key: string; statement: string; status: string; scope: string; created_at: string
  }>(
    'SELECT persona_id, semantic_key, statement, status, scope, created_at FROM growth_candidates WHERE candidate_id=?', [candidateId])
  if (!row) return false
  if (row.status !== 'proposed' && row.status !== 'confirmed') return true
  const sources = db.all<{ source_id: string }>(
    'SELECT source_id FROM growth_candidate_sources WHERE candidate_id=?', [candidateId])
  return independentAfterWithdrawal(db, row.persona_id, row.semantic_key, row.statement, row.scope,
    sources.map(item => item.source_id), row.created_at)
}

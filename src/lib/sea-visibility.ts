import { andMemoryActive } from './store.js'

// The local management capability has no Contact or Room audience. Require
// personal provenance and apply source withdrawal before projecting any row.
export function seaSourceVisible(source: string): string {
  return `(${personalSource(source)} AND (${source}.quoted_source_refs = '[]' OR NOT EXISTS (
    WITH RECURSIVE quoted(source_id) AS (
      SELECT ${source}.source_id
      UNION SELECT j.value FROM quoted q JOIN sources parent ON parent.source_id = q.source_id
        JOIN json_each(CASE WHEN json_valid(parent.quoted_source_refs) THEN parent.quoted_source_refs ELSE '[]' END) j
    )
    SELECT 1 FROM quoted q LEFT JOIN sources p ON p.source_id = q.source_id
    WHERE NOT COALESCE(${personalSource('p')}, 0)
  )))`
}

function personalSource(source: string): string {
  return `(${source}.persona_id = 'main'
    AND ${source}.channel IN ('desktop', 'web', 'system')
    AND ${source}.platform <> 'qq'
    AND ${source}.room_id IS NULL
    AND json_valid(${source}.quoted_source_refs) AND substr(ltrim(${source}.quoted_source_refs), 1, 1) = '['
    AND NOT EXISTS (SELECT 1 FROM project_session_bindings b WHERE b.persona_id = ${source}.persona_id AND b.session_ref = ${source}.session_ref)
    AND NOT EXISTS (SELECT 1 FROM quarantined_sources q WHERE q.source_id = ${source}.source_id)
    AND NOT EXISTS (SELECT 1 FROM external_source_deletion_events d WHERE d.source_id = ${source}.source_id)
    AND ((${source}.origin <> 'external' AND NOT EXISTS (
      SELECT 1 FROM external_sources x WHERE x.source_id = ${source}.source_id
    )) OR EXISTS (
      SELECT 1 FROM external_sources x WHERE x.source_id = ${source}.source_id
        AND x.scope = 'personal' AND x.disclosure = 'public'
    )))`
}

function seaEventPersonal(event: string): string {
  return `(${event}.persona_id = 'main' AND ${event}.room_id IS NULL
    AND EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id = ${event}.event_id)
    AND NOT EXISTS (
      SELECT 1 FROM event_sources es LEFT JOIN sources ss ON ss.source_id = es.source_id
      WHERE es.event_id = ${event}.event_id AND NOT COALESCE(${seaSourceVisible('ss')}, 0)
    ))`
}

export function seaEventVisible(event: string): string {
  // The trigger index starts with artifact_id. Collect restricted IDs once per query.
  return `(${seaEventPersonal(event)} AND ${event}.event_id NOT IN (
    SELECT t.event_id FROM artifact_trigger_events t JOIN artifacts a ON a.artifact_id = t.artifact_id
      ${seaHeadJoin('a', 'h')}
    WHERE a.persona_id = 'main'
      AND NOT ${seaRevisionVisible('h')}
  ))`
}

export function seaRevisionVisible(revision: string): string {
  return `(${revision}.disclosure = 'public'
    AND ${revision}.state <> 'forgotten'
    AND NOT EXISTS (
      SELECT 1 FROM artifact_evidence ae LEFT JOIN sources ss ON ss.source_id = ae.source_id
      WHERE ae.artifact_id = ${revision}.artifact_id AND ae.revision = ${revision}.revision
        AND NOT COALESCE(${seaSourceVisible('ss')}, 0)
    )
    AND NOT EXISTS (
      SELECT 1 FROM artifact_trigger_events ate LEFT JOIN events te ON te.event_id = ate.event_id
      WHERE ate.artifact_id = ${revision}.artifact_id AND ate.revision = ${revision}.revision
        AND NOT COALESCE(${seaEventPersonal('te')}, 0)
    ))`
}

export function seaHeadJoin(artifact: string, revision: string): string {
  return `JOIN artifact_revisions ${revision} ON ${revision}.artifact_id = ${artifact}.artifact_id
    AND ${revision}.revision = (SELECT MAX(revision) FROM artifact_revisions WHERE artifact_id = ${artifact}.artifact_id)`
}

export function seaHeadVisible(artifact: string, revision: string): string {
  return `(${artifact}.persona_id = 'main' AND ${seaRevisionVisible(revision)} ${andMemoryActive(artifact)})`
}

export function seaIndependentEvidence(revision: string): string {
  return `(SELECT COUNT(DISTINCT CASE WHEN ae.relation = 'supports' THEN NULLIF(ae.independence_key, '') END)
    FROM artifact_evidence ae WHERE ae.artifact_id = ${revision}.artifact_id AND ae.revision = ${revision}.revision)`
}

export function seaSubjects(raw: string): string[] {
  try {
    const list: unknown = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return [...new Set(list.filter((key): key is string => typeof key === 'string')
      .map((key) => key.trim()).filter((key) => key && !/^(?:contact:|room:|source:|event:|ct_|room_|src_|evt_)/i.test(key)))].sort()
  } catch {
    return []
  }
}

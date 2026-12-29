import type { SqlParam } from './adapter.js'
import { andExternalSourceActive } from './external-source.js'
import { sourceSessionCondition, type FtsScope } from './fts.js'
import { andMemoryActive } from './memory-hygiene.js'

/** Runtime authority supplied by the host or a trusted local caller. It is never stored in a diary. */
export interface DerivedAccess extends FtsScope {
  isCurrent?: () => boolean
}

export interface DerivedCondition {
  sql: string
  params: SqlParam[]
}

export function derivedAccessCurrent(access: DerivedAccess): boolean {
  if (access.surface === 'personal') {
    if (access.qqAccountId !== undefined || access.platform === 'qq' || access.allowPersonal === false) return false
  } else {
    if (access.surface !== 'private' && access.surface !== 'group') return false
    if (access.platform !== 'qq' || !/^[1-9][0-9]{0,19}$/.test(access.qqAccountId ?? '') ||
        !access.sessionRef?.trim() || !access.isCurrent) return false
    if (access.surface === 'private' ? !access.contactId?.trim() : !access.roomId?.trim()) return false
  }
  try { return access.isCurrent?.() ?? true } catch { return false }
}

function subjectsVisible(refs: string, access: DerivedAccess): DerivedCondition {
  const contact = access.surface === 'private' || access.surface === 'personal' ? access.contactId?.trim() || null : null
  const room = access.surface === 'group' ? access.roomId?.trim() || null : null
  return {
    sql: `CASE WHEN json_valid(${refs}) AND substr(ltrim(${refs}),1,1)='[' THEN NOT EXISTS (
      SELECT 1 FROM json_each(${refs}) j WHERE j.type <> 'text'
        OR j.value GLOB 'project:*' OR j.value GLOB 'prj_*'
        OR (j.value GLOB 'ct_*' AND ? IS NULL AND ? IS NULL)
        OR (j.value GLOB 'ct_*' AND ? IS NOT NULL AND j.value <> ?)
        OR (j.value GLOB 'rm_*' AND j.value IS NOT ?)
    ) ELSE 0 END`,
    params: [contact, room, contact, contact, room],
  }
}

function sourceAudience(access: DerivedAccess): DerivedCondition {
  if (access.surface === 'personal') {
    return { sql: "s2.channel IN ('desktop','web','system') AND s2.platform <> 'qq' AND s2.room_id IS NULL", params: [] }
  }
  const account = sourceSessionCondition('s2', access)
  return access.surface === 'group'
    ? { sql: `s2.channel='group' AND s2.room_id=? AND ${account.sql}`, params: [access.roomId!.trim(), ...account.params] }
    : { sql: `s2.channel='private' AND s2.sender_contact_id=? AND s2.room_id IS NULL AND ${account.sql}`, params: [access.contactId!.trim(), ...account.params] }
}

/**
 * Raw material can restate a forgotten claim even when a different claim from
 * the same message is still valid. Keep the latter searchable, but withhold
 * the unsplit message from automatic derivation until explicit restoration.
 */
export function sourceCanBeDerived(alias: string, purpose: 'internal' | 'handoff' = 'internal'): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('E_ALIAS_INVALID')
  // A handoff can reproduce the entire input in a different session. Check
  // every current claim tied to the input, including its earlier evidence.
  const restricted = purpose === 'handoff'
    ? "fr.disclosure IS NOT 'public' OR fr.state IN ('forgotten','retracted','deprecated','superseded')"
    : "fr.state IN ('forgotten','retracted','deprecated')"
  return `NOT EXISTS (
    SELECT 1 FROM artifact_evidence basis
    WHERE basis.source_id=${alias}.source_id AND (
      SELECT ${restricted} FROM artifact_revisions fr WHERE fr.artifact_id=basis.artifact_id
      ORDER BY fr.revision DESC LIMIT 1
    )
  )`
}

// Conversation excerpts may include an assistant answer. Growth requires
// independent material. Neither can expand its scope through quoted sources.
export function sameScopeEvidenceActive(alias: string, purpose: 'conversation' | 'growth'): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error('E_ALIAS_INVALID')
  const origins = purpose === 'conversation' ? "v.origin IN ('user','self')" : "v.origin IN ('user','external')"
  return `NOT EXISTS (
      WITH RECURSIVE basis(source_id) AS (
        SELECT ${alias}.source_id
        UNION
        SELECT ref.value FROM basis b JOIN sources q ON q.source_id=b.source_id
          JOIN json_each(CASE WHEN json_valid(q.quoted_source_refs) THEN q.quoted_source_refs ELSE '[]' END) ref
      )
      SELECT 1 FROM basis b LEFT JOIN sources v ON v.source_id=b.source_id
      WHERE NOT COALESCE((
        v.persona_id=${alias}.persona_id AND v.platform=${alias}.platform AND v.channel=${alias}.channel
        AND v.session_ref IS ${alias}.session_ref AND v.room_id IS ${alias}.room_id
        AND v.sender_contact_id IS ${alias}.sender_contact_id
        AND ${origins}
        ${purpose === 'growth' ? `AND NOT EXISTS (
          SELECT 1 FROM operations deny WHERE deny.op_id='growth-revoke:'||v.source_id
            AND deny.persona_id=v.persona_id AND deny.tool='growth-revoke' AND deny.status='ok'
        )` : ''}
        AND json_valid(v.quoted_source_refs) AND substr(ltrim(v.quoted_source_refs),1,1)='['
        AND ${andExternalSourceActive('v')} AND ${sourceCanBeDerived('v')}
        AND NOT EXISTS (SELECT 1 FROM quarantined_sources q WHERE q.source_id=v.source_id)
        AND NOT EXISTS (SELECT 1 FROM project_session_bindings p WHERE p.persona_id=v.persona_id AND p.session_ref=v.session_ref)
      ),0)
    )`
}

/** Follow quoted sources too. A missing row, malformed link, or weaker authority rejects the whole derivation. */
export function derivedSourceVisible(sourceId: string, access: DerivedAccess, projectId?: string,
  options?: { purpose: 'handoff'; branchKey?: string }): DerivedCondition {
  const audience = sourceAudience(access)
  const refs = "CASE WHEN json_valid(q.quoted_source_refs) THEN q.quoted_source_refs ELSE '[]' END"
  const scope = access.surface === 'group' ? 'room' : access.surface === 'private' ? 'contact' : 'personal'
  const key = scope === 'room' ? access.roomId?.trim() : scope === 'contact' ? access.contactId?.trim() : null
  const branch = options?.branchKey
  const branchFilter = branch === undefined ? '' : `AND (s2.platform<>'project-mcp' OR
    CASE WHEN json_valid(s2.metadata) THEN json_extract(s2.metadata, '$.projectId')=?
      AND json_extract(s2.metadata, '$.branchKey')=? ELSE 0 END)`
  const project = projectId === undefined
    ? `NOT EXISTS (SELECT 1 FROM project_session_bindings b WHERE b.persona_id=s2.persona_id AND b.session_ref=s2.session_ref)`
    : `EXISTS (SELECT 1 FROM project_session_bindings b
        WHERE b.persona_id=s2.persona_id AND b.session_ref=s2.session_ref AND b.project_id=? AND b.platform='desktop'
          AND b.bound_at<=s2.captured_at AND (b.unbound_at IS NULL OR b.unbound_at>s2.captured_at))`
  return {
    sql: `NOT EXISTS (
      WITH RECURSIVE provenance(source_id) AS (
        SELECT ${sourceId}
        UNION SELECT j.value FROM provenance p JOIN sources q ON q.source_id=p.source_id JOIN json_each(${refs}) j
      )
      SELECT 1 FROM provenance p LEFT JOIN sources s2 ON s2.source_id=p.source_id
      WHERE NOT COALESCE((s2.persona_id='main' AND (${audience.sql})
        AND json_valid(s2.quoted_source_refs) AND substr(ltrim(s2.quoted_source_refs),1,1)='['
        AND ${andExternalSourceActive('s2')} AND ${sourceCanBeDerived('s2', options?.purpose)}
        AND NOT EXISTS (SELECT 1 FROM quarantined_sources q WHERE q.source_id=s2.source_id)
        AND (${project}) ${branchFilter}
        AND (s2.origin='user' OR EXISTS (
          SELECT 1 FROM external_sources x WHERE x.source_id=s2.source_id AND s2.origin='external'))
        AND NOT EXISTS (SELECT 1 FROM external_sources x WHERE x.source_id=s2.source_id
          AND (x.disclosure <> 'public' OR x.scope <> ? OR x.scope_ref IS NOT ?))
      ),0))`,
    params: [...audience.params, ...(projectId === undefined ? [] : [projectId]),
      ...(branch === undefined ? [] : [projectId ?? null, branch]), scope, key ?? null],
  }
}

function eventEvidenceVisible(event: string, access: DerivedAccess): DerivedCondition {
  const subject = subjectsVisible(`${event}.subject_refs`, access)
  const source = derivedSourceVisible('es.source_id', access)
  return {
    sql: `(${event}.persona_id='main' AND ${event}.room_id IS ? AND (${subject.sql})
      AND EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=${event}.event_id)
      AND NOT EXISTS (SELECT 1 FROM project_session_bindings b WHERE b.persona_id=${event}.persona_id AND b.session_ref=${event}.session_id)
      AND NOT EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=${event}.event_id AND NOT (${source.sql})))`,
    params: [access.surface === 'group' ? access.roomId!.trim() : null, ...subject.params, ...source.params],
  }
}

/** Check both the pinned revision and the current head. Supersession keeps verifiable history; withdrawal hides it. */
export function derivedArtifactVisible(id: string, revision: string, access: DerivedAccess): DerivedCondition {
  const subject = subjectsVisible('dr.subject_refs', access)
  const source = derivedSourceVisible('ae.source_id', access)
  const event = eventEvidenceVisible('de', access)
  return {
    sql: `NOT EXISTS (
      WITH RECURSIVE lineage(artifact_id, revision) AS (
        SELECT ${id}, ${revision}
        UNION SELECT l.from_artifact_id,l.from_revision FROM lineage p JOIN artifact_lineage l
          ON l.artifact_id=p.artifact_id AND l.revision=p.revision
        UNION SELECT p.artifact_id,(SELECT MAX(h.revision) FROM artifact_revisions h WHERE h.artifact_id=p.artifact_id)
          FROM lineage p
      )
      SELECT 1 FROM lineage p LEFT JOIN artifacts da ON da.artifact_id=p.artifact_id
        LEFT JOIN artifact_revisions dr ON dr.artifact_id=p.artifact_id AND dr.revision=p.revision
      WHERE NOT COALESCE((da.persona_id='main' AND dr.disclosure='public'
        AND (dr.state IN ('active','challenged') OR (dr.state='superseded' AND EXISTS (
          SELECT 1 FROM artifact_revisions next WHERE next.artifact_id=dr.artifact_id AND next.revision>dr.revision)))
        ${andMemoryActive('da')} AND (${subject.sql})
        AND EXISTS (SELECT 1 FROM artifact_evidence ae WHERE ae.artifact_id=dr.artifact_id AND ae.revision=dr.revision)
        AND NOT EXISTS (SELECT 1 FROM artifact_evidence ae WHERE ae.artifact_id=dr.artifact_id AND ae.revision=dr.revision
          AND NOT (${source.sql}))
        AND NOT EXISTS (SELECT 1 FROM artifact_trigger_events te LEFT JOIN events de ON de.event_id=te.event_id
          WHERE te.artifact_id=dr.artifact_id AND te.revision=dr.revision AND NOT COALESCE((${event.sql}),0))
      ),0)
    )`,
    params: [...subject.params, ...source.params, ...event.params],
  }
}

export function derivedEventVisible(alias: string, access: DerivedAccess): DerivedCondition {
  const event = eventEvidenceVisible(alias, access)
  const artifact = derivedArtifactVisible('at.artifact_id', 'at.revision', access)
  return {
    sql: `(${event.sql}) AND NOT EXISTS (SELECT 1 FROM artifact_trigger_events at
      WHERE at.event_id=${alias}.event_id AND NOT (${artifact.sql}))`,
    params: [...event.params, ...artifact.params],
  }
}

export function derivedTensionVisible(alias: string, access: DerivedAccess): DerivedCondition {
  const left = derivedArtifactVisible(`${alias}.left_artifact_id`, `${alias}.left_revision`, access)
  const right = derivedArtifactVisible(`${alias}.right_artifact_id`, `${alias}.right_revision`, access)
  const event = eventEvidenceVisible('te', access)
  return {
    sql: `(${left.sql}) AND (${right.sql}) AND (${alias}.event_id IS NULL
      OR EXISTS (SELECT 1 FROM events te WHERE te.event_id=${alias}.event_id AND (${event.sql})))`,
    params: [...left.params, ...right.params, ...event.params],
  }
}

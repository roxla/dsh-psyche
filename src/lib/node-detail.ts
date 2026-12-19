import { verifiedWebImport } from './web-import-source.js'
import type { Db } from './adapter.js'
import { seaEventVisible, seaHeadJoin, seaHeadVisible, seaIndependentEvidence, seaRevisionVisible, seaSourceVisible, seaSubjects } from './sea-visibility.js'

const HISTORY_LIMIT = 24
const LINK_LIMIT = 8
const EVIDENCE_LIMIT = 5

interface RevisionRow {
  revision: number
  state: string
  statement: string
  subject_refs: string
  confidence: string
  independent: number
  basis: number
  created_at: string
}

interface EvidenceRow {
  revision: number
  relation: string
  confidence: string
  createdAt: string
  channel: string
  sourceId: string
}

function externalPreview(db: Db, sourceId: string) {
  const source = verifiedWebImport(db, sourceId)
  if (!source) return
  const { meta, title, url } = source
  const preview = { url, title }
  if (source.kind === 'web' && meta.locator === 'normalized-text-lines') return preview
  if (meta.contentLevel !== 'subtitles' || meta.locator !== 'cue-time-ranges' || source.kind !== 'video') return
  const lines = source.text.split('\n')
  if (lines.length !== meta.cueCount || lines.length > 500) return
  const first = /^\[((?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}) --> ((?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3})\] (.+)$/u.exec(lines[0]!)
  if (!first) return
  return { ...preview, subtitle: { from: first[1]!, to: first[2]!, excerpt: first[3]!.slice(0, 160), count: lines.length } }
}

export function buildNodeDetail(db: Db, id: string, evidencePage = 1, linkPage = 1, historyPage = 1) {
  if (!Number.isSafeInteger(evidencePage) || evidencePage < 1) return null
  if (!Number.isSafeInteger(linkPage) || linkPage < 1 || !Number.isSafeInteger((linkPage - 1) * LINK_LIMIT)) return null
  if (!Number.isSafeInteger(historyPage) || historyPage < 1 || !Number.isSafeInteger((historyPage - 1) * (HISTORY_LIMIT - 1) + 1)) return null
  return db.transaction(() => artifactDetail(db, id, evidencePage, linkPage, historyPage) ?? eventDetail(db, id, linkPage), { deferred: true })
}

function artifactDetail(db: Db, id: string, requestedPage: number, linkPage: number, historyPage: number) {
  const offset = (linkPage - 1) * LINK_LIMIT
  const item = db.get<{ kind: string; created_at: string; updated_at: string; revision: number }>(
    `SELECT a.kind, a.created_at, r.created_at AS updated_at, r.revision
       FROM artifacts a ${seaHeadJoin('a', 'r')}
      WHERE a.artifact_id = ? AND ${seaHeadVisible('a', 'r')}`, [id],
  )
  if (!item) return null
  // Reserve the first row for the current visible head on every page.
  const priorOffset = (historyPage - 1) * (HISTORY_LIMIT - 1)
  const readRevisions = (limit: number, start: number) => db.all<RevisionRow>(
    `SELECT r.revision, r.state, r.statement, r.subject_refs, r.confidence, r.created_at,
            ${seaIndependentEvidence('r')} AS independent,
            (SELECT COUNT(*) FROM artifact_evidence ae WHERE ae.artifact_id = r.artifact_id AND ae.revision = r.revision) AS basis
       FROM artifact_revisions r WHERE r.artifact_id = ? AND ${seaRevisionVisible('r')}
      ORDER BY r.revision DESC LIMIT ? OFFSET ?`, [id, limit, start],
  ).map((row) => ({
    revision: row.revision, state: row.state, statement: row.statement, disclosure: 'public', withheld: false as const,
    subjectRefs: seaSubjects(row.subject_refs), confidence: row.confidence, basisCount: row.basis,
    independentEvidenceCount: row.independent, createdAt: row.created_at,
  }))
  const rows = historyPage === 1 ? readRevisions(HISTORY_LIMIT + 1, 0)
    : [...readRevisions(1, 0), ...readRevisions(HISTORY_LIMIT, priorOffset + 1)]
  const revisions = rows.slice(0, HISTORY_LIMIT)
  const head = revisions[0]
  if (!head || head.revision !== item.revision) return null
  // Evidence spans all readable revisions, independently of the history panel's display limit.
  const visibleEvidence = `FROM artifact_evidence ae
    JOIN artifact_revisions r ON r.artifact_id = ae.artifact_id AND r.revision = ae.revision
    JOIN sources s ON s.source_id = ae.source_id
    WHERE ae.artifact_id = ? AND ${seaRevisionVisible('r')} AND ${seaSourceVisible('s')}`
  const evidenceTotal = db.get<{ total: number }>(`SELECT COUNT(*) AS total ${visibleEvidence}`, [id])!.total
  const evidencePages = Math.max(1, Math.ceil(evidenceTotal / EVIDENCE_LIMIT))
  const evidencePage = Math.min(requestedPage, evidencePages)
  const evidence = db.all<EvidenceRow>(
    `SELECT ae.revision, ae.relation, ae.confidence, ae.created_at AS createdAt, s.channel, s.source_id AS sourceId
       ${visibleEvidence}
      ORDER BY ae.revision DESC, ae.created_at DESC, ae.source_id, ae.relation LIMIT ? OFFSET ?`,
    [id, EVIDENCE_LIMIT, (evidencePage - 1) * EVIDENCE_LIMIT],
  ).map(({ sourceId, ...row }) => ({
    ...row, preview: row.channel === 'web' ? externalPreview(db, sourceId) : undefined,
  }))
  const triggers = db.all<{ eventId: string; type: string; at: string }>(
    `SELECT e.event_id AS eventId, e.type, e.at FROM artifact_trigger_events t JOIN events e ON e.event_id = t.event_id
      WHERE t.artifact_id = ? AND t.revision = ? AND ${seaEventVisible('e')}
      ORDER BY e.at DESC, e.event_id LIMIT ? OFFSET ?`, [id, item.revision, LINK_LIMIT + 1, offset],
  )
  const relations = db.all<{ relation: string; targetId: string; targetKind: string; targetRevision: number; targetStatement: string; withheld: false }>(
    `SELECT x.relation, a.artifact_id AS targetId, a.kind AS targetKind, r.revision AS targetRevision, r.statement AS targetStatement
       FROM artifact_relations x JOIN artifacts a ON a.artifact_id = x.target_artifact_id ${seaHeadJoin('a', 'r')}
      WHERE x.artifact_id = ? AND x.revision = ? AND ${seaHeadVisible('a', 'r')}
        AND (x.target_revision IS NULL OR x.target_revision = r.revision)
      ORDER BY x.created_at DESC, a.artifact_id, x.relation LIMIT ? OFFSET ?`, [id, item.revision, LINK_LIMIT + 1, offset],
  ).map((row) => ({ ...row, withheld: false as const }))
  const lineage = db.all<{ relation: string; fromId: string; fromRevision: number; fromStatement: string }>(
    `SELECT x.relation, a.artifact_id AS fromId, r.revision AS fromRevision, r.statement AS fromStatement
       FROM artifact_lineage x JOIN artifacts a ON a.artifact_id = x.from_artifact_id ${seaHeadJoin('a', 'r')}
      WHERE x.artifact_id = ? AND x.revision = ? AND ${seaHeadVisible('a', 'r')}
        AND (x.from_revision IS NULL OR x.from_revision = r.revision)
      ORDER BY x.created_at DESC, a.artifact_id, x.relation LIMIT ? OFFSET ?`, [id, item.revision, LINK_LIMIT + 1, offset],
  ).map((row) => ({ ...row, withheld: false as const }))
  return {
    ok: true as const, kind: 'artifact' as const, id, artifactKind: item.kind, createdAt: item.created_at,
    updatedAt: item.updated_at, disclosure: 'public', withheld: false as const, head, revisions, evidence, evidencePage, evidencePages, evidenceTotal,
    historyPage, moreHistory: rows.length > HISTORY_LIMIT,
    linkPage, moreLinks: [triggers,relations,lineage].some(rows => rows.length > LINK_LIMIT),
    triggers: triggers.slice(0, LINK_LIMIT), relations: relations.slice(0, LINK_LIMIT), lineage: lineage.slice(0, LINK_LIMIT),
  }
}

function eventDetail(db: Db, id: string, linkPage: number) {
  const offset = (linkPage - 1) * LINK_LIMIT
  const event = db.get<{ kind: string; type: string; at: string; count: number }>(
    `SELECT e.kind, e.type, e.at, (SELECT COUNT(*) FROM event_sources es WHERE es.event_id = e.event_id) AS count
       FROM events e WHERE e.event_id = ? AND ${seaEventVisible('e')}`, [id],
  )
  if (!event) return null
  const triggered = db.all<{ artifactId: string; revision: number; statement: string }>(
    `SELECT a.artifact_id AS artifactId, r.revision, r.statement
       FROM artifact_trigger_events t JOIN artifacts a ON a.artifact_id = t.artifact_id ${seaHeadJoin('a', 'r')}
      WHERE t.event_id = ? AND t.revision = r.revision AND ${seaHeadVisible('a', 'r')}
      ORDER BY r.created_at DESC, a.artifact_id LIMIT ? OFFSET ?`, [id, LINK_LIMIT + 1, offset],
  ).map((row) => ({ ...row, withheld: false as const }))
  const relations = db.all<{ relation: string; targetId: string }>(
    `SELECT x.relation, e.event_id AS targetId FROM event_relations x JOIN events e ON e.event_id = x.target_event_id
      WHERE x.event_id = ? AND ${seaEventVisible('e')}
      ORDER BY x.created_at DESC, e.event_id, x.relation LIMIT ? OFFSET ?`, [id, LINK_LIMIT + 1, offset],
  )
  return {
    ok: true as const, kind: 'event' as const, id, eventKind: event.kind, eventType: event.type,
    at: event.at, withheld: false as const, sources: { withheld: true as const, count: event.count },
    linkPage, moreLinks: triggered.length > LINK_LIMIT || relations.length > LINK_LIMIT,
    triggered: triggered.slice(0, LINK_LIMIT), relations: relations.slice(0, LINK_LIMIT),
  }
}

export type NodeDetail = NonNullable<ReturnType<typeof buildNodeDetail>>

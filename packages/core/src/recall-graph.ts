import type { Db } from './adapter.js'
import { derivedAccessCurrent, derivedArtifactVisible, derivedEventVisible, derivedSourceVisible, type DerivedAccess } from './derived-access.js'

const SEED_LIMIT = 4
const FANOUT = 3
const EDGE_SCAN = 16

export interface RecallGraphNode {
  artifact_id: string
  revision: number
  kind: string
  state: string
  disclosure: string
  statement: string
  confidence: string
  updated_at: string
}

export interface RecallGraphMatch {
  via: 'artifact-relation' | 'lineage' | 'event-relation' | 'shared-evidence'
  distance: 1 | 2
}

interface Edge {
  target: string
  revision: number | null
  via: RecallGraphMatch['via']
  event1?: string
  event2?: string
  source?: string
}

function artifactEdges(db: Db, origin: RecallGraphNode): Edge[] {
  return db.all<Edge>(
    `WITH root(id, rev) AS (VALUES (?, ?)), links AS (
       SELECT ar.target_artifact_id AS target, ar.target_revision AS revision, 'artifact-relation' AS via
         FROM root JOIN artifact_relations ar ON ar.artifact_id=root.id AND ar.revision=root.rev
       UNION ALL
       SELECT ar.artifact_id, ar.revision, 'artifact-relation' FROM root JOIN artifact_relations ar
           ON ar.target_artifact_id=root.id AND (ar.target_revision IS NULL OR ar.target_revision=root.rev)
       UNION ALL
       SELECT l.from_artifact_id, l.from_revision, 'lineage'
         FROM root JOIN artifact_lineage l ON l.artifact_id=root.id AND l.revision=root.rev
       UNION ALL
       SELECT l.artifact_id, l.revision, 'lineage' FROM root JOIN artifact_lineage l
           ON l.from_artifact_id=root.id AND (l.from_revision IS NULL OR l.from_revision=root.rev)
     ) SELECT DISTINCT target, revision, via FROM links WHERE target<>(SELECT id FROM root)
       ORDER BY via, target, revision DESC LIMIT ?`,
    [origin.artifact_id, origin.revision, EDGE_SCAN],
  )
}

function eventEdges(db: Db, origin: RecallGraphNode): Edge[] {
  return db.all<Edge>(
    `WITH triggers(event_id) AS (
       SELECT event_id FROM artifact_trigger_events WHERE artifact_id=? AND revision=?
       ORDER BY event_id LIMIT ?
     ), links AS (
       SELECT r.event_id AS event1, r.target_event_id AS event2 FROM triggers t JOIN event_relations r ON r.event_id=t.event_id
       UNION SELECT r.target_event_id, r.event_id FROM triggers t JOIN event_relations r ON r.target_event_id=t.event_id
     ) SELECT DISTINCT t.artifact_id AS target, t.revision, 'event-relation' AS via, links.event1, links.event2
         FROM links JOIN artifact_trigger_events t ON t.event_id=links.event2 WHERE t.artifact_id<>?
       ORDER BY target, t.revision DESC, links.event1, links.event2 LIMIT ?`,
    [origin.artifact_id, origin.revision, EDGE_SCAN, origin.artifact_id, EDGE_SCAN],
  )
}

function evidenceEdges(db: Db, origin: RecallGraphNode): Edge[] {
  return db.all<Edge>(
    `WITH linked(source_id) AS (
       SELECT DISTINCT source_id FROM artifact_evidence WHERE artifact_id=? AND revision=? AND relation<>'contextualizes'
       ORDER BY source_id LIMIT ?
     ) SELECT DISTINCT e.artifact_id AS target, e.revision, 'shared-evidence' AS via, e.source_id AS source
         FROM linked JOIN artifact_evidence e ON e.source_id=linked.source_id
        WHERE e.artifact_id<>? AND e.relation<>'contextualizes'
       ORDER BY target, e.revision DESC, source LIMIT ?`,
    [origin.artifact_id, origin.revision, EDGE_SCAN, origin.artifact_id, EDGE_SCAN],
  )
}

/** Graph links only guide retrieval. All traversed witnesses and current endpoint revisions must be visible. */
export function recallGraph(db: Db, seeds: readonly RecallGraphNode[], access: DerivedAccess, budget: number,
  filter: { kind?: string; subject?: string }): { node: RecallGraphNode; link: RecallGraphMatch }[] {
  if (budget < 1 || seeds.length === 0 || !derivedAccessCurrent(access)) return []
  const artifactAccess = derivedArtifactVisible('a.artifact_id', 'r.revision', access)
  const eventAccess = derivedEventVisible('e', access)
  const sourceAccess = derivedSourceVisible('s.source_id', access)
  const verified = new Map<string, RecallGraphNode | null>()
  const eventVisibility = new Map<string, boolean>()
  const sourceVisibility = new Map<string, boolean>()
  const endpoint = (id: string, revision: number | null): RecallGraphNode | null => {
    if (!verified.has(id)) {
      verified.set(id, db.get<RecallGraphNode>(
        `SELECT a.artifact_id, a.kind, r.revision, r.state, r.disclosure, r.statement, r.confidence, r.updated_at
            FROM artifacts a JOIN artifact_revisions r ON r.artifact_id=a.artifact_id
           WHERE a.artifact_id=? AND r.revision=(SELECT MAX(h.revision) FROM artifact_revisions h WHERE h.artifact_id=a.artifact_id)
             AND r.state IN ('active','challenged') AND (? IS NULL OR a.kind=?) AND
             (? IS NULL OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(r.subject_refs) THEN r.subject_refs ELSE '[]' END)
               WHERE type='text' AND value=?)) AND (${artifactAccess.sql})`,
        [id, filter.kind ?? null, filter.kind ?? null, filter.subject ?? null, filter.subject ?? null, ...artifactAccess.params],
      ) ?? null)
    }
    const node = verified.get(id) ?? null
    return node && (revision === null || node.revision === revision) ? node : null
  }
  const eventAllowed = (id: string): boolean => {
    if (!eventVisibility.has(id)) eventVisibility.set(id, Boolean(db.get(
      `SELECT 1 FROM events e WHERE e.event_id=? AND (${eventAccess.sql})`, [id, ...eventAccess.params],
    )))
    return eventVisibility.get(id) === true
  }
  const sourceAllowed = (id: string): boolean => {
    if (!sourceVisibility.has(id)) sourceVisibility.set(id, Boolean(db.get(
      `SELECT 1 FROM sources s WHERE s.source_id=? AND (${sourceAccess.sql})`, [id, ...sourceAccess.params],
    )))
    return sourceVisibility.get(id) === true
  }
  const seedIds = new Set(seeds.map(seed => seed.artifact_id))
  const seen = new Set<string>()
  const nodes: { node: RecallGraphNode; link: RecallGraphMatch }[] = []
  let layer = seeds.slice(0, SEED_LIMIT).flatMap(seed => {
    const node = endpoint(seed.artifact_id, seed.revision)
    if (node) seen.add(node.artifact_id)
    return node ? [node] : []
  })
  for (const distance of [1, 2] as const) {
    const next: RecallGraphNode[] = []
    for (const origin of layer) {
      const edges = [...artifactEdges(db, origin), ...eventEdges(db, origin), ...evidenceEdges(db, origin)]
      let accepted = 0
      for (const edge of edges) {
        if (seen.has(edge.target) || (edge.source && !sourceAllowed(edge.source)) ||
            (edge.event1 && !eventAllowed(edge.event1)) || (edge.event2 && !eventAllowed(edge.event2))) continue
        const node = endpoint(edge.target, edge.revision)
        if (!node) continue
        seen.add(node.artifact_id)
        next.push(node)
        if (!seedIds.has(node.artifact_id)) nodes.push({ node, link: { via: edge.via, distance } })
        if (nodes.length >= budget) return derivedAccessCurrent(access) ? nodes : []
        if (++accepted >= FANOUT) break
      }
    }
    layer = next
  }
  return derivedAccessCurrent(access) ? nodes : []
}

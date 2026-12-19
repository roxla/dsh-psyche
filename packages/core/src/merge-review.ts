import type { Db } from './adapter.js'
import { derivedAccessCurrent, derivedArtifactVisible, type DerivedAccess } from './derived-access.js'
import { recallFeatures, recallSimilarity } from './recall-diversity.js'

interface ReviewHead {
  artifactId: string
  revision: number
  statement: string
  evidence: number
  subjects: string
  temporal: string
  kind: string
  used: number
}

const personal: DerivedAccess = { surface: 'personal', platform: 'desktop' }

/** Produce a bounded, live review list. A pair never changes a fact or grants merge permission. */
export function reviewSimilarMemories(db: Pick<Db, 'all'>, access: DerivedAccess = personal) {
  if (!derivedAccessCurrent(access)) return []
  const visible = derivedArtifactVisible('r.artifact_id', 'r.revision', access)
  const heads = db.all<ReviewHead>(`
    SELECT a.artifact_id AS artifactId, r.revision, r.statement, a.kind,
      r.independent_evidence_count AS evidence, r.subject_refs AS subjects, r.temporal,
      CASE WHEN ? = 'personal' THEN EXISTS (SELECT 1 FROM recall_use_events e JOIN recall_runs u ON u.run_id=e.run_id
        WHERE e.artifact_id=r.artifact_id AND e.revision=r.revision AND u.scope_type='personal'
          AND e.kind='confirmed' AND e.id=(SELECT max(f.id) FROM recall_use_events f
            WHERE f.run_id=e.run_id AND f.artifact_id=e.artifact_id AND f.revision=e.revision)) ELSE 0 END AS used
    FROM artifacts a JOIN artifact_revisions r ON a.artifact_id=r.artifact_id
    WHERE json_valid(r.temporal) AND a.kind NOT IN ('stance','relationship') AND r.state='active' AND length(r.statement) BETWEEN 1 AND 800
      AND r.revision=(SELECT max(h.revision) FROM artifact_revisions h WHERE h.artifact_id=a.artifact_id)
      AND NOT EXISTS (SELECT 1 FROM artifact_relations x WHERE x.relation IN ('contradicts','tensionWith')
        AND ((x.artifact_id=a.artifact_id AND x.revision=r.revision) OR
             (x.target_artifact_id=a.artifact_id AND (x.target_revision IS NULL OR x.target_revision=r.revision))))
      AND (${visible.sql})
    ORDER BY r.updated_at DESC, a.artifact_id LIMIT 128`, [access.surface!, ...visible.params])
  const pool = heads.map(row => {
    const { artifactId, revision, statement, evidence } = row
    const temporal = JSON.parse(row.temporal)
    if (temporal?.validitySource === 'observation') delete temporal.validFrom
    const numbers = statement.normalize('NFKC').match(/[+-]?\d+(?:\.\d+)?|[零一二三四五六七八九十百千万亿两]+/gu)
    return {
      key: JSON.stringify([row.kind, JSON.parse(row.subjects).sort(), temporal, numbers]),
      terms: recallFeatures(statement), used: row.used,
      item: { artifactId, revision, statement, evidence },
    }
  })
  const pairs = []
  for (const [index, left] of pool.entries()) {
    for (const right of pool.slice(index + 1)) {
      if (left.key !== right.key) continue
      const identical = left.item.statement.trim() === right.item.statement.trim()
      if (!identical && !recallSimilarity(left.terms, right.terms)) continue
      pairs.push({ left: left.item, right: right.item, identical, used: left.used + right.used })
    }
  }
  if (!derivedAccessCurrent(access)) return []
  return pairs.sort((a, b) => b.used - a.used || Number(b.identical) - Number(a.identical))
    .slice(0, 20).map(({ left, right, identical }) => ({ left, right, identical }))
}

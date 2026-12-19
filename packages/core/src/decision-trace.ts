import type { Db } from './adapter.js'
import { derivedAccessCurrent, derivedArtifactVisible, derivedEventVisible, derivedSourceVisible, derivedTensionVisible,
  type DerivedAccess } from './derived-access.js'
import { diaryVisible } from './diary-visibility.js'
import { DECISION_KINDS, DECISION_STATUSES, type DecisionKind, type DecisionStatus } from './decision-store.js'

/** The decision run uses alias run. Unresolvable inputs exclude the entire decision. */
export function decisionInputsVisible(scope: DerivedAccess) {
  const source = derivedSourceVisible('di.ref_id', scope)
  const artifact = derivedArtifactVisible('di.ref_id', 'di.ref_revision', scope)
  const event = derivedEventVisible('decision_event', scope)
  const tension = derivedTensionVisible('decision_tension', scope)
  return { sql: `run.persona_id='main'
    AND EXISTS (SELECT 1 FROM decision_items di WHERE di.decision_id=run.decision_id AND di.role='input')
    AND NOT EXISTS (SELECT 1 FROM decision_items di WHERE di.decision_id=run.decision_id AND di.role='input'
      AND NOT COALESCE(CASE di.ref_type
        WHEN 'source' THEN (${source.sql})
        WHEN 'artifact' THEN (${artifact.sql})
        WHEN 'event' THEN EXISTS (SELECT 1 FROM events decision_event
          WHERE decision_event.event_id=di.ref_id AND (${event.sql}))
        WHEN 'tension' THEN EXISTS (SELECT 1 FROM tension_versions decision_tension
          WHERE decision_tension.tension_id=di.ref_id AND decision_tension.version=di.ref_revision AND (${tension.sql}))
        ELSE 0 END, 0))`, params: [...source.params, ...artifact.params, ...event.params, ...tension.params] }
}

interface DecisionReceipt {
  decisionId: string
  kind: DecisionKind
  status: DecisionStatus
  createdAt: string
  finalizedAt: string | null
  resultArtifactId: string | null
  resultDiaryId: string | null
  resultRevision: number | null
  inputCount: number
}

/** Export only structured receipt fields. Reasons and actor labels can contain source text. */
export function readDecisionTrace(db: Db, scope: DerivedAccess, since: string, before?: string) {
  if (scope.surface !== 'personal' || scope.platform !== 'desktop' || !derivedAccessCurrent(scope)) return null
  const inputs = decisionInputsVisible(scope)
  const artifact = derivedArtifactVisible('run.result_artifact_id', 'run.result_revision', scope)
  const diary = diaryVisible(scope)
  const pageSize = 100
  const rows = db.all<DecisionReceipt>(`SELECT run.decision_id AS decisionId, run.kind, run.status,
      run.created_at AS createdAt, run.finalized_at AS finalizedAt, run.result_artifact_id AS resultArtifactId,
      run.result_diary_id AS resultDiaryId, run.result_revision AS resultRevision,
      (SELECT COUNT(*) FROM decision_items i WHERE i.decision_id=run.decision_id AND i.role='input') AS inputCount
    FROM decision_runs run
    WHERE run.created_at>=? AND (? IS NULL OR (run.created_at, run.decision_id) <
      (SELECT created_at, decision_id FROM decision_runs WHERE decision_id=? AND persona_id='main'))
      AND (${inputs.sql})
      AND CASE
        WHEN run.result_artifact_id IS NOT NULL AND run.result_diary_id IS NULL AND run.result_revision>=1
          THEN (${artifact.sql})
        WHEN run.result_diary_id IS NOT NULL AND run.result_artifact_id IS NULL AND run.result_revision>=1
          THEN EXISTS (SELECT 1 FROM diaries d JOIN diary_versions v ON v.diary_id=d.diary_id
            WHERE d.diary_id=run.result_diary_id AND v.version=run.result_revision AND (${diary.sql}))
        ELSE run.result_artifact_id IS NULL AND run.result_diary_id IS NULL AND run.result_revision IS NULL
      END
    ORDER BY run.created_at DESC, run.decision_id DESC LIMIT ?`,
    [since, before ?? null, before ?? null, ...inputs.params, ...artifact.params, ...diary.params, pageSize + 1])
  if (!derivedAccessCurrent(scope)) return null
  const items = rows.slice(0, pageSize).filter(row => DECISION_KINDS.includes(row.kind) && DECISION_STATUSES.includes(row.status))
  return { items, next: rows.length > pageSize ? rows[pageSize - 1]!.decisionId : null }
}

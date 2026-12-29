import { createHash } from 'node:crypto'
import { abandonIntention, listIntentions, evidenceDigestOf, normalizeIntentionStatement as persistedStatement, readCheckpoint, scanAttention, type Db,
  type OpenItemSignal } from 'dsh-psyche-core'
import { continuitySection, type ContinuityGrant } from './continuity-surface.js'
import { personalIntentionProjection, type IntentionProjection } from './intention-context.js'
import { checkpointEvidenceVisible } from './checkpoint-evidence.js'
import { readActiveProjectBinding, sessionProjectBranch } from './project-brief.js'

export interface ProjectPlanAccess {
  readonly sessionId: string
  readonly bindingId: string
  readonly generation: string
  isCurrent(): boolean
}

/** Owner-saved checkpoints in the selected branch can supply scoped plans. Automatic summaries stay in the Brief. */
export function readOpenProjectPlans(db: Db, access: ProjectPlanAccess): OpenItemSignal[] {
  if (!access.isCurrent()) return []
  const binding = readActiveProjectBinding(db, access.sessionId, 'main', 'desktop')
  if (!binding || binding.bindingId !== access.bindingId || binding.generation !== access.generation) return []
  const head = readCheckpoint(db, { projectId: binding.projectId, branchKey: sessionProjectBranch(db, binding) })
  const revision = head?.revision
  if (!head || !revision?.nextSteps.length || revision.generator !== 'manual-v1' ||
      !head.references.some(ref => ref.sourceId !== null) ||
      !db.get(`SELECT 1 FROM projects p JOIN session_digests d ON d.digest_id=?
        JOIN digest_jobs j ON j.job_id=d.job_id WHERE p.project_id=? AND p.persona_id='main' AND p.status='active'
        AND j.binding_id=? AND j.mode='manual' AND j.status='succeeded'`, [revision.originDigestId, binding.projectId, binding.bindingId]) ||
      !checkpointEvidenceVisible(db, head, access.sessionId)) return []
  const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim()
  const completed = new Set(revision.completed.map(normalize))
  const statements = [...new Set(revision.nextSteps.map(normalize))].filter(line => line && !completed.has(line))
  const plans = statements.slice(0, 6).map((statement): OpenItemSignal => {
    const key = createHash('sha256').update(statement).digest('hex').slice(0, 24)
    return {
      id: key,
      statement,
      scope: { kind: 'project', id: head.checkpointId },
      status: 'open',
      updatedAt: revision.createdAt,
      evidenceIds: [`checkpoint-plan:${head.checkpointId}:${head.headRevision}:${key}`],
    }
  })
  return access.isCurrent() ? plans : []
}

/** A superseded checkpoint can no longer supply a plan, even if its original TTL is still running. */
export function retireSupersededPlans(db: Db, now: string): void {
  const at = Date.parse(now)
  for (const row of listIntentions(db, { personaId: 'main' })) {
    if (row.type !== 'open-plan' || !row.scope.startsWith('project:') || row.expiresAt <= at || row.updatedAt > at) continue
    const checkpointId = row.scope.slice('project:'.length)
    const prefix = 'checkpoint-plan:' + checkpointId + ':'
    const evidence = row.evidenceIds.find(id => id.startsWith(prefix))
    if (!evidence) continue
    const revision = Number(evidence.slice(prefix.length).split(':')[0])
    if (!Number.isSafeInteger(revision) || revision < 1) continue
    const replaced = db.get('SELECT 1 FROM project_checkpoints WHERE checkpoint_id=? AND head_revision>?',
      [checkpointId, revision])
    if (replaced) abandonIntention(db, { intentionId: row.intentionId, now, reason: 'checkpoint-superseded' })
  }
}

/** Read back only the current project head and the exact materialized evidence. */
function projectIntentionProjection(db: Db, access: ProjectPlanAccess, now: number): IntentionProjection | null {
  const plans = readOpenProjectPlans(db, access)
  const scope = plans[0]?.scope
  if (scope?.kind !== 'project' || !Number.isFinite(now)) return null
  const visible = scanAttention({ now: new Date(now).toISOString(), plans }).items
  const rows = db.all<IntentionProjection & { attentionId: string }>(
    `SELECT intention_id AS intentionId, revision, statement, evidence_digest AS evidenceDigest, attention_id AS attentionId FROM intentions
      WHERE persona_id='main' AND scope=? AND type='open-plan' AND status='internal'
        AND expires_at>? AND created_at<=? AND updated_at<=?
      ORDER BY score DESC, updated_at DESC, intention_id ASC LIMIT 3`,
    [`project:${scope.id}`, now, now, now],
  )
  const chosen = rows.find(row => visible.some(item => item.attentionId === row.attentionId &&
    row.statement === persistedStatement(item.title) && row.evidenceDigest === evidenceDigestOf(item.evidenceIds)))
  return chosen && access.isCurrent() ? { ...chosen, statement: '本项目待跟进：' + chosen.statement } : null
}

export function readProjectPlanIntention(db: Db, access: ProjectPlanAccess, now: number): string | null {
  return projectIntentionProjection(db, access, now)?.statement ?? null
}

export function intentionGrant(db: Db, project: ProjectPlanAccess | null, current: () => boolean,
  now: () => number = Date.now): ContinuityGrant | null {
  const read = () => {
    const at = now()
    return (project && projectIntentionProjection(db, project, at)) ?? personalIntentionProjection(db, at)
  }
  if (!current()) return null
  const bound = read()
  if (!bound) return null
  return {
    section: continuitySection(bound.statement),
    requiresAdmission: true,
    current() {
      if (!current()) return false
      const latest = read()
      return latest?.intentionId === bound.intentionId && latest.revision === bound.revision &&
        latest.evidenceDigest === bound.evidenceDigest && latest.statement === bound.statement
    },
  }
}

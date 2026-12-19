import { createHash, randomUUID } from 'node:crypto'
import type { Db } from './adapter.js'
import { detectExternalInstructionRisk } from './external-source.js'

const draftFields = ['goal', 'completed', 'blocker', 'nextStep', 'decision'] as const
type Draft = Record<typeof draftFields[number], string>
type State = 'pending' | 'approved' | 'rejected'

export interface ProjectIntakeScope {
  peerFingerprint: string
  projectId: string
  bindingId: string
  generation: string
  branchKey: string
}

export interface ProjectSubmission extends ProjectIntakeScope {
  submissionId: string
  requestId: string
  expectedRevision: number
  draftHash: string
  draft: string | null
  submittedAt: number
  state: State
  acceptedRevision: number | null
}

const columns = `submission_id AS submissionId, peer_fingerprint AS peerFingerprint, request_id AS requestId,
  project_id AS projectId, binding_id AS bindingId, binding_generation AS generation, branch_key AS branchKey,
  expected_revision AS expectedRevision, draft_hash AS draftHash, draft, submitted_at AS submittedAt, state,
  accepted_revision AS acceptedRevision`

export function normalizeProjectDraft(input: unknown): Draft {
  const invalid = () => new Error('ECOSYSTEM_PROJECT_SUBMISSION_INVALID')
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key =>
    !draftFields.includes(key as typeof draftFields[number]))) throw invalid()
  const values = input as Record<string, unknown>
  const exact = {} as Draft
  for (const key of draftFields) {
    const value = values[key] ?? ''
    if (typeof value !== 'string' || value.length > 320 || /[\u0000-\u001f\u007f]/u.test(value)) throw invalid()
    exact[key] = value.trim()
  }
  if (!exact.goal || draftFields.slice(1).every(key => !exact[key])) throw invalid()
  return exact
}

export function projectSubmission(db: Db, submissionId: string): ProjectSubmission | undefined {
  return db.get<ProjectSubmission>(`SELECT ${columns} FROM project_checkpoint_submissions WHERE submission_id=?`, [submissionId])
}

export function currentProjectSubmission(db: Db, item: ProjectIntakeScope) {
  return db.get<{ sessionRef: string; revision: number; handoff: number }>(`SELECT b.session_ref AS sessionRef,
    c.head_revision AS revision, b.handoff_seq AS handoff FROM project_session_bindings b
    JOIN projects p ON p.project_id=b.project_id AND p.persona_id=b.persona_id
    JOIN project_checkpoints c ON c.project_id=b.project_id AND c.branch_key=?
    WHERE b.binding_id=? AND b.project_id=? AND b.grant_generation=?
      AND b.platform='desktop' AND b.persona_id='main' AND b.unbound_at IS NULL AND p.status='active'`,
  [item.branchKey, item.bindingId, item.projectId, item.generation])
}

export function stageProjectSubmission(db: Db, scope: ProjectIntakeScope, input: unknown, authorize: () => void) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key =>
    !['requestId','expectedRevision','draft'].includes(key))) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_INVALID')
  const { requestId, expectedRevision, draft } = input as Record<string, unknown>
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{12,80}$/u.test(requestId) ||
      typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_INVALID')
  }
  const body = JSON.stringify(normalizeProjectDraft(draft))
  const hash = createHash('sha256').update(body).digest('hex')
  return db.transaction(() => {
    authorize()
    const live = currentProjectSubmission(db, scope)
    if (!live) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
    const prior = db.get<ProjectSubmission>(`SELECT ${columns} FROM project_checkpoint_submissions WHERE peer_fingerprint=? AND request_id=?`,
      [scope.peerFingerprint, requestId])
    if (prior) {
      if (prior.projectId !== scope.projectId || prior.branchKey !== scope.branchKey || prior.bindingId !== scope.bindingId ||
          prior.generation !== scope.generation || prior.expectedRevision !== expectedRevision || prior.draftHash !== hash) {
        throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_CONFLICT')
      }
      return { submissionId: prior.submissionId, state: prior.state }
    }
    if (live.revision !== expectedRevision) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_CONFLICT')
    const counts = db.get<{ total: number; peer: number }>(`SELECT count(*) AS total,
      sum(CASE WHEN peer_fingerprint=? THEN 1 ELSE 0 END) AS peer FROM project_checkpoint_submissions WHERE state='pending'`,
    [scope.peerFingerprint])
    if (counts && (counts.total >= 64 || counts.peer >= 8)) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_BUSY')
    const submissionId = randomUUID()
    db.run(`INSERT INTO project_checkpoint_submissions (submission_id, peer_fingerprint, request_id, project_id,
      binding_id, binding_generation, branch_key, expected_revision, draft_hash, draft, submitted_at, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [submissionId, scope.peerFingerprint, requestId, scope.projectId, scope.bindingId, scope.generation,
      scope.branchKey, expectedRevision, hash, body, Date.now()])
    return { submissionId, state: 'pending' as const }
  }, { important: true })
}

export function pendingProjectSubmissions(db: Db) {
  return db.all<ProjectSubmission>(`SELECT ${columns} FROM project_checkpoint_submissions WHERE state='pending'
    ORDER BY submitted_at DESC, submission_id`).map(item => {
    const draft = normalizeProjectDraft(JSON.parse(item.draft ?? 'null'))
    return { submissionId: item.submissionId, projectId: item.projectId, branchKey: item.branchKey,
      peerFingerprint: item.peerFingerprint, expectedRevision: item.expectedRevision, submittedAt: item.submittedAt,
      draftHash: item.draftHash, draft, riskFlags: detectExternalInstructionRisk(Object.values(draft).join('\n')) }
  })
}

export function finishProjectSubmission(db: Db, item: ProjectSubmission, ownerId: string, revision: number | null) {
  const state = revision === null ? 'rejected' : 'approved'
  const result = db.run(`UPDATE project_checkpoint_submissions SET draft=NULL, state=?, decided_at=?, decided_by=?, accepted_revision=?
    WHERE submission_id=? AND state='pending' AND draft_hash=?`, [state, Date.now(), ownerId, revision, item.submissionId, item.draftHash])
  if (result.changes !== 1) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_CONFLICT')
  return { submissionId: item.submissionId, state, revision }
}

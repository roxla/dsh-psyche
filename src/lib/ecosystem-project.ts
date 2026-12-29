import type { PsycheWireValue } from 'dsh-psyche-contract'
import { derivedSourceVisible, readCheckpointRevision, stageProjectSubmission, type CheckpointView, type Db } from 'dsh-psyche-core'
import { dataRecord } from './ecosystem-manifest.js'
import { buildProjectBrief } from './project-brief.js'
import { checkpointEvidenceVisible } from './checkpoint-evidence.js'

export const PROJECT_CONTEXT_OPERATION = 'project-context'
export const PROJECT_SUBMISSION_OPERATION = 'project-submit-checkpoint'
export const PROJECT_MCP_COMPONENT = 'roxla.psyche-project-mcp'

type ProjectMemoryRequest = { kind: 'current' } | { kind: 'revision'; revision: number } |
  { kind: 'history'; before?: number } | { kind: 'decisions'; revision?: number } | { kind: 'search'; query: string; revision?: number }

const positiveRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export function projectMemoryRequest(input: unknown): ProjectMemoryRequest {
  if (input === null) return { kind: 'current' }
  const fields = dataRecord(input)
  const only = (...allowed: string[]) => Object.keys(fields).every(key => allowed.includes(key))
  const { query, revision, history, decisions, before } = fields
  if (only('history', 'before') && history === true && (before === undefined || positiveRevision(before))) return { kind: 'history', before }
  if (revision !== undefined && !positiveRevision(revision)) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
  if (only('decisions', 'revision') && decisions === true) return { kind: 'decisions', revision }
  if (only('query', 'revision') && typeof query === 'string' && query.length <= 120 && query.trim() && !/[\u0000-\u001f\u007f]/u.test(query)) {
    return { kind: 'search', query: query.trim(), revision }
  }
  if (only('revision') && positiveRevision(revision)) return { kind: 'revision', revision }
  throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
}

export type ProjectMemoryScope = {
  projectId: string
  bindingId: string
  generation: string
  sessionRef: string
  branchKey: string
}

export interface ProjectMemoryAccess {
  prepare(sessionRef: unknown, branchKey: unknown): ProjectMemoryScope | null
  current(scope: ProjectMemoryScope): boolean
  read(input: PsycheWireValue): PsycheWireValue
  submit?(scope: ProjectMemoryScope, peerFingerprint: string, input: PsycheWireValue, authorize: () => void): PsycheWireValue
}

function lookup(db: Db, sessionRef: string, branchKey: string) {
  return db.get<Omit<ProjectMemoryScope, 'sessionRef' | 'branchKey'> & { label: string; checkpointId: string; headRevision: number }>(
    `SELECT b.project_id AS projectId, b.binding_id AS bindingId, b.grant_generation AS generation, p.canonical_name AS label,
      c.checkpoint_id AS checkpointId, c.head_revision AS headRevision
       FROM project_session_bindings b JOIN projects p ON p.project_id=b.project_id AND p.persona_id=b.persona_id
       JOIN project_checkpoints c ON c.project_id=b.project_id AND c.branch_key=?
      WHERE b.persona_id='main' AND b.platform='desktop' AND b.session_ref=? AND b.unbound_at IS NULL AND p.status='active'`,
    [branchKey, sessionRef],
  ) ?? null
}

function checkedRevision(db: Db, scope: ProjectMemoryScope, checkpointId: string, revision: number): CheckpointView | null {
  if (!positiveRevision(revision)) return null
  const view = readCheckpointRevision(db, { checkpointId, revision })
  return view?.revision && view.projectId === scope.projectId && view.branchKey === scope.branchKey &&
    revision <= view.headRevision && checkpointEvidenceVisible(db, view) ? view : null
}

function recentCheckedRevisions(db: Db, scope: ProjectMemoryScope, checkpointId: string, head: number, before?: number) {
  const limit = 16
  const rows = db.all<{ revision: number }>(`SELECT revision FROM checkpoint_revisions WHERE checkpoint_id=? AND revision<=?
    AND (? IS NULL OR revision<?) ORDER BY revision DESC LIMIT ?`, [checkpointId, head, before ?? null, before ?? null, limit + 1])
  const views = rows.slice(0, limit).flatMap(({ revision }) => {
    const view = checkedRevision(db, scope, checkpointId, revision)
    return view?.revision ? [view.revision] : []
  })
  return { views, nextBefore: rows.length > limit ? rows[limit - 1]?.revision ?? null : null }
}

function searchCheckpointEvidence(db: Db, scope: ProjectMemoryScope, view: CheckpointView, query: string) {
  const ids = [...new Set(view.references.flatMap(reference => reference.sourceId ? [reference.sourceId] : []))]
  if (ids.length === 0) return []
  const visible = derivedSourceVisible('s.source_id', { surface: 'personal' }, scope.projectId, { purpose: 'handoff', branchKey: scope.branchKey })
  return db.all<{ sourceId: string; excerpt: string }>(`
    SELECT s.source_id AS sourceId, substr(s.text, MAX(1, instr(lower(s.text), lower(?)) - 40), 240) AS excerpt
      FROM sources s WHERE s.source_id IN (${ids.map(() => '?').join(',')})
        AND instr(lower(s.text), lower(?)) > 0 AND (${visible.sql})
      ORDER BY s.captured_at DESC, s.source_id LIMIT 8`, [query, ...ids, query, ...visible.params])
}

export function createProjectMemoryAccess(database: () => Db | null, canWrite?: () => boolean): ProjectMemoryAccess {
  const prepare = (sessionRef: unknown, branchKey: unknown): ProjectMemoryScope | null => {
    if (typeof sessionRef !== 'string' || !sessionRef || sessionRef.length > 240 || /[\u0000-\u001f\u007f]/u.test(sessionRef) ||
        typeof branchKey !== 'string' || branchKey.length > 240 || /[\u0000-\u001f\u007f]/u.test(branchKey)) return null
    const db = database()
    if (!db) return null
    const row = lookup(db, sessionRef, branchKey)
    return row ? { projectId: row.projectId, bindingId: row.bindingId, generation: row.generation, sessionRef, branchKey } : null
  }
  const current = (scope: ProjectMemoryScope): boolean => {
    const value = prepare(scope.sessionRef, scope.branchKey)
    return value !== null && value.projectId === scope.projectId && value.bindingId === scope.bindingId &&
      value.generation === scope.generation
  }
  return {
    prepare,
    current,
    ...(canWrite ? { submit(scope: ProjectMemoryScope, peerFingerprint: string, input: PsycheWireValue, authorize: () => void) {
      const db = database()
      if (!db) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      return stageProjectSubmission(db, { ...scope, peerFingerprint }, input, () => {
        authorize()
        if (!canWrite() || database() !== db || !current(scope)) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      })
    } } : {}),
    read(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          !('projectId' in input) || typeof input.projectId !== 'string' || !('bindingId' in input) ||
          typeof input.bindingId !== 'string' || !('generation' in input) || typeof input.generation !== 'string' ||
          !('sessionRef' in input) || typeof input.sessionRef !== 'string' || !('branchKey' in input) ||
          typeof input.branchKey !== 'string') throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      const scope = { projectId: input.projectId, bindingId: input.bindingId, generation: input.generation,
        sessionRef: input.sessionRef, branchKey: input.branchKey }
      const db = database()
      if (!db || !current(scope)) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      const request = projectMemoryRequest('request' in input ? input.request : null)
      const response: PsycheWireValue = db.transaction(() => {
        const stage = lookup(db, scope.sessionRef, scope.branchKey)
        if (!stage || stage.projectId !== scope.projectId || stage.bindingId !== scope.bindingId || stage.generation !== scope.generation) {
          throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
        }
        const base = { projectId: scope.projectId, branchKey: scope.branchKey, name: stage.label.slice(0, 120), checkpointId: stage.checkpointId }
        if (request.kind === 'history' || (request.kind === 'decisions' && request.revision === undefined)) {
          const { views, nextBefore } = recentCheckedRevisions(db, scope, stage.checkpointId, stage.headRevision,
            request.kind === 'history' ? request.before : undefined)
          if (request.kind === 'history') return { ...base, revision: views[0]?.revision ?? 0, brief: '', nextBefore,
            versions: views.map(view => ({ revision: view.revision, createdAt: view.createdAt })) }
          return { ...base, revision: views[0]?.revision ?? 0, brief: '', decisions: projectDecisions(views) }
        }
        const revision = 'revision' in request ? request.revision ?? stage.headRevision : stage.headRevision
        const view = checkedRevision(db, scope, stage.checkpointId, revision)
        if (!view?.revision) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
        if (request.kind === 'decisions') return { ...base, revision, brief: '', decisions: projectDecisions([view.revision]) }
        const brief = buildProjectBrief({ db, sessionId: scope.sessionRef, projectId: scope.projectId, branchKey: scope.branchKey,
          revision, isCurrentPersonalAccess: () => current(scope) })
        if (!brief.text) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
        const matches = request.kind === 'search' ? searchCheckpointEvidence(db, scope, view, request.query) : undefined
        return { ...base, revision, brief: brief.text, ...(matches ? { matches } : {}) }
      })
      if (database() !== db || !current(scope)) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      return response
    },
  }
}

function projectDecisions(views: readonly NonNullable<CheckpointView['revision']>[]) {
  const items = new Map<string, { statement: string; revision: number; createdAt: string }>()
  for (const view of views) {
    for (const statement of view.decisions) {
      const trimmed = statement.trim()
      if (trimmed && !items.has(trimmed)) items.set(trimmed, { statement: trimmed.slice(0, 260), revision: view.revision, createdAt: view.createdAt })
      if (items.size >= 12) return [...items.values()]
    }
  }
  return [...items.values()]
}

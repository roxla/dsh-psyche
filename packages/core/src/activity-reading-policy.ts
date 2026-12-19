import { createHash, randomUUID } from 'node:crypto'
import type { Db } from './adapter.js'
import { readActivitySamples, type ActivityExecutionMode } from './activity-ledger.js'

interface PolicyTarget { intentionId: string; provider: string }
export interface PolicyEvidence { id: string; revision: number }
interface ReadingPolicy {
  id: string
  revision: number
  intentionRevision: number
  preferredMode: ActivityExecutionMode | null
  evidence: string
}

function policyHead(db: Db, target: PolicyTarget): ReadingPolicy | undefined {
  return db.get<ReadingPolicy>(`SELECT policy_id AS id, revision, intention_revision AS intentionRevision,
    preferred_mode AS preferredMode, evidence FROM activity_read_policies WHERE intention_id=? AND provider=?
    ORDER BY revision DESC LIMIT 1`, [target.intentionId, target.provider])
}

function currentIntentionRevision(db: Db, intentionId: string, now: number): number | null {
  return db.get<{ revision: number }>(`SELECT revision FROM intentions WHERE persona_id='main' AND intention_id=?
    AND scope='personal' AND status='internal' AND expires_at>? AND updated_at<=?`, [intentionId, now, now])?.revision ?? null
}

function qualifyingSamples(rows: ReturnType<typeof readActivitySamples>): PolicyEvidence[] {
  const selected: PolicyEvidence[] = []
  const seen = new Set<string>()
  const counts = { immediate: 0, scheduled: 0 }
  for (const row of rows) {
    if (row.rating === 'uncertain' || seen.has(row.hash)) continue
    seen.add(row.hash)
    if (counts[row.executionMode] === 2) continue
    counts[row.executionMode]++
    selected.push({ id: row.id, revision: row.feedbackRevision })
    if (selected.length === 4) break
  }
  return selected
}

function readEvidence(raw: string): PolicyEvidence[] {
  try {
    const references: unknown = JSON.parse(raw)
    return Array.isArray(references) && references.length === 4 && references.every(row =>
      row !== null && typeof row === 'object' && typeof row.id === 'string' && /^[a-f0-9-]{36}$/u.test(row.id) &&
      Number.isSafeInteger(row.revision) && row.revision > 0) ? references : []
  } catch { return [] }
}

export function readActivityReadingPolicy(db: Db, target: PolicyTarget, now: number) {
  const rule = policyHead(db, target)
  if (!rule) return null
  const { id, revision, intentionRevision, preferredMode } = rule
  if (!preferredMode) return { id, revision, intentionRevision, preferredMode, state: 'revoked' as const }
  const evidence = readEvidence(rule.evidence)
  const evidenceRows = evidence.length === 4 && currentIntentionRevision(db, target.intentionId, now) === intentionRevision
    ? readActivitySamples(db, now, { ...target, ids: evidence.map(item => item.id) }).filter(row =>
      evidence.some(item => item.id === row.id && item.revision === row.feedbackRevision)) : []
  const active = qualifyingSamples(evidenceRows).length === 4
  return { id, revision, intentionRevision, preferredMode, state: active ? 'active' as const : 'unavailable' as const,
    ...(active ? { adoptedEvidence: evidence } : {}) }
}

export function readActivityReadingPolicies(db: Db, now: number, includeRevoked = false) {
  const targets = db.all<PolicyTarget>(`SELECT p.intention_id AS intentionId, p.provider FROM activity_read_policies p
    WHERE (? OR p.preferred_mode IS NOT NULL) AND p.revision=(SELECT MAX(r.revision) FROM activity_read_policies r
      WHERE r.intention_id=p.intention_id AND r.provider=p.provider)
    ORDER BY p.confirmed_at DESC,p.policy_id LIMIT 50`, [includeRevoked ? 1 : 0])
  return targets.flatMap(target => {
    const policy = readActivityReadingPolicy(db, target, now)
    return policy && (includeRevoked || policy.preferredMode) ? [{ ...target, ...policy }] : []
  })
}

export function readActivityReadingPolicyReview(db: Db, target: PolicyTarget, now: number) {
  const intentionRevision = currentIntentionRevision(db, target.intentionId, now)
  if (!intentionRevision) return null
  const evidence = qualifyingSamples(readActivitySamples(db, now, target))
  if (evidence.length !== 4) return null
  const hash = createHash('sha256').update(JSON.stringify([target.intentionId, target.provider, intentionRevision, evidence])).digest('hex')
  return { intentionRevision, evidence, hash }
}

export function writeActivityReadingPolicy(db: Db, input: { intentionId: unknown; provider: unknown; revision: unknown;
  preferredMode: unknown; reviewHash?: unknown; ownerId: string }, authorize: (target: PolicyTarget, revision: number) => void) {
  const { intentionId, provider, revision, preferredMode, ownerId } = input
  if (typeof intentionId !== 'string' || !/^[a-zA-Z0-9_:-]{1,96}$/u.test(intentionId) ||
      typeof provider !== 'string' || !/^[a-zA-Z0-9_.-]{1,120}$/u.test(provider) || typeof revision !== 'number' ||
      !Number.isSafeInteger(revision) || revision < 0 || !/^host:owner:[a-f0-9]{64}$/u.test(ownerId) ||
      (preferredMode !== null && preferredMode !== 'immediate' && preferredMode !== 'scheduled')) {
    throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  }
  const target = { intentionId, provider }
  return db.transaction(() => {
    const now = Date.now()
    const previous = policyHead(db, target)
    if ((previous?.revision ?? 0) !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    const review = preferredMode ? readActivityReadingPolicyReview(db, target, now) : null
    if (preferredMode && (!review || review.hash !== input.reviewHash)) throw new Error('ECOSYSTEM_ACTIVITY_POLICY_EVIDENCE')
    const intentionRevision = preferredMode === null ? previous?.intentionRevision : review?.intentionRevision
    if (!intentionRevision) throw new Error('ECOSYSTEM_ACTIVITY_POLICY_UNAVAILABLE')
    authorize(target, intentionRevision)
    if (preferredMode === null && previous?.preferredMode === null) return readActivityReadingPolicy(db, target, now)
    const evidence = review?.evidence ?? []
    db.run(`INSERT INTO activity_read_policies (policy_id, intention_id, intention_revision, provider, revision, preferred_mode,
      evidence, owner_id, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [randomUUID(), intentionId, intentionRevision,
      provider, revision + 1, preferredMode, JSON.stringify(evidence), ownerId, now])
    return readActivityReadingPolicy(db, target, now)
  }, { important: true })
}

export function activityReadingPolicyUse(db: Db, target: PolicyTarget & { intentionRevision: number }, now: number,
  mode: ActivityExecutionMode, overrideId: unknown): { id: string; adoption: 'applied' | 'overridden' } | null {
  const rule = readActivityReadingPolicy(db, target, now)
  if (!rule || rule.state !== 'active' || rule.intentionRevision !== target.intentionRevision) return null
  if (mode === rule.preferredMode) return { id: rule.id, adoption: 'applied' }
  if (overrideId === rule.id) return { id: rule.id, adoption: 'overridden' }
  throw new Error(rule.preferredMode === 'scheduled' ? 'ECOSYSTEM_ACTIVITY_POLICY_PREFERS_SCHEDULE' : 'ECOSYSTEM_ACTIVITY_POLICY_PREFERS_IMMEDIATE')
}

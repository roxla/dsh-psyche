import type { Db } from './adapter.js'

export interface SkillReview {
  instanceId: string
  generation: number
  component: string
  version: string
  declarationHash: string
  ownerId: string
}

const allowedFrom = {
  testing: ['candidate', 'failed', 'revoked', 'unknown'],
  passed: ['testing'],
  failed: ['testing'],
  approved: ['passed'],
  running: ['approved', 'returned'],
  returned: ['running'],
  unknown: ['running', 'testing'],
  revoked: ['testing', 'passed', 'approved', 'running', 'returned', 'unknown'],
} as const

type SkillEvent = keyof typeof allowedFrom
interface Receipt {
  id: number
  kind: SkillEvent
  component: string
  version: string
  owner_id: string
  declaration_hash: string
}

function latest(db: Db, review: SkillReview) {
  return db.get<Receipt>(`SELECT id,kind,component,version,owner_id,declaration_hash FROM skill_review_events
    WHERE instance_id=? AND generation=? ORDER BY id DESC LIMIT 1`, [review.instanceId, review.generation])
}

function sameApproval(row: Receipt, review: SkillReview): boolean {
  return row.component === review.component && row.version === review.version &&
    row.owner_id === review.ownerId && row.declaration_hash === review.declarationHash
}

export function readSkillReview(db: Db, review: SkillReview) {
  const row = latest(db, review)
  const history = db.all<Receipt & { instance_id: string; generation: number; at: number }>(
    `SELECT id,instance_id,generation,component,version,kind,recorded_at AS at,declaration_hash,owner_id
     FROM skill_review_events WHERE component=? ORDER BY id DESC LIMIT 20`, [review.component])
    .map(event => ({
      version: event.version, at: event.at, kind: event.kind, declarationHash: event.declaration_hash,
      current: event.id === row?.id && event.instance_id === review.instanceId &&
        event.generation === review.generation && sameApproval(event, review),
    }))
  const state = !row ? 'candidate' : sameApproval(row, review) ? row.kind : 'expired'
  return { eventId: row?.id ?? 0, state, history }
}

/** The observed event is consumed once, including when dispatch fails or its outcome is unknown. */
export function appendSkillReview(db: Db, review: SkillReview, expected: unknown, kind: SkillEvent, current: () => boolean) {
  return db.transaction(() => {
    if (!current() || !/^host:owner:[a-f0-9]{64}$/.test(review.ownerId)) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    const row = latest(db, review)
    if ((row?.id ?? 0) !== expected) throw new Error('ECOSYSTEM_SKILL_CONFLICT')
    const from: readonly string[] = allowedFrom[kind]
    const changed = row && !sameApproval(row, review)
    if (changed ? kind !== 'testing' : !from.includes(row?.kind ?? 'candidate')) {
      throw new Error('ECOSYSTEM_SKILL_REVIEW_REQUIRED')
    }
    db.run(`INSERT INTO skill_review_events(instance_id,generation,component,version,declaration_hash,owner_id,kind,recorded_at)
      VALUES(?,?,?,?,?,?,?,?)`, [review.instanceId, review.generation, review.component, review.version,
      review.declarationHash, review.ownerId, kind, Date.now()])
    return latest(db, review)!.id
  })
}

import { createHash, randomUUID } from 'node:crypto'
import type { Db, SqlParam } from './adapter.js'
import { derivedEventVisible, derivedSourceVisible } from './derived-access.js'

export const ACTIVITY_WINDOW_MS = 24 * 60 * 60_000
export const ACTIVITY_MAX_READS = 5
export const ACTIVITY_MAX_CONFIGURED_READS = 100
const DISPATCH_LEASE_MS = 60_000
export const WEB_ACTIVITY_REPEATED_RESULT = '已读取公开网页，内容与已有来源一致'
export const WEB_ACTIVITY_NO_PROGRESS = 'ECOSYSTEM_ACTIVITY_NO_PROGRESS'

const hash = (value: string): string => createHash('sha256').update(value).digest('hex')

export function webActivityLimit(limit = ACTIVITY_MAX_READS): number {
  return Number.isInteger(limit) && limit >= 0 && limit <= ACTIVITY_MAX_CONFIGURED_READS ? limit : 0
}

export interface WebActivityRun {
  id: string
  personaId: string
  provider: string
}

export interface WebActivityView {
  budgetAvailableAt: number | null
  used: number
  limit: number
  active: boolean
  recent: { status: 'dispatched' | 'succeeded' | 'unknown'; startedAt: number }[]
}

function spent(db: Db, personaId: string, now: number): number {
  return db.get<{ count: number }>(`SELECT COUNT(*) count FROM activity_runs WHERE persona_id=? AND started_at > ?`,
    [personaId, now - ACTIVITY_WINDOW_MS])?.count ?? 0
}

export function readWebActivity(db: Db, personaId: string, now: number, limit?: number): WebActivityView {
  const recent = db.all<{ status: 'dispatched' | 'succeeded' | 'unknown'; startedAt: number }>(`
    SELECT CASE WHEN status='dispatched' AND deadline <= ? THEN 'unknown' ELSE status END status,
      started_at AS startedAt FROM activity_runs WHERE persona_id=? ORDER BY started_at DESC, activity_id LIMIT 12`,
    [now, personaId])
  const used = spent(db, personaId, now)
  const maximum = webActivityLimit(limit)
  // If the limit has been lowered, more than one existing charge may have to age out.
  const release = maximum > 0 && used >= maximum ? db.get<{ at: number }>(
    `SELECT started_at AS at FROM activity_runs WHERE persona_id=? AND started_at>?
      ORDER BY started_at DESC LIMIT 1 OFFSET ?`, [personaId, now - ACTIVITY_WINDOW_MS, maximum - 1]) : null
  return { used, limit: maximum, budgetAvailableAt: release ? release.at + ACTIVITY_WINDOW_MS : null,
    active: recent.some(row => row.status === 'dispatched'), recent }
}

export type ActivityTraceStatus = 'dispatched' | 'succeeded' | 'unknown'
export type ActivityExecutionMode = 'immediate' | 'scheduled'
export interface WebActivityOccurrence { seriesId: string; index: number }

function webActivityRequestKey(intentionId: string, intentionRevision: number, url: string, occurrence?: WebActivityOccurrence): string {
  return hash(JSON.stringify(occurrence ? [intentionId, intentionRevision, url, occurrence.seriesId, occurrence.index]
    : [intentionId, intentionRevision, url]))
}

/** Recover an exact scheduled attempt without asking the network or recreating its lease. */
export function readScheduledWebReceipt(db: Db, options: {
  personaId: string; intentionId: string; intentionRevision: number; url: string; occurrence: WebActivityOccurrence; now: number
}) {
  const { personaId, intentionId, intentionRevision, url, occurrence, now } = options
  return db.transaction(() => {
    const key = webActivityRequestKey(intentionId, intentionRevision, url, occurrence)
    db.run(`UPDATE activity_runs SET status='unknown', finished_at=deadline
      WHERE persona_id=? AND action='read-public-page' AND request_key=? AND status='dispatched' AND deadline<=?`, [personaId, key, now])
    return db.get<{ status: ActivityTraceStatus; deadline: number; finishedAt: number | null }>(`
      SELECT status, deadline, finished_at AS finishedAt FROM activity_runs
      WHERE persona_id=? AND action='read-public-page' AND request_key=?`, [personaId, key]) ?? null
  }, { important: true })
}
const feedbackRatings = ['helpful', 'unhelpful', 'uncertain', 'withdrawn'] as const
export type ActivityFeedbackRating = typeof feedbackRatings[number]

interface ActivityTraceRow {
  id: string
  action: 'read-public-page'
  status: ActivityTraceStatus
  provider: string
  startedAt: number
  finishedAt: number | null
  executionMode: ActivityExecutionMode | null
  policyId: string | null
  policyAdoption: 'applied' | 'overridden' | null
  result: string | null
  source: string | null
  title: string | null
  feedbackRevision: number | null
  rating: ActivityFeedbackRating | null
}

function activityResultVisibility() {
  const visible = derivedEventVisible('e', { surface: 'personal', platform: 'desktop' })
  return { sql: `a.status='succeeded' AND e.event_id=a.event_id AND e.type='action_result'
    AND EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=e.event_id AND es.source_id=x.source_id)
    AND (${visible.sql})`, params: visible.params }
}

/** A series may stop only on three settled repeats of the same visible evidence. */
export function webScheduleStalled(db: Db, target: {
  personaId: string; intentionId: string; intentionRevision: number; provider: string; url: string; goal: string;
  now: number; occurrence?: WebActivityOccurrence
}): boolean {
  const { personaId, intentionId, intentionRevision, provider, url, goal, now, occurrence } = target
  if (!occurrence || occurrence.index !== 4) return false
  const keys = [1, 2, 3].map(index => webActivityRequestKey(intentionId, intentionRevision, url,
    { seriesId: occurrence.seriesId, index }))
  const evidence = activityResultVisibility()
  const rows = db.all<{ source: string; content: string; finishedAt: number }>(
    `SELECT x.provenance AS source, x.content_sha256 AS content, a.finished_at AS finishedAt
      FROM activity_runs a JOIN external_sources x ON x.source_id=a.source_id AND x.kind='web'
      JOIN events e ON ${evidence.sql}
      WHERE a.persona_id=? AND a.action='read-public-page' AND a.provider=? AND a.goal_hash=?
        AND a.execution_mode='scheduled' AND a.request_key IN (?,?,?) AND a.finished_at<=? AND e.text=?
      ORDER BY a.finished_at DESC`,
    [...evidence.params, personaId, provider, hash(goal), ...keys, now, WEB_ACTIVITY_REPEATED_RESULT])
  const latest = rows[0]
  if (!latest || rows.length !== 3 || !rows.every(row => row.source === latest.source && row.content === latest.content)) return false
  const available = derivedSourceVisible('s.source_id', { surface: 'personal', platform: 'desktop' })
  return !db.get(`SELECT 1 FROM external_sources x JOIN sources s ON s.source_id=x.source_id
    WHERE x.kind='web' AND x.provenance=? AND x.content_sha256<>? AND x.created_at>? AND x.created_at<=?
      AND (${available.sql}) LIMIT 1`, [latest.source, latest.content, latest.finishedAt, now, ...available.params])
}

const feedbackHead = (id: 'a.id' | 'a.activity_id') =>
  `f.activity_id=${id} AND f.revision=(SELECT MAX(p.revision) FROM activity_feedback p WHERE p.activity_id=f.activity_id)`

/** Project durable execution records while rechecking the completed result's evidence. */
export function readActivityTrace(db: Db, now: number, filter: {
  status?: ActivityTraceStatus
  since?: number
  before?: string
} = {}) {
  const page = activityPage(db, now, filter)
  return { items: page.items.map(({ eventId, ...item }) => item), next: page.next }
}

/** Only join receipts for events already visible in the selected desktop day. */
export function diaryActivityReceipts(db: Db, now: number, eventIds: string[]) {
  if (!eventIds.length) return []
  const page = activityPage(db, now, { status: 'succeeded', eventIds })
  return page.items.flatMap(item => item.evidence && item.eventId ? [{
    id: item.id, eventId: item.eventId, startedAt: item.startedAt, executionMode: item.executionMode,
    evidence: item.evidence, rating: item.feedback?.rating ?? null,
  }] : [])
}

function activityPage(db: Db, now: number, filter: {
  status?: ActivityTraceStatus
  since?: number
  before?: string
  eventIds?: string[]
}) {
  const pageSize = 24
  const bounds = ["a.persona_id='main'"]
  const params: SqlParam[] = []
  if (filter.eventIds) {
    bounds.push('a.event_id IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(filter.eventIds))
  }
  if (filter.since !== undefined) { bounds.push('a.started_at>=?'); params.push(filter.since) }
  if (filter.before !== undefined) {
    const cursor = db.get<{ at: number }>("SELECT started_at AS at FROM activity_runs WHERE persona_id='main' AND activity_id=?", [filter.before])
    if (!cursor) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
    bounds.push('(a.started_at<? OR (a.started_at=? AND a.activity_id<?))')
    params.push(cursor.at, cursor.at, filter.before)
  }
  const event = activityResultVisibility()
  const rows = db.all<ActivityTraceRow & { eventId: string | null }>(`WITH activity AS (
      SELECT a.activity_id AS id, a.action, a.provider, a.started_at AS startedAt, a.source_id, a.event_id, a.execution_mode AS executionMode,
        a.policy_id AS policyId, a.policy_adoption AS policyAdoption,
        CASE WHEN a.status='dispatched' AND a.deadline<=? THEN 'unknown' ELSE a.status END AS status,
        CASE WHEN a.status='dispatched' AND a.deadline<=? THEN a.deadline ELSE a.finished_at END AS finishedAt
      FROM activity_runs a WHERE ${bounds.join(' AND ')}
    )
    SELECT a.id, a.action, a.provider, a.status, a.startedAt, a.finishedAt, a.executionMode, a.policyId, a.policyAdoption,
      e.event_id AS eventId,
      CASE WHEN e.event_id IS NOT NULL THEN substr(e.text,1,160) END AS result,
      CASE WHEN e.event_id IS NOT NULL THEN x.provenance END AS source,
      CASE WHEN json_valid(s.metadata) THEN CASE WHEN json_type(s.metadata,'$.title')='text'
        THEN substr(json_extract(s.metadata,'$.title'),1,160) END END AS title,
      f.revision AS feedbackRevision, f.rating
    FROM activity a
    LEFT JOIN external_sources x ON x.source_id=a.source_id AND x.kind='web'
    LEFT JOIN events e ON ${event.sql}
    LEFT JOIN sources s ON e.event_id IS NOT NULL AND s.source_id=x.source_id
    LEFT JOIN activity_feedback f ON e.event_id IS NOT NULL AND ${feedbackHead('a.id')}
    WHERE (? IS NULL OR a.status=?)
    ORDER BY a.startedAt DESC,a.id DESC LIMIT ?`, [now, now, ...params, ...event.params,
    filter.status ?? null, filter.status ?? null, pageSize + 1])
  const items = rows.slice(0, pageSize).map(({ source, result, title, rating, feedbackRevision, ...row }) => {
    let domain: string | null = null
    if (source && result) {
      try {
        const url = new URL(source)
        if (url.protocol === 'https:' || url.protocol === 'http:') domain = url.hostname || null
      } catch { /* historical provenance unavailable */ }
    }
    const evidence = result && domain ? { result, domain, title: title?.trim() || null } : null
    return { ...row, evidence, feedback: evidence && row.executionMode ? { revision: feedbackRevision ?? 0, rating } : null }
  })
  return { items, next: rows.length > pageSize ? items.at(-1)?.id ?? null : null }
}

/** Record the Owner's assessment of an actual output, with optimistic concurrency and append-only history. */
export function writeActivityFeedback(db: Db, input: { id: unknown; revision: unknown; rating: unknown; ownerId: string },
  authorize: () => void) {
  const id = typeof input.id === 'string' && /^[a-f0-9-]{36}$/u.test(input.id) ? input.id : null
  const rating = feedbackRatings.find(candidate => candidate === input.rating)
  const { revision, ownerId } = input
  if (!id || !rating || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
      !/^host:owner:[a-f0-9]{64}$/u.test(ownerId)) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  return db.transaction(() => {
    authorize()
    const event = activityResultVisibility()
    const row = db.get<{ rating: ActivityFeedbackRating | null; revision: number | null; visible: number }>(`
      SELECT f.rating, f.revision, e.event_id IS NOT NULL AS visible FROM activity_runs a
      LEFT JOIN external_sources x ON x.source_id=a.source_id AND x.kind='web'
      LEFT JOIN events e ON ${event.sql}
      LEFT JOIN activity_feedback f ON ${feedbackHead('a.activity_id')}
      WHERE a.persona_id='main' AND a.status='succeeded' AND a.execution_mode IS NOT NULL AND a.activity_id=?`,
      [...event.params, id])
    if (!row || (rating === 'withdrawn' ? row.revision === null : !row.visible)) {
      throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
    }
    const current = row.revision ?? 0
    if (current !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    if (row.rating === rating) return { revision: current, rating }
    db.run(`INSERT INTO activity_feedback (activity_id, revision, rating, owner_id, recorded_at) VALUES (?, ?, ?, ?, ?)`,
      [id, current + 1, rating, ownerId, Date.now()])
    return { revision: current + 1, rating }
  }, { important: true })
}

type ActivitySample = { id: string; provider: string; intentionId: string; executionMode: ActivityExecutionMode;
  rating: Exclude<ActivityFeedbackRating, 'withdrawn'>; hash: string; result: string; startedAt: number; feedbackRevision: number;
  policyAdoption: 'applied' | 'overridden' | null; policyRevision: number | null }

export function readActivitySamples(db: Db, now: number, target?: { intentionId: string; provider: string; ids?: readonly string[] }) {
  const event = activityResultVisibility()
  const ids = target?.ids
  if (ids?.length === 0) return []
  return db.all<ActivitySample>(`SELECT a.activity_id AS id, a.provider, a.intention_id AS intentionId,
    a.execution_mode AS executionMode, f.rating, x.content_sha256 AS hash, substr(e.text,1,160) AS result,
    a.started_at AS startedAt, f.revision AS feedbackRevision, a.policy_adoption AS policyAdoption, p.revision AS policyRevision
    FROM activity_runs a JOIN external_sources x ON x.source_id=a.source_id AND x.kind='web'
    JOIN events e ON ${event.sql}
    JOIN activity_feedback f ON ${feedbackHead('a.activity_id')} AND f.rating<>'withdrawn'
    LEFT JOIN activity_read_policies p ON p.policy_id=a.policy_id AND p.intention_id=a.intention_id AND p.provider=a.provider
    WHERE a.persona_id='main' AND a.execution_mode IS NOT NULL AND a.started_at>=?
      ${target ? 'AND a.intention_id=? AND a.provider=?' : ''}
      ${ids ? `AND a.activity_id IN (${ids.map(() => '?').join(',')})` : ''}
    ORDER BY a.started_at DESC,a.activity_id DESC LIMIT 200`, [...event.params, now - 90 * 86_400_000,
    ...(target ? [target.intentionId, target.provider] : []), ...(ids ?? [])])
}

export function readActivityReflections(db: Db, now: number) {
  const rows = readActivitySamples(db, now)
  const groups = new Map<string, { intentionId: string; provider: string; samples: ActivitySample[]; hashes: Set<string> }>()
  for (const row of rows) {
    const key = JSON.stringify([row.intentionId, row.provider])
    const group = groups.get(key) ?? { intentionId: row.intentionId, provider: row.provider, samples: [], hashes: new Set<string>() }
    groups.set(key, group)
    if (group.hashes.has(row.hash)) continue
    group.hashes.add(row.hash)
    group.samples.push(row)
  }
  return [...groups.values()].slice(0, 12).map(({ intentionId, provider, samples }) => {
    const outcomes = { immediate: { helpful: 0, unhelpful: 0, uncertain: 0 }, scheduled: { helpful: 0, unhelpful: 0, uncertain: 0 } }
    for (const sample of samples) outcomes[sample.executionMode][sample.rating]++
    const ready = Object.values(outcomes).every(arm => arm.helpful + arm.unhelpful >= 2)
    return { intentionId, provider, action: 'read-public-page', strategy: 'scheduled-reading', outcomes,
      status: ready ? 'ready-for-review' : 'observing',
      samples: samples.slice(0, 12).map(({ hash: _hash, intentionId: _intent, provider: _provider, ...sample }) => sample) }
  })
}

export function dispatchWebActivity(db: Db, options: {
  personaId: string; intentionId: string; intentionRevision: number; provider: string; url: string; goal: string; now: number
  limit?: number; executionMode?: ActivityExecutionMode
  occurrence?: WebActivityOccurrence
  policy?(): { id: string; adoption: 'applied' | 'overridden' } | null
}, authorize: () => void): WebActivityRun {
  const { personaId, intentionId, intentionRevision, provider, url, goal, now } = options
  const occurrence = options.occurrence
  if (occurrence && (options.executionMode !== 'scheduled' || !/^[a-f0-9-]{36}$/u.test(occurrence.seriesId) ||
      !Number.isSafeInteger(occurrence.index) || occurrence.index < 1 || occurrence.index > 4)) {
    throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  }
  const requestKey = webActivityRequestKey(intentionId, intentionRevision, url, occurrence)
  const result = db.transaction(() => {
    authorize()
    db.run(`UPDATE activity_runs SET status='unknown', finished_at=deadline
      WHERE persona_id=? AND status='dispatched' AND deadline <= ?`, [personaId, now])
    if (db.get(`SELECT 1 FROM activity_runs WHERE persona_id=? AND started_at > ? LIMIT 1`, [personaId, now]) ||
        db.get(`SELECT 1 FROM activity_runs WHERE persona_id=? AND status='dispatched'`, [personaId])) {
      return { error: 'ECOSYSTEM_ACTIVITY_BUSY' }
    }
    const prior = db.get<{ status: ActivityTraceStatus }>(
      `SELECT status FROM activity_runs WHERE persona_id=? AND action='read-public-page' AND request_key=?`, [personaId, requestKey])
    if (prior) {
      return { error: occurrence && prior.status === 'unknown' ? 'ECOSYSTEM_ACTIVITY_UNKNOWN' : 'ECOSYSTEM_ACTIVITY_DUPLICATE' }
    }
    if (webScheduleStalled(db, options)) return { error: WEB_ACTIVITY_NO_PROGRESS }
    if (spent(db, personaId, now) >= webActivityLimit(options.limit)) return { error: 'ECOSYSTEM_ACTIVITY_BUDGET' }
    const policy = options.policy?.()
    const id = randomUUID()
    db.run(`INSERT INTO activity_runs (activity_id, persona_id, intention_id, intention_revision, action,
      provider, request_key, goal_hash, status, started_at, deadline, execution_mode, policy_id, policy_adoption)
      VALUES (?, ?, ?, ?, 'read-public-page', ?, ?, ?, 'dispatched', ?, ?, ?, ?, ?)`,
    [id, personaId, intentionId, intentionRevision, provider, requestKey, hash(goal), now, now + DISPATCH_LEASE_MS,
      options.executionMode ?? null, policy?.id ?? null, policy?.adoption ?? null])
    return { run: { id, personaId, provider } }
  }, { important: true })
  // Commit lease expiry even when this dispatch was refused.
  if (!result.run) throw new Error(result.error)
  return result.run
}

/** Settles an actual Core source and event in the same transaction that wrote them. */
export function completeWebActivity(db: Db, run: WebActivityRun, sourceId: string, eventId: string, now: number): void {
  const changed = db.run(`UPDATE activity_runs SET status='succeeded', source_id=?, event_id=?, finished_at=?
    WHERE activity_id=? AND persona_id=? AND provider=? AND status='dispatched' AND started_at <= ? AND deadline > ?`,
  [sourceId, eventId, now, run.id, run.personaId, run.provider, now, now]).changes
  if (changed !== 1) throw new Error('ECOSYSTEM_ACTIVITY_EXPIRED')
}

export function endWebActivityUnknown(db: Db, run: WebActivityRun, now: number): void {
  db.transaction(() => {
    db.run(`UPDATE activity_runs SET status='unknown', finished_at=MAX(started_at, MIN(?, deadline))
      WHERE activity_id=? AND persona_id=? AND status='dispatched'`, [now, run.id, run.personaId])
  }, { important: true })
}

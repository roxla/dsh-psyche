import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { Db } from './adapter.js'

const DAY_MS = 86_400_000
const liveRuns = new Set<string>()
const categories = ['web', 'video', 'voice', 'model', 'proactive'] as const
type Category = typeof categories[number]
const actions = {
  'read-public-page': { category: 'web' },
  'normalize-subtitles': { category: 'video', mediaMs: 15_000 },
  'video-probe': { category: 'video', mediaMs: 35_000, videos: 1 },
  'video-frame': { category: 'video', mediaMs: 20_000 },
  'video-preview': { category: 'video', mediaMs: 20_000 },
  'video-audio': { category: 'video', mediaMs: 45_000 },
  'voice-transcribe': { category: 'voice', mediaMs: 22_000 },
  'voice-preview': { category: 'voice', mediaMs: 15_000, audioGenerations: 1 },
  'voice-clone': { category: 'voice', mediaMs: 80_000, audioGenerations: 1 },
  'model-call': { category: 'model', modelCalls: 1 },
  'proactive-send': { category: 'proactive', proactiveMessages: 1 },
} as const satisfies Record<string, { category: Category } & Partial<ActivityResources>>

export type ActivityBudgetAction = keyof typeof actions
export class ActivityBudgetExceededError extends Error {
  readonly limit: 'concurrency' | 'daily'
  constructor(limit: ActivityBudgetExceededError['limit']) {
    super('ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET')
    this.limit = limit
  }
}
export type RunBudgetedActivity = <T>(action: ActivityBudgetAction, signal: AbortSignal,
  invoke: () => T | Promise<T>, controls?: ActivityBudgetControls<T>) => Promise<T>

type ModelResources = { modelTokens: number; estimatedMicroCny: number | null }
export interface ActivityBudgetControls<T> {
  prepare?(): void
  /** Correlate a single admitted attempt with the budget ledger. */
  onDispatch?(runId: string): void
  /** Lazy streams can lose authorization between admission and the first pull. */
  wasDispatched?(): boolean
  modelReservation?: ModelResources
  outcome?(output: T): { state: 'consumed' | 'unknown' | 'refunded'; modelUsage?: ModelResources }
}

interface ActivityResources {
  mediaMs: number
  videos: number
  audioGenerations: number
  modelCalls: number
  modelTokens: number
  estimatedMicroCny: number
  unpricedModelCalls: number
  proactiveMessages: number
}

export const DEFAULT_ACTIVITY_BUDGET = {
  actions: 256,
  concurrency: 4,
  web: 40,
  video: 96,
  voice: 64,
  model: 128,
  proactive: 32,
  mediaMs: 1_800_000,
  videos: 24,
  audioGenerations: 32,
  modelCalls: 128,
  modelTokens: 400_000,
  estimatedMicroCny: 20_000_000,
  unpricedModelCalls: 24,
  proactiveMessages: 32,
}
export type ActivityBudgetLimits = typeof DEFAULT_ACTIVITY_BUDGET
type Counts = Omit<ActivityBudgetLimits, 'concurrency'>
type RunRow = {
  id: string
  category: Category
  state: 'reserved' | 'dispatched' | 'consumed' | 'unknown'
  reserved: string
  consumed: string | null
  processId: number
}

export function setActivityBudgetPolicy(db: Db, policy: Pick<ActivityBudgetLimits, 'actions' | 'concurrency'>): void {
  db.run(`INSERT INTO activity_budget_policy(id, actions, concurrency) VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET actions=excluded.actions, concurrency=excluded.concurrency
    WHERE actions<>excluded.actions OR concurrency<>excluded.concurrency`, [policy.actions, policy.concurrency])
}

export function readActivityBudgetLimits(db: Db): ActivityBudgetLimits {
  return { ...DEFAULT_ACTIVITY_BUDGET, ...db.get<Pick<ActivityBudgetLimits, 'actions' | 'concurrency'>>(
    'SELECT actions, concurrency FROM activity_budget_policy WHERE id=1') }
}

function count(db: Db, now: number, includeRunning = true) {
  const rows = db.all<RunRow>(`SELECT run_id AS id, category, state, reservation AS reserved, consumption AS consumed, process_id AS processId
    FROM activity_budget_runs WHERE finished_at IS NULL OR (finished_at>? AND state IN ('consumed','unknown'))`, [now - DAY_MS])
  const { concurrency: _concurrency, ...counts } = DEFAULT_ACTIVITY_BUDGET
  for (const key of Object.keys(counts) as (keyof Counts)[]) counts[key] = 0
  let active = 0
  let unknown = 0
  let modelPriceUnknown = 0
  for (const row of rows) {
    if (row.state === 'reserved' || row.state === 'dispatched') {
      active++
      if (!includeRunning) continue
    }
    if (row.state === 'unknown') unknown++
    counts.actions++
    counts[row.category]++
    const resources = JSON.parse(row.consumed ?? row.reserved) as Partial<ActivityResources>
    if (row.category === 'model' && (row.state === 'unknown' || resources.unpricedModelCalls)) modelPriceUnknown++
    for (const key of Object.keys(resources) as (keyof ActivityResources)[]) counts[key] += resources[key] ?? 0
  }
  return { ...counts, concurrency: active, unknown, modelPriceUnknown }
}

function recoverOrphans(db: Db, now: number): void {
  const owners = db.all<{ id: string; pid: number }>(
    'SELECT run_id AS id, process_id AS pid FROM activity_budget_runs WHERE finished_at IS NULL')
  for (const { id, pid } of owners) {
    if (pid === process.pid ? liveRuns.has(id) : processExists(pid)) continue
    db.run(`UPDATE activity_budget_runs SET state='refunded', finished_at=MAX(reserved_at,?)
      WHERE run_id=? AND state='reserved'`, [now, id])
    db.run(`UPDATE activity_budget_runs SET state='unknown', consumption=reservation, finished_at=MAX(dispatched_at,?)
      WHERE run_id=? AND state='dispatched'`, [now, id])
  }
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

export function readActivityBudget(db: Db, limits: ActivityBudgetLimits, now = Date.now()) {
  return db.transaction(() => {
    const recent = db.all<{ action: ActivityBudgetAction; state: RunRow['state'] | 'refunded'; at: number }>(
      `SELECT action, state, COALESCE(finished_at,dispatched_at,reserved_at) AS at
       FROM activity_budget_runs WHERE finished_at IS NULL OR finished_at>?
       ORDER BY at DESC, rowid DESC LIMIT 12`, [now - DAY_MS])
    return { windowMs: DAY_MS, limits: { ...limits }, used: count(db, now), recent }
  }, { deferred: true })
}

/** Keep the slot until the actual operation settles, even if its caller times out. */
export async function runBudgetedActivity<T>(db: Db, policy: ActivityBudgetLimits | (() => ActivityBudgetLimits), action: ActivityBudgetAction,
  signal: AbortSignal, invoke: () => T | Promise<T>, controls?: ActivityBudgetControls<T>): Promise<T> {
  signal.throwIfAborted()
  const { category, ...fixed }: { category: Category } & Partial<ActivityResources> = actions[action]
  const reservation = { ...fixed, ...modelResources(controls?.modelReservation) }
  const id = randomUUID()
  const now = Date.now()
  if (db.inTransaction) throw new Error('ECOSYSTEM_ACTIVITY_TRANSACTION_ACTIVE')
  const denied = db.transaction(() => {
    recoverOrphans(db, now)
    const limits = typeof policy === 'function' ? policy() : policy
    const used = count(db, now)
    const exceedsDaily = (counts: Counts) => counts.actions >= limits.actions || counts[category] >= limits[category] ||
      (Object.keys(reservation) as (keyof ActivityResources)[]).some(key => counts[key] + reservation[key]! > limits[key])
    if (limits.concurrency === 0) return 'daily'
    if (exceedsDaily(used)) return used.concurrency > 0 && !exceedsDaily(count(db, now, false)) ? 'concurrency' : 'daily'
    if (used.concurrency >= limits.concurrency) return 'concurrency'
    db.run(`INSERT INTO activity_budget_runs (run_id, category, action, process_id, reserved_at, state, reservation)
      VALUES (?,?,?,?,?,'reserved',?)`, [id, category, action, process.pid, now, JSON.stringify(reservation)])
    return null
  }, { important: true })
  if (denied) throw new ActivityBudgetExceededError(denied)
  liveRuns.add(id)
  try {
    try {
      signal.throwIfAborted()
      db.transaction(() => {
        controls?.prepare?.()
        signal.throwIfAborted()
        db.run(`UPDATE activity_budget_runs SET state='dispatched', dispatched_at=MAX(reserved_at,?) WHERE run_id=?`, [Date.now(), id])
      }, { important: true })
    } catch (error) {
      finish('refunded', null)
      throw error
    }
    const started = performance.now()
    let output: T
    let outcome: ReturnType<NonNullable<ActivityBudgetControls<T>['outcome']>> | undefined
    let measured: Partial<ActivityResources> | undefined
    try {
      controls?.onDispatch?.(id)
      output = await invoke()
      if (controls?.wasDispatched?.() === false) {
        outcome = { state: 'refunded' }
      } else {
        signal.throwIfAborted()
        outcome = controls?.outcome?.(output)
      }
      if (outcome?.modelUsage) measured = { ...fixed, ...modelResources(outcome.modelUsage) }
    } catch (error) {
      finish('unknown', measure(true))
      throw error
    }
    switch (outcome?.state) {
      case 'refunded': finish('refunded', null); break
      case 'unknown': finish('unknown', measure(true)); break
      default: finish('consumed', measured ?? measure(false))
    }
    if (outcome?.state === 'refunded') signal.throwIfAborted()
    return output

    function measure(uncertain: boolean): Partial<ActivityResources> {
      if (reservation.mediaMs === undefined) return reservation
      const elapsed = Math.ceil(performance.now() - started)
      return { ...reservation, mediaMs: uncertain ? Math.max(reservation.mediaMs, elapsed) : elapsed }
    }
  } finally {
    liveRuns.delete(id)
  }

  function finish(state: 'consumed' | 'refunded' | 'unknown', consumption: Partial<ActivityResources> | null) {
    db.transaction(() => {
      db.run(`UPDATE activity_budget_runs SET state=?, consumption=?, finished_at=MAX(COALESCE(dispatched_at,reserved_at),?)
        WHERE run_id=?`, [state, consumption === null ? null : JSON.stringify(consumption), Date.now(), id])
    }, { important: true })
  }
}

function modelResources(model?: ModelResources): Partial<ActivityResources> {
  if (!model) return {}
  if (!Number.isSafeInteger(model.modelTokens) || model.modelTokens < 0 ||
      (model.estimatedMicroCny !== null && (!Number.isSafeInteger(model.estimatedMicroCny) || model.estimatedMicroCny < 0))) {
    throw new Error('ECOSYSTEM_ACTIVITY_INVALID_USAGE')
  }
  return { modelTokens: model.modelTokens, ...(model.estimatedMicroCny === null
    ? { unpricedModelCalls: 1 } : { estimatedMicroCny: model.estimatedMicroCny }) }
}

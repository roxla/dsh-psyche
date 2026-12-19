import { createHash, randomUUID } from 'node:crypto'
import type { Db } from './adapter.js'
import { DEFAULT_PRICE_TABLE, normalizeUsage, priceBuckets, ratesAt, totalTokensOf, type PriceTable, type UsageBuckets, type UsageCost } from './pricing.js'
import type { UsageSample } from './usage.js'

export const MAX_ENTRIES = 5_000
export const USAGE_CATEGORIES = ['internal', 'desktop', 'qq-private', 'qq-group', 'pet'] as const
export type UsageCategory = typeof USAGE_CATEGORIES[number]

// The budget run uniquely identifies an internal model attempt. A digest job may span several runs.
// Unbudgeted attempts have their own namespace so they cannot imply a budget entry.
export function internalUsageId(runId?: string, jobId?: string): string {
  const job = jobId ? createHash('sha256').update('psyche:usage:digest\0').update(jobId).digest('hex') : ''
  const attempt = runId ? `run:${runId}` : `attempt:${randomUUID()}`
  return `internal:v1:${job}:${attempt}`
}

function usageKeys(callId: string) {
  const match = /^internal:v1:([a-f0-9]{64})?:(run|attempt):([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u.exec(callId)
  return { jobKey: match?.[1] ?? null, runKey: match?.[2] === 'run' ? match[3] : null }
}

interface UsageFilters {
  category?: UsageCategory
  provider?: string
  model?: string
  sessionKey?: string
  accountKey?: string
}

export interface SelfUsageReceipt extends UsageFilters {
  id: string
  at: number
  model: string
  purpose: string
  usage: unknown
  dispatchUnconfirmed?: boolean
}

interface StoredPrice {
  version: number
  unit: number
  rates: ReturnType<typeof ratesAt>
  cost: UsageCost
}

// Read both generations of stored rates without repricing historical calls.
function readStoredCost(raw: string | null) {
  const legacy = { currentAccounting: false, price: null }
  if (raw === null) return legacy
  let snapshot: unknown
  try { snapshot = JSON.parse(raw) } catch { return legacy }
  if (!snapshot || typeof snapshot !== 'object') return legacy
  let stored: unknown = snapshot
  let currentAccounting = false
  if ('tokenAccounting' in snapshot) {
    if (snapshot.tokenAccounting !== 'dsh-disjoint-v1') return legacy
    currentAccounting = true
    stored = 'price' in snapshot ? snapshot.price : null
  }
  const price = (stored as StoredPrice | null)?.cost
  const missing = { currentAccounting, price: null }
  if (!price || typeof price.currency !== 'string' || !price.currency.trim() ||
      typeof price.symbol !== 'string' || typeof price.estimated !== 'boolean' ||
      (price.tier !== 'peak' && price.tier !== 'off') || typeof price.tierLabel !== 'string') return missing
  const buckets = [price.cacheHit, price.cacheMiss, price.cacheWrite, price.output]
  if (![...buckets, price.total].every(value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER)) return missing
  const sum = buckets.reduce((total, value) => total + value, 0)
  if (Math.abs(sum - price.total) > Number.EPSILON * 4 * Math.max(sum, price.total)) return missing
  return { currentAccounting, price }
}

function reportedBuckets(usage: unknown): UsageBuckets | null {
  if (!usage || typeof usage !== 'object') return null
  const raw = usage as Record<string, unknown>
  const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (!valid(raw.inputTokens) || !valid(raw.outputTokens) ||
      ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens']
        .some(key => raw[key] !== undefined && !valid(raw[key]))) return null
  const buckets = normalizeUsage(raw)
  const total = totalTokensOf(buckets)
  if (!Number.isSafeInteger(total) || buckets.reasoning > buckets.output ||
      (raw.totalTokens !== undefined && total !== raw.totalTokens)) return null
  return buckets
}

function priceSnapshot(buckets: UsageBuckets | null, model: string, at: number, table: PriceTable): StoredPrice | null {
  if (!buckets || !Object.hasOwn(table.models, model)) return null
  const rates = ratesAt(model, at, table)
  return { version: table.version, unit: table.unit, rates, cost: { ...priceBuckets(buckets, rates, table), estimated: true } }
}

export function modelBudgetEstimate(model: string, inputBytes: number, maxOutputTokens: number) {
  const table = DEFAULT_PRICE_TABLE
  const row = Object.hasOwn(table.models, model) ? table.models[model] : null
  const inputTokens = inputBytes + 256
  const maxInputRate = row ? Math.max(row.off.cacheMiss, row.off.cacheHit, row.off.cacheWrite) : 0
  return { modelTokens: inputTokens + maxOutputTokens, estimatedMicroCny: row
    ? Math.ceil((inputTokens * maxInputRate + maxOutputTokens * row.off.output) * table.peakMultiplier / table.unit * 1_000_000) : null }
}

export function modelBudgetMeasured(model: string, at: number, usage: unknown) {
  const buckets = reportedBuckets(usage)
  if (!buckets) return undefined
  const cost = priceSnapshot(buckets, model, at, DEFAULT_PRICE_TABLE)?.cost
  return { modelTokens: totalTokensOf(buckets), estimatedMicroCny: cost ? Math.ceil(cost.total * 1_000_000) : null }
}

const UNCONFIRMED_DISPATCH = JSON.stringify({ dispatch: 'unconfirmed' })

const PENDING_RECEIPT = JSON.stringify({ dispatch: 'pending' })

function prepareRow(receipt: SelfUsageReceipt, table: PriceTable, pending = false) {
  const buckets = receipt.dispatchUnconfirmed ? null : reportedBuckets(receipt.usage)
  const model = receipt.model.trim().slice(0, 160)
  const price = priceSnapshot(buckets, model, receipt.at, table)
  const snapshot = receipt.dispatchUnconfirmed ? UNCONFIRMED_DISPATCH
    : buckets === null ? null : JSON.stringify({ tokenAccounting: 'dsh-disjoint-v1', price })
  return {
    id: receipt.id,
    at: receipt.at,
    model,
    purpose: receipt.purpose,
    category: receipt.category ?? 'internal',
    provider: receipt.provider?.trim().slice(0, 160) || null,
    session: receipt.sessionKey ?? null,
    account: receipt.accountKey ?? null,
    buckets,
    snapshot: pending ? PENDING_RECEIPT : snapshot,
  }
}

type UsageRow = ReturnType<typeof prepareRow>

function saveRow(db: Db, row: UsageRow) {
  const { buckets } = row
  db.transaction(() => {
    db.run(`INSERT INTO self_usage_calls(call_id, started_at, model, purpose, cache_miss, cache_hit, cache_write, output, reasoning,
              category, provider, session_key, account_key, price_snapshot)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(call_id) DO UPDATE SET cache_miss=excluded.cache_miss, cache_hit=excluded.cache_hit,
              cache_write=excluded.cache_write, output=excluded.output, reasoning=excluded.reasoning, price_snapshot=excluded.price_snapshot
            WHERE self_usage_calls.price_snapshot=? AND self_usage_calls.started_at=excluded.started_at
              AND self_usage_calls.model=excluded.model AND self_usage_calls.purpose=excluded.purpose
              AND self_usage_calls.provider IS excluded.provider AND self_usage_calls.category=excluded.category
              AND self_usage_calls.session_key IS excluded.session_key AND self_usage_calls.account_key IS excluded.account_key`,
      [row.id, row.at, row.model, row.purpose,
        buckets?.cacheMiss ?? null, buckets?.cacheHit ?? null, buckets?.cacheWrite ?? null, buckets?.output ?? null, buckets?.reasoning ?? null,
        row.category, row.provider, row.session, row.account, row.snapshot, PENDING_RECEIPT])
    db.run(`DELETE FROM self_usage_calls WHERE call_id IN (
      SELECT call_id FROM self_usage_calls ORDER BY started_at DESC, call_id DESC LIMIT -1 OFFSET ?)`, [MAX_ENTRIES])
  })
}

export function recordSelfCall(db: Db, receipt: SelfUsageReceipt, table = DEFAULT_PRICE_TABLE): void {
  saveRow(db, prepareRow(receipt, table))
}

/** Bound to one runtime database. Retries only normalized accounting data, never the model request. */
export class UsageWriter {
  readonly #retry = new Map<string, UsageRow>()
  #timer?: ReturnType<typeof setTimeout>
  #delay = 250
  #closed = false

  readonly #db: Db
  readonly #writable: () => boolean
  readonly #warn: (code: string) => void

  constructor(db: Db, writable: () => boolean, warn: (code: string) => void) {
    this.#db = db
    this.#writable = writable
    this.#warn = warn
  }

  begin(receipt: Omit<SelfUsageReceipt, 'usage'>) {
    this.#submit(prepareRow({ ...receipt, usage: null }, DEFAULT_PRICE_TABLE, true))
  }

  record(receipt: SelfUsageReceipt, table = DEFAULT_PRICE_TABLE) {
    this.#submit(prepareRow(receipt, table))
  }

  #submit(row: UsageRow) {
    if (this.#closed) return
    const existing = this.#retry.get(row.id)
    if (existing && existing.snapshot !== PENDING_RECEIPT) return
    if (this.#save(row)) {
      this.#retry.delete(row.id)
      return
    }
    if (!existing && this.#retry.size >= MAX_ENTRIES) {
      this.#warn('USAGE_RETRY_LIMIT')
      return
    }
    this.#retry.set(row.id, row)
    this.#schedule()
    if (!existing) this.#warn('USAGE_WRITE_DEFERRED')
  }

  #save(row: UsageRow): boolean {
    const db = this.#db
    try {
      if (!this.#writable() || db.inTransaction) return false
      // Do not stall a host stream for SQLite's normal 5-second busy timeout.
      const timeout = db.get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout
      if (timeout === undefined || !Number.isSafeInteger(timeout) || timeout < 0) return false
      db.exec('PRAGMA busy_timeout = 0')
      try { saveRow(db, row) }
      finally { db.exec(`PRAGMA busy_timeout = ${timeout}`) }
      return true
    } catch { return false }
  }

  #schedule() {
    if (this.#timer || this.#closed || !this.#retry.size) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      const before = this.#retry.size
      this.flush(32)
      this.#delay = this.#retry.size === before ? Math.min(30_000, this.#delay * 2) : 250
      this.#schedule()
    }, this.#delay)
    this.#timer.unref()
  }

  flush(limit = this.#retry.size) {
    // Rotate a failing row so a single invalid receipt cannot starve later calls.
    let remaining = Math.min(limit, this.#retry.size)
    for (const [id, row] of this.#retry) {
      if (remaining-- <= 0) break
      this.#retry.delete(id)
      if (!this.#save(row)) {
        this.#retry.set(id, row)
        break
      }
    }
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#timer)
    this.flush()
    if (this.#retry.size) this.#warn('USAGE_WRITE_UNRESOLVED')
    this.#retry.clear()
  }
}

export interface UsageCategorySummary {
  category: UsageCategory
  calls: number
  tokens: number
  unavailable: number
  unpriced: number
  pricedTotals: { currency: string; symbol: string; total: number }[]
}

export function readSelfUsage(db: Db | null, since: number, now: number, filters: UsageFilters & { jobKey?: string; runKey?: string } = {}) {
  const readRows = (connection: Db) => connection.all<{ callId: string; at: number; model: string; purpose: string; category: UsageCategory; provider: string | null;
    sessionKey: string | null; accountKey: string | null; price: string | null; cacheMiss: number | null;
    cacheHit: number; cacheWrite: number; output: number; reasoning: number }>(
    `SELECT call_id AS callId, started_at AS at, model, purpose, category, provider, session_key AS sessionKey, account_key AS accountKey,
      price_snapshot AS price, cache_miss AS cacheMiss, cache_hit AS cacheHit, cache_write AS cacheWrite, output, reasoning
      FROM self_usage_calls WHERE started_at >= ? AND started_at <= ? ORDER BY started_at, call_id`, [since, now])
  const { rows: entries, bounds } = db ? db.transaction(() => ({
    rows: readRows(db),
    bounds: db.get<{ count: number; earliest: number | null }>(
      'SELECT count(*) AS count, min(started_at) AS earliest FROM self_usage_calls'),
  }), { deferred: true }) : { rows: [], bounds: undefined }
  const rows = entries.map(({ callId, ...row }) => ({ ...row, ...usageKeys(callId) }))
  const earliest = bounds?.earliest ?? null
  // Several calls can share the oldest retained millisecond.
  const retention = { limit: MAX_ENTRIES, earliest,
    possiblyIncomplete: !!bounds && bounds.count >= MAX_ENTRIES && earliest !== null && since <= earliest }
  const values = (key: 'model' | 'provider' | 'sessionKey' | 'accountKey' | 'jobKey' | 'runKey') =>
    [...new Set(rows.flatMap(row => row[key] ? [row[key]] : []))].sort()
  const choices = { models: values('model'), providers: values('provider'), sessions: values('sessionKey'), accounts: values('accountKey'),
    jobs: values('jobKey'), runs: values('runKey') }
  const samples: UsageSample[] = []
  const categories: UsageCategorySummary[] = USAGE_CATEGORIES.map(category => ({
    category, calls: 0, tokens: 0, unavailable: 0, unpriced: 0, pricedTotals: [],
  }))
  const outstanding = USAGE_CATEGORIES.map(category => ({ category, pendingReceipts: 0, unconfirmedDispatches: 0 }))
  const currencies = new Map<string, { total: number; symbol: string }>()
  let legacyCachedCalls = 0
  let unconfirmedDispatches = 0
  let pendingReceipts = 0
  for (const row of rows) {
    if (Object.entries(filters).some(([key, value]) => value !== undefined && row[key as keyof typeof filters] !== value)) continue
    if (row.cacheMiss === null && row.price === PENDING_RECEIPT) {
      pendingReceipts++
      outstanding.find(item => item.category === row.category)!.pendingReceipts++
      continue
    }
    if (row.cacheMiss === null && row.price === UNCONFIRMED_DISPATCH) {
      unconfirmedDispatches++
      outstanding.find(item => item.category === row.category)!.unconfirmedDispatches++
      continue
    }
    const category = categories.find(item => item.category === row.category)!
    category.calls++
    const { at, model, purpose, sessionKey, cacheMiss, cacheHit, cacheWrite, output, reasoning } = row
    if (cacheMiss === null) { category.unavailable++; continue }
    const usage = { cacheMiss, cacheHit, cacheWrite, output, reasoning }
    const { price, currentAccounting } = readStoredCost(row.price)
    if (!currentAccounting && (cacheHit > 0 || cacheWrite > 0)) legacyCachedCalls++
    category.tokens += totalTokensOf(usage)
    if (!price) category.unpriced++
    else {
      const money = currencies.get(price.currency) ?? { total: 0, symbol: price.symbol }
      money.total += price.total
      currencies.set(price.currency, money)
      const subtotal = category.pricedTotals.find(item => item.currency === price.currency)
      if (subtotal) subtotal.total += price.total
      else category.pricedTotals.push({ currency: price.currency, symbol: price.symbol, total: price.total })
    }
    samples.push({ sessionId: sessionKey ?? 'psyche', at, model, purpose, usage, costSnapshot: price })
  }
  const unavailable = categories.reduce((sum, row) => sum + row.unavailable, 0)
  const unpriced = categories.reduce((sum, row) => sum + row.unpriced, 0)
  return { samples, unavailable, unpriced, unconfirmedDispatches, pendingReceipts, legacyCachedCalls, categories, outstanding, choices, retention,
    pricedTotals: [...currencies].map(([currency, value]) => ({ currency, ...value })) }
}

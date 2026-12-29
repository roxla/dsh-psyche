import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Db } from './adapter.js'
import { SEAL_DISPATCH_PREFIX } from 'dsh-psyche-core'
import { DEFAULT_PRICE_TABLE, normalizeUsage, priceBuckets, ratesAt, totalTokensOf, type PriceTable, type UsageBuckets, type UsageCost } from './pricing.js'
import type { UsageSample } from './usage.js'

export const MAX_ENTRIES = 5_000
export const USAGE_CATEGORIES = ['internal', 'desktop', 'qq-private', 'qq-group', 'pet'] as const
export type UsageCategory = typeof USAGE_CATEGORIES[number]

function digestUsageKey(jobId: string) {
  return createHash('sha256').update('psyche:usage:digest\0').update(jobId).digest('hex')
}

// The budget run uniquely identifies an internal model attempt. A digest job may span several runs.
// Unbudgeted attempts have their own namespace so they cannot imply a budget entry.
export function internalUsageId(runId?: string, jobId?: string): string {
  const job = jobId ? digestUsageKey(jobId) : ''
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
  unverifiedZero?: boolean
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

/** rc.2 pi-ai and DeepSeek Messages both initialize counters to zero.
 * Their successful streams can be indistinguishable from reported zeros.
 * Preserve that ambiguity separately from absent and direct receipts.
 */
export class StreamUsage {
  #usage: unknown = null
  #completed = false
  #settled = false
  #maxInput = 0
  #maxOutput = 0
  #defaultsToZero = false
  #evidence = false
  #onSettle?: (meter: StreamUsage) => void

  constructor(onSettle?: (meter: StreamUsage) => void) {
    this.#onSettle = onSettle
  }

  // Publish at finish before returning control to a consumer that may never
  // request another chunk. An interrupted stream uses the same fallback once.
  settle() {
    this.#settled = true
    const record = this.#onSettle
    this.#onSettle = undefined
    record?.(this)
  }

  observe(value: unknown) {
    if (this.#settled) return
    const event = value as { type?: string; text?: string; argumentsDelta?: string; id?: string; usage?: unknown; replayState?: { response?: { kind?: string } }; reason?: {
      kind?: string; failure?: { status?: number; requestId?: string }
    } } | null
    if (event?.type === 'usage') {
      const buckets = reportedBuckets(event.usage)
      this.#usage = null
      if (!buckets) return
      // Cache classification can change, but cumulative input and output must
      // each cover the counts already observed for this attempt.
      const input = buckets.cacheMiss + buckets.cacheHit + buckets.cacheWrite
      this.#maxInput = Math.max(this.#maxInput, input)
      this.#maxOutput = Math.max(this.#maxOutput, buckets.output)
      if (input || buckets.output) this.#evidence = true
      if (input === this.#maxInput && buckets.output === this.#maxOutput) {
        this.#usage = { ...event.usage as object }
      }
    } else if (event?.type === 'finish') {
      const failure = event.reason?.failure
      const adapter = event.replayState?.response?.kind
      this.#defaultsToZero = adapter === 'pi-ai' || adapter === 'deepseek-messages'
      const kind = event.reason?.kind
      // Legacy streams can end with a bare finish. An explicit, unknown
      // reason carries no such guarantee.
      this.#completed = event.reason === undefined || kind === 'stop' || kind === 'tool-calls' || kind === 'max-tokens'
      const status = failure?.status
      const http = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600
      if (this.#completed || http || (typeof failure?.requestId === 'string' && failure.requestId.trim())) {
        this.#evidence = true
      }
      this.settle()
    } else if (event?.type === 'block-start' || event?.type === 'block-end') {
      this.#evidence = true
    } else if (event?.type === 'text-delta' || event?.type === 'reasoning-delta') {
      if (typeof event.text === 'string' && event.text.length > 0) this.#evidence = true
    } else if (event?.type === 'tool-call-delta' && (event.id || event.argumentsDelta)) {
      this.#evidence = true
    }
  }

  get dispatched() { return this.#evidence }

  get unverifiedZero(): boolean {
    if (!this.#completed || !this.#defaultsToZero) return false
    const buckets = reportedBuckets(this.#usage)
    return !!buckets && totalTokensOf(buckets) === 0
  }

  get usage(): unknown {
    const buckets = reportedBuckets(this.#usage)
    if (!buckets || ((!this.#completed || this.#defaultsToZero) && totalTokensOf(buckets) === 0)) return null
    return this.#usage
  }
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

const UNVERIFIED_ZERO = JSON.stringify({ usage: 'unverified-zero' })
const PENDING_RECEIPT = JSON.stringify({ dispatch: 'pending' })

// The usage writer starts even when transport admission prevents the next
// digest tick. Reconcile only a budgeted dispatch whose process is gone.
// Job ownership and watermark changes remain entirely with the digest queue.
function recoverDigestDispatches(db: Db) {
  const pending = `purpose='digest' AND category='internal' AND price_snapshot=?
    AND cache_miss IS NULL AND session_key IS NULL AND account_key IS NULL`
  if (!db.get(`SELECT 1 FROM self_usage_calls WHERE ${pending} LIMIT 1`, [PENDING_RECEIPT])) return
  db.transaction(() => {
    const jobs = new Map(db.all<{ id: string; claimed: string }>(
      `SELECT job_id id, claimed_at claimed FROM digest_jobs WHERE mode='range' AND claimed_at IS NOT NULL
       AND ((status='running' AND error_code='digest-dispatch-pending')
         OR (status='failed' AND (error_code IN ('digest-dispatch-unresolved','digest-response-unattributed')
           OR error_code GLOB ?)))`,
      [SEAL_DISPATCH_PREFIX + '*'])
      .map(job => [digestUsageKey(job.id), Date.parse(job.claimed)]))
    if (!jobs.size) return
    const calls = db.all<{ id: string; at: number }>(
      `SELECT call_id id, started_at at FROM self_usage_calls WHERE ${pending}`, [PENDING_RECEIPT])
    for (const { id, at } of calls) {
      const { jobKey, runKey } = usageKeys(id)
      if (!jobKey || !runKey) continue
      const claimed = jobs.get(jobKey)
      if (claimed === undefined || !Number.isFinite(claimed) || at < claimed) continue
      const run = db.get<{ pid: number; state: string }>(
        `SELECT process_id pid, state FROM activity_budget_runs WHERE run_id=? AND category='model'
         AND action='model-call' AND state IN ('dispatched','unknown') AND reserved_at>=?`, [runKey, at])
      if (!run || !Number.isSafeInteger(run.pid) || run.pid <= 0) continue
      try { process.kill(run.pid, 0); continue }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue }
      // Same conservative charge as the shared budget's orphan recovery.
      // An earlier recovery may already have made the run immutable.
      if (run.state === 'dispatched') {
        const budget = db.run(`UPDATE activity_budget_runs SET state='unknown', consumption=reservation,
          finished_at=MAX(dispatched_at,?) WHERE run_id=? AND state='dispatched'`, [Date.now(), runKey])
        if (budget.changes !== 1) throw new Error('USAGE_RECOVERY_INCOMPLETE')
      }
      const usage = db.run(`UPDATE self_usage_calls SET price_snapshot=? WHERE call_id=? AND ${pending}`,
        [UNCONFIRMED_DISPATCH, id, PENDING_RECEIPT])
      if (usage.changes !== 1) throw new Error('USAGE_RECOVERY_INCOMPLETE')
    }
  })
}

function prepareRow(receipt: SelfUsageReceipt, table: PriceTable, pending = false) {
  const buckets = receipt.dispatchUnconfirmed ? null : reportedBuckets(receipt.usage)
  const model = receipt.model.trim().slice(0, 160)
  const price = priceSnapshot(buckets, model, receipt.at, table)
  let snapshot = buckets ? JSON.stringify({ tokenAccounting: 'dsh-disjoint-v1', price }) : null
  if (receipt.unverifiedZero && !buckets) snapshot = UNVERIFIED_ZERO
  if (receipt.dispatchUnconfirmed) snapshot = UNCONFIRMED_DISPATCH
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
            WHERE (self_usage_calls.price_snapshot=?
              OR (self_usage_calls.price_snapshot=? AND excluded.price_snapshot IS NOT ?)
              OR (self_usage_calls.cache_miss IS NULL AND excluded.cache_miss IS NOT NULL
                AND (self_usage_calls.price_snapshot IS NULL OR self_usage_calls.price_snapshot=?)))
              AND self_usage_calls.started_at=excluded.started_at
              AND self_usage_calls.model=excluded.model AND self_usage_calls.purpose=excluded.purpose
              AND self_usage_calls.provider IS excluded.provider AND self_usage_calls.category=excluded.category
              AND self_usage_calls.session_key IS excluded.session_key AND self_usage_calls.account_key IS excluded.account_key`,
      [row.id, row.at, row.model, row.purpose,
        buckets?.cacheMiss ?? null, buckets?.cacheHit ?? null, buckets?.cacheWrite ?? null, buckets?.output ?? null, buckets?.reasoning ?? null,
        row.category, row.provider, row.session, row.account, row.snapshot, PENDING_RECEIPT, UNCONFIRMED_DISPATCH, PENDING_RECEIPT, UNVERIFIED_ZERO])
    db.run(`DELETE FROM self_usage_calls WHERE call_id IN (
      SELECT call_id FROM self_usage_calls WHERE price_snapshot IS NOT ?
      ORDER BY started_at DESC, call_id DESC LIMIT -1 OFFSET ?)`, [PENDING_RECEIPT, MAX_ENTRIES])
  })
}

export function recordSelfCall(db: Db, receipt: SelfUsageReceipt, table = DEFAULT_PRICE_TABLE): void {
  saveRow(db, prepareRow(receipt, table))
}

// Out-of-band retry files only exist while SQLite is unavailable. Pin the
// namespace at activation: a restored/replaced DB must never inherit this queue.
function retryDirectory(db: Db, persona: string): string | null {
  try {
    const file = realpathSync(db.file)
    const stat = statSync(file, { bigint: true })
    if (!stat.isFile() || !stat.ino || !stat.dev || !persona) return null
    const scope = createHash('sha256').update([file, stat.dev, stat.ino, stat.birthtimeNs, persona].join('\0')).digest('hex')
    return join(file + '.usage-retry', scope)
  } catch { return null }
}

function receiptKey(row: UsageRow) {
  return JSON.stringify([row.id, row.at, row.model, row.purpose, row.category, row.provider, row.session, row.account])
}

function strength(row: UsageRow) {
  if (row.snapshot === PENDING_RECEIPT) return 0
  if (row.snapshot === UNCONFIRMED_DISPATCH) return 1
  return row.buckets ? 3 : 2
}

function receiptName(row: UsageRow) {
  return createHash('sha256').update(JSON.stringify(row)).digest('hex') + '.json'
}

function loadReceipt(file: string, name: string): UsageRow {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > 32_768) throw new Error('USAGE_RETRY_INVALID')
  const row = JSON.parse(readFileSync(file, 'utf8')) as UsageRow
  const tokens = row?.buckets
  if (!row || receiptName(row) !== name || !USAGE_CATEGORIES.includes(row.category) ||
      !Number.isSafeInteger(row.at) || typeof row.id !== 'string' || !row.id ||
      typeof row.model !== 'string' || typeof row.purpose !== 'string' ||
      ![row.provider, row.session, row.account, row.snapshot].every(v => v === null || typeof v === 'string') ||
      (tokens && ![tokens.cacheMiss, tokens.cacheHit, tokens.cacheWrite, tokens.output, tokens.reasoning]
        .every(n => Number.isSafeInteger(n) && n >= 0))) throw new Error('USAGE_RETRY_INVALID')
  return row
}

/** Bound to one runtime database. Retries only normalized accounting data, never the model request. */
export class UsageWriter {
  // A pending file may still be the only durable evidence while the final
  // receipt is held in memory. Retire it only after its successor is safe.
  readonly #retry = new Map<string, { row: UsageRow; durable?: UsageRow }>()
  readonly #inFlight = new Set<string>()
  #timer?: ReturnType<typeof setTimeout>
  #delay = 250
  #closed = false

  readonly #db: Db
  readonly #writable: () => boolean
  readonly #warn: (code: string) => void

  readonly #directory: string | null
  #incomplete = false

  get deferred() { return this.#retry.size }
  get incomplete() { return this.#incomplete }

  constructor(db: Db, writable: () => boolean, warn: (code: string) => void, persona = 'main') {
    this.#db = db
    this.#writable = writable
    this.#warn = warn
    this.#directory = retryDirectory(db, persona)
    this.#recover()
    this.#recoverDigest()
  }

  #recoveryRetries = 0
  #paused = false

  get recoveryPaused() { return this.#paused && !this.#closed }

  // Thaw is a lifecycle signal. A prolonged restore must not leave a timer
  // scanning the ledger, or silently abandon recovery after a busy retry.
  resume() {
    if (this.recoveryPaused) this.#recoverDigest()
  }

  #retryRecovery() {
    if (!this.#closed && this.#recoveryRetries < 5) {
      this.#recoveryRetries++
      this.#schedule()
    } else {
      this.#recoveryRetries = 0
      this.#failure('USAGE_RECOVERY_INCOMPLETE')
    }
  }

  #recoverDigest() {
    if (this.#retry.size) return
    try {
      if (!this.#writable()) {
        this.#paused = true
        this.#recoveryRetries = 0
        return
      }
      this.#paused = false
      if (this.#db.inTransaction) return this.#retryRecovery()
      this.#withoutBusyWait(() => recoverDigestDispatches(this.#db))
      this.#recoveryRetries = 0
    } catch (error) {
      // The receipt may already be durable with no deferred writes. Share the
      // writer timer, but bound lock retries and never resubmit a model call.
      const cause = error as { code?: string; errcode?: number; message?: string }
      const busy = cause?.errcode === 5 || cause?.errcode === 6 ||
        /SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked/i.test(cause?.code ?? '') ||
        /SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked/i.test(cause?.message ?? '')
      if (busy) return this.#retryRecovery()
      this.#recoveryRetries = 0
      this.#failure('USAGE_RECOVERY_INCOMPLETE')
    }
  }

  #failure(code: string) {
    this.#incomplete = true
    this.#warn(code)
  }

  #recover() {
    const dir = this.#directory
    if (!dir || !existsSync(dir)) return
    try {
      if (!lstatSync(dir).isDirectory()) throw new Error()
      // A final receipt can coexist with the pending file after a crash.
      // Resolve these before writing: retention may immediately prune an old
      // settlement, allowing a later pending insert to resurrect that call.
      const receipts = new Map<string, UsageRow>()
      for (const name of readdirSync(dir)) {
        const published = /^([a-f0-9]{64}\.json)(?:\.[a-f0-9-]{36}\.tmp)?$/u.exec(name)?.[1]
        if (!published) {
          if (name.endsWith('.tmp')) this.#failure('USAGE_RECOVERY_INCOMPLETE')
          continue
        }
        const path = join(dir, name)
        try {
          // A crash between fsync and rename leaves complete bytes under
          // the staging name. Validate the digest before publishing them.
          const row = loadReceipt(path, published)
          if (name !== published) renameSync(path, join(dir, published))
          const key = receiptKey(row)
          const previous = receipts.get(key)
          if (previous && receiptName(previous) === published) continue
          if (previous && strength(previous) >= strength(row)) {
            this.#remove(row)
            continue
          }
          if (previous) this.#remove(previous)
          receipts.set(key, row)
        } catch { this.#failure('USAGE_RETRY_INVALID') }
      }
      for (const row of receipts.values()) this.#submit(row, true)
    } catch { this.#failure('USAGE_RECOVERY_INCOMPLETE') }
  }

  #persist(row: UsageRow) {
    const dir = this.#directory
    if (!dir) return false
    const destination = join(dir, receiptName(row))
    const staging = destination + '.' + randomUUID() + '.tmp'
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!lstatSync(dir).isDirectory()) return false
      writeFileSync(staging, JSON.stringify(row), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(staging, destination)
      return true
    } catch {
      try { rmSync(staging, { force: true }) } catch { /* not published */ }
      return false
    }
  }

  #remove(row: UsageRow) {
    if (!this.#directory) return
    try { rmSync(join(this.#directory, receiptName(row)), { force: true }) }
    catch { this.#failure('USAGE_RETRY_CLEANUP_FAILED') }
  }

  begin(receipt: Omit<SelfUsageReceipt, 'usage'>) {
    if (this.#closed) return
    const pending = prepareRow({ ...receipt, usage: null }, DEFAULT_PRICE_TABLE, true)
    this.#inFlight.add(receiptKey(pending))
    this.#submit(pending)
  }

  record(receipt: SelfUsageReceipt, table = DEFAULT_PRICE_TABLE) {
    const row = prepareRow(receipt, table)
    const started = this.#inFlight.delete(receiptKey(row))
    if (this.#closed) {
      // The DB may already be closed. Persist only attempts started in
      // this runtime, under the namespace pinned before shutdown.
      if (started && !this.#persist(row)) this.#failure('USAGE_DURABILITY_UNAVAILABLE')
      return
    }
    this.#submit(row)
  }

  #submit(row: UsageRow, recovering = false) {
    if (this.#closed) return
    const key = receiptKey(row)
    const existing = this.#retry.get(key)
    if (existing && strength(existing.row) >= strength(row)) return
    // If pending was deferred, publish its replacement before deleting
    // the pending file, even when the database lock has just cleared.
    const published = recovering || (!!existing && this.#persist(row))
    if (this.#save(row)) {
      if (existing?.durable) this.#remove(existing.durable)
      if (published) this.#remove(row)
      this.#retry.delete(key)
      return
    }
    const stored = published || (!existing && this.#persist(row))
    if (!stored) this.#failure('USAGE_DURABILITY_UNAVAILABLE')
    else if (existing?.durable) this.#remove(existing.durable)
    if (!existing && this.#retry.size >= MAX_ENTRIES) {
      this.#failure('USAGE_RETRY_LIMIT')
      return
    }
    this.#retry.set(key, { row, durable: stored ? row : existing?.durable })
    this.#schedule()
    if (!existing) this.#warn('USAGE_WRITE_DEFERRED')
  }

  #withoutBusyWait(run: () => void) {
    const db = this.#db
    const timeout = db.get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout
    if (timeout === undefined || !Number.isSafeInteger(timeout) || timeout < 0) throw new Error('USAGE_BUSY_TIMEOUT')
    db.exec('PRAGMA busy_timeout = 0')
    try { run() }
    finally { db.exec(`PRAGMA busy_timeout = ${timeout}`) }
  }

  #save(row: UsageRow): boolean {
    try {
      if (!this.#writable() || this.#db.inTransaction) return false
      this.#withoutBusyWait(() => saveRow(this.#db, row))
      return true
    } catch { return false }
  }

  #schedule() {
    if (this.#timer || this.#closed || (!this.#retry.size && !this.#recoveryRetries)) return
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
    for (const [id, entry] of this.#retry) {
      if (remaining-- <= 0) break
      this.#retry.delete(id)
      if (!this.#save(entry.row)) {
        this.#retry.set(id, entry)
        break
      }
      if (entry.durable) this.#remove(entry.durable)
    }

    // SQLite can stay locked after disk access returns. Already published
    // receipts must not consume the retry budget for volatile settlements.
    let writes = limit
    for (const entry of this.#retry.values()) {
      if (writes <= 0) break
      if (entry.durable === entry.row) continue
      writes--
      if (!this.#persist(entry.row)) continue
      if (entry.durable) this.#remove(entry.durable)
      entry.durable = entry.row
    }
    if (limit > 0 && !this.#retry.size) this.#recoverDigest()
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    clearTimeout(this.#timer)
    this.flush()
    if (this.#recoveryRetries) this.#failure('USAGE_RECOVERY_INCOMPLETE')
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
      'SELECT count(*) AS count, min(started_at) AS earliest FROM self_usage_calls WHERE price_snapshot IS NOT ?', [PENDING_RECEIPT]),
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
  let unverifiedZeros = 0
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
    if (cacheMiss === null) {
      category.unavailable++
      if (row.price === UNVERIFIED_ZERO) unverifiedZeros++
      continue
    }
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
  return { samples, unavailable, unpriced, unverifiedZeros, unconfirmedDispatches, pendingReceipts, legacyCachedCalls, categories, outstanding, choices, retention,
    pricedTotals: [...currencies].map(([currency, value]) => ({ currency, ...value })) }
}

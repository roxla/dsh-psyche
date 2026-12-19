import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { ActivityBudgetExceededError, loadOrCreateRecallKey, PERSONA_ID, readScheduledWebReceipt, WEB_ACTIVITY_NO_PROGRESS, type Db } from 'dsh-psyche-core'
import { MAX_WAIT_MS, RETRY_INTERVAL_MS, WEB_SCHEDULE_HOUR_MS, webScheduleClock, webScheduleTiming,
  type ScheduleClock, type ScheduleState, type WebScheduleView } from './web-activity-schedule.js'

import { readPersonalIntention } from './intention-context.js'

const CLAIM_MS = 60_000
const UNAVAILABLE = 'ECOSYSTEM_ACTIVITY_RESUME_UNAVAILABLE'
const UNKNOWN = 'ECOSYSTEM_ACTIVITY_UNKNOWN'
type Target = { intentionId: string; intentionRevision: number; url: string; goal: string }
type Consent = Target & { owner: string; identity: string; providerVersion: string; dueAt: number; repeatCount: number; repeatHours: number }
type Row = { id: string; consent: string; version: number; occurrence: number; dueAt: number; wakeAt: number;
  state: ScheduleState; reason: string | null }
type Provider = { id: string; instanceId: string; revision: number; version: string }
type Authority = { owner: string | null; identity: string; dataDir: string; db: Db }
type PrepareRun = Consent & { provider: Provider; occurrence: { seriesId: string; index: number };
  signal: AbortSignal; current(): boolean }
type Options = {
  authority(): Authority | null
  enabled(): boolean
  provider(): Provider | null
  blocked(): string | null
  run(task: PrepareRun): Promise<unknown>
  warn?(): void
}
const pending = (state: ScheduleState) => state === 'scheduled' || state === 'waiting' || state === 'running'
const read = (db: Db) => db.get<Row>(`SELECT schedule_id AS id, consent, version, occurrence, due_at AS dueAt,
  wake_at AS wakeAt, state, reason FROM web_activity_schedule WHERE slot=1`) ?? null

function consentKey(dataDir: string) {
  const { key } = loadOrCreateRecallKey(dataDir)
  return createHmac('sha256', key).update('psyche:web-schedule:consent:v1').digest()
}

function seal(dataDir: string, id: string, consent: Consent): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', consentKey(dataDir), iv)
  cipher.setAAD(Buffer.from(id))
  return Buffer.concat([iv, cipher.update(JSON.stringify(consent), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url')
}

function unseal(dataDir: string, row: Row): Consent | null {
  try {
    const bytes = Buffer.from(row.consent, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', consentKey(dataDir), bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(row.id))
    decipher.setAuthTag(bytes.subarray(-16))
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')) as Consent
  } catch { return null }
}

function update(db: Db, row: Row, change: Partial<Pick<Row, 'state' | 'reason' | 'occurrence' | 'dueAt' | 'wakeAt'>>): Row | null {
  const next = { ...row, ...change, version: row.version + 1 }
  const result = db.run(`UPDATE web_activity_schedule SET version=?, state=?, reason=?, occurrence=?, due_at=?, wake_at=?
    WHERE slot=1 AND schedule_id=? AND version=?`,
    [next.version, next.state, next.reason, next.occurrence, next.dueAt, next.wakeAt, row.id, row.version])
  return result.changes === 1 ? next : null
}

/** Requests survive a restart only under an authenticated consent issued for this local data directory. */
export class DurableWebSchedule {
  #closed = false
  #timer: (() => void) | null = null
  #active: { id: string; controller: AbortController; work: Promise<void> } | null = null
  #options: Options
  #clock: ScheduleClock

  constructor(options: Options, clock = webScheduleClock) {
    this.#options = options
    this.#clock = clock
  }

  #consent(authority: Authority, row: Row): Consent | null {
    const consent = unseal(authority.dataDir, row)
    return consent?.owner === authority.owner && consent.identity === authority.identity ? consent : null
  }

  recheckIntention(): void {
    const scope = this.#options.authority()
    if (!scope || this.#closed) return
    const row = read(scope.db)
    if (!row || (row.state !== 'scheduled' && row.state !== 'waiting')) return
    const consent = this.#consent(scope, row)
    if (!consent || readPersonalIntention(scope.db, { now: this.#clock.now(), personaId: PERSONA_ID,
      target: { intentionId: consent.intentionId, revision: consent.intentionRevision } })) return
    if (this.#receipt(scope.db, row, consent)) return
    update(scope.db, row, { state: 'cancelled', reason: 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED' })
  }

  get hasPending(): boolean {
    const scope = this.#options.authority()
    const row = scope && read(scope.db)
    return Boolean(row && pending(row.state))
  }

  get pendingState() {
    const scope = this.#options.authority()
    const row = scope && read(scope.db)
    if (!scope || !row || !this.#options.enabled() || !this.#consent(scope, row)) return null
    return row.state === 'scheduled' || row.state === 'waiting' || row.state === 'running' ? row.state : null
  }

  view(owner: string): WebScheduleView | null {
    const scope = this.#options.authority()
    const row = scope?.owner === owner ? read(scope.db) : null
    const consent = scope && row && this.#consent(scope, row)
    if (!row || !consent) return null
    return { id: row.id, dueAt: row.dueAt, state: row.state, reason: row.reason, durable: true,
      ...(consent.repeatCount > 1 ? { occurrence: row.occurrence, repeatCount: consent.repeatCount, repeatHours: consent.repeatHours } : {}) }
  }

  schedule(owner: string, target: Target, provider: Provider, delay: unknown, repeat?: unknown, repeatHours?: unknown): WebScheduleView {
    const timing = webScheduleTiming(this.#clock.now(), delay, repeat, repeatHours)
    const scope = this.#options.authority()
    if (this.#closed || !this.#options.enabled() || scope?.owner !== owner) throw new Error(UNAVAILABLE)
    const id = randomUUID()
    const consent: Consent = { ...target, ...timing, owner, identity: scope.identity, providerVersion: provider.version }
    const sealed = seal(scope.dataDir, id, consent)
    scope.db.transaction(() => {
      const old = read(scope.db)
      if (old && pending(old.state) && this.#consent(scope, old)) throw new Error('ECOSYSTEM_ACTIVITY_BUSY')
      scope.db.run(`INSERT INTO web_activity_schedule(slot,schedule_id,consent,version,occurrence,due_at,wake_at,state)
        VALUES(1,?,?,1,1,?,?,'scheduled') ON CONFLICT(slot) DO UPDATE SET schedule_id=excluded.schedule_id,
        consent=excluded.consent,version=1,occurrence=1,due_at=excluded.due_at,wake_at=excluded.wake_at,state='scheduled',reason=NULL`,
      [id, sealed, timing.dueAt, timing.dueAt])
    }, { important: true })
    this.wake()
    return { id, dueAt: timing.dueAt, state: 'scheduled', reason: null, durable: true,
      ...(timing.repeatCount > 1 ? { occurrence: 1, repeatCount: timing.repeatCount, repeatHours: timing.repeatHours } : {}) }
  }

  cancel(owner: string, id?: unknown): boolean {
    const scope = this.#options.authority()
    if (!scope || scope.owner !== owner) return false
    const cancelled = scope.db.transaction(() => {
      const row = read(scope.db)
      if (!row || !pending(row.state) || (id !== undefined && row.id !== id)) return null
      const consent = this.#consent(scope, row)
      if (!consent) return null
      const receipt = this.#receipt(scope.db, row, consent)
      const unsettled = receipt?.status === 'dispatched' || receipt?.status === 'unknown'
      return update(scope.db, row, { state: unsettled ? 'unknown' : 'cancelled', reason: unsettled ? UNKNOWN : null })
    }, { important: true })
    if (cancelled && this.#active?.id === cancelled.id) this.#active.controller.abort()
    if (cancelled) this.wake()
    return cancelled !== null
  }

  wake(): void {
    this.#arm(this.#clock.now())
  }

  async dispose(): Promise<void> {
    this.#closed = true
    this.#timer?.()
    this.#active?.controller.abort()
    await this.#active?.work
  }

  #arm(at: number): void {
    this.#timer?.()
    this.#timer = null
    if (this.#closed) return
    this.#timer = this.#clock.after(Math.max(1, at - this.#clock.now()), () => {
      this.#timer = null
      try { this.#step() } catch {
        this.#options.warn?.()
        this.#arm(this.#clock.now() + RETRY_INTERVAL_MS)
      }
    })
  }

  #receipt(db: Db, row: Row, consent: Consent, occurrence = row.occurrence) {
    return readScheduledWebReceipt(db, { ...consent, personaId: PERSONA_ID, now: this.#clock.now(),
      occurrence: { seriesId: row.id, index: occurrence } })
  }

  #step(): void {
    if (this.#closed || this.#active) return
    this.recheckIntention()
    const scope = this.#options.authority()
    const row = scope && read(scope.db)
    if (!scope || !row || !pending(row.state)) return
    const consent = this.#consent(scope, row)
    if (!consent || !this.#options.enabled() || row.occurrence > consent.repeatCount || row.dueAt < consent.dueAt ||
        row.dueAt > consent.dueAt + (consent.repeatCount - 1) * (consent.repeatHours * WEB_SCHEDULE_HOUR_MS + MAX_WAIT_MS + CLAIM_MS)) {
      update(scope.db, row, { state: 'cancelled', reason: UNAVAILABLE })
      return
    }
    const now = this.#clock.now()
    if (now < row.wakeAt) { this.#arm(row.wakeAt); return }
    const prior = row.occurrence > 1 ? this.#receipt(scope.db, row, consent, row.occurrence - 1) : null
    const expectedDueAt = row.occurrence === 1 ? consent.dueAt
      : prior?.status === 'succeeded' && prior.finishedAt !== null ? prior.finishedAt + consent.repeatHours * WEB_SCHEDULE_HOUR_MS : null
    if (row.dueAt !== expectedDueAt) {
      update(scope.db, row, { state: 'cancelled', reason: UNAVAILABLE })
      return
    }
    const receipt = this.#receipt(scope.db, row, consent)
    if (receipt?.status === 'dispatched') { this.#arm(receipt.deadline); return }
    if (receipt?.status === 'unknown') {
      update(scope.db, row, { state: 'unknown', reason: UNKNOWN })
      return
    }
    if (receipt?.status === 'succeeded' && receipt.finishedAt !== null) {
      this.#succeeded(scope.db, row, consent, receipt.finishedAt)
      return
    }
    if (now > row.dueAt + MAX_WAIT_MS) {
      update(scope.db, row, { state: 'skipped', reason: row.reason })
      return
    }
    const provider = this.#options.provider()
    const blocked = this.#options.blocked()
    if (blocked || !provider) { this.#defer(scope.db, row, blocked ?? 'ECOSYSTEM_ACTIVITY_PROVIDER_WAIT'); return }
    if (provider.version !== consent.providerVersion) {
      update(scope.db, row, { state: 'cancelled', reason: UNAVAILABLE })
      return
    }
    const claim = scope.db.transaction(() => update(scope.db, row, { state: 'running', reason: null, wakeAt: now + CLAIM_MS }),
      { important: true })
    if (!claim) { this.wake(); return }
    const controller = new AbortController()
    const current = () => {
      if (this.#closed || controller.signal.aborted || !this.#options.enabled()) return false
      const live = this.#options.authority()
      const activeProvider = this.#options.provider()
      if (live?.db !== scope.db || live.owner !== consent.owner || live.identity !== consent.identity ||
          activeProvider?.instanceId !== provider.instanceId || activeProvider.revision !== provider.revision) return false
      const latest = read(scope.db)
      return latest?.id === claim.id && latest.version === claim.version && latest.wakeAt > this.#clock.now() &&
        this.#consent(live, latest) !== null
    }
    const work = Promise.resolve().then(() => this.#options.run({ ...consent, provider, current, signal: controller.signal,
      occurrence: { seriesId: row.id, index: row.occurrence } }))
      .then(() => undefined, error => error)
      .then(error => this.#settle(scope.db, claim, consent, error))
      .catch(() => this.#options.warn?.())
      .finally(() => { this.#active = null; this.wake() })
    this.#active = { id: row.id, controller, work }
  }

  #settle(db: Db, row: Row, consent: Consent, error: unknown): void {
    const receipt = this.#receipt(db, row, consent)
    if (receipt?.status === 'succeeded' && receipt.finishedAt !== null) {
      this.#succeeded(db, row, consent, receipt.finishedAt)
      return
    }
    const code = error instanceof Error ? error.message : ''
    if (receipt || code === UNKNOWN) {
      update(db, row, { state: 'unknown', reason: UNKNOWN })
    } else if (this.#closed) {
      update(db, row, { state: 'scheduled', wakeAt: Math.max(row.dueAt, this.#clock.now()) })
    } else if (code === WEB_ACTIVITY_NO_PROGRESS) {
      update(db, row, { state: 'skipped', reason: code })
    } else if (code === 'ECOSYSTEM_ACTIVITY_BUSY' || code === 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY') {
      this.#defer(db, row, code)
    } else if (error instanceof ActivityBudgetExceededError && error.limit === 'concurrency') {
      this.#defer(db, row, 'ECOSYSTEM_ACTIVITY_CONCURRENCY')
    } else {
      update(db, row, { state: 'failed', reason: /^ECOSYSTEM_(?:UNIFIED_)?ACTIVITY_[A-Z_]+$/u.test(code) ? code : UNAVAILABLE })
    }
  }

  #defer(db: Db, row: Row, reason: string): void {
    const now = this.#clock.now()
    const end = row.dueAt + MAX_WAIT_MS
    if (now >= end) { update(db, row, { state: 'skipped', reason }); return }
    const next = Math.min(end, now + RETRY_INTERVAL_MS)
    update(db, row, { state: 'waiting', wakeAt: next, reason })
    this.#arm(next)
  }

  #succeeded(db: Db, row: Row, consent: Consent, finishedAt: number): void {
    if (row.occurrence === consent.repeatCount) { update(db, row, { state: 'completed', reason: null }); return }
    const dueAt = finishedAt + consent.repeatHours * WEB_SCHEDULE_HOUR_MS
    update(db, row, { state: 'scheduled', occurrence: row.occurrence + 1, dueAt, wakeAt: dueAt, reason: null })
    this.#arm(dueAt)
  }
}

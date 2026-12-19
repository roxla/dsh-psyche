import { randomUUID } from 'node:crypto'
import { ActivityBudgetExceededError, WEB_ACTIVITY_NO_PROGRESS } from 'dsh-psyche-core'

export interface ScheduleClock {
  now(): number
  after(ms: number, wake: () => void): () => void
}

export type PendingActivityState = 'scheduled' | 'waiting' | 'running'
export type ScheduleState = PendingActivityState | 'completed' | 'cancelled' | 'skipped' | 'unknown' | 'failed'
export interface WebScheduleView {
  id: string; dueAt: number; state: ScheduleState; reason: string | null
  occurrence?: number; repeatCount?: number; repeatHours?: number; durable?: boolean
}
interface ScheduledActivity {
  id: string
  dueAt: number
  repeatCount: number
  repeatHours: number
  occurrence: number
  owner: AbortSignal
  stop: AbortController
  state: ScheduleState
  reason: string | null
  cancelTimer: (() => void) | null
  detach(): void
  intentionCurrent?(): boolean
  blocked(): string | null
  run(stop: AbortSignal, occurrence: { seriesId: string; index: number }): Promise<unknown>
}

export const RETRY_INTERVAL_MS = 15_000
export const MAX_WAIT_MS = 15 * 60_000
export const WEB_SCHEDULE_HOUR_MS = 60 * 60_000
export const webScheduleClock: ScheduleClock = { now: Date.now, after(ms, wake) {
  const timer = setTimeout(wake, ms)
  timer.unref()
  return () => clearTimeout(timer)
} }

export function webScheduleTiming(now: number, delayMinutes: unknown, repeat: unknown = 1, repeatHours: unknown = 24) {
  if (typeof delayMinutes !== 'number' || !Number.isInteger(delayMinutes) || delayMinutes < 1 || delayMinutes > 1440 ||
      typeof repeat !== 'number' || !Number.isInteger(repeat) || repeat < 1 || repeat > 4 ||
      (repeatHours !== 1 && repeatHours !== 6 && repeatHours !== 24)) {
    throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  }
  return { dueAt: now + delayMinutes * 60_000, repeatCount: repeat, repeatHours }
}

/** One deferred web activity per runtime, scoped to an explicit Owner permission generation. */
export class WebActivitySchedule {
  #job: ScheduledActivity | null = null
  #work: Promise<void> | null = null
  #closed = false
  readonly #clock: ScheduleClock

  constructor(scheduleClock = webScheduleClock) { this.#clock = scheduleClock }

  get pendingState(): PendingActivityState | null {
    const job = this.#job
    if (!job || job.owner.aborted || job.stop.signal.aborted) return null
    return job.state === 'scheduled' || job.state === 'waiting' || job.state === 'running' ? job.state : null
  }

  view(owner: AbortSignal): WebScheduleView | null {
    const job = this.#job
    return job && job.owner === owner && !owner.aborted
      ? { id: job.id, dueAt: job.dueAt, state: job.state, reason: job.reason,
        ...(job.repeatCount > 1 ? { occurrence: job.occurrence, repeatCount: job.repeatCount, repeatHours: job.repeatHours } : {}) } : null
  }

  recheckIntention(): void {
    const job = this.#job
    if (!job || !job.cancelTimer || !job.intentionCurrent || job.intentionCurrent()) return
    this.#finish(job, 'cancelled', 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
  }

  schedule(owner: AbortSignal, delayMinutes: unknown, tasks: Pick<ScheduledActivity, 'run' | 'blocked' | 'intentionCurrent'>, repeat?: unknown, repeatHours?: unknown) {
    const timing = webScheduleTiming(this.#clock.now(), delayMinutes, repeat, repeatHours)
    if (owner.aborted) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    if (this.#closed) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
    if (this.#work || this.#job?.cancelTimer) throw new Error('ECOSYSTEM_ACTIVITY_BUSY')
    const stop = new AbortController()
    const job: ScheduledActivity = { ...tasks, ...timing, id: randomUUID(),
      occurrence: 1, owner, stop, state: 'scheduled', reason: null, cancelTimer: null,
      detach: () => owner.removeEventListener('abort', revoke) }
    const revoke = () => this.#cancel(job)
    this.#job = job
    owner.addEventListener('abort', revoke, { once: true })
    this.#arm(job, job.dueAt)
    return this.view(owner)
  }

  cancel(owner: AbortSignal, id: unknown): boolean {
    const job = this.#job
    if (!job || job.owner !== owner || owner.aborted || job.id !== id) return false
    return this.#cancel(job)
  }

  async dispose(): Promise<void> {
    this.#closed = true
    if (this.#job) this.#cancel(this.#job)
    await this.#work
    this.#job = null
  }

  #cancel(job: ScheduledActivity): boolean {
    if (job.stop.signal.aborted || (!job.cancelTimer && job.state !== 'running')) return false
    job.stop.abort()
    if (job.cancelTimer) this.#finish(job, 'cancelled')
    return true
  }

  #arm(job: ScheduledActivity, at: number): void {
    job.cancelTimer = this.#clock.after(Math.max(1, at - this.#clock.now()), () => {
      job.cancelTimer = null
      if (this.#job !== job || job.owner.aborted || job.stop.signal.aborted) return
      const now = this.#clock.now()
      if (now < at) { this.#arm(job, at); return }
      if (now > job.dueAt + MAX_WAIT_MS) { this.#finish(job, 'skipped', job.reason); return }
      let reason: string | null
      try {
        if (job.intentionCurrent && !job.intentionCurrent()) {
          this.#finish(job, 'cancelled', 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
          return
        }
        reason = job.blocked()
      } catch { this.#finish(job, 'failed', 'ECOSYSTEM_ACTIVITY_UNAVAILABLE'); return }
      if (reason) { this.#defer(job, reason); return }
      job.state = 'running'
      job.reason = null
      this.#work = Promise.resolve().then(() => {
        job.stop.signal.throwIfAborted()
        return job.run(job.stop.signal, { seriesId: job.id, index: job.occurrence })
      }).then(() => {
        if (job.occurrence === job.repeatCount) {
          this.#finish(job, 'completed')
          return
        }
        if (job.stop.signal.aborted || job.owner.aborted || this.#closed) {
          this.#finish(job, 'cancelled')
          return
        }
        job.occurrence++
        job.dueAt = this.#clock.now() + job.repeatHours * WEB_SCHEDULE_HOUR_MS
        job.state = 'scheduled'
        this.#arm(job, job.dueAt)
      }, error => {
        const code = error instanceof Error ? error.message : ''
        if (code === 'ECOSYSTEM_ACTIVITY_UNKNOWN') this.#finish(job, 'unknown', code)
        else if (job.stop.signal.aborted || job.owner.aborted) this.#finish(job, 'cancelled')
        else if (code === WEB_ACTIVITY_NO_PROGRESS) this.#finish(job, 'skipped', code)
        else if (code === 'ECOSYSTEM_ACTIVITY_BUSY' || code === 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY') this.#defer(job, code)
        else if (error instanceof ActivityBudgetExceededError && error.limit === 'concurrency') this.#defer(job, 'ECOSYSTEM_ACTIVITY_CONCURRENCY')
        else this.#finish(job, 'failed', code === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET' || /^ECOSYSTEM_ACTIVITY_[A-Z_]+$/u.test(code)
          ? code : 'ECOSYSTEM_ACTIVITY_UNAVAILABLE')
      }).finally(() => { this.#work = null })
    })
  }

  #defer(job: ScheduledActivity, reason: string): void {
    const now = this.#clock.now()
    const end = job.dueAt + MAX_WAIT_MS
    if (now >= end) { this.#finish(job, 'skipped', reason); return }
    job.state = 'waiting'
    job.reason = reason
    this.#arm(job, Math.min(end, now + RETRY_INTERVAL_MS))
  }

  #finish(job: ScheduledActivity, state: ScheduleState, reason: string | null = null): void {
    job.cancelTimer?.()
    job.cancelTimer = null
    job.detach()
    job.state = state
    job.reason = reason
  }
}

import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { WebActivitySchedule } from '../dist/lib/web-activity-schedule.js'
import { ActivityBudgetExceededError, WEB_ACTIVITY_NO_PROGRESS } from 'dsh-psyche-core'

let now = Date.now()
const pending = new Map()
const schedule = new WebActivitySchedule({ now: () => now, after(ms, wake) {
  const id = Symbol()
  pending.set(id, { at: now + ms, wake })
  return () => pending.delete(id)
} })
const advance = async ms => {
  now += ms
  for (const [id, timer] of [...pending]) {
    if (timer.at > now) continue
    pending.delete(id)
    timer.wake()
  }
  await setImmediate()
}
const owner = new AbortController()
const other = new AbortController()
let blocked = 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY'
let executions = 0
let dispatched
const task = { blocked: () => blocked, run: async (_stop, occurrence) => { executions++; dispatched = occurrence } }

assert.throws(() => schedule.schedule(owner.signal, 0, task), /ECOSYSTEM_ACTIVITY_INVALID/u)
let currentIntention = true
schedule.schedule(owner.signal, 1, { ...task, intentionCurrent: () => currentIntention })
schedule.recheckIntention()
assert.equal(schedule.pendingState, 'scheduled')
currentIntention = false
schedule.recheckIntention()
assert.equal(schedule.pendingState, null)
assert.equal(schedule.view(owner.signal).reason, 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
assert.equal(pending.size, 0)
const job = schedule.schedule(owner.signal, 1, task)
assert.equal(job.state, 'scheduled')
assert.equal(schedule.pendingState, 'scheduled')
assert.equal(schedule.view(other.signal), null)
assert.equal(schedule.cancel(other.signal, job.id), false)
assert.throws(() => schedule.schedule(owner.signal, 1, task), /ECOSYSTEM_ACTIVITY_BUSY/u)
await advance(59_999)
assert.equal(executions, 0)
await advance(1)
assert.equal(schedule.view(owner.signal).state, 'waiting')
assert.equal(schedule.pendingState, 'waiting')
blocked = null
await advance(15_000)
assert.equal(executions, 1)
assert.deepEqual(dispatched, { seriesId: job.id, index: 1 }, 'a single appointment also gets an exact dispatch identity')
assert.equal(schedule.view(owner.signal).state, 'completed')
assert.equal(schedule.pendingState, null)

const cancel = schedule.schedule(owner.signal, 1, task)
assert.equal(schedule.cancel(owner.signal, cancel.id), true)
await advance(60_000)
assert.equal(schedule.view(owner.signal).state, 'cancelled')
assert.equal(executions, 1)

const cycle = 24 * 60 * 60_000
const occurrences = []
const series = schedule.schedule(owner.signal, 1, { blocked: () => null, async run(_stop, occurrence) {
  occurrences.push(occurrence)
  if (occurrence.index === 2) throw new Error('ECOSYSTEM_ACTIVITY_UNKNOWN')
} }, 3)
assert.equal(series.repeatCount, 3)
await advance(60_000)
assert.equal(schedule.view(owner.signal).occurrence, 2)
assert.equal(schedule.view(owner.signal).dueAt, now + cycle)
await advance(cycle)
assert.deepEqual(occurrences, [{ seriesId: series.id, index: 1 }, { seriesId: series.id, index: 2 }])
assert.equal(schedule.view(owner.signal).state, 'unknown')
await advance(cycle)
assert.equal(occurrences.length, 2)
assert.throws(() => schedule.schedule(owner.signal, 1, task, 5), /ECOSYSTEM_ACTIVITY_INVALID/u)

blocked = null
let budgetAttempts = 0
schedule.schedule(owner.signal, 1, { blocked: task.blocked, async run() {
  if (++budgetAttempts === 1) throw new ActivityBudgetExceededError('concurrency')
} })
await advance(60_000)
assert.equal(schedule.view(owner.signal).state, 'waiting')
assert.equal(schedule.view(owner.signal).reason, 'ECOSYSTEM_ACTIVITY_CONCURRENCY')
await advance(15_000)
assert.equal(schedule.view(owner.signal).state, 'completed')
assert.equal(budgetAttempts, 2)
schedule.schedule(owner.signal, 1, { blocked: task.blocked, async run() { throw new ActivityBudgetExceededError('daily') } })
await advance(60_000)
assert.equal(schedule.view(owner.signal).state, 'failed')
assert.equal(pending.size, 0)

schedule.schedule(owner.signal, 1, { blocked: task.blocked, async run() { throw new Error(WEB_ACTIVITY_NO_PROGRESS) } })
await advance(60_000)
assert.equal(schedule.view(owner.signal).state, 'skipped')
assert.equal(schedule.view(owner.signal).reason, WEB_ACTIVITY_NO_PROGRESS)
assert.equal(pending.size, 0)

blocked = 'ECOSYSTEM_ACTIVITY_BUSY'
schedule.schedule(owner.signal, 1, task)
await advance(60_000)
await advance(15 * 60_000)
assert.equal(schedule.view(owner.signal).state, 'skipped')
assert.equal(schedule.view(owner.signal).reason, blocked)
assert.equal(executions, 1)

blocked = null
const started = Promise.withResolvers()
const receipt = Promise.withResolvers()
const cancelledAfterDispatch = schedule.schedule(owner.signal, 1, { blocked: task.blocked, async run(stop) {
  executions++
  started.resolve(stop)
  await receipt.promise
} })
await advance(60_000)
const stop = await started.promise
assert.equal(schedule.pendingState, 'running')
assert.equal(schedule.cancel(owner.signal, cancelledAfterDispatch.id), true)
assert.equal(stop.aborted, true)
assert.equal(schedule.pendingState, null)
receipt.reject(new Error('ECOSYSTEM_ACTIVITY_UNKNOWN'))
await advance(0)
assert.equal(schedule.view(owner.signal).state, 'unknown')

schedule.schedule(owner.signal, 1, task)
owner.abort()
await advance(60_000)
assert.equal(schedule.view(owner.signal), null)
assert.equal(executions, 2)
schedule.schedule(other.signal, 1, task)
await schedule.dispose()
await advance(60_000)
assert.equal(pending.size, 0)
assert.equal(executions, 2)
assert.throws(() => schedule.schedule(other.signal, 1, task), /ECOSYSTEM_ACTIVITY_UNAVAILABLE/u)
console.log('Web schedule development PASS: scope, timing, foreground, cancellation, unknown and shutdown')

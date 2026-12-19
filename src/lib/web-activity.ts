import { randomUUID } from 'node:crypto'
import { activityReadingPolicyUse, dispatchWebActivity, endWebActivityUnknown, listIntentions, PERSONA_ID, readActivityReadingPolicy,
  readActivityReadingPolicies, readActivityReadingPolicyReview,
  readActivityReflections, readActivityTrace, readWebActivity, webActivityLimit, webScheduleStalled, WEB_ACTIVITY_NO_PROGRESS,
  type ActivityExecutionMode, type Core, type Db, type WebActivityRun } from 'dsh-psyche-core'
import { dataRecord } from './ecosystem-manifest.js'
import type { EcosystemRuntime } from './ecosystem-runtime.js'
import { importEcosystemWebPage } from './ecosystem-web-intake.js'
import { recurringThemes } from './intention-providers.js'
import { verifiedWebImport } from './web-import-source.js'
import { personalDecisionHistory, readPersonalIntention } from './intention-context.js'

export const WEB_ACTIVITY_PROVIDER = 'roxla.psyche-web'

function isWebActivityProvider(item: ReturnType<EcosystemRuntime['list']>[number]): boolean {
  return item.status === 'active' && item.builtIn && item.component === WEB_ACTIVITY_PROVIDER &&
    item.permissions.includes('capability.public') && item.capabilities.some(capability =>
      capability.apiVersion === 'intake.psyche/v1alpha1' && capability.kind === 'Intake' &&
      capability.available && capability.operations.includes('read-public-page'))
}

export function webActivityAvailability(runtime: EcosystemRuntime, ready: boolean, configuredLimit?: number) {
  const limit = webActivityLimit(configuredLimit)
  return { mode: 'manual' as const, webReading: ready && limit > 0 && runtime.list().some(isWebActivityProvider), limit }
}

/** A new foreground turn cancels the idle signal captured by an in-flight manual activity. */
export class ActivityForeground {
  readonly #busy = new Map<object, { turn: number; seq: number }>()
  #idle = new AbortController()

  get signal(): AbortSignal { return this.#idle.signal }

  singleTurn(session: unknown, turn: number): string | null {
    return this.#busy.size === 1 ? this.turnId(session, turn) : null
  }

  turnId(session: unknown, expectedTurn?: number): string | null {
    const active = session && typeof session === 'object' ? this.#busy.get(session) : undefined
    return active && (expectedTurn === undefined || active.turn === expectedTurn) ? `turn@${active.seq}` : null
  }

  observe(session: unknown, value: unknown): void {
    if (!session || typeof session !== 'object' || !value || typeof value !== 'object') return
    try {
      const event = dataRecord(value)
      if (event.type !== 'turn/start' && event.type !== 'turn/end') return
      const { turn } = dataRecord(event.data)
      if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 1 ||
          typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0) return
      const active = this.#busy.get(session)
      if (active && event.seq <= active.seq) return
      if (event.type === 'turn/start') {
        this.#busy.set(session, { turn, seq: event.seq })
        this.#idle.abort()
      } else if (active?.turn === turn) this.release(session)
    } catch { /* Only actual host turn facts are considered. */ }
  }

  release(session: unknown): void {
    if (session && typeof session === 'object' && this.#busy.delete(session) && this.#busy.size === 0) {
      this.#idle = new AbortController()
    }
  }

  stop(): void {
    this.#idle.abort()
    this.#busy.clear()
  }
}

/** A cancellation applies to the same request lease, even while its public target is being validated. */
export class WebActivityExecution {
  #active: { id: string; controller: AbortController } | null = null

  get requestId(): string | null { return this.#active?.id ?? null }

  async run<T>(requestId: unknown, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#active) throw new Error('ECOSYSTEM_ACTIVITY_BUSY')
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/u.test(requestId))) {
      throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
    }
    const lease = { id: typeof requestId === 'string' ? requestId : randomUUID(), controller: new AbortController() }
    this.#active = lease
    try { return await action(lease.controller.signal) }
    finally { if (this.#active === lease) this.#active = null }
  }

  cancel(requestId: unknown): boolean {
    const active = this.#active
    if (!active || active.id !== requestId) return false
    active.controller.abort()
    return true
  }
}

export function webActivityStatus(core: Core, foreground: ActivityForeground, limit?: number) {
  const now = Date.now()
  const themes = recurringThemes(core.db, PERSONA_ID, new Date(now).toISOString())
  const intentions = listIntentions(core.db, { personaId: PERSONA_ID, statuses: ['internal'], limit: 3 })
    .flatMap(({ intentionId, revision, type, evidenceIds, expiresAt }) => {
      const target = { intentionId, revision }
      const statement = readPersonalIntention(core.db, { personaId: PERSONA_ID, now, target })
      if (!statement) return []
      const theme = type === 'recurring-theme' ? themes.find(row => evidenceIds.includes(row.evidenceIds[0]!)) : null
      const pages = new Set<string>()
      if (theme) {
        for (const sourceId of theme.evidenceIds.slice(1)) {
          if (!evidenceIds.includes(sourceId)) continue
          const imported = verifiedWebImport(core.db, sourceId)
          if (imported?.kind === 'web' && imported.meta.url === imported.url) pages.add(imported.url)
        }
      }
      return [{ ...target, statement, expiresAt, pages: [...pages],
        policy: readActivityReadingPolicy(core.db, { intentionId, provider: WEB_ACTIVITY_PROVIDER }, now) }]
    })
  const topics = themes.map(({ key, revision, decisionId, followed, stopped, statement, count, lastSeenAt, update }) => ({
    key, revision, decisionId, followed, stopped, statement, count, lastSeenAt, update,
  }))
  return { ...readWebActivity(core.db, PERSONA_ID, now, limit), intentions, topics, foregroundBusy: foreground.signal.aborted,
    writesFrozen: core.writesFrozen }
}

function webReflectionViews(db: Db, now: number, includeRevoked = false) {
  const intentionLabel = (intentionId: string, revision: number) =>
    readPersonalIntention(db, { now, personaId: PERSONA_ID, target: { intentionId, revision } })
  const reflections = readActivityReflections(db, now).map(row => {
    const review = row.status === 'ready-for-review' ? readActivityReadingPolicyReview(db, row, now) : null
    const statement = review ? intentionLabel(row.intentionId, review.intentionRevision) : null
    const policy = readActivityReadingPolicy(db, row, now)
    return { ...row, statement, policy: policy && !intentionLabel(row.intentionId, policy.intentionRevision)
      ? { ...policy, state: policy.state === 'revoked' ? 'revoked' as const : 'unavailable' as const, adoptedEvidence: undefined }
      : policy, review: statement ? review : null }
  })
  const policies = readActivityReadingPolicies(db, now, includeRevoked).map(row => {
    const statement = intentionLabel(row.intentionId, row.intentionRevision)
    return statement ? { ...row, statement }
      : { ...row, state: row.state === 'revoked' ? 'revoked' as const : 'unavailable' as const, statement: null, adoptedEvidence: undefined }
  })
  return { reflections, policies }
}

/** Export the current 90-day comparison and recorded preferences as a read-only derived ledger. */
export function webActivityReflectionExport(db: Db, now = Date.now()) {
  return db.transaction(() => {
    const { reflections, policies } = webReflectionViews(db, now, true)
    const base = { version: 1, observedAt: new Date(now).toISOString() }
    const records = [
      ...reflections.map(({ review, policy: _policy, ...row }) => ({
        ...base, kind: 'behavior-reflection', ...row,
        review: review ? { intentionRevision: review.intentionRevision, evidence: review.evidence } : null,
        evidenceWindowDays: 90, sampleDetailLimit: 12,
      })),
      ...policies.map(row => ({ ...base, kind: 'reading-policy', ...row })),
    ]
    return { filename: 'reflection-trace.jsonl', count: records.length,
      content: records.map(row => JSON.stringify(row) + '\n').join('') }
  }, { deferred: true })
}

export function webActivityTrace(core: Core, foreground: ActivityForeground, body: Record<string, unknown>, limit?: number) {
  const range = body.range ?? 7
  const status = body.status ?? 'all'
  const before = body.before
  if ((range !== 'all' && range !== 1 && range !== 7 && range !== 30) ||
      (status !== 'all' && status !== 'dispatched' && status !== 'succeeded' && status !== 'unknown') ||
      (before !== undefined && (typeof before !== 'string' || !/^[a-f0-9-]{36}$/u.test(before)))) {
    throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  }
  const now = Date.now()
  return core.db.transaction(() => {
    const trace = readActivityTrace(core.db, now, { status: status === 'all' ? undefined : status,
      since: range === 'all' ? undefined : now - range * 86_400_000, before })
    const summary = webActivityStatus(core, foreground, limit)
    const { reflections, policies } = webReflectionViews(core.db, now)
    return { ...trace, reflections, policies, activity: { used: summary.used, limit: summary.limit, budgetAvailableAt: summary.budgetAvailableAt,
      decisions: personalDecisionHistory(core.db, now), topics: summary.topics, active: summary.active, foregroundBusy: summary.foregroundBusy, writesFrozen: summary.writesFrozen, intentions: summary.intentions } }
  })
}

interface WebActivityInput {
  participantRevision: unknown
  intentionId: unknown
  intentionRevision: unknown
  url: unknown
  goal: unknown
  overridePolicyId?: unknown
}

function readWebActivityInput(input: WebActivityInput) {
  const { intentionId, intentionRevision, participantRevision, url } = input
  const goal = typeof input.goal === 'string' ? input.goal.trim() : ''
  if (!goal || goal.length > 200 || typeof intentionId !== 'string' || !/^[a-zA-Z0-9_:-]{1,96}$/.test(intentionId) ||
      typeof intentionRevision !== 'number' || !Number.isSafeInteger(intentionRevision) || intentionRevision < 1 ||
      typeof participantRevision !== 'number' || !Number.isSafeInteger(participantRevision) ||
      typeof url !== 'string' || !url || url.length > 2048) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  return { goal, intentionId, intentionRevision, participantRevision, url }
}

function readWebActivityUrl(value: string): URL {
  const url = URL.parse(value)
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.port || url.hash) {
    throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  }
  return url
}

export function prepareDeferredWebActivity(core: Core, runtime: EcosystemRuntime, id: string, instanceId: string,
  input: WebActivityInput, configuredLimit?: number) {
  const task = readWebActivityInput(input)
  const url = readWebActivityUrl(task.url)
  if (core.writesFrozen || !runtime.list().some(item => item.id === id && item.instanceId === instanceId &&
      item.revision === task.participantRevision && isWebActivityProvider(item))) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
  if (webActivityLimit(configuredLimit) === 0) throw new Error('ECOSYSTEM_ACTIVITY_BUDGET')
  if (!readPersonalIntention(core.db, { personaId: PERSONA_ID, now: Date.now(),
    target: { intentionId: task.intentionId, revision: task.intentionRevision } })) {
    throw new Error('ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
  }
  activityReadingPolicyUse(core.db, { intentionId: task.intentionId, intentionRevision: task.intentionRevision, provider: WEB_ACTIVITY_PROVIDER },
    Date.now(), 'scheduled', input.overridePolicyId)
  return { goal: task.goal, intentionId: task.intentionId, intentionRevision: task.intentionRevision, url: url.href }
}

export function currentWebActivityProvider(runtime: EcosystemRuntime) {
  const item = runtime.list().find(isWebActivityProvider)
  return item?.instanceId ? { id: item.id, instanceId: item.instanceId, revision: item.revision, version: item.version } : null
}

export async function runWebActivity(options: WebActivityInput & {
  core: Core; runtime: EcosystemRuntime; foreground: ActivityForeground; current(): boolean
  id: string; instanceId: string; limit?: number; validateTarget?: Parameters<typeof importEcosystemWebPage>[0]['validateTarget']
  executionMode?: ActivityExecutionMode
  occurrence?: { seriesId: string; index: number }
  stop?: AbortSignal
}) {
  const { core, runtime, id, instanceId } = options
  const { goal, participantRevision, intentionId, intentionRevision, url } = readWebActivityInput(options)
  const target = readWebActivityUrl(url)
  const foreground = options.foreground.signal
  const signal = options.stop ? AbortSignal.any([foreground, options.stop]) : foreground
  const currentProvider = () => runtime.list().find(item => item.id === id && item.instanceId === instanceId &&
    item.revision === participantRevision && isWebActivityProvider(item))
  const authorize = (): void => {
    if (options.stop?.aborted) throw new Error('ECOSYSTEM_ACTIVITY_CANCELLED')
    if (foreground.aborted) throw new Error('ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY')
    if (!options.current() || core.writesFrozen || !currentProvider()) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
    if (!readPersonalIntention(core.db, { personaId: PERSONA_ID, now: Date.now(), target: { intentionId, revision: intentionRevision } })) {
      throw new Error('ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
    }
  }

  authorize()
  const mode = options.executionMode ?? 'immediate'
  const policy = (now: number, provider: string) => activityReadingPolicyUse(core.db,
    { intentionId, intentionRevision, provider }, now, mode, options.overridePolicyId)
  policy(Date.now(), WEB_ACTIVITY_PROVIDER)
  if (mode === 'scheduled' && webScheduleStalled(core.db, { personaId: PERSONA_ID, intentionId, intentionRevision,
    provider: WEB_ACTIVITY_PROVIDER, url: target.href, goal, now: Date.now(), occurrence: options.occurrence })) {
    throw new Error(WEB_ACTIVITY_NO_PROGRESS)
  }
  const limit = webActivityLimit(options.limit)
  if (limit === 0) throw new Error('ECOSYSTEM_ACTIVITY_BUDGET')
  let run: WebActivityRun | undefined
  try {
    const result = await importEcosystemWebPage({ core, runtime, id, instanceId, url: target.href, validateTarget: options.validateTarget,
      activity: { signal, authorize, dispatch(url) {
        const provider = currentProvider()?.component
        if (!provider) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
        const now = Date.now()
        run = dispatchWebActivity(core.db, { personaId: PERSONA_ID, intentionId, intentionRevision, provider, url, goal,
          now, limit, executionMode: mode, occurrence: options.occurrence, policy: () => policy(now, provider) }, authorize)
        return run
      } },
    })
    return { ...result, activityId: run!.id }
  } catch (error) {
    if (!run) {
      if (options.stop?.aborted) throw new Error('ECOSYSTEM_ACTIVITY_CANCELLED')
      throw error
    }
    try { endWebActivityUnknown(core.db, run, Date.now()) }
    catch { /* A closed database retains the dispatched lease, which expires to unknown. */ }
    throw new Error('ECOSYSTEM_ACTIVITY_UNKNOWN')
  }
}

import { createHash } from 'node:crypto'
import type { HostUsageOptions } from './host-usage.js'
import { hashText, type InjectionManifest } from './injection-manifest.js'

// Keep the transcript, request objects and provider errors out of the report.
type ChatRequest = HostUsageOptions & { tools?: readonly unknown[] }
type Route = { provider?: string; model?: string; maxTokens?: number }
type Session = {
  requestHeader?(): { config?: Route } | undefined
  requestContext?(): Route & { contextWindow?: number } | undefined
}
type Agent = { session?: Session; ctx?: { get?(key: string): unknown } }
type Measurement = {
  totalTokens?: number
  surfaceTokens?: number
  baseline?: { kind?: string }
  nodes?: readonly { tokens?: number; heuristicTokens?: number }[]
}
type Meter = {
  contextPressure?(session: Session): { contextWindow?: number; projectedTokens?: number }
  measure?(session: Session): Measurement
  estimateMessage?(message: unknown): number
}
type Presets = { serviceFor?(agent: Agent, key: string): unknown }
type Commands = { find?(agent: Agent, name: string): unknown }
type Policy = { thresholdRatio?: number; headroomTokens?: number }
type Compaction = { config?: Policy & { auto?: boolean; modelPolicies?: (Route & Policy)[] } }

export interface ContextPressure {
  at: string
  compactionService: 'available' | 'absent' | 'unknown'
  autoCompaction: 'enabled' | 'disabled' | 'unknown'
  compactCommand: boolean | null
  contextWindow: number | null
  reservedOutput: number | null
  availableInput: number | null
  routeKey: string | null
  basis: 'estimated' | 'usage-delta' | 'measured' | 'projection' | 'text-bytes' | 'unknown'
  measuredTokens: number | null
  toolSchemaTokens: number | null
  attachmentDeltaTokens: number | null
  projectedTokens: number | null
  pendingTokens: number | null
  partialTokens: number | null
  pendingTextBytes: number
  thresholdTokens: number | null
  remainingTokens: number | null
  capacity: 'normal' | 'near' | 'compact' | 'insufficient' | 'unknown'
  ratio: number | null
  warning: 'overflow' | 'oversized' | 'high' | 'unfinished' | 'failed' | 'unavailable' | null
  lastCompaction: { at: string; result: 'started' | 'ended' | 'failed'; overflowRecovery?: true } | null
  verifiedCompactionAt: string | null
  unmatchedCompactionStart: boolean
}

interface State {
  agent: Agent
  pending?: string
  turn?: { seq: number; number: number; closed: boolean }
  lastCompactionSeq?: number
  ended?: string
  verifiedCompactionAt?: string
  overflowKeys?: Map<string, { scope: string; after: number } | undefined>
  lastRefusal?: object
  request?: object
  progress?: object
  lastCompaction: ContextPressure['lastCompaction']
  snapshot?: ContextPressure
}

function read<T>(get: () => T): T | undefined {
  try { return get() } catch { return undefined }
}

function tokens(value: unknown, minimum = 0): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : null
}

type CheckedMemories = readonly (InjectionManifest | undefined)[]

// Normalize only the exact text already verified by final-check. This key
// controls retries, never authorization or transport attribution.
function messageKey(message: unknown, checked: CheckedMemories) {
  const part = message as { role?: string; content?: unknown
    source?: { kind?: string; psyche?: { injection?: string; requestId?: string } } }
  if (!part?.role || part.content === undefined) return message
  const { role, content, source } = part
  const tag = source?.psyche
  if (role === 'user' && source?.kind === 'psyche-memory' && tag?.injection === 'memory-context' &&
      tag.requestId && Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' &&
      typeof content[0].text === 'string') {
    const manifest = checked.find(item => item?.requestId === tag.requestId)
    if (manifest && manifest.messageHash === hashText(content[0].text)) {
      return { role, contact: manifest.contactId, channel: manifest.channelId, group: manifest.groupId,
        account: manifest.access?.accountId, surface: manifest.surface, room: manifest.roomId, items: manifest.items }
    }
  }
  return [role, content]
}

// Compute only after a confirmed overflow. Volatile host message ids and
// session sequence numbers do not change the model-visible text.
function inputKey(request: ChatRequest, checked: CheckedMemories) {
  return read(() => {
    const hash = createHash('sha256')
    hash.update(JSON.stringify([request.provider, request.model, request.maxTokens, request.system, request.tools]))
    for (const message of request.messages ?? []) {
      hash.update(JSON.stringify(messageKey(message, checked)))
    }
    return hash.digest('hex')
  })
}

function differentRoute(left?: Route, right?: Route): boolean {
  return !!(left?.model && right?.model && left.model !== right.model ||
    left?.provider && right?.provider && left.provider !== right.provider)
}

function threshold(engine: Compaction | undefined, route: Route | undefined, window: number | null, available: number | null) {
  if (window === null || available === null || !route?.model || !route.provider) return null
  const policy = engine?.config
  const override = policy?.modelPolicies?.find(item => item.provider === route.provider && item.model === route.model)
  const ratio = override?.thresholdRatio ?? policy?.thresholdRatio
  const headroom = tokens(override?.headroomTokens ?? policy?.headroomTokens)
  if (typeof ratio !== 'number' || !(ratio > 0 && ratio < 1) || headroom === null || headroom >= available) return null
  return Math.floor(Math.min(window * ratio, available - headroom))
}

function routeKey(route?: Route) {
  if (typeof route?.provider !== 'string' || !route.provider || typeof route.model !== 'string' || !route.model) return null
  return createHash('sha256').update(JSON.stringify([route.provider, route.model])).digest('hex').slice(0, 12)
}

// The host replaces structural prices with routed file and image prices.
// A negative adjustment is valid. Never add it again to the measured total.
function attachmentDelta(measurement: Measurement) {
  const { nodes, surfaceTokens } = measurement
  if (!Array.isArray(nodes)) return null
  let priced = 0
  let structural = 0
  for (const node of nodes) {
    const actual = tokens(node?.tokens)
    const estimate = tokens(node?.heuristicTokens)
    if (actual === null || estimate === null) return null
    priced += actual
    structural += estimate
  }
  return priced === surfaceTokens && Number.isSafeInteger(structural) && Number.isSafeInteger(priced)
    ? priced - structural : null
}

function textMessageBytes(message: unknown) {
  const part = message as { role?: string; content?: unknown; toolCallId?: string }
  const blocks = part?.content
  if (typeof blocks === 'string') return { bytes: Buffer.byteLength(JSON.stringify([part.role, blocks])), complete: true }
  if (!Array.isArray(blocks)) return null
  // Only serialize model-visible text and call fields. Attachments can be
  // large and their projected price depends on the active adapter.
  const text = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      text.push({ type: 'text', text: block.text })
    } else if (block?.type === 'tool-call' && typeof block.id === 'string' &&
        typeof block.name === 'string' && typeof block.arguments === 'string') {
      text.push({ type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments })
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify([part.role, part.toolCallId, text]))
  return { bytes, complete: text.length === blocks.length }
}

function pendingEstimate(meter: Meter | undefined, pending: readonly unknown[]) {
  let known = 0
  let pendingTextBytes = 0
  let complete = true
  for (const message of pending) {
    const price = tokens(read(() => meter?.estimateMessage?.(message)))
    if (price !== null) {
      known += price
      continue
    }
    // An unpriced attachment makes the total unknown. Other messages may
    // still exceed the input budget by themselves.
    const estimate = read(() => textMessageBytes(message))
    if (!estimate?.complete) complete = false
    if (estimate) pendingTextBytes += estimate.bytes
  }
  known += pendingTextBytes
  return { known, pendingTextBytes, pendingTokens: complete ? tokens(known) : null }
}

// When a complete estimate is impossible, retain the priced portion only
// for pressure warnings. It cannot establish remaining capacity.
function textBudget(request?: ChatRequest) {
  if (!Array.isArray(request?.messages)) return
  const estimate = pendingEstimate(undefined, request.messages)
  const header = read(() => Buffer.byteLength(JSON.stringify([request.system, request.tools])))
  const known = estimate.known + (header ?? 0)
  return { known, total: header === undefined || estimate.pendingTokens === null ? null : tokens(known) }
}

function highPressure(capacity?: ContextPressure['capacity']) {
  return capacity === 'compact' || capacity === 'insufficient' || capacity === 'near'
}

function sample(state: State, session: Session, selection?: ChatRequest,
  reason: 'input' | 'overflow' | 'event' | 'verified' = 'event',
  pending: readonly unknown[] = []): ContextPressure {
  const { agent, lastCompaction } = state
  const service = (name: string) => read(() => agent.ctx?.get?.(name))
  // An isolated preset may deliberately omit the native service. A global
  // service in another scope cannot establish this session's auto setting.
  const probe = read(() => {
    const presets = agent.ctx?.get?.('agentPresets') as Presets | undefined
    if (typeof presets?.serviceFor === 'function') {
      return { scoped: true, engine: presets.serviceFor(agent, 'compaction') as Compaction | undefined }
    }
    return { scoped: false, engine: service('compaction') as Compaction | undefined }
  })
  const compactionService = probe?.engine ? 'available' : probe?.scoped ? 'absent' : 'unknown'
  const automatic = read(() => probe?.engine?.config?.auto)
  const commands = service('commands') as Commands | undefined
  const compactCommand = read(() => typeof commands?.find === 'function' ? !!commands.find(agent, 'compact') : null) ?? null
  const meter = service('tokenMeter') as Meter | undefined
  const header = read(() => session.requestHeader?.()?.config)
  const context = read(() => session.requestContext?.())
  // A model switch can reach pre-step before its new request header and capacity are committed.
  const switching = differentRoute(header, context) || differentRoute(selection, context) || differentRoute(selection, header)
  const projection = read(() => meter?.contextPressure?.(session))
  const currentRoute = switching ? null : routeKey(header) ?? routeKey(context) ?? routeKey(selection)
  // A lifecycle event can omit the provider error or replace it with a
  // cancellation. Only a new input, route or verified replacement can
  // establish a fresh estimate for a rejected request.
  const previous = state.snapshot
  const retainOverflow = reason === 'event' && !switching && previous?.warning === 'overflow' &&
    (currentRoute === null || currentRoute === previous.routeKey)
  const overflow = reason === 'overflow' || retainOverflow
  const contextWindow = switching ? null : tokens(context?.contextWindow, 1) ?? tokens(projection?.contextWindow, 1)
  const reservedOutput = switching ? null : tokens(selection?.maxTokens ?? header?.maxTokens)
  const availableInput = contextWindow === null || reservedOutput === null ? null : Math.max(0, contextWindow - reservedOutput)
  // rc.2 exposes pressureTokens for the previous prompt only. measure includes subsequent tool results.
  const measurement = switching ? undefined : read(() => meter?.measure?.(session))
  const measuredTokens = tokens(measurement?.totalTokens)
  const forecast = switching ? null : tokens(projection?.projectedTokens)
  const fallback = !switching && measuredTokens === null && forecast === null ? textBudget(selection) : undefined
  const base = measuredTokens ?? forecast ?? fallback?.total ?? null
  const baseline = measurement?.baseline?.kind
  const basis = base === null ? 'unknown' : measuredTokens === null ? (forecast === null ? 'text-bytes' : 'projection') :
    baseline === 'usage' ? 'usage-delta' : baseline === 'estimated' ? 'estimated' : 'measured'
  // An anchored usage count also includes provider overhead. Its residual
  // cannot be attributed to tool definitions.
  const surface = tokens(measurement?.surfaceTokens)
  const toolSchemaTokens = basis === 'estimated' && surface !== null && measuredTokens !== null
    ? tokens(measuredTokens - surface) : null
  const attachmentDeltaTokens = measurement && measuredTokens !== null ? attachmentDelta(measurement) : null
  const { pendingTokens, pendingTextBytes, known } = pendingEstimate(meter, pending)
  const projectedTokens = base === null || pendingTokens === null ? null : tokens(base + pendingTokens)
  // Once the provider has rejected this input, the local estimate can no
  // longer establish either available headroom or percentage used.
  const remainingTokens = overflow || availableInput === null || projectedTokens === null
    ? null : Math.max(0, availableInput - projectedTokens)
  const thresholdTokens = read(() => threshold(probe?.engine, header, contextWindow, availableInput)) ?? null
  const ratio = !overflow && availableInput && projectedTokens !== null ? projectedTokens / availableInput : null
  const oversized = availableInput !== null && known > availableInput
  const pressureLimit = thresholdTokens ?? availableInput
  const knownInput = (base ?? fallback?.known ?? 0) + known
  const partialTokens = projectedTokens === null && !switching ? tokens(knownInput, 1) : null
  const capacity = overflow || (availableInput !== null && knownInput >= availableInput) ? 'insufficient' :
    pressureLimit === null ? 'unknown' : knownInput >= pressureLimit ? 'compact' :
    knownInput >= pressureLimit * 0.85 ? 'near' : projectedTokens === null ? 'unknown' : 'normal'
  const high = highPressure(capacity)
  const unmatchedCompactionStart = state.pending !== undefined
  const unavailable = compactCommand === false && (compactionService === 'absent' || automatic === false)
  const warning = overflow ? 'overflow' : oversized ? 'oversized' : unmatchedCompactionStart ? 'unfinished' :
    lastCompaction?.result === 'failed' ? 'failed' : high ? 'high' : unavailable ? 'unavailable' : null
  return { at: new Date().toISOString(), compactionService, autoCompaction: automatic === true ? 'enabled' : automatic === false ? 'disabled' : 'unknown',
    routeKey: retainOverflow ? previous.routeKey : currentRoute,
    basis, measuredTokens, toolSchemaTokens, attachmentDeltaTokens,
    compactCommand, contextWindow, reservedOutput, availableInput, projectedTokens, partialTokens, pendingTokens, pendingTextBytes, thresholdTokens,
    remainingTokens, capacity, ratio, warning, lastCompaction, verifiedCompactionAt: state.verifiedCompactionAt ?? null,
    unmatchedCompactionStart }
}

export class HostContextMonitor {
  readonly #sessions = new WeakMap<object, State>()
  // turn/start can precede the first pre-step that supplies the Agent.
  readonly #turns = new WeakMap<object, NonNullable<State['turn']>>()
  #latest: ContextPressure | null = null
  readonly #warn: (message: string) => void

  private readonly journal?: (session: object) => ReturnType<typeof import('./desktop-continuation.js').overflowJournal>

  constructor(warn: (message: string) => void, journal?: HostContextMonitor['journal']) {
    this.#warn = warn
    this.journal = journal
  }

  get latest() { return this.#latest }
  forSession(session: object) { return this.#sessions.get(session)?.snapshot }
  release(session: object) {
    if (this.#sessions.get(session)?.snapshot === this.#latest) this.#latest = null
    this.#sessions.delete(session)
    this.#turns.delete(session)
  }

  step(value: unknown, selection?: Route, pending: readonly unknown[] = []) {
    const agent = value as Agent
    const session = agent?.session
    if (!session || typeof session !== 'object') return
    const previous = this.#sessions.get(session)
    const state: State = previous ?? { agent, lastCompaction: null, turn: this.#turns.get(session) }
    if (previous && previous.agent !== agent) {
      // The host can replace its Agent wrapper while keeping this exact Session.
      // Retain confirmed overflow keys, but fence callbacks from the old wrapper.
      previous.agent = agent
      previous.progress = {}
      delete previous.request
    }
    this.#sessions.set(session, state)
    const snapshot = sample(state, session, selection, 'input', pending)
    this.#update(state, snapshot)
    return snapshot
  }

  beforeRequest(session: object, request: ChatRequest, onPressure?: () => void, checked: CheckedMemories = []) {
    const state = this.#sessions.get(session)
    if (!state || state.agent.session !== session || request.signal?.aborted ||
        (request.purpose !== undefined && request.purpose !== 'chat')) return
    // Failover can exhaust several routes before returning to the original.
    // Keep only digests until a chat step makes progress or the session is released.
    const ledger = () => {
      try { return this.journal?.(session) }
      catch { this.#warn('无法读取上次超限记录，请核对会话进度。'); return undefined }
    }
    const prior = ledger()
    const persist = (failure?: string) => {
      if (!prior) return
      const current = ledger()
      if (current?.scope !== prior.scope) return
      try { return current.append(prior.after, failure, prior.lastFailure) }
      catch { this.#warn('无法持久保存超限状态，请核对会话进度。') }
    }
    // A sibling monitor can commit progress for this same desktop task.
    // Only retire refusals persisted under that grant. A missing journal or
    // failed write must never be mistaken for proof of progress.
    if (prior && state.overflowKeys) {
      for (const [key, saved] of state.overflowKeys) {
        if (saved && saved.scope === prior.scope && saved.after < prior.after) state.overflowKeys.delete(key)
      }
      if (!state.overflowKeys.size) delete state.overflowKeys
    }
    const key = state.overflowKeys || prior?.failures.size ? inputKey(request, checked) : undefined
    const blocked = key !== undefined && (state.overflowKeys?.has(key) === true || prior?.failures.has(key) === true)
    // At this point DSH has committed the new header, tools and step messages.
    // Do not add the pre-step delta a second time.
    const update = (overflow: boolean) => {
      const wasHigh = highPressure(state.snapshot?.capacity)
      const snapshot = sample(state, session, request, overflow ? 'overflow' : 'input')
      this.#update(state, snapshot, blocked)
      if (!wasHigh && highPressure(snapshot.capacity)) onPressure?.()
    }
    update(blocked)
    if (blocked) return { blocked: true } as const
    const attempt = {}
    const progress = state.progress
    const observedRefusal = state.lastRefusal
    let settled = false
    state.request = attempt
    return {
      blocked: false,
      observe: (chunk: unknown) => {
        const event = chunk as { type?: string; reason?: { kind?: string; failure?: { code?: string } } }
        if (event?.type !== 'finish' || settled || request.signal?.aborted || state.progress !== progress ||
            this.#sessions.get(session) !== state || state.agent.session !== session) return
        settled = true
        // An overlapping route can fail while a newer request is still pending.
        // Keep both failures, but only the newest stream owns the visible reading.
        const latest = state.request === attempt
        if (latest) delete state.request
        if (event.reason?.kind === 'error' && event.reason.failure?.code === 'CONTEXT_WINDOW_EXCEEDED') {
          const failedKey = key ?? inputKey(request, checked)
          if (failedKey) {
            state.lastRefusal = attempt
            state.overflowKeys ??= new Map()
            const saved = persist(failedKey)
            state.overflowKeys.set(failedKey, saved && prior ? { scope: prior.scope, after: prior.after } : undefined)
          }
          if (latest) update(true)
        } else if (latest && (event.reason?.kind === 'stop' || event.reason?.kind === 'tool-calls')) {
          state.progress = attempt
          // Match the durable journal when tracking is off or storage fails:
          // a successful stream cannot retire a refusal seen only after it began.
          if (state.lastRefusal === observedRefusal) {
            delete state.overflowKeys
            delete state.lastRefusal
            persist()
          }
        }
      },
    } as const
  }

  event(session: unknown, event: unknown) {
    if (!session || typeof session !== 'object') return
    const state = this.#sessions.get(session)
    if (!event || typeof event !== 'object') return
    const { type, data, seq } = event as { type: string; seq?: number; data?: { turn?: number; compactionId?: string; error?: unknown;
      reason?: { kind?: string; error?: { code?: string } } } }
    if (type === 'turn/start') {
      if (seq === undefined || !Number.isSafeInteger(seq) || seq <= (this.#turns.get(session)?.seq ?? 0) ||
          data?.turn === undefined || !Number.isSafeInteger(data.turn) || data.turn < 0) return
      const turn = { seq, number: data.turn, closed: false }
      this.#turns.set(session, turn)
      if (!state || state.agent.session !== session) return
      state.turn = turn
      // Retain known refusals; callbacks belong to the turn in which the stream began.
      state.progress = {}
      delete state.request
      return
    }
    if (!state || state.agent.session !== session) return
    if (state.turn && (type === 'tool/result' || type === 'turn/end')) {
      if (state.turn.closed || data?.turn !== state.turn.number || seq === undefined ||
          !Number.isSafeInteger(seq) || seq <= state.turn.seq) return
      if (type === 'turn/end') {
        state.turn.closed = true
        state.progress = {}
        delete state.request
      }
    }
    if (type === 'tool/result') {
      this.#update(state, sample(state, session))
      return
    }
    if (type === 'turn/end') {
      const overflow = data?.reason?.kind === 'error' && data.reason.error?.code === 'CONTEXT_WINDOW_EXCEEDED'
      this.#update(state, sample(state, session, undefined, overflow ? 'overflow' : 'event'))
      return
    }
    if (type !== 'compaction/start' && type !== 'compaction/end') return
    const id = data?.compactionId
    if (typeof id !== 'string' || !id || id.length > 120) return
    if (seq !== undefined && (!Number.isSafeInteger(seq) || seq <= (state.lastCompactionSeq ?? 0))) return
    if (type === 'compaction/start') {
      if (seq !== undefined) state.lastCompactionSeq = seq
      delete state.ended
      state.pending = id
      state.lastCompaction = { at: new Date().toISOString(), result: 'started',
        overflowRecovery: state.snapshot?.warning === 'overflow' ? true : undefined }
      // Make a live start observable without warning about a missing end until the next step or turn.
      const snapshot = sample(state, session)
      if (snapshot.warning !== 'overflow') snapshot.warning = null
      this.#update(state, snapshot)
    } else if (id === state.pending) {
      if (seq !== undefined) state.lastCompactionSeq = seq
      delete state.pending
      if (data?.error === undefined) state.ended = id
      // A new input can replace the overflow reading before the end or the next step.
      const recovery = state.lastCompaction?.overflowRecovery || state.snapshot?.warning === 'overflow'
      state.lastCompaction = { at: new Date().toISOString(), result: data?.error === undefined ? 'ended' : 'failed',
        overflowRecovery: recovery && data?.error !== undefined ? true : undefined }
      this.#update(state, sample(state, session))
    }
  }

  // Only CompactionContinuity can attest to a committed replacement.
  verified(session: unknown, event: unknown) {
    if (!session || typeof session !== 'object') return
    const state = this.#sessions.get(session)
    const fact = event as { type?: string; data?: { compactionId?: string } }
    if (!state || state.agent.session !== session || !state.ended || state.lastCompaction?.result !== 'ended' ||
        fact?.type !== 'compaction/end' || fact.data?.compactionId !== state.ended) return
    state.verifiedCompactionAt = state.lastCompaction.at
    delete state.ended
    this.#update(state, sample(state, session, undefined, 'verified'))
  }

  #update(state: State, snapshot: ContextPressure, blockedRetry = false) {
    const previous = state.snapshot
    this.#latest = state.snapshot = snapshot
    const { warning, availableInput, projectedTokens, compactCommand } = snapshot
    // Recovery can fail without changing the original overflow warning or capacity.
    // Only the matching end creates a new failure; later samples keep its identity.
    if ((warning === 'overflow' || warning === 'failed') && snapshot.lastCompaction?.result === 'failed' &&
        (snapshot.lastCompaction.overflowRecovery || warning === 'overflow')) {
      if (previous?.lastCompaction === snapshot.lastCompaction &&
          (warning === 'failed' || blockedRetry || previous.warning === 'overflow')) return
      this.#warn('本轮输入超限，最近一次压缩失败。请拆分输入，或保存检查点并新开会话。')
      return
    }
    if (!warning || (warning === previous?.warning && snapshot.capacity === previous.capacity)) return
    if (warning === 'oversized') {
      this.#warn('待追加内容估算超出可用输入，请拆分本次输入或选择较小片段。')
      return
    }
    const cause = warning === 'unavailable' ? '本会话无法使用原生自动和手动压缩' : warning === 'overflow' ? '模型已拒绝超限请求' :
      warning === 'failed' ? '宿主压缩失败' : warning === 'unfinished' ? '尚未观察到压缩结束' :
      snapshot.capacity === 'insufficient' ? '估算输入已达到可用上限' : '接近可用输入上限'
    const budget = availableInput === null || projectedTokens === null ? '' : '，估算输入 ' + projectedTokens + ' / ' + availableInput
    const action = warning === 'unavailable' ? '建议提前保存进度' :
      compactCommand && warning !== 'unfinished' ? '空闲后可用 /compact，或保存检查点并新开会话' : '请保存检查点并新开会话'
    this.#warn(cause + budget + '。' + action + '。')
  }
}

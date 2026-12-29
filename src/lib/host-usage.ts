import { createHash, randomUUID } from 'node:crypto'
import type { Db } from './adapter.js'
import type { MemoryAccess } from './qq-memory-access.js'
import type { RunBudgetedActivity } from 'dsh-psyche-core'
import { StreamUsage, modelBudgetEstimate, modelBudgetMeasured, recordSelfCall, type UsageCategory, type UsageWriter } from './self-usage.js'

export interface HostUsageOptions {
  sessionId?: string
  purpose?: string
  provider?: string
  model?: string
  system?: string
  maxTokens?: number
  messages?: readonly unknown[]
  signal?: AbortSignal
}

interface UsageIdentity {
  category: UsageCategory
  sessionKey: string
  accountKey?: string
}

function scopedKey(domain: string, value: string): string {
  return createHash('sha256').update(domain).update('\0').update(value).digest('hex')
}

function runtimeContextText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { source?: { kind?: string }; content?: unknown[] } | null
    if (message?.source?.kind !== 'runtime-context') continue
    if (!Array.isArray(message.content)) return ''
    return message.content.flatMap(part => {
      const item = part as { type?: string; text?: unknown } | null
      return item?.type === 'text' && typeof item.text === 'string' ? [item.text] : []
    }).join('\n')
  }
  return ''
}

export function hostUsageIdentity(options: HostUsageOptions, input: {
  platform: string; sessionId: string; delegated: boolean; personaText?: string; qq?: MemoryAccess | null
}): UsageIdentity | null {
  if (!options.sessionId || options.sessionId !== input.sessionId || options.signal?.aborted || input.delegated ||
      (options.purpose !== undefined && options.purpose !== 'compaction' && options.purpose !== 'session-title')) return null
  const sessionKey = scopedKey('psyche:usage:session', input.sessionId)
  if (input.platform === 'qq') {
    const access = input.qq
    if (access?.kind !== 'qq' || !access.isCurrent() || access.scope.sessionRef !== input.sessionId ||
        !/^[1-9][0-9]{0,19}$/u.test(access.accountId)) return null
    const category = access.scope.surface === 'group' ? 'qq-group' : access.scope.surface === 'private' ? 'qq-private' : null
    return category ? { category, sessionKey, accountKey: scopedKey('psyche:usage:qq', access.accountId) } : null
  }
  if (input.platform !== 'desktop' && input.platform !== 'pet') return null
  const persona = input.personaText?.trim()
  if (!persona) return null
  // Only the final system slot and latest host runtime-context may establish desktop identity.
  // User text and older injected snapshots cannot turn another conversation into a Psyche call.
  const finalInputs = [options.system ?? '', runtimeContextText(options.messages ?? [])]
  const present = finalInputs.some(text => `\n${text.trim()}\n`.includes(`\n${persona}\n`))
  return present ? { category: input.platform, sessionKey } : null
}

export async function* observeHostUsage<T>(stream: AsyncIterable<T>, options: HostUsageOptions, identity: UsageIdentity,
  getDb: () => Db | null, warn: () => void, enteredHost?: () => boolean, writer?: UsageWriter,
  registerBegin?: (begin: () => void) => void): AsyncGenerator<T> {
  const id = `host:${randomUUID()}`
  const at = Date.now()
  const { model, provider, purpose } = options
  const attempt = { id, at, model: model ?? '', provider, purpose: purpose ?? 'chat', ...identity }
  const meter = new StreamUsage(result => {
    try {
      const receipt = { ...attempt, usage: result.usage, unverifiedZero: result.unverifiedZero, dispatchUnconfirmed: !result.dispatched }
      if (writer) writer.record(receipt)
      else {
        const db = getDb()
        if (db) recordSelfCall(db, receipt)
      }
    } catch { warn() }
  })
  let started = false
  const begin = () => {
    if (started) return
    started = true
    try { writer?.begin(attempt) } catch { warn() }
  }
  registerBegin?.(begin)
  try {
    for await (const chunk of stream) {
      begin()
      meter.observe(chunk)
      yield chunk
    }
  } finally {
    // DSH can emit an error finish during adapter preparation or after dispatch.
    // Keep attempts with no provider evidence separate from confirmed calls.
    if (started || enteredHost?.()) meter.settle()
  }
}

/** Forward every chunk. Only a single attributable, completed answer earns a receipt. */
export async function* observeRecallResponse<T>(stream: AsyncIterable<T>, record: () => void, warn: () => void,
  attemptFor?: (event: T) => string | null): AsyncGenerator<T> {
  let textAttempt: string | undefined
  let hasText = false
  let settled = false
  for await (const chunk of stream) {
    const event = chunk as { type?: string; text?: unknown; reason?: { kind?: string } } | null
    if (!settled && (event?.type === 'text-delta' || event?.type === 'finish')) {
      try {
        const attempt = attemptFor ? attemptFor(chunk) : 'single'
        if (!attempt || (textAttempt !== undefined && attempt !== textAttempt)) {
          settled = true
        } else if (event.type === 'finish') {
          settled = true
          const kind = event.reason?.kind
          const success = kind === 'stop' || kind === 'tool-calls' || (!attemptFor && event.reason === undefined)
          if (hasText && success) record()
        } else if (typeof event.text === 'string' && event.text.length) {
          textAttempt = attempt
          if (event.text.trim()) hasText = true
        }
      } catch {
        settled = true
        warn()
      }
    }
    yield chunk
  }
}

/** Reserve per provider attempt while preserving streaming and its consumer's backpressure. */
export async function* budgetManagedModelStream<T>(stream: AsyncIterable<T>, options: HostUsageOptions,
  signal: AbortSignal, budget: RunBudgetedActivity, authorize: () => void, beforeDispatch?: () => void): AsyncGenerator<T> {
  const { model, maxTokens } = options
  if (!model?.trim() || typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 1024) {
    throw new Error('ECOSYSTEM_PERSONA_MODEL_BUDGET_UNAVAILABLE')
  }
  const inputBytes = Buffer.byteLength(options.system ?? '') + Buffer.byteLength(JSON.stringify(options.messages ?? []))
  let admit!: () => void
  let close!: (usage: unknown) => void
  const admitted = new Promise<void>(resolve => { admit = resolve })
  const closed = new Promise<unknown>(resolve => { close = resolve })
  const at = Date.now()
  let dispatched = false
  const settlement = budget('model-call', signal, () => {
    admit()
    return closed
  }, {
    prepare: authorize,
    wasDispatched: () => dispatched,
    modelReservation: modelBudgetEstimate(model, inputBytes, maxTokens),
    outcome: usage => {
      const measured = modelBudgetMeasured(model, at, usage)
      return measured ? { state: 'consumed', modelUsage: measured } : { state: 'unknown' }
    },
  })
  const meter = new StreamUsage()
  try {
    await Promise.race([admitted, settlement])
    signal.throwIfAborted()
    authorize()
    beforeDispatch?.()
    signal.throwIfAborted()
    dispatched = true
    for await (const value of stream) {
      meter.observe(value)
      signal.throwIfAborted()
      authorize()
      yield value
    }
  } finally {
    close(meter.usage)
    await settlement
  }
}

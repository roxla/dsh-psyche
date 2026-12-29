import { createHash } from 'node:crypto'
import type { Db } from './adapter.js'
import { CODE, PsycheError } from './errors.js'
import type { HostUsageOptions } from './host-usage.js'

type AdmissionInput = HostUsageOptions & { tools?: readonly unknown[] }
const protocol = 'dsh.transport-admission/2'

/**
 * Proposed host contract. DSH 0.3.0-rc.2 has no such capability.
 * Only the trusted LLM runtime can bind the original frozen request. It must
 * carry the binding through projection and call admit on EVERY transport
 * attempt, after queueing. No callback or a disposed binding means no send.
 */
interface TransportAdmission {
  readonly protocol: typeof protocol
  // Trusted runtime mapping by object identity, never an id supplied by the model.
  // Required for attribution if this binding has seen more than one attempt.
  attemptFor?(request: AdmissionInput, event: unknown): string | undefined
  bind(request: AdmissionInput, admit: (attempt: {
    id: string
    request: AdmissionInput
    // Frozen, lossless view of the prepared transport payload in the
    // original message schema, including the route actually selected.
    effective: AdmissionInput
    accept: () => true
  }) => void): () => void
}

export function transportAdmission(runtime: unknown): TransportAdmission | null {
  try {
    const gate = (runtime as { transportAdmission?: TransportAdmission } | null)?.transportAdmission
    return gate?.protocol === protocol && typeof gate.bind === 'function' ? gate : null
  } catch {
    // A disposed runtime can throw on service access. Keep ordinary chat available.
    return null
  }
}

function denied(): never {
  throw new PsycheError(CODE.finalCheck, '本次记忆发送许可已失效，请重新发送本轮消息')
}

// Validate host-owned data without freezing shared history or the live AbortSignal.
// A frozen accessor can still return a different value at transport time.
function immutableData(value: unknown, ancestors: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return
  if (typeof value !== 'object' || !Object.isFrozen(value) || ancestors.has(value) ||
      ancestors.size >= 128) return denied()
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value)
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return denied()
  ancestors.add(value)
  const keys = Reflect.ownKeys(value)
  if (array && keys.length !== value.length + 1) return denied()
  for (const key of keys) {
    if (array && key === 'length') continue
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !desc?.enumerable || !('value' in desc) ||
        (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) return denied()
    immutableData(desc.value, ancestors)
  }
  ancestors.delete(value)
}

function fingerprint(request: AdmissionInput) {
  if (!request || !Object.isFrozen(request)) return denied()
  const fields = ['sessionId', 'purpose', 'provider', 'model', 'system', 'messages', 'tools', 'maxTokens'] as const
  const data = fields.map(key => {
    const desc = Object.getOwnPropertyDescriptor(request, key)
    if (!desc && !(key in request)) return undefined
    if (!desc || !('value' in desc)) return denied()
    if (desc.value !== undefined) immutableData(desc.value, new Set())
    return desc.value
  })
  if (!Array.isArray(request.messages) || typeof request.provider !== 'string' || !request.provider.trim() ||
      typeof request.model !== 'string' || !request.model.trim()) return denied()
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

export type HandoffResult = 'accepted' | 'rejected' | 'unknown'

export function bindMemoryTransport(gate: TransportAdmission | null, db: Db, request: AdmissionInput,
  current: () => boolean, recheck: () => void, onHandoff?: (result: HandoffResult) => void) {
  if (!gate) return denied()
  const expected = fingerprint(request)
  const attempts = new Set<string>()
  const resolveEvent = gate.attemptFor
  let live = false
  let accepted = false
  // Once the host may have consumed a ticket, a new attempt ID is not a
  // receipt. Keep the binding closed to retries until handoff AND commit
  // have both returned. A lost acknowledgement requires reconciliation.
  let unresolved = false
  let attemptsSeen = 0
  let activeAttempt: string | null = null
  const dispose = gate.bind(request, attempt => {
    attemptsSeen++
    activeAttempt = null
    let outcome: HandoffResult = 'rejected'
    try {
      const { id, effective } = attempt
      if (!live || unresolved || typeof id !== 'string' || !id.trim() || attempts.has(id) || attempt.request !== request || request.signal?.aborted ||
          effective === request || db.inTransaction) return denied()
      attempts.add(id)
      if (fingerprint(effective) !== expected) return denied()
      // BEGIN IMMEDIATE serializes the irreversible hand-off with invalidations
      // on other connections. accept only consumes a prepared single-use ticket.
      // No I/O, await, backoff or stream iteration is allowed within this section.
      db.transaction(() => {
        if (!current()) return denied()
        recheck()
        if (!live || request.signal?.aborted || !current() ||
            fingerprint(request) !== expected || fingerprint(effective) !== expected) return denied()
        outcome = 'unknown'
        unresolved = true
        if (attempt.accept() !== true) return denied()
        accepted = true
      })
      unresolved = false
      outcome = 'accepted'
      activeAttempt = id
    } finally {
      onHandoff?.(outcome)
    }
  })
  if (typeof dispose !== 'function') return denied()
  live = true
  return {
    // A past handoff still counts for usage after a failed retry. It cannot
    // identify any subsequent response on its own.
    accepted: () => accepted,
    attemptFor(event: unknown): string | null {
      if (!live || !activeAttempt || request.signal?.aborted) return null
      // Avoid re-reading the project database for every text token.
      if ((event as { type?: string } | null)?.type === 'finish' && !current()) return null
      if (!resolveEvent) return attemptsSeen === 1 ? activeAttempt : null
      return resolveEvent.call(gate, request, event) === activeAttempt ? activeAttempt : null
    },
    close() {
      if (!live) return
      live = false
      dispose()
    },
  }
}

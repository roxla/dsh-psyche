import { createHash, randomBytes, randomUUID, sign, verify, type KeyObject } from 'node:crypto'
import type { Socket } from 'node:net'
import { PSYCHE_PROTOCOLS, VOICE_BUSINESS_OPERATIONS, type PsycheActivationContext, type PsycheParticipantRegistration, type PsycheProtocol,
  type PsycheWireValue } from 'dsh-psyche-contract'
import { createEcosystemCatalog, dataRecord, ecosystemWire, protocolKey, readEcosystemManifest } from './ecosystem-manifest.js'
import { EcosystemIpcWire, IPC_VERSION, ipcError, ipcProof } from './ecosystem-ipc-wire.js'
import type { EcosystemRuntime } from './ecosystem-runtime.js'
import { SEARCH_SHARED, sharedResultCurrent } from './ecosystem-memory.js'
import { PROJECT_CONTEXT_OPERATION, PROJECT_MCP_COMPONENT, PROJECT_SUBMISSION_OPERATION } from './ecosystem-project.js'

export interface PeerPairing {
  component: string
  key: KeyObject
  expires: number
}

interface IncomingRequest {
  readonly digest: string
  readonly controller: AbortController
  response?: Record<string, unknown>
}

const catalog = createEcosystemCatalog()
const MAX_IN_FLIGHT = 8
const REPLAY_WINDOW = 32
const peerDependencies = new Map([
  [protocolKey(PSYCHE_PROTOCOLS.state), ['snapshot']],
  [protocolKey(PSYCHE_PROTOCOLS.media), ['normalize-subtitles', 'video-coverage', ...VOICE_BUSINESS_OPERATIONS]],
  [protocolKey(PSYCHE_PROTOCOLS.memory), ['read-shared', SEARCH_SHARED, PROJECT_CONTEXT_OPERATION, PROJECT_SUBMISSION_OPERATION]],
  [protocolKey(PSYCHE_PROTOCOLS.activity), ['availability']],
])
export function peerOperations(component: string, protocol: PsycheProtocol): readonly string[] {
  const allowed = peerDependencies.get(protocolKey(protocol)) ?? []
  return component === PROJECT_MCP_COMPONENT ? allowed : allowed.filter(op => op !== PROJECT_SUBMISSION_OPERATION)
}


function coordinate(input: unknown): PsycheProtocol {
  const raw = dataRecord(input)
  if (typeof raw.apiVersion !== 'string' || typeof raw.kind !== 'string') throw new Error('ECOSYSTEM_IPC_INVALID_REQUEST')
  return { apiVersion: raw.apiVersion, kind: raw.kind }
}

export class EcosystemPeer {
  readonly #epoch = randomUUID()
  readonly #nonce = randomBytes(32).toString('base64url')
  readonly #wire: EcosystemIpcWire
  readonly #outgoing = new Map<string, (frame: Record<string, unknown>) => void>()
  readonly #requests = new Map<number, IncomingRequest>()
  readonly #subscriptions = new Map<string, AbortController>()
  #registration?: PsycheParticipantRegistration
  #context?: PsycheActivationContext
  #lastSequence = 0
  #inFlight = 0
  #closing = false
  #retirement?: Promise<void>

  constructor(socket: Socket, runtime: EcosystemRuntime, hostKey: KeyObject,
    pairings: Map<string, PeerPairing>, onClose: () => void) {
    const handshakeLimit = setTimeout(() => socket.destroy(), 5_000)
    handshakeLimit.unref()
    socket.once('close', () => {
      clearTimeout(handshakeLimit)
      void this.close().finally(onClose)
    })
    this.#wire = new EcosystemIpcWire(socket, (message) => {
      if (this.#closing) return
      try {
        if (!this.#registration) {
          this.#register(message, runtime, pairings)
          clearTimeout(handshakeLimit)
          this.#send({ type: 'registered', registrationId: this.registrationId() })
        } else this.#receive(message)
      } catch (cause) {
        this.#send({ type: 'error', error: ipcError(cause) })
        socket.destroySoon()
        void this.#retire()
      }
    })
    this.#send({ type: 'challenge', version: IPC_VERSION, nonce: this.#nonce,
      proof: sign(null, ipcProof('host', this.#epoch, this.#nonce), hostKey).toString('base64url') })
  }

  registrationId(): string | undefined { return this.#registration?.registrationId }

  close(): Promise<void> {
    this.#wire.socket.destroy()
    return this.#retire()
  }

  #retire(): Promise<void> {
    if (this.#retirement) return this.#retirement
    this.#closing = true
    this.#stopRequests()
    for (const resolve of this.#outgoing.values()) resolve({ error: 'ECOSYSTEM_IPC_DISCONNECTED' })
    this.#retirement = this.#registration?.dispose() ?? Promise.resolve()
    return this.#retirement
  }

  #send(frame: object): boolean { return this.#wire.send({ ...frame, epoch: this.#epoch }) }

  #register(message: Record<string, unknown>, runtime: EcosystemRuntime, pairings: Map<string, PeerPairing>): void {
    if (message.type !== 'register' || message.version !== IPC_VERSION || message.epoch !== this.#epoch ||
        typeof message.pairingId !== 'string' || typeof message.proof !== 'string' ||
        !/^[A-Za-z0-9_-]{86}$/.test(message.proof)) throw new Error('ECOSYSTEM_IPC_INVALID_HANDSHAKE')
    const pairing = pairings.get(message.pairingId)
    if (!pairing || pairing.expires <= performance.now()) throw new Error('ECOSYSTEM_IPC_IDENTITY_REJECTED')
    const manifest = ecosystemWire(message.manifest)
    const manifestHash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
    if (!verify(null, ipcProof('participant', this.#epoch, this.#nonce, message.pairingId, manifestHash), pairing.key,
      Buffer.from(message.proof, 'base64url'))) {
      throw new Error('ECOSYSTEM_IPC_IDENTITY_REJECTED')
    }
    const descriptor = readEcosystemManifest(manifest, catalog)
    if (descriptor.component !== pairing.component || !descriptor.compatible || !descriptor.supportedByHost ||
        descriptor.permissions.includes('channel.qq') ||
        descriptor.capabilities.some(item => protocolKey(item.protocol) === protocolKey(PSYCHE_PROTOCOLS.memory) ||
          (protocolKey(item.protocol) === protocolKey(PSYCHE_PROTOCOLS.intake) && !descriptor.permissions.includes('intake.review')) ||
          (protocolKey(item.protocol) === protocolKey(PSYCHE_PROTOCOLS.channel) && !descriptor.permissions.includes('channel.preview'))) ||
        descriptor.requires.some(requirement => {
          const allowed = peerOperations(descriptor.component, requirement)
          return !allowed.length || requirement.operations?.some(operation => !allowed.includes(operation))
        })) {
      throw new Error('ECOSYSTEM_IPC_SCOPE_REJECTED')
    }
    const fingerprint = createHash('sha256').update(pairing.key.export({ format: 'der', type: 'spki' })).digest('hex')
    this.#registration = runtime.register({ manifest, activate: async (context) => {
      this.#context = context
      context.addCleanup(async () => {
        if (this.#context === context) this.#context = undefined
        this.#stopRequests()
        if (this.#closing) return
        try { await this.#task('deactivate', { instanceId: context.instanceId }, AbortSignal.timeout(3_000)) }
        catch {
          // Drop a participant that cannot confirm release of its activation.
          void this.close()
        }
      })
      await this.#task('activate', { participantId: context.participantId, instanceId: context.instanceId,
        ...(context.initialSettings ? { initialSettings: context.initialSettings } : {}) },
        AbortSignal.any([context.signal, AbortSignal.timeout(5_000)]))
      return {
        onReady: () => this.#send({ type: 'active', instanceId: context.instanceId }),
        invoke: (call) => this.#task('invoke', { instanceId: context.instanceId, taskId: call.taskId,
          protocol: call.protocol, operation: call.operation, input: call.input }, call.signal),
      }
    } }, false, fingerprint)
    pairings.delete(message.pairingId)
  }

  #task(type: string, payload: object, signal: AbortSignal): Promise<PsycheWireValue> {
    if (this.#closing || signal.aborted) return Promise.reject(new Error('ECOSYSTEM_TASK_CANCELLED'))
    if (this.#outgoing.size >= MAX_IN_FLIGHT) return Promise.reject(new Error('ECOSYSTEM_BUSY'))
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const finish = (response: Record<string, unknown>): void => {
        this.#outgoing.delete(requestId)
        signal.removeEventListener('abort', cancel)
        if (response.ok === true) resolve(response.output as PsycheWireValue)
        else reject(new Error(ipcError(new Error(String(response.error)))))
      }
      const cancel = (): void => {
        finish({ error: 'ECOSYSTEM_TASK_CANCELLED' })
        this.#send({ type: 'cancel-task', requestId })
      }
      this.#outgoing.set(requestId, finish)
      signal.addEventListener('abort', cancel, { once: true })
      if (!this.#send({ type, requestId, ...payload })) finish({ error: 'ECOSYSTEM_IPC_DISCONNECTED' })
    })
  }

  #receive(message: Record<string, unknown>): void {
    if (message.epoch !== this.#epoch) throw new Error('ECOSYSTEM_IPC_EPOCH_MISMATCH')
    if (message.type === 'task-result' && typeof message.requestId === 'string') {
      this.#outgoing.get(message.requestId)?.(message)
      return
    }
    const sequence = message.sequence
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) throw new Error('ECOSYSTEM_IPC_INVALID_REQUEST')
    const digest = createHash('sha256').update(JSON.stringify(message)).digest('hex')
    const replay = this.#requests.get(sequence)
    if (replay && replay.digest !== digest) throw new Error('ECOSYSTEM_IPC_SEQUENCE_CONFLICT')
    if (!replay && sequence !== this.#lastSequence + 1) throw new Error('ECOSYSTEM_IPC_SEQUENCE_EXPIRED')
    const request = replay ?? { digest, controller: new AbortController() }
    if (!replay) {
      this.#lastSequence = sequence
      this.#requests.set(sequence, request)
      const expired = sequence - REPLAY_WINDOW
      if (this.#requests.get(expired)?.response) this.#requests.delete(expired)
    }
    const context = this.#context
    const projectRequest = message.type === 'request' &&
      (message.operation === PROJECT_CONTEXT_OPERATION || message.operation === PROJECT_SUBMISSION_OPERATION)
    let memorySignal: AbortSignal | null = null
    let sharedRequest = false
    try {
      // Recheck access on cached results as well as first delivery.
      if (message.type !== 'unregister') this.#checkAccess(message, context)
      if (message.type === 'request' && protocolKey(coordinate(message.protocol)) === protocolKey(PSYCHE_PROTOCOLS.memory)) {
        sharedRequest = !projectRequest
        if (projectRequest) {
          memorySignal = context?.sharedProjectSignal?.() ?? null
          if (!memorySignal || memorySignal.aborted) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
        } else if (message.operation !== SEARCH_SHARED) {
          const artifactId = dataRecord(message.input).artifactId
          memorySignal = typeof artifactId === 'string' ? context?.sharedMemorySignal?.(artifactId) ?? null : null
          if (!memorySignal || memorySignal.aborted) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
        }
      }
      if (replay) {
        if (replay.response) this.#send(message.type === 'discover' && replay.response.ok === true
          ? { ...replay.response, output: context ? this.#discovery(context) : [] } : replay.response)
        return
      }
      if (this.#inFlight >= MAX_IN_FLIGHT && !['cancel', 'unsubscribe', 'unregister'].includes(String(message.type))) {
        throw new Error('ECOSYSTEM_BUSY')
      }
    } catch (cause) {
      this.#send({ type: 'result', sequence, ok: false, error: ipcError(cause) })
      if (!replay) request.response = { type: 'result', sequence, ok: false, error: ipcError(cause) }
      return
    }
    this.#inFlight++
    void this.#dispatch(message, context, request.controller.signal).then(output => {
      if (message.type !== 'unregister') this.#checkAccess(message, context)
      request.controller.signal.throwIfAborted()
      request.response = { type: 'result', sequence, ok: true, output }
    }).catch(cause => {
      request.response = { type: 'result', sequence, ok: false,
        error: request.controller.signal.aborted ? 'ECOSYSTEM_TASK_CANCELLED' : ipcError(cause) }
    }).finally(() => {
      this.#inFlight--
      if (memorySignal?.aborted || (projectRequest && context?.sharedProjectSignal?.() !== memorySignal) ||
          (sharedRequest && request.response?.ok === true && !sharedResultCurrent(request.response.output))) {
        request.response = { type: 'result', sequence, ok: false,
          error: projectRequest ? 'ECOSYSTEM_PROJECT_UNAVAILABLE' : 'ECOSYSTEM_MEMORY_UNAVAILABLE' }
      }
      if (request.response) this.#send(request.response)
      if (memorySignal || sharedRequest) {
        // Do not retain a memory payload in the replay window after delivery.
        request.response = { type: 'result', sequence, ok: false, error: 'ECOSYSTEM_IPC_SEQUENCE_EXPIRED' }
      }
      if (sequence <= this.#lastSequence - REPLAY_WINDOW) this.#requests.delete(sequence)
      if (message.type === 'unregister') this.#wire.socket.destroySoon()
    })
  }

  #checkAccess(message: Record<string, unknown>, context: PsycheActivationContext | undefined): void {
    if (!context?.isActive?.() || context !== this.#context || message.instanceId !== context.instanceId) {
      throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
    }
    if (message.type !== 'request' && message.type !== 'subscribe') return
    const key = protocolKey(coordinate(message.protocol))
    if (!this.#discovery(context).some(offer => protocolKey(offer.protocol) === key &&
        typeof message.operation === 'string' && offer.operations.includes(message.operation))) {
      throw new Error('ECOSYSTEM_CAPABILITY_NOT_DECLARED')
    }
  }

  #discovery(context: PsycheActivationContext) {
    return (context.discoverPublic?.() ?? []).flatMap(offer => {
      const allowed = peerDependencies.get(protocolKey(offer.protocol))
      const operations = allowed ? offer.operations.filter(operation => allowed.includes(operation)) : []
      return operations.length ? [{ protocol: offer.protocol, operations }] : []
    })
  }

  async #dispatch(message: Record<string, unknown>, context: PsycheActivationContext | undefined,
    signal: AbortSignal): Promise<unknown> {
    switch (message.type) {
      case 'unregister':
        // Do not cancel this acknowledgement while draining the connection.
        this.#requests.delete(message.sequence as number)
        await this.#retire()
        return null
      case 'discover': return this.#discovery(context!)
      case 'request': return context!.requestPublic(coordinate(message.protocol), String(message.operation),
        ecosystemWire(message.input), signal)
      case 'availability':
        if (typeof message.available !== 'boolean') throw new Error('ECOSYSTEM_IPC_INVALID_REQUEST')
        context!.setAvailable(coordinate(message.protocol), message.available)
        return null
      case 'cancel': {
        const pending = this.#requests.get(Number(message.targetSequence))
        if (!pending || pending.response || Number(message.targetSequence) >= Number(message.sequence)) return false
        pending.controller.abort()
        return true
      }
      case 'subscribe': return this.#subscribe(context!, message, signal)
      case 'unsubscribe': {
        const controller = this.#subscriptions.get(String(message.subscriptionId))
        controller?.abort()
        return Boolean(controller)
      }
      default: throw new Error('ECOSYSTEM_IPC_INVALID_REQUEST')
    }
  }

  #subscribe(context: PsycheActivationContext, request: Record<string, unknown>, requestSignal: AbortSignal): string {
    const protocol = coordinate(request.protocol)
    if (protocolKey(protocol) !== protocolKey(PSYCHE_PROTOCOLS.state) || request.operation !== 'snapshot') {
      throw new Error('ECOSYSTEM_IPC_SCOPE_REJECTED')
    }
    if (this.#subscriptions.size >= 2) throw new Error('ECOSYSTEM_BUSY')
    const input = ecosystemWire(request.input)
    const subscriptionId = randomUUID()
    const controller = new AbortController()
    this.#subscriptions.set(subscriptionId, controller)
    const signal = AbortSignal.any([controller.signal, context.signal, requestSignal])
    let last: string | undefined
    const tick = async (): Promise<void> => {
      try {
        this.#checkAccess(request, context)
        const output = await context.requestPublic(protocol, 'snapshot', input, signal)
        signal.throwIfAborted()
        this.#checkAccess(request, context)
        const encoded = JSON.stringify(output)
        if (last !== encoded) this.#send({ type: 'state', subscriptionId, instanceId: context.instanceId, output })
        last = encoded
        timer = setTimeout(() => { void tick() }, 500)
        timer.unref()
      } catch { controller.abort() }
    }
    let timer = setTimeout(() => { void tick() }, 0)
    timer.unref()
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      this.#subscriptions.delete(subscriptionId)
      this.#send({ type: 'subscription-ended', subscriptionId, instanceId: context.instanceId })
    }, { once: true })
    return subscriptionId
  }

  #stopRequests(): void {
    for (const request of this.#requests.values()) if (!request.response) request.controller.abort()
    for (const controller of this.#subscriptions.values()) controller.abort()
    // A duplicate from a retired activation cannot replay settings or old discovery.
    this.#requests.clear()
  }
}

import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'

export const COMPONENT = 'roxla.psyche-project-mcp'
export const VERSION = '0.1.3'
const MEMORY = { apiVersion: 'memory.psyche/v1alpha1', kind: 'Memory' }
const SETTINGS = { apiVersion: 'settings.psyche/v1alpha1', kind: 'SettingsContribution' }
const MANIFEST = {
  $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
  manifestVersion: '0.15', id: COMPONENT, name: '心灵项目 MCP', version: VERSION,
  facets: { host: { entry: 'dist/cli.js', apiVersion: 'v1alpha1' } },
  permissions: [{ name: 'capability.public', scope: 'public' }], requires: { contracts: [MEMORY] },
  contributes: { 'x-psyche.capabilities': [{ ...SETTINGS, id: `${COMPONENT}.settings`, name: 'settings',
    spec: { operations: ['read'], fields: [{ key: 'connected', label: '项目桥已连接', type: 'boolean' }] } }] },
}
const LIMIT = 96 * 1024
const MANIFEST_HASH = createHash('sha256').update(JSON.stringify(MANIFEST)).digest('hex')

interface Pairing { endpoint: string; pairingId: string; hostPublicKey: string }

export function readPairing(input: unknown): Pairing {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('PSYCHE_MCP_INVALID_PAIRING')
  const { version, component, endpoint, pairingId, hostPublicKey, expiresAt } = input as Record<string, unknown>
  if (version !== 1 || component !== COMPONENT || typeof endpoint !== 'string' || endpoint.length > 240 ||
      (!/^\\\\\.\\pipe\\psyche-ecosystem-[a-f0-9-]+$/u.test(endpoint) &&
        !(endpoint.startsWith('/') && endpoint.endsWith('/ecosystem.sock') && !endpoint.includes('\0'))) ||
      typeof pairingId !== 'string' || !/^[A-Za-z0-9_-]{32}$/u.test(pairingId) ||
      typeof hostPublicKey !== 'string' || !/^[A-Za-z0-9_-]{59}$/u.test(hostPublicKey) ||
      typeof expiresAt !== 'string' || !(Date.parse(expiresAt) > Date.now())) throw new Error('PSYCHE_MCP_INVALID_PAIRING')
  return { endpoint, pairingId, hostPublicKey }
}

function proof(role: string, epoch: string, nonce: string, pairingId: string | null = null, hash: string | null = null): Buffer {
  return Buffer.from(JSON.stringify(['psyche-ecosystem-ipc', 1, role, epoch, nonce, pairingId, hash]))
}

export type ProjectSnapshot = {
  projectId: string; branchKey: string; name: string; checkpointId: string; revision: number; brief: string
  matches?: { sourceId: string; excerpt: string }[]
  versions?: { revision: number; createdAt: string }[]
  decisions?: { revision: number; createdAt: string; statement: string }[]
  nextBefore?: number | null
}

export type ProjectRequest = { query: string; revision?: number } | { revision: number } |
  { history: true; before?: number } | { decisions: true; revision?: number }
export type SubmissionRequest = { requestId: string; expectedRevision: number; draft: Record<string, string> }
type SubmissionReceipt = { submissionId: string; state: 'pending' | 'approved' | 'rejected' }

const validRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function snapshot(value: unknown): ProjectSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
  const { projectId, branchKey, name, checkpointId, revision, brief, matches, versions, decisions, nextBefore } = value as Record<string, unknown>
  if (typeof projectId !== 'string' || typeof branchKey !== 'string' || typeof name !== 'string' ||
      typeof checkpointId !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision) ||
      typeof brief !== 'string' || brief.length > 2000) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
  const result: ProjectSnapshot = { projectId, branchKey, name, checkpointId, revision, brief }
  if (versions !== undefined) {
    if (!Array.isArray(versions) || versions.length > 16 || (nextBefore !== null && !validRevision(nextBefore))) {
      throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
    }
    result.versions = versions.map(item => {
      if (!item || !validRevision(item.revision) || typeof item.createdAt !== 'string' || item.createdAt.length > 40) {
        throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      }
      return { revision: item.revision, createdAt: item.createdAt }
    })
    result.nextBefore = nextBefore
  }
  if (decisions !== undefined) {
    if (!Array.isArray(decisions) || decisions.length > 12) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
    result.decisions = decisions.map(item => {
      if (!item || !validRevision(item.revision) || typeof item.createdAt !== 'string' || item.createdAt.length > 40 ||
          typeof item.statement !== 'string' || item.statement.length > 260) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      return { revision: item.revision, createdAt: item.createdAt, statement: item.statement }
    })
  }
  if (matches === undefined) return result
  if (!Array.isArray(matches) || matches.length > 8) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
  result.matches = matches.map(value => {
    if (!value || typeof value.sourceId !== 'string' || !/^src_[a-z0-9]{4,116}$/iu.test(value.sourceId) ||
        typeof value.excerpt !== 'string' || value.excerpt.length > 480) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
    return { sourceId: value.sourceId as string, excerpt: value.excerpt as string }
  })
  return result
}

export class ProjectPeer {
  readonly #socket: Socket
  readonly #pending = new Map<number, (value: unknown, error?: string) => void>()
  readonly #ready: Promise<void>
  #epoch = ''
  #instance: string | null = null
  #active = false
  #sequence = 0

  constructor(key: KeyObject, pairing: Pairing) {
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('PSYCHE_MCP_INVALID_KEY')
    const host = createPublicKey({ key: Buffer.from(pairing.hostPublicKey, 'base64url'), format: 'der', type: 'spki' })
    const socket = this.#socket = createConnection({ path: pairing.endpoint })
    this.#ready = new Promise((resolve, reject) => {
      const handshake = setTimeout(() => socket.destroy(new Error('PSYCHE_MCP_IPC_TIMEOUT')), 6_000)
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let rest: Buffer = Buffer.alloc(0)
      let registered = false
      socket.once('error', () => reject(new Error('PSYCHE_MCP_IPC_UNAVAILABLE')))
      socket.once('close', () => {
        clearTimeout(handshake)
        this.#deactivate('ECOSYSTEM_IPC_DISCONNECTED')
        reject(new Error('PSYCHE_MCP_IPC_UNAVAILABLE'))
      })
      socket.on('data', (chunk: Buffer) => {
        try {
          let offset = 0
          while (offset < chunk.length && !socket.destroyed) {
            const end = chunk.indexOf(10, offset)
            const part = chunk.subarray(offset, end < 0 ? chunk.length : end)
            if (rest.length + part.length > LIMIT) throw new Error('PSYCHE_MCP_IPC_FRAME_LIMIT')
            rest = rest.length === 0 ? part : Buffer.concat([rest, part])
            if (end < 0) break
            const message = JSON.parse(decoder.decode(rest)) as Record<string, unknown>
            rest = Buffer.alloc(0)
            offset = end + 1
            if (!this.#epoch) {
              const { type, version, epoch, nonce, proof: signature } = message
              if (type !== 'challenge' || version !== 1 || typeof epoch !== 'string' || typeof nonce !== 'string' ||
                  typeof signature !== 'string' || !verify(null, proof('host', epoch, nonce), host, Buffer.from(signature, 'base64url'))) {
                throw new Error('PSYCHE_MCP_HOST_PROOF_REJECTED')
              }
              this.#epoch = epoch
              this.#send({ type: 'register', version: 1, pairingId: pairing.pairingId, manifest: MANIFEST,
                proof: sign(null, proof('participant', epoch, nonce, pairing.pairingId, MANIFEST_HASH), key).toString('base64url') })
            } else {
              if (message.epoch !== this.#epoch || message.type === 'error') throw new Error('PSYCHE_MCP_IPC_UNAVAILABLE')
              if (!registered) {
                if (message.type !== 'registered' || typeof message.registrationId !== 'string') throw new Error('PSYCHE_MCP_IPC_UNAVAILABLE')
                registered = true
                clearTimeout(handshake)
                resolve()
              } else this.#receive(message)
            }
          }
        } catch { socket.destroy(new Error('PSYCHE_MCP_IPC_UNAVAILABLE')) }
      })
    })
  }

  registered(): Promise<void> { return this.#ready }

  read(signal: AbortSignal, requested: ProjectRequest | null): Promise<ProjectSnapshot> {
    return this.#request(signal, 'project-context', requested).then(snapshot)
  }

  async submit(signal: AbortSignal, input: SubmissionRequest): Promise<SubmissionReceipt> {
    const output = await this.#request(signal, 'project-submit-checkpoint', input)
    const { submissionId, state } = (output ?? {}) as Record<string, unknown>
    if (typeof submissionId !== 'string' || !/^[a-f0-9-]{36}$/u.test(submissionId) ||
        (state !== 'pending' && state !== 'approved' && state !== 'rejected')) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_UNAVAILABLE')
    return { submissionId, state }
  }

  async #request(signal: AbortSignal, operation: string, input: ProjectRequest | SubmissionRequest | null): Promise<unknown> {
    await this.#ready
    signal.throwIfAborted()
    const instanceId = this.#instance
    if (!this.#active || !instanceId || this.#socket.destroyed) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
    if (this.#pending.size >= 4) throw new Error('ECOSYSTEM_BUSY')
    const sequence = ++this.#sequence
    return new Promise((resolve, reject) => {
      const end = (value: unknown, error?: string): void => {
        this.#pending.delete(sequence)
        signal.removeEventListener('abort', cancel)
        clearTimeout(timer)
        if (error || instanceId !== this.#instance || !this.#active) reject(new Error(error ?? 'ECOSYSTEM_ACTIVATION_EXPIRED'))
        else resolve(value)
      }
      const cancel = (): void => {
        end(null, 'ECOSYSTEM_TASK_CANCELLED')
        if (this.#instance === instanceId && !this.#socket.destroyed) this.#send({ type: 'cancel',
          sequence: ++this.#sequence, targetSequence: sequence, instanceId })
      }
      const timer = setTimeout(cancel, 16_000)
      timer.unref()
      this.#pending.set(sequence, end)
      signal.addEventListener('abort', cancel, { once: true })
      this.#send({ type: 'request', sequence, instanceId, protocol: MEMORY, operation, input })
    })
  }

  close(): void { this.#socket.destroy() }

  #send(frame: object): void {
    this.#socket.write(`${JSON.stringify({ ...frame, epoch: this.#epoch })}\n`)
  }

  #deactivate(reason: string): void {
    this.#active = false
    this.#instance = null
    for (const complete of this.#pending.values()) complete(null, reason)
  }

  #receive(frame: Record<string, unknown>): void {
    const task = (output: unknown) => this.#send({ type: 'task-result', requestId: frame.requestId, ok: true, output })
    if (frame.type === 'activate' && typeof frame.instanceId === 'string' && this.#instance === null) {
      this.#instance = frame.instanceId
      task(null)
    } else if (frame.type === 'active' && frame.instanceId === this.#instance) this.#active = true
    else if (frame.type === 'deactivate' && frame.instanceId === this.#instance) {
      this.#deactivate('ECOSYSTEM_ACTIVATION_EXPIRED')
      task(null)
    } else if (frame.type === 'invoke') {
      const protocol = frame.protocol as Partial<typeof SETTINGS> | null | undefined
      if (frame.instanceId === this.#instance && frame.operation === 'read' && frame.input === null &&
          protocol?.kind === SETTINGS.kind && protocol.apiVersion === SETTINGS.apiVersion) task({ connected: this.#active })
      else this.#send({ type: 'task-result', requestId: frame.requestId, ok: false, error: 'ECOSYSTEM_CAPABILITY_NOT_DECLARED' })
    } else if (frame.type === 'result' && typeof frame.sequence === 'number') {
      const error = typeof frame.error === 'string' && /^ECOSYSTEM_[A-Z_]+$/u.test(frame.error) ? frame.error : 'ECOSYSTEM_PROJECT_UNAVAILABLE'
      this.#pending.get(frame.sequence)?.(frame.output, frame.ok === true ? undefined : error)
    }
  }
}

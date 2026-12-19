import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EcosystemPeer, type PeerPairing } from './ecosystem-peer.js'
import { IPC_VERSION, ipcPublicKey } from './ecosystem-ipc-wire.js'
import type { EcosystemRuntime } from './ecosystem-runtime.js'

const PAIRING_TTL = 180_000
const CONNECTION_LIMIT = 12

export class EcosystemIpc {
  readonly #runtime: EcosystemRuntime
  readonly #ready: () => boolean
  readonly #peers = new Set<EcosystemPeer>()
  readonly #pairings = new Map<string, PeerPairing>()
  #server?: Server
  #starting?: Promise<{ endpoint: string; hostPublicKey: string }>
  #closed = false

  constructor(runtime: EcosystemRuntime, ready: () => boolean) {
    this.#runtime = runtime
    this.#ready = ready
  }

  async pair(component: unknown, publicKey: unknown, current: () => boolean = this.#ready) {
    if (this.#closed || !this.#ready()) throw new Error('ECOSYSTEM_NOT_READY')
    if (typeof component !== 'string' || !/^[a-z0-9][a-z0-9.-]{2,119}$/.test(component) ||
        ['roxla.psyche-qq', 'roxla.psyche-core-state', 'roxla.psyche-core-memory', 'roxla.psyche-web',
          'roxla.psyche-dsh-page-tool'].includes(component)) {
      throw new Error('ECOSYSTEM_IPC_SCOPE_REJECTED')
    }
    const key = ipcPublicKey(publicKey)
    const host = await (this.#starting ??= this.#listen().catch((cause) => {
      this.#starting = undefined
      throw cause
    }))
    if (this.#closed || !this.#ready()) throw new Error('ECOSYSTEM_NOT_READY')
    const now = performance.now()
    if (!current()) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
    for (const [id, pairing] of this.#pairings) if (pairing.expires <= now) this.#pairings.delete(id)
    if (this.#pairings.size >= CONNECTION_LIMIT) throw new Error('ECOSYSTEM_BUSY')
    const pairingId = randomBytes(24).toString('base64url')
    this.#pairings.set(pairingId, { component, key, expires: now + PAIRING_TTL })
    return { version: IPC_VERSION, component, pairingId, ...host, expiresAt: new Date(Date.now() + PAIRING_TTL).toISOString(),
      fingerprint: createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex') }
  }

  async disconnect(id: string, revision: unknown): Promise<void> {
    const peer = [...this.#peers].find(item => item.registrationId() === id)
    if (!peer) throw new Error('ECOSYSTEM_PARTICIPANT_MISSING')
    if (this.#runtime.list().find(item => item.id === id)?.revision !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    await peer.close()
  }

  async dispose(): Promise<void> {
    this.#closed = true
    this.#pairings.clear()
    const peers = Promise.all([...this.#peers].map(peer => peer.close()))
    await this.#starting?.catch(() => {})
    if (this.#server?.listening) await new Promise<void>(resolve => this.#server!.close(() => resolve()))
    await peers
  }

  async #listen() {
    const dir = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'psyche-'))
    const endpoint = dir ? join(dir, 'ecosystem.sock') : `\\\\.\\pipe\\psyche-ecosystem-${randomUUID()}`
    const keys = generateKeyPairSync('ed25519')
    const server = createServer(socket => {
      if (this.#closed || !this.#ready() || this.#peers.size >= CONNECTION_LIMIT) return socket.destroy()
      const peer = new EcosystemPeer(socket, this.#runtime, keys.privateKey, this.#pairings, () => this.#peers.delete(peer))
      this.#peers.add(peer)
    })
    // Limit accepted connections in the transport even while a prior peer is draining.
    server.maxConnections = CONNECTION_LIMIT
    const tidy = (): void => {
      if (dir) { try { rmdirSync(dir) } catch { /* the runtime may already have cleaned it */ } }
    }
    try {
      await once(server.listen(endpoint), 'listening')
    } catch {
      tidy()
      throw new Error('ECOSYSTEM_IPC_LISTEN_FAILED')
    }
    server.once('close', tidy)
    server.on('error', () => { void this.dispose() })
    this.#server = server
    server.unref()
    return { endpoint, hostPublicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') }
  }
}

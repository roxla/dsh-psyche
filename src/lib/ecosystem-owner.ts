import { createHash, randomUUID, verify, type KeyObject } from 'node:crypto'
import { dataRecord, ecosystemWire } from './ecosystem-manifest.js'
import { ipcPublicKey } from './ecosystem-ipc-wire.js'

const PROOF_LIFETIME = 60_000
const MAX_USED_PROOFS = 256

export class OwnerProofBusyError extends Error {
  readonly retryAfterSeconds: number
  constructor(retryAfterSeconds: number) {
    super('ECOSYSTEM_BUSY')
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/** Trust anchors come from host startup, independently of restored Psyche data. */
type PinConflict = { conflict: true }
export function ownerPublicKeyAtStartup(configured: string | undefined, inherited: string | undefined): string | PinConflict {
  const pin = configured?.trim() ?? ''
  const environmentPin = inherited?.trim() ?? ''
  return pin && environmentPin && pin !== environmentPin ? { conflict: true } : pin || environmentPin
}

export class EcosystemOwner {
  #epoch = randomUUID()
  readonly #used = new Map<string, number>()
  readonly #key?: KeyObject
  readonly #principal?: OwnerPrincipal

  readonly keyFault: 'E_OWNER_KEY_REQUIRED' | 'E_OWNER_KEY_INVALID' | 'E_OWNER_KEY_CONFLICT' | null = null

  constructor(publicKey: string | PinConflict) {
    if (typeof publicKey !== 'string') { this.keyFault = 'E_OWNER_KEY_CONFLICT'; return }
    if (!publicKey) { this.keyFault = 'E_OWNER_KEY_REQUIRED'; return }
    if (publicKey) {
      try {
        this.#key = ipcPublicKey(publicKey)
        const fingerprint = createHash('sha256').update(this.#key.export({ format: 'der', type: 'spki' })).digest('hex')
        this.#principal = Object.freeze({ id: `host:owner:${fingerprint}` })
      } catch { this.keyFault = 'E_OWNER_KEY_INVALID' }
    }
  }

  get principalId(): string | null { return this.#principal?.id ?? null }

  challenge(): { epoch: string; deadline: number } {
    if (!this.#key) throw new Error('ECOSYSTEM_' + this.keyFault?.slice(2))
    return { epoch: this.#epoch, deadline: Math.floor(performance.now()) + PROOF_LIFETIME }
  }

  rotate(): void {
    this.#epoch = randomUUID()
    this.#used.clear()
  }

  verify(command: Record<string, unknown>, proof: unknown): OwnerPrincipal {
    if (!this.#key || !this.#principal) throw new Error('ECOSYSTEM_' + this.keyFault?.slice(2))
    if (!proof) throw new Error('ECOSYSTEM_OWNER_PROOF_REQUIRED')
    const { epoch, deadline, nonce, signature } = dataRecord(proof)
    const now = Math.floor(performance.now())
    if (epoch !== this.#epoch || typeof deadline !== 'number' || !Number.isSafeInteger(deadline) ||
        deadline <= now || deadline > now + PROOF_LIFETIME || typeof nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(nonce) ||
        typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature) || this.#used.has(nonce)) {
      throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
    }
    const data = Buffer.from(JSON.stringify(['psyche-ecosystem-owner/v1', epoch, deadline, nonce, ecosystemWire(command, 64 * 1024)]))
    if (!verify(null, data, this.#key, Buffer.from(signature, 'base64url'))) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
    for (const [id, until] of this.#used) if (until <= now) this.#used.delete(id)
    if (this.#used.size >= MAX_USED_PROOFS) {
      const next = Math.min(...this.#used.values())
      throw new OwnerProofBusyError(Math.max(1, Math.ceil((next - now) / 1000)))
    }
    this.#used.set(nonce, deadline)
    return this.#principal
  }
}

export interface OwnerPrincipal { readonly id: string }

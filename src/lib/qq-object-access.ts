import { randomBytes } from 'node:crypto'
import { qqSessionIdFor, sameQqAccessProof, type QqAccessProof, type QqBridgeTarget } from './qq-bridge.js'

interface AccessBridge {
  accessProof(target: QqBridgeTarget): QqAccessProof | null
}

export class QqObjectAccess {
  readonly #handles = new Map<string, { bridge: AccessBridge; target: QqBridgeTarget; proof: QqAccessProof }>()
  readonly #bridge: () => AccessBridge | null

  constructor(bridge: () => AccessBridge | null) {
    this.#bridge = bridge
  }

  issue(accountId: string, target: QqBridgeTarget): string {
    const bridge = this.#bridge()
    if (bridge === null || accountId === '') return ''
    const proof = bridge.accessProof(target)
    if (proof === null || proof.accountId !== accountId) return ''
    const sessionId = qqSessionIdFor(target, accountId)
    for (const [handle, entry] of this.#handles) {
      if (entry.bridge !== bridge || entry.proof.accountEpoch !== proof.accountEpoch) {
        this.#handles.delete(handle)
      } else if (qqSessionIdFor(entry.target, entry.proof.accountId) === sessionId) {
        if (sameQqAccessProof(proof, entry.proof)) return handle
        this.#handles.delete(handle)
      }
    }
    const handle = randomBytes(18).toString('base64url')
    this.#handles.set(handle, { bridge, target, proof })
    return handle
  }

  resolve(handle: string): { sessionId: string; kind: 'private' | 'group'; id: string } {
    const key = handle.trim()
    const entry = this.#handles.get(key)
    if (entry === undefined) throw new Error('句柄已失效，请刷新列表')
    if (this.#bridge() !== entry.bridge || !sameQqAccessProof(entry.bridge.accessProof(entry.target), entry.proof)) {
      this.#handles.delete(key)
      throw new Error('登录账号或对象授权已变化，请刷新列表')
    }
    return {
      sessionId: qqSessionIdFor(entry.target, entry.proof.accountId),
      kind: entry.target.kind,
      id: entry.target.kind === 'private' ? entry.target.userId : entry.target.groupId,
    }
  }

  async read<T>(handle: string, get: (sessionId: string) => Promise<T>): Promise<T> {
    const { sessionId } = this.resolve(handle)
    try {
      return await get(sessionId)
    } finally {
      this.resolve(handle)
    }
  }
}

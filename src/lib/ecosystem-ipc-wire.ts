import { createPublicKey, type KeyObject } from 'node:crypto'
import type { Socket } from 'node:net'
import { TextDecoder } from 'node:util'
import { dataRecord } from './ecosystem-manifest.js'

export const IPC_VERSION = 1
const FRAME_LIMIT = 96 * 1024

export function ipcProof(role: 'host' | 'participant', epoch: string, nonce: string,
  pairingId?: string, manifestHash?: string): Buffer {
  return Buffer.from(JSON.stringify(['psyche-ecosystem-ipc', IPC_VERSION, role, epoch, nonce,
    pairingId ?? null, manifestHash ?? null]))
}

export function ipcPublicKey(input: unknown): KeyObject {
  if (typeof input !== 'string' || !/^[A-Za-z0-9_-]{59}$/.test(input)) throw new Error('ECOSYSTEM_IPC_INVALID_KEY')
  const key = createPublicKey({ key: Buffer.from(input, 'base64url'), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519' || key.export({ format: 'der', type: 'spki' }).toString('base64url') !== input) {
    throw new Error('ECOSYSTEM_IPC_INVALID_KEY')
  }
  return key
}

export function ipcError(cause: unknown): string {
  const code = cause instanceof Error ? cause.message : ''
  return /^ECOSYSTEM_[A-Z_]{1,64}$/.test(code) ? code : 'ECOSYSTEM_IPC_FAILED'
}

export class EcosystemIpcWire {
  readonly socket: Socket

  constructor(socket: Socket, onFrame: (message: Record<string, unknown>) => void) {
    this.socket = socket
    let remainder: Buffer = Buffer.alloc(0)
    let budget = 2 * FRAME_LIMIT
    let observedAt = performance.now()
    const utf8 = new TextDecoder('utf-8', { fatal: true })
    socket.on('error', () => socket.destroy())
    socket.on('data', (chunk: Buffer) => {
      const now = performance.now()
      budget = Math.min(2 * FRAME_LIMIT, budget + (now - observedAt) * 128) - chunk.length
      observedAt = now
      if (budget < 0) return socket.destroy()
      let offset = 0
      try {
        while (offset < chunk.length && !socket.destroyed) {
          const end = chunk.indexOf(10, offset)
          const data = chunk.subarray(offset, end < 0 ? chunk.length : end)
          if (remainder.length + data.length > FRAME_LIMIT) throw new Error('ECOSYSTEM_IPC_FRAME_LIMIT')
          remainder = remainder.length > 0 ? Buffer.concat([remainder, data]) : data
          if (end < 0) break
          onFrame(dataRecord(JSON.parse(utf8.decode(remainder))))
          remainder = Buffer.alloc(0)
          offset = end + 1
        }
      } catch { socket.destroy() }
    })
  }

  send(frame: object): boolean {
    if (this.socket.destroyed || !this.socket.writable) return false
    const encoded = Buffer.from(`${JSON.stringify(frame)}\n`)
    if (encoded.length > FRAME_LIMIT || this.socket.writableLength + encoded.length > 2 * FRAME_LIMIT) {
      this.socket.destroy()
      return false
    }
    this.socket.write(encoded)
    return true
  }
}

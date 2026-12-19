import type { PsycheCapabilityRuntime } from 'dsh-psyche-contract'
import { QqBridge, type QqBridgeConfig, type QqBridgeDeps } from './business/qq-bridge.js'

export const QQ_LOCAL_CHANNEL = Symbol.for('roxla.psyche-qq.local-channel.v1')

/** The selected participant owns one bridge for its current host connection lease. */
export class QqChannelActivation {
  readonly #current: () => boolean
  #bridge: QqBridge | null = null
  #closing: Promise<void> | null = null

  constructor(current: () => boolean) {
    this.#current = current
  }

  open(config: QqBridgeConfig, deps: QqBridgeDeps): QqBridge {
    if (!this.#current()) throw new Error('QQ_PARTICIPANT_INACTIVE')
    if (this.#bridge) throw new Error('QQ_PARTICIPANT_BRIDGE_BUSY')
    const bridge = new QqBridge(config, { ...deps, businessAllowed: () => this.#current() && deps.businessAllowed?.() !== false })
    this.#bridge = bridge
    return bridge
  }

  release(bridge = this.#bridge): Promise<void> {
    if (!bridge || bridge !== this.#bridge) return Promise.resolve()
    this.#closing ??= bridge.close().then(() => {
      this.#bridge = null
      this.#closing = null
    })
    return this.#closing
  }

  status() {
    const bridge = this.#bridge
    return { connected: this.#current() && bridge?.transportStatus() === 'connected',
      accountVerified: this.#current() && Boolean(bridge?.verifiedAccount()) }
  }
}

export function readQqChannelActivation(runtime: PsycheCapabilityRuntime): QqChannelActivation | null {
  // Independently installed packages share the versioned symbol in the same host process.
  const channel = (runtime as PsycheCapabilityRuntime & { [QQ_LOCAL_CHANNEL]?: QqChannelActivation })[QQ_LOCAL_CHANNEL]
  return channel && typeof channel.open === 'function' && typeof channel.release === 'function' ? channel : null
}

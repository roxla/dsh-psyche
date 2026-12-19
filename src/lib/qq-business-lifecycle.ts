import type { InitSnapshot } from './persona-init.js'
import { RuntimeActivation } from './runtime-activation.js'

export type QqBlockedReason =
  | 'disabled' | 'paused' | 'boot-pending' | 'host-agents-missing' | 'tool-guard-missing' | 'restore-pending'
  | 'participant-unavailable'
  | 'persona-unavailable' | 'persona-uninitialized' | 'persona-initializing' | 'persona-identity-drift'
  | 'persona-damaged' | 'persona-unverified'
  | 'shutdown-failed'

export type QqBusinessStatus = { identity: string; authority?: object | null } | { reason: QqBlockedReason }

export function checkQqBusiness(options: {
  enabled: boolean
  paused: boolean
  ready: boolean
  agents: boolean
  toolGuard: boolean
  participantReady?: boolean
  authority?: object | null
  restorePending(): boolean
  persona(): InitSnapshot | null
}): QqBusinessStatus {
  if (!options.enabled) return { reason: 'disabled' }
  if (options.paused) return { reason: 'paused' }
  if (!options.ready) return { reason: 'boot-pending' }
  if (!options.agents) return { reason: 'host-agents-missing' }
  if (!options.toolGuard) return { reason: 'tool-guard-missing' }
  if (options.participantReady === false) return { reason: 'participant-unavailable' }
  try {
    if (options.restorePending()) return { reason: 'restore-pending' }
  } catch {
    return { reason: 'restore-pending' }
  }
  let snapshot: InitSnapshot | null
  try { snapshot = options.persona() } catch { snapshot = null }
  if (snapshot === null) return { reason: 'persona-unavailable' }
  if (snapshot.state !== 'locked') return { reason: `persona-${snapshot.state}` }
  if (snapshot.personaId !== 'main' || snapshot.claim !== null || snapshot.hashMatches !== true ||
      !snapshot.identityHash || !snapshot.lockedAt) return { reason: 'persona-unverified' }
  return { identity: snapshot.identityHash, authority: options.authority }
}

/** Ties factory resources to a particular inspected persona and invalidates them before draining. */
export class QqBusinessLifecycle extends RuntimeActivation<QqBlockedReason> {}

/** Keep a manual pause in force while a previous activation drains. */
export class QqConnectionControl {
  #paused = false
  #revision = 0

  get paused(): boolean { return this.#paused }

  pause(): void {
    ++this.#revision
    this.#paused = true
  }

  async resume(isCurrent: () => boolean, reconcile: () => Promise<void>, reconnect?: () => void): Promise<void> {
    if (!isCurrent()) throw new Error('E_OWNER_RESULT_EXPIRED')
    const revision = ++this.#revision
    const check = () => {
      if (revision !== this.#revision) throw new Error('QQ_CONNECTION_SUPERSEDED')
      if (!isCurrent()) throw new Error('E_OWNER_RESULT_EXPIRED')
    }
    // Another caller awaiting the same drain can also start the bridge once unpaused.
    if (this.#paused) {
      await reconcile()
      check()
      this.#paused = false
    }
    await reconcile()
    if (reconnect) {
      check()
      reconnect()
    }
  }
}

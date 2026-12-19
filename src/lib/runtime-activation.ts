export type ActivationState<Reason extends string> =
  | { identity: string; authority?: object | null }
  | { reason: Reason | 'disabled' | 'shutdown-failed' }

/** Invalidates work from a retiring activation before waiting for resource disposal. */
export class RuntimeActivation<Reason extends string> {
  readonly #check: () => ActivationState<Reason>
  readonly #invalidate?: () => void
  #active: { identity: string; authority?: object | null; stop: () => Promise<void> } | null = null
  #draining: Promise<void> | null = null
  #disposed = false
  #stopFailed = false

  constructor(check: () => ActivationState<Reason>, invalidate?: () => void) {
    this.#check = check
    this.#invalidate = invalidate
  }

  status(): ActivationState<Reason> {
    return this.#disposed ? { reason: 'disabled' } : this.#stopFailed ? { reason: 'shutdown-failed' } : this.#check()
  }

  async reconcile(start: (isCurrent: () => boolean) => () => Promise<void>): Promise<void> {
    const status = this.status()
    if (this.#active && ('reason' in status || this.#active.identity !== status.identity ||
        this.#active.authority !== status.authority)) this.#retire()
    if (this.#draining) {
      await this.#draining
      return this.reconcile(start)
    }
    if (this.#active || 'reason' in status) return
    const grant = { ...status, stop: async () => {} }
    this.#active = grant
    try {
      grant.stop = start(() => {
        if (this.#active !== grant) return false
        const current = this.status()
        if ('identity' in current && current.identity === grant.identity && current.authority === grant.authority) return true
        this.#retire()
        return false
      })
    } catch (error) {
      if (this.#active === grant) this.#active = null
      throw error
    }
  }

  #retire(): void {
    const active = this.#active
    if (!active) return
    this.#active = null
    try { this.#invalidate?.() } catch { this.#stopFailed = true }
    this.#draining = Promise.resolve().then(active.stop).catch(() => {
      this.#stopFailed = true
    }).finally(() => { this.#draining = null })
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#retire()
    await this.#draining
  }
}

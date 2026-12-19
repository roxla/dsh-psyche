// Stop can arrive before synthesis. Cover the signed request lifetime without
// evicting live cancellations. Excess requests temporarily close this lane.
export class VoiceCancellations {
  readonly #owners = new WeakMap<AbortSignal, Map<string, number>>()

  stop(owner:AbortSignal, key:string) {
    const now = performance.now()
    const stopped = this.#owners.get(owner) ?? new Map<string, number>()
    for (const [id, expiry] of stopped) if (expiry <= now) stopped.delete(id)
    stopped.set(stopped.size >= 256 && !stopped.has(key) ? '*' : key, now + 120_000)
    this.#owners.set(owner, stopped)
  }

  check(owner:AbortSignal, key:string) {
    const stopped = this.#owners.get(owner)
    if (stopped && Math.max(stopped.get(key) ?? 0, stopped.get('*') ?? 0) > performance.now()) {
      throw new Error('ECOSYSTEM_TASK_CANCELLED')
    }
  }
}

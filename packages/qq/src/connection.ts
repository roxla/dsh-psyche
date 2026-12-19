import { openOneBotSocket, subscribeOneBotSocket, type OneBotEndpoint, type OneBotSocket } from './onebot11.js'

type ConnectionTimer = 'handshake' | 'stability' | 'reconnect'

/** Own the single main socket, its listeners, and all timers for opening/reopening it. */
export class QqOneBotConnection {
  readonly #schedule: (callback: () => void, delayMs: number) => unknown
  readonly #cancel: (handle: unknown) => void
  readonly #timers = new Map<ConnectionTimer, { handle?: unknown }>()
  #active: { socket: OneBotSocket; endpoint: OneBotEndpoint; unsubscribe?: () => void } | null = null

  constructor(timers: { setTimeout?: (callback: () => void, delayMs: number) => unknown; clearTimeout?: (handle: unknown) => void }) {
    this.#schedule = timers.setTimeout ?? setTimeout
    this.#cancel = timers.clearTimeout ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  get socket(): OneBotSocket | null { return this.#active?.socket ?? null }
  get endpoint(): OneBotEndpoint | null { return this.#active?.endpoint ?? null }

  open(create: new (url: string) => unknown, endpoint: OneBotEndpoint): OneBotSocket {
    if (this.#active) throw new Error('QQ_ONEBOT_CONNECTION_ACTIVE')
    const socket = openOneBotSocket(create, endpoint)
    this.#active = { socket, endpoint: { ...endpoint } }
    return socket
  }

  listen(socket: OneBotSocket, handlers: Record<string, (...args: any[]) => void>): void {
    const active = this.#active
    if (!active || active.socket !== socket || active.unsubscribe) throw new Error('QQ_ONEBOT_CONNECTION_EXPIRED')
    const guarded = Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, (...args: unknown[]) => {
      if (this.#active === active) handler(...args)
    }]))
    try {
      const unsubscribe = subscribeOneBotSocket(socket, guarded)
      if (this.#active === active) active.unsubscribe = unsubscribe
      else unsubscribe()
    } catch (error) {
      // A synchronous close handler may already own a replacement or a reconnect timer.
      if (this.#active !== active) return
      this.release(true)
      throw error
    }
  }

  setTimer(name: ConnectionTimer, callback: () => void, delayMs: number): void {
    this.clearTimer(name)
    const timer: { handle?: unknown } = {}
    this.#timers.set(name, timer)
    timer.handle = this.#schedule(() => {
      if (this.#timers.get(name) !== timer) return
      this.#timers.delete(name)
      callback()
    }, delayMs)
  }

  clearTimer(name: ConnectionTimer): void {
    const timer = this.#timers.get(name)
    if (!timer) return
    this.#timers.delete(name)
    this.#cancel(timer.handle)
  }

  release(close: boolean): void {
    const active = this.#active
    this.#active = null
    for (const timer of this.#timers.keys()) this.clearTimer(timer)
    try { active?.unsubscribe?.() } finally {
      if (close) {
        try { active?.socket.close() } catch { /* the connection is already fenced */ }
      }
    }
  }
}

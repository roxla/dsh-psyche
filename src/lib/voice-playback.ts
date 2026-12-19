import type { VoiceFrameSink } from './ecosystem-voice.js'

function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

type Packet = { wave: string; frame: number; done: false } | { wave?: string; frame: number; done: true }

/** One in-process producer, one authenticated reader. Pulling N+1 acknowledges N. */
export class VoicePlayback {
  readonly #stop: AbortController
  readonly #signal: AbortSignal
  #next = pending<Packet>()
  #ack?: ReturnType<typeof pending<void>>
  #expected = 0
  #reading = false
  #started = false
  #ended = false
  #timer?: ReturnType<typeof setTimeout>

  constructor(stop: AbortController, owner: AbortSignal, release: () => void) {
    this.#stop = stop
    this.#signal = AbortSignal.any([stop.signal, owner])
    const close = () => {
      clearTimeout(this.#timer)
      this.#ended = true
      this.#ack?.resolve()
      this.#next.resolve({ frame: this.#expected, done: true })
      release()
    }
    if (this.#signal.aborted) close()
    else this.#signal.addEventListener('abort', close, { once: true })
  }

  async produce(synthesize: (emit: VoiceFrameSink) => Promise<string>): Promise<void> {
    if (this.#ended) return
    if (this.#started) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
    this.#started = true
    try {
      const full = await synthesize(async (wave, index, signal) => {
        if (this.#ended || this.#ack || signal.aborted || index !== this.#expected) throw new Error('ECOSYSTEM_TASK_CANCELLED')
        const ack = pending<void>()
        this.#ack = ack
        const cancel = () => this.#stop.abort()
        signal.addEventListener('abort', cancel, { once: true })
        this.#next.resolve({ wave: wave.toString('base64'), frame: index, done: false })
        this.#timer = setTimeout(cancel, 8_000)
        try {
          await ack.promise
          if (this.#ended || signal.aborted) throw new Error('ECOSYSTEM_TASK_CANCELLED')
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      })
      if (this.#ended) return
      this.#next.resolve({ frame: this.#expected, done: true, ...(this.#expected === 0 ? { wave: full } : {}) })
    } catch {
      this.#stop.abort()
    }
  }

  async pull(frame: number): Promise<Packet> {
    if (this.#reading || this.#ended || frame !== this.#expected) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
    this.#reading = true
    try {
      if (frame > 0) {
        clearTimeout(this.#timer)
        this.#next = pending<Packet>()
        this.#ack?.resolve()
        this.#ack = undefined
      }
      const packet = await this.#next.promise
      if (this.#signal.aborted || packet.frame !== frame) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      if (packet.done) this.#ended = true
      this.#expected++
      return packet
    } finally {
      this.#reading = false
    }
  }
}

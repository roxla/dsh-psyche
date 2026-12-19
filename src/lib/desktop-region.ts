// Consume existing, authorized Vision Control results. No capture or model dispatch.
export interface RegionCall {
  name: string
  token?: symbol
  definition?: object
  agent?: { session?: object }
  arguments?: unknown
  signal?: AbortSignal
}

type Sample = { digest: string; region: string; definition: object }
type Result = { isError?: boolean; value?: unknown }

function regionKey(input: unknown, output: boolean): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const data = input as Record<string, unknown>
  const width = output ? data.width : data.w
  const height = output ? data.height : data.h
  const side = !output && data.maxSide === undefined ? 320 : data.maxSide
  const dimensions = [data.x, data.y, width, height, side]
  if (!dimensions.every(Number.isSafeInteger) || Number(width) < 1 || Number(height) < 1 || Number(side) < 16) return null
  return dimensions.join(',')
}

export class DesktopRegionComparison {
  readonly #expires = performance.now() + 60_000
  readonly #timer: NodeJS.Timeout
  readonly #signal: AbortSignal
  #pending?: { token: symbol; region: string; definition: object }
  #previous?: Sample
  #status: 'waiting' | 'initial' | 'changed' | 'stable' | 'unavailable' = 'waiting'
  #closed = false

  readonly definition: object

  constructor(signal: AbortSignal, definition: object) {
    this.definition = definition
    this.#signal = signal
    this.#timer = setTimeout(this.close, 60_000)
    this.#timer.unref()
    if (signal.aborted) this.close()
    else signal.addEventListener('abort', this.close, { once: true })
  }

  close = () => {
    this.#closed = true
    clearTimeout(this.#timer)
    this.#signal.removeEventListener('abort', this.close)
    this.#pending = undefined
    this.#previous = undefined
  }

  remainingMs() {
    return this.#closed ? 0 : Math.max(0, Math.floor(this.#expires - performance.now()))
  }

  status() {
    if (performance.now() >= this.#expires) this.close()
    return this.#closed ? null : this.#status
  }

  begin(call: RegionCall) {
    if (!this.status()) return
    const region = regionKey(call.arguments, false)
    this.#pending = undefined
    if (!region || !call.definition || typeof call.token !== 'symbol' || call.signal?.aborted) {
      this.#unavailable()
      return
    }
    this.#pending = { region, definition: call.definition, token: call.token }
  }

  finish(call: RegionCall, result: Result) {
    const pending = this.#pending
    if (!pending || pending.token !== call.token || !this.status()) return
    this.#pending = undefined
    const { region, definition } = pending
    if (result?.isError !== false || call.definition !== definition || call.signal?.aborted ||
        regionKey(result.value, true) !== region) return this.#unavailable()
    const digest = (result.value as { digest?: unknown }).digest
    if (typeof digest !== 'string' || !/^[0-9a-f]{16}$/u.test(digest)) return this.#unavailable()
    const previous = this.#previous
    this.#status = !previous || previous.region !== region || previous.definition !== definition
      ? 'initial' : previous.digest === digest ? 'stable' : 'changed'
    this.#previous = { digest, region, definition }
  }

  #unavailable() {
    this.#previous = undefined
    this.#status = 'unavailable'
  }
}

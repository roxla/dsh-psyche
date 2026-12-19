import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createQqProvider, resolveQqConnectionProvider, type QqConnectionProvider } from './provider.js'
import { oneBotAccountId, oneBotEndpointLabel } from './onebot11.js'
import { maskQqId } from './account-label.js'

export interface QqConnectionChoice {
  provider: QqConnectionProvider
  wsUrl: string
  token: string
  account: string
}

interface ProviderFile {
  v: 1
  revision: number
  saved: QqConnectionChoice | null
  effective: QqConnectionChoice | null
  stopped: boolean
}

interface AccountActivation {
  current(): boolean
  resume(): void
}

interface SwitchAttempt {
  choice: QqConnectionChoice
  phase: 'stopping' | 'verifying'
  resolve: () => void
  reject: (error: Error) => void
  cancelled?: boolean
  login?: { account: string; activation?: AccountActivation }
  connected: boolean
  authorized(): boolean
}

function isChoice(value: unknown): value is QqConnectionChoice {
  if (value === null || typeof value !== 'object') return false
  const choice = value as Partial<QqConnectionChoice>
  return typeof choice.provider === 'string' && resolveQqConnectionProvider(choice.provider) === choice.provider &&
    typeof choice.wsUrl === 'string' && typeof choice.token === 'string' && typeof choice.account === 'string'
}

function publicChoice(choice: QqConnectionChoice | null) {
  return choice && { provider: choice.provider, endpoint: oneBotEndpointLabel(choice.wsUrl),
    account: maskQqId(choice.account), tokenConfigured: choice.token !== '' }
}

export class QqProviderSwitch {
  readonly file: string
  readonly fallback: QqConnectionChoice
  readonly snowlumaHome: () => string
  #file: ProviderFile = { v: 1, revision: 0, saved: null, effective: null, stopped: false }
  #fileText: string | null = null
  #pending: SwitchAttempt | null = null
  #failure: string | null = null
  #invalid = false

  constructor(file: string, fallback: QqConnectionChoice, snowlumaHome: () => string) {
    this.file = file
    this.fallback = fallback
    this.snowlumaHome = snowlumaHome
    try {
      const text = readFileSync(file, 'utf8')
      const data = JSON.parse(text) as Partial<ProviderFile>
      if (data.v !== 1 || !Number.isSafeInteger(data.revision) || data.revision! < 0 ||
          typeof data.stopped !== 'boolean' || (data.saved !== null && !isChoice(data.saved)) ||
          (data.effective !== null && !isChoice(data.effective))) throw new Error('QQ_PROVIDER_FILE_INVALID')
      this.#file = data as ProviderFile
      this.#fileText = text
      if (this.#file.stopped) this.#failure = 'interrupted'
    } catch (error) {
      this.#invalid = (error as NodeJS.ErrnoException).code !== 'ENOENT'
    }
  }

  view() {
    const effective = this.#file.effective ?? this.fallback
    const saved = this.#file.saved
    return {
      revision: this.#file.revision,
      saved: publicChoice(this.#file.saved ?? this.fallback),
      pending: publicChoice(this.#pending?.choice ?? (saved && JSON.stringify(saved) !== JSON.stringify(effective) ? saved : null)),
      effective: publicChoice(effective),
      phase: this.#invalid ? 'stopped' : this.#pending?.phase ?? (this.#file.stopped ? 'stopped' : 'idle'),
      failure: this.#invalid ? 'configuration-unreadable' : this.#failure,
    }
  }

  activation() {
    const attempt = this.#pending?.phase === 'verifying' && !this.#pending.cancelled ? this.#pending : null
    return { choice: attempt?.choice ?? this.#file.effective ?? this.fallback, attempt }
  }

  get canConnect(): boolean { return !this.#invalid && (!this.#file.stopped || (this.#pending?.phase === 'verifying' && !this.#pending.cancelled)) }
  get trafficAllowed(): boolean { return !this.#invalid && !this.#file.stopped && this.#pending === null }

  save(value: Record<string, unknown>): void {
    this.#editable(value.revision)
    const provider = typeof value.provider === 'string' ? resolveQqConnectionProvider(value.provider) : null
    if (provider === null || value.provider !== provider) throw new Error('QQ_PROVIDER_INVALID')
    const read = (input: unknown, limit: number, code: string) => {
      if (input === undefined) return ''
      if (typeof input !== 'string' || input.length > limit || (input && !input.trim())) throw new Error(code)
      return input.trim()
    }
    const wsUrl = read(value.wsUrl, 2048, 'QQ_PROVIDER_ENDPOINT_INVALID')
    const account = read(value.account, 20, 'QQ_PROVIDER_ACCOUNT_INVALID')
    const supplied = read(value.token, 4096, 'QQ_PROVIDER_TOKEN_INVALID')
    if ((value.clearToken !== undefined && typeof value.clearToken !== 'boolean') || (value.clearToken && supplied)) {
      throw new Error('QQ_PROVIDER_TOKEN_INVALID')
    }
    const previous = this.#file.saved ?? this.#file.effective ?? this.fallback
    const sameTarget = previous.provider === provider && previous.wsUrl === wsUrl && previous.account === account
    const token = supplied || (sameTarget && !value.clearToken ? previous.token : '')
    const choice = { provider, wsUrl, token, account }
    this.#preflight(choice)
    this.#persist({ ...this.#file, saved: choice })
  }

  async apply(revision: unknown, useSaved: boolean, lifecycle: {
    stop(): Promise<void>
    connect(): Promise<void>
    failure(): string | null
    isCurrent?(): boolean
    signal?: AbortSignal
  }, timeoutMs = 18000): Promise<void> {
    const authorized = () => !lifecycle.signal?.aborted && lifecycle.isCurrent?.() !== false
    if (!authorized()) throw new Error('QQ_PROVIDER_AUTHORIZATION_EXPIRED')
    this.#editable(revision)
    const choice = useSaved ? this.#file.saved : this.#file.effective ?? this.fallback
    if (choice === null) throw new Error('QQ_PROVIDER_DRAFT_REQUIRED')
    this.#preflight(choice)
    this.#persist({ ...this.#file, stopped: true })
    this.#failure = null
    let resolve!: () => void
    let reject!: (error: Error) => void
    const ready = new Promise<void>((ok, fail) => { resolve = ok; reject = fail })
    // Cancellation may arrive during the initial drain, before we start awaiting ready.
    void ready.catch(() => {})
    const attempt: SwitchAttempt = { choice, phase: 'stopping', resolve, reject, connected: false, authorized }
    this.#pending = attempt
    const revoke = () => {
      attempt.cancelled = true
      reject(new Error('QQ_PROVIDER_AUTHORIZATION_EXPIRED'))
    }
    lifecycle.signal?.addEventListener('abort', revoke, { once: true })
    let timeout: ReturnType<typeof setTimeout> | null = null
    try {
      await lifecycle.stop()
      if (!authorized()) throw new Error('QQ_PROVIDER_AUTHORIZATION_EXPIRED')
      if (attempt.cancelled) throw new Error('switch-cancelled')
      attempt.phase = 'verifying'
      timeout = setTimeout(() => {
        attempt.cancelled = true
        let reason = null
        try { reason = lifecycle.failure() } catch { /* diagnostics are optional */ }
        reject(new Error(reason ?? 'verification-timeout'))
      }, timeoutMs)
      void lifecycle.connect().then(() => {
        attempt.connected = true
        if (attempt.login) resolve()
      }, reject)
      await ready
      if (!authorized()) throw new Error('QQ_PROVIDER_AUTHORIZATION_EXPIRED')
      if (attempt.cancelled) throw new Error('switch-cancelled')
      const login = attempt.login
      if (!login || login.activation?.current() === false) throw new Error('QQ_PROVIDER_ACCOUNT_CHANGED')
      const effective = { ...choice, account: login.account }
      this.#persist({ ...this.#file, effective, ...(useSaved ? { saved: effective } : {}), stopped: false })
    } catch (error) {
      attempt.phase = 'stopping'
      attempt.cancelled = true
      this.#failure = error instanceof Error && /^[a-zA-Z0-9_-]{1,80}$/.test(error.message) ? error.message : 'switch-failed'
      await lifecycle.stop()
      throw error
    } finally {
      this.#pending = null
      lifecycle.signal?.removeEventListener('abort', revoke)
      if (timeout) clearTimeout(timeout)
    }
    attempt.login?.activation?.resume()
  }

  verified(attempt: SwitchAttempt, account: string, activation?: AccountActivation): boolean {
    if (this.#pending !== attempt || attempt.phase !== 'verifying' || attempt.cancelled || attempt.login) return false
    if (!attempt.authorized()) {
      attempt.reject(new Error('QQ_PROVIDER_AUTHORIZATION_EXPIRED'))
      return false
    }
    if (oneBotAccountId(account) === null || (attempt.choice.account && account !== attempt.choice.account)) return false
    attempt.login = { account, activation }
    if (attempt.connected) attempt.resolve()
    return true
  }

  cancel(): void {
    if (!this.#pending) return
    this.#pending.cancelled = true
    this.#pending.reject(new Error('switch-cancelled'))
  }

  pause(): void {
    if (this.#invalid) return
    this.cancel()
    if (!this.#file.stopped) this.#persist({ ...this.#file, stopped: true })
    this.#failure = 'paused'
  }

  #preflight(choice: QqConnectionChoice): void {
    if (choice.account && oneBotAccountId(choice.account) === null) throw new Error('QQ_PROVIDER_ACCOUNT_INVALID')
    if (choice.wsUrl) {
      let url: URL
      try { url = new URL(choice.wsUrl) } catch { throw new Error('QQ_PROVIDER_ENDPOINT_INVALID') }
      if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash || url.searchParams.has('access_token')) {
        throw new Error('QQ_PROVIDER_ENDPOINT_INVALID')
      }
    }
    const provider = createQqProvider({ id: choice.provider, wsUrl: choice.wsUrl, token: choice.token,
      expectedAccountId: choice.account, snowlumaHome: choice.provider === 'snowluma' ? this.snowlumaHome() : undefined })
    if (provider.resolveEndpoint() === null) throw new Error('QQ_PROVIDER_ENDPOINT_INVALID')
  }

  #editable(revision: unknown): void {
    if (this.#invalid) throw new Error('QQ_PROVIDER_FILE_INVALID')
    if (this.#pending) throw new Error('QQ_PROVIDER_SWITCH_BUSY')
    if (revision !== this.#file.revision) throw new Error('QQ_PROVIDER_REVISION_CONFLICT')
  }

  #persist(next: ProviderFile): void {
    let current: string | null = null
    try { current = readFileSync(this.file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (current !== this.#fileText) throw new Error('QQ_PROVIDER_REVISION_CONFLICT')
    const file = { ...next, revision: this.#file.revision + 1 }
    const text = JSON.stringify(file, null, 2) + '\n'
    const temp = `${this.file}.${randomUUID()}.tmp`
    try {
      const fd = openSync(temp, 'wx', 0o600)
      try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
      renameSync(temp, this.file)
    } finally { rmSync(temp, { force: true }) }
    this.#file = file
    this.#fileText = text
  }
}

import { randomUUID } from 'node:crypto'
import type { AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { PsychePersonaView } from 'dsh-psyche-contract'
import { messageText } from './qq-bridge.js'

const MAX_INPUT = 1_200
const MAX_OUTPUT = 4_000
export const PERSONA_SESSION_PREFIX = 'lb-persona-'

interface HostPersonaOptions {
  create(options: CreateAgentOptions): Promise<AgentHandle>
  bind(sessionId: string, current: () => boolean): Promise<boolean>
  listen(listener: (session: unknown, event: unknown) => void): () => void
  current(): boolean
}

interface PersonaTurn {
  id: string
  input: string
  state: 'running' | 'completed' | 'cancelled' | 'failed'
  text: string
  owner: AbortSignal
  controller: AbortController
  signal: AbortSignal
}

/** A dedicated DSH Agent and its actual session events drive the authorized single conversation. */
export class HostPersonaTurns {
  readonly #options: HostPersonaOptions
  #agent: { owner: AbortSignal; handle: AgentHandle; retiring: boolean; detach(): void } | null = null
  #run: PersonaTurn | null = null
  #work: Promise<void> | null = null
  #draining: Promise<void> | null = null
  #disposing: Promise<void> | null = null

  constructor(options: HostPersonaOptions) { this.#options = options }

  available(): boolean {
    return this.#options.current() && !this.#disposing && !this.#draining && this.#agent?.retiring !== true
  }

  view(owner: AbortSignal, id?: unknown): PsychePersonaView {
    const run = this.#run
    return { available: this.available(),
      turn: run && run.owner === owner && !owner.aborted && (id === undefined || id === run.id)
        ? { id: run.id, state: run.state, text: run.text } : null }
  }

  ownsInput(sessionId: string, messages: readonly unknown[]): boolean {
    const run = this.#run
    if (!run || run.state !== 'running' || run.signal.aborted || !this.#options.current() ||
        this.#agent?.retiring !== false || this.#agent.handle.agent.session.id !== sessionId) return false
    const input = messages.findLast((value): value is { id?: unknown; content?: unknown } => {
      const message = value as { role?: string; source?: { kind?: string } } | null | undefined
      return message?.role === 'user' && message.source?.kind === 'user'
    })
    if (input?.id !== `persona-${run.id}` || !Array.isArray(input.content) || input.content.length !== 1) return false
    return input.content[0]?.type === 'text' && input.content[0].text === run.input
  }

  inputSignal(sessionId: string, messages: readonly unknown[]): AbortSignal | null {
    return this.ownsInput(sessionId, messages) ? this.#run?.signal ?? null : null
  }

  start(owner: AbortSignal, input: unknown, completed?: (input: string, text: string) => void) {
    const text = typeof input === 'string' ? input.trim() : ''
    if (!text || text.length > MAX_INPUT) throw new Error('ECOSYSTEM_PERSONA_INVALID_INPUT')
    if (owner.aborted || !this.#options.current()) throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
    if (this.#work || this.#disposing || this.#draining || this.#agent?.retiring) throw new Error('ECOSYSTEM_PERSONA_BUSY')
    const controller = new AbortController()
    const signal = AbortSignal.any([owner, controller.signal, AbortSignal.timeout(60_000)])
    const run: PersonaTurn = { id: randomUUID(), input: text, state: 'running', text: '', owner, controller, signal }
    this.#run = run
    this.#work = this.#drive(run, text).then(() => {
      if (!signal.aborted && this.#run === run && run.state === 'completed' && this.#options.current()) completed?.(text, run.text)
    }).catch(() => {
      run.text = ''
      run.state = run.signal.aborted ? 'cancelled' : 'failed'
    }).finally(() => { this.#work = null })
    return this.view(owner, run.id)
  }

  cancel(owner: AbortSignal, id: unknown): boolean {
    if (owner.aborted || this.#run?.owner !== owner || this.#run.id !== id || !this.#work) return false
    this.#run.controller.abort()
    return true
  }

  async reset(owner: AbortSignal): Promise<boolean> {
    if (this.#run?.owner !== owner) return false
    await this.dispose()
    return true
  }

  dispose(): Promise<void> {
    if (this.#disposing) return this.#disposing
    this.#disposing = Promise.resolve().then(async () => {
      this.#run?.controller.abort()
      await this.#work
      await this.#release()
      this.#run = null
    }).finally(() => { this.#disposing = null })
    return this.#disposing
  }

  #release(): Promise<void> {
    if (this.#draining) return this.#draining
    const agent = this.#agent
    if (!agent) return Promise.resolve()
    agent.retiring = true
    agent.detach()
    this.#draining = Promise.resolve().then(() => agent.handle.dispose()).then(() => {
      if (this.#agent === agent) this.#agent = null
    }).finally(() => { this.#draining = null })
    return this.#draining
  }

  async #drive(run: PersonaTurn, text: string): Promise<void> {
    const { signal } = run
    const current = () => !signal.aborted && this.#options.current() && this.#run === run
    if (this.#agent && this.#agent.owner !== run.owner) await this.#release()
    if (!this.#agent) {
      const id = `${PERSONA_SESSION_PREFIX}${randomUUID()}` as CreateAgentOptions['sessionId']
      const handle = await this.#options.create({ sessionId: id, signal, agentOptions: { maxTokens: 1024 },
        setup(scoped) {
          const tools = (scoped as unknown as { tools?: {
            restrict?: (filter: { allow: readonly string[] }) => unknown
            guard?: (check: () => string) => unknown
          } }).tools
          if (!tools?.restrict || !tools.guard) throw new Error('ECOSYSTEM_PERSONA_HOST_TOOLS_REQUIRED')
          tools.restrict({ allow: [] })
          tools.guard(() => 'PERSONA_TOOLS_DISABLED')
        } })
      const retire = () => { void this.#release().catch(() => {}) }
      this.#agent = { owner: run.owner, handle, retiring: false, detach: () => run.owner.removeEventListener('abort', retire) }
      run.owner.addEventListener('abort', retire, { once: true })
      try {
        if (handle.agent.id !== id || handle.agent.session.id !== id || !current() || !await this.#options.bind(id, current)) {
          throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
        }
      } catch (error) {
        await this.#release()
        throw error
      }
    }
    if (!current() || !this.#agent) throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
    const { agent } = this.#agent.handle
    if (!current() || agent.status !== 'idle' || agent.inbox.hasPending) throw new Error('ECOSYSTEM_PERSONA_BUSY')
    const messageId = `persona-${run.id}` as Parameters<typeof agent.followup>[0]['id']
    let resolve!: (value: string) => void
    let reject!: (reason: Error) => void
    const result = new Promise<string>((yes, no) => { resolve = yes; reject = no })
    void result.catch(() => {})
    let turn: number | null = null
    let matched = false
    let finalText = ''
    let step = 0
    let acceptEvents = true
    const off = this.#options.listen((session, event) => {
      if (!acceptEvents || session !== agent.session || !current() || !event || typeof event !== 'object') return
      const { type, data } = event as { type?: string; data?: Record<string, unknown> }
      if (!data) return
      if (type === 'turn/start' && typeof data.turn === 'number') { turn = data.turn; matched = false; return }
      if (turn === null) return
      if (type === 'user/message') { matched = data.id === messageId; return }
      if (data.turn !== turn) return
      if (type === 'turn/end') {
        acceptEvents = false
        const reason = data.reason as { kind?: string } | null
        if (matched && reason?.kind === 'completed' && finalText) resolve(finalText)
        else reject(new Error('ECOSYSTEM_PERSONA_TURN_FAILED'))
        return
      }
      if (!matched || typeof data.step !== 'number' || data.step < step) return
      if (data.step > step) { step = data.step; run.text = ''; finalText = '' }
      if (type === 'assistant/chunk') {
        const chunk = data.chunk as { type?: string; text?: unknown } | null
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') run.text = (run.text + chunk.text).slice(0, MAX_OUTPUT)
      } else if (type === 'assistant/message') {
        const message = data.message as { role?: string; source?: { kind?: string }; content?: unknown } | undefined
        if (message?.role === 'assistant' && message.source?.kind === 'model') {
          finalText = (messageText(message) ?? '').trim().slice(0, MAX_OUTPUT)
          if (finalText) run.text = finalText
        }
      }
    })
    const abort = () => {
      run.text = ''
      reject(new Error('ECOSYSTEM_PERSONA_TURN_CANCELLED'))
      try { agent.cancel({ kind: 'user' }) } catch { /* no result can be published */ }
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      agent.followup({ id: messageId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
      const output = await result
      await agent.whenIdle()
      if (!current()) throw new Error('ECOSYSTEM_PERSONA_TURN_CANCELLED')
      run.text = output
      run.state = 'completed'
    } catch (error) {
      acceptEvents = false
      run.text = ''
      await this.#release()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
      off()
    }
  }
}

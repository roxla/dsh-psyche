import type { ChatOutgoing, ChatSendOptions, ChatSendOutcome, ChatSendResult, ChatTarget, ChatTransport, ChatTransportCapabilities, ChatTransportState } from 'dsh-psyche-contract'
export type { ChatOutgoing, ChatSendOptions, ChatSendOutcome, ChatSendResult, ChatTarget, ChatTransport, ChatTransportCapabilities, ChatTransportState } from 'dsh-psyche-contract'

export function chatTargetKey(target: ChatTarget): string {
  return target.kind === 'private'
    ? `${target.platform}:private:${target.stableUserId}`
    : `${target.platform}:group:${target.groupId}`
}

/**
 * 测试与本地编排用的内存 Transport。
 * - 默认 accepted 并回显序号；
 * - `outcomes` 队列可指定接下来几次的结果；
 * - `delayMs` 模拟慢通道；
 * - `sends` 记录每次调用，便于断言「发送前六项复核」之类的外部顺序。
 */
export interface MockTransportOptions {
  readonly id?: string
  readonly platform?: string
  readonly state?: ChatTransportState
  readonly capabilities?: Partial<ChatTransportCapabilities>
  readonly outcomes?: readonly ChatSendResult[]
  readonly delayMs?: number
}

export interface MockSendRecord {
  readonly target: ChatTarget
  readonly outgoing: ChatOutgoing
}

export class MockChatTransport implements ChatTransport {
  readonly id: string
  readonly platform: string
  readonly sends: MockSendRecord[] = []
  #state: ChatTransportState
  #capabilities: ChatTransportCapabilities
  #outcomes: ChatSendResult[]
  #delayMs: number
  #closed = false

  constructor(options: MockTransportOptions = {}) {
    this.id = options.id ?? 'mock'
    this.platform = options.platform ?? 'mock'
    this.#state = options.state ?? 'connected'
    this.#capabilities = {
      text: options.capabilities?.text ?? true,
      image: options.capabilities?.image ?? false,
      replyQuote: options.capabilities?.replyQuote ?? true,
      proactive: options.capabilities?.proactive ?? false,
    }
    this.#outcomes = [...(options.outcomes ?? [])]
    this.#delayMs = options.delayMs ?? 0
  }

  status(): ChatTransportState {
    return this.#closed ? 'disconnected' : this.#state
  }

  setState(state: ChatTransportState): void {
    this.#state = state
  }

  capabilities(): ChatTransportCapabilities {
    return { ...this.#capabilities }
  }

  async waitConnected(timeoutMs: number): Promise<boolean> {
    if (this.status() === 'connected' || this.status() === 'degraded') return true
    if (timeoutMs <= 0) return false
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs)
      // 不 unref：测试里能稳定等到超时；生产实现由宿主定时器管理。
      void timer
    })
    return this.status() === 'connected' || this.status() === 'degraded'
  }

  async send(target: ChatTarget, outgoing: ChatOutgoing): Promise<ChatSendResult> {
    if (this.#closed) return { outcome: 'permanent', errorCode: 'transport-closed' }
    this.sends.push({ target, outgoing })
    if (this.#delayMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, this.#delayMs)
      })
    }
    const preset = this.#outcomes.shift()
    if (preset !== undefined) return preset
    return { outcome: 'accepted', messageId: `mock-${this.sends.length}` }
  }

  async close(): Promise<void> {
    this.#closed = true
  }
}

// Trusted integration ports for the existing QQ capture and reply runtime.
import type { ChatSendResult, ChatTarget, ChatTransport } from './chat-transport.js'

export type GroupPart = { type: 'text'; text: string } | { type: 'at'; qq: string } | { type: 'reply'; id: string } | { type: 'other' }
export interface RoomPolicy {
  readonly externalRoomId: string
  readonly captureMode: 'mentioned_only' | 'all_visible_messages'
  readonly names: readonly string[]
  readonly triggers: Readonly<{ at: boolean; reply: boolean; name: boolean }>
  readonly reply: Readonly<{ enabled: boolean }>
  readonly merge: Readonly<{ quietMs: number; maxWaitMs: number; maxMessages: number; maxChars: number }>
  readonly silence: Readonly<{ timezone: string; mode: 'all' | 'direct-only'; windows: readonly string[] }>
  readonly maxTurnsPerHour: number
  readonly policyHash: string
}

export type GroupCaptureMode = 'mentioned_only' | 'all_visible_messages'
export interface GroupMessageInput {
  opId?: string
  externalRoomId: string
  stableUserId: string
  messageId: string
  selfId?: string | null
  mentions?: string[]
  replyToMessageId?: string | null
  text: string
  /** 仅保存已识别的媒体类型及其数量。 */
  media?: readonly { type: string; count: number }[]
  /** Scoped audio result, separate from original message parts used for group triggers. */
  voiceTranscript?: string
  captureMode: GroupCaptureMode
  at?: string
  /**
   * 可信事件时间（第 24 轮 C2-2D D3）：OneBot 入站自带的 `time` 换算结果。
   *
   * 有它时 `captured_at` 记事件时间、`metadata.dsh.timeSource='event'`；没有时退回
   * 接收时刻并标 `capture`。群聊与私聊同一口径——摘要封存与词条注入都只认可追溯时间。
   */
  eventAt?: string
  policy?: RoomPolicy
  parts?: GroupPart[]
  /** Host 内部能力准备就绪；默认 false，不因打开采集而开始调度。 */
  schedulingReady?: boolean
  /** Immutable transport route supplied by the trusted bridge. */
  transportId?: string
}

export const QQ_REPLY_STATUSES = [
  'pending',
  'dispatching',
  'sent',
  'failed',
  'unknown',
  'expired',
  'cancelled',
] as const

export type QqReplyStatus = (typeof QQ_REPLY_STATUSES)[number]

export interface QqReplyOutboxRow {
  readonly replyId: string
  readonly personaId: string
  readonly contactId: string
  readonly platform: string
  readonly stableUserId: string
  readonly sessionId: string
  readonly sessionSeq: number
  readonly turn: number | null
  readonly step: number | null
  readonly transportId: string
  readonly targetKind: 'private'
  readonly payloadText: string
  readonly preferVoice?: boolean
  readonly textHash: string
  readonly quoteMessageId: string | null
  readonly status: QqReplyStatus
  readonly attempts: number
  readonly lastErrorCode: string | null
  readonly receipt: string | null
  readonly createdAt: string
  readonly expiresAt: string
  readonly retryAt: string | null
  readonly dispatchStartedAt: string | null
  readonly sentAt: string | null
  readonly terminalAt: string | null
  readonly updatedAt: string
  /**
   * 12a：入队时刻的授权代次。`null` 表示这条是迁移 35 之前写入的、没有快照——
   * 派发前必须按「缺少授权快照」停止，不能拿当前代次补上。
   */
  readonly accessEpoch: number | null
  /**
   * 第 53 轮外部评审 P1-A：这条队列若来自提醒，记住提醒身份。
   * worker 领取与发送前按它复核提醒是否仍待投递；终态也回写提醒。
   */
  readonly reminderId: string | null
}

export interface QqReplyEnqueueInput {
  readonly personaId: string
  readonly contactId: string
  readonly stableUserId: string
  readonly sessionId: string
  readonly sessionSeq: number
  readonly turn?: number | null
  readonly step?: number | null
  readonly transportId: string
  readonly payloadText: string
  readonly preferVoice?: boolean
  readonly quoteMessageId?: string | null
  readonly ttlMs?: number
  readonly now?: string
  /** 12a：入队时刻的授权代次；不给就是「没有快照」，派发前会被停止。 */
  readonly accessEpoch?: number | null
  /** 第 53 轮 P1-A：来自提醒时带上提醒身份，worker 据此复核取消与回写终态。 */
  readonly reminderId?: string | null
}

export interface QqReplyEnqueueResult {
  readonly row: QqReplyOutboxRow
  readonly duplicate: boolean
}

/** Worker 只依赖 Store 的这四个能力，便于测试与替换。 */
export interface QqReplyWorkerStore {
  recoverInflight(now?: string): number
  claim(input: {
    readonly limit: number
    readonly authorization: (row: QqReplyOutboxRow) => string | null
    readonly transportCheck: (row: QqReplyOutboxRow) => boolean
    readonly routeMatches?: (row: QqReplyOutboxRow) => boolean
    readonly now?: string
  }): QqReplyOutboxRow[]
  applyResult(replyId: string, result: ChatSendResult, now?: string): QqReplyOutboxRow | undefined
  expireDue?(now?: string): number
  /**
   * 第 53 轮 P1-A：真正调用 `transport.send` 之前的第二次复核。
   *
   * 返回稳定原因码表示不许发（提醒已被取消/已终态、队列行已被别的路径结算）。
   * 实现方负责把该行就地收敛，Worker 拿到非 null 只停手，不再写回结果。
   */
  recheckForSend?(replyId: string, now?: string): string | null
}

export interface QqReplyWorkerLogger {
  warn(message: string, meta?: Record<string, unknown>): void
}

/**
 * 第 189 轮：Outbox 也是普通私聊的发送路径，必须和直发共用同一套额度账本。
 *
 * 宿主（桥接）在构造 Worker 时提供 `acquire`：它在自己的事务里完成
 * `reserve → dispatch`，只有拿到派发许可才返回 token；Worker 随后才允许调用
 * `transport.send`。发送结束后 Worker 用 `settle` 把结果结算回账本。
 * 两个回调都是可选的：没有账本时（不配置额度）行为与旧版一致。
 */
export type QqReplyQuotaAcquire =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reason: string }

export interface QqReplyWorkerOptions {
  readonly store: QqReplyWorkerStore
  readonly transport: ChatTransport
  readonly targetOf: (row: QqReplyOutboxRow) => ChatTarget | null
  readonly authorization?: (row: QqReplyOutboxRow) => string | null
  readonly routeMatches?: (row: QqReplyOutboxRow) => boolean
  readonly acquire?: (row: QqReplyOutboxRow) => QqReplyQuotaAcquire
  /** Dispatch through the bridge's live quota gate after preparing an optional voice reply. */
  readonly sendPreferredReply?: (row: QqReplyOutboxRow, isActive: () => boolean) => Promise<ChatSendResult>
  readonly settle?: (token: string, result: ChatSendResult) => void
  /**
   * B 批：提醒行因为额度不足没拿到许可时，把它延后到某个时刻再试。
   *
   * 返回已写入的 `retry_at`；返回 null（或对普通对话行）时按原口径判死。
   * 只有提醒能延后——普通回复超限即终止、额度恢复后不补发。
   */
  readonly deferUntil?: (row: QqReplyOutboxRow, reason: string) => string | null
  readonly intervalMs?: number
  readonly logger?: QqReplyWorkerLogger
  readonly now?: () => string
}

export interface QqGroupIntakePort {
  policies(input: unknown): ReadonlyMap<string, RoomPolicy>
  partsText(parts: readonly GroupPart[]): string
}

export interface QqReplyQueuePort extends QqReplyWorkerStore {
  enqueue(input: QqReplyEnqueueInput): QqReplyEnqueueResult
  deferForQuota(replyId: string, until: string, now?: string): string | null
}

export interface QqReplyWorkerHandle {
  readonly running: boolean
  start(): void
  stop(): Promise<void>
  tick(): Promise<void>
}

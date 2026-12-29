/**
 * P2-CAP-1b：DSH Session 事件的实时捕获器（Host 层，纯逻辑、可单测）。
 *
 * 位置：`session/event` 监听 → 类型过滤 → 归一化 → 有界队列 → 消费器 → `Core.capture()`。
 *
 * 三条边界（写在代码里，防止以后顺手加功能）：
 * 1. 只写 Source。这里不调 remember / clash / revise / review，不碰成长、关系、人格。
 * 2. `session/event` 是 Post-commit、fire-and-forget：监听器抛错不会回滚已提交的事件，
 *    也不保证 Source 一定写成。所以监听器只做同步过滤 + 轻量归一，真正的写入交给队列消费器。
 * 3. SQLite 驱动仍然是同步 API。这里的队列只控制积压与处理顺序，不是 Worker；
 *    不能说「数据库操作已经移出 Host 主线程」。
 *
 * 事件事实（D1-CAP-0 探针实测，见 docs/audit/d1-cap0-events.md）：
 * - 签名 `(session, event)`，event = `{ type, seq, time, data }`，seq 在会话内单调递增。
 * - `user/message` 的 data 就是 UserMessage；`data.source.kind` 区分 user / runtime-context / skill-catalog。
 * - `assistant/message` 的 data.message 才是消息，`source.kind` 应为 model；可能带 interrupted。
 * - `assistant/attempt` 是流式尝试，不是消息；tool/* 与 system/message 都不是对话。
 *
 * 为什么不把 `data.source?.kind === 'user'` 当成统一过滤条件：那样只捕用户输入，
 * 会漏掉心灵自己的回复——1b 要的是双向对话。
 */
import { capturedMediaMetadata, parseIsoInstant, toIsoInstant } from 'dsh-psyche-core'
import type { SessionLogTurnSource } from './session-log-turns.js'
/**
 * 捕获器只依赖「往 Core 递一条 Source」这一点，用本地最小类型而不是 Contract 类型：
 * 根包不额外依赖 contract 包，Host 层与契约解耦（契约仍由 Core 侧校验）。
 */
export interface CaptureInputLike {
  platform?: string
  channel?: string
  /** 这条消息属于哪个人格（C1：摘要归属必须由采集记录自带，不能事后拿「当前人格」顶替）。 */
  personaId?: string
  /** 这条消息属于哪个 Contact（QQ 私聊必须有，否则来源域解析成 unknown 直接不可见）。 */
  senderContactId?: string | null
  sessionRef?: string
  captureKey?: string | null
  messageId?: string | null
  /**
   * 这条消息属于哪一轮（宿主 `turn/start` 的编号）。
   *
   * 自动摘要的「8 个有效轮」按它分组：一轮里可以有多条用户消息，也可能
   * 一条回复都没有，数发言条数两头都会错。拿不到就写 null，读侧按「不算
   * 有效轮」处理——宁可少算，也不拿别的字段猜（猜错的方向是多算，多算会
   * 让摘要覆盖到还没聊完的段）。
   */
  turnId?: string | null
  origin?: string
  kind?: string
  text?: string | null
  at?: string
  metadata?: Record<string, unknown>
}

/** DSH 会话在 sources.platform / channel 上的取值。 */
export const DSH_PLATFORM = 'dsh-session'
export const DSH_CHANNEL = 'desktop'

/**
 * 会话 id 决定来源域：`qq-private-<id>` 是 QQ 私聊、`qq-group-<id>` 是 QQ 群。
 * 以前这里写死 dsh-session/desktop，结果 QQ 消息被记成 desktop personal 域，
 * 跨渠道可见——来源域准入看着生效、实际失效。
 */
export function sourceChannelOfSession(sessionId: string): { platform: string; channel: string } {
  if (sessionId.startsWith('qq-private-')) return { platform: 'qq', channel: 'private' }
  if (sessionId.startsWith('qq-group-')) return { platform: 'qq', channel: 'group' }
  return { platform: DSH_PLATFORM, channel: DSH_CHANNEL }
}

/** 捕获器只依赖宿主会话对象里真正用到的字段，避免把 DSH 类型带进 Core。 */
export interface SessionLike {
  id?: string
}

export interface SessionEventLike {
  type?: string
  seq?: number
  time?: string | number
  data?: unknown
}

/** 消费器接口：只要「能 capture」这一件事，测试里用 mock 替身即可。 */
export interface CaptureSink {
  capture(input: CaptureInputLike): Promise<{ replayed?: boolean; sourceId?: string } | void>
}

/** 一条通过过滤、准备入队的会话消息。 */
export interface NormalizedCapture {
  input: CaptureInputLike
  /** 来源角色（用于日志与测试断言，不写进库的独立字段）。 */
  role: 'user' | 'assistant'
  interrupted: boolean
}

export interface CaptureScope {
  enabled: boolean
  allowSessions?: string[]
  excludeSessions?: string[]
}

export interface CaptureHostOptions {
  sink: CaptureSink
  scope: CaptureScope
  /** 队列上限：满了记 overflow + dropped，不静默丢。 */
  maxQueue?: number
  /** 单条正文上限（字符），超出截断。 */
  maxText?: number
  /** 会话 → 可信 Contact 的只读查询（Host 绑定），用于给 Source 落 senderContactId。 */
  resolveSender?: (sessionId: string) => string | null
  resolveQqAccount?: (sessionId: string, messageId: string) => string | null
  /**
   * 这条采集由哪个人格发出（C1 第 1 条）。
   *
   * 一个插件实例只服务一个人格，所以这里是实例级常量而不是按消息推断；
   * 它会随每条 CaptureInput 一起落库，摘要规划只认这个值。
   */
  personaId?: string
  /**
   * 轮次身份的第二来源（第 96/8 轮 S2 采集侧修正版 A）。
   *
   * 插件重启后内存 Map 为空、宿主又不把 turn 写进 user/message，只能回读会话历史：
   * 一条消息只属于它所在的那个 turn 区间（turn/start 之后、turn/end 之前）。
   * 证明不了就返回 null，由这里标 unproven —— 不用「最近一次 turn/start」兜底。
   */
  turnsFromLog?: SessionLogTurnSource
  logger?: { debug?(message: string): void; warn?(message: string): void }
}

export interface CaptureHostStats {
  /** 收到的原始事件数（含被过滤掉的）。 */
  received: number
  /** 通过过滤、进入队列的条数。 */
  enqueued: number
  /** 被过滤掉或范围不允许的条数。 */
  skipped: number
  /** 消费成功的条数（含重放）。 */
  captured: number
  /** 其中命中幂等、拿到原 Source 的条数。 */
  replayed: number
  /** 消费失败的条数（已记录，不自动重试——1c 再做失败保留与补采）。 */
  failed: number
  /** 因队列满被丢弃的条数（overflow=true 时）。 */
  dropped: number
  overflow: boolean
  lastError: string | null
  queueLength: number
  stopped: boolean
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|pk|ghp|gho|ghu|ghs|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{16,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
]

/** 明显是密钥/私钥/令牌的正文不落库（普通个人信息不算秘密，不在这里拦）。 */
export function looksSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text))
}

/** 这些块的 text 是模型内部过程，不是用户看到的回复，不能落成 Source 正文。 */
const HIDDEN_BLOCK_TYPES = new Set([
  'reasoning',
  'thinking',
  'analysis',
  'redacted_thinking',
  'tool_use',
  'tool_call',
  'toolCall',
  'tool_result',
  'toolResult',
])

/** 从消息 content（字符串 / 文本块数组 / 带 text 的对象）里取最终可见文本。 */
export function extractText(content: unknown): string | null {
  if (typeof content === 'string') {
    const text = content.trim()
    return text || null
  }
  if (Array.isArray(content)) {
    const visible: string[] = []
    const others: string[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        visible.push(part)
        continue
      }
      if (!part || typeof part !== 'object') continue
      const item = part as Record<string, unknown>
      if (typeof item.text !== 'string') continue
      const blockType = typeof item.type === 'string' ? item.type : ''
      if (HIDDEN_BLOCK_TYPES.has(blockType)) continue
      if (blockType === 'text' || blockType === 'markdown') visible.push(item.text)
      else others.push(item.text)
    }
    // 有明确的 text/markdown 块时只取这些：assistant 消息里常混着 reasoning，
    // 把它当正文会把模型的内心话写进「她说过的话」。
    const chosen = visible.length > 0 ? visible : others
    const text = chosen.join('\n').trim()
    return text || null
  }
  if (content && typeof content === 'object') {
    const item = content as Record<string, unknown>
    const blockType = typeof item.type === 'string' ? item.type : ''
    if (HIDDEN_BLOCK_TYPES.has(blockType)) return null
    if (typeof item.text === 'string') {
      const text = item.text.trim()
      return text || null
    }
  }
  return null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function truncate(text: string, maxText: number): string {
  if (text.length <= maxText) return text
  return `${text.slice(0, maxText - 1)}…`
}

/**
 * 把一条 Session 事件归一成「是否可捕获的对话」；返回 null 表示这条事件不该被捕获。
 *
 * 三个入口（实时 `CaptureHost`、Ghost 补采、Recovery Scanner）必须共用这个函数，
 * 否则 reasoning 过滤、密钥过滤、块选择各写一套，迟早漂移出两种「正文」。
 *
 * 过滤表（与 §23.0 的 1b 表一致）：
 * - user/message + source.kind='user' → 捕获（origin=user, kind=message）
 * - user/message 其他 source.kind → 忽略（注入上下文、技能文件、目标延续消息）
 * - assistant/message + data.message.source.kind='model' → 捕获（origin=self, kind=model）
 * - assistant/message 其他来源 → 忽略
 * - assistant/attempt、tool/*、system/message、developer/message、未知类型 → 忽略
 */
export interface ClassifiedSessionEvent {
  role: 'user' | 'assistant'
  text: string
  textTruncated?: boolean
  interrupted: boolean
  messageId: string | null
  /** 可信桥接随消息带来的非正文元数据（当前只有 QQ 媒体类型/数量）。 */
  metadata?: Record<string, unknown>
}

/**
 * Psyche 自己的 pre-step 注入消息：role 仍是 user、`source.kind` 仍是 user
 * （Provider 需要 user 语义），靠 `source.psyche` 标记（R6-CAP-2 起）或旧版
 * `msg_psyche_` id 前缀识别。
 *
 * 不能用正文里的 `<memory-context>` 判断——正文可以被任意插件伪造；而这个判断
 * 的结果只是「不采集」，伪造标记不会获得任何特权，只会让第三方自己的消息也
 * 不进记忆。采集注入块则会把系统生成的记忆提示当成用户提供的事实，形成
 * Runtime Injection → Source → Event 的自证环，QQ 接入后会跨渠道扩散。
 */
function isInjectionMessage(
  data: Record<string, unknown>,
  source: Record<string, unknown> | null,
): boolean {
  const marker = asRecord(source?.psyche)
  if (marker !== null && marker.injection === 'memory-context') return true
  const id = typeof data.id === 'string' ? data.id : null
  return id !== null && id.startsWith('msg_psyche_')
}

export function classifySessionEvent(
  event: SessionEventLike | null | undefined,
  options: { maxText?: number } = {},
): ClassifiedSessionEvent | null {
  const type = typeof event?.type === 'string' ? event.type : ''
  if (type !== 'user/message' && type !== 'assistant/message') return null

  const data = asRecord(event?.data)
  if (!data) return null

  const maxText = options.maxText ?? 8000

  if (type === 'user/message') {
    const source = asRecord(data.source)
    const sourceKind = typeof source?.kind === 'string' ? source.kind : null
    // 只有真正的人类输入才是经历；runtime-context / skill-catalog 是系统注入。
    if (sourceKind !== 'user') return null
    // R6-CAP-2：Psyche 自己的注入消息同样带 source.kind='user'，单独排除。
    if (isInjectionMessage(data, source)) return null
    const text = extractText(data.content)
    if (!text || looksSecret(text)) return null
    const { media } = capturedMediaMetadata(asRecord(source?.psyche)?.media)
    return {
      role: 'user',
      text: truncate(text, maxText),
      textTruncated: text.length > maxText,
      interrupted: false,
      messageId: typeof data.id === 'string' ? data.id : null,
      ...(media ? { metadata: { media } } : {}),
    }
  }

  const message = asRecord(data.message)
  if (!message) return null
  const messageSource = asRecord(message.source) ?? asRecord(data.source)
  const messageKind = typeof messageSource?.kind === 'string' ? messageSource.kind : null
  // assistant/message 里只有真正提交到消息表面的模型回复才算对话；
  // attempt 不是消息、工具结果也不是（它们在别的 type 上，这里再兜一层 source）。
  if (messageKind !== 'model') return null
  const text = extractText(message.content)
  if (!text || looksSecret(text)) return null
  return {
    role: 'assistant',
    text: truncate(text, maxText),
    interrupted: data.interrupted === true || message.interrupted === true,
    messageId: typeof message.id === 'string' ? message.id : null,
  }
}

/**
 * 桥接声明的**真实事件时间**（`source.psyche.eventAt`）。
 *
 * 为什么需要：宿主会话事件自带的 `time` 是「写日志那一刻」。QQ 入站晚到时，
 * 用它当事件时间会把「绑定前说的话」算成绑定后，绑定窗口与封存就都对不上。
 * 桥接按 OneBot 的 `time` 生成这个字段；拿不到（老数据、群聊暂未接）时返回 null。
 */
function readDeclaredEventAt(event: SessionEventLike | null | undefined): string | null {
  const data = asRecord(event?.data)
  const source = asRecord(data?.source)
  const psyche = asRecord(source?.psyche)
  const value = psyche?.eventAt
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** 这条事件是不是 QQ 来的（QQ 的事件时间只认桥接声明，宿主自带的 time 是接收时刻）。 */
function isQqEvent(event: SessionEventLike | null | undefined): boolean {
  const data = asRecord(event?.data)
  const source = asRecord(data?.source)
  return asRecord(source)?.platform === 'qq'
}

/** 在 classify 之上补 session / seq / 时间，组装成 `Core.capture()` 的入参。 */
export function normalizeSessionEvent(
  session: SessionLike | null | undefined,
  event: SessionEventLike | null | undefined,
  options: {
    maxText?: number
    /** 从 Host 的可信绑定里取这条会话属于哪个 Contact；取不到就写 null。 */
    resolveSender?: (sessionId: string) => string | null
    resolveQqAccount?: (sessionId: string, messageId: string) => string | null
    /**
     * 这一轮是第几轮。`user/message` 本身不带 turn，所以由调用方（CaptureHost）
     * 跟踪最近的 `turn/start` 再传进来；`assistant/message` 自带 `data.turn`，
     * 在 classify 之后优先用它。
     */
    turn?: number | null
    /** 该轮 `turn/start` 的宿主 seq（C2-2 稳定轮次身份）；拿不到就是 null。 */
    turnStartSeq?: number | null
    /** 采集所属人格（C1 第 1 条）：随每条 CaptureInput 落库，规划只认它。 */
    personaId?: string
  } = {},
): NormalizedCapture | null {
  const sessionId = typeof session?.id === 'string' ? session.id.trim() : ''
  if (!sessionId) return null

  const classified = classifySessionEvent(event, options)
  if (!classified) return null

  const seq = typeof event?.seq === 'number' && Number.isFinite(event.seq) ? event.seq : null
  // captureKey 用 seq，不用正文 Hash：同一个人在别的轮次完全可能说同一句话。
  const captureKey = seq === null ? null : String(seq)
  // 原始事件时间（第 69/8 轮探针）：宿主的 `SessionEvent.time` 是 **Unix 毫秒数字**，
  // 早期这里只认字符串，于是永远落到 `new Date()`——库里存的一直是「落库时间」，
  // C2-1 的绑定窗口因此没法用。
  //
  // 第 72/8 轮：字符串分支不能「非空就算可信」——`not-a-date` 这种值会让非法时间冒充
  // 事件时间。统一走 core 的严格解析（`parseIsoInstant`），只有解析成功才认事件时间，
  // 并且一律归一成 UTC 的 `Z` 形式（带 `+08:00` 的输入不能原样落库）。
  const declaredEventAt = readDeclaredEventAt(event)
  // 第 24 轮：QQ 的事件时间只认桥接声明。宿主自带的 `time` 是「日志写入时刻」，
  // 拿它冒充事件时间会让晚到消息混进绑定窗口——宁可记 capture，也不编时间。
  const allowHostEventTime = declaredEventAt !== null || !isQqEvent(event)
  const eventTime = declaredEventAt ?? (allowHostEventTime ? event?.time : null)
  const eventMs =
    typeof eventTime === 'number' && Number.isFinite(eventTime)
      ? eventTime
      : typeof eventTime === 'string'
        ? parseIsoInstant(eventTime)
        : null
  // 第 73/8 轮：`Number.isFinite()` 只保证是有限数字，超出 Date 可表示范围
  // （±8.64e15 ms）时 `toISOString()` 会抛 RangeError。这种值同样不可信，
  // 回退成补采时间，但不能让整条 Source 丢掉。
  let safeMs: number | null = null
  if (eventMs !== null) {
    if (Math.abs(eventMs) <= 8.64e15) {
      try {
        toIsoInstant(eventMs)
        safeMs = eventMs
      } catch {
        safeMs = null
      }
    }
  }
  const timeSource = safeMs === null ? 'capture' : 'event'
  const at = safeMs === null ? new Date().toISOString() : toIsoInstant(safeMs)
  // role 由 classify 决定，origin/kind 只在这里映射一次，避免两个入口给不同值。
  const isUser = classified.role === 'user'
  const source = sourceChannelOfSession(sessionId)
  // assistant 事件自带 turn；user 事件没有，只能用调用方跟踪到的那个。
  const dataRecord = asRecord(event?.data)
  const eventTurn =
    !isUser && typeof dataRecord?.turn === 'number' && Number.isFinite(dataRecord.turn)
      ? dataRecord.turn
      : options.turn ?? null
  // C2-2（第 79/8 → 80/8 轮）：轮次身份改用「该轮 turn/start 的宿主 seq」。
  //
  // 为什么不用 `turn-N`：宿主轮次号在同会话内单调，但它是**会话内的逻辑编号**，
  // 重启/恢复/历史重放后没有跨进程保证；而 `turn/start` 的 `seq` 是宿主自己持久化的
  // 事件序号（本轮实测 16 份会话日志：0 逆序、0 重复）。两者都只在会话内唯一，
  // 所以 turn_id 只是身份的一部分——完整身份是 persona + platform + sessionRef + turnId。
  //
  // 拿不到 startSeq 时不猜（不用当前号/最近号/时间邻近），标 unproven 且不写 turnId：
  // 这一条 Source 仍然保留，但不会进入任何摘要区间。
  const turnStartSeq =
    typeof options.turnStartSeq === 'number' && Number.isFinite(options.turnStartSeq)
      ? options.turnStartSeq
      : null
  const turnId = turnStartSeq === null ? null : `turn@${turnStartSeq}`
  const qqAccountId = isUser && source.platform === 'qq' && classified.messageId
    ? options.resolveQqAccount?.(sessionId, classified.messageId) : null
  return {
    role: classified.role,
    interrupted: classified.interrupted,
    input: {
      platform: source.platform,
      channel: source.channel,
      personaId: options.personaId,
      senderContactId: options.resolveSender?.(sessionId) ?? null,
      sessionRef: sessionId,
      captureKey,
      messageId: classified.messageId,
      turnId,
      origin: isUser ? 'user' : 'self',
      kind: isUser ? 'message' : 'model',
      text: classified.text,
      at,
      metadata: {
        dsh: {
          sessionId,
          seq,
          turn: eventTurn,
          turnStartSeq,
          turnSource: turnStartSeq === null ? 'unproven' : 'event',
          role: classified.role,
          timeSource,
          // 第 22 轮：可信事件时间必须可追溯。标成 event 就得把那个时刻写下来，
          // 只有标记没有时刻的旧行按「时间来源未知」处理。
          ...(timeSource === 'event' && safeMs !== null ? { eventAt: new Date(safeMs).toISOString() } : {}),
          ...(isUser ? { textTruncated: classified.textTruncated } : { interrupted: classified.interrupted }),
        },
        ...(classified.metadata ?? {}),
        ...(qqAccountId ? { qqAccountId } : {}),
      },
    },
  }
}

/**
 * 有界异步队列 + 串行消费器。
 *
 * 生命周期：`handle()` 只入队，`#pump()` 串行消费；`stop()` 停止接收，`drain()` 排空。
 * 队列满时记 dropped/overflow，不静默丢；消费失败记 failed/lastError（1c 再做持久化重试）。
 */
/** 队列元素：已归一化的采集输入，或「身份待补」的原始事件（消费器里异步解析）。 */
type UserCapture = { sourceId: string | null; afterCommit?: () => void }
type QueuedCapture = (
  | { readonly kind: 'input'; readonly input: CaptureInputLike }
  | { readonly kind: 'pending'; readonly session: SessionLike; readonly event: SessionEventLike }
) & { user?: UserCapture }

export class CaptureHost {
  #options: CaptureHostOptions
  #queue: QueuedCapture[] = []
  readonly #users = new WeakMap<object, UserCapture>()

  latestUser(session: unknown) {
    return session && typeof session === 'object' ? this.#users.get(session) : undefined
  }

  release(session: object) {
    this.#users.delete(session)
  }
  readonly #turns = new Map<string, { turn: number; startSeq: number }>()
  /**
   * `turn` 号 → 该轮 `turn/start` 的宿主 seq（每会话一张表，只留最近 64 轮）。
   *
   * 助手消息自带 `data.turn`，可能属于上一轮（排队/迟到），必须按它自己那个号查 seq，
   * 不能用「当前轮」顶替。查不到就返回 null，由上层标 `turnSource='unproven'`。
   */
  readonly #turnSeqs = new Map<string, Map<number, number>>()
  /**
   * 已经入队过的事件键（`sessionId:seq`）。
   *
   * 第 74/8 轮：去重不在 Host 层做。这里曾有一个按 `sessionId + seq` 的内存集合，
   * 但它挡不住「第一次写库失败 → 重试」的场景（标记过就等于让这条 Source 永久丢失），
   * 也不能证明「先 capture 后 event」的先后。持久化幂等由 Core 保证（见 handle() 注释）。
   */
  #running = false
  #stopped = false
  #stats = {
    received: 0,
    enqueued: 0,
    skipped: 0,
    captured: 0,
    replayed: 0,
    failed: 0,
    dropped: 0,
    overflow: false,
    lastError: null as string | null,
  }

  constructor(options: CaptureHostOptions) {
    this.#options = options
  }

  /** 同步入口：监听器里只做过滤 + 入队，await 发生在消费器里。 */
  handle(session: SessionLike | null | undefined, event: SessionEventLike | null | undefined): void {
    if (this.#stopped) return
    this.#stats.received += 1
    // user/message 的 payload 里没有 turn，只能靠 turn/start 记一笔。
    // 这条事件不入队：它不是经历，只是给后续消息标个轮次。
    if (event?.type === 'turn/start') {
      const turn = Number(asRecord(event.data)?.turn)
      const id = typeof session?.id === 'string' ? session.id.trim() : ''
      const startSeq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : null
      if (id && Number.isFinite(turn) && startSeq !== null) {
        this.#turns.set(id, { turn, startSeq })
        let byTurn = this.#turnSeqs.get(id)
        if (byTurn === undefined) {
          byTurn = new Map<number, number>()
          this.#turnSeqs.set(id, byTurn)
        }
        byTurn.set(turn, startSeq)
        // 只留最近 64 轮：长会话里轮次数可以上千，而迟到消息只会回溯很少几轮。
        if (byTurn.size > 64) {
          const oldest = byTurn.keys().next()
          if (!oldest.done) byTurn.delete(oldest.value)
        }
      }
      this.#stats.skipped += 1
      return
    }
    // C2-2（第 97/8 轮）：`turn/end` 之后、下一轮 `turn/start` 之前到达的消息，绝不能沿用上一轮的
    // 身份。宿主不保证 turn 号出现在消息里，所以「当前轮」必须在 end 时就失效；历史轮次表
    // （`#turnSeqs`）保留，供带显式 `data.turn` 的事件按号回查。
    if (event?.type === 'turn/end') {
      const id = typeof session?.id === 'string' ? session.id.trim() : ''
      const endedTurn = Number(asRecord(event.data)?.turn)
      const current = id === '' ? undefined : this.#turns.get(id)
      if (current !== undefined && (!Number.isFinite(endedTurn) || current.turn === endedTurn)) {
        this.#turns.delete(id)
      }
      this.#stats.skipped += 1
      return
    }
    // Advance even for filtered input. A rejected or queued message must not
    // turn the preceding user's text into the latest task.
    let user: UserCapture | undefined
    if (session && typeof session === 'object' && event?.type === 'user/message') {
      const data = asRecord(event.data)
      const source = asRecord(data?.source)
      if (data && source?.kind === 'user' && !isInjectionMessage(data, source)) {
        user = { sourceId: null }
        this.#users.set(session, user)
      }
    }
    if (!this.#scopeAllows(session)) {
      this.#stats.skipped += 1
      return
    }
    const sessionId = typeof session?.id === 'string' ? session.id.trim() : ''
    const current = sessionId ? this.#turns.get(sessionId) : undefined
    const dataTurn = Number(asRecord(event?.data)?.turn)
    const targetTurn =
      event?.type === 'user/message' || !Number.isFinite(dataTurn) ? current?.turn ?? null : dataTurn
    const turnStartSeq =
      current === undefined || targetTurn === null
        ? null
        : this.#turnSeqs.get(sessionId)?.get(targetTurn) ??
          (current.turn === targetTurn ? current.startSeq : null)
    if (
      turnStartSeq === null &&
      this.#options.turnsFromLog !== undefined &&
      sessionId !== '' &&
      typeof event?.seq === 'number' &&
      Number.isFinite(event.seq)
    ) {
      // 内存里查不到这一轮 → 交给消费器回读会话历史补身份；补不到就按 unproven 落库。
      this.#enqueue({ kind: 'pending', session: session as SessionLike, event, user })
      return
    }
    const normalized = normalizeSessionEvent(session, event, {
      maxText: this.#options.maxText,
      ...(this.#options.resolveSender ? { resolveSender: this.#options.resolveSender } : {}),
      resolveQqAccount: this.#options.resolveQqAccount,
      ...(targetTurn === null ? {} : { turn: targetTurn }),
      ...(turnStartSeq === null ? {} : { turnStartSeq }),
      ...(this.#options.personaId ? { personaId: this.#options.personaId } : {}),
    })
    if (!normalized) {
      this.#stats.skipped += 1
      return
    }
    // 去重**不在这里做**（第 74/8 轮裁定）：Host 层缓存挡不住「第一次写库失败」的情形，
    // 一旦标记过就等于让这条 Source 永久丢失；而「先 capture 后 event」也不能靠内存记
    // 谁先到。持久化幂等在 Core：`platform + sessionRef + captureKey` 唯一，内容一致重放
    // 原行、不一致抛 E_CAPTURE_CONFLICT（原行不动），所以先到者的时间与可信度不会被后到
    // 者改写，写入失败时重试也不会被本层挡住。
    this.#enqueue({ kind: 'input', input: normalized.input, user })
  }

  /** 入队（带容量上限）；满了记 overflow + dropped，不静默丢。 */
  #enqueue(item: QueuedCapture): void {
    const maxQueue = this.#options.maxQueue ?? 200
    if (this.#queue.length >= maxQueue) {
      this.#stats.dropped += 1
      this.#stats.overflow = true
      this.#stats.lastError = `捕获队列已满（${maxQueue}），丢弃了 ${this.#stats.dropped} 条`
      this.#options.logger?.warn?.(`[psyche] ${this.#stats.lastError}`)
      return
    }
    this.#queue.push(item)
    this.#stats.enqueued += 1
    void this.#pump()
  }

  /** 停止接收新事件（卸载第一步）。 */
  stop(): void {
    this.#stopped = true
  }

  /** 等待队列排空（卸载第二步、测试收尾用）。 */
  async drain(): Promise<void> {
    if (!this.#running && this.#queue.length > 0) await this.#pump()
    while (this.#running) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  stats(): CaptureHostStats {
    return {
      ...this.#stats,
      queueLength: this.#queue.length,
      stopped: this.#stopped,
    }
  }

  #scopeAllows(session: SessionLike | null | undefined): boolean {
    const scope = this.#options.scope
    if (!scope.enabled) return false
    const id = typeof session?.id === 'string' ? session.id : ''
    if (!id) return false
    if (scope.excludeSessions?.includes(id)) return false
    if (scope.allowSessions && scope.allowSessions.length > 0) return scope.allowSessions.includes(id)
    return true
  }

  /**
   * 轮次身份在内存里查不到时，回读会话历史补一次（第 96/8 轮 S2）。
   *
   * 只在消费器里 await：读历史是异步 IO，监听器里只入队。查不到、读失败、事件落在两轮之间
   * 都返回 null —— 上层据此标 `unproven`，宁可暂不摘要，也不把两条轮次拼在一起。
   */
  async #withHistoricalTurn(
    session: SessionLike,
    event: SessionEventLike,
  ): Promise<CaptureInputLike | null> {
    const resolver = this.#options.turnsFromLog
    const sessionId = typeof session?.id === 'string' ? session.id.trim() : ''
    const eventSeq = typeof event?.seq === 'number' && Number.isFinite(event.seq) ? event.seq : null
    let resolvedSeq: number | null = null
    if (resolver !== undefined && sessionId !== '' && eventSeq !== null) {
      resolvedSeq = await resolver.resolve(sessionId, eventSeq)
    }
    // 解析不到就按 unproven 归一化：消息照样落库（不丢经历），只是不参与摘要。
    const normalized = normalizeSessionEvent(session, event, {
      maxText: this.#options.maxText,
      ...(this.#options.resolveSender ? { resolveSender: this.#options.resolveSender } : {}),
      resolveQqAccount: this.#options.resolveQqAccount,
      ...(resolvedSeq === null ? {} : { turnStartSeq: resolvedSeq }),
      ...(this.#options.personaId ? { personaId: this.#options.personaId } : {}),
    })
    return normalized === null ? null : normalized.input
  }

  async #pump(): Promise<void> {
    if (this.#running) return
    this.#running = true
    try {
      while (this.#queue.length > 0) {
        const queued = this.#queue.shift()
        if (!queued) break
        const input =
          queued.kind === 'input' ? queued.input : await this.#withHistoricalTurn(queued.session, queued.event)
        if (input === null) {
          this.#stats.skipped += 1
          continue
        }
        try {
          const result = await this.#options.sink.capture(input)
          this.#stats.captured += 1
          if (queued.user && result?.sourceId && !this.#stopped) {
            queued.user.sourceId = result.sourceId
            const notify = queued.user.afterCommit
            delete queued.user.afterCommit
            try { notify?.() } catch {
              this.#options.logger?.warn?.('[psyche] 消息已记录，接续进度保存失败')
            }
          }
          if (result && typeof result === 'object' && result.replayed === true) {
            this.#stats.replayed += 1
          }
        } catch (error) {
          this.#stats.failed += 1
          this.#stats.lastError = error instanceof Error ? error.message : String(error)
          this.#options.logger?.warn?.(
            `[psyche] 捕获失败（${input.captureKey ?? '无幂等键'}）：${this.#stats.lastError}`,
          )
        }
      }
    } finally {
      this.#running = false
    }
  }
}

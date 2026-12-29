/**
 * R6-3C-Live：SnowLuma OneBot 桥（Host 层，只做通道，不碰人格/记忆）。
 *
 * 职责链：
 *   OneBot message 事件 → `toIdentityClaim` → Host 受控注册的 `qq-snowluma` Adapter 登记
 *   → 按会话创建/恢复 Agent Session → `agent.followup(用户消息)`
 *   → `session/event` 的 assistant/message → OneBot send_private_msg / send_group_msg 发回。
 *
 * 四条边界：
 * 1. 身份只来自 Adapter 声明；这里不写 `RuntimeInputStore.bind()`、不碰 SQLite；
 * 2. 群聊会话 id 用群号（`qq-group-<gid>`），私聊用 QQ 号（`qq-private-<uid>`），
 *    群聊的发送者 QQ 号只作为 claim 的 stableUserId 上报，不转成私聊 Contact 权限；
 * 3. 会话创建、恢复与投递的失败只记日志并回一条简短错误提示，不改任何绑定；
 * 4. 「WS 已连接」不等于「QQ 侧能收到消息」：接收健康取自心跳 `status.good`，
 *    账号在线状态取自 `bot_status`；两个信号都不可用时保持保守（照常投递、只记日志）。
 *
 * 参考实现（dsh-qq-main/interface-platform、Derpyu520/qq-bridge）的取舍：
 * - 学它「心跳 good 才是接收健康」「bot_status 账号边沿」「echo 回执 + 超时 unknown」
 *   「按 message_id 去重」「指数退避重连」「SnowLuma 配置按账号分文件、只读发现 token」；
 * - 不学它的公共 HTTP/SSE 契约、会话策略路由、多提供方抽象——这里只有一个平台、一个后端。
 */

import { createHash, randomUUID } from 'node:crypto'
import type {
  ChannelIdentityClaim, ChatSendResult, ChatTarget, ChatTransport, GroupCaptureMode, GroupMessageInput,
  QqGroupIntakePort, QqReplyOutboxRow, QqReplyQueuePort, QqReplyQuotaAcquire, QqReplyWorkerHandle, QqReplyWorkerOptions, RoomPolicy,
} from 'dsh-psyche-contract'
import { decodeOneBotFrame, oneBotAccountId, oneBotEndpointLabel, readOneBotLogin, readOneBotSendAcknowledgement,
  sendOneBotAction, type OneBotReply, type OneBotSocket as QqSocketLike } from '../onebot11.js'
import { createQqProvider, type QqConnectionProvider, type QqProvider } from '../provider.js'
import { QqOneBotConnection } from '../connection.js'
import { discoverSnowLumaWs } from '../snowluma.js'
import { sendOneBotOnce } from '../onebot-single-send.js'
import { toIdentityClaim } from '../event.js'
import { groupMessageForCapture, messageId as oneBotMessageId, resolveGroupCaptureMode } from './qq-group-ingress.js'
import { isPurePsycheToolMarkup } from './qq-reply-text.js'
import { maskQqId } from '../account-label.js'
import type { QqProtocolStatus } from './qq-protocol-status.js'
import { QqDiagnostics, type QqDiagnosticFilter, type QqDiagnosticPage } from './qq-diagnostics.js'
import { isUnknownQqSendError, mapQqSendResult } from './qq-transport.js'
import { qqCapabilities, type QqCapabilities, type QqCapability, type QqCapabilityEvidence, type QqCapabilityObservation } from './qq-capabilities.js'
import { privateOneBotRecord, prepareQqRecord, QqVoiceRpc, type QqVoiceOutput } from './qq-inbound-voice.js'
import { ContactRateLimiter, contactLimitsInEffect, decideQqContact, mergeContactLimits, parseQqContactPolicies, type QqContactPolicyIndex } from './qq-contact-policy.js'
import type { QqQuotaDefaults, QqQuotaOverride } from './qq-settings-overlay.js'
import { injectSlangText, normalizeSlangBudget, type SlangInjectionStore } from './slang-injection.js'
import type { QqReplySchedules } from './qq-settings-overlay.js'
import {
  type QqQuotaPort,
  qqReplyDeliveryKey,
  resolveQqQuotaLimits,
  type QqQuotaLimits,
  type QqQuotaPeriod,
  type QqQuotaTarget,
} from './qq-quota-policy.js'
import { inReplyWindow, nextAllowedReplyAt } from './qq-reply-window.js'

export interface QqBridgeConfig {
  enabled: boolean
  /** OneBot WS 服务端，例如 `ws://127.0.0.1:3001`。 */
  wsUrl: string
  /** OneBot access token（Bearer）。留空时从 SnowLuma 配置只读发现。 */
  accessToken: string
  /** SnowLuma 安装目录（含 `config/onebot_<QQ>.json`）；留空则不做 token 发现。 */
  snowlumaHome?: string
  /** Explicit standard profile. Uses only the configured endpoint and verifies its login via RPC. */
  oneBot11?: { expectedAccountId: string }
  connectionProvider?: QqConnectionProvider
  expectedAccountId?: string
  verifiedConnectionScopedAcks?: boolean
  /** 创建 Agent 时使用的 provider（宿主已配置的模型路由）。 */
  provider: string
  /** 创建 Agent 时使用的 model。 */
  model: string
  /**
   * QQ 会话所属的工作区目录（DSH 用 session header 的 `cwd` 归属工作区）。
   * 留空时由 Host 决定默认值（先用磁盘上已有 QQ 会话的目录，没有才用
   * `<宿主工作目录>/QQ 聊天`，相对值也按宿主工作目录补全）。
   */
  cwd?: string
  /** 断线重连的初始间隔（毫秒，指数退避到 30 秒）。 */
  reconnectMs?: number
  /** 单条消息正文上限（字符）。 */
  maxText?: number
  /** 发送回执超时（毫秒）。 */
  sendTimeoutMs?: number
  /** CLI 专用发送连接不消费入站消息；宿主普通桥默认继续消费。无配置面板入口。 */
  receiveMessages?: boolean
  /** Host internal one-RPC lane; never reconnect or reuse an uncertain send connection. */
  singleConnection?: boolean
  /** D-1 只采集；默认关闭。非法白名单条目逐条拒绝，不创建群 Agent。 */
  groups?: unknown
  accountScopedGroups?: boolean
  /**
   * P4-A：私聊准入白名单。`owner` 必填、`extra` 可选，都是纯数字 QQ 号字符串。
   * 缺失、空值、含通配符或非法条目时整份白名单视为无效（fail-closed，全部拒绝）。
   */
  allowFrom?: { owner: string; extra: string[]; groups?: string[] }
  /** P4-B-4-2b：私聊回复 Outbox（默认关；start-only，切换需重载）。 */
  replyOutbox?: { enabled?: boolean; intervalMs?: number }
  /** P4-B-4-2c：把 QQ 号解析成 Core contacts.contact_id；返回 null 时 Outbox 入队失败关闭。 */
  resolveContactId?: (stableUserId: string) => Promise<string | null> | string | null
  /** 未授权来源的处理策略；P4-A 只允许 `reject`，其他值按 `reject` 处理。 */
  unknownPolicy?: 'reject'
  /** P4-B-3：`qq.contacts` 原始配置；由纯模块解析，非法时私聊在准入后失败关闭。 */
  contacts?: unknown
  /** 同一陌生人两次拒绝回复的最小间隔（毫秒，默认 24 小时）。 */
  rejectCooldownMs?: number
  /**
   * 词条注入段的字符预算（默认 600，范围 0..600）。
   *
   * 第 223 轮③：允许低于 120、一直到 0——0 表示这一轮一个字都不注入。
   * 上下文紧张时先调小它，而不是整段停用词库；超出的词条会写「另有 N 条未注入」。
   */
  slangBudgetChars?: number
  /**
   * 当前 provider/model 的分词契约（第 224 轮第 5 轮裁定）。
   *
   * 注入段要按「token 数 ≤ UTF-8 字节数」的上界核一次，但这个不等式只在
   * **byte-level BPE**（词表由字节构成）上成立。宿主没有暴露 tokenizer 家族，
   * 所以必须由配置显式声明：`'byte-bpe'` 才启用字节上界；默认 `'unknown'`
   * 表示「没核验过」，此时拿不到额度、也不猜上界——整段不注入、原话逐字传递。
   *
   * 换了 provider/model 就要重新声明；把上一个模型的契约带过来是这里最大的风险。
   */
  slangTokenizer?: 'byte-bpe' | 'unknown'
  /**
   * 上面那条契约是给**哪个** provider 声明的（第 224 轮第 6 轮裁定）。
   *
   * 只写一个全局 `slangTokenizer` 无法让旧声明自动失效——换模型后它会静默继承。
   * 所以声明必须与「本轮实际执行的 Provider + Model」成对登记：两者都对得上才认，
   * 任一对不上（含读不到）一律按 `unknown` 处理，即不注入。
   */
  slangTokenizerProvider?: string
  /** 上面那条契约是给哪个 model 声明的；与 `slangTokenizerProvider` 一起成对生效。 */
  slangTokenizerModel?: string
  /** 进程内滚动窗口里最多发送的拒绝回复条数（默认 20）。 */
  rejectGlobalLimit?: number
  /** 拒绝回复的滚动窗口（毫秒，默认 1 小时）。 */
  rejectGlobalWindowMs?: number
}

export interface QqBridgeLogger {
  info(message: string, detail?: Record<string, unknown>): void
  warn(message: string, detail?: Record<string, unknown>): void
  error(message: string, detail?: Record<string, unknown>): void
}

/**
 * 桥只依赖宿主 ctx 上真正用到的两件事：agents 服务与事件订阅。
 *
 * `model` 只在「按指定 id 走宿主正式创建路径」时用到：`session/create` 只接受 preset、
 * 不接受 agentOptions，覆盖层里的 provider/model 只能建好之后补写。它是会话级选择
 * （`AgentModel.select` 往会话里追加 `model/selection`），不会改宿主默认模型。
 */
export interface QqBridgeHost {
  agents?: {
    get(id: string): {
      followup(message: unknown): void
      status?: string
      /** 宿主 Agent 的真实路由（`runtime-types.d.ts` 的 `AgentOptions`）。 */
      options?: { provider?: string; model?: string }
      /** 早期测试替身的形状；真实宿主没有，只作兜底。 */
      model?: {
        current?(): { provider: string; model: string; reasoningEffort?: string } | undefined
        select?(selection: { provider: string; model: string; reasoningEffort?: string }): void
      }
    } | undefined
    create(options: Record<string, unknown>): Promise<{ agent: { followup(message: unknown): void } }>
    resume(options: Record<string, unknown>): Promise<{ agent: { followup(message: unknown): void } }>
  }
  on(name: string, listener: (...args: any[]) => void): (() => void) | undefined
}

interface QqVoiceInput {
  instance(): string | null
  transcribe(instance: string, wave: Buffer, signal: AbortSignal): Promise<string>
}

export interface QqBridgeDeps {
  host: QqBridgeHost
  groupIntake: QqGroupIntakePort
  createReplyWorker(options: QqReplyWorkerOptions): QqReplyWorkerHandle
  historyAvailable?: () => boolean
  voiceInput?: QqVoiceInput
  groupVoiceInput?: QqVoiceInput & { eligible(input: GroupMessageInput, current: () => boolean): Promise<boolean> }
  voiceOutput?: QqVoiceOutput
  /** Host lifecycle authorization. Checked again at the network and continuation boundaries. */
  businessAllowed?: () => boolean
  /** A provisional connection may verify its account while admission and dispatch stay closed. */
  trafficAllowed?: () => boolean
  onAccountReady?: (accountId: string) => void
  adapter: {
    announce(sessionId: string, claim: ChannelIdentityClaim): void
    forget(sessionId: string): void
    size(): number
  }
  logger: QqBridgeLogger
  /** WebSocket 构造器（测试可注入假实现）。 */
  webSocket?: new (url: string, protocols?: string | string[]) => unknown
  /** 定时器（测试可注入）。 */
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  /** 只读 token 发现（测试可注入）；默认读 SnowLuma 的 `config/onebot_<QQ>.json`。 */
  discoverToken?: (snowlumaHome: string) => { wsUrl: string; token: string } | null
  /** 会话是否已在 Host 侧完成可信绑定（`RuntimeInputStore` 里有记录）。 */
  isSessionBound?: (sessionId: string) => boolean
  /**
   * 把会话从宿主的归档名单里恢复出来。
   *
   * 归档是 Workspace 级的状态：被归档的会话在 `agent/pre-step` 就被
   * `ArchivedSessionGate` reject 掉，从而**零模型调用、没有 assistant/message、
   * 没有 Source**。桥接把消息 `followup` 进去之后收不到任何回应，自己却以为
   * 投递成功（`delivered` 计的是「交给了 Host」），用户看到的是「发了没反应」。
   *
   * QQ 会话由桥接独占管理，用户归档它没有意义（下一条消息又会把它恢复使用），
   * 所以每次投递前都先确保它不在归档名单里。缺省不注入——测试与一次性脚本用。
   */
  unarchiveSession?: (sessionId: string) => Promise<void>
  /**
   * 把会话挂进「QQ 聊天」工作区。
   *
   * 只给 `agents.create` 传 `meta.cwd` 不够：宿主只在 `workspace/create`
   * 时登记工作区条目，光有 cwd 的会话会掉进侧栏的「未分组」。dsh-qq 也是
   * 先 `workspace.create` + `rename`，再把会话挂进去。缺省不注入——测试用。
   */
  ensureSessionWorkspace?: (sessionId: string) => Promise<void>
  /**
   * 按固定会话 id 走宿主正式创建路径（`workspace/create` + `session/create`）。
   *
   * 为什么不用 `agents.create`：它造出来的会话不在宿主账目里——`insertSessionBefore`
   * 直接回 `workspace/move-invalid: the session is not accounted`，侧栏只能落到
   * 「未分组」，事后补登又多一个失败点。宿主自己的 `session/create` 会同时建会话、
   * 建 Agent 并登记进工作区（真机实测：返回后 `session/state` 就是 `active: true`、
   * `queue: []`，走的是「有活 Agent」分支而不是冷态分支）。
   *
   * @param sessionId 期望的会话 id（QQ 侧约定 `qq-private-<uid>` / `qq-group-<gid>`）。
   * @returns 宿主实际建出来的会话 id。正常等于传入值；不等说明宿主没复用这个 id
   *          （只有「命名的空会话可复用」时才沿用），那种情况下投递等于投进另一个
   *          会话，调用方必须停下核对而不是接着用。
   */
  createSessionThroughControllers?: (sessionId: string, isCurrent: () => boolean) => Promise<string>
  /**
   * 显式允许旧版 `agents.create` 建会话（默认关闭）。
   *
   * GPT 第 1 轮第 1 条：生产路径不能「悄悄回退」到账外创建。这里把它做成独立开关，
   * 只有测试夹具与一次性脚本会开；产品装配不注入，缺了 `createSessionThroughControllers`
   * 就直接报错而不是换个方式建会话。
   */
  allowLegacyAgentCreate?: boolean
  ingestGroupMessage?: (input: GroupMessageInput, isActive: () => boolean) => Promise<{ retained: boolean; replayed: boolean } | null>
  /**
   * 时段外的独立私聊采集入口（replySchedules 第二批，GPT 第 2 轮裁定 (a)）。
   *
   * 只写 Core 的 Source + 一条 conversation 事件；不建回复轮、不排队、不发送。
   * 不注入时退回「只记诊断」，并且日志会明确写未采集——不能拿诊断冒充记忆。
   */
  ingestPrivateMessage?: (input: {
    media?: OneBotInbound['media']
    stableUserId: string
    messageId: string
    text: string
    at: string
    /** 第 223 轮②：收到这条消息的可信登录账号（未知时不传）。 */
    accountId?: string
    /**
     * 第 224 轮 D3：OneBot 事件自带的消息发生时间（秒级 epoch 换算成 ISO）。
     *
     * 与 `at`（收到时刻）分开传：上游补推的旧消息事件时间可能早于绑定，
     * 规划必须按事件时间判窗口，否则绑定前的原文会被当成新素材封存。
     */
    eventAt?: string
  }, isCurrent: () => boolean) => Promise<{ sourceId: string; eventId: string | null; replayed: boolean } | null>
  /**
   * 宿主的自动采集开关（`capture.enabled`）。false 时时段外那条路径也不调 sink，
   * 保证「采集关闭 → Source 0」是桥接层能证明的行为，而不是靠 sink 内部兜底。
   */
  captureEnabled?: boolean
  toolGuardAvailable?: () => boolean
  /**
   * B-1（第 195 轮）：可注入的时钟（毫秒）。
   *
   * 出站判定有两条时钟来源：队列复核读这里，额度账本读 `QqQuotaLedger` 自己的 `now`。
   * 生产里两者都指向真实时钟，没有问题；但验收「额度腾出时刻 → 找回复时段起点」时，
   * 如果只有账本能注入时钟，就会出现「按 23:10 算额度、却按真实时间判窗外」的假结果
   * （第 195 轮端到端用例就是这么差出三个小时的）。所以这里一并开放注入点。
   */
  now?: () => number
  onGroupConnectionGap?:()=>void
  /**
   * UI-4（v47）：对象级发言额度的预占账本。
   *
   * 缺省为 null（测试与一次性脚本用）——此时额度只按进程内 `ContactRateLimiter`
   * 判，重启清零。生产必须注入，否则 QL3/QL5/QL6/QL7/QL8 都不成立。
   */
  quota?: QqQuotaPort | null
  /** UI-5：词库（缺省时不注入）。 */
  slang?: SlangInjectionStore | null
  /**
   * UI-5（第 223 轮③）：宿主这一轮还剩多少字符可用于注入。
   *
   * 返回 `null` 表示拿不到这个信号（例如桌面会话没有投影预算），此时只受
   * `slangBudgetChars` 约束；返回 0 表示这轮已没有余量，注入必须整段放弃。
   * 取「配置上限与剩余量中更小者」，不做任何自动放大。
   *
   * 入参是这一轮的会话 id（能算出来时），让宿主按会话取样本；算不出来就传 null。
   */
  slangRemainingChars?: (sessionId?: string | null) => number | null
  /**
   * 第 224 轮（GPT 第 2 轮裁定①）：宿主这一轮还剩多少 token。
   *
   * 字符预算只能保证「不超过多少字」；宿主真正卡的是 token。注入端拿不到这个信号时
   * 只能按字符约束，拿到时就按 `chars / 1.2` 对整段（标题 + 条目 + 尾注 + 分隔符）
   * 再算一遍，超了就整段不注入。
   */
  slangRemainingTokens?: (sessionId?: string | null) => number | null
  /**
   * 授权代次的持久化（迁移 36，策略侧）。
   *
   * 缺省不持久化——测试与一次性脚本用。生产必须注入：不注入则重启后 `#accessEpochs`
   * 从 0 起，而任务行上的 `access_epoch` 可能是 2 或 3，所有在途回复都会被判
   * `access-superseded`（比误发安全，但会让重启后的回复静默失败）。
   */
  accessEpochStore?: {
    load(): Map<string, number>
    save(epochs: ReadonlyMap<string, number>): void
    /**
     * 两阶段提交（迁移 37）。缺省时退化成「只有 save」——也就是 v36 的行为：
     * 崩溃点落在「覆盖文件已写、代次没落库」时会放行旧的在途任务。
     * 生产必须注入这两个动作。
     */
    begin?(targets: ReadonlyMap<string, number>): void
    commit?(epochs: ReadonlyMap<string, number>): void
    /** 读出「上次没走完的授权变更」；这些 peer 在确认前不得派遣。 */
    loadPending?(): Map<string, number>
  }
  /**
   * BL-07-C：权限被收回时上报（稳定号 → 是否私聊）。
   * 宿主没有删除/归档会话的 API，插件只能记账供人工复查，不能声称已清理。
   */
  onAccessRevoked?(peers: ReadonlyArray<{ key: string; kind: 'private' | 'group' }>): void
  /**
   * BL-07-C（GPT 第 138 轮 2）：权限**实际恢复**时上报（从 false 变 true 的那个 peer）。
   * 待复查记录要在这里结清——「下次补挂放行时结清」不等于「重新授权实际生效后结清」。
   * 与 `onAccessRevoked` 对称；只在两阶段提交成功之后调用。
   */
  onAccessRestored?(peers: ReadonlyArray<{ key: string; kind: 'private' | 'group' }>): void
}

export type QqBridgeTarget =
  | { kind: 'private'; userId: string }
  | { kind: 'group'; groupId: string }

const SESSION_PREFIX_PRIVATE = 'qq-private-'
const SESSION_PREFIX_GROUP = 'qq-group-'

/**
 * `resume` 的失败原因是不是「这个会话不存在」。
 *
 * 宿主对「没有这个会话」和「有会话但这个选项现在用不了」都走同一个 reject，
 * 而两者的正确反应相反：前者该新建，后者新建会在磁盘上多出一个半成品会话，
 * 且它不在宿主账目里（后续任何 workspace 操作都认不到）。所以这里只认明确的
 * 不存在信号，其余一律当失败上抛，由调用方决定要不要人工核对。
 *
 * 判定顺序（GPT 第 1 轮第 1 条）：
 * 1. 有结构化 `code` 就只信 code——`session/not-found` 之类才算「不存在」，
 *    其它 code 一律不信文本，避免把「依赖缺失 / 存储没起来」误判成会话不存在；
 * 2. 没有 code 时才看文本，而且必须同时带上「session/会话」这个主语，
 *    不再接受裸的 `not found` / `ENOENT` / `does not exist`（这些太容易误伤）。
 */
const MISSING_SESSION_CODES = new Set(['session/not-found', 'SESSION_QUERY_SESSION_NOT_FOUND', 'session/not_found'])

/**
 * 能证明「这条消息根本没发出去」的失败码（GPT 第 190 轮第 2 条）。
 * 只有命中这里的失败才可以归还额度；超时、断连、发送后抛错都属于「可能已发出」，
 * 结算一律记 `unknown`——宁可少发，也不许退额重发。
 */
const PRE_SEND_FAILURE_CODES = new Set([
  'transport-closed',
  'not-connected',
  'transport-unavailable',
  'invalid-target',
  'target-unresolved'
])

/** 从错误对象上取结构化 code；宿主错误可能是 `{code}` 或 `{details:{code}}`。 */
function errorCodeOf(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null
  const record = error as { code?: unknown; details?: unknown }
  if (typeof record.code === 'string' && record.code !== '') return record.code
  const details = record.details
  if (details !== null && typeof details === 'object') {
    const inner = (details as { code?: unknown }).code
    if (typeof inner === 'string' && inner !== '') return inner
  }
  return null
}

/** 文本兜底：主语必须是 session/会话，动作必须是「不存在」。 */
const MISSING_SESSION_TEXT = /(?:session|会话)[^\n]{0,48}(?:not\s*found|does\s+not\s+exist|不存在|未找到)|no\s+such\s+session/i

export function looksLikeMissingSession(error: unknown): boolean {
  const code = errorCodeOf(error)
  if (code !== null) return MISSING_SESSION_CODES.has(code)
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return MISSING_SESSION_TEXT.test(text)
}

/**
 * 会话 id 约定：Host 的 `agent/created` 用前缀判断 platformHint。
 *
 * 第 206 轮：私聊 id 带上**登录账号**——`qq-private-<账号>-<对端号>`。
 * 理由：只用对端号时，甲、乙两个登录账号和同一个人聊天会落进同一个 Agent 会话，
 * 历史就串了（句柄只隔离「谁拿着按钮」，管不到底层会话定位）。
 * 不带账号时仍按旧形态 `qq-private-<对端号>` 生成，供迁移前的历史会话继续被认出来。
 */
export function qqSessionIdFor(target: QqBridgeTarget, accountId?: string | null): string {
  const account = typeof accountId === 'string' ? accountId.trim() : ''
  // 第 207 轮：群会话同样带登录账号。宿主在群会话 id 之外没有账号级历史隔离，
  // 甲、乙两个账号打开同一个群会落进同一个 Agent 会话，群历史就串了。
  if (target.kind !== 'private') {
    return account === ''
      ? `${SESSION_PREFIX_GROUP}${target.groupId}`
      : `${SESSION_PREFIX_GROUP}${account}-${target.groupId}`
  }
  return account === ''
    ? `${SESSION_PREFIX_PRIVATE}${target.userId}`
    : `${SESSION_PREFIX_PRIVATE}${account}-${target.userId}`
}

/**
 * 可信登录账号（第 209 轮）。
 *
 * 只有宿主报过的登录账号才算「可信」。空串/空白/缺失一律回空串：入站路径据此
 * **停止新建会话**，旧 id 形态只用来认历史。抽成函数是为了让「什么算没有账号」
 * 只有一个判定点——桥里和测试读的是同一个函数。
 */
export function qqTrustedAccountId(selfId: string | null | undefined): string {
  return typeof selfId === 'string' ? selfId.trim() : ''
}

/** 从账号化会话 id 里取登录账号；旧形态（没有账号段）返回 null。 */
export function qqAccountOfSession(sessionId: string): string | null {
  // 账号化形态是 `qq-(private|group)-<账号>-<对端或群号>`；旧形态没有账号段。
  const match = /^qq-(?:private|group)-([1-9][0-9]{0,19})-[1-9][0-9]{0,19}$/.exec(sessionId)
  return match?.[1] ?? null
}

/** 从会话 id 还原投递目标；不认识的前缀返回 null。 */
export function qqTargetOf(sessionId: string): QqBridgeTarget | null {
  if (sessionId.startsWith(SESSION_PREFIX_PRIVATE)) {
    const rest = sessionId.slice(SESSION_PREFIX_PRIVATE.length)
    if (rest === '') return null
    // 新形态 `<账号>-<对端号>`：两段都是纯数字才按账号化形态解释，
    // 否则整段当对端号（旧形态，也接住历史会话）。
    const parts = rest.split('-')
    if (parts.length === 2 && /^\d+$/.test(parts[0] ?? '') && /^\d+$/.test(parts[1] ?? '')) {
      const userId = parts[1] ?? ''
      return userId === '' ? null : { kind: 'private', userId }
    }
    return { kind: 'private', userId: rest }
  }
  if (sessionId.startsWith(SESSION_PREFIX_GROUP)) {
    const rest = sessionId.slice(SESSION_PREFIX_GROUP.length)
    if (rest === '') return null
    // 群的新形态同样是 `<账号>-<群号>`；旧形态整段是群号。
    const parts = rest.split('-')
    if (parts.length === 2 && /^\d+$/.test(parts[0] ?? '') && /^\d+$/.test(parts[1] ?? '')) {
      const groupId = parts[1] ?? ''
      return groupId === '' ? null : { kind: 'group', groupId }
    }
    return { kind: 'group', groupId: rest }
  }
  return null
}

/** P4-A 固定拒绝文案；不做任务分发，也不引用会话内容。 */
export const QQ_REJECT_TEXT = '当前暂不接受未授权的私聊消息。'

const DEFAULT_REJECT_COOLDOWN_MS = 24 * 60 * 60_000
const DEFAULT_REJECT_GLOBAL_LIMIT = 20
const DEFAULT_REJECT_GLOBAL_WINDOW_MS = 60 * 60_000
/** 与 `packages/qq` 的 stableId 同一口径：纯数字、无前导零、长度 1–20。 */
const QQ_ADMISSION_ID = /^[1-9][0-9]{0,19}$/
/**
 * 第 57 轮 P1-D：配置不可信期间的重读节流。
 *
 * 暂停期间每次收发都会试着重读覆盖层——读盘很便宜，但入站可能成批到达，
 * 一秒一次足够让「还原文件」几乎立刻生效，又不会把磁盘打满。
 */
const CONFIG_RECHECK_MS = 1_000

/**
 * 黑名单判定（QQ-UI-2e 的唯一实现）。
 *
 * 单独导出来是为了能被测试直接反证「黑名单先于白名单」这类顺序契约——
 * 桥内部的 #isAllowed 是私有的，只靠端到端消息跑不出来顺序问题。
 */
export function isBlockedTarget(
  blocked: { private: string[]; groups: string[] } | null | undefined,
  kind: 'private' | 'group',
  id: string,
): boolean {
  if (blocked === null || blocked === undefined) return false
  const list = kind === 'private' ? blocked.private : blocked.groups
  return Array.isArray(list) && list.includes(id)
}

export interface QqAllowList {
  ids: Set<string>
  /** 白名单整份是否有效；无效时 `ids` 为空且一律拒绝。 */
  valid: boolean
}

/**
 * 解析 `qq.allowFrom`。任何一条非法（空串、通配符、非数字、超长）都让整份白名单失效，
 * 不做「跳过坏条目继续放行」——P4-A 的默认必须是拒绝。
 */
export function parseQqAllowFrom(
  allowFrom: { owner?: string; extra?: string[]; groups?: string[] } | undefined,
): QqAllowList {
  const owner = typeof allowFrom?.owner === 'string' ? allowFrom.owner.trim() : ''
  const extra = Array.isArray(allowFrom?.extra) ? allowFrom.extra : []
  const ids = new Set<string>()
  let valid = owner !== '' && QQ_ADMISSION_ID.test(owner)
  if (valid) ids.add(owner)
  for (const raw of extra) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!QQ_ADMISSION_ID.test(id)) {
      valid = false
      continue
    }
    ids.add(id)
  }
  if (!valid) ids.clear()
  return { ids, valid }
}

/**
 * 从 SnowLuma 安装目录只读发现 OneBot WS 端点。
 * 每个账号一个 `config/onebot_<QQ>.json`，取 `networks.wsServers[0]`；
 * `0.0.0.0` / `::` 是监听地址，连接改回环。只读，不改 SnowLuma 任何文件。
 */
export { discoverSnowLumaWs }

/** OneBot WS 客户端的最小形状；只声明桥实际调用的成员。 */
export type { QqSocketLike }

interface MessageEventLike {
  post_type?: string
  message_type?: string
  sub_type?: string
  meta_event_type?: string
  notice_type?: string
  user_id?: number | string
  group_id?: number | string
  self_id?: number | string
  message_id?: number | string
  /** OneBot v11 事件时间（秒级 epoch）。 */
  time?: number
  raw_message?: string
  message?: unknown
  sender?: { user_id?: number | string }
  echo?: string | number
  status?: { good?: boolean; online?: boolean }
}

/** 一条入站消息的规范化结果：模型只应看到 text，原始 CQ/URL/路径不再外泄。 */
export interface OneBotInbound {
  text: string
  /** 媒体段只留类型与数量；不保留文件名、URL、本地路径。 */
  media: Array<{ type: string; count: number }>
  replyToMessageId: string | null
  mentions: number
  /** 字符串兜底仅用于可读摘要，不作为接入端结构化能力的证明。 */
  structured: boolean
  /** 只有含有效标识的结构化段才进入接入端能力观察。 */
  observedMedia: string[]
}

const MEDIA_LABELS: Readonly<Record<string, string>> = {
  image: '[图片]',
  mface: '[表情]',
  face: '[表情]',
  record: '[语音]',
  video: '[视频]',
  file: '[文件]',
  forward: '[转发消息]',
  json: '[消息]',
  xml: '[消息]',
  dice: '[骰子]',
  rps: '[猜拳]',
  shake: '[戳一戳]',
  poke: '[戳一戳]',
}

const CQ_PATTERN = /\[CQ:([a-zA-Z0-9_]+)((?:,[^\]]*)?)\]/g

function decodeCqText(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function mediaLabel(type: string): string {
  return MEDIA_LABELS[type] ?? '[消息]'
}

function addMedia(media: Array<{ type: string; count: number }>, type: string): void {
  const found = media.find((item) => item.type === type)
  if (found) found.count += 1
  else media.push({ type, count: 1 })
}

function identifiedMedia(type: string, data?: Record<string, unknown>): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const has = (value: unknown) => typeof value === 'string' && value.trim().length > 0
  switch (type) {
    case 'image':
    case 'record':
      return has(data.file) || has(data.file_id) || has(data.url)
    case 'file':
      return has(data.file_id) || has(data.file) || has(data.id)
    case 'face':
      return (typeof data.id === 'number' && Number.isSafeInteger(data.id) && data.id >= 0) ||
        (typeof data.id === 'string' && /^\d+$/u.test(data.id))
    case 'mface':
      return has(data.emoji_id) || has(data.key) || has(data.file)
    default:
      return false
  }
}

/** 结构化消息段是首选；raw_message 只在没有结构化消息时作为受限兜底。 */
export function oneBotMessage(event: MessageEventLike, maxText = 8000): OneBotInbound {
  const media: Array<{ type: string; count: number }> = []
  const observedMedia = new Set<string>()
  let replyToMessageId: string | null = null
  let mentions = 0
  const parts: string[] = []

  if (Array.isArray(event.message)) {
    for (const segment of event.message) {
      if (segment === null || typeof segment !== 'object') continue
      const typed = segment as { type?: unknown; data?: Record<string, unknown> }
      const type = typeof typed.type === 'string' ? typed.type : ''
      if (type === 'text') {
        if (typeof typed.data?.text === 'string') parts.push(typed.data.text)
        continue
      }
      if (type === 'reply') {
        replyToMessageId ??= oneBotMessageId(typed.data?.id)
        continue
      }
      if (type === 'at') {
        if (oneBotAccountId(typed.data?.qq) !== null || typed.data?.qq === 'all') mentions += 1
        const name = typed.data?.name
        parts.push(typeof name === 'string' && name.trim() ? `@${name.trim()}` : '@某人')
        continue
      }
      if (Object.hasOwn(MEDIA_LABELS, type)) {
        if (identifiedMedia(type, typed.data)) observedMedia.add(type)
        addMedia(media, type)
        parts.push(mediaLabel(type))
        continue
      }
      // 未知段不猜内容，也不把原始 data 带进模型。
      parts.push('[消息]')
    }
  } else {
    const raw = typeof event.message === 'string' && event.message.length > 0 ? event.message
      : typeof event.raw_message === 'string' ? event.raw_message : ''
    let cursor = 0
    CQ_PATTERN.lastIndex = 0
    for (let match = CQ_PATTERN.exec(raw); match !== null; match = CQ_PATTERN.exec(raw)) {
      if (match.index > cursor) parts.push(raw.slice(cursor, match.index))
      cursor = match.index + match[0].length
      const type = match[1]
      if (type === 'reply') {
        const id = /(?:^|,)id=([^,]+)/.exec(match[2] ?? '')?.[1]
        replyToMessageId ??= oneBotMessageId(id)
        continue
      }
      if (type === 'at') {
        mentions += 1
        const name = /(?:^|,)name=([^,]+)/.exec(match[2] ?? '')?.[1]
        parts.push(name ? `@${decodeCqText(name)}` : '@某人')
        continue
      }
      if (type === 'text') {
        const text = /(?:^|,)text=([^,]+)/.exec(match[2] ?? '')?.[1]
        if (text) parts.push(decodeCqText(text))
        continue
      }
      if (Object.hasOwn(MEDIA_LABELS, type)) {
        addMedia(media, type)
        parts.push(mediaLabel(type))
        continue
      }
      // 未知 CQ 标签只留占位；file/url/路径等参数一律丢弃。
      parts.push('[消息]')
    }
    if (cursor < raw.length) parts.push(raw.slice(cursor))
  }

  let text = parts.join('')
  if (text.trim().length === 0 && (media.length > 0 || mentions > 0)) {
    text = media.length > 0 ? mediaLabel(media[0].type) : '@某人'
  }
  return { text: text.slice(0, maxText), media, replyToMessageId, mentions, observedMedia: [...observedMedia], structured: Array.isArray(event.message) }
}

/** Preserve structured context counts without storing quote IDs or mention targets. */
function captureSegments(input: OneBotInbound): OneBotInbound['media'] {
  // Core accepts eight summaries per source, including structured context.
  const context: OneBotInbound['media'] = []
  if (input.structured && input.replyToMessageId) context.push({ type: 'reply', count: 1 })
  if (input.structured && input.mentions) context.push({ type: 'at', count: Math.min(99, input.mentions) })
  const media = input.media.slice(0, 8 - context.length)
    .map(({ type, count }) => ({ type, count: Math.min(99, count) }))
  return media.concat(context)
}

/** 兼容旧调用：只取文本。 */
export function oneBotText(event: MessageEventLike, maxText = 8000): string {
  return oneBotMessage(event, maxText).text
}

/**
 * OneBot v11 的 `time` 是**秒**级 epoch；转成 ISO 前先做范围校验，
 * 不合法就返回 null（让下游按「没有事件时间」处理，而不是拿接收时间冒充）。
 */
export function oneBotEventTimeIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value <= 0 || value > 1e11) return null
  const ms = value * 1000
  if (Math.abs(ms) > 8.64e15) return null
  try {
    return new Date(ms).toISOString()
  } catch {
    return null
  }
}

/** 用户消息的最小 DSH 形状（与 PreStep 注入消息同一套字段）。 */
export function qqUserMessage(
  text: string,
  messageId?: string | null,
  media: Array<{ type: string; count: number }> = [],
  eventAt: string | null = null,
): Record<string, unknown> {
  return {
    id: `msg_qq_${messageId ?? Math.random().toString(36).slice(2, 12)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'user',
      ...(media.length > 0 || eventAt !== null
        ? {
            psyche: {
              ...(media.length > 0 ? { media } : {}),
              // 第 21 轮探针：把 OneBot 事件时间挂在消息上，看宿主会话事件是否透传。
              ...(eventAt === null ? {} : { eventAt }),
            },
          }
        : {}),
    },
  }
}

/** P4-B-2：出站统一换行并去除开头的完整空白行；保留首行缩进和段落。 */
export function normalizeOutgoingText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/^(?:[^\S\n]*\n)+/u, '')
}

export interface OneBotOutgoingSegment {
  type: 'reply' | 'text' | 'record'
  data: { id?: string; text?: string; file?: string }
}

/**
 * P4-B-2：OneBot 出站消息一律用结构化段。
 * - 文本段不会被 OneBot 当作 CQ 码解析，模型/用户内容里的 `[CQ:...]` 只是普通字符；
 * - 引用段只接受调用方已绑定的平台消息 id，使用结构化 `reply` 段。
 */
export function buildOutgoingMessage(text: string, replyToMessageId?: string | null): OneBotOutgoingSegment[] {
  const segments: OneBotOutgoingSegment[] = []
  if (replyToMessageId !== undefined && replyToMessageId !== null && replyToMessageId !== '') {
    segments.push({ type: 'reply', data: { id: replyToMessageId } })
  }
  segments.push({ type: 'text', data: { text: normalizeOutgoingText(text) } })
  return segments
}

export type QqReplyOutboxGate =
  | { readonly ok: true; readonly seq: number; readonly messageId: string }
  | { readonly ok: false; readonly reason: string }

/**
 * P4-B-4-2b：只有「模型最终回复」才能进 Outbox。
 * 工具结果、中间态、被中断的回复、缺 message.id 或会话 seq 的事件一律不允许入队。
 */
export function qqReplyOutboxGate(event: { type?: string; seq?: unknown; data?: unknown }): QqReplyOutboxGate {
  if (event.type !== 'assistant/message') return { ok: false, reason: 'event-type' }
  const data = event.data as { message?: { id?: unknown; interrupted?: unknown; source?: { kind?: unknown } } } | undefined
  const message = data?.message
  if (message === undefined) return { ok: false, reason: 'missing-message' }
  if (message.source?.kind !== 'model') return { ok: false, reason: 'not-model-final' }
  if (message.interrupted === true) return { ok: false, reason: 'interrupted' }
  if (typeof message.id !== 'string' || message.id === '') return { ok: false, reason: 'missing-message-id' }
  if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq <= 0) {
    return { ok: false, reason: 'invalid-seq' }
  }
  return { ok: true, seq: event.seq, messageId: message.id }
}

type OneBotProbeAction = 'get_login_info' | 'get_status' | 'get_version_info'

interface PendingSend {
  resolve: (value: { ok: boolean; messageId?: string; error?: string; quote?: 'applied' | 'omitted-unbound' | 'omitted-unsupported' }, correlated?: boolean) => void
  timer: unknown
  strictAck: boolean
  quote?: 'applied' | 'omitted-unbound' | 'omitted-unsupported'
}

/**
 * P0-A：一条入站消息在准入那一刻定死的快照。
 *
 * 回复要等模型生成完才发，这段空档正是撤权窗口。快照必须跟着**这条消息**走，
 * 不能跟着 peer 走——否则同一对象的后续入站会覆盖前一跳的代次与引用目标。
 */
interface QqAdmission {
  /** 准入那一刻该对象的授权代次。 */
  readonly accessEpoch: number
  /** 这条入站对应的平台消息 id，出站引用只能引它。 */
  readonly quoteMessageId: string | null
  /** 授权对象键，仅用于日志与诊断。 */
  readonly peerKey: string
  readonly access: QqAccessProof
  readonly preferVoice?: boolean
}

export interface QqAccessProof {
  readonly accountId: string
  readonly accountEpoch: number
  readonly accessEpoch: number
}

export function sameQqAccessProof(current: QqAccessProof | null, original: QqAccessProof): boolean {
  return current !== null && current.accountId === original.accountId &&
    current.accountEpoch === original.accountEpoch && current.accessEpoch === original.accessEpoch
}

/** P1：单次 WS 握手超时；超时按一次失败进入退避，不无限等待。 */
const CONNECT_TIMEOUT_MS = 10_000
/** P1：连接存活满该窗口才清零退避；抖动式“刚连上就断”不得重置。 */
const STABLE_WINDOW_MS = 30_000
/** 前多少次失败按指数退避；超过之后转慢速探测（见 `#scheduleReconnect`）。 */
const RECONNECT_FAST_LIMIT = 20
/** 指数退避阶段单次间隔的上限。 */
const RECONNECT_FAST_CEILING_MS = 30_000
/**
 * 慢速阶段的固定间隔。
 *
 * 原先定 5 分钟，实测代价太大：SnowLuma 起来后如果正好落在慢速档，用户发来的消息要等
 * 最多 5 分钟才会被接收，他只会看到「发了没反应」。60 秒既压住空转频率，又把恢复延迟
 * 控制在一分钟内。
 */
const RECONNECT_SLOW_CEILING_MS = 60_000

/** 默认的自然日时区：没有覆盖值时账本按它算自然日（与 index.ts 构造账本时一致）。 */
export const DEFAULT_QUOTA_TIME_ZONE = 'Asia/Shanghai'

export class QqBridge {
  readonly #config: QqBridgeConfig
  readonly #provider: QqProvider
  readonly #messageNamespace: string
  readonly #configuredWsUrl: string | null
  readonly #deps: QqBridgeDeps
  /** UI-4：预占账本；null 时只有进程内限流（重启清零）。 */
  readonly #quota: QqQuotaPort | null
  readonly #slang: SlangInjectionStore | null
  /**
   * 词条注入段的字符预算。默认 600；宿主/覆盖层可以调小（比如上下文本来就紧张），
   * 但**不会超过** `selectForPrompt` 自己的 600 上限。标题与「另有 N 条未注入」都算在这里面。
   */
  readonly #slangBudgetChars: number
  /** 第 224 轮第 5 轮裁定：分词契约。只有 `'byte-bpe'` 才允许用「token ≤ 字节数」判额度。 */
  readonly #slangTokenizer: 'byte-bpe' | 'unknown'
  /**
   * 第 224 轮第 6 轮裁定：契约是给哪一对 provider/model 声明的。
   *
   * 声明了 `byte-bpe` 还不够——那可能是上一个模型留下的。判定时拿它与
   * **本轮实际执行**的那一对（`#effectiveModel()`，含运行期覆盖）比：任一为空
   * 或对不上，一律当没核验（不注入）。读不到实际模型时同样按未核验处理。
   */
  readonly #slangDeclaredProvider: string
  readonly #slangDeclaredModel: string
  /** B-1：出站判定的时钟（生产是 `Date.now`，验收可注入推进）。 */
  readonly #clock: () => number
  readonly #sessions = new Map<string, QqBridgeTarget>()
  readonly #diagnosticSessions = new Set<string>()
  /**
   * 旧会话被归档且恢复不了时，改用的新会话 id。
   *
   * 归档的会话在 `agent/pre-step` 就被 Host 拒掉，消息投进去也没有任何回应；宿主把归档
   * 集合缓存在内存里，改 `workspace.json` 不生效，只能走 `workspace/unarchiveSession`。
   * 那个接口调用失败（权限、宿主版本、会话已被删除）时不能就此放弃——按用户的要求，
   * 归档了就换一个新会话，让对话继续，而不是原地等一个永远不来的回复。
   */
  readonly #sessionOverrides = new Map<string, string>()
  #sessionGeneration = 0
  /** P4-B-2：每个会话最近收到、可用于引用回复的平台消息 id（有上限，内存态）。 */
  readonly #boundInbound = new Map<string, Set<string>>()
  /**
   * P0-A：准入那一刻定死的授权快照，按 **(会话 id, 入站消息 id)** 存。
   *
   * 之前按 peer 键（`private:<uid>`）存，一条迟到的回复会读到「同一 peer 最近一次准入」的代次：
   * M2 生成期间 M3 又准入一次（撤销后又加回、代次涨过一轮），M2 的回复就带着 M3 的代次出门，
   * 复核等于没做。快照必须跟消息绑，不跟人绑。
   *
   * 键里必须带会话：平台消息 id 只在单个会话内唯一，两个会话出现同一个 id 时不能互相覆盖。
   */
  readonly #admissions = new Map<string, QqAdmission>()
  /** 某会话里已由 `turn/start` 打开、还没 `turn/end` 的轮次。 */
  readonly #openTurns = new Map<string, Set<number>>()
  /** `${sessionId}#${turn}` → 这一轮绑定到的入站消息 id（正常情况下恰好一条）。 */
  readonly #turnInbounds = new Map<string, Set<string>>()
  /**
   * `${sessionId}#${turn}` → 绑定成功那一刻固定的准入快照。
   *
   * 只存消息 id、出站时再回 `#admissions` 查是不够的：同一个键（同会话同 id）后来又被
   * 重新写入（重复投递、重放、超时重试），旧回复就会拿到新快照里的新代次。绑定时把
   * `accessEpoch`/`quoteMessageId`/`peerKey` 一起扣下来，这条回复此后只认这一份。
   */
  readonly #turnAdmissions = new Map<string, QqAdmission>()
  /**
   * `${sessionId}#${turn}` → 这一轮的入站归属已经无法确定。
   *
   * 两个 turn 同时开放时又来了一条已准入入站：既可能是新轮的，也可能是补发给旧轮的，
   * 宿主不给线索，我们也不猜。受影响的开放轮次全部标进来，出站时一律失败关闭。
   */
  readonly #ambiguousTurns = new Set<string>()
  readonly #pending = new Map<string, PendingSend>()
  readonly #voiceRpc = new QqVoiceRpc()
  #voiceWork: AbortController | null = null
  #voiceObservation: string | null = null
  #voiceSendWork: AbortController | null = null
  #voiceSendObservation: string | null = null
  #voiceCapabilityEpoch = 0
  readonly #voicePreparing = new Set<string>()
  readonly #oneShotSends = new Set<AbortController>()
  readonly #observedCapabilities = new Map<QqCapability, QqCapabilityObservation>()
  /** 已处理的 message_id → 处理时间；防重放/重复投递（10 分钟、1000 条上限）。 */
  readonly #seen = new Map<string, number>()
  readonly #oneBotConnection: QqOneBotConnection
  get #socket(): QqSocketLike | null { return this.#oneBotConnection.socket }
  get #endpoint() { return this.#oneBotConnection.endpoint }
  #oneBotProbe: { action: OneBotProbeAction; echo: string; timer: unknown } | null = null
  #profileFailure: QqProtocolStatus['failure'] = null
  #backendVersion: NonNullable<QqProtocolStatus['backend']> | null = null
  #stopped = true
  #stopping: Promise<void> | null = null
  /** 每次启动/停止都使上代队列和 socket 回调失效。已交给 Host 的工作不能撤回。 */
  #generation = 0
  #attempts = 0
  /**
   * 重连的可观测状态：给管理页回答「网关到底在不在」。
   * 之前面板只有 `connection: disconnected`，用户分不清是插件坏了、
   * 白名单拒了，还是 SnowLuma 根本没开——这三种在界面上长得一样。
   */
  #lastAttemptAt: string | null = null
  #nextAttemptAt: string | null = null
  #echo = 0
  /** 最近一次发送超时后，无 echo 回执已无法可靠归属；新连接前忽略无 echo 结算。 */
  #ackAmbiguous = false
  /** P4-B-4-2b：仅在 enabled 时挂载；关闭时保持原直发路径。 */
  #replyOutboxStore: QqReplyQueuePort | null = null
  #replyOutboxWorker: QqReplyWorkerHandle | null = null
  #replyOutboxEnabled = false
  readonly #replyOutboxIntervalMs: number
  #resolveContactId: ((stableUserId: string) => Promise<string | null> | string | null) | null = null
  #listeners: Array<() => void> = []
  /** 心跳自评的接收链路健康度；null = 还没收到心跳（保守放行）。 */
  #receiveHealthy: boolean | null = null
  /** 账号会话在线；null = 未知（老运行时没有 bot_status）。 */
  #accountOnline: boolean | null = null
  #lastHealthWarnAt = 0
  /** P4-A：解析后的私聊白名单；无效时 `valid=false`，全部拒绝。 */
  readonly #allow: QqAllowList
  /**
   * Q1：控制中心写入的覆盖值；`null` 表示跟随宿主配置。
   *
   * 保留 `#allow` 作为「宿主配置基线」而不是就地改写它，是为了让「恢复宿主配置」
   * 能真的退回宿主值，而不是退回到某个被改过的中间态。
   */
  #accessOverride: { owner: string; extra: string[]; groups?: string[] } | null = null
  /**
   * 黑名单覆盖（QQ-UI-2e）。null = 没有覆盖，等价于「谁都没拉黑」。
   * 与白名单分开存，判定时先看这里——冲突一律按拒绝处理。
   */
  #blockedOverride: { private: string[]; groups: string[] } | null = null
  #revokedOverride: { private: string[]; groups: string[] } | null = null
  /**
   * 第二批：目标级允许回复时段。
   *
   * 键是 `private:<QQ号>` / `group:<群号>`；没有键表示继承「随时可回复」。
   * 规则不授予任何权力——准入与代次检查先过，这里只决定「现在这个时刻允许回复吗」。
   */
  #replySchedules: QqReplySchedules = {}
  /**
   * 第 57 轮 P1-D：覆盖层是否可信。
   *
   * `null` 表示可信；非空是「不可信的原因」。覆盖文件整份校验失败时置位，
   * 之后所有依赖它的收发路径都暂停——不能退回宿主旧名单继续发，
   * 那会让主人设的暂停与时段在坏配置下悄悄失效。
   */
  #configUntrusted: string | null = null
  /** 暂停期间的重读节流时间戳（见 `#ensureConfigTrust`）。 */
  #configCheckAt = 0
  /** 重读覆盖层的回调，由 `src/index.ts` 注入。 */
  #configRecheck: (() => boolean) | null = null
  /**
   * 12a：每个授权对象（私聊对端 / 群）的授权代次。
   *
   * 存在的理由是「撤销之后再重新授权」这一种很具体的情况：B 被撤销时，旧任务在
   * 发送那一刻会因为不在名单里被拦下；但如果 B 撤销后又被重新加回来，只查名单
   * 就会把旧任务放出去——而那条回复是对「上一段授权」的回答。代次解决的是这个：
   * 任务在开工时记下当时的代次，发送前比对，不一致就丢。
   *
   * 只在**该对象的可发送性真的变了**时递增：重复保存同一份配置、或者只改了 C，
   * 不应该让 B 手里还没发出去的东西失效。
   */
  readonly #accessEpochs = new Map<string, number>()
  /**
   * 迁移 37：授权变更「已开始、未确认」的对象。
   *
   * 两处会写：启动时从库里读到 pending（上一个进程崩在中间）、以及本次提交失败。
   * 在集合里的对象一律不发——因为此时「名单」和「代次」可能来自两个不同的时刻，
   * 无法判断手里这条旧回复到底还算不算合法。宁可停下来等人重新授权一次。
   */
  readonly #pendingPeers = new Set<string>()

  /**
   * 上一次授权代次落库是否失败（第 61/8 轮第 1 条）。
   * 落库失败时不能让调用方以为配置已经全部生效：覆盖层应用器据此失败关闭。
   */
  #epochPersistFailed = false
  #epochReadFailed = false
  /** Q1：控制中心写入的默认模型覆盖；`null` 表示跟随宿主配置。 */
  #modelOverride: { provider: string; model: string; reasoningEffort?: string } | null = null
  readonly #rejectCooldownMs: number
  readonly #rejectGlobalLimit: number
  readonly #rejectGlobalWindowMs: number
  /** 陌生人 → 上次发送拒绝回复的时间（单用户 24 小时冷却）。 */
  readonly #rejectReplies = new Map<string, number>()
  /** 滚动窗口内的拒绝回复发送时间；只在内存，重启清零。 */
  #rejectGlobalAt: number[] = []
  #admission = {
    /** 未授权私聊事件数。 */
    rejected: 0,
    /** 实际尝试发送的拒绝回复数。 */
    rejectReplies: 0,
    /** 因冷却/全局额度被静默丢弃的拒绝回复数。 */
    rateLimitedDrops: 0,
    /** 拒绝回复发送失败数（不重试）。 */
    rejectSendErrors: 0,
    /** 群聊/临时群聊/未知类型等超出 P4-A 范围的入口数。 */
    outOfScopeDrops: 0,
  }
  /** P4-A-3：只读统计；全部为进程内计数，重启清零。 */
  #stats = {
    received: 0,
    delivered: 0,
    sendErrors: 0,
    /** P4-C-0：同会话队列已满而被拒绝的投递数（可观测，不静默丢弃）。 */
    queueRejects: 0,
    lastMessageAt: null as string | null,
    lastHeartbeatAt: null as string | null,
    lastSentAt: null as string | null,
  }
  #selfId: string | null = null
  #activationAccount: string | null = null
  #accountEpoch = 0
  #reportedAccountEpoch = -1
  readonly #accountView = randomUUID()
  readonly #echoPrefix = randomUUID()

  get #currentAccountView(): string {
    return `${this.#accountView}:${this.#accountEpoch}`
  }

  #advanceAccountEpoch(): void {
    this.#accountEpoch += 1
    this.#observedCapabilities.clear()
    this.#diagnostics.clear()
    // A session without a current admission may still deliver an old host callback.
    this.#diagnosticSessions.clear()
  }

  #updateSelfId(id: string | null): void {
    if (id === this.#selfId) return
    const previous = this.#selfId
    this.#selfId = id
    this.#advanceAccountEpoch()
    if (previous !== null) {
      this.#ackAmbiguous = true
      this.#dropPendingSends()
    }
  }

  #observeCapability(capability: QqCapability, evidence: QqCapabilityEvidence, intake?: QqCapabilityObservation['intake']): void {
    if (this.#stopped || this.#socket === null || this.#selfId === null) return
    this.#observedCapabilities.set(capability, { at: new Date(this.#clock()).toISOString(), evidence, ...(intake ? { intake } : {}) })
  }

  #observeInbound(inbound: OneBotInbound, intake: NonNullable<QqCapabilityObservation['intake']>, voiceInstance?: string): void {
    if (inbound.media.some(item => item.type === 'record')) this.#refreshVoiceObservation()
    if (voiceInstance) {
      this.#voiceObservation = voiceInstance
      this.#observeCapability('inboundVoice', 'voice-transcription', intake)
    }
    this.#observeCapability(intake === 'group-capture' ? 'groupIntake' : 'privateIntake', 'host-intake', intake)
    if (!inbound.structured) return
    if (inbound.replyToMessageId) this.#observeCapability('inboundQuote', 'onebot-event', intake)
    if (inbound.mentions > 0) this.#observeCapability('inboundMention', 'onebot-event', intake)
    for (const type of inbound.observedMedia) {
      if (type === 'image') this.#observeCapability('inboundImage', 'onebot-event', intake)
      else if (type === 'record' && this.#observedCapabilities.get('inboundVoice')?.evidence !== 'voice-transcription') {
        this.#observeCapability('inboundVoice', 'onebot-event', intake)
      }
      else if (type === 'face' || type === 'mface') this.#observeCapability('inboundEmoji', 'onebot-event', intake)
      else if (type === 'file') this.#observeCapability('inboundFile', 'onebot-event', intake)
    }
  }

  #voiceInstance(voice = this.#deps.voiceInput): string | null {
    // A connection allowed to settle sends without echo cannot safely mix in read RPC replies.
    if (this.#config.connectionProvider === undefined || this.#config.verifiedConnectionScopedAcks === true || this.#provider.id === 'waylay') return null
    return voice?.instance() ?? null
  }

  #voiceOutputInstance(): string | null {
    if (this.#config.connectionProvider === undefined || this.#config.verifiedConnectionScopedAcks === true || this.#provider.id === 'waylay') return null
    return this.#deps.voiceOutput?.instance() ?? null
  }

  #cancelVoice(): void {
    this.#voiceWork?.abort()
    this.#voiceSendWork?.abort()
    this.#voiceRpc.cancel()
  }

  async #privateVoiceText(event: MessageEventLike, text: string, account: string, current: () => boolean): Promise<{ text: string; voiceInstance?: string }> {
    const recognized = await this.#transcribeVoice(event, account, current, this.#deps.voiceInput)
    if (!recognized) return { text }
    const prefix = text.trim() === '[语音]' ? '' : `${text}\n`
    return { text: `${prefix}[语音转写] ${recognized.text}`.slice(0, this.#config.maxText ?? 8000), voiceInstance: recognized.instance }
  }

  async #transcribeVoice(event: MessageEventLike, account: string, current: () => boolean, voice: QqVoiceInput | undefined): Promise<{ text: string; instance: string } | null> {
    const socket = this.#socket
    if (!socket || !voice || this.#voiceWork || oneBotAccountId(event.self_id) !== account || event.message_id === undefined) return null
    const record = privateOneBotRecord(event.message)
    const instance = record && this.#voiceInstance(voice)
    if (!record || !instance || !current()) return null

    const work = new AbortController()
    const signal = AbortSignal.any([work.signal, AbortSignal.timeout(27_000)])
    this.#voiceWork = work
    const watch = setInterval(() => {
      try { if (!current() || this.#voiceInstance(voice) !== instance) work.abort() }
      catch { work.abort() }
    }, 500)
    watch.unref()
    try {
      const echo = `qq-media-${this.#echoPrefix}-${++this.#echo}`
      const wave = await this.#voiceRpc.read(socket, echo, account, record, signal)
      if (!wave || signal.aborted || socket !== this.#socket || !current() || this.#voiceInstance(voice) !== instance) return null
      const recognized = (await voice.transcribe(instance, wave, signal)).trim()
      if (signal.aborted || socket !== this.#socket || !current() || !recognized || this.#voiceInstance(voice) !== instance) return null
      return { text: recognized, instance }
    } catch { return null }
    finally {
      clearInterval(watch)
      if (this.#voiceWork === work) this.#voiceWork = null
    }
  }
  #nickname: string | null = null
  #connection: 'connected' | 'degraded' | 'disconnected' | 'unknown' = 'disconnected'
  /** P4-C-0：可选的传输层；设置后「助手回复」经它发送（准入拒绝仍走原始发送）。 */
  #transport: ChatTransport | null = null
  /** 每个 QQ 会话的串行投递队列（同会话按序，跨会话并行）。 */
  readonly #queues = new Map<string, { tail: Promise<void>; depth: number }>()
  readonly #maxQueuePerSession = 8
  /** P4-B-5-1：有界内存诊断事件；与业务消息库完全分离，重启清空。 */
  readonly #diagnostics = new QqDiagnostics()
  /** P4-B-3：解析后的联系人策略；blocked 时私聊在准入后失败关闭。可被覆盖层热替换。 */
  #contacts: QqContactPolicyIndex
  /** B 批：群额度上限（键 `group:<群号>`），来自覆盖层 `contactLimits`。 */
  #groupLimits: Record<string, number> = {}
  /** 第 213 轮：每对象的分钟/每日额度覆盖（键 `private:<id>`/`group:<id>`）。 */
  #quotaOverrides: Record<string, QqQuotaOverride> = {}
  /** 第 213 轮：全局默认的分钟/每日额度；缺项 = 该周期不限。 */
  #quotaDefaults: QqQuotaDefaults = {}
  /** 联系人滚动 60 分钟额度；内存态，重启清零。 */
  readonly #contactLimiter = new ContactRateLimiter()
  #contactSuppressed = 0
  readonly #contactLogAt = new Map<string, number>()

  constructor(config: QqBridgeConfig, deps: QqBridgeDeps) {
    this.#config = config
    this.#deps = { ...deps, clearTimeout: deps.clearTimeout ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>)) }
    this.#oneBotConnection = new QqOneBotConnection(this.#deps)
    this.#provider = createQqProvider({
      id: config.connectionProvider ?? (config.oneBot11 ? 'onebot11' : 'snowluma'),
      wsUrl: config.wsUrl, token: config.accessToken, snowlumaHome: config.snowlumaHome,
      expectedAccountId: config.expectedAccountId ?? config.oneBot11?.expectedAccountId,
    }, deps.discoverToken)
    const endpoint = config.connectionProvider === undefined ? null : this.#provider.resolveEndpoint()
    const route = endpoint && URL.canParse(endpoint.wsUrl) ? new URL(endpoint.wsUrl) : null
    this.#configuredWsUrl = route?.href ?? null
    const legacySnowluma = this.#provider.id === 'snowluma' && this.#configuredWsUrl === 'ws://127.0.0.1:3001/'
    this.#messageNamespace = route === null || legacySnowluma ? ''
      : createHash('sha256').update(this.#provider.id).update('\0').update(route.origin + route.pathname + route.search).digest('hex').slice(0, 12)
    this.#quota = deps.quota ?? null
    this.#slang = deps.slang ?? null
    // 第 223 轮③：预算允许低于 120 直到 0；非法值仍回到 600（与旧行为一致的口径）。
    this.#slangBudgetChars = normalizeSlangBudget(config.slangBudgetChars ?? undefined)
    this.#slangTokenizer = config.slangTokenizer === 'byte-bpe' ? 'byte-bpe' : 'unknown'
    this.#slangDeclaredProvider = typeof config.slangTokenizerProvider === 'string' ? config.slangTokenizerProvider.trim() : ''
    this.#slangDeclaredModel = typeof config.slangTokenizerModel === 'string' ? config.slangTokenizerModel.trim() : ''
    this.#clock = deps.now ?? (() => Date.now())
    this.#allow = parseQqAllowFrom(config.allowFrom)
    this.#contacts = parseQqContactPolicies(config.contacts)
    if (this.#contacts.kind === 'blocked') {
      deps.logger.warn('[psyche][qq] 联系人策略配置非法，QQ 私聊将在准入后失败关闭', {
        reason: this.#contacts.reason,
      })
    }
    this.#rejectCooldownMs = Math.max(0, config.rejectCooldownMs ?? DEFAULT_REJECT_COOLDOWN_MS)
    this.#rejectGlobalLimit = Math.max(0, config.rejectGlobalLimit ?? DEFAULT_REJECT_GLOBAL_LIMIT)
    this.#rejectGlobalWindowMs = Math.max(1, config.rejectGlobalWindowMs ?? DEFAULT_REJECT_GLOBAL_WINDOW_MS)
    this.#replyOutboxIntervalMs = Math.max(250, config.replyOutbox?.intervalMs ?? 2000)
    // 启动即按配置决定路径，避免 attach 完成前的窗口走直发。
    this.#replyOutboxEnabled = config.replyOutbox?.enabled === true
    this.#resolveContactId = config.resolveContactId ?? null
    if (config.unknownPolicy !== undefined && config.unknownPolicy !== 'reject') {
      deps.logger.error('[psyche][qq] unknownPolicy 只支持 reject，已按 reject 处理', {
        unknownPolicy: String(config.unknownPolicy),
      })
    }
    if (!this.#allow.valid) {
      deps.logger.warn('[psyche][qq] 私聊白名单缺失或非法，所有私聊都会先经过未授权拒绝', {
        owner: config.allowFrom === undefined ? '' : String(config.allowFrom.owner ?? ''),
        extraCount: Array.isArray(config.allowFrom?.extra) ? config.allowFrom.extra.length : 0,
      })
    }
    // 授权代次缺失时暂停，等重新读取完整的授权状态。
    if (deps.accessEpochStore !== undefined) {
      try {
        for (const [key, epoch] of deps.accessEpochStore.load()) {
          if (typeof epoch === 'number' && Number.isFinite(epoch) && epoch >= 0) this.#accessEpochs.set(key, epoch)
        }
      } catch (error) {
        this.#epochReadFailed = true
        deps.logger.warn('[psyche][qq] 授权代次读取失败，暂停派遣', {
          message: error instanceof Error ? error.message : String(error),
        })
      }
      // 迁移 37：上次授权变更没走完的对象一律暂停。这里**不猜**它该是第几代——
      // pending 里记的只是「当时打算涨到几」，用它补值等于替崩溃那一刻做了决定。
      try {
        const pending = deps.accessEpochStore.loadPending?.() ?? new Map<string, number>()
        for (const key of pending.keys()) this.#pendingPeers.add(key)
        if (pending.size > 0) {
          deps.logger.warn('[psyche][qq] 授权变更未确认完成，相关对象暂停派遣', {
            peers: [...pending.keys()],
          })
        }
      } catch (error) {
        // 读不出来就不能假定「没有未完成变更」——那正是放行组合最容易出现的姿态。
        // 保守做法：把当前已知的每个授权对象都标成暂停，等人重新应用一次名单。
        this.#epochReadFailed = true
        for (const key of this.#effectivePeers().keys()) this.#pendingPeers.add(key)
        deps.logger.warn('[psyche][qq] 未完成变更读取失败，所有授权对象暂停派遣', {
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  /** 已登记的会话数（审计/测试）。 */
  get sessionCount(): number {
    return this.#sessions.size
  }

  /** P4-A 准入计数（只在内存，进程重启清零；管理页标注「本次进程启动以来」）。 */
  get admissionStats(): {
    rejected: number
    rejectReplies: number
    rateLimitedDrops: number
    rejectSendErrors: number
    outOfScopeDrops: number
  } {
    return { ...this.#admission }
  }

  /**
   * P4-A-3 只读快照。连接态由 WS/心跳/账号信号合成；含未脱敏的内部值，
   * 只允许服务端把它交给 `buildQqAdminPayload()` 脱敏后再出接口。
   */
  adminSnapshot(): {
    running: boolean
    connection: 'connected' | 'degraded' | 'disconnected' | 'unknown'
    protocol: QqProtocolStatus
    accountOnline: boolean | null
    accountView: string
    selfId: string | null
    nickname: string | null
    allowFromValid: boolean
    allowFromOwner: string | null
    allowFromExtra: string[]
    /** 当前生效的群白名单；空数组表示一个群都不采集。 */
    allowFromGroups: string[]
    counts: {
      received: number
      delivered: number
      sendErrors: number
      rejected: number
      rejectReplies: number
      rateLimitedDrops: number
      rejectSendErrors: number
      outOfScopeDrops: number
      contactSuppressed: number
    }
    lastHeartbeatAt: string | null
    lastMessageAt: string | null
    lastSentAt: string | null
    /**
     * 重连的可观测状态。`mode === 'slow'` 表示已经连不上很久、每 5 分钟一次；
     * `lastAttemptAt === null` 且 `attempts === 0` 表示从启动到现在还没试过。
     */
    reconnect: {
      attempts: number
      mode: 'idle' | 'fast' | 'slow'
      lastAttemptAt: string | null
      nextAttemptAt: string | null
    }
  } {
    let connection: 'connected' | 'degraded' | 'disconnected' | 'unknown' = this.#connection
    if (connection === 'connected') {
      if (this.#receiveHealthy === false || this.#accountOnline === false) connection = 'degraded'
      // 老运行时既没有心跳也没有 bot_status：WS 在线但健康不可证，按 unknown 展示，不伪造 healthy。
      else if (this.#receiveHealthy === null && this.#accountOnline === null) connection = 'unknown'
    }
    return {
      running: this.#socket !== null && !this.#stopped,
      connection,
      protocol: {
        profile: this.#provider.id === 'snowluma' ? 'snowluma-compat' : this.#provider.id,
        accountVerification: !this.#provider.requiresLoginRpc ? 'legacy'
          : this.#selfId !== null ? 'verified'
          : this.#oneBotProbe?.action === 'get_login_info' ? 'checking'
          : this.#profileFailure !== null ? 'failed' : 'waiting',
        failure: this.#profileFailure,
        ...(this.#backendVersion ? { backend: this.#backendVersion } : {}),
        receiptMode: this.#receiptMode(),
        pendingSends: this.#pending.size + this.#oneShotSends.size,
        access: {
          state: this.#epochReadFailed ? 'read-failed' : this.#epochPersistFailed ? 'commit-failed'
            : this.#pendingPeers.size ? 'pending' : 'ready',
          pending: this.#pendingPeers.size,
        },
        capabilities: this.capabilities(),
        scope: { activation: this.#accountView, account: maskQqId(this.accessAccount()),
          connectionGeneration: this.#generation, accountGeneration: this.#accountEpoch },
      },
      accountOnline: this.#accountOnline,
      accountView: this.#currentAccountView,
      selfId: this.#selfId,
      nickname: this.#nickname,
      allowFromValid: this.#effectiveAllow().valid,
      // 快照如实反映「当前生效」的名单，而不是宿主配置里的原始值：
      // 控制中心改过之后，管理页和诊断导出看到的应该是同一份有效值。
      allowFromOwner: this.#currentOwner() === '' ? null : this.#currentOwner(),
      allowFromExtra: this.#currentExtra(),
      allowFromGroups: this.#currentGroups(),
      counts: {
        received: this.#stats.received,
        delivered: this.#stats.delivered,
        sendErrors: this.#stats.sendErrors,
        ...this.#admission,
        contactSuppressed: this.#contactSuppressed,
      },
      lastHeartbeatAt: this.#stats.lastHeartbeatAt,
      lastMessageAt: this.#stats.lastMessageAt,
      lastSentAt: this.#stats.lastSentAt,
      reconnect: {
        attempts: this.#attempts,
        mode: this.#attempts === 0 ? 'idle' : this.#attempts <= RECONNECT_FAST_LIMIT ? 'fast' : 'slow',
        lastAttemptAt: this.#lastAttemptAt,
        nextAttemptAt: this.#nextAttemptAt,
      },
    }
  }

  /**
   * P4-C-0：挂上传输层。之后「助手回复」走 `transport.send()`；
   * 准入拒绝等业务动作仍走桥自己的发送（Transport 不接管准入）。
   */
  attachTransport(transport: ChatTransport | null): void {
    this.#transport = transport
  }

  /**
   * P4-B-4-2b：挂载私聊回复 Outbox（可选）。
   * `enabled=true` 时助手回复只入队、由 Worker 独占发送；`false` 时保持原直发。
   * 只允许在 `start()` 前调用；运行中切换需要重载插件。
   */
  attachReplyOutbox(store: QqReplyQueuePort, options: { enabled: boolean }): QqReplyWorkerHandle | null {
    this.#replyOutboxStore = store
    this.#replyOutboxEnabled = options.enabled === true
    if (!this.#replyOutboxEnabled) return null
    if (this.#transport === null) {
      this.#deps.logger.warn('[psyche][qq] replyOutbox 已开启但未挂载 Transport，助手回复将失败关闭')
      return null
    }
    this.#replyOutboxWorker = this.#deps.createReplyWorker({
      store,
      transport: this.#transport,
      targetOf: (row) => ({ kind: 'private', platform: 'qq', stableUserId: row.stableUserId }),
      authorization: (row) => this.authorizeOutboxRow(row),
      ...(this.#config.connectionProvider === undefined ? {} : { routeMatches: (row) => this.#ownsOutboxRow(row) }),
      acquire: (row) => this.#outboxQuotaAcquire(row),
      sendPreferredReply: async (row, isActive) => mapQqSendResult(await this.sendReplyText(
        { kind: 'private', userId: row.stableUserId }, row.payloadText, row.quoteMessageId,
        { preferVoice: true, isActive, ...(row.accessEpoch === null ? {} : { accessEpoch: row.accessEpoch }) },
      )),
      settle: (token, result) => { this.#outboxQuotaSettle(token, result) },
      deferUntil: (row, reason) => this.#outboxQuotaDefer(store, row, reason),
      intervalMs: this.#replyOutboxIntervalMs,
      now: () => new Date(this.#clock()).toISOString(),
      logger: this.#deps.logger,
    })
    if (!this.#stopped) this.#replyOutboxWorker.start()
    return this.#replyOutboxWorker
  }

  /**
   * 队列行此刻能不能发：返回 null 表示放行，否则是给队列行记下的原因。
   *
   * 第 20/21 轮：这是「要不要放行」的决策点，必须**强制**读一次盘——不能复用上一次的结论，
   * 否则文件刚被改坏的那一秒里，Worker 仍会按缓存的「可信」把消息发出去。
   */
  /**
   * 只读：某对象此刻是否允许（白名单 ∧ ¬黑名单 ∧ ¬待重新授权）。
   *
   * 给诊断页和测试用。**不要把这里改成复制一份判定**——判定只允许有 `#isAllowed` 一处，
   * 否则「页面显示允许、实际拒发」就又会分叉。
   */
  isUserAllowed(userId: string): boolean {
    return this.#isAllowed(userId)
  }

  /**
   * 只读：某个群此刻是否仍在允许名单里（名单 ∧ ¬拉黑 ∧ ¬待重新授权）。
   *
   * 第 138 轮（BL-07-C 补挂前复核）：群会话的权限对象是**群**，不能只凭成员 QQ 号判。
   * 这里用的就是入站采集那份群白名单（`#currentGroups`），它一个群都没配时返回空数组，
   * 也就是「一个群都不允许」。群被移出名单 / 被拉黑 / 待重新授权时一律回答 false，
   * 调用方按失败关闭处理，不要降级成「成员还在就放行」。
   */
  isGroupAllowed(groupId: string): boolean {
    if (groupId === '') return false
    if (!this.#currentGroups().includes(groupId)) return false
    const blocked = this.#blockedOverride
    if (blocked !== null && blocked.groups.includes(groupId)) return false
    const revoked = this.#revokedOverride
    if (revoked !== null && revoked.groups.includes(groupId)) return false
    return true
  }

  /** Runtime authority for management operations and active QQ turns. */
  accessProof(target: QqBridgeTarget): QqAccessProof | null {
    const accountId = this.accessAccount()
    if (accountId === '') return null
    if (!this.recheckConfigNow(true) || this.accessEpochPersistFailed()) return null
    const key = target.kind === 'private' ? `private:${target.userId}` : `group:${target.groupId}`
    if (this.#epochReadFailed || this.#pendingPeers.has(key)) return null
    if (target.kind === 'group' && this.#config.connectionProvider !== undefined &&
        this.capabilities().groupIntake.effective !== 'available') return null
    const allowed = target.kind === 'private' ? this.isUserAllowed(target.userId) : this.isGroupAllowed(target.groupId)
    return allowed ? { accountId, accountEpoch: this.#accountEpoch, accessEpoch: this.accessEpochOf(target) } : null
  }

  accessAccount(): string {
    if (this.#deps.trafficAllowed?.() === false) return ''
    return this.verifiedAccount()
  }

  verifiedAccount(): string {
    if (this.#stopped || !this.#businessAllowed() || this.#socket === null || this.#accountOnline === false) return ''
    if (this.#provider.requiresLoginRpc && this.#connection !== 'connected') return ''
    if (this.#config.connectionProvider === 'snowluma' && this.#accountOnline !== true) return ''
    const account = qqTrustedAccountId(this.#selfId)
    return /^[1-9][0-9]{0,19}$/.test(account) ? account : ''
  }

  #isolatedSend(): boolean {
    return this.#config.connectionProvider === 'snowluma' && !this.#config.singleConnection
  }

  #receiptMode(): QqProtocolStatus['receiptMode'] {
    if (this.#provider.requiresLoginRpc) return 'echo-required'
    if (this.#config.connectionProvider !== undefined && !this.#config.verifiedConnectionScopedAcks) return 'echo-required'
    if (this.#isolatedSend()) return 'legacy-isolated'
    return this.#ackAmbiguous ? 'echo-required' : 'legacy-single'
  }

  configuredTransportId(): string {
    return this.#messageNamespace === '' ? 'qq-onebot' : `qq-onebot:${this.#provider.id}:${this.#messageNamespace}`
  }

  #refreshVoiceObservation(): void {
    if (!this.#voiceObservation) return
    const observation = this.#observedCapabilities.get('inboundVoice')
    const voice = observation?.intake === 'group-capture' ? this.#deps.groupVoiceInput : this.#deps.voiceInput
    if (voice && this.#voiceInstance(voice) === this.#voiceObservation) return
    this.#voiceObservation = null
    if (observation?.evidence === 'voice-transcription') this.#observedCapabilities.delete('inboundVoice')
  }

  capabilities(): QqCapabilities {
    const receives = this.#config.receiveMessages !== false && !this.#epochReadFailed
    const groupVoice = this.#deps.groupVoiceInput
    const privateIntake = receives && !this.#epochPersistFailed && this.#hasPrivateIntake()
    const privateInstance = privateIntake ? this.#voiceInstance() : null
    const groupIntake = receives && !this.#epochPersistFailed && this.#hasGroupCapture()
    const groupInstance = groupIntake && groupVoice ? this.#voiceInstance(groupVoice) : null
    this.#refreshVoiceObservation()
    const voiceOutput = this.#voiceOutputInstance()
    if (this.#voiceSendObservation && this.#voiceSendObservation !== voiceOutput) {
      this.#voiceSendObservation = null
      this.#observedCapabilities.delete('voice')
    }
    return qqCapabilities({
      identified: this.accessAccount() !== '',
      accessPaused: this.#epochReadFailed || this.#epochPersistFailed,
      online: this.#accountOnline,
      healthy: this.#receiveHealthy,
      strictLogin: this.#provider.requiresLoginRpc,
      correlatedReceipts: this.#provider.requiresLoginRpc || this.#config.verifiedConnectionScopedAcks === true,
      nativeMessageReceipt: this.#provider.nativeMessageReceipt,
      automaticReconnect: this.#config.singleConnection !== true,
      managedProvider: this.#config.connectionProvider !== undefined && this.#config.singleConnection !== true,
      historyAvailable: this.#deps.historyAvailable?.() === true,
      legacyQuoting: !this.#provider.requiresLoginRpc,
      stableInboundQuote: !this.#provider.requiresLoginRpc || this.#provider.id === 'waylay',
      groupStorageReady: this.#config.accountScopedGroups === true || !this.#config.connectionProvider || this.#provider.id === 'snowluma',
      privateIntake,
      voiceInput: privateInstance !== null || groupInstance !== null,
      privateVoiceOutput: voiceOutput !== null,
      groupIntake,
      observed: this.#observedCapabilities,
    })
  }

  observeScopedHistory(target: QqBridgeTarget): boolean {
    if (this.accessProof(target) === null || this.capabilities().sessionHistory.effective !== 'available') return false
    this.#observeCapability('sessionHistory', 'host-history')
    return true
  }

  /** The host has committed this admitted user message to the sole open turn. */
  memoryTurn(sessionId: string, target: QqBridgeTarget): { admission: QqAdmission; messageId: string } | null {
    const proof = this.accessProof(target)
    const open = this.#openTurns.get(sessionId)
    if (proof === null || open?.size !== 1) return null
    const turn = open.values().next().value
    if (turn === undefined) return null
    const admission = this.#admissionForTurn(sessionId, turn)
    if (admission == null || !admission.quoteMessageId || admission.peerKey !== this.#peerKeyOf(target)) return null
    if (!sameQqAccessProof(proof, admission.access)) return null
    return { admission, messageId: `msg_qq_${admission.quoteMessageId}` }
  }

  admittedAccount(sessionId: string, messageId: string): string | null {
    const target = this.#sessions.get(sessionId)
    const admission = this.#admissions.get(`${sessionId}\u0000${messageId}`)
    if (target === undefined || admission === undefined || admission.peerKey !== this.#peerKeyOf(target)) return null
    return sameQqAccessProof(this.accessProof(target), admission.access) ? admission.access.accountId : null
  }

  #ownsOutboxRow(row: QqReplyOutboxRow): boolean {
    if (row.platform !== 'qq' || row.transportId !== this.#transport?.id) return false
    const account = this.accessAccount()
    const target = qqTargetOf(row.sessionId)
    return account !== '' && qqAccountOfSession(row.sessionId) === account &&
      target?.kind === 'private' && target.userId === row.stableUserId
  }

  authorizeOutboxRow(row: QqReplyOutboxRow): string | null {
    if (row.transportId !== this.#transport?.id) return 'transport-mismatch'
    if (this.#config.connectionProvider !== undefined && !this.#ownsOutboxRow(row)) return 'access-superseded'
    if (row.reminderId === null && this.#deps.toolGuardAvailable?.() === false) return 'qq-tool-guard-unavailable'
    // 覆盖层不可信时一律暂停（不是失败关闭成 failed）——坏配置迟早会被还原，
    // 队列行要留着重发，见 claim 里对 config-corrupt 的延后处理。
    if (!this.#ensureConfigTrust(true) || this.#epochReadFailed || this.#epochPersistFailed ||
        this.#pendingPeers.has(`private:${row.stableUserId}`)) return 'config-corrupt'
    // 12a：迁移 35 之前的行没有代次快照。补上当前代次等于默认授权，
    // 正是要防的那件事，所以一律按缺失处理并停止自动发送。
    if (row.accessEpoch === null) return 'epoch-missing'
    // 撤权也可能不改代次（例如从未被观察过的对端），所以名单要单独再查一次。
    if (!this.#isAllowed(row.stableUserId)) return 'access-revoked'
    if (row.accessEpoch !== this.accessEpochOf({ kind: 'private', userId: row.stableUserId })) {
      return 'access-superseded'
    }
    // 第二批：排队期间可能已跨出允许时段；紧靠发送前用当前时刻与最新规则再判一次。
    if (!this.#inReplyWindowFor({ kind: 'private', userId: row.stableUserId })) {
      return 'outside-reply-window'
    }
    return null
  }

  /**
   * 供 Transport 使用；主动入口逐条指定 strictAck，普通来源回复兼容省略 status 的回执。
   * P4-B-2：可带 `replyToMessageId`（必须属于当前私聊会话），否则安全退化为纯文本。
   */
  sendOutgoingText(
    target: { kind: 'private'; userId: string } | { kind: 'group'; groupId: string },
    text: string,
    options: {
      strictAck?: boolean
      isActive?: () => boolean
      replyToMessageId?: string | null
      accessEpoch?: number
      /** UI-4：上游稳定投递身份（同一逻辑消息重试用同一个，避免二次外发）。 */
      deliveryId?: string
      preferVoice?: boolean
    } = {},
  ): Promise<{ ok: boolean; messageId?: string; error?: string; quote?: 'applied' | 'omitted-unbound' | 'omitted-unsupported' }> {
    if (options.preferVoice === true && !options.strictAck && options.isActive && target.kind === 'private' && options.replyToMessageId) {
      return this.sendReplyText(target, text, options.replyToMessageId, options)
    }
    return this.#sendText(
      target,
      text,
      options.strictAck === true,
      options.isActive,
      options.replyToMessageId,
      options.accessEpoch,
      false,
      options.deliveryId,
    )
  }

  /**
   * 普通回复的发送入口（第 188 轮第 1 条）。
   *
   * 投递身份不靠调用方手写：由「登录账号 + 私聊对象稳定 ID + 已验证的入站 message_id +
   * 用途 + 段号」组成。同一条入站消息的回复被重试时得到同一个键，账本据此只放一次外发。
   * 拿不到入站 message_id 时**不外发**——宁可少发一条，也不给同一条回复造出第二个合法键。
   */
  async sendReplyText(
    target: { kind: 'private'; userId: string } | { kind: 'group'; groupId: string },
    text: string,
    inReplyTo: string | null,
    options: { accessEpoch?: number; isActive?: () => boolean; quoteMessageId?: string | null; preferVoice?: boolean } = {},
  ): Promise<{ ok: boolean; messageId?: string; error?: string; quote?: 'applied' | 'omitted-unbound' | 'omitted-unsupported' }> {
    const quoted = String(inReplyTo ?? '').trim()
    if (quoted === '') {
      this.#diagnostics.record({
        direction: 'out',
        target,
        result: 'failed',
        errorCode: 'delivery-identity-missing',
        textLength: text.length,
      })
      this.#deps.logger.warn('[psyche][qq] 普通回复缺少入站 message_id，已在发送前停止（无法绑定投递身份）')
      return { ok: false, error: 'delivery-identity-missing' }
    }
    const deliveryId = qqReplyDeliveryKey({
      accountId: this.#selfId === null || this.#selfId === '' ? 'self' : this.#selfId,
      kind: target.kind,
      peerId: target.kind === 'private' ? target.userId : target.groupId,
      inReplyTo: quoted,
      purpose: 'reply',
    })
    if (options.preferVoice === true && options.isActive && target.kind === 'private') {
      return this.#sendVoicePreferred(target, text, options.quoteMessageId ?? inReplyTo, deliveryId, options)
    }
    return this.#sendText(
      target,
      text,
      false,
      options.isActive,
      options.quoteMessageId ?? inReplyTo,
      options.accessEpoch,
      false,
      deliveryId,
    )
  }

  /** Trusted Host use only; never included in adminSnapshot, logs or model tools. */
  replyEndpoint():{wsUrl:string;token:string;provider: QqConnectionProvider;verifiedConnectionScopedAcks: boolean}|null {
    return this.#endpoint && !this.#stopped ? { ...this.#endpoint, provider: this.#provider.id,
      verifiedConnectionScopedAcks: this.#config.verifiedConnectionScopedAcks === true } : null
  }

  sourceMessageId(raw: string): string {
    return this.#messageNamespace === '' ? raw : `${this.#messageNamespace}:${raw}`
  }

  /** 供 Transport 适配器读取连接态。 */
  transportStatus(): 'connected' | 'degraded' | 'disconnected' | 'unknown' {
    if (this.#deps.trafficAllowed?.() === false) return 'disconnected'
    return this.adminSnapshot().connection
  }

  /** 供 Transport 适配器等待连接（轮询；超时返回 false，不做发送重试）。 */
  async transportWaitConnected(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    for (;;) {
      const state = this.transportStatus()
      if (state === 'connected' || state === 'degraded') return true
      if (Date.now() >= deadline) return false
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50)
      })
    }
  }

  /** P4-B-5-1：只读诊断分页；过滤与字段白名单在 `qq-diagnostics.ts` 内完成。 */
  diagnosticPage(filter: QqDiagnosticFilter): QqDiagnosticPage & { accountView: string } {
    return { ...this.#diagnostics.query(filter), accountView: this.#currentAccountView }
  }

  #isActive(generation: number): boolean {
    return !this.#stopped && generation === this.#generation && this.#businessAllowed()
  }

  #businessAllowed(): boolean {
    try { return this.#deps.businessAllowed?.() !== false } catch { return false }
  }

  /** 同会话串行投递；队列已满时计数并拒绝（可观测，不静默吞掉）。 */
  async #runSerial(sessionId: string, task: () => Promise<void>, generation: number): Promise<void> {
    if (!this.#isActive(generation)) return
    const state = this.#queues.get(sessionId) ?? { tail: Promise.resolve(), depth: 0 }
    if (state.depth >= this.#maxQueuePerSession) {
      this.#stats.queueRejects += 1
      this.#deps.logger.warn('[psyche][qq] 会话投递队列已满，拒绝本次投递', {
        sessionId,
        depth: state.depth,
      })
      return
    }
    state.depth += 1
    this.#queues.set(sessionId, state)
    const run = state.tail.then(() => {
      if (this.#isActive(generation)) return task()
    }).catch((error: unknown) => {
      if (!this.#isActive(generation)) return
      this.#deps.logger.error('[psyche][qq] 会话串行投递失败', { sessionId, error: String(error) })
    })
    state.tail = run
    try {
      await run
    } finally {
      state.depth -= 1
      if (state.depth === 0 && this.#queues.get(sessionId) === state) this.#queues.delete(sessionId)
    }
  }

  #transportTarget(target: QqBridgeTarget): ChatTarget {
    return target.kind === 'private'
      ? { kind: 'private', platform: 'qq', stableUserId: target.userId }
      : { kind: 'group', platform: 'qq', groupId: target.groupId }
  }

  /**
   * P4-B-2：只把「本桥实际收到、且已交给 Host 的私聊消息 id」记为可引用。
   * 群消息的出站走独立单连接（D-2），不在这里登记。
   */
  #bindInbound(target: QqBridgeTarget, messageId: string | null): void {
    if (messageId === null || messageId === '' || target.kind !== 'private') return
    const key = `${target.userId}`
    const ids = this.#boundInbound.get(key) ?? new Set<string>()
    ids.add(messageId)
    while (ids.size > 64) {
      const oldest = ids.values().next().value
      if (oldest === undefined) break
      ids.delete(oldest)
    }
    this.#boundInbound.set(key, ids)
  }

  #hasBoundInbound(target: QqBridgeTarget, messageId: string): boolean {
    if (target.kind !== 'private') return false
    return this.#boundInbound.get(target.userId)?.has(messageId) === true
  }

  #consumeBoundInbound(target: QqBridgeTarget, messageId: string): void {
    if (target.kind !== 'private') return
    this.#boundInbound.get(target.userId)?.delete(messageId)
  }

  /**
   * 准入快照的键：**会话 + 平台消息 id**。
   *
   * 平台消息 id 只在单个会话内唯一（两个会话各自收到的第 7004 条不是同一条消息），
   * 所以键里必须带会话，否则后写的会覆盖先写的，出站就会拿错代次。
   */
  /**
   * UI-5：把「本对象的黑话」拼在正文前面（私聊入站与群回复共用）。
   *
   * 只拼这一次、只拼当前账号与当前对象；词库缺失、撤权、预算为 0 都原样返回。
   * 位置选在用户消息里而不是系统提示，是因为系统提示按会话缓存，换对象就得重建。
   *
   * 第 223 轮③：`remainingChars` 由调用方给出宿主这一轮的剩余量；不传时用桥自己的
   * 剩余量信号（私聊），都没有就只受 `slangBudgetChars` 约束。
   */
  slangModelText(
    target: QqBridgeTarget,
    text: string,
    options: {
      relatedText?: string | null
      remainingChars?: number | null
      remainingTokens?: number | null
      sessionId?: string | null
    } = {},
  ): string {
    if (this.#slang === null) return text
    const sessionId = options.sessionId ?? this.#slangSessionHint(target)
    const remainingChars = options.remainingChars === undefined
      ? this.#slangRemainingChars(sessionId)
      : options.remainingChars
    const remainingTokens = options.remainingTokens === undefined
      ? this.#slangRemainingTokens(sessionId)
      : options.remainingTokens
    return injectSlangText({
      store: this.#slang,
      accountId: this.#selfId,
      target,
      // 第 222 轮：撤权之后不应再注入。对象还在库里、词条也还启用着，
      // 但这次对话已经没有访问权——注入就等于把旧对象的信息带进新上下文。
      allowed: target.kind === 'private' ? this.#isAllowed(target.userId) : this.isGroupAllowed(target.groupId),
      text,
      relatedText: options.relatedText ?? text,
      budgetChars: this.#slangBudgetChars,
      remainingChars,
      remainingTokens,
      // 第 224 轮第 5/6 轮裁定：字节上界只在 byte-level BPE 上成立，而且声明必须绑在
      // 本轮实际执行的 provider/model 上——旧声明不许被新模型静默继承。
      byteBoundApplies: this.#slangByteBoundApplies(target),
    })
  }

  /**
   * 这一轮能不能用字节上界：契约是 `byte-bpe`，且声明的 provider/model 与
   * 本轮实际执行的那一对完全一致。
   *
   * 任一侧为空（没声明 / 读不到实际模型）都返回 false——宁可不注入，也不让
   * 换模型后静默继承旧声明。
   */
  #slangByteBoundApplies(target: QqBridgeTarget): boolean {
    if (this.#slangTokenizer !== 'byte-bpe') return false
    if (this.#slangDeclaredProvider === '' || this.#slangDeclaredModel === '') return false
    const actual = this.#slangActualModel(target)
    if (actual === null) return false
    return actual.provider === this.#slangDeclaredProvider && actual.model === this.#slangDeclaredModel
  }

  /**
   * 这一轮**真正执行**的 provider/model：从绑定会话的 Agent 上读，而不是从配置读。
   *
   * 第 224 轮第 7 轮裁定：配置可能已经切到 B，但旧 Agent 仍在用 A 跑——这时按配置里的
   * B 核字节上界就等于「用 B 的契约放行 A 的注入」。所以读不到就返回 null（按未核验处理）。
   *
   * 第 17 轮隔离宿主实测补正：宿主 `Agent` 上可读的是 `options.provider/model`
   * （`node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:21-28`），
   * 早期实现只读 `model.current()`，在真实宿主上永远是 null——后果是分词契约永远
   * 核验不过、群/私聊词条一律零注入（安全但静默失效）。现在以 `options` 为准，
   * `model.current()` 只作测试替身兜底。
   */
  #slangActualModel(target: QqBridgeTarget): { provider: string; model: string } | null {
    let sessionId: string | null = null
    try {
      sessionId = qqSessionIdFor(target, qqTrustedAccountId(this.#selfId))
    } catch {
      return null
    }
    if (sessionId === null || sessionId === '') return null
    try {
      const agent = this.#deps.host.agents?.get?.(sessionId)
      const declared = agent?.options
      const fallback = agent?.model?.current?.()
      const provider = typeof declared?.provider === 'string' && declared.provider.trim() !== ''
        ? declared.provider.trim()
        : (typeof fallback?.provider === 'string' ? fallback.provider.trim() : '')
      const model = typeof declared?.model === 'string' && declared.model.trim() !== ''
        ? declared.model.trim()
        : (typeof fallback?.model === 'string' ? fallback.model.trim() : '')
      if (provider === '' || model === '') return null
      return { provider, model }
    } catch {
      return null
    }
  }

  /** 这一轮对应的会话 id：能算出来就用于按会话取剩余预算，算不出来返回 null。 */
  #slangSessionHint(target: QqBridgeTarget): string | null {
    const accountId = qqTrustedAccountId(this.#selfId)
    return accountId === '' ? null : qqSessionIdFor(target, accountId)
  }

  #slangRemainingChars(sessionId?: string | null): number | null {
    try {
      const value = this.#deps.slangRemainingChars?.(sessionId ?? null)
      return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null
    } catch {
      return null
    }
  }

  /** 宿主这一轮还剩多少 token；拿不到返回 null（那就只按字符口径约束）。 */
  #slangRemainingTokens(sessionId?: string | null): number | null {
    try {
      const value = this.#deps.slangRemainingTokens?.(sessionId ?? null)
      return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null
    } catch {
      return null
    }
  }

  /** 私聊入站用的快捷入口：账号缺失或撤权时原样返回。 */
  #modelTextOf(target: QqBridgeTarget, text: string): string {
    if (this.#slang === null) return text
    if (typeof this.#selfId !== 'string' || this.#selfId.trim() === '') return text
    return this.slangModelText(target, text)
  }

  #inboundKeyOf(sessionId: string, messageId: string | null): string | null {
    if (sessionId === '' || messageId === null || messageId === '') return null
    return `${sessionId}\u0000msg_qq_${messageId}`
  }

  /** 授权代次与准入名单用的对象键：私聊按人、群聊按群。 */
  #peerKeyOf(target: QqBridgeTarget): string {
    return target.kind === 'private' ? `private:${target.userId}` : `group:${target.groupId}`
  }

  /** 连接 OneBot WS 并开始收事件；失败按指数退避重试。 */
  start(): void {
    if (!this.#config.enabled || !this.#stopped || this.#stopping || !this.#businessAllowed()) return
    this.#generation += 1
    this.#stopped = false
    this.#listenAgentReplies()
    this.#replyOutboxWorker?.start()
    this.#connect()
  }

  close(): Promise<void> { return this.stop() }

  /**
   * P8-3：手动重连。只用于 Owner 本机控制中心；不改变端点/令牌。
   * 先失效当前 generation，旧 socket 的 close 不会再排一次重连。
   */
  reconnectNow(): void {
    if (!this.#businessAllowed()) return
    if (this.#stopped) {
      this.start()
      return
    }
    this.#generation += 1
    this.#detachSocket(true)
    this.#updateSelfId(null)
    this.#dropPendingSends()
    this.#attempts = 0
    this.#connection = 'disconnected'
    this.#deps.logger.info('[psyche][qq] 控制中心要求手动重连')
    this.#connect()
  }

  /** 断开并清理：注销监听、忘掉会话声明、关 socket。 */
  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping
    if (this.#stopped) return Promise.resolve()
    this.#stopped = true
    this.#generation += 1
    this.#stopping = Promise.resolve().then(() => this.#drain()).then(() => { this.#stopping = null })
    return this.#stopping
  }

  async #drain(): Promise<void> {
    // H1a：暂停即结束这一轮重连压力。不重置的话，用户手动暂停再连接会从上次
    // 退避到的 15 秒甚至熔断状态开始，看起来像「点了连接没反应」。
    this.#attempts = 0
    this.#ackAmbiguous = false
    this.#detachSocket(true)
    this.#updateSelfId(null)
    this.#dropPendingSends()
    const inbound = [...this.#queues.values()].map(queue => queue.tail)
    this.#queues.clear()
    this.#connection = 'disconnected'
    for (const off of this.#listeners) off()
    this.#listeners = []
    for (const sessionId of this.#sessions.keys()) this.#deps.adapter.forget(sessionId)
    this.#sessions.clear()
    this.#diagnosticSessions.clear()
    const settled = await Promise.allSettled([...inbound, this.#replyOutboxWorker?.stop()])
    const failed = settled.filter(result => result.status === 'rejected')
    if (failed.length) throw new AggregateError(failed.map(result => result.reason), 'QQ_BRIDGE_DRAIN_FAILED')
  }

  #detachSocket(close = false): void {
    this.#backendVersion = null
    this.#cancelOneBotProbe()
    this.#cancelVoice()
    this.#oneBotConnection.release(close)
  }

  #dropPendingSends(): void {
    this.#cancelVoice()
    for (const request of this.#oneShotSends) request.abort()
    this.#oneShotSends.clear()
    const pending = [...this.#pending.values()]
    this.#pending.clear()
    for (const request of pending) {
      this.#deps.clearTimeout?.(request.timer)
      request.resolve({ ok: false, error: 'disconnected', ...(request.quote === undefined ? {} : { quote: request.quote }) })
    }
  }

  #cancelOneBotProbe(): void {
    if (this.#oneBotProbe === null) return
    this.#deps.clearTimeout?.(this.#oneBotProbe.timer)
    this.#oneBotProbe = null
  }

  #probeOneBot(socket: QqSocketLike, action: OneBotProbeAction): void {
    const echo = `qq-probe-${this.#echoPrefix}-${++this.#echo}`
    const unavailable = action === 'get_version_info' ? 'source-identity-unavailable' : 'status-unavailable'
    const timer = (this.#deps.setTimeout ?? setTimeout)(() => {
      if (socket !== this.#socket || this.#oneBotProbe?.echo !== echo) return
      this.#cancelOneBotProbe()
      this.#failLogin(socket, action === 'get_login_info' ? 'login-timeout' : unavailable)
    }, CONNECT_TIMEOUT_MS)
    this.#oneBotProbe = { action, echo, timer }
    try { sendOneBotAction(socket, action, {}, echo) }
    catch {
      this.#cancelOneBotProbe()
      this.#failLogin(socket, action === 'get_login_info' ? 'login-request-failed' : unavailable)
    }
  }

  #failLogin(socket: QqSocketLike, code: Exclude<QqProtocolStatus['failure'], null | 'endpoint-invalid'>): void {
    this.#profileFailure = code
    this.#updateSelfId(null)
    this.#deps.logger.warn('[psyche][qq] OneBot 账号核验失败', { code })
    try { socket.close() } catch { /* fall through to socket cleanup */ }
    if (this.#socket === socket) {
      this.#generation += 1
      this.#detachSocket()
      this.#connection = 'disconnected'
      this.#scheduleReconnect()
    }
  }

  #connect(): void {
    if (this.#stopped || !this.#businessAllowed()) return
    const Ctor = this.#deps.webSocket ?? (globalThis as any).WebSocket
    if (typeof Ctor !== 'function') {
      this.#deps.logger.error('[psyche][qq] 当前运行环境没有 WebSocket，无法连接 OneBot')
      return
    }
    const endpoint = this.#provider.resolveEndpoint()
    if (endpoint === null || (this.#config.connectionProvider !== undefined &&
        (!URL.canParse(endpoint.wsUrl) || new URL(endpoint.wsUrl).href !== this.#configuredWsUrl))) {
      if (this.#config.connectionProvider || this.#provider.requiresLoginRpc) this.#profileFailure = 'endpoint-invalid'
      this.#deps.logger.error('[psyche][qq] 没有可用的 OneBot WS 端点')
      return
    }
    let socket: QqSocketLike
    try {
      socket = this.#oneBotConnection.open(Ctor, endpoint)
    } catch {
      this.#deps.logger.error('[psyche][qq] WebSocket 构造失败', { endpoint: oneBotEndpointLabel(endpoint.wsUrl) })
      this.#scheduleReconnect()
      return
    }
    const generation = this.#generation
    const ownsSocket = () => !this.#stopped && this.#generation === generation && this.#socket === socket
    const current = () => ownsSocket() && this.#businessAllowed()
    const onOpen = () => {
      if (!current()) return
      this.#oneBotConnection.clearTimer('handshake')
      // P1：连接存活满稳定窗口才清零退避；避免“刚连上就断”反复重置。
      this.#oneBotConnection.setTimer('stability', () => {
        if (!current()) return
        if (this.#connection === 'connected') this.#attempts = 0
      }, STABLE_WINDOW_MS)
      this.#updateSelfId(null)
      this.#receiveHealthy = null
      this.#accountOnline = null
      this.#connection = this.#provider.requiresLoginRpc ? 'unknown' : 'connected'
      this.#profileFailure = null
      this.#backendVersion = null
      this.#ackAmbiguous = false
      this.#deps.logger.info('[psyche][qq] OneBot WS 已连接', { endpoint: oneBotEndpointLabel(endpoint.wsUrl) })
      if (this.#provider.requiresLoginRpc) this.#probeOneBot(socket, 'get_login_info')
    }
    const onMessage = (payload: unknown) => {
      if (current()) this.#onSocketMessage(payload, generation)
    }
    const onClose = (event?: { code?: number }) => {
      if (!ownsSocket()) return
      this.#generation += 1
      this.#updateSelfId(null)
      this.#detachSocket()
      if(this.#connection==='connected')try{this.#deps.onGroupConnectionGap?.()}catch{ /* counters cannot break transport teardown */ }
      this.#connection = 'disconnected'
      const attempts = this.#attempts + 1
      const code = typeof event?.code === 'number' ? event.code : null
      const detail = {
        attempts,
        code,
        // WebSocket reason strings can contain credentials or a request URL.
        ...(code === 1006 ? { reason: 'abnormal' } : {}),
      }
      // 连续失败后降噪：前 5 次 warn，其后 info；手动重连会把 attempts 清零。
      if (attempts <= 5) this.#deps.logger.warn('[psyche][qq] OneBot WS 断开，准备重连', detail)
      else this.#deps.logger.info('[psyche][qq] OneBot WS 仍断开，继续退避重连', detail)
      this.#dropPendingSends()
      this.#scheduleReconnect()
    }
    const onError = () => {
      if (current()) this.#deps.logger.warn('[psyche][qq] OneBot WS 错误', { endpoint: oneBotEndpointLabel(endpoint.wsUrl) })
    }
    try {
      this.#oneBotConnection.listen(socket, { open: onOpen, message: onMessage, close: onClose, error: onError })
    } catch {
      if (this.#stopped || this.#generation !== generation || (this.#socket && this.#socket !== socket)) return
      this.#connection = 'disconnected'
      this.#detachSocket(true)
      this.#updateSelfId(null)
      this.#dropPendingSends()
      this.#deps.logger.error('[psyche][qq] OneBot WS 监听失败', { endpoint: oneBotEndpointLabel(endpoint.wsUrl) })
      this.#scheduleReconnect()
      return
    }
    // P1：握手超时按一次失败处理；关闭会走 onClose 的同一退避路径。
    if (!ownsSocket()) return
    this.#oneBotConnection.setTimer('handshake', () => {
      if (!current() || this.#connection === 'connected' || this.#oneBotProbe !== null) return
      this.#deps.logger.warn('[psyche][qq] OneBot WS 握手超时', { ms: CONNECT_TIMEOUT_MS })
      try {
        socket.close()
      } catch {
        onClose()
      }
    }, CONNECT_TIMEOUT_MS)
  }

  #scheduleReconnect(): void {
    if (this.#stopped || !this.#businessAllowed() || this.#config.singleConnection) return
    // 同一时刻只允许一个重连 timer；否则 close/reconnect 交错会产生并行连接。
    this.#attempts += 1
    // 永不熔断，只降频。
    // 原来的写法是 `if (attempts > 20) return`——彻底停止。SnowLuma 不是常开服务，
    // 于是「凌晨没开 → 熔断 → 下午起来了也不会自己连」成了必然复现的死局，
    // 用户看到的是「发消息没回」，日志里却只有一条 01:27 的熔断记录。
    // 现在：前 20 次按指数退避（上限 30s），之后固定 5 分钟探测一次，直到连上或停用。
    if (this.#attempts === RECONNECT_FAST_LIMIT + 1) {
      this.#deps.logger.warn('[psyche][qq] 连续失败达到上限，转入慢速重连（每 5 分钟一次）', {
        attempts: this.#attempts,
      })
    }
    const generation = this.#generation
    const fast = this.#attempts <= RECONNECT_FAST_LIMIT
    const min = this.#config.reconnectMs ?? 1000
    const base = fast
      ? Math.min(RECONNECT_FAST_CEILING_MS, min * 2 ** Math.min(10, Math.max(0, this.#attempts - 1)))
      : RECONNECT_SLOW_CEILING_MS
    const delay = base + Math.floor(base * 0.2 * Math.random())
    this.#oneBotConnection.setTimer('reconnect', () => {
      if (!this.#isActive(generation)) return
      this.#lastAttemptAt = new Date().toISOString()
      this.#nextAttemptAt = null
      this.#connect()
    }, delay)
    this.#nextAttemptAt = new Date(Date.now() + delay).toISOString()
  }

  #onSocketMessage(payload: unknown, generation: number): void {
    if (!this.#isActive(generation)) return
    const frame = decodeOneBotFrame(payload)
    if (frame === null) return
    const event = frame as MessageEventLike
    const strict = this.#provider.requiresLoginRpc
    if (event.post_type === undefined) {
      // A malformed explicit echo is never treated as the legacy missing-echo case.
      const echo = typeof frame.echo === 'string' ? frame.echo : null
      if (echo === null && 'echo' in frame) return
      const probe = this.#oneBotProbe
      const socket = this.#socket
      if (strict && probe !== null && echo === probe.echo && socket !== null) {
        this.#cancelOneBotProbe()
        if ('self_id' in frame && oneBotAccountId(frame.self_id) !== this.#provider.expectedAccountId) {
          this.#failLogin(socket, 'login-account-mismatch')
          return
        }
        if (probe.action === 'get_login_info') {
          const account = readOneBotLogin(frame)
          if (account === null || account !== this.#provider.expectedAccountId) {
            this.#failLogin(socket, 'login-account-mismatch')
            return
          }
          this.#updateSelfId(account)
          this.#observeCapability('loginQuery', 'login-rpc')
          this.#observeCapability('accountBinding', 'login-rpc')
          this.#observeCapability('rpcHealth', 'login-rpc')
          this.#probeOneBot(socket, 'get_version_info')
        } else if (probe.action === 'get_version_info') {
          const version = frame.data as Record<string, unknown> | undefined
          if (frame.status !== 'ok' || frame.retcode !== 0 || !version || typeof version !== 'object' ||
              !this.#provider.verifySourceIdentity(version)) {
            this.#failLogin(socket, 'source-identity-unavailable')
            return
          }
          const versionLabel = (value: unknown): string | null =>
            typeof value === 'string' && /^[A-Za-z0-9 ._+()-]{1,80}$/.test(value) ? value : null
          this.#backendVersion = { name: versionLabel(version.app_name), version: versionLabel(version.app_version) }
          this.#probeOneBot(socket, 'get_status')
        } else if (frame.status === 'ok' && frame.retcode === 0 && frame.data && typeof frame.data === 'object' &&
                   'online' in frame.data && frame.data.online === true) {
          this.#connection = 'connected'
          this.#observeCapability('onlineStatus', 'status-rpc')
          this.#observeCapability('rpcHealth', 'status-rpc')
          if ('good' in frame.data && typeof frame.data.good === 'boolean') this.#observeCapability('receiveHealth', 'status-rpc')
          this.#applyOneBotHealth(frame.data)
        } else {
          const offline = frame.status === 'ok' && frame.data && typeof frame.data === 'object' &&
            'online' in frame.data && frame.data.online === false
          this.#failLogin(socket, offline ? 'account-offline' : 'status-unavailable')
        }
        return
      }
      if (this.#voiceRpc.accept(echo, frame, () => {
        if (socket && this.#socket === socket) this.#failLogin(socket, 'login-account-mismatch')
      })) return
      this.#settleSend(echo, frame)
      return
    }
    const eventAccount = oneBotAccountId(event.self_id)
    if (strict) {
      if (this.#selfId === null || eventAccount === null) return
      if (eventAccount !== this.#selfId) {
        if (this.#socket !== null) this.#failLogin(this.#socket, 'login-account-mismatch')
        return
      }
    }
    if (!strict && this.#config.connectionProvider !== undefined) {
      const pinned = this.#provider.expectedAccountId ?? this.#activationAccount
      if (eventAccount === null) return
      if (pinned !== null && eventAccount !== pinned) {
        if (this.#socket && this.#profileFailure !== 'login-account-mismatch') {
          this.#failLogin(this.#socket, 'login-account-mismatch')
        }
        return
      }
      if (this.#selfId === null) {
        const heartbeat = event.post_type === 'meta_event' && event.meta_event_type === 'heartbeat'
        const online = event.post_type === 'notice' && event.notice_type === 'bot_status' && event.sub_type === 'online'
        if (!heartbeat && !online) return
        this.#activationAccount = eventAccount
        this.#updateSelfId(eventAccount)
      }
    }
    if (event.post_type === 'meta_event') {
      if (event.meta_event_type === 'heartbeat') {
        this.#stats.lastHeartbeatAt = new Date().toISOString()
        if (!strict && eventAccount !== null) this.#updateSelfId(eventAccount)
        if (event.status) this.#applyOneBotHealth(event.status)
        if (!strict) this.#observeCapability('accountBinding', 'onebot-event')
        if (typeof event.status === 'object' && event.status) {
          if ('online' in event.status && typeof event.status.online === 'boolean') this.#observeCapability('onlineStatus', 'onebot-event')
          if ('good' in event.status && typeof event.status.good === 'boolean') this.#observeCapability('receiveHealth', 'onebot-event')
        }
      }
      return
    }
    if (event.post_type === 'notice') {
      if (strict && event.notice_type === 'bot_status' && event.sub_type === 'offline') {
        this.#applyOneBotHealth({ online: false })
        return
      }
      if (!strict && event.notice_type === 'bot_status') {
        if (eventAccount !== null) this.#updateSelfId(eventAccount)
        this.#applyOneBotHealth({ online: event.sub_type === 'online' })
        if (event.sub_type === 'online') this.#observeCapability('accountBinding', 'onebot-event')
        this.#observeCapability('onlineStatus', 'onebot-event')
        this.#deps.logger[this.#accountOnline ? 'info' : 'warn']('[psyche][qq] QQ 账号会话状态变化', {
          online: this.#accountOnline,
        })
      }
      return
    }
    if (event.post_type !== 'message') return
    if (this.#config.receiveMessages === false) return
    if ((strict || this.#config.connectionProvider !== undefined) && this.accessAccount() === '') return
    if (this.#messageNamespace !== '') {
      const id = this.#provider.readMessageId(frame)
      if (id === null) return
      event.message_id = this.sourceMessageId(id)
      if (Array.isArray(event.message)) event.message = event.message.map((part) => {
        if (part?.type !== 'reply' || !part.data) return part
        const targetId = this.#provider.readQuotedMessageId(part.data)
        return { ...part, data: { ...part.data, id: targetId === null ? null : this.sourceMessageId(targetId) } }
      })
    }
    this.#notifyAccountReady()
    // P4-A-3：received/lastMessageAt 计的是「进来的 message 事件」，含被拒绝、超范围与重复投递；
    // 与 delivered（真正交给 Host）分开统计，管理页不把两者混成一个「消息数」。
    this.#stats.received += 1
    this.#stats.lastMessageAt = new Date().toISOString()
    if (!strict && eventAccount !== null) this.#updateSelfId(eventAccount)
    // 自己的消息不投递：私聊看 user_id，群聊还要看 sender.user_id（都是自己）。
    const selfId = eventAccount ?? ''
    const senderId = event.sender?.user_id === undefined ? '' : String(event.sender.user_id)
    const userId = event.user_id === undefined ? '' : String(event.user_id)
    if (selfId !== '' && (userId === selfId || senderId === selfId)) return
    // 心跳 good=false 只表示「最近一段时间没收到消息」（SnowLuma 的 receive path stale），
    // 不代表这条事件不可信——安静几分钟后第一条消息到达时心跳可能还是 false。
    // 因此这里只告警、不丢弃；是否该处理由消息本身与账号在线状态决定。
    if (this.#receiveHealthy === false) {
      this.#warnHealth('SnowLuma 报告接收链路不健康（heartbeat status.good=false），仍按消息处理')
    }
    if (this.#accountOnline === false) {
      this.#warnHealth('QQ 账号会话离线（bot_status=offline），仍按消息处理')
    }
    // 同一 message_id 只处理一次：HTTP 上报 + WS 推送并存、或重连重放都会重复。
    const messageKey = event.message_id === undefined ? '' : JSON.stringify([selfId, userId, String(event.message_id)])
    if (event.message_type !== 'group' && messageKey !== '') {
      if (this.#seen.has(messageKey)) {
        if (userId !== '') {
          this.#diagnostics.record({ direction: 'in', target: { kind: 'private', userId }, result: 'deduplicated', textLength: 0 })
        }
        return
      }
      this.#markSeen(messageKey)
    }
    // 兜底：任何未预期的异常都不能变成 unhandled rejection 把宿主带崩
    // （真实宿主里 `ctx.agents` 无 inject 访问曾直接触发 fatal load failure）。
    void this.#handleMessage(event, generation).catch((error) => {
      if (!this.#isActive(generation)) return
      this.#deps.logger.warn('[psyche][qq] 处理消息失败（已忽略）', { error: String(error) })
    })
  }

  #applyOneBotHealth(status: object): void {
    const { good, online } = status as { good?: unknown; online?: unknown }
    if (typeof good === 'boolean' && good !== this.#receiveHealthy) {
      this.#receiveHealthy = good
      this.#deps.logger[good ? 'info' : 'warn']('[psyche][qq] OneBot 接收链路健康状态变化', { good })
    }
    if (typeof online === 'boolean') {
      if (!online && this.#provider.requiresLoginRpc && this.#socket !== null) {
        this.#accountOnline = false
        this.#failLogin(this.#socket, 'account-offline')
        return
      }
      if (!online && this.#accountOnline !== false) {
        this.#advanceAccountEpoch()
        this.#dropPendingSends()
      }
      this.#accountOnline = online
    }
    this.#notifyAccountReady()
  }

  #notifyAccountReady(): void {
    if (!this.#deps.onAccountReady || this.#reportedAccountEpoch === this.#accountEpoch) return
    const accountId = this.verifiedAccount()
    if (accountId === '') return
    this.#reportedAccountEpoch = this.#accountEpoch
    this.#deps.onAccountReady(accountId)
  }

  #warnHealth(message: string): void {
    const now = Date.now()
    if (now - this.#lastHealthWarnAt < 60_000) return
    this.#lastHealthWarnAt = now
    this.#deps.logger.warn(`[psyche][qq] ${message}`)
  }

  #markSeen(messageId: string): void {
    const now = Date.now()
    this.#seen.set(messageId, now)
    if (this.#seen.size <= 1000) return
    const ttl = 10 * 60_000
    for (const [key, at] of this.#seen) {
      if (now - at > ttl) this.#seen.delete(key)
    }
    // 极端情况下仍然超限：丢最老的（Map 保持插入顺序）。
    while (this.#seen.size > 1000) {
      const first = this.#seen.keys().next()
      if (first.done === true) break
      this.#seen.delete(first.value)
    }
  }

  /** 联系人策略抑制日志：同一联系人同一原因每分钟最多一条，避免高频消息日志洪泛。 */
  #logContactSuppressed(userId: string, reason: string): void {
    const key = `${userId}:${reason}`
    const now = Date.now()
    const last = this.#contactLogAt.get(key) ?? 0
    if (now - last < 60_000) return
    this.#contactLogAt.set(key, now)
    this.#deps.logger.info('[psyche][qq] 联系人策略抑制', { contactRef: maskQqId(userId), reason })
  }

  /**
   * 应用黑名单（QQ-UI-2e）。
   *
   * 只换内存里的名单，不写文件。传 null 表示没有黑名单。
   * 这里不做「Owner 是否在名单里」的判断——那是应用/保存侧的职责；
   * 桥只负责在最靠近发送的地方按最终名单判定。
   */
  applyBlocked(blocked: { private: string[]; groups: string[] } | null): void {
    const next = blocked === null
      ? null
      : { private: [...blocked.private], groups: [...blocked.groups] }
    this.#applyPermissionSnapshot(() => {
      this.#blockedOverride = next
    }, next, 'blocked')
  }

  /**
   * 第 120/8 轮 BL-08：「已撤权、待显式重新授权」的集合。
   *
   * 解除黑名单只是把 `blocked` 里那条拿掉；这个集合是**另一份**状态，
   * 只有管理员把对象重新写进白名单（覆盖层的 access 组）才会清它。
   * 所以「宿主继承白名单里仍然有 A」并不会让 A 自动恢复。
   */
  applyRevoked(revoked: { private: string[]; groups: string[] } | null): void {
    const next = revoked === null
      ? null
      : { private: [...revoked.private], groups: [...revoked.groups] }
    this.#applyPermissionSnapshot(() => {
      this.#revokedOverride = next
    }, next, 'revoked')
  }

  /**
   * BL-07-C：把权限变化上报给入口层记账/结清。
   * - `restored=false`：撤权 → 记待复查（插件删不掉宿主会话，只能提示人工复查）。
   * - `restored=true`：恢复 → 结清对应待复查记录（"实际生效后取消"，第 138 轮 2）。
   * 回调失败只告警，不影响权限本身：权限已经生效，记账失败最多让清单多留一条。
   */
  #reportAccessChange(peers: Array<{ key: string; kind: 'private' | 'group' }>, restored: boolean): void {
    if (peers.length === 0) return
    const sink = restored ? this.#deps.onAccessRestored : this.#deps.onAccessRevoked
    if (sink === undefined) return
    try {
      sink(peers)
    } catch (error) {
      this.#deps.logger.warn(restored ? '[psyche][qq] 待复查会话结清失败' : '[psyche][qq] 待复查会话记账失败', {
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** 换代 + 换内存的共同实现：两份名单（blocked / revoked）改任何一个都走这里。 */
  #applyPermissionSnapshot(mutate: () => void, next: { private: string[] } | null, label: string): void {
    // 第 119/8 轮 BL-05：权限变更必须走和改名单同一条换代路径——
    // 否则「在途任务」仍持有旧代次，继续把拒绝期间的内容写库或发出。
    // 注意：这里**不清** #epochPersistFailed。上一轮（可能是改名单）落库失败时，
    // 那个标志代表「库里的代次还没对上」，名单应用成功并不等于它恢复了。
    const before = this.#effectivePeers()
    const planned = this.#planPermissionChange(mutate)
    if (planned.size > 0 && this.#deps.accessEpochStore?.begin !== undefined) {
      try {
        this.#deps.accessEpochStore.begin(planned)
      } catch (error) {
        this.#deps.logger.error(`[psyche][qq] ${label} 变更未能先落盘，本次配置不生效`, {
          message: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    }

    // #planPermissionChange 只是「试算」：它换一次内存算完就还原了。
    // 真正生效要在这里再落一次，否则会出现「代次算了、名单没换」的静默失效。
    mutate()
    const after = this.#effectivePeers()
    for (const [key, epoch] of planned) this.#accessEpochs.set(key, epoch)
    this.#clearAccessObservations(planned.keys())
    if (planned.size > 0 && this.#deps.accessEpochStore?.commit !== undefined) {
      // 两阶段：begin 已把目标代次落成 pending，这里确认后才算真正生效。
      try {
        this.#deps.accessEpochStore.commit(planned)
        this.#confirmAccessEpochs(planned)
      } catch (error) {
        for (const key of planned.keys()) this.#pendingPeers.add(key)
        this.#epochPersistFailed = true
        this.#deps.logger.error(`[psyche][qq] ${label} 换代未能确认落盘`, {
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // BL-07-C：宿主没有 removeSession / archiveSession（第 135/8 轮已确认），
    // 插件无法把会话从工作区摘掉，只能把「撤权后可能留下会话」的对象记账，
    // 交给桌面端提示人工复查。只在权限真的被收回时报，不报授予。
    // 第 138 轮 2：权限从 false 变 true 时报 `onAccessRestored`，用来**实际生效后**
    // 结清待复查记录（不是等到下次补挂放行）。
    const revokedPeers: Array<{ key: string; kind: 'private' | 'group' }> = []
    const restoredPeers: Array<{ key: string; kind: 'private' | 'group' }> = []
    for (const key of planned.keys()) {
      const kind: 'private' | 'group' = key.startsWith('group:') ? 'group' : 'private'
      if (after.get(key) === true) restoredPeers.push({ key, kind })
      else if (before.get(key) === true) revokedPeers.push({ key, kind })
    }
    if (!this.#epochPersistFailed) {
      this.#reportAccessChange(revokedPeers, false)
      this.#reportAccessChange(restoredPeers, true)
    }

    const owner = this.#currentOwner()
    if (label === 'blocked' && next !== null && owner !== '' && next.private.includes(owner)) {
      // BL-02：Owner 落在黑名单里说明配置坏了。不允许「静默按黑名单继续」——
      // 那会把主人自己挡在门外；也不允许静默忽略，必须显式失败关闭。
      this.markConfigUntrusted('黑名单包含当前主人 QQ 号，配置异常')
      this.#deps.logger.warn('[psyche][qq] 黑名单包含当前主人，已按配置不可信暂停收发')
    }
    this.#deps.logger.info(`[psyche][qq] ${label} 已更新`, {
      private: next === null ? 0 : next.private.length,
      epochs: planned.size,
    })
  }

  /** 先按 mutator 换一次内存再算差集，算完立刻还原——判代次不能靠两次手工快照。 */
  #planPermissionChange(mutate: () => void): Map<string, number> {
    const blocked = this.#blockedOverride
    const revoked = this.#revokedOverride
    const before = this.#effectivePeers()
    mutate()
    const after = this.#effectivePeers()
    this.#blockedOverride = blocked
    this.#revokedOverride = revoked
    return this.#changedEpochs(before, after)
  }

  #reloadEpochs(): void {
    const store = this.#deps.accessEpochStore
    if (!this.#epochReadFailed || !store) return
    const committed = store.load()
    const pending = store.loadPending?.()
    for (const [key, epoch] of committed) this.#accessEpochs.set(key, Math.max(this.#accessEpochOf(key), epoch))
    for (const key of pending?.keys() ?? []) this.#pendingPeers.add(key)
    this.#epochReadFailed = false
  }

  #changedEpochs(
    before: ReadonlyMap<string, boolean | 'capture-only'>,
    after: ReadonlyMap<string, boolean | 'capture-only'>,
  ): Map<string, number> {
    this.#reloadEpochs()
    const pending = this.#pendingPeers.size ? this.#deps.accessEpochStore?.loadPending?.() : undefined
    const planned = new Map<string, number>()
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      if ((before.get(key) ?? false) === (after.get(key) ?? false)) continue
      const floor = this.#pendingPeers.has(key) ? pending?.get(key) ?? 0 : 0
      planned.set(key, Math.max(this.#accessEpochOf(key), floor) + 1)
    }
    return planned
  }

  // 精细策略单独授权采集。管理和发送仍要求显式群名单。
  #captureGroups(): Set<string> {
    const groups = new Set(this.#currentGroups())
    if (this.#accessOverride === null) {
      for (const id of this.#deps.groupIntake.policies(this.#config.groups).keys()) groups.add(id)
    }
    return groups
  }

  #hasPrivateIntake(): boolean {
    if (this.#contacts.kind === 'blocked') return false
    const blocked = this.#effectiveBlocked().private
    const revoked = new Set(this.#revokedOverride?.private)
    for (const id of this.#effectiveAllow().ids) {
      if (blocked.has(id) || revoked.has(id) || this.#pendingPeers.has(`private:${id}`)) continue
      if (this.#contacts.denied.has(id) || this.#contacts.entries.get(id)?.enabled === false) continue
      return true
    }
    return false
  }

  #hasGroupCapture(): boolean {
    const blocked = this.#effectiveBlocked().groups
    const revoked = new Set(this.#revokedOverride?.groups)
    for (const id of this.#captureGroups()) {
      if (id && !blocked.has(id) && !revoked.has(id) && !this.#pendingPeers.has(`group:${id}`)) return true
    }
    return false
  }

  #confirmAccessEpochs(committed: ReadonlyMap<string, number>): void {
    for (const key of committed.keys()) this.#pendingPeers.delete(key)
    if (this.#pendingPeers.size === 0) this.#epochPersistFailed = false
  }

  #clearAccessObservations(peers: Iterable<string>): void {
    const kinds = new Set<string>()
    for (const key of peers) kinds.add(key.split(':')[0])
    if (kinds.size === 0) return
    for (const [id, observation] of this.#observedCapabilities) {
      if (observation.evidence === 'send-ack' || observation.evidence === 'host-history' || observation.evidence === 'voice-denied') {
        if (id === 'groupSend' && !kinds.has('group')) continue
        if ((id === 'privateSend' || id === 'voice' || id === 'replyQuote') && !kinds.has('private')) continue
        this.#observedCapabilities.delete(id)
        if (id === 'voice') this.#voiceSendObservation = null
        continue
      }
      if (!observation.intake) continue
      const kind = observation.intake === 'group-capture' ? 'group' : 'private'
      if (kinds.has(kind)) {
        this.#observedCapabilities.delete(id)
        if (id === 'inboundVoice') this.#voiceObservation = null
      }
    }
  }

  /** 最终是否允许：白名单 ∧ ¬黑名单 ∧ ¬待重新授权。换代判定与准入判定共用这一份。 */
  #effectivePeers(): Map<string, boolean | 'capture-only'> {
    const allowed = this.#effectiveAllow().ids
    const blocked = this.#blockedOverride
    const revoked = this.#revokedOverride
    const blockedSet = new Set(blocked === null ? [] : blocked.private)
    const revokedSet = new Set(revoked === null ? [] : revoked.private)
    const out = new Map<string, boolean | 'capture-only'>()
    for (const id of allowed) {
      out.set(`private:${id}`, !blockedSet.has(id) && !revokedSet.has(id))
    }
    // 被拉黑 / 待重新授权的对象即使**此刻不在**白名单里也要进集合：
    // 否则「拉黑一个本来就没权限的人」不换代，等他哪天进了白名单，
    // 旧代次的任务会以为权限从未变过。先记 false，进出都算一次变化。
    for (const id of new Set([...blockedSet, ...revokedSet])) {
      const key = `private:${id}`
      if (!out.has(key)) out.set(key, false)
    }
    // 第 138 轮 2：群也是授权对象（补挂前要按群复核），必须进同一张表——
    // 否则「群被移出名单 / 重新加回来」不换代、也不上报，待复查记录永远结不清。
    const listedGroups = new Set(this.#currentGroups())
    const allowedGroups = this.#captureGroups()
    const blockedGroups = new Set(blocked === null ? [] : blocked.groups)
    const revokedGroups = new Set(revoked === null ? [] : revoked.groups)
    for (const id of new Set([...allowedGroups, ...blockedGroups, ...revokedGroups])) {
      const allowed = allowedGroups.has(id) && !blockedGroups.has(id) && !revokedGroups.has(id)
      out.set(`group:${id}`, allowed && !listedGroups.has(id) ? 'capture-only' : allowed)
    }
    return out
  }

  #effectiveBlocked(): { private: Set<string>; groups: Set<string> } {
    const value = this.#blockedOverride
    return {
      private: new Set(value === null ? [] : value.private),
      groups: new Set(value === null ? [] : value.groups),
    }
  }

  #isAllowed(userId: string): boolean {
    // 黑名单先判：同一对象同时在两份名单里时按拒绝处理，不依赖保存时校验。
    if (this.#effectiveBlocked().private.has(userId)) return false
    // 第 120/8 轮 BL-08：解除黑名单只是把它从 blocked 里拿掉，撤销记录还在——
    // 只要没被显式重新授权，即使宿主白名单里仍有它，也一律不放行。
    if (this.#revokedOverride !== null && this.#revokedOverride.private.includes(userId)) return false
    const allow = this.#effectiveAllow()
    return allow.valid && allow.ids.has(userId)
  }

  /**
   * Q1：控制中心改完访问控制后调用这里，让下一条消息就用新名单。
   *
   * 为什么不在调用点直接改 `#allow`：`#allow` 是启动时按宿主配置解析出来的基线，
   * 保留它才能在「恢复宿主配置」时退回去。覆盖值单独放，读的时候按优先级取。
   *
   * @param access 覆盖值；传 null 表示撤销覆盖、回到宿主配置。
   */
  applyAccess(access: { owner: string; extra: string[]; groups?: string[] } | null): void {
    // 迁移 37 第一阶段：先记「打算涨到几代」。失败就抛，本轮变更不生效。
    const planned = this.#planAccessChange(access)
    if (planned.size > 0 && this.#deps.accessEpochStore?.begin !== undefined) {
      try {
        this.#deps.accessEpochStore.begin(planned)
      } catch (error) {
        this.#deps.logger.error('[psyche][qq] 授权变更未能先落盘，本次配置不生效', {
          message: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    }
    this.#applyAccessAfterBegin(access, planned)
  }

  /**
   * 第二批：控制中心保存「允许回复时段」后调用这里。
   *
   * 只换内存里的规则表，不写文件——文件由覆盖层自己按 revision 原子替换。
   * 传空对象表示所有对象都回到「继承」。
   */
  /**
   * 第 164/8 轮：每对象每小时上限。只覆盖既有 `policy.maxPerHour`，不新增判定分支：
   * 没有条目的对象保留配置里的值，有条目就换成覆盖层里的数。
   *
   * 判定路径（`decideQqContact` → `ContactRateLimiter.reserve`）只读这份索引，
   * 所以「保存后运行时真的按新值限流」与「管理接口回显」读的是同一处。
   */
  applyContactLimits(limits: Record<string, number>): void {
    // B 批第 193 轮（A 方案）：`contactLimits` 的键既可以是 `private:<稳定号>`，也可以是
    // `group:<群号>`。前者进联系人策略索引（私聊判定用它），后者单独存一份群上限——
    // 群不是联系人，硬塞进 `#contacts.entries` 会让「联系人策略」与「群额度」混成一张表。
    const privateLimits: Record<string, number> = {}
    const groupLimits: Record<string, number> = {}
    for (const [key, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < 0) continue
      const [kind, id] = key.split(':')
      if (id === undefined || id === '') continue
      if (kind === 'private') privateLimits[key] = value
      else if (kind === 'group') groupLimits[key] = value
    }
    this.#contacts = mergeContactLimits(this.#contacts, privateLimits)
    this.#groupLimits = groupLimits
    this.#deps.logger.info('[psyche][qq] 每对象小时上限已更新', { objects: Object.keys(limits).length })
  }

  /**
   * 第 166 轮：把判定索引里**此刻生效**的上限交出去。
   *
   * 管理入口用它与覆盖层比对来决定 `applied`——只检查「方法存在」会把
   * 「桥支持这个能力」误报成「这次修改已生效」。
   */
  contactLimitsInEffect(): Record<string, number> {
    return { ...contactLimitsInEffect(this.#contacts), ...this.#groupLimits }
  }

  /**
   * 第 213 轮：分钟/每日额度（全局默认 + 按对象覆盖）交给桥接。
   *
   * 只做形状过滤：合法性在覆盖层保存时已校验，这里再拦一次是防止调用方直接构造
   * 非法对象绕过接口（非正整数丢掉，宁可回到继承也不放宽成不限）。
   */
  /** 第 216 轮 C2：自然日时区。桥上只留一份生效值，账本按它算自然日窗口。 */
  applyQuotaTimeZone(timeZone: string | null): void {
    // 第 218 轮：null 表示「回到默认时区」，不是「不改」。页面清空输入后必须真的恢复，
    // 否则用户看到「留空跟随桥默认」，实际还在用上一份自定义时区。
    this.#quota?.setTimeZone(timeZone === null ? DEFAULT_QUOTA_TIME_ZONE : timeZone)
  }

  applyQuotaLimits(overrides: Record<string, QqQuotaOverride>, defaults: QqQuotaDefaults): void {
    const cleanOverrides: Record<string, QqQuotaOverride> = {}
    for (const [key, raw] of Object.entries(overrides ?? {})) {
      if (raw === null || typeof raw !== 'object') continue
      if (raw.mode === 'unlimited') {
        cleanOverrides[key] = { mode: 'unlimited' }
        continue
      }
      if (raw.mode !== 'limited') continue
      const next: { mode: 'limited'; maxPerMinute?: number; maxPerDay?: number } = { mode: 'limited' }
      const minute = raw.maxPerMinute
      const day = raw.maxPerDay
      if (Number.isSafeInteger(minute) && (minute as number) > 0) next.maxPerMinute = minute as number
      if (Number.isSafeInteger(day) && (day as number) > 0) next.maxPerDay = day as number
      if (next.maxPerMinute === undefined && next.maxPerDay === undefined) continue
      cleanOverrides[key] = next
    }
    const cleanDefaults: QqQuotaDefaults = {}
    if (Number.isSafeInteger(defaults?.maxPerMinute) && (defaults.maxPerMinute as number) > 0) {
      cleanDefaults.maxPerMinute = defaults.maxPerMinute as number
    }
    if (Number.isSafeInteger(defaults?.maxPerDay) && (defaults.maxPerDay as number) > 0) {
      cleanDefaults.maxPerDay = defaults.maxPerDay as number
    }
    this.#quotaOverrides = cleanOverrides
    this.#quotaDefaults = cleanDefaults
    this.#deps.logger.info('[psyche][qq] 分钟/每日额度已更新', {
      objects: Object.keys(cleanOverrides).length,
      defaults: cleanDefaults,
    })
  }

  /**
   * 第 213 轮：把对象此刻**实际生效**的三档上限交出去；管理入口用它算 `applied`。
   *
   * 对象集合取「联系人策略 ∪ 群上限 ∪ 额度覆盖」的并集——只出现在覆盖里的对象
   * 也要能被核对，否则页面刚保存的对象会因为不在名单里而显示未核验。
   */
  quotaLimitsInEffect(): Record<
    string,
    { maxPerHour: number | null; maxPerMinute: number | null; maxPerDay: number | null; unlimited: boolean }
  > {
    const keys = new Set<string>([
      ...Object.keys(contactLimitsInEffect(this.#contacts)),
      ...Object.keys(this.#groupLimits),
      ...Object.keys(this.#quotaOverrides),
    ])
    const out: Record<
      string,
      { maxPerHour: number | null; maxPerMinute: number | null; maxPerDay: number | null; unlimited: boolean }
    > = {}
    for (const key of keys) {
      const [kind, id] = key.split(':')
      if (id === undefined || id === '') continue
      const target: QqBridgeTarget =
        kind === 'group' ? { kind: 'group', groupId: id } : { kind: 'private', userId: id }
      const limits = this.#quotaLimitsOf(target)
      const override = this.#quotaOverrides[key]
      out[key] = {
        maxPerHour: limits?.maxPerHour ?? null,
        maxPerMinute: limits?.maxPerMinute ?? null,
        maxPerDay: limits?.maxPerDay ?? null,
        unlimited: override?.mode === 'unlimited',
      }
    }
    return out
  }
  applyReplySchedules(schedules: QqReplySchedules): void {
    this.#replySchedules = { ...schedules }
    this.#deps.logger.info('[psyche][qq] 允许回复时段已更新', {
      objects: Object.keys(schedules).length,
    })
  }

  /** 第二批：某个对象此刻是否落在允许回复的时段里。没有规则即继承（放行）。 */
  #inReplyWindowFor(target: { kind: 'private'; userId: string } | { kind: 'group'; groupId: string }, at: Date = new Date(this.#clock())): boolean {
    const key = target.kind === 'private' ? `private:${target.userId}` : `group:${target.groupId}`
    return inReplyWindow(this.#replySchedules[key], at)
  }

  /**
   * 第 56 轮 P1-B：私聊下一次允许发送的时刻。
   *
   * 三种结果，调用方必须分开处理（第 9 轮评审第 2 条）：
   * - `null`：现在就在窗内（没有规则也算在窗内）——可以直接发。
   * - `Date`：窗外，但八天内算得出下一个窗口——延后到那一刻。
   * - `'paused'`：规则暂停，或八天内都没有窗口——**保持等待**，显示「暂无」，
   *   既不能发也不能判死。
   */
  nextPrivateSendAt(userId: string, at: Date = new Date()): Date | null | 'paused' {
    // 第 57 轮 P1-D：覆盖层不可信时，私聊计划一律按「暂停」处理——配置坏了不能当成
    // 「没设过时段」而放行，那等于让主人设的暂停悄悄失效。
    if (this.#configUntrusted !== null) return 'paused'
    const rule = this.#replySchedules[`private:${userId}`]
    if (rule === undefined) return null
    if (inReplyWindow(rule, at)) return null
    const next = nextAllowedReplyAt(rule, at)
    return next === null ? 'paused' : next
  }

  /**
   * 第 57 轮 P1-D：标记「覆盖层不可信」。
   *
   * 覆盖文件整份校验失败时，我们无法可靠知道哪些对象原本允许回复、哪些被暂停，
   * 所以全部依赖它的 QQ 收发路径都要暂停（入站不回复、出站返回 `config-corrupt`、
   * 队列保持等待），而不是退回宿主旧名单继续发。
   */
  markConfigUntrusted(reason: string): void {
    const changed = this.#configUntrusted !== reason
    this.#configUntrusted = reason
    if (changed) this.#deps.logger.warn('[psyche][qq] 覆盖配置不可信，QQ 收发已暂停', { reason })
  }

  /** 覆盖层重新完整生效后解除暂停。 */
  markConfigTrusted(): void {
    if (this.#configUntrusted === null) return
    this.#configUntrusted = null
    this.#deps.logger.info('[psyche][qq] 覆盖配置已恢复，QQ 收发解除暂停')
  }

  /**
   * 第 20 轮：同步路径在「决定允不允许发」之前强制查一次配置。
   *
   * 队列发送前的复核是同步的，来不及走异步重读；这里给一个同步入口，正常走 1 秒节流，
   * `force` 供测试或恢复路径要求「立刻读」。返回当前是否可信。
   */
  recheckConfigNow(force = false): boolean {
    return this.#ensureConfigTrust(force)
  }

  /** 供页面/诊断读取当前的信任状态。 */
  configTrust(): { trusted: boolean; reason: string | null } {
    return { trusted: this.#configUntrusted === null, reason: this.#configUntrusted }
  }

  /** 注入「重读覆盖层」的回调：暂停期间每次收发都会尝试恢复（带节流）。 */
  setConfigRecheck(recheck: (() => boolean) | null): void {
    this.#configRecheck = recheck
  }

  /**
   * 配置可信检查：**无论当前是否可信**都按节流重读一次。
   *
   * 第 19 轮评审：文件可能在我们「认为是好的」这段时间里被改坏，而桥还缓存着旧的
   * 允许决定。所以不能只在不可信时才查——每次入站/出站都查（1 秒一次），
   * 坏了立刻暂停，好着就什么都不做（不重新应用配置，避免无谓的授权代次抖动）。
   */
  #ensureConfigTrust(force = false): boolean {
    const recheck = this.#configRecheck
    if (recheck === null) return this.#configUntrusted === null
    const now = Date.now()
    if (!force && now - this.#configCheckAt < CONFIG_RECHECK_MS) return this.#configUntrusted === null
    this.#configCheckAt = now
    try {
      recheck()
    } catch {
      this.#configUntrusted = this.#configUntrusted ?? 'config-check-failed'
    }
    return this.#configUntrusted === null
  }

  /**
   * 第二批：时段外仍然采集。
   *
   * 没有独立入口（或消息没有可用 id）时返回 false，调用方据此如实记「只记录未采集」——
   * 不拿诊断记录冒充记忆。采集失败也只 warn：宁可少一条记忆，也不要因为采集炸掉整条入站。
   */
  async #captureOutsideWindow(
    userId: string,
    messageId: string | null,
    text: string,
    eventAt: string | null,
    media: OneBotInbound['media'],
    current: () => boolean,
  ): Promise<false | 'captured' | 'replayed'> {
    // 宿主自己关掉自动采集时，时段外这条路径也不能偷偷写记忆：
    // 「采集关闭时不写 Source」是这批的冻结条件，不是靠 sink 内部兜底的。
    if (this.#deps.captureEnabled !== true) return false
    // 第 120/8 轮 BL-04：拉黑要拦在「写库之前」。准入早退只挡住回复，
    // 这条补采路径是独立入口——不在这里再判一次，拉黑期间的消息仍会进记忆。
    if (!this.#isAllowed(userId)) return false
    const sink = this.#deps.ingestPrivateMessage
    if (sink === undefined || messageId === null || messageId === '') return false
    // 第 223 轮②：账号随来源一起落库，词条证据之后才能按「登录账号 + 对象」核受众。
    const target = { kind: 'private' as const, userId }
    const proof = this.accessProof(target)
    if (proof === null) return false
    const accountId = proof.accountId
    try {
      const result = await sink({
        stableUserId: userId,
        messageId,
        ...(media.length ? { media } : {}),
        text,
        at: new Date().toISOString(),
        accountId,
        ...(eventAt === null ? {} : { eventAt }),
      }, () => current() && sameQqAccessProof(this.accessProof(target), proof))
      if (!result) return false
      return result.replayed ? 'replayed' : 'captured'
    } catch (error) {
      this.#deps.logger.warn('[psyche][qq] 时段外采集失败（未确认持久化）', {
        code: typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'PRIVATE_INTAKE_FAILED',
      })
      return false
    }
  }

  /**
   * 迁移 37：只做第一阶段（把「打算涨到几代」落盘），不动内存名单。
   *
   * 控制中心要用它把顺序排成「先记意图 → 写覆盖文件 → 再真正生效」：
   * 记意图失败时覆盖文件必须还是旧的，否则文件改了却没人记得这次变更没走完。
   * 返回受影响的 peer 列表，供失败时提示。
   */
  beginAccessChange(access: { owner: string; extra: string[] } | null): string[] {
    const planned = this.#planAccessChange(access)
    if (planned.size > 0 && this.#deps.accessEpochStore?.begin !== undefined) {
      this.#deps.accessEpochStore.begin(planned)
    }
    return [...planned.keys()]
  }

  /**
   * 迁移 37 恢复入口：把「名单内容没变、但变更没走完」的对象重新走一遍完整流程。
   *
   * 为什么不能只清 pending：覆盖文件可能已经重新允许了 B、库里还停在第 7 代，
   * 这时单清标记会让持有第 7 代的旧任务重新获得发送资格。所以这里一定换代，
   * 而且新代次必须同时大于「已提交值」和「当初打算涨到的值」——后者可能比前者高，
   * 因为它正是崩溃那一刻的目标。
   */
  reapplyAccess(): { ok: boolean; peers: string[] } {
    try {
      this.#reloadEpochs()
    } catch {
      return { ok: false, peers: [...this.#pendingPeers] }
    }
    const peers = [...this.#pendingPeers]
    if (peers.length === 0) return { ok: true, peers: [] }
    let targets: Map<string, number>
    try {
      const stored = this.#deps.accessEpochStore?.loadPending?.() ?? new Map<string, number>()
      const committed = this.#deps.accessEpochStore?.load()
      targets = new Map<string, number>()
      for (const key of peers) {
        const current = Math.max(this.#accessEpochOf(key), committed?.get(key) ?? 0)
        const wanted = stored.get(key) ?? current
        targets.set(key, Math.max(current, wanted) + 1)
      }
    } catch (error) {
      this.#deps.logger.error('[psyche][qq] 恢复授权失败：读不到未完成的变更', {
        message: error instanceof Error ? error.message : String(error),
      })
      return { ok: false, peers }
    }
    try {
      this.#deps.accessEpochStore?.begin?.(targets)
    } catch (error) {
      this.#deps.logger.error('[psyche][qq] 恢复授权失败：第一阶段落盘失败', {
        message: error instanceof Error ? error.message : String(error),
      })
      return { ok: false, peers }
    }
    // 评审第 42 轮：解除暂停必须落在 commit 成功之后。begin 到 commit 返回之间，
    // 受影响对象一律保持暂停——否则「落库还没成功」的那一段就成了可发送的窗口。
    for (const [key, epoch] of targets) this.#accessEpochs.set(key, epoch)
    try {
      const store = this.#deps.accessEpochStore
      if (store?.commit) store.commit(targets)
      else store?.save(this.#accessEpochs)
    } catch (error) {
      // 提交失败：内存虽然已经换代，但这次恢复不算完成，继续暂停。
      this.#deps.logger.error('[psyche][qq] 恢复授权失败：代次提交失败', {
        message: error instanceof Error ? error.message : String(error),
      })
      return { ok: false, peers: [...targets.keys()] }
    }
    this.#confirmAccessEpochs(targets)
    this.#clearAccessObservations(targets.keys())
    this.#deps.logger.info('[psyche][qq] 授权已恢复，暂停解除', { peers: [...targets.keys()] })
    return { ok: true, peers: [...targets.keys()] }
  }

  /** 迁移 37：算出这次变更会让哪些 peer 的「能不能发」翻转，以及它们该涨到几代。 */
  #planAccessChange(access: { owner: string; extra: string[]; groups?: string[] } | null): Map<string, number> {
    const before = this.#effectivePeers()
    const probe = access === null ? null : { owner: access.owner, extra: [...access.extra], groups: [...(access.groups ?? [])] }
    const savedOverride = this.#accessOverride
    this.#accessOverride = probe as { owner: string; extra: string[]; groups?: string[] } | null
    const after = this.#effectivePeers()
    this.#accessOverride = savedOverride
    return this.#changedEpochs(before, after)
  }

  /** 迁移 37：第一阶段之后真正生效（改内存 + 提交代次 + 解除暂停）。 */
  #applyAccessAfterBegin(
    access: { owner: string; extra: string[]; groups?: string[] } | null,
    planned: ReadonlyMap<string, number>,
  ): void {
    const before = this.#effectivePeers()
    this.#accessOverride = access === null ? null : { owner: access.owner, extra: [...access.extra], groups: [...(access.groups ?? [])] } as { owner: string; extra: string[]; groups?: string[] }
    const after = this.#effectivePeers()
    const revokedPeers: Array<{ key: string; kind: 'private' | 'group' }> = []
    const restoredPeers: Array<{ key: string; kind: 'private' | 'group' }> = []
    for (const [key, epoch] of planned) {
      this.#accessEpochs.set(key, epoch)
      const kind: 'private' | 'group' = key.startsWith('group:') ? 'group' : 'private'
      if (after.get(key) === true) restoredPeers.push({ key, kind })
      else if (before.get(key) === true) revokedPeers.push({ key, kind })
    }
    this.#clearAccessObservations(planned.keys())
    const effective = this.#effectiveAllow()
    this.#deps.logger.info('[psyche][qq] 私聊白名单已更新', {
      source: access === null ? 'host' : 'overlay',
      valid: effective.valid,
      extraCount: access?.extra.length ?? 0,
      bumpedPeers: planned.size,
    })
    // 迁移 36/37 第三阶段：提交代次并清 pending。两者必须在同一事务里——
    // 「代次写了、pending 没删」会误伤（下次重启继续暂停），
    // 「pending 删了、代次没写」直接回到放行组合。
    // 失败不阻断本次配置生效（内存已换过），但要把这些对象标成暂停：
    // 库与内存不一致时，宁可停下来等人重新授权。
    if (planned.size > 0 && this.#deps.accessEpochStore !== undefined) {
      const store = this.#deps.accessEpochStore
      try {
        if (store.commit !== undefined) store.commit(planned)
        else store.save(this.#accessEpochs)
        this.#confirmAccessEpochs(planned)
      } catch (error) {
        for (const key of planned.keys()) this.#pendingPeers.add(key)
        this.#deps.logger.warn('[psyche][qq] 授权代次落库失败，相关对象暂停派遣', {
          message: error instanceof Error ? error.message : String(error),
        })
        this.#epochPersistFailed = true
      }
    }
    // 第 138 轮 2：实际生效（提交成功）之后才报「恢复」，用于结清待复查记录。
    // 提交失败时 `#epochPersistFailed` 已置位，权限并未真正恢复，不能报。
    if (!this.#epochPersistFailed) {
      this.#reportAccessChange(revokedPeers, false)
      this.#reportAccessChange(restoredPeers, true)
    }
  }

  /**
   * 12a：取某个授权对象的当前代次。任务在开工时记下它，发送前再取一次比对。
   *
   * 群聊这里暂时也返回代次，哪怕现在群回复是关的——关闭是在准入处拦的，
   * 代次记账不该因为一个开关而缺一条路径。
   */
  /**
   * 当前传输层的标识。提醒入队要用它——worker 只处理 transportId 对得上的行
   * （`transport-mismatch` 那条判据），桥接没连上时返回空串，入队方应当据此拒绝。
   */
  get transportId(): string {
    return this.#transport?.id ?? ''
  }

  /** 上一次授权代次落库是否失败；下一次成功提交自动复位。 */
  accessEpochPersistFailed(): boolean {
    return this.#epochPersistFailed
  }

  accessEpochOf(target: { kind: 'private'; userId: string } | { kind: 'group'; groupId: string }): number {
    return this.#accessEpochOf(target.kind === 'private' ? `private:${target.userId}` : `group:${target.groupId}`)
  }

  #accessEpochOf(key: string): number {
    return this.#accessEpochs.get(key) ?? 0
  }

  /** 当前「可发送」的对象集合；只看私聊对端，群聊的准入在别处。 */
  /**
   * Q1：控制中心改完默认模型后调用这里。
   *
   * 已经建出来的 Agent 不会因此换模型（`agents.get` 命中就直接返回），
   * 新会话从下一次 `#ensureAgent` 开始使用新值——这与控制台页面的提示保持一致。
   */
  applyModelSelection(selection: { provider: string; model: string; reasoningEffort?: string } | null): void {
    this.#modelOverride = selection
    this.#deps.logger.info('[psyche][qq] 默认模型已更新', {
      source: selection === null ? 'host' : 'overlay',
      provider: selection?.provider ?? this.#config.provider,
      model: selection?.model ?? this.#config.model,
      reasoningEffort: selection?.reasoningEffort ?? '',
    })
  }

  /** 覆盖优先、否则回到宿主配置。 */
  #effectiveAllow(): QqAllowList {
    return this.#accessOverride === null ? this.#allow : parseQqAllowFrom(this.#accessOverride)
  }

  /** 当前生效的 owner（覆盖层优先）。 */
  #currentOwner(): string {
    return this.#accessOverride === null ? (this.#config.allowFrom?.owner ?? '') : this.#accessOverride.owner
  }

  /** 当前生效的 extra（覆盖层优先）。 */
  #currentExtra(): string[] {
    if (this.#accessOverride !== null) return [...this.#accessOverride.extra]
    return Array.isArray(this.#config.allowFrom?.extra) ? [...this.#config.allowFrom.extra] : []
  }

  /**
   * 当前生效的群白名单（覆盖层优先）。
   *
   * 第 50 轮外部评审 Q1 选 (a)：覆盖层只存群号，精细 RoomPolicy 仍归 `config.groups`。
   * 白名单管的是「这个群允许采集」，回复开关是另一件事——白名单群的默认策略
   * 一律 `reply.enabled = false`，所以放它进来只意味着能读，不意味着会说话。
   */
  #currentGroups(): string[] {
    if (this.#accessOverride !== null) return [...(this.#accessOverride.groups ?? [])]
    return Array.isArray(this.#config.allowFrom?.groups) ? [...this.#config.allowFrom.groups] : []
  }

  #effectiveModel(): { provider: string; model: string; reasoningEffort: string } {
    const override = this.#modelOverride
    if (override !== null && override.provider !== '' && override.model !== '') {
      return { provider: override.provider, model: override.model, reasoningEffort: override.reasoningEffort ?? '' }
    }
    return { provider: this.#config.provider, model: this.#config.model, reasoningEffort: '' }
  }

  /** 群聊/临时群聊/未知类型：在 Claim、announce、ensureAgent 之前静默结束。 */
  #rejectOutOfScope(
    messageType: string,
    subType: string | undefined,
    ref?: { kind: 'private'; userId: string } | { kind: 'group'; groupId: string },
  ): void {
    this.#admission.outOfScopeDrops += 1
    if (ref !== undefined) {
      this.#diagnostics.record({ direction: 'in', target: ref, result: 'out_of_scope', textLength: 0 })
    }
    this.#deps.logger.warn('[psyche][qq] 超出 P4-A 范围的入口已拒绝（不投递、不回复）', {
      messageType,
      subType: subType ?? '',
    })
  }

  /**
   * 未授权私聊：固定文案 + 单用户冷却 + 全局滚动额度。
   * 先记账再发送，并发事件不会同时通过额度检查；发送失败也不重试、不退还额度。
   */
  async #rejectUnauthorized(userId: string): Promise<void> {
    this.#admission.rejected += 1
    this.#diagnostics.record({ direction: 'in', target: { kind: 'private', userId }, result: 'rejected', textLength: 0 })
    const now = Date.now()
    const last = this.#rejectReplies.get(userId)
    if (last !== undefined && now - last < this.#rejectCooldownMs) {
      this.#admission.rateLimitedDrops += 1
      this.#diagnostics.record({ direction: 'in', target: { kind: 'private', userId }, result: 'rate_limited', textLength: 0 })
      this.#deps.logger.info('[psyche][qq] 拒绝回复处于单用户冷却期，已静默丢弃', { userId })
      return
    }
    const windowStart = now - this.#rejectGlobalWindowMs
    this.#rejectGlobalAt = this.#rejectGlobalAt.filter((at) => at > windowStart)
    if (this.#rejectGlobalAt.length >= this.#rejectGlobalLimit) {
      this.#admission.rateLimitedDrops += 1
      this.#diagnostics.record({ direction: 'in', target: { kind: 'private', userId }, result: 'rate_limited', textLength: 0 })
      this.#deps.logger.warn('[psyche][qq] 全局拒绝回复额度已满，已静默丢弃', { userId })
      return
    }
    this.#rejectReplies.set(userId, now)
    this.#rejectGlobalAt.push(now)
    this.#admission.rejectReplies += 1
    // 拒绝文案发给的本就是名单外的人，必须绕过 12a 的授权闸，否则这条回复永远发不出去。
    const result = await this.#sendText({ kind: 'private', userId }, QQ_REJECT_TEXT, false, undefined, undefined, undefined, true)
    if (!result.ok) {
      this.#admission.rejectSendErrors += 1
      this.#deps.logger.warn('[psyche][qq] 拒绝回复发送失败（不重试）', {
        userId,
        error: result.error ?? 'unknown',
      })
      return
    }
    this.#deps.logger.info('[psyche][qq] 已拒绝未授权私聊', { userId })
  }

  async #handleMessage(event: MessageEventLike, generation: number): Promise<void> {
    if (!this.#isActive(generation)) return
    // 第 57 轮 P1-D：覆盖层不可信时不进入任何一条入站路径（不回复、不建会话、不采集）。
    // 第 20/21 轮：这是放行决策点，强制校验一次（不等 1 秒节流），文件刚被改坏也要当场拦。
    if (!this.#ensureConfigTrust(true) || this.#epochReadFailed) return
    const kind = event.message_type
    if (kind === 'group') {
      // 第 50 轮外部评审 Q1（选 a）：白名单群没有精细 policy 时用 `all_visible_messages`
      // 这个 GroupCaptureMode 字符串走 `groupMessageForCapture` 的简化分支——
      // 它只决定「采集哪些消息」，不产生 reply 概念，所以这里放进来 ≠ 会回复。
      // 精细 policy（`config.groups` 里已配好的）优先，两套不叠加。
      const groupId = event.group_id === undefined ? '' : String(event.group_id)
      if (this.#config.connectionProvider && this.capabilities().groupIntake.reason === 'group-account-migration') {
        if (groupId) this.#diagnostics.record({ direction: 'in', target: { kind: 'group', groupId },
          result: 'rejected', errorCode: 'group-account-migration', textLength: 0 })
        return
      }
      // 黑名单群整群不进采集（第 118/8 轮：阻断采集，不是只不回复）。
      if (this.#effectiveBlocked().groups.has(groupId) || this.#revokedOverride?.groups.includes(groupId) ||
          this.#pendingPeers.has(`group:${groupId}`) || this.#epochPersistFailed) {
        this.#rejectOutOfScope('group', event.sub_type, groupId === '' ? undefined : { kind: 'group', groupId })
        return
      }
      const configured = this.#deps.groupIntake.policies(this.#config.groups)
      const mode = resolveGroupCaptureMode(configured, groupId, this.#currentGroups(), this.#accessOverride !== null)
      const inbound = mode === null ? null : oneBotMessage(event, 20001)
      const input = mode === null
        ? null
        : groupMessageForCapture(event, new Map([[groupId, mode]]), inbound?.text ?? '', new Date().toISOString(),
          oneBotEventTimeIso((event as { time?: unknown }).time), this.#deps.groupIntake.partsText)
      const sink = this.#deps.ingestGroupMessage
      if (!input || !sink) {
        this.#rejectOutOfScope('group', event.sub_type, groupId === '' ? undefined : { kind: 'group', groupId })
        return
      }
      const target = { kind: 'group' as const, groupId }
      const accountRequired = this.#config.connectionProvider !== undefined
      const account = this.accessAccount()
      const accountEpoch = this.#accountEpoch
      const accessEpoch = this.accessEpochOf(target)
      await this.#runSerial(`group-intake:${input.externalRoomId}`, async () => {
        try {
          let voiceTranscript: string | undefined
          let voiceInstance: string | undefined
          const voice = this.#deps.groupVoiceInput
          const current = () => {
            if (!this.#isActive(generation) || !account || input.selfId !== account || this.accessAccount() !== account ||
                this.#accountEpoch !== accountEpoch || this.accessEpochOf(target) !== accessEpoch ||
                !this.#ensureConfigTrust(true) || this.accessEpochPersistFailed() || this.#pendingPeers.has(`group:${groupId}`) ||
                this.#effectiveBlocked().groups.has(groupId) || this.#revokedOverride?.groups.includes(groupId)) return false
            const selected = resolveGroupCaptureMode(this.#deps.groupIntake.policies(this.#config.groups), groupId,
              this.#currentGroups(), this.#accessOverride !== null)
            return typeof mode === 'object' && mode && typeof selected === 'object' && selected
              ? mode.policyHash === selected.policyHash : mode === selected
          }
          if (accountRequired && !current()) return
          if (voice && accountRequired && inbound?.media.some(item => item.type === 'record' && item.count === 1) && this.#voiceInstance(voice)) {
            try {
              if (current() && await voice.eligible(input, current)) {
                const transcript = await this.#transcribeVoice(event, account, current, voice)
                if (transcript && current() && await voice.eligible(input, current) && this.#voiceInstance(voice) === transcript.instance) {
                  voiceTranscript = transcript.text.slice(0, 1200)
                  voiceInstance = transcript.instance
                }
              }
            } catch { /* The original eligible group message retains its media label. */ }
          }
          const canCommit = () => current() && (!voiceInstance || this.#voiceInstance(voice) === voiceInstance)
          if (accountRequired && !canCommit()) return
          const result = await sink({ ...input, ...(voiceTranscript ? { voiceTranscript } : {}),
            ...(inbound ? { media: captureSegments(inbound) } : {}),
            ...(this.#config.connectionProvider ? { transportId: this.configuredTransportId() } : {}),
          }, accountRequired ? canCommit : () => this.#isActive(generation))
          if (result && this.#isActive(generation) && (!accountRequired || canCommit())) {
            if (result.retained && inbound && !result.replayed) this.#observeInbound(inbound, 'group-capture', voiceInstance)
            this.#deps.logger.info('[psyche][qq] 群消息采集完成', { retained:result.retained,replayed:result.replayed })
          }
        } catch (error) {
          if (this.#isActive(generation)) this.#deps.logger.warn('[psyche][qq] 群采集失败（未确认持久化）', { code:typeof (error as { code?: unknown })?.code === 'string' ? (error as {code:string}).code : 'GROUP_INTAKE_FAILED' })
        }
      }, generation)
      return
    }
    // P4-A 范围闸：只开放「已授权 QQ 好友私聊」。群聊、临时群聊（private+group）、
    // 未知类型都在 Claim/announce/ensureAgent 之前结束，且不发任何回复。
    if (kind !== 'private') {
      const eventUserId = event.user_id === undefined ? '' : String(event.user_id)
      const privateRef = eventUserId === '' ? undefined : { kind: 'private' as const, userId: eventUserId }
      this.#rejectOutOfScope(kind ?? 'unknown', event.sub_type, privateRef)
      return
    }
    // 身份声明统一走 `toIdentityClaim`：它会检查 private 的 sub_type——
    // 群临时会话（private + group）和 other 不生成 Claim，宁可不给记忆，
    // 也不能把「从群里发起」的临时会话退化成好友私聊权限。
    const claim = toIdentityClaim(event)
    if (claim === null) {
      const eventUserId = event.user_id === undefined ? '' : String(event.user_id)
      const privateRef = eventUserId === '' ? undefined : { kind: 'private' as const, userId: eventUserId }
      this.#rejectOutOfScope('private', event.sub_type, privateRef)
      return
    }
    if (claim.kind === 'personal') return
    // 准入闸：不在白名单（或白名单整份无效）时，只回固定拒绝文案，绝不建会话。
    if (!this.#isAllowed(claim.stableUserId)) {
      await this.#rejectUnauthorized(claim.stableUserId)
      return
    }
    // P4-B-3：准入之后的联系人策略。抑制只计数 + 限频日志，不 announce、不建会话、不回复。
    const contactDecision = decideQqContact(this.#contacts, claim.stableUserId, Date.now(), this.#contactLimiter)
    if (contactDecision.action === 'deny') {
      this.#contactSuppressed += 1
      this.#logContactSuppressed(claim.stableUserId, contactDecision.reason)
      return
    }
    const inbound = oneBotMessage(event, this.#config.maxText ?? 8000)
    const text = inbound.text
    if (text.trim().length === 0) return
    const target: QqBridgeTarget =
      claim.kind === 'private'
        ? { kind: 'private', userId: claim.stableUserId }
        : { kind: 'group', groupId: claim.externalRoomId }
    // UI-4 A 批：模型调用前的额度预检。已满就不生成回复——省掉一次注定被
    // 发送前护栏拦下的模型调用。只读：不写预占行，所以这里不会留下垃圾记录。
    const precheckLimits = this.#quotaLimitsOf(target)
    if (precheckLimits !== null) {
      const hit = this.#quotaPeek(target, precheckLimits)
      if (hit !== null) {
        this.#contactSuppressed += 1
        this.#logContactSuppressed(claim.stableUserId, `QUOTA_${hit.toUpperCase()}`)
        this.#diagnostics.record({
          direction: 'in',
          target,
          result: 'rate_limited',
          errorCode: `quota-precheck-${hit}`,
          textLength: text.length,
          media: inbound.media,
        })
        return
      }
    }
    // 第 209 轮：没有可信登录账号就**不新建会话**。旧 ID 形态（`qq-private-<对端>`
    // 或 `qq-group-<群号>`）只用于认出历史会话；拿它去建新会话等于让两个账号
    // 共用同一个 Agent 会话，跨账号历史就串了。宁可这一跳不发，也不猜身份。
    const trustedAccountId = qqTrustedAccountId(this.#selfId)
    if (trustedAccountId === '') {
      this.#diagnostics.record({
        direction: 'in',
        target,
        result: 'rejected',
        errorCode: 'account-unknown',
        textLength: text.length,
        media: inbound.media,
      })
      return
    }
    const access = this.accessProof(target)
    if (access === null || access.accountId !== trustedAccountId) return
    const stillAllowed = () => this.#isActive(generation) && sameQqAccessProof(this.accessProof(target), access)
    const sessionId = await this.#resolveSessionId(qqSessionIdFor(target, trustedAccountId))
    if (!stillAllowed()) return
    this.#sessions.set(sessionId, target)
    this.#diagnosticSessions.add(sessionId)
    // 12a：在准入这一刻固定授权代次，供这条消息的回复在发送前比对。
    // P0-A：快照跟着**这条入站消息**走（键是「会话 + `msg_qq_<平台 id>`」），不再按 peer 键存——
    // 同一对象后来的入站不能覆盖前一跳的代次与引用目标；不同会话出现同一 id 也不互相覆盖。
    const platformMessageId = event.message_id === undefined ? null : String(event.message_id)
    const inboundKey = this.#inboundKeyOf(sessionId, platformMessageId)
    if (inboundKey !== null) {
      this.#admissions.delete(inboundKey)
      this.#admissions.set(inboundKey, {
        accessEpoch: access.accessEpoch,
        quoteMessageId: platformMessageId,
        peerKey: this.#peerKeyOf(target),
        access,
        ...(this.#deps.voiceOutput && inbound.media.length === 0 && /^\/voice(?:\s|$)/iu.test(text.trimStart()) ? { preferVoice: true } : {}),
      })
      while (this.#admissions.size > 256) {
        const oldest = this.#admissions.keys().next().value
        if (oldest === undefined) break
        this.#admissions.delete(oldest)
      }
    }
    // 第二批：时段外不生成回复，但采集决定照旧——这条消息必须真的进记忆。
    // 位置刻意放在名单/联系人/代次检查之后、announce 与排队之前：规则不授予任何权力，
    // 也不该让被名单拒绝的对象因为规则而多出痕迹。
    const mayCapture = this.#deps.captureEnabled === true && this.#deps.ingestPrivateMessage !== undefined
    const captureWithoutReply = async (toolGuardMissing: boolean, capturedText: string, voiceInstance?: string) => {
      const current = () => stillAllowed() && (!voiceInstance || this.#voiceInstance() === voiceInstance)
      if (!current()) return
      const outcome = target.kind === 'private' && mayCapture && await this.#captureOutsideWindow(
        target.userId, platformMessageId, capturedText, oneBotEventTimeIso(event.time), captureSegments(inbound), current,
      )
      if (!current()) return
      const captured = Boolean(outcome)
      if (outcome === 'captured') this.#observeInbound(inbound, 'private-capture', voiceInstance)
      this.#diagnostics.record({
        direction: 'in',
        target,
        result: 'accepted',
        errorCode: toolGuardMissing ? 'qq-tool-guard-unavailable' : 'outside-reply-window',
        textLength: capturedText.length,
        media: inbound.media,
      })
      this.#deps.logger.info(
        toolGuardMissing ? '[psyche][qq] 工具守卫不可用，已暂停生成回复' :
          captured ? '[psyche][qq] 不在允许回复时段，已采集但不生成回复' : '[psyche][qq] 不在允许回复时段，只记录不生成回复',
        { sessionId, captured },
      )
    }
    const toolGuardMissing = this.#deps.toolGuardAvailable?.() === false
    if (toolGuardMissing || !this.#inReplyWindowFor(target)) {
      await this.#runSerial(sessionId, async () => {
        if (!stillAllowed()) return
        const captured = mayCapture ? await this.#privateVoiceText(event, text, access.accountId, stillAllowed) : { text }
        await captureWithoutReply(toolGuardMissing, captured.text, captured.voiceInstance)
      }, generation)
      return
    }
    try {
      this.#deps.adapter.announce(sessionId, claim)
    } catch (error) {
      this.#deps.logger.warn('[psyche][qq] 会话声明登记失败', { sessionId, error: String(error) })
      return
    }
    const host = this.#deps.host
    if (host.agents === undefined) {
      this.#deps.logger.error('[psyche][qq] 宿主没有 agents 服务，无法投递 QQ 消息')
      return
    }
    // 同一会话按接收顺序串行投递；不同会话并行。队列满时计数并拒绝（P4-C-0）。
    await this.#runSerial(sessionId, async () => {
      try {
        if (!stillAllowed()) return
        const canProcess = mayCapture || (this.#deps.toolGuardAvailable?.() !== false && this.#inReplyWindowFor(target))
        const { text: deliveredText, voiceInstance } = target.kind === 'private' && canProcess
          ? await this.#privateVoiceText(event, text, access.accountId, stillAllowed) : { text }
        if (!stillAllowed()) return
        const guardClosed = this.#deps.toolGuardAvailable?.() === false
        if (guardClosed || !this.#inReplyWindowFor(target)) { await captureWithoutReply(guardClosed, deliveredText, voiceInstance); return }
        const agent = await this.#ensureAgent(sessionId, target, generation, stillAllowed)
        if (!stillAllowed()) return
        // 等 Host 的 `agent/created` 绑定落定再投递：capture 发生在 DSH 处理消息时，
        // 如果绑定还没写入，Source 的 sender_contact_id 会是 null，私聊记忆变成
        // 「private → unknown」永远召不回（R6-3C 的 bug B）。
        await this.#waitBinding(sessionId, generation)
        if (!stillAllowed()) return
        const voiceExpired = voiceInstance !== undefined && this.#voiceInstance() !== voiceInstance
        const finalText = voiceExpired ? text : deliveredText
        const finalVoice = voiceExpired ? undefined : voiceInstance
        const guardUnavailable = this.#deps.toolGuardAvailable?.() === false
        if (guardUnavailable || !this.#inReplyWindowFor(target)) {
          await captureWithoutReply(guardUnavailable, finalText, finalVoice)
          return
        }
        // followup 接收单条消息：AgentLoop 的 send() 内部会把它包成一批
        // （`inbox.splice(target, Infinity, 0, [message])`）。若这里再传数组，
        // inbox 里会变成 `[[msg]]`，后续 `decision.messages` 的每一项不是消息
        // （`message.source` undefined），pre-step/step 会抛 `reading 'kind'`。
        agent.followup(
          qqUserMessage(
            this.#modelTextOf(target, finalText),
            event.message_id === undefined ? null : String(event.message_id),
            captureSegments(inbound),
            oneBotEventTimeIso(event.time),
          ),
        )
        this.#bindInbound(target, event.message_id === undefined ? null : String(event.message_id))
        this.#stats.delivered += 1
        if (stillAllowed()) this.#observeInbound(inbound, 'private-session', finalVoice)
        this.#diagnostics.record({
          direction: 'in',
          target,
          result: 'delivered',
          textLength: finalText.length,
          media: inbound.media,
        })
        this.#deps.logger.info('[psyche][qq] 已投递 QQ 消息', { sessionId, kind, textLength: finalText.length })
      } catch (error) {
        if (!stillAllowed()) return
        this.#deps.logger.error('[psyche][qq] 投递失败', { sessionId, error: String(error) })
        void this.#sendText(target, '这边暂时没能接上，稍后再发一次试试。')
      }
    }, generation)
  }

  /**
   * 决定这条消息投给哪个会话。
   *
   * 正常情况就是 `qq-private-<uid>` / `qq-group-<gid>`。但那个会话可能被归档过——归档的
   * 会话在 `agent/pre-step` 直接被 Host 拒，桥接只会看到投递成功然后永远等不到回复，
   * 表现就是「消息发了没反应」。宿主把归档集合缓存在内存里，改 `workspace.json` 不生效，
   * 只能调 `workspace/unarchiveSession`。恢复失败时按用户要求换新会话，而不是原地等待。
   *
   * 换过的映射按进程记住，后续消息复用同一个新会话，不会每条都新开一个。
   */
  async #resolveSessionId(base: string): Promise<string> {
    const forced = this.#sessionOverrides.get(base)
    if (forced !== undefined) return forced
    if (this.#deps.unarchiveSession === undefined) return base
    try {
      await this.#deps.unarchiveSession(base)
      return base
    } catch (error) {
      this.#sessionGeneration += 1
      const fresh = `${base}-n${this.#sessionGeneration}`
      this.#sessionOverrides.set(base, fresh)
      this.#deps.logger.warn('[psyche][qq] 旧会话恢复失败，改用新会话', {
        base,
        fresh,
        error: String(error),
      })
      return fresh
    }
  }

  /**
   * 把会话挂进「QQ 聊天」工作区（失败只记日志，不影响投递）。
   *
   * 对已经存在、但早期创建时没有工作区归属的会话也走这一遍——这是历史会话
   * 从「未分组」搬回去的唯一入口。
   */
  async #attachWorkspace(sessionId: string, generation: number): Promise<void> {
    const attach = this.#deps.ensureSessionWorkspace
    if (attach === undefined) return
    try {
      await attach(sessionId)
    } catch (error) {
      this.#deps.logger.warn('[psyche][qq] 挂进工作区失败', { sessionId, error: String(error) })
    }
    if (!this.#isActive(generation)) return
  }

  async #ensureAgent(sessionId: string, target: QqBridgeTarget, generation: number, isCurrent: () => boolean): Promise<{ followup(message: unknown): void }> {
    const existing = this.#deps.host.agents?.get(sessionId)
    if (existing !== undefined) {
      await this.#attachWorkspace(sessionId, generation)
      return existing
    }
    const selection = this.#effectiveModel()
    // reasoningEffort 目前进不了 AgentOptions（宿主类型里没有这个字段），
    // 所以这里只透传 provider/model；effort 存在覆盖层里，由控制中心标注「已请求未验证」。
    const agentOptions = { provider: selection.provider, model: selection.model }
    // 顺序很重要：resume 优先。磁盘上已有这个会话（上次宿主退出前创建过）时，
    // create 会抛 SessionAlreadyExistsError，而 resume 只是「恢复已有会话」。
    let resumeError: unknown
    try {
      const resumed = await this.#deps.host.agents!.resume({
        resumeSessionId: sessionId,
        agentOptions,
      })
      if (!this.#isActive(generation)) throw new Error('QQ bridge lifecycle ended')
      this.#deps.logger.info('[psyche][qq] 已恢复会话', { sessionId })
      await this.#attachWorkspace(sessionId, generation)
      return resumed.agent
    } catch (error) {
      if (!this.#isActive(generation)) throw error
      // 只有「宿主明确说这个会话不存在」才允许新建。resume 的忙、权限、
      // 选项不兼容这类错误如果也滑到 create，会在磁盘上多出一个半成品会话——
      // 它不在宿主的账目里，之后任何工作区操作都认不到它。
      if (!looksLikeMissingSession(error)) {
        this.#deps.logger.warn('[psyche][qq] 恢复会话失败且原因不是「不存在」，不新建会话', {
          sessionId,
          error: String(error),
        })
        throw error
      }
      resumeError = error
    }
    // 会话确实不存在。生产路径：按固定 id 走宿主正式创建路径（`workspace/create` +
    // `session/create`），会话从出生起就在宿主账目里，侧栏直接挂在「QQ 聊天」下。
    if (this.#deps.createSessionThroughControllers !== undefined) {
      return await this.#createThroughHost(sessionId, target, selection, resumeError, generation, isCurrent)
    }
    // GPT 第 1 轮第 1 条：生产路径不允许「悄悄回退 agents.create」——它造出来的会话
    // 不在宿主账目里。所以旧路径必须由调用方显式开一个独立入口（只有测试/一次性脚本会开）。
    if (this.#deps.allowLegacyAgentCreate !== true) {
      throw new Error(
        `不在宿主账目内创建会话 ${sessionId}：未注入 createSessionThroughControllers，`
        + '且没有显式允许旧版 agents.create 入口（测试/一次性脚本才该打开它）',
      )
    }
    // 会话不存在才新建。群聊的 target 只影响 id，不参与身份解析。
    // 注意：`meta.origin` 在 DSH session header 里只允许 "subagent"（或省略），
    // 传 `origin:'qq'` 会让 create 直接抛 `session header origin must be "subagent"`。
    // 来源标记由会话 id 前缀（qq-private-/qq-group-）表达，不写进 header。
    try {
      const created = await this.#deps.host.agents!.create({
        sessionId,
        agentOptions,
        // 让 QQ 会话落在独立工作区（DSH 按 session header 的 cwd 分组）：
        // 不传 cwd 会落到 sessions/_no-cwd，在「QQ 聊天」工作区里看不到。
        ...(this.#config.cwd === undefined || this.#config.cwd === ''
          ? {}
          : { meta: { cwd: this.#config.cwd } }),
      })
      if (!this.#isActive(generation)) throw new Error('QQ bridge lifecycle ended')
      this.#deps.logger.info('[psyche][qq] 已创建会话', { sessionId, target: target.kind })
      await this.#attachWorkspace(sessionId, generation)
      return created.agent
    } catch (createError) {
      if (!this.#isActive(generation)) throw createError
      // resume 失败但 create 报「已存在」：多半是 resume 需要的会话头/选项暂时不可用，
      // 再 resume 一次比把用户消息丢掉更合理；仍失败则把两个错误都带出去。
      this.#deps.logger.warn('[psyche][qq] 创建会话失败，回退 resume 重试', {
        sessionId,
        resumeError: String(resumeError),
        createError: String(createError),
      })
      const retried = await this.#deps.host.agents!.resume({
        resumeSessionId: sessionId,
        agentOptions,
      })
      if (!this.#isActive(generation)) throw new Error('QQ bridge lifecycle ended')
      this.#deps.logger.info('[psyche][qq] 已恢复会话（重试）', { sessionId })
      await this.#attachWorkspace(sessionId, generation)
      return retried.agent
    }
  }

  /**
   * 按固定 id 走宿主正式创建路径，再从 agents 服务取回刚建好的 Agent。
   *
   * 分支表（GPT 第 48–50 轮冻结）：新建报错、结果未知时**先按同一个 id 核对**有没有
   * 建出来；核对不到就停下报错，**不回退** `agents.create`——那会在宿主账目外留一个
   * 半成品会话，之后每条消息都投进「没有归属」的会话里，侧栏也永远显示未分组。
   */
  async #createThroughHost(
    sessionId: string,
    target: QqBridgeTarget,
    selection: { provider: string; model: string; reasoningEffort: string },
    resumeError: unknown,
    generation: number,
    isCurrent: () => boolean,
  ): Promise<{ followup(message: unknown): void }> {
    const create = this.#deps.createSessionThroughControllers!
    let createdId: string
    try {
      createdId = await create(sessionId, isCurrent)
    } catch (createError) {
      if (!this.#isActive(generation)) throw createError
      const raced = this.#deps.host.agents?.get(sessionId)
      if (raced !== undefined) {
        // 新建超时但会话其实已经落地：直接接着用，不重复创建。
        this.#deps.logger.warn('[psyche][qq] 新建会话报错但会话已经存在，直接继续', {
          sessionId,
          error: String(createError),
        })
        return raced
      }
      this.#deps.logger.error('[psyche][qq] 按指定 id 新建会话失败，需要人工核对', {
        sessionId,
        target: target.kind,
        resumeError: String(resumeError),
        createError: String(createError),
      })
      throw createError
    }
    if (!this.#isActive(generation)) throw new Error('QQ bridge lifecycle ended')
    if (createdId !== sessionId) {
      // `session/create` 只复用「没开始过回合」的命名空会话；否则它会另铸一个 id。
      // 那个会话不是 QQ 该投的地方，接着投等于把消息发丢，所以这里必须停。
      throw new Error(`宿主没有按指定 id 建会话（请求 ${sessionId}，返回 ${createdId}）`)
    }
    const agent = this.#deps.host.agents?.get(sessionId)
    if (agent === undefined) {
      throw new Error(`会话 ${sessionId} 已创建但 agents 服务里拿不到 Agent，暂不投递`)
    }
    this.#deps.logger.info('[psyche][qq] 已按指定 id 新建会话', { sessionId, target: target.kind })
    this.#applyModelSelection(sessionId, agent, selection)
    return agent
  }

  /**
   * 把 QQ 覆盖层里的 provider/model 补写进新建的 Agent。
   *
   * `session/create` 只接受 preset，不接受 agentOptions，走正式创建路径就丢了覆盖层
   * 指定的模型。`AgentModel.select` 往**这个会话**追加一条 `model/selection`，不会像
   * `session/selectModel` 那样把选择保存成宿主默认模型——后者会污染其他地方新建的会话。
   */
  #applyModelSelection(
    sessionId: string,
    agent: {
      model?: {
        current?(): { provider: string; model: string; reasoningEffort?: string } | undefined
        select?(selection: { provider: string; model: string; reasoningEffort?: string }): void
      }
    },
    selection: { provider: string; model: string; reasoningEffort: string },
  ): void {
    const model = agent.model
    if (model?.select === undefined) return
    const provider = selection.provider
    const name = selection.model
    // 没有覆盖层（或配置为空）时保持 preset 给的模型，不额外写选择事件。
    if (provider === '' || name === '') return
    try {
      const current = model.current?.()
      if (current !== undefined && current.provider === provider && current.model === name) return
      model.select({ provider, model: name })
      this.#deps.logger.info('[psyche][qq] 已把覆盖层模型写入新会话', { sessionId, provider, model: name })
    } catch (error) {
      // 写不进去只影响模型选择，不该把已经建好的会话和这条消息一起丢掉。
      this.#deps.logger.warn('[psyche][qq] 写入覆盖层模型失败，按预设模型继续', {
        sessionId,
        error: String(error),
      })
    }
  }

  /**
   * 等 Host 的 `agent/created` 绑定落定（最多约 1 秒）。
   *
   * DSH 的 agent 创建与 `agent/created` 监听器之间是异步派发；如果消息在绑定写入
   * `RuntimeInputStore` 之前就进入 Capture，Source 的 `sender_contact_id` 会是 null，
   * 私聊来源域就变成 unknown、记忆永远召不回。这里只等待、不代替 Host 绑定。
   */
  async #waitBinding(sessionId: string, generation: number): Promise<void> {
    const check = this.#deps.isSessionBound
    if (check === undefined) return
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (!this.#isActive(generation)) return
      if (check(sessionId)) return
      await new Promise((resolve) => {
        setTimeout(resolve, 25)
      })
    }
    if (this.#isActive(generation)) this.#deps.logger.warn('[psyche][qq] 会话绑定等待超时，按未绑定继续', { sessionId })
  }

  /**
   * 一轮的执行边界：`turn/start` 开窗，`turn/end` 关窗；`user/message` 把入站绑进窗；
   * `assistant/message` 带着 `turn`，用 `(sessionId, turn)` 取回该轮的准入快照。
   *
   * 实测（`docs/audit/v2963-p0a-host-probe.md`）：`user/message` 的 `data` 就是 UserMessage
   * 本身，**没有 `turn`**；`turn` 只在 `turn/start`、`assistant/message`、`turn/end` 上。
   * 同一轮里还会出现 `source.kind === 'runtime-context'` 的第二条 `user/message`（宿主注入），
   * 所以只认「id 命中准入表」的那条，别按「窗内第一条 user/message」配对。
   */
  #onTurnStart(sessionId: string, turn: number): void {
    const open = this.#openTurns.get(sessionId) ?? new Set<number>()
    open.add(turn)
    this.#openTurns.set(sessionId, open)
  }

  #onTurnEnd(sessionId: string, turn: number): void {
    const open = this.#openTurns.get(sessionId)
    if (open !== undefined) {
      open.delete(turn)
      if (open.size === 0) this.#openTurns.delete(sessionId)
    }
    this.#turnInbounds.delete(`${sessionId}#${turn}`)
    // 轮次结束就丢掉绑定时扣下的那份快照：它只对这一轮有效。
    this.#turnAdmissions.delete(`${sessionId}#${turn}`)
    this.#ambiguousTurns.delete(`${sessionId}#${turn}`)
  }

  /**
   * 把该会话当前所有开放轮次标成「归属不明」。
   *
   * 用在两种情形：多个 turn 同时开放时来了已准入入站（不知道属于哪一轮），
   * 以及同一轮里挤进两条不同的已准入入站。标记后这些轮次的回复一律零发送——
   * 宁可少发一条，也不能让旧轮凭旧绑定带错代次发出去。
   */
  #markOpenTurnsAmbiguous(sessionId: string): void {
    const open = this.#openTurns.get(sessionId)
    if (open === undefined) return
    for (const turn of open) {
      const key = `${sessionId}#${turn}`
      this.#ambiguousTurns.add(key)
      // 已作废的轮次不再保留快照：即使后续判定路径被改动，也拿不到这份证据。
      this.#turnAdmissions.delete(key)
    }
  }

  #onUserMessage(sessionId: string, inboundId: string | null, sourceKind: string | null): void {
    // 只认 QQ 入站本身（`source.kind === 'user'`）。宿主注入的 runtime-context 即使带着
    // 一条已准入的 id，也不能当作绑定对象，更不能制造「归属不明」。
    if (sourceKind !== 'user') return
    if (inboundId === null) return
    const admission = this.#admissions.get(`${sessionId}\u0000${inboundId}`)
    if (admission === undefined) return
    // 绑定时核对 peer：准入快照必须属于这个会话对应的那个对象。绑定必须**同时**满足
    // 「目标还在」和「peerKey 一致」；缺一样都说明快照表与会话已经错位（键冲突、会话被
    // 复用、重连后 #sessions 被清空），这时绑定谁都是猜，整个会话的开放轮次一律作废。
    const target = this.#sessions.get(sessionId)
    if (target === undefined || admission.peerKey !== this.#peerKeyOf(target)) {
      this.#deps.logger.warn('[psyche][qq] 准入快照找不到对应会话或 peer 对不上，失败关闭', {
        sessionId,
        expected: target === undefined ? null : this.#peerKeyOf(target),
        actual: admission.peerKey,
      })
      this.#markOpenTurnsAmbiguous(sessionId)
      return
    }
    const open = this.#openTurns.get(sessionId)
    if (open === undefined || open.size === 0) return
    // 同时开着多个轮次：不按「最近」推断归属（第 40 轮裁定）。这些轮次都可能被误配，
    // 全部标为归属不明，而不是只丢掉这一条消息、让旧轮凭旧绑定继续发。
    if (open.size !== 1) {
      this.#markOpenTurnsAmbiguous(sessionId)
      return
    }
    const turn = open.values().next().value
    if (turn === undefined) return
    const key = `${sessionId}#${turn}`
    const bound = this.#turnInbounds.get(key)
    if (bound === undefined) {
      this.#turnInbounds.set(key, new Set([inboundId]))
      // 绑定成功时**把快照固定在这一轮**，不是出站时再回表查。
      // 否则同一个键（同会话同 id）后来被重新写入新快照，旧回复就会拿到新代次。
      this.#turnAdmissions.set(key, admission)
      return
    }
    // 同一条重复出现按幂等处理；两条不同的已准入 id 挤进同一轮 = 归属不明。
    if (bound.has(inboundId)) return
    bound.add(inboundId)
    this.#turnAdmissions.delete(key)
    this.#ambiguousTurns.add(key)
  }

  /** 取该轮绑定时固定的准入快照；未绑定、多条绑定（归属不明）、被标成归属不明都返回 null。 */
  #admissionForTurn(sessionId: string, turn: number): QqAdmission | null {
    const key = `${sessionId}#${turn}`
    if (this.#ambiguousTurns.has(key)) return null
    const bound = this.#turnInbounds.get(key)
    if (bound === undefined || bound.size !== 1) return null
    return this.#turnAdmissions.get(key) ?? null
  }

  #listenAgentReplies(): void {
    const generation = this.#generation
    const host = this.#deps.host
    if (typeof host.on !== 'function') return
    const off = host.on('session/event', (session: { id?: string }, event: { type?: string; data?: unknown; seq?: unknown }) => {
      if (!this.#isActive(generation)) return
      const sessionId = typeof session?.id === 'string' ? session.id : ''
      const data = event.data as
        | {
            turn?: unknown
            message?: { id?: unknown; content?: unknown; interrupted?: unknown; source?: { kind?: unknown } }
            id?: unknown
            source?: { kind?: unknown }
          }
        | undefined
      const turn = typeof data?.turn === 'number' ? data.turn : null
      if (event.type === 'turn/start') {
        if (sessionId !== '' && turn !== null) this.#onTurnStart(sessionId, turn)
        return
      }
      if (event.type === 'user/message') {
        const id = typeof data?.id === 'string' ? data.id : typeof data?.message?.id === 'string' ? data.message.id : null
        const kind = typeof data?.source?.kind === 'string'
          ? data.source.kind
          : typeof data?.message?.source?.kind === 'string'
            ? data.message.source.kind
            : null
        if (sessionId !== '') this.#onUserMessage(sessionId, id, kind)
        return
      }
      if (event.type === 'turn/end') {
        if (sessionId !== '' && turn !== null) this.#onTurnEnd(sessionId, turn)
        return
      }
      if (event.type !== 'assistant/message') return
      const target = this.#sessions.get(sessionId)
      if (target === undefined) return
      if (this.#deps.toolGuardAvailable?.() === false) return
      const text = messageText(data?.message)
      if (text === null || text.trim().length === 0) return
      if (isPurePsycheToolMarkup(text)) {
        // R8：模型偶发把工具调用写成正文；纯标记不能当回复发出去，也不能静默改写。
        this.#deps.logger.warn('[psyche][qq] 助手回复只有工具标记，已丢弃', { sessionId })
        return
      }
      // P0-A：拿不到这一轮的准入快照就不发。宁可少发一条，也不把「旧生成的回复」
      // 配上「新准入的代次」送出门——那正是这条缺陷要挡的东西。
      const admission = turn === null ? null : this.#admissionForTurn(sessionId, turn)
      if (admission === null) {
        if (!this.#diagnosticSessions.has(sessionId)) return
        this.#deps.logger.warn('[psyche][qq] 回复找不到对应入站的准入快照，失败关闭', {
          sessionId,
          turn,
        })
        this.#diagnostics.record({
          direction: 'out',
          target,
          result: 'failed',
          errorCode: 'unresolved-inbound',
          textLength: text.length,
        })
        return
      }
      if (admission.access.accountEpoch !== this.#accountEpoch || admission.access.accountId !== this.accessAccount()) return
      const preferVoice = target.kind === 'private' && admission.preferVoice === true
      if (preferVoice && !qqReplyOutboxGate(event).ok) return
      // P4-B-4-2b：开启 Outbox 时私聊回复只入队；群回复保持原路径（群回复本身默认关闭）。
      if (this.#replyOutboxEnabled && target.kind === 'private') {
        const gate = qqReplyOutboxGate(event)
        if (!gate.ok) {
          this.#deps.logger.warn('[psyche][qq] 助手回复不满足 Outbox 入队条件，已丢弃', {
            sessionId,
            reason: gate.reason,
          })
          return
        }
        // 第二批：入队前先按当前时段筛一遍，别让一条注定发不出去的回复占着队列。
        // 真正发送前 worker 还会用同一函数再查一次（配置可能在排队期间变化）。
        if (!this.#inReplyWindowFor(target)) {
          this.#deps.logger.info('[psyche][qq] 回复生成后已超出允许时段，不入队', { sessionId })
          this.#diagnostics.record({
            direction: 'out',
            target,
            result: 'failed',
            errorCode: 'outside-reply-window',
            textLength: text.length,
          })
          return
        }
        const store = this.#replyOutboxStore
        if (store === null) {
          this.#deps.logger.error('[psyche][qq] replyOutbox 已开启但 Store 未挂载，助手回复失败关闭')
          return
        }
        void (async () => {
          const contactId = this.#resolveContactId === null ? null : await this.#resolveContactId(target.userId)
          if (this.#deps.toolGuardAvailable?.() === false || !sameQqAccessProof(this.accessProof(target), admission.access)) return
          if (contactId === null) {
            this.#deps.logger.warn('[psyche][qq] 助手回复入队失败：联系人未解析（不退回直发）', { sessionId })
            return
          }
          store.enqueue({
            personaId: 'main',
            contactId,
            stableUserId: target.userId,
            sessionId,
            sessionSeq: gate.seq,
            transportId: this.#transport?.id ?? '',
            payloadText: text,
            quoteMessageId: admission.quoteMessageId,
            ...(preferVoice ? { preferVoice: true } : {}),
            // 12a：代次必须取「这条消息被准入时」的快照，不是现在这一刻的值。
            // 生成期间被撤销又重加之后，当前代次已经涨过一轮；此刻再取会把旧回复
            // 认成新代次的产物，检查形同虚设。
            accessEpoch: admission.accessEpoch,
          })
        })().catch((error: unknown) => {
          this.#deps.logger.warn('[psyche][qq] 助手回复入队失败（不退回直发）', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
        })
        return
      }
      // P4-C-0：助手回复优先走已挂载的 Transport（与准入解耦）；未挂载时保持原路径。
      // 第二批：Transport 这条路不经过 `#sendText`，投递前同样要按当前时段复核一次。
      if (this.#transport !== null) {
        if (!this.#inReplyWindowFor(target)) {
          this.#deps.logger.info('[psyche][qq] 回复生成后已超出允许时段，不再发送', { sessionId })
          this.#diagnostics.record({
            direction: 'out',
            target,
            result: 'failed',
            errorCode: 'outside-reply-window',
            textLength: text.length,
          })
          return
        }
        void this.#transport.send(this.#transportTarget(target), {
          text,
          replyToMessageId: admission.quoteMessageId,
          ...(preferVoice ? { preferVoice: true } : {}),
        }, this.#config.connectionProvider === undefined ? undefined : {
          isActive: () => this.#isActive(generation) && sameQqAccessProof(this.accessProof(target), admission.access),
        }).then((result) => {
          if (!this.#isActive(generation)) return
          if (result.outcome === 'accepted') return
          this.#deps.logger.warn('[psyche][qq] 助手回复经 Transport 发送未成功', {
            outcome: result.outcome,
            errorCode: result.errorCode ?? '',
          })
        })
        return
      }
      void this.sendReplyText(target, text, admission.quoteMessageId, {
        accessEpoch: admission.accessEpoch,
        ...(preferVoice ? { preferVoice: true, isActive: () => this.#isActive(generation) && sameQqAccessProof(this.accessProof(target), admission.access) } : {}),
      })
    })
    if (typeof off === 'function') this.#listeners.push(off)
  }

  /**
   * UI-4：额度对象键 = 登录账号 + 私聊/群聊 + 对象稳定 ID。
   *
   * 群取群号（同群不同发言者共用一份额度），私聊取对端稳定号。
   */
  #quotaTargetOf(target: QqBridgeTarget): QqQuotaTarget {
    const accountId = this.#selfId === null || this.#selfId === '' ? 'self' : this.#selfId
    return target.kind === 'private'
      ? { accountId, scope: 'private', objectId: target.userId }
      : { accountId, scope: 'group', objectId: target.groupId }
  }

  /**
   * 这个对象当前的额度上限（只看配置，不看账本是否可用）。
   *
   * 继承与独立配置都决定**有效阈值**：磁盘 `qq.contacts[].maxPerHour` 与覆盖层
   * 的 `contactLimits` 在 `#contacts` 索引里已经合成同一份，所以两者都走持久账本
   * （第 187 轮第 1 条边界：不接受「继承值只走进程内限流」）。
   *
   * B 批第 193 轮（A 方案）：群也走同一套账本，上限来自覆盖层 `group:<群号>`，
   * 计量键是「登录账号 + group + 群号」——同群不同成员共用一份额度（QL2）。
   * 分钟/每日两档仍在 C 批开放。
   */
  #quotaLimitsOf(target: QqBridgeTarget): QqQuotaLimits | null {
    const key =
      target.kind === 'group' ? `group:${target.groupId}` : `private:${target.userId}`
    const override = this.#quotaOverrides[key]
    // 不限：三档都不设上限。返回 null 让调用方跳过账本（不建行、不消耗额度）。
    if (override?.mode === 'unlimited') return null
    const maxPerHour =
      target.kind === 'group'
        ? this.#groupLimits[key]
        : contactLimitsInEffect(this.#contacts)[key]
    const hourLimit = typeof maxPerHour === 'number' ? maxPerHour : null
    const minuteLimit =
      override?.mode === 'limited' && typeof override.maxPerMinute === 'number'
        ? override.maxPerMinute
        : typeof this.#quotaDefaults.maxPerMinute === 'number'
          ? this.#quotaDefaults.maxPerMinute
          : null
    const dayLimit =
      override?.mode === 'limited' && typeof override.maxPerDay === 'number'
        ? override.maxPerDay
        : typeof this.#quotaDefaults.maxPerDay === 'number'
          ? this.#quotaDefaults.maxPerDay
          : null
    // 三档都没有上限时不进账本；只要有一档有值，就必须记这一笔（第 213 轮最大风险）。
    if (hourLimit === null && minuteLimit === null && dayLimit === null) return null
    // 分钟/每日必须走 `quota` 字段：`resolveQqQuotaLimits` 只从那里读这两档，
    // 传成顶层参数会被静默忽略（本轮实测踩到：页面设了分钟上限，发送仍不受限）。
    return resolveQqQuotaLimits({
      ...(hourLimit === null ? {} : { maxPerHour: hourLimit }),
      quota:
        minuteLimit === null && dayLimit === null
          ? null
          : {
              mode: 'limited',
              ...(minuteLimit === null ? {} : { maxPerMinute: minuteLimit }),
              ...(dayLimit === null ? {} : { maxPerDay: dayLimit }),
            },
    })
  }

  /**
   * 第 189 轮：Outbox Worker 的额度闸门——与直发共用同一套 `reserve → dispatch`。
   *
   * 投递身份优先取队列行自带的入站 `quoteMessageId`（同一条入站消息重试得到同一个键），
   * 队列行还没拿到入站身份时直接拒绝发送：排队的回复也不能绕过「必须能绑定投递身份」。
   * 返回空 token 表示「这条对象没有额度约束」，Worker 照常发送、结算时忽略。
   */
  #outboxQuotaAcquire(row: QqReplyOutboxRow): QqReplyQuotaAcquire {
    const ledger = this.#quota
    const limits = this.#quotaLimitsOf({ kind: 'private', userId: row.stableUserId })
    if (ledger === null || limits === null) return { ok: true, token: '' }
    const inReplyTo = typeof row.quoteMessageId === 'string' ? row.quoteMessageId.trim() : ''
    // B 批：提醒没有入站 message_id，但队列行上有稳定的提醒身份——
    // 用它当投递键的「回复对象」，同一笔提醒重试拿到的仍是同一个键。
    const reminderId = typeof row.reminderId === 'string' ? row.reminderId.trim() : ''
    const identity = inReplyTo !== ''
      ? { inReplyTo, purpose: 'reply' as const }
      : reminderId !== ''
        ? { inReplyTo: `reminder:${reminderId}`, purpose: 'reminder' as const }
        : null
    if (identity === null) return { ok: false, reason: 'delivery-identity-missing' }
    const target: QqBridgeTarget = { kind: 'private', userId: row.stableUserId }
    const deliveryKey = qqReplyDeliveryKey({
      accountId: this.#selfId === null || this.#selfId === '' ? 'self' : this.#selfId,
      kind: 'private',
      peerId: row.stableUserId,
      inReplyTo: identity.inReplyTo,
      purpose: identity.purpose,
      segment: 0,
    })
    const reserved = ledger.reserve({
      target: this.#quotaTargetOf(target),
      deliveryKey,
      limits,
    })
    if (!reserved.ok) return { ok: false, reason: `quota-${reserved.period}` }
    if (reserved.reused && reserved.state !== 'reserved') {
      return { ok: false, reason: 'delivery-duplicate' }
    }
    // 幂等命中且原行仍是 reserved：这一轮的凭据已经被别的领取者拿走了。
    // 重复 reserve 不能把别人的凭据递出来，否则同键重放会拿到第二张许可。
    if (reserved.claimToken === null) return { ok: false, reason: 'delivery-duplicate' }
    const dispatched = ledger.dispatch(reserved.reservationId, { limits, claimToken: reserved.claimToken })
    if (!dispatched.granted) {
      // 没拿到派发许可：把刚写下的预占还回去，别让它白占一个名额到 TTL 到期。
      ledger.abandon(reserved.reservationId, `dispatch-${dispatched.reason}`, reserved.claimToken)
      return {
        ok: false,
        reason: dispatched.reason === 'window-closed' ? 'window-closed' : 'quota-exceeded',
      }
    }
    return { ok: true, token: reserved.reservationId }
  }

  /**
   * B 批：提醒行因额度不足没拿到许可时，算一个「下次还能试」的时刻放回队列。
   *
   * 两件事必须合起来算，不能各写各的：
   * - 额度：按**当前有效上限**算出每个受限周期最早腾出名额的时刻（上限被调小时要等多条退出）；
   * - 回复时段：以**额度可用那一刻**为起点问 `nextPrivateSendAt`，不是从现在问。
   *
   * 为什么起点必须是额度时刻（第 193 轮）：允许时段 18:00–23:00、现在 22:50、额度 23:10 才腾出，
   * 如果从「现在」求窗口会得到 22:50 所属窗口（< 23:10 被 max 吞掉），算出的时刻落在窗外；
   * 从 23:10 求才会得到次日 18:00。取两者里**最晚**的那个写进 `retry_at`。
   *
   * 普通对话行不延后（`deferForQuota` 只碰提醒行），这里也只对 `quota-<period>` 生效：
   * 同键重复、缺投递身份、回复时段关闭都不是「等一会儿就有名额」，不该排下次。
   */
  #outboxQuotaDefer(store: QqReplyQueuePort, row: QqReplyOutboxRow, reason: string): string | null {
    if (!/^quota-(minute|hour|day)$/.test(reason)) return null
    const ledger = this.#quota
    if (ledger === null) return null
    const target: QqBridgeTarget = { kind: 'private', userId: row.stableUserId }
    const limits = this.#quotaLimitsOf(target)
    if (limits === null) return null
    const quotaTarget = this.#quotaTargetOf(target)
    const periods: ReadonlyArray<[QqQuotaPeriod, number | null]> = [
      ['minute', limits.maxPerMinute],
      ['hour', limits.maxPerHour],
      ['day', limits.maxPerDay],
    ]
    let until = 0
    for (const [period, limit] of periods) {
      if (limit === null) continue
      until = Math.max(until, ledger.nextAvailableAt(quotaTarget, period, limit))
    }
    const nextWindow = this.nextPrivateSendAt(row.stableUserId, new Date(until === 0 ? this.#clock() : until))
    if (nextWindow instanceof Date) until = Math.max(until, nextWindow.getTime())
    if (until === 0) return null
    return store.deferForQuota(row.replyId, new Date(until).toISOString())
  }

  /** Outbox 发送结束后把结果结算回账本；没有 token（无额度约束）就什么也不做。 */
  #outboxQuotaSettle(token: string, result: ChatSendResult): void {
    if (token === '') return
    const ledger = this.#quota
    if (ledger === null) return
    // 第 190 轮第 2 条：只有「能证明没发出去」的结果才归还额度。
    // 发送之后无法确定的异常（超时、断连、抛错）一律归 unknown——宁可少发，不许退额重发。
    const sentOk = result.outcome === 'accepted'
    const provablyUnsent = result.outcome !== 'unknown'
      && PRE_SEND_FAILURE_CODES.has(String(result.errorCode ?? ''))
    const outcome = sentOk ? 'sent' : provablyUnsent ? 'released' : 'unknown'
    ledger.settle(token, outcome, sentOk ? 'send-ok' : (result.errorCode ?? 'send-failed'))
  }

  /**
   * 模型调用前的只读预检：已满就直接不生成回复。
   *
   * 只读——不写预占行，因此这一跳不会因为「预检过了但没发」留下垃圾记录。
   */
  #quotaPeek(target: QqBridgeTarget, limits: QqQuotaLimits): QqQuotaPeriod | null {
    const ledger = this.#quota
    if (ledger === null) return null
    const quotaTarget = this.#quotaTargetOf(target)
    const periods: ReadonlyArray<[QqQuotaPeriod, number | null]> = [
      ['minute', limits.maxPerMinute],
      ['hour', limits.maxPerHour],
      ['day', limits.maxPerDay],
    ]
    for (const [period, limit] of periods) {
      if (limit === null) continue
      if (ledger.used(quotaTarget, period) >= limit) return period
    }
    return null
  }

  #recordOutbound(
    target: QqBridgeTarget,
    text: string,
    result: { ok: boolean; error?: string; quote?: 'applied' | 'omitted-unbound' | 'omitted-unsupported' },
  ): void {
    const unknown = isUnknownQqSendError(result.error)
    this.#diagnostics.record({
      direction: 'out',
      target,
      result: result.ok ? 'accepted' : unknown ? 'unknown' : 'failed',
      ...(result.ok ? {} : { errorCode: result.error ?? 'other' }),
      ...(result.quote === undefined ? {} : { quote: result.quote }),
      textLength: text.length,
    })
  }

  /**
   * 发一条文本；等待后端回执（超时标 unknown，不自动重发）。
   *
   * 12a：真正发出去之前**再查一次授权**。准入时查过，但一条回复可能等模型生成
   * 几十秒，这段时间里对端可能已被撤销。`accessEpoch` 是调用方在开工时记下的
   * 代次；给了就必须与当前一致，否则整条丢弃——这一条挡的是「撤销后又加回来」。
   */
  async #sendVoicePreferred(target: QqBridgeTarget & { kind: 'private' }, text: string, quoteId: string | null, deliveryKey: string,
    options: { isActive?: () => boolean; accessEpoch?: number }) {
    if (this.#voicePreparing.has(deliveryKey)) return { ok: false, error: 'delivery-duplicate' }
    this.#voicePreparing.add(deliveryKey)
    try { return await this.#prepareVoiceAndSend(target, text, quoteId, deliveryKey, options) }
    finally { this.#voicePreparing.delete(deliveryKey) }
  }

  async #prepareVoiceAndSend(target: QqBridgeTarget & { kind: 'private' }, text: string, quoteId: string | null, deliveryKey: string,
    options: { isActive?: () => boolean; accessEpoch?: number }) {
    const access = this.accessProof(target)
    const socket = this.#socket
    const stillAllowed = () => this.#socket === socket && access !== null &&
      sameQqAccessProof(this.accessProof(target), access) && options.isActive?.() === true
    if (!socket || !access || !stillAllowed() || (options.accessEpoch !== undefined && access.accessEpoch !== options.accessEpoch)) {
      return { ok: false, error: 'inactive-before-send' }
    }
    const spoken = text.trim()
    const voice = this.#deps.voiceOutput
    const instance = this.#voiceOutputInstance()
    let audio: string | undefined
    if (voice && instance && !this.#voiceSendWork && [...spoken].length <= 160 &&
        !/[\r\n`\\<>]|https?:\/\/|\[CQ:/iu.test(spoken) && this.#inReplyWindowFor(target)) {
      const work = new AbortController()
      this.#voiceSendWork = work
      const signal = AbortSignal.any([work.signal, AbortSignal.timeout(18_000)])
      const current = () => stillAllowed() && this.#inReplyWindowFor(target) && this.#voiceOutputInstance() === instance
      const watch = setInterval(() => {
        try { if (!current()) work.abort() } catch { work.abort() }
      }, 500)
      watch.unref()
      try {
        const echo = `qq-media-${this.#echoPrefix}-${++this.#echo}`
        const supported = await this.#voiceRpc.canSend(socket, echo, access.accountId, signal)
        if (!signal.aborted && current()) {
          if (supported === false) {
            this.#voiceCapabilityEpoch++
            this.#voiceSendObservation = instance
            this.#observeCapability('voice', 'voice-denied')
          } else if (supported) {
            if (this.#observedCapabilities.get('voice')?.evidence === 'voice-denied') {
              this.#observedCapabilities.delete('voice')
              this.#voiceSendObservation = null
            }
            audio = await prepareQqRecord(voice, instance, spoken, signal, current)
          }
        }
      } catch { /* Text is still eligible before any message is dispatched. */ }
      finally {
        clearInterval(watch)
        if (this.#voiceSendWork === work) this.#voiceSendWork = null
      }
    }
    if (!stillAllowed()) return { ok: false, error: 'inactive-before-send' }
    const voiceInstance = audio ? instance : null
    const active = () => stillAllowed() && (voiceInstance === null || this.#voiceOutputInstance() === voiceInstance)
    return this.#sendText(target, text, audio !== undefined, active, quoteId, options.accessEpoch, false, undefined, { deliveryKey, ...(audio ? { audio } : {}) })
  }

  #sendText(
    target: QqBridgeTarget,
    text: string,
    strictAck = false,
    active?: () => boolean,
    replyToMessageId?: string | null,
    accessEpoch?: number,
    skipAccessGuard = false,
    /**
     * UI-4：可选的上游稳定投递身份（如 Outbox 行 id）。
     *
     * 给了就用它 + 段号做投递键，重试与重启都找回同一行；没给的话由账本持久化
     * 递增一个本地投递号（跨重启单调），不会与旧行撞键。
     */
    deliveryId?: string,
    preferred?: { deliveryKey: string; audio?: string },
  ): Promise<{ ok: boolean; messageId?: string; error?: string; quote?: 'applied' | 'omitted-unbound' | 'omitted-unsupported' }> {
    if (this.#stopped || !this.#businessAllowed()) {
      const result = { ok: false, error: this.#stopped ? 'bridge-stopped' : 'business-blocked' }
      this.#recordOutbound(target, text, result)
      return Promise.resolve(result)
    }
    // 第 57 轮 P1-D：覆盖层不可信时不发任何 QQ 消息（含群、含拒绝文案以外的所有出站）。
    // 第 20/21 轮：发送是最后一道放行决策，强制校验一次——文件在这一秒内被改坏也要拦住。
    if (!this.#ensureConfigTrust(true)) {
      this.#stats.sendErrors += 1
      const result = { ok: false as const, error: 'config-corrupt' }
      this.#recordOutbound(target, text, result)
      return Promise.resolve(result)
    }
    const peerKey = target.kind === 'private' ? `private:${target.userId}` : `group:${target.groupId}`
    // 迁移 37：这个对象上一次授权变更没走完，名单与代次可能来自两个时刻——
    // 无法判断手里这条回复还算不算合法，直接停下（等人重新授权一次）。
    if (this.#epochReadFailed || this.#epochPersistFailed || (!skipAccessGuard && this.#pendingPeers.has(peerKey))) {
      this.#stats.sendErrors += 1
      const result = { ok: false as const, error: 'access-pending' }
      this.#recordOutbound(target, text, result)
      return Promise.resolve(result)
    }
    // 只对「从入站消息长出来的回复」和「显式带代次的主动任务」做授权复核。
    // 审批通过后的主动派发走它自己的授权链路，不在这一层二次拦——否则会把
    // 一条已经审批过的消息永久卡死在这里。
    // P0-A：这里不再读「peer 最近一次准入」——代次必须由调用方从那条入站的快照里带进来。
    if (!skipAccessGuard && accessEpoch !== undefined) {
      if (target.kind === 'private' && !this.#isAllowed(target.userId)) {
        this.#stats.sendErrors += 1
        const result = { ok: false as const, error: 'access-revoked' }
        this.#recordOutbound(target, text, result)
        return Promise.resolve(result)
      }
      if (accessEpoch !== this.accessEpochOf(target)) {
        this.#stats.sendErrors += 1
        const result = { ok: false as const, error: 'access-superseded' }
        this.#recordOutbound(target, text, result)
        return Promise.resolve(result)
      }
    }
    // 第二批：贴近底层发送前用「当前时刻 + 最新配置」再判一次时段。
    // 一条回复可能等模型生成几十秒，期间可能已跨出允许时段；这里拦的是这个。
    if (!skipAccessGuard && !this.#inReplyWindowFor(target)) {
      this.#stats.sendErrors += 1
      const result = { ok: false as const, error: 'outside-reply-window' }
      this.#recordOutbound(target, text, result)
      return Promise.resolve(result)
    }
    const socket = this.#socket
    if (socket === null || ((this.#provider.requiresLoginRpc || this.#config.connectionProvider !== undefined) &&
        this.capabilities()[target.kind === 'private' ? 'privateSend' : 'groupSend'].effective !== 'available')) {
      this.#stats.sendErrors += 1
      const result = { ok: false, error: 'not-connected' }
      this.#recordOutbound(target, text, result)
      return Promise.resolve(result)
    }
    const isolated = this.#isolatedSend()
    if (this.#pending.size + this.#oneShotSends.size >= 32) {
      const result = { ok: false, error: 'provider-busy' }
      this.#recordOutbound(target, text, result)
      return Promise.resolve(result)
    }
    // UI-4 A 批：真正发送前的原子预占 + 派发许可。
    // 顺序是「预占 → 提交 → 取许可」，两条语句各自一个事务；只有 `dispatch`
    // 的条件更新提交成功（changes()=1）才算拿到这一次外发的许可。
    const quotaLimits = this.#quotaLimitsOf(target) ?? (preferred ? { maxPerMinute: null, maxPerHour: null, maxPerDay: null } : null)
    let quotaReservation: string | null = null
    if (quotaLimits !== null) {
      const ledger = this.#quota
      if (ledger === null) {
        // 有额度约束却没账本：明确停下并给出原因，不静默退回进程内限流。
        this.#diagnostics.record({
          direction: 'out',
          target,
          result: 'failed',
          errorCode: 'quota-unavailable',
          textLength: text.length,
        })
        this.#deps.logger.warn('[psyche][qq] 额度账本不可用，受额度约束的发送已停止', { peer: peerKey })
        this.#recordOutbound(target, text, { ok: false, error: 'quota-unavailable' })
        return Promise.resolve({ ok: false, error: 'quota-unavailable' })
      }
      const quotaTarget = this.#quotaTargetOf(target)
      // 投递键：账号 + 私聊/群聊 + 对象稳定 ID + 稳定逻辑投递号 + 段号（A 批固定 s0）。
      const deliveryKey = preferred?.deliveryKey ?? `${quotaTarget.accountId}|${quotaTarget.scope}|${quotaTarget.objectId}|d${deliveryId || ledger.nextDeliveryId()}|s0`
      const reserved = ledger.reserve({ target: quotaTarget, deliveryKey, limits: quotaLimits, purpose: 'reply' })
      if (!reserved.ok) {
        this.#diagnostics.record({
          direction: 'out',
          target,
          result: 'rate_limited',
          errorCode: `quota-presend-${reserved.period}`,
          textLength: text.length,
        })
        this.#deps.logger.info('[psyche][qq] 发送前额度已满，本条不发送', { period: reserved.period })
        return Promise.resolve({ ok: false, error: 'quota-exceeded' })
      }
      // 同一投递键重入：只有仍处于 reserved 才可能继续派发；其余状态说明这条已经发过
      // （sent/unknown）或已经放弃（released/expired），一律不再外发。
      if (reserved.reused && reserved.state !== 'reserved') {
        this.#diagnostics.record({
          direction: 'out',
          target,
          result: 'deduplicated',
          errorCode: 'delivery-duplicate',
          textLength: text.length,
        })
        return Promise.resolve({ ok: false, error: 'delivery-duplicate' })
      }
      // 同键重入且原行仍是 reserved：凭据已在上一轮领走，这里拿不到，也不得外发。
      if (reserved.claimToken === null) {
        this.#diagnostics.record({
          direction: 'out',
          target,
          result: 'deduplicated',
          errorCode: 'delivery-duplicate',
          textLength: text.length,
        })
        return Promise.resolve({ ok: false, error: 'delivery-duplicate' })
      }
      const granted = ledger.dispatch(reserved.reservationId, {
        limits: quotaLimits,
        claimToken: reserved.claimToken,
        beforeDispatch: () => (!skipAccessGuard && !this.#inReplyWindowFor(target) ? 'window-closed' : 'ok'),
      })
      if (!granted.granted) {
        // 没拿到许可：`dispatch` 已在它自己的事务里按前态处置（reserved → released）。
        // 这里只记录，不再 settle——第 187 轮第 2 条：拿不到许可的调用者无权释放别人的预占。
        const code =
          granted.reason === 'quota-exceeded'
            ? `quota-presend-${granted.period ?? 'hour'}`
            : granted.reason === 'window-closed'
              ? 'window-closed'
              : `quota-${granted.reason}`
        this.#diagnostics.record({
          direction: 'out',
          target,
          result: granted.reason === 'quota-exceeded' ? 'rate_limited' : 'failed',
          errorCode: code,
          textLength: text.length,
        })
        const result = { ok: false as const, error: `quota-${granted.reason}` }
        this.#recordOutbound(target, text, result)
        return Promise.resolve(result)
      }
      quotaReservation = granted.reservationId
    }
    let quote: 'applied' | 'omitted-unbound' | 'omitted-unsupported' | undefined
    const recordWave = preferred?.audio
    let replyTo: string | null = null
    if (replyToMessageId !== undefined && replyToMessageId !== null && replyToMessageId !== '') {
      if (recordWave || target.kind !== 'private' || this.capabilities().replyQuote.effective !== 'available') quote = 'omitted-unsupported'
      else if (this.#hasBoundInbound(target, replyToMessageId)) {
        quote = 'applied'
        replyTo = this.#messageNamespace === '' ? replyToMessageId : replyToMessageId.slice(this.#messageNamespace.length + 1)
        this.#consumeBoundInbound(target, replyToMessageId)
      } else quote = 'omitted-unbound'
    }
    const echo = `qq-bridge-${this.#echoPrefix}-${++this.#echo}`
    const action = target.kind === 'private' ? 'send_private_msg' : 'send_group_msg'
    const sentAccountEpoch = this.#accountEpoch
    const sentAccessEpoch = this.#accessEpochOf(peerKey)
    const voiceInstance = recordWave ? this.#voiceOutputInstance() : null
    const voiceEpoch = this.#voiceCapabilityEpoch
    const message: OneBotOutgoingSegment[] = recordWave
      ? [{ type: 'record', data: { file: `base64://${recordWave}` } }]
      : buildOutgoingMessage(text, replyTo)
    const params =
      target.kind === 'private'
        ? { user_id: oneBotNumericId(target.userId), message }
        : { group_id: oneBotNumericId(target.groupId), message }
    return new Promise((resolve) => {
      const finish = (result: { ok: boolean; messageId?: string; error?: string; quote?: 'applied' | 'omitted-unbound' | 'omitted-unsupported' }, correlated = false): void => {
        try {
          // A late ACK settles the original dispatch but cannot attest to a new grant.
          if (result.ok && this.#socket === socket && this.#accountEpoch === sentAccountEpoch &&
              this.#accessEpochOf(peerKey) === sentAccessEpoch && !this.#pendingPeers.has(peerKey) &&
              !this.#epochReadFailed && !this.#epochPersistFailed) {
            if (correlated) this.#observeCapability('correlatedReceipt', 'send-ack')
            if (voiceInstance && voiceEpoch === this.#voiceCapabilityEpoch && voiceInstance === this.#voiceOutputInstance()) {
              this.#voiceSendObservation = voiceInstance
              this.#observeCapability('voice', 'send-ack')
            } else if (!recordWave) this.#observeCapability('text', 'send-ack')
            this.#observeCapability(target.kind === 'private' ? 'privateSend' : 'groupSend', 'send-ack')
            if (result.messageId) this.#observeCapability('nativeReceipt', 'send-ack')
            if (result.quote === 'applied') this.#observeCapability('replyQuote', 'send-ack')
          }
          // 旧代次回执仍结算原投递的额度，不能作为新账号的诊断事件。
          if (this.#accountEpoch === sentAccountEpoch) this.#recordOutbound(target, text, result)
          if (quotaReservation !== null) {
            const uncertain = isUnknownQqSendError(result.error)
            const outcome = result.ok ? 'sent' : uncertain ? 'unknown' : 'released'
            this.#quota?.settle(quotaReservation, outcome, outcome === 'sent' ? 'send-ok' : result.error ?? 'send-failed')
          }
        } catch {
          this.#deps.logger.warn('[psyche][qq] 回复回执记录失败', { action })
        } finally {
          resolve(result)
        }
      }
      const timeoutMs = this.#config.sendTimeoutMs ?? 10_000
      if (isolated) {
        const endpoint = this.#endpoint
        const create = this.#deps.webSocket ?? globalThis.WebSocket
        const accountId = this.accessAccount()
        const epoch = this.#accountEpoch
        if (endpoint === null || !accountId || typeof create !== 'function') {
          finish({ ok: false, error: 'not-connected', quote })
          return
        }
        const controller = new AbortController()
        this.#oneShotSends.add(controller)
        const authorize = (): boolean =>
          socket === this.#socket && epoch === this.#accountEpoch && this.accessAccount() === accountId &&
          this.#ensureConfigTrust(true) && !this.#epochReadFailed && !this.#epochPersistFailed && (!active || active()) &&
          (skipAccessGuard || (!this.#pendingPeers.has(peerKey) && this.#inReplyWindowFor(target) &&
            (accessEpoch === undefined || (accessEpoch === this.accessEpochOf(target) &&
              (target.kind !== 'private' || this.#isAllowed(target.userId))))))
        void sendOneBotOnce({ endpoint, socket: create, accountId, action, params, echo, strict: strictAck,
          allowMissingEcho: this.#config.verifiedConnectionScopedAcks,
          signal: controller.signal, timeoutMs, authorize,
        }).then((result) => {
          this.#oneShotSends.delete(controller)
          if (result.ok) this.#stats.lastSentAt = new Date().toISOString()
          else this.#stats.sendErrors += 1
          const { echoMatched, ...outcome } = result
          finish({ ...outcome, quote }, echoMatched)
        }, () => {
          this.#oneShotSends.delete(controller)
          finish({ ok: false, error: 'protocol-result-unknown', quote })
        })
        return
      }
      const timer = (this.#deps.setTimeout ?? setTimeout)(() => {
        if (!this.#pending.delete(echo)) return
        // 超时后不再有可靠关联标识；同连接后续无 echo 回执不能归属任何 pending。
        this.#ackAmbiguous = true
        this.#stats.sendErrors += 1
        this.#deps.logger.warn('[psyche][qq] 回复发送超时，结果未知（不重发）', { action, echo })
        finish({ ok: false, error: 'timeout', ...(quote === undefined ? {} : { quote }) })
      }, timeoutMs)
      if (!this.#provider.requiresLoginRpc && this.#pending.size > 0) this.#ackAmbiguous = true
      this.#pending.set(echo, {
        resolve: finish, timer, strictAck: strictAck || this.#provider.requiresLoginRpc,
        ...(quote === undefined ? {} : { quote }),
      })
      try {
        if (!this.#businessAllowed() || (active && !active())) {
          this.#deps.clearTimeout?.(timer);this.#pending.delete(echo)
          finish({ok:false,error:'inactive-before-send', ...(quote === undefined ? {} : { quote })});return
        }
        sendOneBotAction(socket, action, params, echo)
      } catch {
        this.#deps.clearTimeout?.(timer)
        if (!this.#pending.delete(echo)) return
        this.#ackAmbiguous = true
        this.#stats.sendErrors += 1
        this.#deps.logger.warn('[psyche][qq] 回复发送结果未知', { action })
        finish({ ok: false, error: 'protocol-result-unknown', ...(quote === undefined ? {} : { quote }) })
      }
    })
  }

  /**
   * 结算一次发送。标准接入要求响应携带匹配的 echo。旧接入只允许无歧义的单个在途候选。
   * 回执本身没有「消息已送达 QQ」的强证明，`status:'ok'`/`retcode:0` 只表示后端接受了请求，
   * 桥不自动重发；主动任务要求数字 retcode 和明确 status，结果分类由 Transport 负责。
   */
  #settleSend(echo: string | null, reply: OneBotReply): void {
    let key = echo
    // 显式 echo 不匹配是迟到/其他请求的回执，不能结算当前审批。
    if (key !== null && !this.#pending.has(key)) return
    if (key === null) {
      if (this.#provider.requiresLoginRpc || (this.#config.connectionProvider !== undefined &&
          !(this.#config.singleConnection && this.#config.verifiedConnectionScopedAcks))) return
      if (this.#ackAmbiguous) {
        this.#deps.logger.warn('[psyche][qq] 无 echo 回执无法可靠归属，已忽略')
        return
      }
      if (this.#pending.size !== 1) return
      key = this.#pending.keys().next().value ?? null
    }
    if (key === null) return
    const pending = this.#pending.get(key)
    if (pending === undefined) return
    if ((this.#provider.requiresLoginRpc || this.#config.connectionProvider !== undefined) && 'self_id' in reply &&
        oneBotAccountId(reply.self_id) !== this.accessAccount() && this.#socket !== null) {
      this.#failLogin(this.#socket, 'login-account-mismatch')
      return
    }
    const result = readOneBotSendAcknowledgement(reply, pending.strictAck)
    if (result === null) return
    this.#pending.delete(key)
    this.#deps.clearTimeout?.(pending.timer)
    if (result.ok) {
      this.#stats.lastSentAt = new Date().toISOString()
    }
    else {
      this.#stats.sendErrors += 1
      this.#deps.logger.warn('[psyche][qq] 后端发送未确认', { echo: key, retcode: reply.retcode })
    }
    pending.resolve({
      ...result,
      // Waylay's receipt contains a process-local ID. It cannot back a persistent quote or delivery binding.
      ...(!this.#provider.nativeMessageReceipt ? { messageId: undefined } : {}),
      ...(pending.quote === undefined ? {} : { quote: pending.quote }),
    }, echo !== null)
  }
}

/** OneBot 动作参数里的 ID：安全整数用 number（后端期望数字），否则保留字符串。 */
function oneBotNumericId(id: string): number | string {
  const asNumber = Number(id)
  return Number.isSafeInteger(asNumber) ? asNumber : id
}

/** 从 assistant message 的 content 数组取文本。 */
export function messageText(message: { content?: unknown } | undefined): string | null {
  if (message === undefined || message === null) return null
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object') {
      const typed = block as { type?: string; text?: unknown }
      if (typed.type === 'text' && typeof typed.text === 'string') parts.push(typed.text)
    }
  }
  return parts.length === 0 ? null : parts.join('')
}

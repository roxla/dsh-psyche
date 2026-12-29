/**
 * Q5-F：把「日常原话召回」从 Composer 挪到 `agent/pre-step`。
 *
 * 为什么要挪：Composer 拿不到本轮用户问题。`ProjectionAssembly` 只有
 * `agent.id` / `agent.session.id`，宿主 `SessionSurface` 只给 `nodes` 序号、
 * 不给正文，于是 `buildConversationRecall()` 只能走「取最近一轮」兜底，
 * 结果把「别人问过同一句话 + 答不知道」顶进了提示（第 28–32 轮真机证据）。
 *
 * pre-step 是唯一同时具备两样东西的位置：
 *   1. `payload.messages` —— 本轮新增输入（时序探针实测：跨轮只带本轮、
 *      工具后续 step 为空数组）；
 *   2. `decision.messages` —— 即将提交给模型的完整消息列表（可以摘旧块）。
 *
 * 但 `role === 'user'` 不等于「用户说的话」：时序探针实测三种 kind
 * （`user` / `agent-message` / `subagent-settled`）role 全是 user。
 * 因此这里先判接收者、再按 `source.kind === 'user'` 取正文，
 * 拿不到唯一可归属的输入就不要猜。
 */

import { hasLegacyMemoryBlock, isHostConversationMessage } from './final-check.js'
import { memoryToolHistory } from './memory-tool-history.js'
import { retiredContext } from './continuity-surface.js'
import { randomUUID } from 'node:crypto'

/** 注入块的来源标记；摘旧块时只认它，不看正文（正文可被复制或伪造）。 */
export const RECALL_INJECTION = 'conversation-recall'

/** 注入消息 id 前缀，与记忆注入块保持同一命名习惯。 */
export const RECALL_MESSAGE_PREFIX = 'msg_psyche_recall_'

export type RecallQueryStatus =
  /** 拿到唯一可归属的本轮用户输入。 */
  | 'ok'
  /** 接收者是委派会话：即使带 kind=user 也不能读主人日常记忆。 */
  | 'delegated'
  /** 接收者身份未经验证：宁可这次不查，也不要把不该给的内容递出去。 */
  | 'receiver-unverified'
  /** 本轮只有工具/代理事件，没有真人输入。 */
  | 'no-user-input'
  /** 有候选，但不止一条、无法唯一定位。 */
  | 'current-user-message-unresolved'

export type RecallQueryMode = 'none' | 'continue' | 'specific'

export interface RecallQuery {
  status: RecallQueryStatus
  /** 仅 status === 'ok' 时非空。 */
  query: string | null
  /** 命中消息的宿主 id（便于与回执对照）。 */
  messageId: string | null
  queryMode: RecallQueryMode
}

const CONTINUE_INTENT = /接着|上次|继续|然后|刚才|之前说|还没说完|说到哪/

/** 从 DSH 消息的 content 里取纯文本；跳过非文本 part。 */
export function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
      continue
    }
    if (part !== null && typeof part === 'object') {
      const text = (part as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

interface RawMessage {
  id?: unknown
  role?: unknown
  source?: unknown
  content?: unknown
}

export function sourceKindOf(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null
  const source = (raw as RawMessage).source
  if (source === null || typeof source !== 'object') return null
  const kind = (source as { kind?: unknown }).kind
  return typeof kind === 'string' ? kind : null
}

function idOf(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null
  const id = (raw as RawMessage).id
  return typeof id === 'string' && id.length > 0 ? id : null
}

/**
 * 判定这一轮该不该查、拿什么查。
 *
 * 顺序是有意为之，而且**默认可读范围是空**：
 *
 * 1. **先判委派**。子代理收到的那条也是 `kind='user'`（父代理 send_message
 *    发过去的），单看 kind 会把它当成主人发问，从而让委派会话读到主人的
 *    日常原话。
 * 2. **再判身份是否已验证**。这一条是 fail-closed 的兜底：`Agent` 上没有
 *    `meta`、`RuntimeInputStore.readForAgent()` 对桌面主会话与子代理都返回
 *    null——两点决定了「这个会话是不是有权限读主人记忆」在当前版本里
 *    **没有可信判据**。判不出来就不查，而不是默认放行。
 *    （第 35 轮真实宿主回执抓到过反例：子代理被当成 desktop 主会话，
 *    召回到了另一个项目的会话来源。）
 * 3. 只有在接收者身份已验证、且委派信号明确为否时，才进入正文提取。
 */
export function delegationOfAgent(agent: unknown): boolean | null {
  const session = (agent as { session?: { header?: unknown } } | null | undefined)?.session
  const header = session?.header as
    | { delegationDepth?: unknown; origin?: unknown }
    | null
    | undefined
  if (header === null || header === undefined) return null
  // 宿主把委派深度持久化在 header 里：顶层会话缺席（＝0），子代理为父深度 + 1。
  // `@deepseek-ai/dsh-session` 的 `SessionHeader.delegationDepth` 注释原文：
  // 「Delegation depth: absent (zero) for a top-level session, parent depth + 1
  //  for a subagent child. Persisted so a recursion budget survives restart and resume.」
  if (typeof header.delegationDepth === 'number') return header.delegationDepth > 0
  // 退一步用展示用分类；注释明说它「不是可继续性的证明」，所以只作否定信号用。
  if (header.origin === 'subagent') return true
  // header 在、两个字段都没有：这是顶层会话，不是「判不出」。
  return false
}

export function extractRecallQuery(input: {
  messages: unknown[] | undefined
  delegated: boolean | null
  /** 宿主是否已经可信地确认过这个接收者的身份与渠道（`delegated !== null` 即可信）。 */
  receiverVerified: boolean
}): RecallQuery {
  if (input.delegated === null) {
    return { status: 'receiver-unverified', query: null, messageId: null, queryMode: 'none' }
  }
  if (input.delegated) {
    return { status: 'delegated', query: null, messageId: null, queryMode: 'none' }
  }
  if (!input.receiverVerified) {
    return { status: 'receiver-unverified', query: null, messageId: null, queryMode: 'none' }
  }
  const messages = Array.isArray(input.messages) ? input.messages : []
  const candidates = messages.filter((raw) => sourceKindOf(raw) === 'user')
  if (candidates.length === 0) {
    return { status: 'no-user-input', query: null, messageId: null, queryMode: 'none' }
  }
  if (candidates.length > 1) {
    // 有候选但无法唯一定位：宁可这次不查，也不要固定取第一条去猜。
    return {
      status: 'current-user-message-unresolved',
      query: null,
      messageId: null,
      queryMode: 'none',
    }
  }
  const only = candidates[0]
  const text = textOfContent((only as RawMessage).content)
  if (text.length === 0) {
    return { status: 'no-user-input', query: null, messageId: idOf(only), queryMode: 'none' }
  }
  return {
    status: 'ok',
    query: text,
    messageId: idOf(only),
    queryMode: CONTINUE_INTENT.test(text) ? 'continue' : 'specific',
  }
}

/** 是否是本插件注入的日常召回块：只认 id 前缀和来源标记，不看正文。 */
function isRecallBlock(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false
  const id = idOf(raw)
  if (isHostConversationMessage(raw)) return false
  const kind = sourceKindOf(raw)
  if ((kind === null || kind === 'psyche-memory') && id?.startsWith(RECALL_MESSAGE_PREFIX)) return true
  const source = (raw as RawMessage).source
  if (source === null || typeof source !== 'object') return false
  const marker = (source as { psyche?: unknown }).psyche
  if (marker === null || typeof marker !== 'object') return false
  return (marker as { injection?: unknown }).injection === RECALL_INJECTION
}

/** 摘掉历史里的旧召回块（含本次要重写的那一块）。 */
export function stripRecallBlocks(messages: unknown[]): unknown[] {
  return messages.filter((raw) => !isRecallBlock(raw))
}

export interface ConversationRecallGrant {
  messageId: string
  content: string
  canRead(): boolean
}

/** 一次最终请求复核的结果：既给出应保留的消息，也说明本请求的召回块是否被保留。 */
export interface ConversationRecallScope {
  /** 去掉旧块、改过的块、重复块和已失效块后的消息。 */
  messages: unknown[]
  /** 需要移除的消息数。 */
  removed: number
  /** 与本请求 grant 的 id 和正文都一致的召回块数。 */
  matchedGrant: number
  /** 复核后是否保留了一个本请求 grant 的召回块。 */
  keptGrant: boolean
}

/** 复核本请求的召回块：只保留当前请求签发、正文未改且仍可读的那一块。 */
export function scopeConversationRecall(messages: unknown[], grant?: ConversationRecallGrant): ConversationRecallScope {
  const ordinary = new Set(stripRecallBlocks(messages))
  let retained = false
  let matchedGrant = 0
  const scoped = messages.filter((message) => {
    if (ordinary.has(message)) return true
    const record = message as RawMessage
    if (grant === undefined || record.id !== grant.messageId || JSON.stringify(record.content) !== grant.content) return false
    matchedGrant += 1
    if (retained) return false
    try { retained = grant.canRead() } catch { return false }
    return retained
  })
  return { messages: scoped, removed: messages.length - scoped.length, matchedGrant, keptGrant: retained }
}

/** Recheck the single block issued for this request, keeping all ordinary messages. */
export function verifyConversationRecall(messages: unknown[], grant?: ConversationRecallGrant): unknown[] {
  return scopeConversationRecall(messages, grant).messages
}

export interface ConversationRecallEnforcement {
  /** 有任何失效块残留都必须拒绝，包括旧轮、撤权、重复及内容变化。 */
  ok: boolean
  /** 是否真的原地改写了请求消息数组。 */
  applied: boolean
  /** 需要移除的消息数。 */
  removed: number
  /** 与本请求 grant 的 id 和正文都一致的召回块数。 */
  matchedGrant: number
  /** 复核后是否保留了一个本请求 grant 的召回块。 */
  keptGrant: boolean
}

// 一次清理后只允许复核，不循环重写或重放模型调用。
export function enforceConversationRecall(messages: unknown[], grant?: ConversationRecallGrant): ConversationRecallEnforcement {
  const scope = scopeConversationRecall(messages, grant)
  const base = { removed: scope.removed, matchedGrant: scope.matchedGrant, keptGrant: scope.keptGrant }
  if (scope.removed === 0) return { ok: true, applied: false, ...base }
  if (Object.isFrozen(messages)) return { ok: false, applied: false, ...base }
  try {
    messages.splice(0, messages.length, ...scope.messages)
    return { ok: scopeConversationRecall(messages, grant).removed === 0, applied: true, ...base }
  } catch {
    return { ok: false, applied: false, ...base }
  }
}

// pre-step 的输入和已持久化的 Surface 是两条路径，两边都要先摘除旧派生消息。
function isStructuredMemory(message: unknown): boolean {
  const record = message as { source?: { psyche?: { injection?: unknown } } } | null
  if (record?.source?.psyche?.injection === 'memory-context' || hasLegacyMemoryBlock(message)) return true
  if (isHostConversationMessage(message)) return false
  const kind = sourceKindOf(message)
  return (kind === null || kind === 'psyche-memory') && /^msg_psyche_[0-9a-f-]{36}$/iu.test(idOf(message) ?? '')
}

export function stripPreviousMemory(messages: unknown[]): unknown[] {
  return messages.filter(message => !isRecallBlock(message) && !isStructuredMemory(message))
}

interface RecallSurfaceSession {
  readonly surface?: { readonly nodes?: readonly number[] }
  eventAt?(seq: number): unknown
  append?(type: string, data: unknown, opts?: unknown): unknown
}

/**
 * 在请求构建之前把会话表面里的旧召回块换成空 user 消息（surface replace）。
 *
 * 不能用 system/message：DSH 的会话格式要求 system/message 必须落在已打开的
 * turn/step 内，而 pre-step 执行时 step/start 还没写进日志，追加出来的
 * system/message 会让下一次历史加载报 "system/message does not match an open
 * turn and step"。user/message 没有这条步骤约束；空 content 的 user 消息会被
 * Provider 适配器跳过（DeepSeek 适配器明确跳过空 user/assistant 消息），所以
 * 它不进入模型输入，旧块只留在 append-only 日志里供人查看。
 * 返回成功退休的块数；宿主接口缺失或单块替换失败都不抛出。
 */
export function retireRecallSurfaceBlocks(session: unknown, onFailure?: (error: unknown) => void,
  toolProofs?: WeakMap<object, object>): number {
  const s = session as RecallSurfaceSession | null | undefined
  const nodes = s?.surface?.nodes
  const append = s?.append
  if (s === null || s === undefined || !Array.isArray(nodes) || typeof append !== 'function') return 0
  let retired = 0
  const retireTool = memoryToolHistory(toolProofs, seq => s.eventAt?.(seq))
  for (const seq of [...nodes]) {
    if (typeof seq !== 'number') continue
    let event: unknown
    try { event = typeof s.eventAt === 'function' ? s.eventAt(seq) : undefined } catch (error) { onFailure?.(error); continue }
    const record = event as { type?: unknown; data?: unknown } | null | undefined
    if (record?.type === 'assistant/message' || record?.type === 'tool/result') {
      const data = record.data as { message?: unknown } | undefined
      const message = retireTool(data?.message, seq)
      if (message) {
        try {
          append.call(s, 'tool/result', { ...data, message }, {
            surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
          })
          retired++
        } catch (error) { onFailure?.(error) }
      }
      continue
    }
    if (record?.type !== 'user/message') continue
    if (sourceKindOf(record.data) === 'runtime-context') {
      try {
        const context = retiredContext(record.data)
        if (context) {
          append.call(s, 'user/message', context, {
            surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
          })
          retired += 1
        }
      } catch (error) { onFailure?.(error) }
      continue
    }
    if (!isRecallBlock(record.data) && !isStructuredMemory(record.data)) continue
    try {
      append.call(s, 'user/message', {
        id: `msg_psyche_retired_${randomUUID()}`,
        role: 'user',
        content: [],
        source: { kind: 'psyche-memory', form: 'notice', summary: '已退休的对话召回' },
      }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
      retired += 1
    } catch (error) {
      onFailure?.(error)
      // 单个旧块退休失败不打断本轮；最终请求复核仍会拒绝残留的失效块。
    }
  }
  return retired
}

/**
 * 造一条召回注入块。
 *
 * 与记忆注入块同形：`role:'user'` 让 Provider 看到正文，
 * `source.kind` 不是 `'user'` 让聊天投影把它渲染成可折叠的上下文行，
 * 而不是冒充用户说的话。
 */
export function buildRecallMessage(input: {
  text: string
  sourceIds: string[]
  sessionRef: string | null
  id: string
}) {
  return {
    id: `${RECALL_MESSAGE_PREFIX}${input.id}`,
    role: 'user',
    content: [{ type: 'text', text: input.text }],
    source: {
      kind: 'psyche-memory',
      form: 'notice',
      summary: `日常对话召回 · ${input.sourceIds.length} 条来源`,
      psyche: {
        injection: RECALL_INJECTION,
        sourceIds: input.sourceIds,
        sessionRef: input.sessionRef,
      },
    },
  }
}

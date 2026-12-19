/**
 * QQ 会话的工具可见范围（评审第 42 轮口径，2026-12-02）。
 *
 * 口径：**加入 QQ 白名单只授予对话权限**。普通私聊 Agent（含 Owner 私聊）默认只能
 * 读当前登录账号、当前联系人获准使用的历史、记忆与会话文件；开发仓库、宿主配置、
 * 凭据、其他私聊或群的文件都在授权范围之外。
 *
 * 为什么不能只靠 `cwd`：`cwd` 只决定从哪里开始工作，文件与命令类工具照样接受绝对
 * 路径。真正的边界必须落在**工具执行前**——所以这里注册的是全局守卫，按执行时携带
 * 的 Agent 会话 id 判定，对「新建会话」和「已经存在的会话」同样生效。
 *
 * 为什么不改预设：预设是宿主的装配单元（`PresetDefinition.plugins` 是一串宿主模块
 * 行），插件只能声明自己那条；用预设表达「关掉文件与 Shell」需要赌宿主模块名，
 * 升级即碎。守卫是稳定契约（`tools.guard`），并且在宿主里是单调拒绝，先到先拒。
 */

/** QQ 会话 id 的两个前缀；与 `openQqSession` 的形态校验、桥接的会话 id 一致。 */
const QQ_SESSION_PREFIXES = ['qq-private-', 'qq-group-'] as const

/** 是否 QQ 会话 id。空值与其它形态一律 false，避免把桌面会话误伤。 */
export function isQqSessionId(sessionId: unknown): boolean {
  if (typeof sessionId !== 'string') return false
  const id = sessionId.trim()
  if (id === '') return false
  return QQ_SESSION_PREFIXES.some((prefix) => id.startsWith(prefix))
}

/**
 * 允许清单：QQ 会话只有**逐项审定**的对话能力（评审第 43 轮第 1 条）。
 *
 * 从「拒绝面」改成「允许面」的原因：拒绝面默认放行未知名字，宿主或第三方插件新增
 * 工具后，QQ 会话会自动获得从未审定的能力。允许面反过来——没列到的一律拒。
 *
 * 只收两类：插件自己的对话与记忆工具（`psyche_*`），以及明确知道用途与数据去向的
 * 少数几个（表情、提问、记忆）。`bili_*` 这类整族放行已被去掉。
 */
const ALLOWED_EXACT = new Set([
  'send_meme',
  'meme_list',
  'meme_render',
  'ask_user_question',
  'remember',
  'recall',
])

/**
 * QQ 会话放行的 `psyche_*` 工具：**逐名授权**，不再按前缀整族放行。
 *
 * 为什么改成逐名：`psyche_*` 里既有「按当前会话读写」的，也有「传任意 contactId /
 * subject、列全库、读全局状态」的。按前缀放行等于让模型在 QQ 会话里拿到全库视野；
 * 以后新增任何 psyche 工具也会自动获得 QQ 权限，没人再审一遍。
 *
 * 入列条件：只做「对话 + 当前对象记忆读写」，且读取路径的 Scope 由宿主注入、
 * 结果被当前联系人/群 + 当前登录账号的会话来源（session_ref）限死；写入不回显历史内容。
 *
 * 每个名字的理由：
 * - psyche_recall：只按注入的 Contact/Surface/账号化会话检索，SQL 层已限死来源域。
 * - psyche_fetch：同上；ids 越界一律按 missing 处理，且无 Scope 时直接拒绝。
 * - psyche_remember：把一条记忆落到当前会话上下文（来源默认由宿主补），它不读库、
 *   不返回别的对象内容；越权写入读不出来，读取由 recall/fetch 把关。
 *
 * 暂不入列（要放必须先让实现变成 Scope 驱动，并补隔离测试）：
 * - psyche_stances / psyche_state / psyche_context：能列全库或读全局状态；
 * - psyche_relationship：contactId 来自模型参数，可查任意联系人；
 * - psyche_growth_candidates / psyche_growth_decide：成长候选跨对象；
 * - psyche_propose：自身设定提案，不是对话能力；
 * - psyche_clash / revise / review / forget：targetId/refs 可指向任意对象；
 * - psyche_create_reminder / list_reminders / resolve_delivery / cancel_reminder：
 *   提醒是账号级管理动作，不按聊天对象隔离。
 */
export const QQ_ALLOWED_PSYCHE_TOOLS: ReadonlySet<string> = new Set([
  'psyche_recall',
  'psyche_fetch',
  'psyche_remember',
])

/** 拒绝原因码；测试与日志共用，避免两处各写一份字符串。 */
export const QQ_TOOL_DENIED_CODE = 'QQ_TOOL_OUT_OF_SCOPE'

/**
 * 判定一次工具调用是否越界。**默认拒绝**：只有允许清单里的名字放行。
 *
 * @returns 拒绝原因；`undefined` 表示放行。
 */
export function qqToolDenial(toolName: unknown): string | undefined {
  if (typeof toolName !== 'string') return `QQ 会话只授予对话权限：工具名不可用`
  const name = toolName.trim()
  if (name === '') return `QQ 会话只授予对话权限：工具名不可用`
  if (ALLOWED_EXACT.has(name)) return undefined
  if (QQ_ALLOWED_PSYCHE_TOOLS.has(name)) return undefined
  return `QQ 会话只授予对话权限：${name} 不在授权范围内`
}

/** 守卫执行体看到的最小形状；只要 `agent.id` 与工具名。 */
export interface QqToolExecutionView {
  readonly name: string
  readonly agent?: { readonly id?: string; readonly session?: { readonly id?: string } }
}

export type QqToolCapability = 'emoji' | 'image'
const MEDIA_REQUIREMENTS = new Map<string, QqToolCapability>([
  ['send_meme', 'emoji'],
  ['meme_render', 'image'],
  ['meme_list', 'emoji'],
])

export type QqPresentationAgent = NonNullable<QqToolExecutionView['agent']> & {
  readonly ctx?: { readonly tools?: { restrict?(filter: { deny: string[] }): () => void } }
}
type RegisteredTools = { definitions?(): readonly { name: string }[] }

/** Keep the host's model-facing QQ tool set in sync at each step. */
export class QqToolPresentation {
  readonly #globalTools: RegisteredTools | null
  readonly #masks = new Map<QqPresentationAgent, { key: string; canUse(capability: QqToolCapability): boolean; dispose?: () => void }>()

  constructor(tools: unknown) {
    this.#globalTools = tools as RegisteredTools | null
  }

  update(agent: QqPresentationAgent, canUse: (capability: QqToolCapability) => boolean): void {
    const localTools = agent.ctx?.tools
    const known = this.#globalTools?.definitions?.()
    if (!localTools?.restrict || !known) return
    const names = new Set(known.map(tool => tool.name))
    const deny = [...MEDIA_REQUIREMENTS].filter(([name, capability]) => names.has(name) && !canUse(capability)).map(([name]) => name)
    const key = deny.join(',')
    const previous = this.#masks.get(agent)
    if (previous?.key === key) return
    const dispose = deny.length === 0 ? undefined : localTools.restrict({ deny })
    this.#masks.set(agent, { key, canUse, dispose })
    previous?.dispose?.()
  }

  refresh(): void {
    for (const [agent, mask] of this.#masks) this.update(agent, mask.canUse)
  }

  release(sessionId?: string): void {
    for (const [agent, mask] of this.#masks) {
      if (sessionId !== undefined && (agent.session?.id ?? agent.id) !== sessionId) continue
      this.#masks.delete(agent)
      try { mask.dispose?.() } catch { /* The host scope may already be disposing. */ }
    }
  }
}

/**
 * 纯判定：给定一次执行，返回拒绝原因或 undefined。守卫本身只调用它，便于单测。
 */
export function decideQqToolCall(execution: QqToolExecutionView): string | undefined {
  if (!isQqSessionId(execution.agent?.id) && !isQqSessionId(execution.agent?.session?.id)) return undefined
  return qqToolDenial(execution.name)
}

interface GuardHost {
  // 宿主 `ToolGuard` 的执行对象是 `Readonly<ToolExecution>`，这里只取用到的两个字段。
  guard(guard: (execution: any) => string | undefined): () => void
}

/** 从宿主 ToolsService 里取出 guard；取不到就退化成空卸载函数（插件仍可工作）。 */
function asGuardHost(tools: unknown): GuardHost | null {
  const candidate = tools as { guard?: unknown } | null | undefined
  if (candidate === null || candidate === undefined) return null
  if (typeof candidate.guard !== 'function') return null
  return candidate as GuardHost
}

/**
 * 在插件作用域挂上全局守卫。
 *
 * 拒绝时返回**字符串**（`ToolGuard` 的简化形态）：宿主会把它当成一次失败的工具结果
 * 回给模型，模型能看到原因并改用对话回答，而不是静默失败。同时记一条 warn，便于
 * 真机核对「到底拦了什么」。
 *
 * @returns 卸载函数；插件卸载时调用。
 */
export function installQqToolGuard(
  tools: unknown,
  logger?: { warn?: (message: string) => void },
  onAvailability?: (available: boolean) => void,
  isTrustedQqAgent?: (agent: QqToolExecutionView['agent']) => boolean,
  canUse?: (agent: QqToolExecutionView['agent'], capability: QqToolCapability) => boolean,
): () => void {
  const host = asGuardHost(tools)
  if (host === null) {
    logger?.warn?.('[psyche][qq] 宿主没有 tools.guard，QQ 会话的工具边界没能挂上')
    return () => {}
  }
  try {
    const dispose = host.guard((execution) => {
      const qq = isTrustedQqAgent?.(execution.agent) || isQqSessionId(execution.agent?.id) || isQqSessionId(execution.agent?.session?.id)
      if (!qq) return undefined
      let denial = qqToolDenial(execution.name)
      const capability = typeof execution.name === 'string' ? MEDIA_REQUIREMENTS.get(execution.name.trim()) : undefined
      if (denial === undefined && capability && canUse) {
        try {
          if (!canUse(execution.agent, capability)) denial = '当前 QQ 接入能力不可用'
        } catch { denial = '当前 QQ 接入能力不可用' }
      }
      if (denial === undefined) return undefined
      logger?.warn?.(`[psyche][qq] 工具越界已拒：${execution.name}`)
      return denial
    })
    if (typeof dispose !== 'function') throw new Error('missing tool guard disposer')
    onAvailability?.(true)
    return () => {
      onAvailability?.(false)
      dispose()
    }
  } catch {
    logger?.warn?.('[psyche][qq] 宿主工具守卫注册失败，QQ 回复已暂停')
    return () => {}
  }
}

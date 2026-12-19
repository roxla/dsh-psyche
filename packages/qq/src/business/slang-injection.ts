/**
 * QQ-UI-5：词条注入的统一口径（第 223 轮裁定 ①③，第 224 轮第 4 轮补 token 上界）。
 *
 * 第 223 轮之前只有私聊入站这一条路会拼词条；群回复的模型输入由
 * `group-host-turn` 用 `snapshot.projection` 组装，桥的群分支根本到不了注入点。
 * 这里把「拼不拼、拼多长」收成一个纯函数，两条路共用同一套判定：
 *
 * - 四项准入：登录账号、对象、status='confirmed'、enabled=1（词库自己保证后两项）；
 * - 撤权零注入：准入判定在查词库之前，撤权后连一次查询都不该发生；
 * - 预算可以低到 0：`slangBudgetChars` 允许 0..600，0 = 一个字都不拼；
 * - 服从宿主剩余量：拿不到宿主这一轮还剩多少 token 时**不注入**（无法证明放得下就
 *   不拼，原话照常传递）；拿到了就按「字节数」这个可证明的上界核算整段。
 *
 * 为什么要单独成文件：群与私聊的注入点分别在 `group-host-turn` 与 `qq-bridge`，
 * 把判定写两份迟早会漂移；判定一旦漂移，撤权那条就会出现一条路漏注入/多注入。
 */

/** 词条块硬上限：与 `SLANG_PROMPT_LIMITS.maxBlockChars` 同一口径。 */
export const SLANG_BLOCK_HARD_MAX = 600

/** 词条块与正文之间的分隔：群聊的投影校验靠这个分隔认「正文仍是原投影」。 */
export const SLANG_SEPARATOR = '\n\n'

/** 去掉词条块之后，正文前面最多允许出现多少字符（词条块 + 分隔符）。 */
export const SLANG_PREFIX_MAX = SLANG_BLOCK_HARD_MAX + SLANG_SEPARATOR.length

/**
 * 展示与粗算用的换算：1 token ≈ 1.2 字符（与 `src/index.ts` 的投影预算同口径）。
 *
 * 它只是估算，**不参与「放不放得下」的判定**：除法会把 token 数算少。
 */
export const SLANG_CHARS_PER_TOKEN = 1.2

/** 估算：这一段字符大概值多少 token（只用于展示与预算粗算）。 */
export function slangTokensOf(chars: number): number {
  if (typeof chars !== 'number' || !Number.isFinite(chars) || chars <= 0) return 0
  return Math.ceil(chars / SLANG_CHARS_PER_TOKEN)
}

/**
 * token 上界：按 UTF-8 字节数计。
 *
 * 对**字节级 BPE**（GPT-2/cl100k、Llama、Qwen 等）成立：词表是「字节 → token」的贪心合并，
 * 任何一个 token 至少覆盖输入流里的 1 个字节，所以 `token 数 ≤ 字节数` 是可证明的不等式。
 *
 * 它成立的前提是模型的分词契约确实是字节级 BPE。宿主没有暴露 tokenizer 家族，
 * 所以调用方必须显式声明（`byteBoundApplies`）：没核验过就不用这个上界——
 * 不猜、也不拿上一个模型的契约套新模型。
 */
export function slangTokensUpperBound(text: string): number {
  if (typeof text !== 'string' || text === '') return 0
  return new TextEncoder().encode(text).length
}

export interface SlangInjectionStore {
  selectForPrompt(
    accountId: string,
    objectKey: string,
    options?: { relatedText?: string; maxBlockChars?: number },
  ): { text: string }
}

export type SlangInjectionTarget = { kind: 'private'; userId: string } | { kind: 'group'; groupId: string }

export interface SlangInjectionInput {
  store: SlangInjectionStore | null | undefined
  /** 可信登录账号；未知时不许拼。 */
  accountId: string | null | undefined
  target: SlangInjectionTarget | null | undefined
  /** 这次对话现在还有没有访问权（撤权后必须是 false）。 */
  allowed: boolean
  /** 要拼在词条块后面的正文（私聊是用户原话，群聊是本轮投影）。 */
  text: string
  /** 相关性判定用的文本；缺省同 `text`。 */
  relatedText?: string | null
  /** 配置上限，0..600。 */
  budgetChars?: number | null
  /** 宿主这一轮的剩余字符；`null`/`undefined` 表示拿不到这个信号。 */
  remainingChars?: number | null
  /** 宿主这一轮的剩余 token；拿不到就不注入（无法证明放得下）。 */
  remainingTokens?: number | null
  /**
   * 当前模型的分词契约是否确实是字节级 BPE。
   *
   * 只有 `true` 才允许用「token 数 ≤ UTF-8 字节数」判额度；没核验（`false`/缺省）
   * 就不猜上界——整段不注入、原话逐字传递。换了 provider/model 必须重新声明。
   */
  byteBoundApplies?: boolean
}

/**
 * 配置值归一：非法值回到硬上限，负数按 0，超过 600 截到 600。
 *
 * 第 223 轮之前这里是 `>= 120` 才生效，低于 120 直接回 600——结果是
 * 「想关掉注入」根本关不掉，只能整段词库停用。
 */
export function normalizeSlangBudget(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return SLANG_BLOCK_HARD_MAX
  return Math.max(0, Math.min(SLANG_BLOCK_HARD_MAX, Math.floor(value)))
}

/**
 * 有效字符预算：配置上限、宿主剩余字符、宿主剩余 token 三者取小。
 *
 * 字符数一定不大于字节数、字节数又是 token 的上界，所以「剩余 token」可以直接
 * 当字符上限用——只会更紧，不会放宽。
 */
export function effectiveSlangChars(
  budgetChars: number | null | undefined,
  remainingChars?: number | null,
  remainingTokens?: number | null,
): number {
  let value = normalizeSlangBudget(budgetChars)
  if (typeof remainingChars === 'number' && Number.isFinite(remainingChars)) {
    value = Math.max(0, Math.min(value, Math.floor(remainingChars)))
  }
  if (typeof remainingTokens === 'number' && Number.isFinite(remainingTokens)) {
    value = Math.max(0, Math.min(value, Math.floor(remainingTokens)))
  }
  return value
}

/** 该对象键；形状非法（空串）时返回 null，调用方按「不注入」处理。 */
export function slangObjectKeyOf(target: SlangInjectionTarget | null | undefined): string | null {
  if (target === null || target === undefined) return null
  const id = target.kind === 'private' ? target.userId : target.groupId
  if (typeof id !== 'string' || id.trim() === '') return null
  return target.kind === 'private' ? `private:${id}` : `group:${id}`
}

/**
 * 拼词条块。任何一步不成立都原样返回正文——注入失败只能少几行提示，
 * 不能让这条消息发不出去。
 */
export function injectSlangText(input: SlangInjectionInput): string {
  const { store, text } = input
  if (store === null || store === undefined) return text
  if (input.allowed !== true) return text
  const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : ''
  if (accountId === '') return text
  const objectKey = slangObjectKeyOf(input.target)
  if (objectKey === null) return text
  // 拿不到宿主这一轮还剩多少 token，就没法证明整段放得下：不注入。
  if (typeof input.remainingTokens !== 'number' || !Number.isFinite(input.remainingTokens)) return text
  // 字节上界只在字节级 BPE 上成立；模型契约没核验就不猜——整段不注入。
  if (input.byteBoundApplies !== true) return text
  const remainingTokens = Math.max(0, Math.floor(input.remainingTokens))
  const maxBlockChars = effectiveSlangChars(input.budgetChars, input.remainingChars, remainingTokens)
  if (maxBlockChars <= 0 || remainingTokens <= 0) return text
  let block = ''
  try {
    block = store.selectForPrompt(accountId, objectKey, {
      relatedText: input.relatedText ?? text,
      maxBlockChars,
    }).text
  } catch {
    return text
  }
  if (block === '') return text
  const segment = `${block}${SLANG_SEPARATOR}`
  // 对整段（标题 + 条目 + 尾注 + 分隔符）按可证明的上界再核一遍；放不下就整段不注入。
  if (slangTokensUpperBound(segment) > remainingTokens) return text
  return `${segment}${text}`
}

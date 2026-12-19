/**
 * UI-5（第 223 轮③）：词条注入要服从「宿主这一轮还剩多少」。
 *
 * 只做一件事：把投影组装每轮算出来的**剩余字符/token 预算**记下来，按会话 id 取最近一次。
 * 注入侧据此把「配置上限」再压到「剩余量」以下，剩余为 0 时整段不注入。
 *
 * 为什么按会话取而不是全局取：同一进程里桌面会话与 QQ 群批是两条独立投影，
 * 拿桌面的剩余量去压 QQ 群回复会误伤；反过来也一样。取不到该会话的样本时
 * `remaining()` 返回 null —— 那只受 `slangBudgetChars` 约束，不凭空放大。
 *
 * 这个类不写文件、不做持久化：预算只对本轮/本会话有意义，重启后重新采样即可。
 */
export interface SlangBudgetSample {
  /** 该会话上一轮组装后的剩余量（已扣掉 dominance 等固定占用）。 */
  chars: number
  tokens: number
  at: number
}

const NON_NEGATIVE = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0

export class SlangProjectionBudgetStore {
  /** 会话 id → 最近一次组装后的剩余量；`''` 代表「未知会话」的兜底样本。 */
  readonly #bySession = new Map<string, SlangBudgetSample>()
  #last: { sessionId: string; sample: SlangBudgetSample } | null = null

  /**
   * 记录一次采样。
   *
   * `sessionId` 为空时记到兜底槽：调用方拿不到会话 id 时仍然能表达「这轮只剩这些」。
   * 负值/NaN 一律归零——宁可少注入，也不能因为脏数据把预算放大。
   */
  record(input: { sessionId?: string | null; chars: number; tokens: number; at?: number }): void {
    const key = typeof input.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : ''
    const sample: SlangBudgetSample = {
      chars: NON_NEGATIVE(input.chars),
      tokens: NON_NEGATIVE(input.tokens),
      at: typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now(),
    }
    this.#bySession.set(key, sample)
    this.#last = { sessionId: key, sample }
    // 只留最近 64 个会话：这是运行期信号，不是账本。
    if (this.#bySession.size > 64) {
      const oldest = [...this.#bySession.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest !== undefined) this.#bySession.delete(oldest[0])
    }
  }

  /**
   * 取该会话剩余预算；没有该会话样本时退回兜底槽，再没有就返回 null（表示未知）。
   *
   * 字符与 token 两个口径都要守：注入段是纯文本，最终以**字符**为准，但 token 更紧时
   * 用 `tokens / 1.2`（与组装侧的 chars→tokens 估算同一系数）把字符上限压下来。
   */
  remaining(sessionId?: string | null, charsPerToken = 1.2): { chars: number; tokens: number } | null {
    const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
    const sample = this.#bySession.get(key) ?? this.#bySession.get('')
    if (sample === undefined) return null
    const ratio = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : 1.2
    const byToken = Math.floor(sample.tokens / ratio)
    return { chars: Math.min(sample.chars, byToken), tokens: sample.tokens }
  }

  /** 最近一次采样（页面/真机清单只读诊断用）。 */
  snapshot(): { sessionId: string; chars: number; tokens: number; at: number } | null {
    return this.#last === null ? null : { sessionId: this.#last.sessionId, ...this.#last.sample }
  }

  clear(): void {
    this.#bySession.clear()
    this.#last = null
  }
}

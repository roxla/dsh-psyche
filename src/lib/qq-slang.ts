/**
 * QQ-UI-5：黑话词库（Schema v49）。
 *
 * 契约见 docs/design/qq-ui-5-slang-contract.md + 第 220/223 轮裁定。这里只有四条硬规矩：
 * 1) 归属是「登录账号 + 对象键」，**唯一取词入口**都带这两个参数，其他维度一律不出现；
 * 2) 注入条件四项同时成立：账号、对象、status='confirmed'、enabled=1；
 * 3) 受众过滤发生在查询、计数、证据读取之前——不能先捞全量再过滤，那会泄露别的对象；
 * 4) 证据还有第三维：**当前披露权限**。Source/Event 在 v49 没有披露字段（且只增不改），
 *    所以披露只能从「这条来源派生出的结论」读：派生的 Artifact 当前 head 不是 public，
 *    就把该来源当受限处理——不挂、不列。
 */
import { randomBytes } from 'node:crypto'
import { groupHash } from 'dsh-psyche-core'

/**
 * 从带账号的 QQ 会话引用里取登录账号：`qq-private-<账号>-<对端>` / `qq-group-<账号>-<群号>`。
 *
 * 旧的 `qq-private-<对端>`、`qq-group-<群号>` 形态里没有账号段，返回 null——
 * 第 223 轮②的口径是「证明不了就不算」，所以这里不按「唯一一段数字」猜。
 */
function qualifiedQqAccount(sessionRef: unknown): string | null {
  if (typeof sessionRef !== 'string') return null
  const match = /^qq-(?:private|group)-([1-9][0-9]{0,19})-[1-9][0-9]{0,19}$/.exec(sessionRef)
  return match === null ? null : match[1] ?? null
}


/** 词库需要的最小数据库接口（`packages/core` 的 adapter 满足；测试可用真 sqlite）。 */
export interface QqSlangDb {
  all<T>(sql: string, params?: readonly (string | number | null)[]): T[]
  get<T>(sql: string, params?: readonly (string | number | null)[]): T | undefined
  run(sql: string, params?: readonly (string | number | null)[]): { changes: number }
}

import type { SlangEntry, SlangPromptBlock, SlangPromptLine, SlangSource, SlangStatus } from 'dsh-psyche-qq/business/qq-slang-types'
export type { SlangEntry, SlangPromptBlock, SlangPromptLine, SlangSource, SlangStatus } from 'dsh-psyche-qq/business/qq-slang-types'

/** 归一：全角转半角、大小写、首尾空白。只用于**同一账号同一对象内**去重。 */
export function normalizeSlangTerm(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export const SLANG_PROMPT_LIMITS = {
  maxEntries: 8,
  maxLineChars: 120,
  maxBlockChars: 600,
} as const

function toEntry(row: Record<string, unknown>): SlangEntry {
  const aliases = (() => {
    try {
      const parsed = JSON.parse(String(row.aliases ?? '[]'))
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
    } catch {
      return []
    }
  })()
  return {
    entryId: String(row.entry_id),
    accountId: String(row.account_id),
    objectKey: String(row.object_key),
    term: String(row.term),
    normalizedTerm: String(row.normalized_term),
    aliases,
    meaning: row.meaning === null || row.meaning === undefined ? null : String(row.meaning),
    usage: row.usage === null || row.usage === undefined ? null : String(row.usage),
    example: row.example === null || row.example === undefined ? null : String(row.example),
    risk: row.risk === null || row.risk === undefined ? null : String(row.risk),
    source: String(row.source) as SlangSource,
    status: String(row.status) as SlangStatus,
    enabled: Number(row.enabled) === 1,
    count: Number(row.count),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastSeenAt: String(row.last_seen_at),
    confirmedAt: row.confirmed_at === null || row.confirmed_at === undefined ? null : String(row.confirmed_at),
    confirmedBy: row.confirmed_by === null || row.confirmed_by === undefined ? null : String(row.confirmed_by),
    archivedAt: row.archived_at === null || row.archived_at === undefined ? null : String(row.archived_at),
  }
}

export class QqSlangStore {
  readonly #db: QqSlangDb
  readonly #now: () => number

  constructor(options: { db: QqSlangDb; now?: () => number }) {
    this.#db = options.db
    this.#now = options.now ?? (() => Date.now())
  }

  #iso(at: number): string {
    return new Date(at).toISOString()
  }

  /** 唯一读入口：账号 + 对象，缺一不查。 */
  list(accountId: string, objectKey: string, options: { status?: SlangStatus } = {}): SlangEntry[] {
    if (!accountId || !objectKey) return []
    const rows = options.status
      ? this.#db.all(
        'SELECT * FROM slang_entries WHERE account_id = ? AND object_key = ? AND status = ? ORDER BY last_seen_at DESC, entry_id ASC',
        [accountId, objectKey, options.status],
      )
      : this.#db.all(
        'SELECT * FROM slang_entries WHERE account_id = ? AND object_key = ? ORDER BY last_seen_at DESC, entry_id ASC',
        [accountId, objectKey],
      )
    return rows.map((row) => toEntry(row as Record<string, unknown>))
  }

  get(accountId: string, objectKey: string, entryId: string): SlangEntry | null {
    const row = this.#db.get(
      'SELECT * FROM slang_entries WHERE entry_id = ? AND account_id = ? AND object_key = ?',
      [entryId, accountId, objectKey],
    )
    return row ? toEntry(row as Record<string, unknown>) : null
  }

  /** 新建：自动来源只能给 candidate（调用方不能绕过这一步）。 */
  create(input: {
    accountId: string
    objectKey: string
    term: string
    source?: SlangSource
    aliases?: string[]
    meaning?: string | null
    usage?: string | null
    example?: string | null
    risk?: string | null
  }): SlangEntry {
    if (!input.accountId || !input.objectKey) throw new Error('词条必须绑定登录账号与对象键')
    const term = input.term.trim()
    if (!term) throw new Error('词面不能为空')
    const normalized = normalizeSlangTerm(term)
    const existing = this.#db.get(
      'SELECT entry_id, count FROM slang_entries WHERE account_id = ? AND object_key = ? AND normalized_term = ?',
      [input.accountId, input.objectKey, normalized],
    )
    const at = this.#iso(this.#now())
    if (existing) {
      // 同一对象内重复出现：只加计数与时间，不覆盖人工写的释义。
      this.#db.run(
        'UPDATE slang_entries SET count = count + 1, last_seen_at = ?, updated_at = ? WHERE entry_id = ?',
        [at, at, String((existing as Record<string, unknown>).entry_id)],
      )
      return this.get(input.accountId, input.objectKey, String((existing as Record<string, unknown>).entry_id))!
    }
    const source = input.source ?? 'manual'
    const entryId = `slang_${randomBytes(9).toString('base64url')}`
    this.#db.run(
      `INSERT INTO slang_entries
         (entry_id, account_id, object_key, term, normalized_term, aliases, meaning, usage, example, risk,
          source, status, enabled, count, created_at, updated_at, last_seen_at, confirmed_at, confirmed_by, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, NULL, NULL, NULL)`,
      [
        entryId,
        input.accountId,
        input.objectKey,
        term,
        normalized,
        JSON.stringify(input.aliases ?? []),
        input.meaning ?? null,
        input.usage ?? null,
        input.example ?? null,
        input.risk ?? null,
        source,
        // 人工新建默认仍是候选：确认必须显式做一次。
        'candidate',
        at,
        at,
        at,
      ],
    )
    return this.get(input.accountId, input.objectKey, entryId)!
  }

  /** 编辑词面之外的解释字段（人工）。不改状态、不改归属。 */
  update(
    accountId: string,
    objectKey: string,
    entryId: string,
    patch: { term?: string; meaning?: string | null; usage?: string | null; example?: string | null; risk?: string | null; aliases?: string[] },
  ): SlangEntry | null {
    const current = this.get(accountId, objectKey, entryId)
    if (!current) return null
    const at = this.#iso(this.#now())
    // 词面可以改（唯一约束只拒绝同账号同对象已存在的归一化词面）。
    const nextTerm = patch.term === undefined || patch.term.trim() === '' ? current.term : patch.term.trim()
    const nextNormalized = normalizeSlangTerm(nextTerm)
    const holder = this.#db.get(
      `SELECT entry_id FROM slang_entries WHERE account_id = ? AND object_key = ? AND normalized_term = ?`,
      [accountId, objectKey, nextNormalized],
    ) as { entry_id?: unknown } | null
    if (holder && String(holder.entry_id ?? '') !== entryId) return null
    this.#db.run(
      `UPDATE slang_entries
          SET term = ?, normalized_term = ?, meaning = ?, usage = ?, example = ?, risk = ?, aliases = ?, updated_at = ?
        WHERE entry_id = ? AND account_id = ? AND object_key = ?`,
      [
        nextTerm,
        nextNormalized,
        patch.meaning === undefined ? current.meaning : patch.meaning,
        patch.usage === undefined ? current.usage : patch.usage,
        patch.example === undefined ? current.example : patch.example,
        patch.risk === undefined ? current.risk : patch.risk,
        JSON.stringify(patch.aliases === undefined ? current.aliases : patch.aliases),
        at,
        entryId,
        accountId,
        objectKey,
      ],
    )
    return this.get(accountId, objectKey, entryId)
  }

  confirm(accountId: string, objectKey: string, entryId: string, by: string): SlangEntry | null {
    const at = this.#iso(this.#now())
    const result = this.#db.run(
      `UPDATE slang_entries
          SET status = 'confirmed', confirmed_at = ?, confirmed_by = ?, archived_at = NULL, updated_at = ?
        WHERE entry_id = ? AND account_id = ? AND object_key = ? AND status IN ('candidate','archived')`,
      [at, by, at, entryId, accountId, objectKey],
    )
    return Number(result?.changes ?? 0) > 0 ? this.get(accountId, objectKey, entryId) : null
  }

  reject(accountId: string, objectKey: string, entryId: string): SlangEntry | null {
    const at = this.#iso(this.#now())
    const result = this.#db.run(
      `UPDATE slang_entries SET status = 'rejected', enabled = 0, updated_at = ?
        WHERE entry_id = ? AND account_id = ? AND object_key = ? AND status = 'candidate'`,
      [at, entryId, accountId, objectKey],
    )
    return Number(result?.changes ?? 0) > 0 ? this.get(accountId, objectKey, entryId) : null
  }

  archive(accountId: string, objectKey: string, entryId: string): SlangEntry | null {
    const at = this.#iso(this.#now())
    const result = this.#db.run(
      `UPDATE slang_entries SET status = 'archived', enabled = 0, archived_at = ?, updated_at = ?
        WHERE entry_id = ? AND account_id = ? AND object_key = ? AND status = 'confirmed'`,
      [at, at, entryId, accountId, objectKey],
    )
    return Number(result?.changes ?? 0) > 0 ? this.get(accountId, objectKey, entryId) : null
  }

  /** 停用/启用：**不撤销确认结论**，只切换是否参与注入。 */
  setEnabled(accountId: string, objectKey: string, entryId: string, enabled: boolean): SlangEntry | null {
    const at = this.#iso(this.#now())
    const result = this.#db.run(
      `UPDATE slang_entries SET enabled = ?, updated_at = ?
        WHERE entry_id = ? AND account_id = ? AND object_key = ? AND status = 'confirmed'`,
      [enabled ? 1 : 0, at, entryId, accountId, objectKey],
    )
    return Number(result?.changes ?? 0) > 0 ? this.get(accountId, objectKey, entryId) : null
  }

  /** 证据只挂引用；受众与披露检查都在写之前。 */
  attachEvidence(accountId: string, objectKey: string, entryId: string, sourceId: string, eventId: string): boolean {
    return this.attachEvidenceVerdict(accountId, objectKey, entryId, sourceId, eventId).ok
  }

  /**
   * 带原因的挂接：页面要能把「挂不上」说清楚（对象不符 / 账号不符 / 证据已受限）。
   *
   * 第 223 轮②③：受众是「登录账号 + 对象」，披露是第三维——
   * 同一个账号、同一个对象里，一条来源的派生结论一旦收紧，它就不能再当词条证据。
   */
  attachEvidenceVerdict(
    accountId: string,
    objectKey: string,
    entryId: string,
    sourceId: string,
    eventId: string,
  ): { ok: true } | { ok: false; reason: 'entry' | 'audience' | 'disclosure' } {
    if (!this.get(accountId, objectKey, entryId)) return { ok: false, reason: 'entry' }
    // 第 222 轮：证据必须与词条同受众。A 的词条挂 B 的私聊/群聊证据 = 把另一场对话带进来。
    // 查不到来源（被删、或 id 编的）时同样拒绝——宁可不挂，也不留一个读不回来的哑引用。
    // 第 223 轮②：受众还要带登录账号。同一个群/同一个人被两个账号各看过一次，
    // 光凭对象键分不出是谁看到的那句话；账号对不上就不算这条词条的证据。
    if (!this.#sourceFitsAudience(sourceId, accountId, objectKey)) return { ok: false, reason: 'audience' }
    // 第 223 轮③：受众对了仍可能没有披露权限。派生结论已受限的来源，挂上去等于
    // 借词库把一条已经不该再露的对话捞回来。
    if (this.#evidenceDisclosure(sourceId, eventId) !== 'public') return { ok: false, reason: 'disclosure' }
    this.#db.run(
      'INSERT OR IGNORE INTO slang_evidence (entry_id, source_id, event_id, created_at) VALUES (?, ?, ?, ?)',
      [entryId, sourceId, eventId, this.#iso(this.#now())],
    )
    return { ok: true }
  }

  /**
   * 读证据：先查入口（账号 + 对象 + 词条），再逐条核对来源的当前受众与披露。
   * 来源已消失、已不属于这个对象、或派生结论已受限时**不返回**——
   * 历史引用失去可见性，就不能借词库把它捞回来。
   */
  listEvidence(accountId: string, objectKey: string, entryId: string): Array<{ sourceId: string; eventId: string }> {
    if (!this.get(accountId, objectKey, entryId)) return []
    return this.#db
      .all('SELECT source_id, event_id FROM slang_evidence WHERE entry_id = ? ORDER BY created_at ASC', [entryId])
      .map((row) => ({
        sourceId: String((row as Record<string, unknown>).source_id),
        eventId: String((row as Record<string, unknown>).event_id),
      }))
      .filter(
        (item) =>
          this.#sourceFitsAudience(item.sourceId, accountId, objectKey) &&
          this.#evidenceDisclosure(item.sourceId, item.eventId) === 'public',
      )
  }

  /**
   * 这条来源（及可选事件）当前是否还能披露。
   *
   * Source/Event 在 v49 没有披露列，所以披露从「它们派生出的结论」读：
   * - 来源侧：`artifact_evidence` 把 Source 挂到 Artifact 的某一版上；只认该 Artifact 的
   *   当前 head（`MAX(revision)`）的披露——收紧后旧版的 public 不算数。
   * - 事件侧：`artifact_trigger_events` 记「这条结论由哪些事件触发」；同样只认 head。
   * 两侧取最严的一档（public < restricted < secret）。一处都查不到时按 public：
   * 词条本身是人工确认过的释义，不含原文，没有派生结论就没有额外的披露线索。
   *
   * `eventId` 只是引用：库里查不到这个事件时不额外收紧（不改历史行为）；
   * 查得到就一起核。
   */
  #evidenceDisclosure(sourceId: string, eventId: string): 'public' | 'restricted' | 'secret' {
    const rows: Array<{ disclosure: string | null }> = this.#db.all(
      `SELECT r.disclosure AS disclosure
         FROM artifact_evidence e
         JOIN artifact_revisions r
           ON r.artifact_id = e.artifact_id
          AND r.revision = (SELECT MAX(x.revision) FROM artifact_revisions x WHERE x.artifact_id = e.artifact_id)
        WHERE e.source_id = ?`,
      [sourceId],
    )
    const event = typeof eventId === 'string' ? eventId.trim() : ''
    if (event !== '') {
      rows.push(
        ...this.#db.all<{ disclosure: string | null }>(
          `SELECT r.disclosure AS disclosure
             FROM artifact_trigger_events t
             JOIN artifact_revisions r
               ON r.artifact_id = t.artifact_id
              AND r.revision = (SELECT MAX(x.revision) FROM artifact_revisions x WHERE x.artifact_id = t.artifact_id)
            WHERE t.event_id = ?`,
          [event],
        ),
      )
    }
    let worst: 'public' | 'restricted' | 'secret' = 'public'
    for (const row of rows) {
      const value = typeof row.disclosure === 'string' ? row.disclosure : ''
      if (value === 'secret') return 'secret'
      if (value === 'restricted') worst = 'restricted'
    }
    return worst
  }

  /**
   * 来源是否属于「登录账号 + 对象」这个受众。
   *
   * 账号从两处取，按可信度排序：会话引用里的账号段（`qq-private-<账号>-<对端>` /
   * `qq-group-<账号>-<群号>`，Host 采集写的就是这种）优先；其次是采集时记下的
   * `metadata.qqAccountId`。群采集只落了 `accountKey`（账号的哈希），所以再退一步
   * 用哈希比对——一样能证明「是这个账号看到的」，且不比明文弱。
   *
   * 两处都推不出来时返回 false：证明不了就不挂，也不列。
   */
  #sourceFitsAudience(sourceId: string, accountId: string, objectKey: string): boolean {
    const audience = this.#sourceAudience(sourceId)
    if (audience === null || audience.objectKey !== objectKey) return false
    if (audience.account !== null) return audience.account === accountId
    if (audience.accountKey !== null) return audience.accountKey === groupHash(accountId)
    return false
  }

  /** 来源的受众三件套；查不到（被删、id 不存在）返回 null。 */
  #sourceAudience(sourceId: string): { objectKey: string; account: string | null; accountKey: string | null } | null {
    const row = this.#db.get<{
      stable_user_id: string | null
      external_room_id: string | null
      session_ref: string | null
      metadata: string | null
    }>(
      `SELECT c.stable_user_id AS stable_user_id, r.external_room_id AS external_room_id,
              s.session_ref AS session_ref, s.metadata AS metadata
         FROM sources s
         LEFT JOIN contacts c ON c.contact_id = s.sender_contact_id
         LEFT JOIN rooms r ON r.room_id = s.room_id
        WHERE s.source_id = ?`,
      [sourceId],
    )
    if (row === undefined) return null
    const groupId = typeof row.external_room_id === 'string' && row.external_room_id !== '' ? row.external_room_id : null
    const userId = typeof row.stable_user_id === 'string' && row.stable_user_id !== '' ? row.stable_user_id : null
    const objectKey = groupId !== null ? `group:${groupId}` : userId === null ? null : `private:${userId}`
    if (objectKey === null) return null
    let metadata: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(String(row.metadata ?? '{}'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>
      }
    } catch {
      metadata = {}
    }
    const direct = typeof metadata.qqAccountId === 'string' ? metadata.qqAccountId.trim() : ''
    const account =
      qualifiedQqAccount(row.session_ref) ??
      (/^[1-9][0-9]{0,19}$/.test(direct) ? direct : null)
    const key = typeof metadata.accountKey === 'string' && metadata.accountKey !== '' ? metadata.accountKey : null
    return { objectKey, account, accountKey: key }
  }

  /**
   * 注入候选：受众与状态过滤在排序、计数之前完成。
   * `relatedText` 有值时按词面/别名命中优先；否则按 lastSeenAt。
   */
  selectForPrompt(
    accountId: string,
    objectKey: string,
    options: { relatedText?: string; maxEntries?: number; maxLineChars?: number; maxBlockChars?: number } = {},
  ): SlangPromptBlock {
    const limits = {
      maxEntries: options.maxEntries ?? SLANG_PROMPT_LIMITS.maxEntries,
      maxLineChars: options.maxLineChars ?? SLANG_PROMPT_LIMITS.maxLineChars,
      maxBlockChars: options.maxBlockChars ?? SLANG_PROMPT_LIMITS.maxBlockChars,
    }
    const empty: SlangPromptBlock = { lines: [], omitted: 0, chars: 0, text: '' }
    if (!accountId || !objectKey) return empty
    const eligible = this.#db.all(
      `SELECT * FROM slang_entries
        WHERE account_id = ? AND object_key = ? AND status = 'confirmed' AND enabled = 1
        ORDER BY last_seen_at DESC, entry_id ASC`,
      [accountId, objectKey],
    ).map((row) => toEntry(row as Record<string, unknown>))
    if (eligible.length === 0) return empty
    const related = (options.relatedText ?? '').toLowerCase()
    const hits = related
      ? eligible.filter((entry) => {
        const needles = [entry.term, ...entry.aliases].map((item) => item.toLowerCase()).filter(Boolean)
        return needles.some((needle) => related.includes(needle))
      })
      : []
    // 相关命中优先；不足上限时按 lastSeenAt 补齐（仍然只在本对象内）。
    const ordered = [...hits, ...eligible.filter((entry) => !hits.includes(entry))]
    const lines: SlangPromptLine[] = []
    let chars = 0
    const title = '本对话对象的黑话：'
    chars += title.length
    let omitted = 0
    for (const entry of ordered) {
      if (lines.length >= limits.maxEntries) {
        omitted += 1
        continue
      }
      const meaning = entry.meaning ?? ''
      let oneLine = `${entry.term}：${meaning}`
      if (oneLine.length > limits.maxLineChars) oneLine = `${oneLine.slice(0, limits.maxLineChars - 1)}…`
      const next = chars + oneLine.length + 1
      if (next > limits.maxBlockChars) {
        omitted += 1
        continue
      }
      chars = next
      lines.push({ entryId: entry.entryId, term: entry.term, meaning: entry.meaning, usage: entry.usage })
    }
    if (lines.length === 0) return empty
    // 标题与「另有 N 条」也算在预算里：先按最宽的可能（两位数的漏条数）留出余量，
    // 拼完若仍超出，就从最后一条往回让位，保证整段不超过 maxBlockChars。
    const compose = (): string => {
      const note = omitted > 0 ? `（另有 ${omitted} 条未注入）` : ''
      return `${title}\n${lines.map((line) => `${line.term}：${line.meaning ?? ''}`).join('\n')}${note ? `\n${note}` : ''}`
    }
    let text = compose()
    while (text.length > limits.maxBlockChars && lines.length > 0) {
      lines.pop()
      omitted += 1
      text = compose()
    }
    if (lines.length === 0) return empty
    return { lines, omitted, chars: text.length, text }
  }
}


/**
 * P5-3a 成长反思候选（rule-only v1），P5-R-2 升级为逐条 Source 账本 + 每 Contact 配额。
 *
 * 边界（冻结契约，docs/design/p5-growth-reflection-contract.md；
 * Schema v29 细节 docs/design/p5-r2-schema-v29-freeze.md）：
 * - 只生成候选：不确认、不生效、不改 identity.md、不投影 Prompt；
 * - 从本次未处理的非助手 Source 和 fact / stance 生成。belief 仅限有桌面本人原话支持的表达偏好。
 * - scope 取全部证据可见域的交集，空交集失败关闭（no_change），不提升 global；
 * - 独立性按等价类（independence_key）归并，不凭不同 source_id 冒充独立；
 * - 水位是逐条 Source 的已处理账本，不再比较时间；只有 proposed/no_change 写 processed；
 * - 配额按 contact_key 每天 1 个成功 reflection、全局 3 个，整轮在 BEGIN IMMEDIATE 内；
 * - skipped_budget 绑定原始 Source 集合（source_ids），到期只重试原集合，不并入新 Source；
 * - 崩溃恢复：evaluating 超过 timeout 先置 failed。
 *
 * v29.07 增加批次门槛：同一会话（platform + person+room 绑定 + session_ref）攒够
 * `minBatch`（默认 3）条才进入复盘；不足时返回 `below_batch` 且不写任何表。
 * 依据是实测：58 次复盘各自只读了 1 条消息，产出为 0——单条消息没有上下文，提炼不出结论，
 * 那两条碎片候选就是这么来的。不同会话/不同联系人绝不混批，否则会把甲说的话提炼成关于乙的结论。
 * 冷会话兜底：不足门槛但最老一条已等够 `maxWaitHours`（默认 24）时仍放行，避免永远等不到。
 */
import { createHash } from 'node:crypto'
import type { Db } from './adapter.js'
import { PREFIX, newId } from './ids.js'
import { andMemoryActive } from './memory-hygiene.js'
import { sameScopeEvidenceActive } from './derived-access.js'
import { desktopExpressionSources, stableExpression } from './expression-preference.js'
import { growthRenewalAllowed, independentAfterWithdrawal } from './growth-renewal.js'
import { isGrowthCandidateWorthy } from './growth-candidate-filter.js'

export type GrowthReflectionStatus =
  | 'evaluating'
  | 'proposed'
  | 'no_change'
  | 'failed'
  | 'skipped_budget'

export type GrowthCandidateType = 'new_fact' | 'revise_stance' | 'new_habit' | 'identity_growth'

export interface ReflectGrowthOptions {
  personaId?: string
  now?: Date
  /** evaluating 超过该时长视为崩溃遗留；契约是 60 秒预算的 2 倍。 */
  timeoutMs?: number
  perContactDaily?: number
  globalDaily?: number
  /**
   * 一批复盘至少要有几条 Source。
   *
   * 实测里 58 次复盘各自只读了 1 条消息，产出为 0——单条消息没有上下文，提炼不出结论，
   * 那两条碎片候选就是这么来的。低于门槛先不跑，等同一会话攒够。
   */
  minBatch?: number
  /** 不足 `minBatch` 时最多等多久；超过就按现有条数跑一次，避免冷会话永远等不到。 */
  maxWaitHours?: number
  /** 生产默认开启；测试夹具可用 false 跳过内容闸，只验证投影/去重。 */
  candidateFilter?: boolean
}

export interface ReflectGrowthResult {
  status: 'no_source' | 'deduplicated' | 'skipped_budget' | 'no_change' | 'proposed' | 'failed' | 'below_batch'
  reflectionId: string | null
  candidates: number
  reason?: string
  /** 未达门槛或配额延期时的下一可用时间。 */
  nextEligibleAt?: string
}

interface SourceRow {
  source_id: string
  channel: string
  platform: string
  room_id: string | null
  sender_contact_id: string | null
  independence_key: string | null
  activity_window_key: string | null
  session_ref: string | null
  created_at: string
}

interface PendingSource extends SourceRow {
  contact_key: string
}

interface RevisionRow {
  artifact_id: string
  revision: number
  statement: string
  subject_refs: string
  kind: string
}

interface ReflectionRow {
  reflection_id: string
  trigger_key: string
  status: GrowthReflectionStatus
  source_ids: string | null
  next_eligible_at: string | null
}

const DAY_MS = 86_400_000
const DEFAULT_TIMEOUT_MS = 120_000
const PERSONA = 'main'

/** An Owner withdrawal is purpose-specific and survives replay of an older snapshot. */
export function revokeGrowthSource(db: Db, sourceId: string, actor: string): boolean {
  if (!sourceId || sourceId.length > 256 || !actor.startsWith('host:owner:')) throw new Error('E_GROWTH_DENIED')
  return db.transaction(() => {
    if (!db.get("SELECT 1 FROM sources WHERE persona_id='main' AND source_id=?", [sourceId])) return false
    const id = 'growth-revoke:' + sourceId
    const now = new Date().toISOString()
    db.run(`INSERT INTO operations(op_id,persona_id,tool,args_hash,status,source,created_at,finished_at)
      VALUES(?,'main','growth-revoke',?,'ok',?,?,?) ON CONFLICT(op_id) DO NOTHING`,
      [id, sha256(sourceId), actor, now, now])
    if (!db.get(`SELECT 1 FROM operations WHERE op_id=? AND persona_id='main'
        AND tool='growth-revoke' AND status='ok'`, [id])) throw new Error('E_GROWTH_REVOKE_CONFLICT')
    return true
  }, { important: true })
}

/** scope 计算：与 fts.ts 的可见性口径一致（private→contact，group→room，其余→personal）。 */
function scopeOf(source: SourceRow): string | null {
  if (source.channel === 'private') {
    return source.sender_contact_id ? `contact:${source.sender_contact_id}` : null
  }
  if (source.channel === 'group') {
    return source.room_id ? `room:${source.room_id}` : null
  }
  return 'personal'
}

/** 配额与账本使用的联系人键；缺绑定返回 unbound，不猜身份。 */
export function contactKeyOf(source: SourceRow): string {
  if (source.channel === 'private') {
    return source.sender_contact_id ? `contact:${source.sender_contact_id}` : 'unbound'
  }
  if (source.channel === 'group') {
    return source.room_id ? `room:${source.room_id}` : 'unbound'
  }
  return 'personal'
}

/** 交集：personal 不约束；contact 与 room 不同即冲突；任一侧无法判定返回 null。 */
function intersectScope(left: string | null, right: string | null): string | null | undefined {
  if (left === null || right === null) return null
  if (left === right) return left
  if (left === 'personal') return right
  if (right === 'personal') return left
  return undefined
}

function mergeScopes(scopes: Array<string | null>): { scope: string | null; conflict: boolean; undecidable: boolean } {
  let scope: string | null = 'personal'
  for (const next of scopes) {
    if (next === null) return { scope: null, conflict: false, undecidable: true }
    const merged = intersectScope(scope, next)
    if (merged === undefined) return { scope: null, conflict: true, undecidable: false }
    scope = merged
  }
  return { scope, conflict: false, undecidable: false }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function growthSemanticKey(type: string, artifactId: string, scope: string): string {
  return sha256(`${type}\n${artifactId}\n${scope}`)
}

function triggerKeyOf(personaId: string, sourceIds: string[]): string {
  return sha256(`${personaId}\n${[...sourceIds].sort().join('\n')}`)
}

function independenceOf(source: SourceRow): string | null {
  if (source.independence_key) return source.independence_key
  if (source.activity_window_key) return source.activity_window_key
  // 没有可靠来源身份时不冒充独立：单独成一个等价类，但调用方不能据此增加计数。
  return `source:${source.source_id}`
}

function utcDayStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()
}

function parseSourceIds(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export function recoverStaleReflections(db: Db, options: ReflectGrowthOptions = {}): number {
  const now = options.now ?? new Date()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const cutoff = new Date(now.getTime() - timeoutMs).toISOString()
  const nowText = now.toISOString()
  const info = db
    .prepare(
      `UPDATE growth_reflections
          SET status='failed', error_reason='evaluation_timeout', finished_at=?, updated_at=?
        WHERE persona_id=? AND status='evaluating' AND started_at < ?`,
    )
    .run(nowText, nowText, options.personaId ?? PERSONA, cutoff)
  return Number(info.changes)
}

/** 迁移回填的 legacy 已处理 Source 数量；它们不参与配额，也不回放。 */
export function countLegacyProcessedSources(db: Db, personaId: string = PERSONA): number {
  const row = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM growth_reflection_processed_sources
      WHERE persona_id=? AND reflection_id IS NULL`,
    [personaId],
  )
  return Number(row?.n ?? 0)
}

/**
 * 对「尚未处理」的 Source 跑一次规则反思。
 *
 * 全部读写在同一 BEGIN IMMEDIATE 事务内：选源、配额、任务领取、候选写入、processed 写入。
 */
export function reflectGrowthCandidates(db: Db, options: ReflectGrowthOptions = {}): ReflectGrowthResult {
  const personaId = options.personaId ?? PERSONA
  const now = options.now ?? new Date()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const perContactDaily = options.perContactDaily ?? 1
  const globalDaily = options.globalDaily ?? 3
  const nowText = now.toISOString()
  const dayStart = utcDayStart(now)

  recoverStaleReflections(db, { now, timeoutMs, personaId })

  return db.transaction((): ReflectGrowthResult => {
    const pending = db
      .all<SourceRow>(
        `SELECT s.source_id, s.channel, s.platform, s.room_id, s.sender_contact_id,
                s.independence_key, s.activity_window_key, s.session_ref, s.created_at
           FROM sources s
          WHERE s.persona_id=? AND s.origin IN ('user','external')
            AND NOT EXISTS (
              SELECT 1 FROM growth_reflection_processed_sources p
               WHERE p.persona_id=? AND p.source_id=s.source_id
            )
            AND (s.origin <> 'external' OR EXISTS (
              SELECT 1 FROM artifact_evidence e JOIN artifact_revisions r
                ON r.artifact_id=e.artifact_id AND r.revision=e.revision
              JOIN artifacts a ON a.artifact_id=r.artifact_id
              WHERE e.source_id=s.source_id AND a.persona_id=s.persona_id AND r.state='active'
                AND (a.kind='fact' OR (a.kind='stance' AND r.revision>1))
                AND r.revision=(SELECT MAX(h.revision) FROM artifact_revisions h WHERE h.artifact_id=r.artifact_id)
                ${andMemoryActive('a')}
            ))
            AND ${sameScopeEvidenceActive('s', 'growth')}
          ORDER BY s.created_at ASC, s.rowid ASC`,
        [personaId, personaId],
      )
      .map((row) => ({ ...row, contact_key: contactKeyOf(row) }) as PendingSource)

    const bound = pending.filter((source) => source.contact_key !== 'unbound')

    // 已有未完成的另一个反思：避免同一轮重叠写，下一轮再处理。
    const inFlight = db.get<{ reflection_id: string }>(
      `SELECT reflection_id FROM growth_reflections
        WHERE persona_id=? AND status='evaluating' LIMIT 1`,
      [personaId],
    )
    if (inFlight) {
      return { status: 'deduplicated', reflectionId: inFlight.reflection_id, candidates: 0, reason: 'in_flight' }
    }

    // Reserve each unfinished snapshot before grouping new material. A second
    // trigger in the same window must not claim a superset under a new key.
    const retries = db.all<ReflectionRow>(
      `SELECT reflection_id, trigger_key, status, source_ids, next_eligible_at
         FROM growth_reflections WHERE persona_id=? AND status IN ('skipped_budget','failed')
         ORDER BY created_at, rowid`, [personaId])
    const available = new Map(bound.map(source => [source.source_id, source]))
    const batches: { sources: PendingSource[]; previous?: ReflectionRow }[] = []
    for (const previous of retries) {
      const sources: PendingSource[] = []
      for (const id of parseSourceIds(previous.source_ids)) {
        const source = available.get(id)
        if (!source) continue
        available.delete(id)
        sources.push(source)
      }
      if (sources.length) {
        sources.sort((a, b) => a.created_at.localeCompare(b.created_at))
        batches.push({ sources, previous })
      } else {
        db.run(`UPDATE growth_reflections SET status='no_change', finished_at=?, updated_at=?,
          error_reason='sources_consumed', next_eligible_at=NULL WHERE reflection_id=?`,
          [nowText, nowText, previous.reflection_id])
      }
    }

    // Close snapshots even if the last remaining source was withdrawn.
    if (!bound.length) {
      return { status: 'no_source', reflectionId: null, candidates: 0,
        ...(pending.length ? { reason: 'unbound_identity' } : {}) }
    }

    const groups = new Map<string, PendingSource[]>()
    for (const source of available.values()) {
      const key = JSON.stringify([source.platform, source.channel, source.contact_key, source.session_ref])
      const group = groups.get(key)
      if (group) group.push(source)
      else groups.set(key, [source])
    }
    const maxWaitMs = (options.maxWaitHours ?? 24) * 3_600_000
    let earliest = Infinity
    for (const sources of groups.values()) {
      const deadline = Date.parse(sources[0].created_at) + maxWaitMs
      if (sources.length >= (options.minBatch ?? 3) || deadline <= now.getTime()) batches.push({ sources })
      else if (Number.isFinite(deadline)) earliest = Math.min(earliest, deadline)
    }
    if (!batches.length) {
      return { status: 'below_batch', reflectionId: null, candidates: 0, reason: 'below_batch',
        ...(Number.isFinite(earliest) ? { nextEligibleAt: new Date(earliest).toISOString() } : {}) }
    }
    // A matured small session competes by its actual age. Use execution time
    // for both quotas, including resumed work created on a previous day.
    batches.sort((a, b) => a.sources[0].created_at.localeCompare(b.sources[0].created_at))
    const used = db.all<{ contact_key: string; n: number }>(
      `SELECT contact_key, COUNT(DISTINCT reflection_id) AS n FROM growth_reflection_processed_sources
        WHERE persona_id=? AND processed_at>=? AND reflection_id IS NOT NULL GROUP BY contact_key`,
      [personaId, dayStart])
    const exhausted = new Set(used.filter(row => row.n >= perContactDaily).map(row => row.contact_key))
    const globalUsed = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM growth_reflections
        WHERE persona_id=? AND status IN ('proposed','no_change') AND COALESCE(finished_at,created_at)>=?
          AND error_reason IS NOT 'sources_consumed'`, [personaId, dayStart])!.n
    const ready = batches.filter(batch => !batch.previous?.next_eligible_at || batch.previous.next_eligible_at <= nowText)
    if (!ready.length) {
      const next = batches[0].previous!
      return { status: 'skipped_budget', reflectionId: next.reflection_id, candidates: 0, reason: 'budget_window',
        nextEligibleAt: next.next_eligible_at! }
    }
    const eligible = ready.find(batch => perContactDaily > 0 && batch.sources.every(row => !exhausted.has(row.contact_key)))
    const { sources: effective, previous } = eligible ?? ready[0]
    const ids = effective.map(source => source.source_id)
    const triggerKey = previous?.trigger_key ?? triggerKeyOf(personaId, ids)
    const existing = previous ?? db.get<ReflectionRow>(
      `SELECT reflection_id, trigger_key, status, source_ids, next_eligible_at
         FROM growth_reflections WHERE persona_id=? AND trigger_key=?`, [personaId, triggerKey])
    if (existing && existing.status !== 'failed' && existing.status !== 'skipped_budget') {
      const count = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM growth_candidates WHERE reflection_id=?',
        [existing.reflection_id])!.n
      return { status: 'deduplicated', reflectionId: existing.reflection_id, candidates: count }
    }
    if (globalUsed >= globalDaily || !eligible) {
      return insertSkipped(db, personaId, triggerKey, ids, now, dayStart,
        globalUsed >= globalDaily ? 'global_budget' : 'daily_budget', existing)
    }
    const reflectionId = existing?.reflection_id ?? newId(PREFIX.reflection)

    const originalIds = effective.map((source) => source.source_id)
    const snapshot = JSON.stringify([...originalIds].sort())
    let proposed = 0

    if (existing) {
      db.prepare(
        `UPDATE growth_reflections
            SET status='evaluating', attempt=attempt+1, source_count=?, started_at=?, finished_at=NULL,
                error_reason=NULL, next_eligible_at=NULL, source_ids=COALESCE(source_ids, ?), updated_at=?
          WHERE reflection_id=?`,
      ).run(effective.length, nowText, snapshot, nowText, reflectionId)
    } else {
      db.prepare(
        `INSERT INTO growth_reflections
          (reflection_id, persona_id, trigger_key, status, attempt, source_count, candidate_count,
           scope, source_ids, started_at, finished_at, error_reason, next_eligible_at, created_at, updated_at)
         VALUES (?,?,?,'evaluating',1,?,0,NULL,?,?,NULL,NULL,NULL,?,?)`,
      ).run(reflectionId, personaId, triggerKey, effective.length, snapshot, nowText, nowText, nowText)
    }

    const batchIds = new Set(originalIds)
    const placeholders = effective.map(() => '?').join(',')
    const revisions = db.all<RevisionRow>(
      `SELECT r.artifact_id, r.revision, r.statement, r.subject_refs, a.kind
         FROM artifact_revisions r
         JOIN artifacts a ON a.artifact_id = r.artifact_id
        WHERE a.persona_id=? AND a.kind IN ('fact','stance','belief')
          AND r.state='active' AND r.revision=(SELECT MAX(h.revision) FROM artifact_revisions h WHERE h.artifact_id=a.artifact_id)
          ${andMemoryActive('a')}
          AND NOT EXISTS (
            SELECT 1 FROM artifact_evidence basis JOIN sources s ON s.source_id=basis.source_id
            WHERE basis.artifact_id=r.artifact_id AND basis.revision=r.revision
              AND NOT (${sameScopeEvidenceActive('s', 'growth')})
          )
          AND EXISTS (
            SELECT 1 FROM artifact_evidence e
             WHERE e.artifact_id=r.artifact_id AND e.revision=r.revision
               AND e.source_id IN (${placeholders})
          )
        ORDER BY r.created_at ASC, r.artifact_id ASC, r.revision ASC`,
      [personaId, ...originalIds],
    )

    let scopeConflict = false
    let undecidable = false
    let rejected = 0

    for (const revision of revisions) {
      const preference = stableExpression(revision.statement)
      const type: GrowthCandidateType | null = preference ? 'new_habit'
        : revision.kind === 'fact' ? 'new_fact' : revision.kind === 'stance' && revision.revision > 1 ? 'revise_stance' : null
      if (!type) continue

      // P2：只收有独立命题的 statement；碎片/纯话语/临时指令不进入候选账本。
      if (!preference && options.candidateFilter !== false && !isGrowthCandidateWorthy(revision.statement, type)) {
        rejected += 1
        continue
      }

      const basis = db.all<SourceRow>(
        `SELECT s.source_id, s.platform, s.session_ref, s.channel, s.room_id, s.sender_contact_id,
                s.independence_key, s.activity_window_key
           FROM artifact_evidence e
           JOIN sources s ON s.source_id = e.source_id
          WHERE e.artifact_id=? AND e.revision=?`,
        [revision.artifact_id, revision.revision],
      )
      const evidenceSources = basis.filter(source => batchIds.has(source.source_id))
      // Scope is determined by ALL evidence, even when a different session
      // scheduled the other half of this revision.
      const first = evidenceSources[0]
      if (!first || basis.some(row => scopeOf(row) !== 'personal' &&
          (row.platform !== first.platform || row.session_ref !== first.session_ref))) {
        scopeConflict = true
        continue
      }
      if (preference) {
        // Promotion may require separate activity windows. Check the entire
        // artifact but only attribute this reflection's own session below.
        if (!evidenceSources.length || !desktopExpressionSources(db, basis.map(row => row.source_id), revision.statement)) {
          rejected += 1
          continue
        }
      }
      const merged = mergeScopes(basis.map(scopeOf))
      if (merged.conflict) {
        scopeConflict = true
        continue
      }
      if (merged.undecidable || merged.scope === null) {
        undecidable = true
        continue
      }

      const keys = new Set(evidenceSources.map(independenceOf).filter((key): key is string => Boolean(key)))
      const semanticKey = growthSemanticKey(type, revision.artifact_id, merged.scope)
      if (!independentAfterWithdrawal(db, personaId, semanticKey, revision.statement, merged.scope,
        evidenceSources.map(row => row.source_id))) continue
      let existingCandidate = db.get<{ candidate_id: string; independent_count: number }>(
        `SELECT candidate_id, independent_count FROM growth_candidates
          WHERE persona_id=? AND semantic_key=? AND status='proposed' AND statement=?
            AND NOT EXISTS (
              SELECT 1 FROM growth_confirmations c WHERE c.candidate_id = growth_candidates.candidate_id
            )`,
        [personaId, semanticKey, revision.statement],
      )

      if (existingCandidate && !growthRenewalAllowed(db, existingCandidate.candidate_id)) {
        // A proposal created by an older build may already contain a replay.
        // Keep its audit trail separate from the new independent candidate.
        db.run("UPDATE growth_candidates SET status='superseded', updated_at=? WHERE candidate_id=? AND status='proposed'",
          [nowText, existingCandidate.candidate_id])
        existingCandidate = undefined
      }
      if (existingCandidate) {
        for (const source of evidenceSources) {
          const independence = independenceOf(source)
          if (!independence) continue
          db.prepare(
            `INSERT OR IGNORE INTO growth_candidate_sources
              (candidate_id, source_id, independence_key, created_at) VALUES (?,?,?,?)`,
          ).run(existingCandidate.candidate_id, source.source_id, independence, nowText)
        }
        const total = Number(
          (
            db.get<{ n: number }>(
              `SELECT COUNT(DISTINCT independence_key) AS n FROM growth_candidate_sources WHERE candidate_id=?`,
              [existingCandidate.candidate_id],
            ) as { n: number }
          ).n,
        )
        db.prepare('UPDATE growth_candidates SET independent_count=?, updated_at=? WHERE candidate_id=?').run(
          total,
          nowText,
          existingCandidate.candidate_id,
        )
      } else {
        const candidateId = newId(PREFIX.candidate)
        db.prepare(
          `INSERT INTO growth_candidates
            (candidate_id, persona_id, reflection_id, semantic_key, type, subject_refs, predicate,
             statement, scope, status, independent_count, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,'proposed',?,?,?)`,
        ).run(
          candidateId,
          personaId,
          reflectionId,
          semanticKey,
          type,
          revision.subject_refs || '[]',
          preference ? 'desktop-expression' : revision.kind === 'fact' ? 'fact' : 'stance',
          revision.statement,
          merged.scope,
          keys.size,
          nowText,
          nowText,
        )
        for (const source of evidenceSources) {
          const independence = independenceOf(source)
          if (!independence) continue
          db.prepare(
            `INSERT OR IGNORE INTO growth_candidate_sources
              (candidate_id, source_id, independence_key, created_at) VALUES (?,?,?,?)`,
          ).run(candidateId, source.source_id, independence, nowText)
        }
      }
      proposed += 1
    }

    const status: GrowthReflectionStatus = proposed > 0 ? 'proposed' : 'no_change'
    const reasonText =
      proposed > 0
        ? null
        : scopeConflict
          ? 'scope_conflict'
          : undecidable
            ? 'scope_undecidable'
            : rejected > 0
              ? 'candidate_rejected'
              : 'no_candidate'
    db.prepare(
      `UPDATE growth_reflections
          SET status=?, candidate_count=?, scope=?, finished_at=?, error_reason=?, updated_at=?
        WHERE reflection_id=?`,
    ).run(status, proposed, null, nowText, reasonText, nowText, reflectionId)

    // 只有成功终态写 processed；failed/skipped 保持未处理，下一轮可重试。
    for (const source of effective) {
      db.prepare(
        `INSERT OR IGNORE INTO growth_reflection_processed_sources
          (persona_id, source_id, reflection_id, contact_key, processed_at) VALUES (?,?,?,?,?)`,
      ).run(personaId, source.source_id, reflectionId, source.contact_key, nowText)
    }

    return { status, reflectionId, candidates: proposed, reason: reasonText ?? undefined }
  }, { important: true })
}

function insertSkipped(
  db: Db,
  personaId: string,
  triggerKey: string,
  sourceIds: string[],
  now: Date,
  dayStart: string,
  reason: string,
  existing?: ReflectionRow,
): ReflectGrowthResult {
  const reflectionId = newId(PREFIX.reflection)
  const nowText = now.toISOString()
  const nextEligible = new Date(new Date(dayStart).getTime() + DAY_MS).toISOString()
  if (existing) {
    db.run(`UPDATE growth_reflections SET status='skipped_budget', error_reason=?, next_eligible_at=?, updated_at=?
      WHERE reflection_id=? AND status IN ('failed','skipped_budget')`,
      [reason, nextEligible, nowText, existing.reflection_id])
    return { status: 'skipped_budget', reflectionId: existing.reflection_id, candidates: 0, reason, nextEligibleAt: nextEligible }
  }
  db.prepare(
    `INSERT INTO growth_reflections
      (reflection_id, persona_id, trigger_key, status, attempt, source_count, candidate_count,
       scope, source_ids, started_at, finished_at, error_reason, next_eligible_at, created_at, updated_at)
     VALUES (?,?,?,'skipped_budget',1,?,0,NULL,?,?,?,?,?,?,?)`,
  ).run(
    reflectionId,
    personaId,
    triggerKey,
    sourceIds.length,
    JSON.stringify([...sourceIds].sort()),
    nowText,
    nowText,
    reason,
    nextEligible,
    nowText,
    nowText,
  )
  return { status: 'skipped_budget', reflectionId, candidates: 0, reason, nextEligibleAt: nextEligible }
}

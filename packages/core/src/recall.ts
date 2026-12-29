/**
 * P2 Recall · R3：统一召回内核。
 *
 * 目标（用户 m18536 冻结）：
 * - 主动 Recall（模型工具 / Owner API）与自动注入（PreStepInjector）共用同一套
 *   候选生成、状态/披露/Scope/Subject 准入与排序；
 * - 二者只保留不同的输出形状与预算，不各自维护一套可见性规则；
 * - 不再保留 `instr` 隐式子串兜底。
 *
 * 边界：
 * - Scope 只能来自可信 RuntimeInput / Owner 授权上下文（本模块只接受参数，不判断来源）；
 * - 状态只放行 active / challenged（后者带 statusNote）；
 * - 只返回当前 head、当前 Revision 为 public 的结论；
 * - Event 不返回原始正文与 Source id，只给非敏感的关联摘要；
 * - `supportEvidenceCount` 按 D5-B 口径：只算 supports、按 independence_key 去重、
 *   只算当前 Revision，不计 contradicts / 旧 Revision / 重复采集。
 */
import type { Db, SqlParam } from './adapter.js'
import type { RecallHistoryQuery } from 'dsh-psyche-contract'
import {
  FTS_DEFAULT_STATES,
  searchFts,
  subjectScopeConditions,
  visibilityConditions,
  type FtsHit,
  type FtsScope,
} from './fts.js'
import { searchDiaryFts } from './diary-recall.js'
import { readDiary } from './diary-store.js'
import { derivedAccessCurrent, derivedArtifactVisible, derivedEventVisible, type DerivedAccess } from './derived-access.js'
import { andMemoryActive } from './memory-hygiene.js'
import { andHeadEvidenceSourcesActive } from './external-source.js'
import { rerankRecall } from './recall-diversity.js'
import { adaptiveRecallQuestion, matchesUncoveredClause, recordedRecallQuery, searchExpandedRecall, type ScopedRecallAliases } from './recall-query-expansion.js'
import { recallGraph, type RecallGraphMatch } from './recall-graph.js'
import { parseIsoInstant, toIsoInstant } from './iso-instant.js'
import { invalid } from './errors.js'

/** 可信 Scope；字段都由宿主注入，模型参数不可能出现在这里。 */
export interface RecallScope extends DerivedAccess {
  channel?: string | null
  groupId?: string | null
  /** 用于把外部群号解析成 rooms.room_id（platform + groupId）。 */
  platform?: string | null
}

/**
 * R3.1：把「外部群号」解析成稳定的 rooms.room_id。
 *
 * 只认 platform + channel='group' + external_room_id 精确匹配；
 * 解析不到返回 null（调用方只放行 global/personal，不猜、不按群名匹配）。
 */
export function resolveRoomId(db: Db, platform: string | null | undefined, groupId: string | null | undefined): string | null {
  const p = typeof platform === 'string' ? platform.trim() : ''
  const g = typeof groupId === 'string' ? groupId.trim() : ''
  if (p.length === 0 || g.length === 0) return null
  const row = db.get<{ room_id: string }>(
    `SELECT room_id FROM rooms
      WHERE platform = ? AND channel = 'group' AND external_room_id = ?
      LIMIT 1`,
    [p, g],
  )
  return row?.room_id ?? null
}

/** 把 RecallScope 收敛成 FTS 层认识的可见性参数。
 *
 * 关键：允许域由「运行表面」决定，不是由「有没有身份」决定。
 * - personal（桌面/Web/System）：personal + 当前 Contact 的 private；
 * - private（QQ 私聊等）：只有当前 Contact 的 private；
 * - group（群聊）：只有当前 Room 的 group——发送者的 contactId 不代表其私聊记忆可进群。
 * 没有 surface 且没有身份时返回严格空 scope（只给 global）。
 */
function ftsScopeOf(scope: RecallScope, roomId: string | null): FtsScope {
  const contactId = typeof scope.contactId === 'string' && scope.contactId.trim().length > 0 ? scope.contactId.trim() : null
  const platform = typeof scope.platform === 'string' ? scope.platform.trim().toLowerCase() : ''
  // 账号化会话 id 必须继续下传：Contact/Room 不区分登录账号，否则同一对端/群会跨账号互读。
  const sessionRef = typeof scope.sessionRef === 'string' ? scope.sessionRef.trim() : ''
  const groupId = typeof scope.groupId === 'string' ? scope.groupId.trim() : ''
  const surface = scope.surface
    ?? (platform === 'desktop' || platform === 'web' || platform === 'system' || platform === 'dsh'
      ? 'personal'
      : roomId !== null
        ? 'group'
        : contactId !== null
          ? 'private'
          : undefined)
  return {
    contactId,
    roomId,
    ...(sessionRef.length > 0 ? { sessionRef } : {}),
    ...(scope.qqAccountId !== undefined ? { qqAccountId: scope.qqAccountId } : {}),
    ...(platform.length > 0 ? { platform } : {}),
    ...(groupId.length > 0 ? { groupId } : {}),
    ...(surface === undefined
      ? { allowPersonal: false, allowContact: false, allowRoom: false }
      : { surface, ...(scope.allowPersonal === undefined ? {} : { allowPersonal: scope.allowPersonal }) }),
  }
}

function diaryAccessOf(scope: RecallScope, roomId: string | null): DerivedAccess {
  return { ...ftsScopeOf(scope, roomId), surface: scope.surface, isCurrent: scope.isCurrent }
}

/** The async Core entry point calls this after its read/audit boundary. */
export function recheckDiaryResults(db: Db, items: RecallItem[], scope: RecallScope): RecallItem[] {
  if (!items.some((item) => item.kind === 'diary')) return items
  const access = diaryAccessOf(scope, scope.roomId ?? resolveRoomId(db, scope.platform, scope.groupId))
  return items.filter((item) => item.kind !== 'diary' || readDiary(db, item.artifactId, item.revision, access) !== null)
}

export interface RecallItem {
  artifactId: string
  kind: string
  revision: number
  state: 'active' | 'challenged'
  /** challenged 才有：明确的争议说明，禁止只在自动注入时处理争议。 */
  statusNote?: string
  statement: string
  disclosure: 'public'
  confidence: string
  /** D5-B：只算 supports、按 independence_key 去重、只算当前 Revision。 */
  supportEvidenceCount: number
  updatedAt: string
  /** 非敏感关联摘要：只给事件类型与时间，不给 eventId / 正文 / Source id。 */
  relatedEvents: { type: string; at: string }[]
  /** v18：diary 条目的稳定 id（`kind === 'diary'` 时存在）；artifactId 也等于它，便于统一消费。 */
  diaryId?: string
  /** Present only for explicit time-bound recall. */
  history?: { recordedAt: string; knownAt: string; validFrom: string | null; validTo: string | null;
    evidence: Array<{ relation: string; count: number; firstKnownAt: string }>;
    events: Array<{ type: string; at: string; recordedAt: string }> }
  relatedMatch?: RecallGraphMatch
}

export interface RecallEngineQuery {
  text?: string
  query?: string
  kind?: string
  subject?: string
  limit?: number
  ranking?: 'diverse'
  matching?: 'expanded' | 'adaptive'
  related?: boolean
  /** 默认 true；显式 false 时只召回结构化记忆（自动注入路径用）。 */
  includeDiaries?: boolean
}

/** 内部拒绝计数：只进审计/调试，不得进入模型可见结果（R2 §6）。 */
export interface RecallRejections {
  missing: number
  stale: number
  state: number
  disclosure: number
  scope: number
}

/** 回库复核阶段被拒的单条候选（R4-B 回执用；不含正文，不含被 SQL 过滤掉的行）。 */
export interface RecallRejectedItem {
  artifactId: string
  revision: number
  reason: 'missing' | 'stale' | 'state' | 'disclosure'
}

/** 回执用的候选轨迹：rawRank = 检索原始序，finalRank = 准入后最终序。 */
export interface RecallCandidateTrace {
  artifactId: string
  revision: number
  rawRank: number | null
  eligible: boolean
  rejectReason: 'missing' | 'stale' | 'state' | 'disclosure' | 'mmr-budget' | 'mmr-conflict-budget' | 'related-budget' | 'coverage-budget' | null
  finalRank: number | null
}

export interface RecallEngineResult {
  items: RecallItem[]
  rejected: RecallRejections
  /** 回库复核被拒的明细；SQL 层被 scope/state/disclosure 过滤掉的候选不在里面（不该被回执复述）。 */
  rejectedItems: RecallRejectedItem[]
  /** R4-B 回执用：检索原始序与最终序分开记，回答「高相关为什么没进上下文」。 */
  candidates: RecallCandidateTrace[]
  searched: number
  recordedRangeApplied?: boolean
  evidenceMatched?: boolean
  /** R4-A：召回阶段是否没有任何合格候选（对外统一语义，见 RecallResult）。 */
  abstained: boolean
  abstainReason: RecallAbstainReason | null
}

/**
 * R4-A 对外召回结果（用户 m19725 冻结）。
 *
 * 只有「没有合格记忆」才是 abstention；数据库/查询异常继续抛错，
 * 不能被包装成正常的空召回。`results.length === 0` 不作为判断依据，
 * 调用方读 `abstained` 字段。
 */
export interface RecallResult<T = RecallItem> {
  results: T[]
  abstained: boolean
  abstainReason: RecallAbstainReason | null
  /** 只在 abstained 时给；Core 层唯一常量，工具层与 UI 只消费不复制。 */
  guidance?: string
  /** R4-A 不生成；R4-B 的 recall_runs 落地后再由真实 Run 填。 */
  runId?: string
}

export type RecallAbstainReason = 'no_eligible_results'

/** 空召回时给模型/用户的固定提示；Core 唯一副本。 */
export const RECALL_ABSTAIN_GUIDANCE =
  '这次没有找到可用的记忆。不要根据上下文猜测成「我记得」，也不要把空白补成一段关于对方的描述。'

export interface RecallEngineOptions {
  /** 默认 8；调用方（工具/面板）各自再做自己的上限 */
  limit?: number
  /** 多取多少倍候选再复核；默认 3，保证过滤后仍能补满 */
  overFetch?: number
  /** Owner configuration. These terms help locate applicable records. */
  aliases?: readonly (readonly string[])[]
  scopedAliases?: readonly ScopedRecallAliases[]
  now?: Date
}

export const RECALL_STATUS_NOTE = '该观点存在争议，不能作为确定事实'

const MAX_LIMIT = 20
const DEFAULT_LIMIT = 8

function clampLimit(value: unknown): number {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(Math.trunc(number), MAX_LIMIT))
}

interface HeadRow {
  artifact_id: string
  kind: string
  revision: number
  state: string
  statement: string
  disclosure: string
  confidence: string
  updated_at: string
}

interface LinkedEventRow {
  artifact_id: string
  type: string
  at: string
}

interface HistoricalRecall {
  artifactId: string | null
  knownAt: string
  validAt: number | null
  limit: number
}

export function readRecallHistory(input: RecallHistoryQuery, limit?: number): HistoricalRecall {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      (input.browse === true ? input.artifactId !== undefined :
        input.browse !== undefined || typeof input.artifactId !== 'string' || !/^art_[a-z0-9]{4,116}$/u.test(input.artifactId)) ||
      (input.knownAt === undefined && input.validAt === undefined)) {
    throw invalid('历史召回需要指定记忆 ID 或明确选择浏览，并提供至少一个时间')
  }
  const knownAt = input.knownAt === undefined ? Date.now() : parseIsoInstant(input.knownAt)
  const validAt = input.validAt === undefined ? null : parseIsoInstant(input.validAt)
  if (knownAt === null || (input.validAt !== undefined && validAt === null)) {
    throw invalid('历史召回时间必须使用包含时区的 ISO 时间')
  }
  return { artifactId: input.artifactId ?? null, knownAt: toIsoInstant(knownAt), validAt,
    limit: input.browse ? clampLimit(limit) : 1 }
}

function historyInterval(raw: string): { from: number; to: number | null } | null {
  let value: { validitySource?: unknown; validFrom?: unknown; validTo?: unknown }
  try { value = JSON.parse(raw) } catch { return null }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.validitySource !== 'specified') return null
  const from = parseIsoInstant(value.validFrom)
  const to = value.validTo == null ? null : parseIsoInstant(value.validTo)
  if (from === null || (value.validTo != null && to === null) || (to !== null && to <= from)) return null
  return { from, to }
}

/** Select the known snapshot before testing validity and current authority. */
export function recallHistoricalMemory(db: Db, history: HistoricalRecall, scope: RecallScope): RecallEngineResult {
  const access = diaryAccessOf(scope, scope.roomId ?? resolveRoomId(db, scope.platform, scope.groupId))
  const rejected: RecallRejections = { missing: 0, stale: 0, state: 0, disclosure: 0, scope: 0 }
  const items: RecallItem[] = []
  const candidates: RecallCandidateTrace[] = []
  if (derivedAccessCurrent(access)) {
    const visible = derivedArtifactVisible('a.artifact_id', 'r.revision', access)
    // The trigger edge has no timestamp. Only the revision's own recorded operation attests when it was linked.
    const eventVisible = derivedEventVisible('event', access)
    const pinned = history.artifactId ? [history.artifactId] : []
    const validAt = history.validAt === null ? null : toIsoInstant(history.validAt)
    const load = (window: number) => db.all<HeadRow & { created_at: string; temporal: string; evidence: string; historical_events: string }>(
      `WITH RECURSIVE snapshots AS MATERIALIZED (
       SELECT a.artifact_id, r.revision
         FROM artifacts a JOIN artifact_revisions r ON r.artifact_id=a.artifact_id
        WHERE ${history.artifactId ? 'a.artifact_id=? AND' : ''} r.revision=(
          SELECT MAX(h.revision) FROM artifact_revisions h WHERE h.artifact_id=a.artifact_id
            AND julianday(h.created_at)<=julianday(?)
        ) AND r.disclosure='public' AND r.state IN ('active','challenged')
          AND (? IS NULL OR (CASE WHEN json_valid(r.temporal) THEN
            json_extract(r.temporal,'$.validitySource')='specified'
            AND julianday(?)>=julianday(json_extract(r.temporal,'$.validFrom'))
            AND (json_extract(r.temporal,'$.validTo') IS NULL OR
              julianday(?)<julianday(json_extract(r.temporal,'$.validTo')))
            ELSE 0 END))
        ORDER BY julianday(r.created_at) DESC, a.artifact_id ASC LIMIT ?
       ), candidate_evidence AS (
         SELECT e.artifact_id, e.revision, e.relation, e.independence_key, e.source_id,
                julianday(e.created_at) AS linked_at
           FROM snapshots s JOIN artifact_evidence e USING(artifact_id,revision)
          WHERE julianday(e.created_at)<=julianday(?)
       ), provenance(root,id) AS (
         SELECT source_id, source_id FROM candidate_evidence
         UNION SELECT p.root, ref.value FROM provenance p JOIN sources q ON q.source_id=p.id
           JOIN json_each(CASE WHEN json_valid(q.quoted_source_refs) THEN q.quoted_source_refs ELSE '[]' END) ref
       ), available(root,arrived) AS (
         SELECT p.root, MAX(julianday(s.created_at))
           FROM provenance p LEFT JOIN sources s ON s.source_id=p.id
          GROUP BY p.root
         HAVING COUNT(*)=COUNT(julianday(s.created_at)) AND MAX(julianday(s.created_at))<=julianday(?)
       ), eligible_evidence AS (
         SELECT e.*, MAX(e.linked_at, p.arrived) AS known_at
           FROM candidate_evidence e JOIN available p ON p.root=e.source_id
       )
       SELECT a.artifact_id, a.kind, r.revision, r.state, r.statement, r.disclosure, r.confidence,
              r.created_at, r.updated_at, r.temporal,
              (SELECT json_group_array(json_object('relation', summary.relation, 'count', summary.n,
                'firstKnownAt', strftime('%Y-%m-%dT%H:%M:%fZ', summary.first_at))) FROM (
                SELECT relation, COUNT(DISTINCT independence_key) AS n, MIN(known_at) AS first_at
                  FROM eligible_evidence WHERE artifact_id=r.artifact_id AND revision=r.revision
                  GROUP BY relation ORDER BY relation
              ) summary) AS evidence,
              (SELECT json_group_array(json_object('type', entry.type, 'at', entry.at, 'recordedAt', entry.created_at))
                 FROM (
                   SELECT event.type, event.at, event.created_at
                     FROM artifact_trigger_events link JOIN events event ON event.event_id=link.event_id
                    WHERE link.artifact_id=r.artifact_id AND link.revision=r.revision
                      AND event.op_id=r.op_id AND r.op_id IS NOT NULL
                      AND julianday(event.at)<=julianday(?)
                      AND julianday(event.created_at)<=julianday(r.created_at)
                      AND NOT EXISTS (SELECT 1 FROM event_sources es WHERE es.event_id=event.event_id
                        AND NOT EXISTS (SELECT 1 FROM eligible_evidence evidence
                          WHERE evidence.artifact_id=r.artifact_id AND evidence.revision=r.revision
                            AND evidence.source_id=es.source_id))
                      AND (${eventVisible.sql})
                    ORDER BY julianday(event.created_at) DESC, event.event_id ASC LIMIT 2
                 ) entry) AS historical_events
         FROM snapshots s JOIN artifacts a USING(artifact_id)
         JOIN artifact_revisions r USING(artifact_id,revision)
        WHERE (${visible.sql})
          AND EXISTS (SELECT 1 FROM eligible_evidence WHERE artifact_id=a.artifact_id AND revision=r.revision)
        ORDER BY julianday(r.created_at) DESC, a.artifact_id ASC
        LIMIT ?`,
      [...pinned, history.knownAt, validAt, validAt, validAt, window,
        history.knownAt, history.knownAt, history.knownAt, ...eventVisible.params,
        ...visible.params, history.limit],
    )
    // A time window is an optimization only. If evidence or scope excludes the
    // newest rows, retry the complete ordered set before returning a short page.
    let rows = load(history.artifactId ? 1 : 64)
    if (!history.artifactId && rows.length < history.limit && derivedAccessCurrent(access)) rows = load(-1)
    for (const row of derivedAccessCurrent(access) ? rows : []) {
      const recordedAt = parseIsoInstant(row.created_at)
      const interval = historyInterval(row.temporal)
      // SQLite also accepts incomplete or rolled-over calendar dates. Keep strict validation on old rows.
      if (recordedAt === null || (history.validAt !== null && (!interval || history.validAt < interval.from ||
        (interval.to !== null && history.validAt >= interval.to)))) continue
      const challenged = row.state === 'challenged'
      const evidence = JSON.parse(row.evidence) as NonNullable<RecallItem['history']>['evidence']
      const events = (JSON.parse(row.historical_events) as NonNullable<RecallItem['history']>['events']).flatMap(event => {
        const occurred = parseIsoInstant(event.at)
        const persisted = parseIsoInstant(event.recordedAt)
        return occurred !== null && persisted !== null
          ? [{ type: event.type, at: toIsoInstant(occurred), recordedAt: toIsoInstant(persisted) }] : []
      })
      const updated = parseIsoInstant(row.updated_at)
      const known = Date.parse(history.knownAt)
      items.push({ artifactId: row.artifact_id, kind: row.kind, revision: row.revision,
        state: challenged ? 'challenged' : 'active', ...(challenged ? { statusNote: RECALL_STATUS_NOTE } : {}),
        statement: row.statement, disclosure: 'public', confidence: row.confidence,
        supportEvidenceCount: evidence.find(entry => entry.relation === 'supports')?.count ?? 0,
        updatedAt: updated !== null && updated <= known ? row.updated_at : toIsoInstant(recordedAt), relatedEvents: [],
        history: { recordedAt: toIsoInstant(recordedAt), knownAt: history.knownAt,
          validFrom: interval ? toIsoInstant(interval.from) : null,
          validTo: interval?.to == null ? null : toIsoInstant(interval.to), evidence, events } })
      candidates.push({ artifactId: row.artifact_id, revision: row.revision, rawRank: items.length, eligible: true,
        rejectReason: null, finalRank: items.length })
    }
  }
  return { items, candidates, rejected, rejectedItems: [], searched: items.length,
    abstained: items.length === 0, abstainReason: items.length === 0 ? 'no_eligible_results' : null }
}

function readHead(db: Db, artifactId: string): HeadRow | null {
  return (
    db.get<HeadRow>(
      `SELECT a.artifact_id, a.kind, r.revision, r.state, r.statement, r.disclosure,
              r.confidence, r.updated_at
         FROM artifacts a
         JOIN artifact_revisions r ON r.artifact_id = a.artifact_id
        WHERE a.artifact_id = ?
          AND r.revision = (SELECT max(revision) FROM artifact_revisions WHERE artifact_id = a.artifact_id)`,
      [artifactId],
    ) ?? null
  )
}

/** 批量取支持证据数（避免每条 Artifact 各查一次）。 */
function supportEvidenceCounts(db: Db, artifactIds: string[]): Map<string, number> {
  const counts = new Map<string, number>()
  if (artifactIds.length === 0) return counts
  const marks = artifactIds.map(() => '?').join(', ')
  const rows = db.all<{ artifact_id: string; n: number }>(
    `SELECT e.artifact_id AS artifact_id, COUNT(DISTINCT e.independence_key) AS n
       FROM artifact_evidence e
       JOIN artifact_revisions r ON r.artifact_id = e.artifact_id AND r.revision = e.revision
      WHERE e.relation = 'supports'
        AND e.artifact_id IN (${marks})
        AND r.revision = (SELECT max(revision) FROM artifact_revisions WHERE artifact_id = e.artifact_id)
      GROUP BY e.artifact_id`,
    artifactIds,
  )
  for (const row of rows) counts.set(row.artifact_id, Number(row.n) || 0)
  return counts
}

/** Read an explicitly shared personal memory revision. Capture and history remain private. */
export function readSharedPersonalMemory(db: Db, artifactId: string, revision: number) {
  const access = derivedArtifactVisible('a.artifact_id', 'r.revision', { surface: 'personal' })
  const row = db.get<HeadRow & { evidence: number }>(
    `SELECT a.artifact_id, a.kind, r.revision, r.state, r.statement, r.disclosure, r.confidence, r.updated_at,
       (SELECT COUNT(DISTINCT e.independence_key) FROM artifact_evidence e
         WHERE e.artifact_id=a.artifact_id AND e.revision=r.revision AND e.relation='supports') AS evidence
       FROM artifacts a JOIN artifact_revisions r ON r.artifact_id=a.artifact_id
      WHERE a.artifact_id=? AND r.revision=? AND r.revision=(SELECT MAX(h.revision) FROM artifact_revisions h WHERE h.artifact_id=a.artifact_id)
        AND r.disclosure='public' AND r.state IN ('active','challenged') AND (${access.sql})`,
    [artifactId, revision, ...access.params],
  )
  if (!row) return null
  const statement = Array.from(row.statement).slice(0, 800).join('')
  return { artifactId: row.artifact_id, kind: row.kind, revision: row.revision, state: row.state, statement,
    ...(row.state === 'challenged' ? { statusNote: RECALL_STATUS_NOTE } : {}),
    supportEvidenceCount: Number(row.evidence), truncated: statement.length < row.statement.length }
}

/** 批量取关联事件摘要（只 type/at，最多 2 条/条记忆，按时间倒序）。 */
function relatedEvents(db: Db, selected: readonly { artifactId: string; revision: number }[], access: DerivedAccess):
  Map<string, { type: string; at: string }[]> {
  const map = new Map<string, { type: string; at: string }[]>()
  if (selected.length === 0 || !derivedAccessCurrent(access)) return map
  const marks = selected.map(() => '(?, ?)').join(', ')
  const visible = derivedEventVisible('e', access)
  const rows = db.all<LinkedEventRow>(
    `WITH selected(artifact_id, revision) AS (VALUES ${marks})
     SELECT DISTINCT t.artifact_id AS artifact_id, e.type AS type, e.at AS at
       FROM selected s JOIN artifact_trigger_events t ON t.artifact_id=s.artifact_id AND t.revision=s.revision
       JOIN events e ON e.event_id = t.event_id
      WHERE s.revision=(SELECT MAX(r.revision) FROM artifact_revisions r WHERE r.artifact_id=s.artifact_id)
        AND (${visible.sql})
      ORDER BY e.at DESC, e.type ASC`,
    [...selected.flatMap(({ artifactId, revision }) => [artifactId, revision]), ...visible.params],
  )
  if (!derivedAccessCurrent(access)) return map
  for (const row of rows) {
    const list = map.get(row.artifact_id) ?? []
    if (list.length < 2) list.push({ type: row.type, at: row.at })
    map.set(row.artifact_id, list)
  }
  return map
}

export function recheckRecallEvents(db: Db, items: RecallItem[], scope: RecallScope): RecallItem[] {
  const attached = items.filter(item => item.relatedEvents.length > 0)
  if (attached.length === 0) return items
  const access = diaryAccessOf(scope, scope.roomId ?? resolveRoomId(db, scope.platform, scope.groupId))
  const visible = relatedEvents(db, attached, access)
  return items.map(item => {
    const allowed = visible.get(item.artifactId) ?? []
    const events = item.relatedEvents.filter(event => allowed.some(current => event.type === current.type && event.at === current.at))
    return events.length === item.relatedEvents.length ? item : { ...item, relatedEvents: events }
  })
}

/** Read the originally observed revisions through the same Scope predicates as retrieval. */
export function recheckRecallHeads(db: Db, candidates: readonly RecallCandidateTrace[], scope: RecallScope): Map<string, string> {
  const direct = candidates.filter(candidate => candidate.eligible && candidate.rawRank !== null)
  if (direct.length === 0) return new Map()
  const ftsScope = ftsScopeOf(scope, scope.roomId ?? resolveRoomId(db, scope.platform, scope.groupId))
  const subject = subjectScopeConditions(ftsScope)
  const visible = visibilityConditions({ scope: ftsScope })
  const rows = db.all<{ id: string; state: string }>(
    `WITH recalled(id, revision) AS (VALUES ${direct.map(() => '(?, ?)').join(', ')})
     SELECT r.artifact_id AS id, r.state FROM recalled
       JOIN artifacts a ON a.artifact_id = recalled.id
       JOIN artifact_revisions r ON r.artifact_id = recalled.id AND r.revision = recalled.revision
      WHERE r.revision = (SELECT MAX(head.revision) FROM artifact_revisions head WHERE head.artifact_id = r.artifact_id)
        AND r.disclosure = 'public' AND r.state IN ('active', 'challenged')
        ${subject.sql}
        ${visible.sql}
        ${andMemoryActive('a')}
        AND ${andHeadEvidenceSourcesActive('a', 'r.revision')}`,
    [...direct.flatMap(candidate => [candidate.artifactId, candidate.revision]), ...subject.params, ...visible.params],
  )
  return new Map(rows.map(row => [row.id, row.state]))
}

/** 无文本时的结构化列表：只按 head/准入/时间排序，不做任何子串匹配。 */
function listHeads(db: Db, query: RecallEngineQuery, scope: FtsScope, limit: number,
  evidence?: { text: string; access: DerivedAccess }): FtsHit[] {
  const states = FTS_DEFAULT_STATES
  const placeholders = states.map(() => '?').join(', ')
  const params: SqlParam[] = [...states]
  const conditions: string[] = []
  if (evidence) {
    // An exact supporting message can identify a differently worded current head.
    // Scan in insertion order so importing many messages at one timestamp never
    // sorts the full source table. Never infer a historical date from the row ID.
    const visible = derivedArtifactVisible('a.artifact_id', 'r.revision', evidence.access)
    conditions.push(`(a.artifact_id,r.revision) IN (
      SELECT e.artifact_id,e.revision FROM (
        SELECT source_id,text,origin FROM sources ORDER BY rowid DESC LIMIT 2048
      ) s JOIN artifact_evidence e ON e.source_id=s.source_id
      WHERE s.origin='user' AND s.text=? AND e.relation='supports'
        AND NOT EXISTS (SELECT 1 FROM artifact_evidence old
          WHERE old.artifact_id=e.artifact_id AND old.revision<e.revision AND old.source_id=e.source_id)
    ) AND (${visible.sql})`)
    params.push(evidence.text, ...visible.params)
  }
  if (query.kind) {
    conditions.push('a.kind = ?')
    params.push(query.kind)
  }
  const subjectFilter = subjectScopeConditions(scope)
  conditions.push(subjectFilter.sql.replace(/^AND\s+/, ''))
  params.push(...subjectFilter.params)
  const subject = typeof query.subject === 'string' ? query.subject.trim() : ''
  if (subject.length > 0) {
    conditions.push('json_valid(r.subject_refs) = 1 AND EXISTS (SELECT 1 FROM json_each(r.subject_refs) WHERE value = ?)')
    params.push(subject)
  }
  const visible = visibilityConditions({ scope })
  conditions.push(visible.sql.replace(/^AND\s+/, ''))
  params.push(...visible.params)
  params.push(limit)
  return db.all<FtsHit>(
    `SELECT a.artifact_id AS artifactId, a.kind AS kind, r.statement AS statement,
            r.state AS state, r.revision AS revision, r.disclosure AS disclosure, 0 AS score
       FROM artifacts a
       JOIN artifact_revisions r ON r.artifact_id = a.artifact_id
        AND r.revision = (SELECT max(revision) FROM artifact_revisions WHERE artifact_id = a.artifact_id)
      WHERE r.disclosure = 'public'
        AND r.state IN (${placeholders})
        AND ${conditions.join('\n        AND ')}
        ${andMemoryActive('a')}
        AND ${andHeadEvidenceSourcesActive('a', 'r.revision')}
      ORDER BY r.updated_at DESC, a.artifact_id ASC
      LIMIT ?`,
    params,
  )
}

/**
 * 统一召回入口。只读，不写库、不写审计表（Receipt 属 R4）。
 *
 * @param scope - 只能来自可信 RuntimeInput / Owner 授权；缺省 = 仅全局记忆。
 * @throws E_QUERY_TOO_LONG / E_QUERY_TOO_COMPLEX（来自 searchFts，调用方决定怎么转述）
 */
export function recallMemory(
  db: Db,
  query: RecallEngineQuery,
  scope: RecallScope = {},
  options: RecallEngineOptions = {},
): RecallEngineResult {
  const limit = clampLimit(query.limit ?? options.limit)
  const rawText = String(query.text ?? query.query ?? '').trim()
  const adaptive = query.matching === 'adaptive' && query.kind !== 'diary' && rawText.length > 0
  const expanded = adaptive || query.matching === 'expanded'
  const recorded = expanded ? recordedRecallQuery(rawText, options.now ?? new Date()) : { text: rawText }
  const { range, exact } = recorded
  const question = adaptive && !range && !exact ? adaptiveRecallQuestion(recorded.text) : undefined
  const text = question?.topic ?? recorded.text
  const overFetch = Math.max(1, options.overFetch ?? 3)
  const roomId = scope.roomId ?? resolveRoomId(db, scope.platform, scope.groupId)
  const ftsScope = ftsScopeOf(scope, roomId)
  const onlyDiaries = query.kind === 'diary'
  const wantDiaries = query.includeDiaries !== false
  const explicitDiversity = query.ranking === 'diverse' && text.length > 0 && !onlyDiaries
  const candidateLimit = explicitDiversity || expanded ? Math.min(60, limit * overFetch) : limit * overFetch
  const ftsOptions = { limit: candidateLimit, states: FTS_DEFAULT_STATES, scope: ftsScope,
    ...(range === undefined ? {} : { recorded: range }),
    ...(query.kind === undefined ? {} : { kind: query.kind }),
    ...(query.subject === undefined ? {} : { subject: query.subject }) }
  const expansion = expanded && !exact && !onlyDiaries && text.length > 0
    ? searchExpandedRecall(db, text, ftsOptions, options.aliases ?? [], false, options.scopedAliases) : undefined
  const constrained = expansion?.constrained === true
  const coverage = expansion && expansion.coverage.size > 0 ? expansion.coverage : undefined
  // Adaptive lookup also accepts the bounded conversational fallback when no
  // exact or alias lane matched. Never discard a qualifier to get a hit.
  if (!constrained && question && !question.constrained && expansion && !expansion.hits.length && !/[;；。!?！？\n].+\S/u.test(text)) {
    expansion.hits = searchFts(db, text, ftsOptions)
  }

  // 1) 候选：有线索走 FTS5 + BM25；没有线索走结构化列表（不是子串兜底）。
  const searched = onlyDiaries
    ? []
    : text.length > 0
      ? expansion?.hits ?? searchFts(db, text, { ...ftsOptions, exactOnly: exact })
      : listHeads(db, query, ftsScope, limit * overFetch)

  let evidenceMatched = false
  if (!constrained && !searched.length && !expansion?.excludedTopic && !onlyDiaries && !range && !exact && text.length >= 4 && text.length <= 256) {
    const access = diaryAccessOf(scope, roomId)
    if (derivedAccessCurrent(access)) {
      searched.push(...listHeads(db, query, ftsScope, candidateLimit, { text, access }))
      evidenceMatched = searched.length > 0
    }
  }

  const rejected: RecallRejections = { missing: 0, stale: 0, state: 0, disclosure: 0, scope: 0 }
  const rejectedItems: RecallRejectedItem[] = []
  const survivors: HeadRow[] = []
  const candidates: RecallCandidateTrace[] = []
  const seen = new Set<string>()
  for (const [index, hit] of searched.entries()) {
    const rawRank = index + 1
    // 同一个 artifact 可能因多个 FTS 行/口令重复出现；回执主键也按 artifact 去重。
    if (seen.has(hit.artifactId)) continue
    // 2) 回库重读 head：检索之后可能被 revise，候选字段不能当判定依据。
    const head = readHead(db, hit.artifactId)
    if (head === null) {
      rejected.missing += 1
      rejectedItems.push({ artifactId: hit.artifactId, revision: hit.revision, reason: 'missing' })
      candidates.push({ artifactId: hit.artifactId, revision: hit.revision, rawRank, eligible: false, rejectReason: 'missing', finalRank: null })
      continue
    }
    if (head.revision !== hit.revision) {
      rejected.stale += 1
      rejectedItems.push({ artifactId: hit.artifactId, revision: hit.revision, reason: 'stale' })
      candidates.push({ artifactId: hit.artifactId, revision: hit.revision, rawRank, eligible: false, rejectReason: 'stale', finalRank: null })
      continue
    }
    if (!FTS_DEFAULT_STATES.includes(head.state)) {
      rejected.state += 1
      rejectedItems.push({ artifactId: hit.artifactId, revision: hit.revision, reason: 'state' })
      candidates.push({ artifactId: hit.artifactId, revision: hit.revision, rawRank, eligible: false, rejectReason: 'state', finalRank: null })
      continue
    }
    if (head.disclosure !== 'public') {
      rejected.disclosure += 1
      rejectedItems.push({ artifactId: hit.artifactId, revision: hit.revision, reason: 'disclosure' })
      candidates.push({ artifactId: hit.artifactId, revision: hit.revision, rawRank, eligible: false, rejectReason: 'disclosure', finalRank: null })
      continue
    }
    seen.add(head.artifact_id)
    survivors.push(head)
    candidates.push({ artifactId: head.artifact_id, revision: head.revision, rawRank, eligible: true, rejectReason: null, finalRank: survivors.length })
    if (!explicitDiversity && !adaptive && !coverage && survivors.length >= limit) break
  }

  const related = new Map<string, RecallGraphMatch>()
  const clauses = expansion?.clauses ?? []
  const missing = clauses.filter((_, index) => !survivors.some(row => coverage?.get(row.artifact_id)?.has(index)))
  const followUp = question?.followUp || query.related === true
  const needLinks = question && !question.constrained && query.related !== false &&
    (followUp || missing.length > 0) && survivors.length < limit
  const diversify = explicitDiversity || (adaptive && (clauses.length > 1 || survivors.length > limit || !!needLinks))
  const graphRequested = adaptive ? needLinks : query.related === true
  if (!constrained && graphRequested && !expansion?.excludedTopic && range === undefined && !exact && text.length > 0 && limit > 1 && !onlyDiaries) {
    const budget = Math.min(8, Math.floor(limit / 2), adaptive ? limit - survivors.length : limit)
    const matches = recallGraph(db, survivors, diaryAccessOf(scope, roomId), budget, query)
      .filter(match => followUp || matchesUncoveredClause(match.node.statement, missing))
    survivors.splice(limit - matches.length, 0, ...matches.map(match => match.node))
    for (const { node, link } of matches) {
      related.set(node.artifact_id, link)
      candidates.push({ artifactId: node.artifact_id, revision: node.revision,
        rawRank: null, eligible: true, rejectReason: null, finalRank: null })
    }
  }
  let selected = related.size === 0 ? survivors : survivors.slice(0, limit)
  if (diversify || coverage || adaptive) {
    const ranking = rerankRecall(db, survivors, limit, { diversify, coverage })
    selected = ranking.items
    const finalRanks = new Map(selected.map((item, index) => [item.artifact_id, index + 1]))
    for (const candidate of candidates) {
      if (!candidate.eligible) continue
      candidate.finalRank = finalRanks.get(candidate.artifactId) ?? null
      candidate.rejectReason = ranking.omitted.get(candidate.artifactId) ?? null
    }
  } else if (related.size > 0) {
    const finalRanks = new Map(selected.map((item, index) => [item.artifact_id, index + 1]))
    for (const candidate of candidates) {
      if (!candidate.eligible) continue
      candidate.finalRank = finalRanks.get(candidate.artifactId) ?? null
      if (candidate.finalRank === null) candidate.rejectReason = 'related-budget'
    }
  }

  // 3) 批量补充：支持证据数 + 关联事件摘要（都是非敏感字段）。
  const ids = selected.map((row) => row.artifact_id)
  const counts = supportEvidenceCounts(db, ids)
  const events = relatedEvents(db, selected.map(row => ({ artifactId: row.artifact_id, revision: row.revision })), diaryAccessOf(scope, roomId))

  const items: RecallItem[] = selected.map((row) => ({
    artifactId: row.artifact_id,
    kind: row.kind,
    revision: row.revision,
    state: row.state === 'challenged' ? 'challenged' : 'active',
    ...(row.state === 'challenged' ? { statusNote: RECALL_STATUS_NOTE } : {}),
    statement: row.statement,
    disclosure: 'public',
    confidence: row.confidence,
    supportEvidenceCount: counts.get(row.artifact_id) ?? 0,
    updatedAt: row.updated_at,
    relatedEvents: events.get(row.artifact_id) ?? [],
    ...(related.has(row.artifact_id) ? { relatedMatch: related.get(row.artifact_id) } : {}),
  }))

  // 4) Diary：同一份查询分析、同一套 Scope 规则；不占 Receipt 候选（它是叙事，不是事实候选），
  //    也不参与证据计数——所以在 artifact 之后追加、总数仍受 limit 约束。
  if (!constrained && wantDiaries && !expansion?.excludedTopic && text.length > 0) {
    const remaining = onlyDiaries ? limit : Math.max(0, limit - items.length)
    if (remaining > 0) {
      try {
        const diaryHits = searchDiaryFts(
          db,
          expanded ? text.normalize('NFKC') : text,
          diaryAccessOf(scope, roomId),
          remaining,
          range,
        )
        for (const hit of diaryHits) {
          items.push({
            artifactId: hit.diaryId,
            diaryId: hit.diaryId,
            kind: 'diary',
            revision: hit.version,
            state: 'active',
            statusNote: '叙事记录，不是事实依据',
            statement: hit.body.replace(/\s+/gu, ' ').trim().slice(0, 160),
            disclosure: 'public',
            confidence: 'medium',
            supportEvidenceCount: 0,
            updatedAt: `${hit.localDate}T00:00:00.000Z`,
            relatedEvents: [],
          })
        }
      } catch {
        // 日记检索异常不影响结构化记忆的召回；空结果由调用方按 abstain 处理。
      }
    }
  }

  const eligibleCount = items.length
  return {
    items,
    rejected,
    rejectedItems,
    candidates,
    ...(range ? { recordedRangeApplied: true } : {}),
    ...(evidenceMatched ? { evidenceMatched: true } : {}),
    searched: searched.length + related.size,
    // 四种「全被排除」（无候选/限制/来源域/证据异常）在这里统一收敛为同一个外部原因；
    // 数据库/查询异常不经过这里，继续抛出。
    abstained: eligibleCount === 0,
    abstainReason: eligibleCount === 0 ? 'no_eligible_results' : null,
  }
}

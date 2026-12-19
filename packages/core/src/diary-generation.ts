// Diary v1 生成层（P2 Completion Batch 阶段 5）。
//
// 输入只读：当天的 events / artifact head revisions / 未解决 Tension。
// 输出是「确定性模板拼出的派生叙事」，不调用模型——v1 先保证可测、可复现、可追溯。
//
// 七种输入的处理（设计 §3）：
//   有内容 → 生成；无内容 → skipped 'no-content'；
//   未解决 Tension → 保留「还没落定」段并记 tension_refs；
//   新增证据但叙事无实质变化 → upsert 的 content_hash 相同，不新增版本；
//   历史证据修订 → source_digest 变化，追加新版本；
//   重复执行 → 幂等；中途失败 → 事务回滚（upsertDiary 内部已经把壳/版本/FTS 包在一起）。
import { createHash } from 'node:crypto'
import type { Db } from './adapter.js'
import { derivedAccessCurrent, derivedArtifactVisible, derivedEventVisible, derivedTensionVisible } from './derived-access.js'
import { decisionInputsVisible } from './decision-trace.js'
import { SCOPED_DIARY_ALGORITHM } from './diary-visibility.js'
import { readConfirmedGrowthChanges } from './growth-confirmation.js'
import { diaryActivityReceipts } from './activity-ledger.js'
import { diaryScopeKey, loadDiaryByKey, readDiary, resolveDiaryDate, upsertDiary, type DiaryScope, type DiarySourceRef } from './diary-store.js'
import {
  ACTOR_CORE,
  appendDecisionItems,
  createDecision,
  finalizeDecision,
  getDecision,
} from './decision-store.js'

export const DIARY_ALGORITHM_VERSION = SCOPED_DIARY_ALGORITHM

export interface GenerateDiaryInput {
  scope: DiaryScope
  /** 生成哪一天；默认取 now 在该时区下的当天。 */
  date?: string | null
  timezone?: string
  now?: Date
}

export interface DiaryGenerationResult {
  diaryId: string | null
  version: number | null
  created: boolean
  updated: boolean
  skipped?: 'no-content' | 'access-unavailable'
  sourceCount: number
  tensionCount: number
}

interface DayEvent {
  eventId: string
  at: string
  text: string
  type: string
}

interface DayArtifact {
  artifactId: string
  revision: number
  statement: string
  decision: number
}

interface OpenTension {
  tensionId: string
  version: number
  kind: string
  left: string
  right: string
  status: string
}

const MAX_EVENTS = 12
const MAX_ARTIFACTS = 8
const MAX_TENSIONS = 3

function clip(text: string, max: number): string {
  const value = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function scopeLabel(scope: DiaryScope): string {
  if (scope.contactId) return `你和 ${scope.contactId}`
  if (scope.roomId) return `群里（${scope.roomId}）`
  return '全局'
}

function clockOf(at: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(at))
  } catch {
    return at.slice(11, 16)
  }
}

function digestOf(body: string, refs: DiarySourceRef[], tensions: string[]): string {
  return createHash('sha256')
    .update(body)
    .update('|')
    .update(JSON.stringify(refs))
    .update('|')
    .update(JSON.stringify(tensions))
    .digest('hex')
}

/**
 * 生成（或更新）某一天的日记。
 *
 * 参数：
 *   - `scope`：归属范围（Contact / Room / 全局）；
 *   - `date`：YYYY-MM-DD；省略时按 `timezone` 取 now 的当天；
 *   - `timezone`：IANA 名，默认 `Asia/Shanghai`（不读机器本地时区）。
 *
 * 返回：`skipped:'no-content'` 表示当天没有任何可记内容（不生成虚假日记）。
 */
export async function generateDiary(db: Db, input: GenerateDiaryInput): Promise<DiaryGenerationResult> {
  if (!derivedAccessCurrent(input.scope)) return skipped(input.scope.surface === undefined ? 'no-content' : 'access-unavailable')
  const now = input.now ?? new Date()
  const timezone = (input.timezone ?? 'Asia/Shanghai').trim() || 'Asia/Shanghai'
  const { localDate, periodStart, periodEnd } = resolveDiaryDate(now, timezone, input.date?.trim() || undefined)

  const written = db.transaction(() => writeDiary(db, input.scope, localDate, periodStart, periodEnd, timezone, now), { important: true })
  if ('skipped' in written) return written
  if (written.created || written.updated) {
    await recordDiaryDecision(db, {
      diaryId: written.diaryId, version: written.version,
      refs: written.refs.map((ref) => ({ refType: ref.refType, refId: ref.refId, refRevision: ref.refRevision ?? null })),
      sourceDigest: written.sourceDigest, now: now.toISOString(),
    })
  }
  if (!readDiary(db, written.diaryId, written.version, input.scope)) return skipped('access-unavailable')
  return {
    diaryId: written.diaryId, version: written.version, created: written.created, updated: written.updated,
    sourceCount: written.refs.length, tensionCount: written.tensionCount,
  }
}

interface DiaryReviewEntry {
  text: string
  ref: DiarySourceRef
}

/** A daily or Monday–Sunday review rebuilt from currently visible evidence on every read. */
export function readDiaryReview(db: Db, input: GenerateDiaryInput & { period: 'day' | 'week' }) {
  const now = input.now ?? new Date()
  const timezone = input.timezone?.trim() || 'Asia/Shanghai'
  const selected = resolveDiaryDate(now, timezone, input.date?.trim() || undefined).localDate
  const firstDay = new Date(`${selected}T00:00:00Z`)
  if (input.period === 'week') firstDay.setUTCDate(firstDay.getUTCDate() - (firstDay.getUTCDay() + 6) % 7)
  const dates = Array.from({ length: input.period === 'week' ? 7 : 1 }, (_, index) => {
    const day = new Date(firstDay)
    day.setUTCDate(day.getUTCDate() + index)
    return day.toISOString().slice(0, 10)
  })
  if (!derivedAccessCurrent(input.scope)) return null
  const desktop = input.scope.surface === 'personal' && input.scope.platform === 'desktop'
  return db.transaction(() => {
    const days = dates.flatMap(date => {
      if (!derivedAccessCurrent(input.scope)) return []
      const { periodStart, periodEnd } = resolveDiaryDate(now, timezone, date)
      const events = loadDayEvents(db, periodStart, periodEnd, input.scope, true)
      const activities = desktop ? diaryActivityReceipts(db, now.getTime(),
        events.filter(event => event.type === 'action_result').map(event => event.eventId)) : []
      const receipts = new Map(activities.map(activity => [activity.eventId, activity]))
      const artifacts = loadDayArtifacts(db, periodStart, periodEnd, input.scope, true)
      const tensions = loadOpenTensions(db, periodStart, periodEnd, input.scope)
      const shell = input.period === 'day' ? loadDiaryByKey(db, diaryScopeKey(input.scope), date) : null
      const saved = shell && readDiary(db, shell.diaryId, shell.headVersion, input.scope)?.version
      const entry = (val: DayArtifact): DiaryReviewEntry => ({ text: clip(val.statement, 150),
        ref: { refType: 'artifact', refId: val.artifactId, refRevision: val.revision } })
      const decisions = artifacts.filter(row => row.decision).map(entry)
      const experiences: DiaryReviewEntry[] = []
      const seen = new Set(decisions.map(row => row.text))
      const candidates = [...events.map(row => {
        const receipt = receipts.get(row.eventId)
        const text = receipt ? `${receipt.evidence.result} · ${receipt.evidence.title || receipt.evidence.domain}` : row.text
        return { text: clip(text, 150), ref: { refType: 'event' as const, refId: row.eventId } }
      }),
        ...artifacts.filter(row => !row.decision).map(entry)]
      for (const candidate of candidates) {
        if (!candidate.text || seen.has(candidate.text)) continue
        seen.add(candidate.text)
        experiences.push(candidate)
      }
      const pending: DiaryReviewEntry[] = tensions.map(row => ({ text: `${clip(row.left, 70)} / ${clip(row.right, 70)}`,
        ref: { refType: 'tension', refId: row.tensionId, refRevision: row.version } }))
      const oneLine = (decisions[0] ?? experiences[0])?.text ?? null
      return oneLine || pending.length || saved ? [{ date, oneLine, experiences: experiences.slice(0, 4),
        ...(activities.length ? { activities } : {}),
        decisions: decisions.slice(0, 3), pending, saved: saved ? { revision: saved.version, body: saved.body.slice(0, 6_000) } : null }] : []
    })
    // This is a current projection, never materialized as evidence in the selected day.
    const currentUnderstanding = desktop
      ? readConfirmedGrowthChanges(db, { limit: 3, requirePersonalEvidence: true })
        .map(({ statement, decidedAt }) => ({ statement, decidedAt }))
      : []
    return derivedAccessCurrent(input.scope)
      ? { period: input.period, selected, start: dates[0] ?? selected, end: dates.at(-1) ?? selected, timezone, days,
          ...(currentUnderstanding.length ? { currentUnderstanding } : {}) } : null
  })
}

function skipped(reason: NonNullable<DiaryGenerationResult['skipped']>, tensionCount = 0) {
  return { diaryId: null, version: null, created: false, updated: false, skipped: reason, sourceCount: 0, tensionCount }
}

function writeDiary(db: Db, scope: DiaryScope, localDate: string, periodStart: number, periodEnd: number, timezone: string, now: Date) {
  const events = loadDayEvents(db, periodStart, periodEnd, scope)
  const artifacts = loadDayArtifacts(db, periodStart, periodEnd, scope)
  const tensions = loadOpenTensions(db, periodStart, periodEnd, scope)

  if (events.length === 0 && artifacts.length === 0) {
    return skipped('no-content', tensions.length)
  }

  const refs: DiarySourceRef[] = [
    ...artifacts.map((item) => ({
      refType: 'artifact' as const,
      refId: item.artifactId,
      refRevision: item.revision,
    })),
    ...events.map((item) => ({ refType: 'event' as const, refId: item.eventId, refRevision: null })),
    ...tensions.map((item) => ({ refType: 'tension' as const, refId: item.tensionId, refRevision: item.version })),
  ]
  const tensionRefs = tensions.map((item) => item.tensionId)

  const sections: string[] = []
  sections.push(`${localDate} · ${scopeLabel(scope)}`, '')
  if (events.length > 0) {
    sections.push('【这一天】')
    for (const event of events) {
      const text = event.type === 'action_result' ? clip(event.text, 60) : `你说：「${clip(event.text, 60)}」`
      sections.push(`- ${clockOf(event.at, timezone)} ${text} [${event.eventId}]`)
    }
    sections.push('')
  }
  if (artifacts.length > 0) {
    sections.push('【记下的事】')
    for (const item of artifacts) {
      sections.push(`- ${clip(item.statement, 120)} [${item.artifactId}@${item.revision}]`)
    }
    sections.push('')
  }
  if (tensions.length > 0) {
    sections.push('【还没落定】')
    for (const item of tensions) {
      sections.push(
        `- ${clip(item.left, 60)} 与 ${clip(item.right, 60)} 还没有对上（${item.kind}，状态 ${item.status}） [${item.tensionId}]`,
      )
    }
    sections.push('')
  }
  const body = sections.join('\n').trim()
  const contentHash = digestOf(body, refs, tensionRefs)
  const sourceDigest = createHash('sha256').update(JSON.stringify(refs)).digest('hex').slice(0, 32)

  if (!derivedAccessCurrent(scope)) return skipped('access-unavailable')
  const written = upsertDiary(db, {
    scope,
    localDate,
    periodStart,
    periodEnd,
    timezone,
    body,
    sourceRefs: refs,
    tensionRefs,
    algorithmVersion: DIARY_ALGORITHM_VERSION,
    contentHash,
    sourceDigest,
    now: now.toISOString(),
  })

  return { ...written, refs, sourceDigest, tensionCount: tensions.length }
}

function loadDayEvents(
  db: Db,
  start: number,
  end: number,
  scope: DiaryScope,
  review = false,
): DayEvent[] {
  const visible = derivedEventVisible('e', scope)
  return db.all<DayEvent>(
    `SELECT e.event_id AS eventId,e.at,e.text,e.type FROM events e
      WHERE e.kind='interaction' AND e.at>=? AND e.at<? AND (${visible.sql})
      ORDER BY CASE WHEN ?=1 AND e.type='action_result' THEN 0 ELSE 1 END, e.at, e.event_id LIMIT ?`,
    [new Date(start).toISOString(), new Date(end).toISOString(), ...visible.params, Number(review), MAX_EVENTS],
  )
}

function loadDayArtifacts(
  db: Db,
  start: number,
  end: number,
  scope: DiaryScope,
  review = false,
): DayArtifact[] {
  const visible = derivedArtifactVisible('r.artifact_id', 'r.revision', scope)
  const decision = review ? decisionVisible(scope) : { sql: '0', params: [] }
  return db.all<DayArtifact>(
    `SELECT r.artifact_id AS artifactId, r.revision, r.statement, (${decision.sql}) AS decision
       FROM artifact_revisions r
       JOIN artifacts a ON a.artifact_id = r.artifact_id
      WHERE r.created_at >= ? AND r.created_at < ?
        AND a.kind <> 'relationship'
        AND r.revision = (SELECT MAX(x.revision) FROM artifact_revisions x WHERE x.artifact_id = r.artifact_id)
        AND (${visible.sql})
      ORDER BY decision DESC, r.created_at, r.artifact_id LIMIT ?`,
    [...decision.params, new Date(start).toISOString(), new Date(end).toISOString(), ...visible.params, MAX_ARTIFACTS],
  )
}

function decisionVisible(scope: DiaryScope) {
  const inputs = decisionInputsVisible(scope)
  return { sql: `EXISTS (SELECT 1 FROM decision_runs run
    WHERE run.result_artifact_id=r.artifact_id AND run.result_revision=r.revision AND run.status='committed'
      AND run.kind IN ('stance', 'revise', 'review')
      AND (${inputs.sql}))`, params: inputs.params }
}

function loadOpenTensions(
  db: Db,
  start: number,
  end: number,
  scope: DiaryScope,
): OpenTension[] {
  const visible = derivedTensionVisible('t', scope)
  return db.all<OpenTension>(
    `SELECT t.tension_id AS tensionId,t.version,t.kind,t.status,t.left_statement AS "left",t.right_statement AS "right"
       FROM tension_versions t
      WHERE t.version = (SELECT MAX(x.version) FROM tension_versions x WHERE x.tension_id = t.tension_id)
        AND t.status IN ('open', 'investigating', 'parked')
        AND t.changed_at >= ? AND t.changed_at < ?
        AND (${visible.sql})
      ORDER BY t.changed_at,t.tension_id LIMIT ?`,
    [new Date(start).toISOString(), new Date(end).toISOString(), ...visible.params, MAX_TENSIONS],
  )
}

/**
 * Diary 生成 = 一次决策（kind='diary'）：来源是 Artifact/Event/Tension，结果是 diaryId + version。
 * 失败只 warn，不撤销已经成功持久化的 Diary——事实依据是写入本身，回执只是过程记录。
 */
async function recordDiaryDecision(
  db: Db,
  input: {
    diaryId: string
    version: number
    refs: Array<{ refType: string; refId: string; refRevision: number | null }>
    sourceDigest: string
    now: string
  },
): Promise<void> {
  try {
    const opId = `diary:${input.diaryId}:${input.version}`
    const shell = createDecision(db, {
      opId,
      kind: 'diary',
      actor: ACTOR_CORE,
      inputHash: input.sourceDigest,
      createdAt: input.now,
    })
    if (shell.created) {
      appendDecisionItems(
        db,
        shell.record.decisionId,
        input.refs.map((ref) => ({
          refType: ref.refType as 'artifact' | 'event' | 'tension' | 'source' | 'evidence' | 'diary',
          refId: ref.refId,
          refRevision: ref.refRevision,
        })),
        { now: () => input.now },
      )
    }
    const current = getDecision(db, shell.record.decisionId)
    if (current && current.run.status === 'pending') {
      finalizeDecision(
        db,
        shell.record.decisionId,
        {
          status: 'committed',
          reason: 'diary generated',
          resultDiaryId: input.diaryId,
          resultRevision: input.version,
        },
        { now: () => input.now },
      )
    }
  } catch (error) {
    process.stderr.write(`[psyche][diary] 决策回执写入失败（不影响日记）：${String(error)}\n`)
  }
}

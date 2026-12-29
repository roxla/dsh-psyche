/**
 * P6-1/P6-2：把「当前 internal 意愿」读成投影里的一行。
 *
 * 边界（P6-1 GPT 冻结 + P6-2 补充）：
 * - 只读，不写库、不推进状态、不产生行动。
 * - 只有可信绑定 Agent 才允许调用；调用方负责 persona 门控。
 * - 表不存在（P6-2 迁移前）或行非法时返回 null，由投影层整块省略。
 * - 证据撤销/失效时立即停止投影：任一证据 ID 在 sources/artifacts 均不存在则不返回。
 * - 同一时刻只取一条：score 最高、created_at 最新。
 */

import { seaHeadJoin } from './sea-visibility.js'
import type { Db } from './adapter.js'
import { derivedArtifactVisible, derivedSourceVisible } from 'dsh-psyche-core'

export const INTENTION_LINE_MAX_CHARS = 120

export interface IntentionContextRow {
  intention_id: string
  type: string
  statement: string
  evidence_json: string
  expires_at: number
}

export type IntentionContextDb = Partial<Pick<Db, 'get'>>

const SYSTEM_VOICE = /检测到|内部触发|系统播报|已生成/g

/**
 * 只保留「此刻想做什么」的自然表达，去掉系统播报腔与多余空白。
 * 不改变原句事实，只做长度与语气收缩。
 */
export function normalizeIntentionStatement(statement: string): string {
  const collapsed = statement
    .replace(SYSTEM_VOICE, '')
    .replace(/[：:，,\s]*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (collapsed.length <= INTENTION_LINE_MAX_CHARS) return collapsed
  return `${collapsed.slice(0, INTENTION_LINE_MAX_CHARS - 1)}…`
}

export function readPersonalIntention(db: IntentionContextDb, options: {
  now: number; personaId: string; target?: { intentionId: string; revision: number }
}): string | null {
  return personalStatement(db, options, 'internal')?.statement ?? null
}

/** Deferred and abandoned rows are for Owner history only. Execution always calls readPersonalIntention. */
export function personalDecisionHistory(db: Db, now: number) {
  const rows = db.all<{ intentionId: string; revision: number; status: 'deferred' | 'abandoned'; reason: string;
    updatedAt: number; reevaluateAt: number | null }>(
    `SELECT intention_id AS intentionId, revision, status, reason_code AS reason, updated_at AS updatedAt,
      reevaluate_at AS reevaluateAt FROM intentions WHERE persona_id='main' AND scope='personal'
      AND ((status='deferred' AND expires_at>?) OR (status='abandoned' AND terminal_at>=?))
      AND updated_at<=? ORDER BY updated_at DESC, intention_id LIMIT 12`, [now, now - 7 * 86400000, now])
  return rows.flatMap(row => {
    const statement = personalStatement(db, { now, personaId: 'main', target: row }, row.status)?.statement
    return statement ? [{ statement, status: row.status, reason: row.reason, updatedAt: row.updatedAt,
      reevaluateAt: row.status === 'deferred' ? row.reevaluateAt : null }] : []
  })
}

export interface IntentionProjection {
  intentionId: string
  revision: number
  evidenceDigest: string
  statement: string
}

export function personalIntentionProjection(db: Db, now: number): IntentionProjection | null {
  const row = personalStatement(db, { now, personaId: 'main' }, 'internal')
  return row && { ...row, statement: '此刻的念头：' + row.statement }
}

function personalStatement(db: IntentionContextDb, options: {
  now: number; personaId: string; target?: { intentionId: string; revision: number }
}, status: 'internal' | 'deferred' | 'abandoned'): IntentionProjection | null {
  const evidence = "CASE WHEN json_valid(i.evidence_json) AND substr(ltrim(i.evidence_json),1,1)='[' THEN i.evidence_json ELSE '[]' END"
  const target = options.target
  const access = { surface: 'personal' as const }
  const source = derivedSourceVisible('s.source_id', access)
  const artifact = derivedArtifactVisible('a.artifact_id', 'r.revision', access)
  const row = db.get?.<IntentionProjection>(
    `SELECT i.intention_id AS intentionId, i.revision, i.evidence_digest AS evidenceDigest, i.statement FROM intentions i
      WHERE i.persona_id = ? AND i.status = ? AND (i.status='abandoned' OR i.expires_at > ?) AND i.scope = 'personal'
        AND i.created_at <= ? AND i.updated_at <= ?
        ${target ? 'AND i.intention_id=? AND i.revision=?' : ''}
        AND length(trim(i.statement)) > 0 AND json_array_length(${evidence}) > 0
        AND (i.type <> 'recurring-theme' OR
          (SELECT COUNT(*) FROM json_each(${evidence}) j WHERE j.value GLOB 'theme:*') = 1)
        AND NOT EXISTS (
          SELECT 1 FROM json_each(${evidence}) j WHERE j.type <> 'text' OR NOT (
            (i.type='recurring-theme' AND j.value GLOB 'theme:*' AND EXISTS (
              SELECT 1 FROM artifacts a ${seaHeadJoin('a', 'r')}
              WHERE a.artifact_id=substr(j.value, instr(substr(j.value,7), ':') + 7)
                AND j.value='theme:' || r.revision || ':' || a.artifact_id AND r.state='active' AND (${artifact.sql})
            ))
            OR EXISTS (SELECT 1 FROM global_mood_history h
              WHERE h.persona_id = i.persona_id AND j.value = 'moodhist:' || h.history_id)
            OR EXISTS (SELECT 1 FROM sources s WHERE s.source_id = j.value AND (${source.sql}))
            OR EXISTS (SELECT 1 FROM artifacts a ${seaHeadJoin('a', 'r')}
              WHERE a.artifact_id = j.value AND (${artifact.sql}))
          )
        )
      ORDER BY i.score DESC, i.created_at DESC, i.intention_id ASC LIMIT 1`,
    [options.personaId, status, options.now, options.now, options.now, ...(target ? [target.intentionId, target.revision] : []),
      ...artifact.params, ...source.params, ...artifact.params],
  )
  const statement = row && normalizeIntentionStatement(row.statement)
  return row && statement ? { ...row, statement } : null
}

function parseEvidenceIds(json: string): string[] {
  try {
    const value = JSON.parse(json)
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []
  } catch {
    return []
  }
}

function evidenceStillExists(db: IntentionContextDb, evidenceIds: readonly string[]): boolean {
  if (typeof db.get !== 'function') return false
  for (const id of evidenceIds) {
    if (id.startsWith('moodhist:')) {
      const rowId = Number.parseInt(id.slice('moodhist:'.length), 10)
      if (!Number.isFinite(rowId)) return false
      const mood = db.get<{ ok: number }>(`SELECT 1 AS ok FROM global_mood_history WHERE history_id=? LIMIT 1`, [rowId])
      if (!mood) return false
      continue
    }
    if (id.startsWith('affecthist:')) {
      const rowId = Number.parseInt(id.slice('affecthist:'.length), 10)
      if (!Number.isFinite(rowId)) return false
      const affect = db.get<{ ok: number }>(
        `SELECT 1 AS ok FROM contact_affect_history WHERE history_id=? LIMIT 1`,
        [rowId],
      )
      if (!affect) return false
      continue
    }
    const source = db.get<{ ok: number }>(`SELECT 1 AS ok FROM sources WHERE source_id=? LIMIT 1`, [id])
    if (source) continue
    const artifact = db.get<{ ok: number }>(`SELECT 1 AS ok FROM artifacts WHERE artifact_id=? LIMIT 1`, [id])
    if (!artifact) return false
  }
  return true
}

/**
 * 读取最新 internal 意愿并渲染为一行；没有可信行时返回 null。
 * 异常一律当作「无」，不阻塞对话。
 */
export function readLatestIntentionLine(
  db: IntentionContextDb | null,
  options: { now: number; personaId: string; personalOnly?: boolean },
): string | null {
  if (db === null || typeof db.get !== 'function') return null
  try {
    if (options.personalOnly) {
      const statement = readPersonalIntention(db, options)
      return statement === null ? null : `此刻的念头：${statement}`
    }
    const row = db.get<IntentionContextRow>(
      `SELECT intention_id, type, statement, evidence_json, expires_at
         FROM intentions
        WHERE persona_id = ? AND status = 'internal' AND expires_at > ?
        ORDER BY score DESC, created_at DESC
        LIMIT 1`,
      [options.personaId, options.now],
    )
    if (!row || typeof row.statement !== 'string') return null
    const evidenceIds = parseEvidenceIds(row.evidence_json)
    if (evidenceIds.length === 0) return null
    if (!evidenceStillExists(db, evidenceIds)) return null
    const statement = normalizeIntentionStatement(row.statement)
    if (statement.length === 0) return null
    return `此刻的念头：${statement}`
  } catch {
    return null
  }
}

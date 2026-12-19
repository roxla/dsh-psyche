/**
 * C2-1a：有效轮的同源过滤、窗口过滤、时间可证明性与水位暂停。
 *
 * 这一组是「行为锁」，不是纯函数测试：每条都走 `planDigestJob()` 的真实入口，
 * 断言它建不建任务、水位动不动、诊断字段是否如实。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrate, openDatabase } from '../packages/core/dist/index.js'
import {
  claimDigestJob,
  completeDigestJob,
  compensateLateCaptureReviews,
  countLateCapturePending,
  hasQuarantinedSeal,
  legacyWatermark,
  planDigestJob,
  planEligibleDigestJob,
  registerLateSourceOnCapture,
  resumeDigestBacklog,
  successfulWatermark,
} from '../packages/core/dist/session-digest.js'
import { DIGEST_RANGE_VERSION } from '../packages/core/dist/index.js'
import { verifySealedJobInputs } from '../packages/core/dist/index.js'
import { recordExternalSource, requestExternalSourceDeletion } from '../packages/core/dist/external-source.js'
import {
  beginErase,
  completeErase,
  eraseProofDigest,
  eraseSourceContent,
  eraseStatusOf,
  requestErase,
} from '../packages/core/dist/external-source-erase.js'

const ERASE_OWNER = 'os:S-1-5-21-1000'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-digest-scope-'))

let passed = 0
let failed = 0

function eq<T>(actual: T, expected: T, label: string): void {
  try {
    assert.equal(actual, expected)
    passed += 1
    console.log(`  ok   ${label}`)
  } catch (error) {
    failed += 1
    console.log(`  FAIL ${label}`)
    console.log(String(error))
  }
}

const T0 = '2026-11-26T04:00:00.000Z'
const T1 = '2026-11-26T05:00:00.000Z'
const T2 = '2026-11-26T06:00:00.000Z'

const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
const db = opened.db
await migrate(db, quiet)

const eventMeta = '{"dsh":{"timeSource":"event"}}'
const captureMeta = '{"dsh":{"timeSource":"capture"}}'

db.run(
  `INSERT OR IGNORE INTO persona_config (persona_id, created_at, updated_at) VALUES ('main', ?, ?)`,
  [T0, T0],
)
db.run(
  `INSERT OR IGNORE INTO persona_config (persona_id, created_at, updated_at) VALUES ('other', ?, ?)`,
  [T0, T0],
)

function seedProject(projectId: string): void {
  db.run(
    `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
     VALUES (?, 'main', ?, 'active', ?, ?)`,
    [projectId, projectId, T0, T0],
  )
}

function seedBinding(bindingId: string, projectId: string, sessionRef: string, unboundAt: string | null): void {
  db.run(
    `INSERT INTO project_session_bindings (
       binding_id, project_id, persona_id, platform, session_ref, grant_generation,
       committed_to_seq, bound_at, unbound_at
     ) VALUES (?, ?, 'main', 'desktop', ?, 'gen-1', 0, ?, ?)`,
    [bindingId, projectId, sessionRef, T0, unboundAt],
  )
}

interface Row {
  readonly sourceId: string
  readonly sessionRef: string
  readonly turn: number
  readonly origin: 'user' | 'self'
  readonly persona?: string
  readonly platform?: string
  readonly at?: string
  readonly meta?: string
  readonly text?: string
}

function seedRow(row: Row): void {
  const platform = row.platform ?? 'desktop'
  const at = row.at ?? T1
  // 第 24 轮：QQ 来源除了 `timeSource='event'`，还要有与 captured_at 同刻的 `eventAt`，
  // 否则会被规划器判成「不可追溯的旧格式行」。夹具按真实写入的形状补上。
  let meta = row.meta ?? eventMeta
  if (platform === 'qq' && row.meta === undefined) {
    meta = JSON.stringify({ dsh: { timeSource: 'event', eventAt: at, receivedAt: at } })
  }
  db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
     VALUES (?, ?, ?, 'desktop', ?, ?, 'message', ?, ?, ?, ?, ?)`,
    [
      row.sourceId,
      row.persona ?? 'main',
      platform,
      row.sessionRef,
      row.origin,
      row.text ?? `第 ${row.turn} 轮`,
      meta,
      at,
      at,
      `turn@${row.turn}`,
    ],
  )
}

function seedTurn(sessionRef: string, turn: number, tag: string, options: Partial<Row> = {}): void {
  seedRow({ ...options, sourceId: `src_${tag}${turn}u`, sessionRef, turn, origin: 'user' })
  seedRow({ ...options, sourceId: `src_${tag}${turn}a`, sessionRef, turn, origin: 'self' })
}

console.log('[digest-scope] C2-1a 行为锁')

// ── 基线：8 轮同源、窗口内、时间可证明 → 正常建任务
seedProject('proj_ok')
seedBinding('bind_ok', 'proj_ok', 'sess-ok', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-ok', i, 'ok')
const ok = planDigestJob({
  db,
  bindingId: 'bind_ok',
  sessionRef: 'sess-ok',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(ok.status, 'ready', 'T0 基线：8 轮同源素材可以入队')
eq(ok.pendingTurns, 8, 'T0 基线：待摘要 8 轮')
eq(ok.diagnostics?.effectiveTurns, 8, 'T0 基线：诊断里的有效轮数是 8')
eq(ok.diagnostics?.candidateRows, 16, 'T0 基线：候选行数是 16（每轮两行）')

// ── T1/T2：其他 persona / platform 的行不计入
seedProject('proj_scope')
seedBinding('bind_scope', 'proj_scope', 'sess-scope', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-scope', i, 'scope')
// 7 轮噪声：人格不对、平台不对
for (let i = 9; i <= 15; i += 1) {
  seedTurn('sess-scope', i, 'p', { persona: 'other' })
  seedTurn('sess-scope', i, 'q', { platform: 'qq' })
}
const scope = planDigestJob({
  db,
  bindingId: 'bind_scope',
  sessionRef: 'sess-scope',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(scope.diagnostics?.effectiveTurns, 8, 'T1/T2：其他人格与其他平台的行都不计入有效轮')
eq(scope.diagnostics?.excluded.wrongPersona, 14, 'T1：诊断记录人格不符的行数（每轮两行）')
eq(scope.diagnostics?.excluded.wrongPlatform, 14, 'T2：诊断记录平台不符的行数（每轮两行）')

// ── T2b：QQ 旧格式行（只有 timeSource 标记、没有 eventAt）不能当候选
//
// 第 24 轮：历史 QQ 行可能把「接收时间」写进 captured_at 却标成 event，
// 规划器必须要求 eventAt 存在且与 captured_at 同刻，否则这类行会混进封存。
seedProject('proj_qq_legacy')
seedBinding('bind_qq_legacy', 'proj_qq_legacy', 'sess-qq-legacy', null)
for (let i = 1; i <= 8; i += 1) {
  seedTurn('sess-qq-legacy', i, 'qlegacy', {
    platform: 'qq',
    meta: JSON.stringify({ dsh: { timeSource: 'event' } }),
  })
}
const legacyQq = planDigestJob({
  db,
  bindingId: 'bind_qq_legacy',
  sessionRef: 'sess-qq-legacy',
  personaId: 'main',
  platform: 'qq',
  now: new Date(T2),
})
eq(legacyQq.status, 'below-threshold', 'T2b：缺 eventAt 的 QQ 旧行不足以成批')
const legacyJobs = db.get<{ n: number }>(
  `SELECT COUNT(*) AS n FROM digest_jobs WHERE binding_id = 'bind_qq_legacy'`,
)
eq(legacyJobs?.n ?? -1, 0, 'T2b：缺 eventAt 的 QQ 旧行不生成摘要作业')

// ── T3/T4：窗口外的行不计入
seedProject('proj_window')
seedBinding('bind_window', 'proj_window', 'sess-window', T2)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-window', i, 'w', { at: T1 })
// 3 轮早于 bound_at、2 轮晚于 unbound_at
for (let i = 9; i <= 11; i += 1) seedTurn('sess-window', i, 'early', { at: '2026-11-26T03:00:00.000Z' })
for (let i = 12; i <= 13; i += 1) seedTurn('sess-window', i, 'late', { at: T2 })
const windowed = planDigestJob({
  db,
  bindingId: 'bind_window',
  sessionRef: 'sess-window',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(windowed.diagnostics?.effectiveTurns, 8, 'T3/T4：窗口外的行不计入有效轮')
eq(windowed.diagnostics?.excluded.beforeWindow, 6, 'T3：早于窗口的行被计入 beforeWindow')
eq(windowed.diagnostics?.excluded.afterWindow, 4, 'T4：晚于窗口的行被计入 afterWindow')
eq(windowed.diagnostics?.window.to, T2, 'T4：窗口右端取解绑时刻')

// ── T5：时间不可证明的行不计入
seedProject('proj_time')
seedBinding('bind_time', 'proj_time', 'sess-time', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-time', i, 'time')
for (let i = 9; i <= 12; i += 1) seedTurn('sess-time', i, 'ct', { meta: captureMeta })
const timed = planDigestJob({
  db,
  bindingId: 'bind_time',
  sessionRef: 'sess-time',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(timed.diagnostics?.effectiveTurns, 8, 'T5：timeSource=capture 的轮不算有效轮')
eq(timed.diagnostics?.excluded.unverifiedTime, 8, 'T5：诊断记录不可证明的行数')
eq(timed.diagnostics?.legacyRows, 8, 'T5：legacyRows 只统计不可证明的行')

// ── T6：有历史水位 + 旧口径行 → 暂停自动消费，pendingTurns 为 null
seedProject('proj_pause')
seedBinding('bind_pause', 'proj_pause', 'sess-pause', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-pause', i, 'pause')
// 4 轮旧口径（capture 时间）+ 3 轮新口径
for (let i = 9; i <= 12; i += 1) seedTurn('sess-pause', i, 'old', { meta: captureMeta })
for (let i = 13; i <= 15; i += 1) seedTurn('sess-pause', i, 'new')
db.run(`UPDATE project_session_bindings SET committed_consumption_seq = 8 WHERE binding_id = 'bind_pause'`)
db.run(
  `INSERT INTO digest_jobs (
     job_id, binding_id, from_seq, to_seq, algorithm_version, status, attempts, created_at, updated_at
   ) VALUES ('job_pause_1', 'bind_pause', 1, 8, 'v1', 'succeeded', 1, ?, ?)`,
  [T0, T0],
)
const paused = planDigestJob({
  db,
  bindingId: 'bind_pause',
  sessionRef: 'sess-pause',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(paused.status, 'provenance-unverifiable', 'T6：有历史水位且存在旧口径行 → 暂停自动消费')
eq(paused.pendingTurns, null, 'T6：暂停时 pendingTurns 是 null，不能显示 0')
eq(paused.job, null, 'T6：暂停时不建任务')
const pauseWatermark = db.get<{ committed_consumption_seq?: number }>(
  `SELECT committed_consumption_seq FROM project_session_bindings WHERE binding_id = 'bind_pause'`,
)
eq(Number(pauseWatermark?.committed_consumption_seq ?? -1), 8, 'T6：暂停时水位不动')

// ── T7：没有历史时，旧口径行不阻塞（按可信事件行正常统计）
seedProject('proj_fresh')
seedBinding('bind_fresh', 'proj_fresh', 'sess-fresh', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-fresh', i, 'fresh')
for (let i = 9; i <= 10; i += 1) seedTurn('sess-fresh', i, 'fresh_old', { meta: captureMeta })
const fresh = planDigestJob({
  db,
  bindingId: 'bind_fresh',
  sessionRef: 'sess-fresh',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(fresh.status, 'ready', 'T7：新绑定没有历史水位，旧口径行不阻塞')
eq(fresh.diagnostics?.effectiveTurns, 8, 'T7：只按可证明的 8 轮统计')

// ── T8：只有问没有答的轮不进有效轮，但会出现在 missingSelfText
seedProject('proj_half')
seedBinding('bind_half', 'proj_half', 'sess-half', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-half', i, 'half')
seedRow({ sourceId: 'src_half9u', sessionRef: 'sess-half', turn: 9, origin: 'user' })
const half = planDigestJob({
  db,
  bindingId: 'bind_half',
  sessionRef: 'sess-half',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(half.diagnostics?.effectiveTurns, 8, 'T8：缺助手正文的轮不算有效轮')
eq(half.diagnostics?.excluded.missingSelfText, 1, 'T8：诊断把缺回复的轮记进 missingSelfText')

// ── T9：诊断里有 candidateTurns（窗口内去重轮数，不看同源/时间）
eq(ok.diagnostics?.candidateTurns, 8, 'T9：基线诊断的 candidateTurns 是窗口内去重轮数')

// ── T10：既无用户正文也无助手正文的轮单独归类（不与缺问/缺答重叠）
seedProject('proj_emptyreply')
seedBinding('bind_emptyreply', 'proj_emptyreply', 'sess-emptyreply', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-emptyreply', i, 'empty')
seedRow({ sourceId: 'src_empty9u', sessionRef: 'sess-emptyreply', turn: 9, origin: 'user', text: '' })
seedRow({ sourceId: 'src_empty9a', sessionRef: 'sess-emptyreply', turn: 9, origin: 'self', text: '' })
const empty = planDigestJob({
  db,
  bindingId: 'bind_emptyreply',
  sessionRef: 'sess-emptyreply',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(empty.diagnostics?.effectiveTurns, 8, 'T10：两边都没正文的轮不算有效轮')
eq(empty.diagnostics?.excluded.missingBothText, 1, 'T10：两边都缺记进 missingBothText')
eq(empty.diagnostics?.excluded.missingUserText, 0, 'T10：不算缺问（三档互斥）')
eq(empty.diagnostics?.excluded.missingSelfText, 0, 'T10：不算缺答（三档互斥）')

// ── T11：水位大于 0 但没有任务记录 → 仍不可比，暂停
seedProject('proj_water')
seedBinding('bind_water', 'proj_water', 'sess-water', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-water', i, 'water')
// 第 87/8 轮方案 B：唯一有效水位是消费序号水位。T11/T12 要造「已有历史」的夹具，
// 必须同时写旧列与消费水位——只写旧列的话，摘要路径根本不看它（已只读保留）。
db.run(
  `UPDATE project_session_bindings SET committed_consumption_seq = 8 WHERE binding_id = 'bind_water'`,
)
const waterOnly = planDigestJob({
  db,
  bindingId: 'bind_water',
  sessionRef: 'sess-water',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(waterOnly.status, 'provenance-unverifiable', 'T11：有水位但没有任务记录 → 仍判不可比')
eq(waterOnly.pendingTurns, null, 'T11：判不可比时 pendingTurns 为 null')

// ── T12：历史任务都是当前口径（v2）→ 允许续排，不误伤新任务
seedProject('proj_v2')
seedBinding('bind_v2', 'proj_v2', 'sess-v2', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-v2', i, 'v2')
db.run(`UPDATE project_session_bindings SET committed_consumption_seq = 8 WHERE binding_id = 'bind_v2'`)
// 第 87/8 轮方案 B：已成功的那批在真实流程里一定带着消费序号映射，夹具要照做。
db.run(
  `UPDATE project_session_bindings SET committed_consumption_seq = 8 WHERE binding_id = 'bind_v2'`,
)
for (let i = 1; i <= 8; i += 1) {
  db.run(
    `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
     VALUES ('bind_v2', 'sess-v2', ?, ?, ?)`,
    [`turn@${i}`, i, T0],
  )
}
db.run(
  `INSERT INTO digest_jobs (
     job_id, binding_id, from_seq, to_seq, algorithm_version, status, attempts, created_at, updated_at, mode
   ) VALUES ('job_v2_1', 'bind_v2', 1, 8, '${DIGEST_RANGE_VERSION}', 'succeeded', 1, ?, ?, 'range')`,
  [T0, T0],
)
for (let i = 9; i <= 16; i += 1) seedTurn('sess-v2', i, 'v2')
const v2 = planDigestJob({
  db,
  bindingId: 'bind_v2',
  sessionRef: 'sess-v2',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(v2.status, 'ready', 'T12：历史任务是当前口径 → 允许继续排任务')
eq(v2.pendingTurns, 8, 'T12：续排只算水位之后的 8 轮')

// ── T13：平台别名（生产写 dsh-session，绑定写 desktop）都能计入
seedProject('proj_alias')
seedBinding('bind_alias', 'proj_alias', 'sess-alias', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-alias', i, 'alias', { platform: 'dsh-session' })
const alias = planDigestJob({
  db,
  bindingId: 'bind_alias',
  sessionRef: 'sess-alias',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(alias.status, 'ready', 'T13：dsh-session 与 desktop 视为同一平台')
eq(alias.diagnostics?.effectiveTurns, 8, 'T13：别名平台的行正常计入有效轮')

// ── T14：时间形状不合法的行不参与计数（Source 仍保留），重复行不重复计轮
seedProject('proj_shape')
seedBinding('bind_shape', 'proj_shape', 'sess-shape', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-shape', i, 'shape')
seedRow({
  sourceId: 'src_shape9u',
  sessionRef: 'sess-shape',
  turn: 9,
  origin: 'user',
  at: '2026-11-26 05:00:00',
})
seedRow({
  sourceId: 'src_shape9a',
  sessionRef: 'sess-shape',
  turn: 9,
  origin: 'self',
  at: '2026-11-26 05:00:00',
})
const shaped = planDigestJob({
  db,
  bindingId: 'bind_shape',
  sessionRef: 'sess-shape',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
const keptRows = db.get<{ n?: number }>(
  `SELECT COUNT(*) AS n FROM sources WHERE session_ref = 'sess-shape' AND turn_id = 'turn@9'`,
)
eq(Number(keptRows?.n ?? 0), 2, 'T14：时间形状不合法的 Source 仍保留在库里')
eq(shaped.diagnostics?.effectiveTurns, 8, 'T14：形状不合法的行不计入有效轮')

// 重复采集：同一轮同源再写一条（不同 source_id）不应把有效轮算成两轮
seedRow({ sourceId: 'src_shape1u_dup', sessionRef: 'sess-shape', turn: 1, origin: 'user' })
const dup = planDigestJob({
  db,
  bindingId: 'bind_shape',
  sessionRef: 'sess-shape',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(dup.diagnostics?.effectiveTurns, 8, 'T14：重复采集的行不重复计轮')

// ── T15：形状正确但日期非法（第 72/8 轮第 1 条）必须被排除，不能只靠 GLOB 形状
seedProject('proj_illegal')
seedBinding('bind_illegal', 'proj_illegal', 'sess-illegal', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-illegal', i, 'illegal')
seedRow({
  sourceId: 'src_illegal9u',
  sessionRef: 'sess-illegal',
  turn: 9,
  origin: 'user',
  at: '2026-02-30T00:00:00.000Z',
})
seedRow({
  sourceId: 'src_illegal9a',
  sessionRef: 'sess-illegal',
  turn: 9,
  origin: 'self',
  at: '2026-02-30T00:00:00.000Z',
})
seedRow({
  sourceId: 'src_illegal10u',
  sessionRef: 'sess-illegal',
  turn: 10,
  origin: 'user',
  at: '2026-13-01T00:00:00.000Z',
})
seedRow({
  sourceId: 'src_illegal10a',
  sessionRef: 'sess-illegal',
  turn: 10,
  origin: 'self',
  at: '2026-13-01T00:00:00.000Z',
})
const illegal = planDigestJob({
  db,
  bindingId: 'bind_illegal',
  sessionRef: 'sess-illegal',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
const illegalKept = db.get<{ n?: number }>(
  `SELECT COUNT(*) AS n FROM sources WHERE session_ref = 'sess-illegal' AND turn_id IN ('turn@9','turn@10')`,
)
eq(Number(illegalKept?.n ?? 0), 4, 'T15：日期非法的 Source 仍保留在库里（不删不改）')
eq(illegal.diagnostics?.effectiveTurns, 8, 'T15：日期非法的行不计入有效轮')
eq(illegal.diagnostics?.legacyRows, 4, 'T15：日期非法的行按「不可信时间」计入 legacyRows')

// T16（第 73/8 轮第 2 条）：历史 Source 完全没有 timeSource 字段（metadata 为 NULL）时，
// 必须正确排除、计入 legacyRows，且不参与有效轮计数。
seedProject('proj_legacy_meta')
seedBinding('bind_legacy_meta', 'proj_legacy_meta', 'sess-legacy-meta', null)
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-legacy-meta', turn, 'lm')
db.run(
  `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
   VALUES ('src_legacy_meta_u9', 'main', 'desktop', 'desktop', 'sess-legacy-meta', 'user', 'message', '第 9 轮', '{}', ?, ?, 'turn-9')`,
  [T1, T1],
)
db.run(
  `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
   VALUES ('src_legacy_meta_s9', 'main', 'desktop', 'desktop', 'sess-legacy-meta', 'self', 'message', '第 9 轮回复', '{}', ?, ?, 'turn-9')`,
  [T1, T1],
)
const legacyMeta = planDigestJob({
  db,
  bindingId: 'bind_legacy_meta',
  sessionRef: 'sess-legacy-meta',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(legacyMeta.diagnostics?.effectiveTurns, 8, 'T16：完全没有 timeSource 的行不计入有效轮')
eq(legacyMeta.diagnostics?.legacyRows, 2, 'T16：完全没有 timeSource 的行计入 legacyRows')

// T17（C2-1b 第 1 条）：被取消的生成（interrupted）留下的半截正文不是「用户可见的最终
// 助手正文」，这一轮不算有效轮，单独记 interruptedSelf。
seedProject('proj_interrupted')
seedBinding('bind_interrupted', 'proj_interrupted', 'sess-interrupted', null)
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-interrupted', turn, 'it')
seedRow({
  sourceId: 'src_it9u',
  sessionRef: 'sess-interrupted',
  turn: 9,
  origin: 'user',
  text: '第 9 轮的问题',
})
seedRow({
  sourceId: 'src_it9a',
  sessionRef: 'sess-interrupted',
  turn: 9,
  origin: 'self',
  text: '被取消前吐出的半截',
  meta: JSON.stringify({ dsh: { timeSource: 'event', interrupted: true } }),
})
const interrupted = planDigestJob({
  db,
  bindingId: 'bind_interrupted',
  sessionRef: 'sess-interrupted',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(interrupted.diagnostics?.effectiveTurns, 8, 'T17：被取消的生成不计入有效轮')
eq(interrupted.diagnostics?.excluded?.interruptedSelf, 1, 'T17：被取消的生成记进 interruptedSelf')
eq(interrupted.diagnostics?.excluded?.missingSelfText, 0, 'T17：不算缺答（三档互斥）')

// T18（C2-1b 第 3 条）：一轮的行跨过绑定窗口边界（用户消息在窗口内、回复在解绑之后），
// 不能拼成一段经历——整轮排除，记 crossesBinding。
seedProject('proj_cross')
seedBinding('bind_cross', 'proj_cross', 'sess-cross', '2026-11-26T05:30:00.000Z')
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-cross', turn, 'cx')
seedRow({
  sourceId: 'src_cx9u',
  sessionRef: 'sess-cross',
  turn: 9,
  origin: 'user',
  at: '2026-11-26T05:20:00.000Z',
})
seedRow({
  sourceId: 'src_cx9a',
  sessionRef: 'sess-cross',
  turn: 9,
  origin: 'self',
  at: '2026-11-26T06:00:00.000Z',
})
const cross = planDigestJob({
  db,
  bindingId: 'bind_cross',
  sessionRef: 'sess-cross',
  personaId: 'main',
  platform: 'desktop',
  now: new Date('2026-11-26T07:00:00.000Z'),
})
eq(cross.diagnostics?.effectiveTurns, 8, 'T18：跨绑定边界的轮次不计入有效轮')
eq(cross.diagnostics?.excluded?.crossesBinding, 1, 'T18：跨绑定边界记进 crossesBinding')

// T19（第 76/8 轮第 1 条）：同一轮里先被取消、后来又生成了合法最终正文 —— 这一轮**是**
// 有效轮，不能因为中途出现过 interrupted 就被整轮否掉。
seedProject('proj_retry')
seedBinding('bind_retry', 'proj_retry', 'sess-retry', null)
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-retry', turn, 'rt')
seedRow({ sourceId: 'src_rt9u', sessionRef: 'sess-retry', turn: 9, origin: 'user', text: '第 9 轮' })
seedRow({
  sourceId: 'src_rt9a1',
  sessionRef: 'sess-retry',
  turn: 9,
  origin: 'self',
  text: '被取消的半截',
  meta: JSON.stringify({ dsh: { timeSource: 'event', interrupted: true } }),
})
seedRow({
  sourceId: 'src_rt9a2',
  sessionRef: 'sess-retry',
  turn: 9,
  origin: 'self',
  text: '重试后的完整回复',
})
const retry = planDigestJob({
  db,
  bindingId: 'bind_retry',
  sessionRef: 'sess-retry',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(retry.diagnostics?.effectiveTurns, 9, 'T19：取消后又成功生成，这一轮仍算有效轮')
eq(retry.diagnostics?.excluded?.interruptedSelf, 0, 'T19：有合法最终正文时不算 interruptedSelf')

// T20（第 76/8 轮第 2 条）：一轮里混有不可信时间的行 → 无法证明整轮归属，保守排除，
// 且不把落库时间当跨边界证据。
seedProject('proj_unprovable')
seedBinding('bind_unprovable', 'proj_unprovable', 'sess-unprovable', null)
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-unprovable', turn, 'up')
seedRow({ sourceId: 'src_up9u', sessionRef: 'sess-unprovable', turn: 9, origin: 'user' })
seedRow({
  sourceId: 'src_up9a',
  sessionRef: 'sess-unprovable',
  turn: 9,
  origin: 'self',
  meta: '{}',
})
const unprovable = planDigestJob({
  db,
  bindingId: 'bind_unprovable',
  sessionRef: 'sess-unprovable',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(unprovable.diagnostics?.effectiveTurns, 8, 'T20：含不可信时间的轮次不计入有效轮')
eq(unprovable.diagnostics?.excluded?.unprovableSpan, 1, 'T20：记进 unprovableSpan')

// T21（第 76/8 轮第 3 条）：算法版本升到 digest-v3 后，历史上由 digest-v2 产生的任务
// 与新口径不可比 → 判「不可解释」并暂停，不重算、不推进水位。
seedProject('proj_version')
seedBinding('bind_version', 'proj_version', 'sess-version', null)
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-version', turn, 'vr')
db.run(
  `INSERT INTO digest_jobs (job_id, binding_id, from_seq, to_seq, algorithm_version, status,
                            attempts, created_at, updated_at, mode)
   VALUES ('job_v2_old', 'bind_version', 1, 8, 'digest-v2', 'succeeded', 1, ?, ?, 'range')`,
  [T0, T0],
)
const versioned = planDigestJob({
  db,
  bindingId: 'bind_version',
  sessionRef: 'sess-version',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(versioned.status, 'provenance-unverifiable', 'T21：digest-v2 历史任务与 v3 不可比时暂停')
eq(versioned.pendingTurns, null, 'T21：暂停时 pendingTurns 为 null')

// T22（第 77/8 轮第 1 条）：有用户正文、助手回复为空 —— 这一轮不算有效轮，且不能混进
// 「两边都缺」。
seedProject('proj_blankreply')
seedBinding('bind_blankreply', 'proj_blankreply', 'sess-blankreply', null)
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-blankreply', turn, 'em')
seedRow({ sourceId: 'src_em9u', sessionRef: 'sess-emptyreply', turn: 9, origin: 'user', text: '第 9 轮' })
seedRow({ sourceId: 'src_em9a', sessionRef: 'sess-emptyreply', turn: 9, origin: 'self', text: '   ' })
const emptyReply = planDigestJob({
  db,
  bindingId: 'bind_emptyreply',
  sessionRef: 'sess-emptyreply',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(emptyReply.diagnostics?.effectiveTurns, 8, 'T22：空回复的轮次不计入有效轮')
eq(emptyReply.diagnostics?.excluded?.missingSelfText, 1, 'T22：记进 missingSelfText')
eq(emptyReply.diagnostics?.excluded?.missingBothText, 0, 'T22：不误记成两边都缺')

// T23（第 77/8 轮第 1 条）：委派子会话是独立 session_ref，父会话的计数不受它影响。
seedProject('proj_delegate')
seedBinding('bind_parent', 'proj_delegate', 'sess-parent', null)
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-parent', turn, 'pa')
// 子代理会话：5 轮完整对话，但**没有**自己的绑定。
for (let turn = 1; turn <= 5; turn += 1) seedTurn('sess-child', turn, 'ch')
const parent = planDigestJob({
  db,
  bindingId: 'bind_parent',
  sessionRef: 'sess-parent',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(parent.diagnostics?.effectiveTurns, 8, 'T23：子会话的轮次不计入父会话')
eq(parent.diagnostics?.candidateRows, 16, 'T23：候选行只统计父会话自己的行')

// T24（第 77/8 轮第 3 条）：旧版本（digest-v2）的待领取任务不会被继续消费。
seedProject('proj_pending_v2')
seedBinding('bind_pending_v2', 'proj_pending_v2', 'sess-pending-v2', null)
for (let turn = 1; turn <= 8; turn += 1) seedTurn('sess-pending-v2', turn, 'pv')
db.run(
  `INSERT INTO digest_jobs (job_id, binding_id, from_seq, to_seq, algorithm_version, status,
                            attempts, created_at, updated_at, mode)
   VALUES ('job_v2_pending', 'bind_pending_v2', 1, 8, 'digest-v2', 'pending', 0, ?, ?, 'range')`,
  [T0, T0],
)
const claimV2 = claimDigestJob({ db, now: new Date(T1) })
eq(claimV2 === null || claimV2.jobId !== 'job_v2_pending', true, 'T24：旧版本待领取任务不会被领走')

// T25（第 77/8 轮第 3 条）：旧版本的在途任务不能在完成时推进新口径水位。
const jobV2Running = db.get<{ job_id?: string }>(
  `SELECT job_id FROM digest_jobs WHERE job_id = 'job_v2_pending'`,
)
eq(jobV2Running !== undefined, true, 'T25：旧版本任务仍在库里')
db.run(
  `UPDATE digest_jobs SET status = 'running', claimed_at = ?, attempts = 1 WHERE job_id = 'job_v2_pending'`,
  [T1],
)
const completedV2 = completeDigestJob({
  db,
  jobId: 'job_v2_pending',
  attempts: 1,
  bodyJson: '{}',
  sourceIds: [],
  now: new Date(T2),
})
eq(completedV2.status, 'version-mismatch', 'T25：旧版本在途任务完成时被拒收')
const v2Row = db.get<{ status?: string }>(`SELECT status FROM digest_jobs WHERE job_id = 'job_v2_pending'`)
eq(String(v2Row?.status ?? ''), 'running', 'T25：拒收后状态不变（不写摘要、不动水位）')

// ── T26（第 80/8 轮第 4 条）：历史 `turn-N` 一律保守排除，且不因排除而从零重算水位
seedProject('proj_legacy_turn')
seedBinding('bind_legacy_turn', 'proj_legacy_turn', 'sess-legacy-turn', null)
for (let i = 1; i <= 8; i += 1) seedTurn('sess-legacy-turn', i, 'legacyok')
// 两条"历史身份"的行：塞进窗口内、时间可信，只是 turn_id 还是旧格式。
db.run(
  `INSERT INTO sources (
     source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata,
     captured_at, created_at, turn_id
   ) VALUES (?, 'main', 'desktop', 'desktop', 'sess-legacy-turn', ?, 'message', ?, ?, ?, ?, ?)`,
  ['src_legacy_turn9u', 'user', '旧身份第 9 轮', '{"dsh":{"timeSource":"event"}}', T1, T1, 'turn-9'],
)
db.run(
  `INSERT INTO sources (
     source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata,
     captured_at, created_at, turn_id
   ) VALUES (?, 'main', 'desktop', 'desktop', 'sess-legacy-turn', ?, 'message', ?, ?, ?, ?, ?)`,
  ['src_legacy_turn9a', 'self', '旧身份第 9 轮回复', '{"dsh":{"timeSource":"event"}}', T1, T1, 'turn-9'],
)
const legacyTurn = planDigestJob({
  db,
  bindingId: 'bind_legacy_turn',
  sessionRef: 'sess-legacy-turn',
  personaId: 'main',
  platform: 'desktop',
  now: new Date(T2),
})
eq(legacyTurn.status, 'ready', 'T26：稳定身份的 8 轮仍然可以入队')
eq(legacyTurn.diagnostics?.effectiveTurns, 8, 'T26：历史 turn-N 不计入有效轮')
eq(legacyTurn.diagnostics?.excluded?.unstableTurnId, 2, 'T26：历史 turn-N 计入 unstableTurnId')
eq(
  String(db.get<{ n?: number }>(`SELECT COUNT(*) AS n FROM sources WHERE session_ref = 'sess-legacy-turn'`)?.n ?? 0),
  '18',
  'T26：历史行仍保留在库里（不删不改）',
)


// ── T27（C2-2 第 80/8 轮第 2、3 条）：规划成功后素材与消费序号同事务封存
{
  const job = ok.job
  if (job === null) throw new Error('T0 应该有任务')
  const sealedJob = db.get<{
    from_consumption_seq: number | null
    to_consumption_seq: number | null
    input_count: number | null
    input_digest: string | null
  }>('SELECT from_consumption_seq, to_consumption_seq, input_count, input_digest FROM digest_jobs WHERE job_id = ?', [job.jobId])
  eq(sealedJob?.input_count, 16, 'T27 每轮两行素材，8 轮封存 16 行')
  eq(sealedJob?.from_consumption_seq, 1, 'T27 起始消费序号从 1 开始')
  eq(sealedJob?.to_consumption_seq, 8, 'T27 结束消费序号对应第 8 轮')
  eq(typeof sealedJob?.input_digest, 'string', 'T27 集合摘要已写入')

  const seqs = db.all<{ turn_id: string; consumption_seq: number }>(
    'SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = ? ORDER BY consumption_seq',
    ['bind_ok'],
  )
  eq(seqs.length, 8, 'T27 八轮各占一个消费序号')
  eq(seqs.map((row) => Number(row.consumption_seq)).join(','), '1,2,3,4,5,6,7,8', 'T27 消费序号连续且唯一')

  const inputs = db.all<{ source_id: string; ordinal: number; content_hash: string }>(
    'SELECT source_id, ordinal, content_hash FROM digest_job_inputs WHERE job_id = ? ORDER BY ordinal',
    [job.jobId],
  )
  eq(inputs.length, 16, 'T27 逐行素材都封存了')
  eq(inputs.map((row) => Number(row.ordinal)).join(','), Array.from({ length: 16 }, (_, i) => i + 1).join(','), 'T27 顺序号连续')
  eq(inputs.every((row) => /^[0-9a-f]{64}$/.test(String(row.content_hash))), true, 'T27 每行都有 64 位内容哈希')

  let updateRejected = false
  try {
    db.run('UPDATE digest_job_inputs SET content_hash = ? WHERE job_id = ?', ['x', job.jobId])
  } catch {
    updateRejected = true
  }
  eq(updateRejected, true, 'T27 封存后的素材行不允许修改')

  // 第 81/8 轮：只拒改、拒删还不够——必须证明封存之后也拒绝「追加新素材」。
  let insertRejected = false
  try {
    db.run(
      'INSERT INTO digest_job_inputs (job_id, source_id, ordinal, turn_id, content_hash) VALUES (?, ?, ?, ?, ?)',
      [job.jobId, 'src_extra', 99, 'turn@9', 'f'.repeat(64)],
    )
  } catch {
    insertRejected = true
  }
  eq(insertRejected, true, 'T27 封存后不允许再追加素材行')

  let deleteRejected = false
  try {
    db.run('DELETE FROM digest_job_inputs WHERE job_id = ?', [job.jobId])
  } catch {
    deleteRejected = true
  }
  eq(deleteRejected, true, 'T27 任务未取消时不允许删除封存素材')

  const again = planDigestJob({
    db,
    bindingId: 'bind_ok',
    sessionRef: 'sess-ok',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(
    again.status,
    'blocked-by-uncommitted-range',
    'T27 已有在途任务时不重复规划（在途区间占着消费序号，规划如实报阻塞）',
  )
  const after = db.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?',
    [job.jobId],
  )
  eq(Number(after?.n ?? 0), 16, 'T27 重复规划不会改写已封存素材')
}


// ── T28（C2-2 读取侧校验）：封存集合必须原样还在，任何不一致失败关闭
{
  const job = ok.job
  if (job === null) throw new Error('T0 应该有任务')
  eq(verifySealedJobInputs(db, job.jobId).ok, true, 'T28 封存完整时校验通过')

  // 素材缺失：删掉一条来源行（封存行仍在），校验必须失败关闭。
  db.run('DELETE FROM sources WHERE source_id = ?', ['src_ok1u'])
  const broken = verifySealedJobInputs(db, job.jobId)
  eq(broken.ok, false, 'T28 素材缺失时校验失败')
  eq(broken.ok === false ? broken.reason : '', 'row-mismatch', 'T28 失败原因是行不一致')
}

// ── T29（C2-2 第 82/8 轮）：领取与启动恢复两条入口都要失败关闭
{
  seedProject('proj_seal')
  seedBinding('bind_seal', 'proj_seal', 'sess-seal', null)
  for (let i = 1; i <= 8; i += 1) seedTurn('sess-seal', i, 'seal')
  const plannedSeal = planDigestJob({
    db,
    bindingId: 'bind_seal',
    sessionRef: 'sess-seal',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(plannedSeal.status, 'ready', 'T29 封存素材完整时可以入队')
  const sealJobId = plannedSeal.job?.jobId ?? ''

  // 素材被抹掉一行 → 逐行哈希对不上。
  // 注：`sources` 是 append-only（UPDATE 被触发器拒绝），所以封存失效在真实库里
  // 只能由「来源行被删除」触发（受控清理/外部删除），这里照同一条路径模拟。
  db.run('DELETE FROM sources WHERE source_id = ?', ['src_seal1u'])

  // 本文件前面还留着别的绑定的在途任务（没有封存集合的老任务），所以这里不假设
  // 「第一次领取就是这一条」：把队列领空，断言其中绝不出现封存失效的那条。
  const sealedFailedCount = (): number =>
    Number(
      db.get<{ n?: number | null }>(
        `SELECT COUNT(*) AS n FROM digest_jobs WHERE status = 'failed' AND error_code LIKE 'sealed_inputs_changed:%'`,
      )?.n ?? 0,
    )
  const drained: string[] = []
  for (let i = 0; i < 200; i += 1) {
    const before = sealedFailedCount()
    const claimed = claimDigestJob({ db, now: new Date(T2) })
    if (claimed !== null) {
      drained.push(claimed.jobId)
      continue
    }
    // 领取返回空有两种含义：队列真的空了，或者这一轮刚好冻结了一条坏任务。
    // 后者要继续领——否则冻结一次就把后面所有绑定的任务都挡住了。
    if (sealedFailedCount() > before) continue
    break
  }
  eq(drained.includes(sealJobId), false, 'T29 封存失效的任务不会被领取，素材不会交给模型')
  const sealRow = db.get<{ status: string | null; error_code: string | null; attempts: number | null }>(
    'SELECT status, error_code, attempts FROM digest_jobs WHERE job_id = ?',
    [sealJobId],
  )
  eq(sealRow?.status, 'failed', 'T29 封存失效的任务被冻结成 failed')
  eq(
    String(sealRow?.error_code ?? '').startsWith('sealed_inputs_changed:'),
    true,
    'T29 冻结原因带统一前缀，便于人工检索',
  )
  eq(String(sealRow?.error_code ?? ''), 'sealed_inputs_changed:row-mismatch', 'T29 冻结原因精确到行不一致')

  eq(claimDigestJob({ db, now: new Date(T2) }), null, 'T29 冻结后该绑定不再出现在领取队列里')

  eq(hasQuarantinedSeal(db, 'bind_seal'), true, 'T29 hasQuarantinedSeal 认出冻结的绑定')
  eq(hasQuarantinedSeal(db, 'bind_scope'), false, 'T29 无关绑定不受影响')

  const replannedSeal = planEligibleDigestJob({
    db,
    bindingId: 'bind_seal',
    sessionRef: 'sess-seal',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
    autoEnabled: true,
  })
  eq(replannedSeal.eligibility, 'sealed-inputs-quarantined', 'T29 冻结期间规划侧直接拒排')
  eq(replannedSeal.status, 'sealed-inputs-quarantined', 'T29 规划状态如实反映冻结')
  eq(replannedSeal.job, null, 'T29 冻结期间不建新任务')

  const watermark = db.get<{ committed_consumption_seq: number | null }>(
    'SELECT committed_consumption_seq FROM project_session_bindings WHERE binding_id = ?',
    ['bind_seal'],
  )
  eq(Number(watermark?.committed_consumption_seq ?? -1), 0, 'T29 冻结不推进水位')

  // 启动恢复路径：另一条绑定的在途任务素材被改动，恢复时必须当场冻结，而不是等领取。
  seedProject('proj_seal2')
  seedBinding('bind_seal2', 'proj_seal2', 'sess-seal2', null)
  for (let i = 1; i <= 8; i += 1) seedTurn('sess-seal2', i, 'seal2')
  const plannedSeal2 = planDigestJob({
    db,
    bindingId: 'bind_seal2',
    sessionRef: 'sess-seal2',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(plannedSeal2.status, 'ready', 'T29 第二条绑定先正常入队')
  const seal2JobId = plannedSeal2.job?.jobId ?? ''
  db.run('DELETE FROM sources WHERE source_id = ?', ['src_seal21a'])

  const resumed = resumeDigestBacklog({ db, now: new Date(T2), autoEnabled: true })
  // 前面两条在领取路径已被冻结，恢复只应再冻结这一条新的（不重复计数）。
  eq(resumed.quarantined, 1, 'T29 启动恢复只冻结还漏在途的坏任务，不重复计算已冻结的')
  const seal2Row = db.get<{ status: string | null; error_code: string | null }>(
    'SELECT status, error_code FROM digest_jobs WHERE job_id = ?',
    [seal2JobId],
  )
  eq(seal2Row?.status, 'failed', 'T29 恢复路径把坏掉的任务冻结成 failed')
  eq(
    String(seal2Row?.error_code ?? ''),
    'sealed_inputs_changed:row-mismatch',
    'T29 恢复路径的冻结原因与领取路径一致',
  )
  const resumedSeal2 = resumed.results.find((row) => row.bindingId === 'bind_seal2')
  eq(resumedSeal2?.status, 'sealed-inputs-quarantined', 'T29 恢复路径不给冻结绑定排新任务')
}

// ── T30（C2-2 第 82/8 轮 R1a–R1l）：消费序号映射与水位的不可变契约（Schema v44）
{
  const rejected = (label: string, fn: () => void): void => {
    let threw = false
    try {
      fn()
    } catch {
      threw = true
    }
    eq(threw, true, label)
  }

  seedProject('proj_seq')
  seedBinding('bind_seq', 'proj_seq', 'sess-seq', null)
  for (let i = 1; i <= 8; i += 1) seedTurn('sess-seq', i, 'seq')
  const plannedSeq = planDigestJob({
    db,
    bindingId: 'bind_seq',
    sessionRef: 'sess-seq',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(plannedSeq.status, 'ready', 'R1 基线：八轮素材正常入队并封存')

  const seqRows = db.all<{ turn_id: string; consumption_seq: number }>(
    'SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = ? ORDER BY consumption_seq',
    ['bind_seq'],
  )
  eq(seqRows.map((row) => Number(row.consumption_seq)).join(','), '1,2,3,4,5,6,7,8', 'R1 基线：序号从 1 连续到 8')

  rejected('R1a 已分配的消费序号不可被 UPDATE 改写', () => {
    db.run('UPDATE digest_turn_seq SET consumption_seq = 99 WHERE binding_id = ? AND turn_id = ?', ['bind_seq', 'turn@1'])
  })
  rejected('R1b 父绑定还在时不允许删映射', () => {
    db.run('DELETE FROM digest_turn_seq WHERE binding_id = ? AND turn_id = ?', ['bind_seq', 'turn@1'])
  })

  // R1i：「已解绑」不等于「可删」。unbound_at 非空的历史绑定仍受保护。
  db.run('UPDATE project_session_bindings SET unbound_at = ? WHERE binding_id = ?', [T2, 'bind_seq'])
  rejected('R1i 已解绑但仍保留的绑定，其映射依然不可删', () => {
    db.run('DELETE FROM digest_turn_seq WHERE binding_id = ? AND turn_id = ?', ['bind_seq', 'turn@1'])
  })
  // R1j：删父绑定会立刻让 R1i 的生效条件失效，等于绕过不可变性 → 一律拒绝。
  // 受控清理事务（带明确授权锚点）尚未实现，这里保持 fail-closed：宁可清理不了，
  // 也不要静默丢掉序号、让水位永远停在空洞前面。
  rejected('R1j 普通删除父绑定以绕过映射保护', () => {
    db.run('DELETE FROM project_session_bindings WHERE binding_id = ?', ['bind_seq'])
  })
  // R1m：`INSERT OR REPLACE` 少了「删冲突行」这一步的触发（SQLite 默认 recursive_triggers=0），
  // 于是父绑定能被整行换掉，水位跟着回到默认 0 —— 实测 v44 探针：水位 5 → 0、映射还在。
  // 连接层已开 recursive_triggers，删除侧保护对 REPLACE 同样生效（见 adapter.applyBasePragmas）。
  rejected('R1m 用 INSERT OR REPLACE 替换父绑定被拒（不得借 REPLACE 重置水位）', () => {
    db.run(
      `INSERT OR REPLACE INTO project_session_bindings (
         binding_id, project_id, persona_id, platform, session_ref, grant_generation,
         committed_to_seq, committed_consumption_seq, bound_at, unbound_at
       ) VALUES ('bind_seq', 'proj_seq', 'main', 'desktop', 'sess-seq', 'gen-2', 0, 0, ?, NULL)`,
      [T0],
    )
  })
  // R1c：GPT 第 82/8 轮要求「绑定被受控清理后映射可删」，第 83/8 轮裁定改为 UNSOPPORTED：
  // 不新增授权表、不提前启动 C3，保留原契约与恢复条件，清理能力移入人工队列。
  // 因此这里只锁「当前不存在任何合法清理路径」：绑定删不掉，映射也删不掉。
  const stillMapped = db.get<{ n?: number | null }>(
    'SELECT COUNT(*) AS n FROM digest_turn_seq WHERE binding_id = ?',
    ['bind_seq'],
  )
  eq(
    Number(stillMapped?.n ?? 0),
    8,
    'R1c 契约标记 UNSUPPORTED：无授权锚点，绑定与映射两端都 fail-closed',
  )
  db.run('UPDATE project_session_bindings SET unbound_at = NULL WHERE binding_id = ?', [T0])

  // R1g / R1d：只判「比 MAX 大」不够——跳号与乱序都会留下永久的空洞。
  rejected('R1g 从 8 直接跳到 10 被拒（不允许留空洞）', () => {
    db.run(
      `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
       VALUES (?, 'sess-seq', 'turn@10', 10, ?)`,
      ['bind_seq', T2],
    )
  })
  rejected('R1d 回填旧位置（插在已分配序号之间）被拒', () => {
    db.run(
      `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
       VALUES (?, 'sess-seq', 'turn@9', 5, ?)`,
      ['bind_seq', T2],
    )
  })

  // R1l：REPLACE 走「删冲突行 + 插」，递归触发器默认关闭时删除侧不报错，
  // 只能靠插入侧把这条写回路径堵死。
  rejected('R1l 用 INSERT OR REPLACE 改写已有轮次的映射被拒', () => {
    db.run(
      `INSERT OR REPLACE INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
       VALUES (?, 'sess-seq', 'turn@1', 9, ?)`,
      ['bind_seq', T2],
    )
  })

  // R1e：迟到素材只能拿新号，旧号一个都不许变。
  db.run(
    `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
     VALUES (?, 'sess-seq', 'turn@9', 9, ?)`,
    ['bind_seq', T2],
  )
  const afterLate = db.all<{ turn_id: string; consumption_seq: number }>(
    'SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = ? ORDER BY consumption_seq',
    ['bind_seq'],
  )
  eq(afterLate.length, 9, 'R1e 迟到素材按 +1 追加成功')
  eq(Number(afterLate[8]?.consumption_seq ?? 0), 9, 'R1e 迟到素材拿到的正是 9 号')
  eq(
    afterLate.slice(0, 8).map((row) => Number(row.consumption_seq)).join(','),
    '1,2,3,4,5,6,7,8',
    'R1e 旧轮次的序号一个都没变',
  )

  // R1h：首次分配必须是 1（空绑定的 MAX 视为 0）。
  seedProject('proj_seq2')
  seedBinding('bind_seq2', 'proj_seq2', 'sess-seq2', null)
  rejected('R1h 空绑定的首个序号不是 1 被拒', () => {
    db.run(
      `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
       VALUES (?, 'sess-seq2', 'turn@1', 2, ?)`,
      ['bind_seq2', T2],
    )
  })
  eq(
    (() => {
      try {
        db.run(
          `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
           VALUES (?, 'sess-seq2', 'turn@1', 1, ?)`,
          ['bind_seq2', T2],
        )
        return 'inserted'
      } catch {
        return 'rejected'
      }
    })(),
    'inserted',
    'R1h 首个序号是 1 时正常写入',
  )

  // R1k：消费水位只增不减。
  rejected('R1k 消费水位倒退被拒', () => {
    db.run('UPDATE project_session_bindings SET committed_consumption_seq = 2 WHERE binding_id = ?', ['bind_seq2'])
    db.run('UPDATE project_session_bindings SET committed_consumption_seq = 1 WHERE binding_id = ?', ['bind_seq2'])
  })
  db.run('UPDATE project_session_bindings SET committed_consumption_seq = 3 WHERE binding_id = ?', ['bind_seq2'])
  eq(
    Number(
      db.get<{ committed_consumption_seq?: number | null }>(
        'SELECT committed_consumption_seq FROM project_session_bindings WHERE binding_id = ?',
        ['bind_seq2'],
      )?.committed_consumption_seq ?? 0,
    ),
    3,
    'R1k 水位前进不受限',
  )

  // R1f（第 84/8 轮收紧到 fail-closed）：任务取消**不是**删除授权。
  // v43 的触发器只拒「非 cancelled」，等于把取消当成清理的充分条件；v46 改成一律不可删。
  // 这里锁的是：cancelled 之后素材仍在、映射仍在、两条删除都被拒——只改措辞不算收口。
  const seqJobId = plannedSeq.job?.jobId ?? ''
  db.run(`UPDATE digest_jobs SET status = 'cancelled' WHERE job_id = ?`, [seqJobId])
  rejected('R1f 任务已取消也不允许删除封存素材（cancelled 不是授权）', () => {
    db.run('DELETE FROM digest_job_inputs WHERE job_id = ?', [seqJobId])
  })
  const inputsAfterCancel = db.get<{ n?: number | null }>(
    'SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?',
    [seqJobId],
  )
  const sealedCount = db.get<{ input_count?: number | null }>(
    'SELECT input_count FROM digest_jobs WHERE job_id = ?',
    [seqJobId],
  )
  eq(
    Number(inputsAfterCancel?.n ?? 0),
    Number(sealedCount?.input_count ?? -1),
    'R1f 取消后封存素材原样保留（行数仍等于封存时的 input_count）',
  )
  const mappedAfterCancel = db.get<{ n?: number | null }>(
    'SELECT COUNT(*) AS n FROM digest_turn_seq WHERE binding_id = ?',
    ['bind_seq'],
  )
  eq(Number(mappedAfterCancel?.n ?? 0), 9, 'R1f 取消不牵连消费序号映射')
  rejected('R1f 取消之后映射依然不可删', () => {
    db.run('DELETE FROM digest_turn_seq WHERE binding_id = ? AND turn_id = ?', ['bind_seq', 'turn@2'])
  })
}

// ── T31（第 84/8 轮第 3 条）：P5 擦除 × 已封存素材 × 消费序号映射的组合场景
// 擦除是把 `sources.text` 改写成占位符（不是删行），所以它和「删来源」是两条不同的破坏路径：
// 逐行哈希算的是 text，改写正文同样会让封存集合对不上。
{
  seedProject('proj_erase')
  seedBinding('bind_erase', 'proj_erase', 'sess-erase', null)
  for (let i = 1; i <= 8; i += 1) seedTurn('sess-erase', i, 'erase')
  // 把其中一条轮次素材登记成「外部来源」，让它走 P5 擦除通道。
  recordExternalSource(db, {
    sourceId: 'src_erase1u',
    kind: 'web',
    provenance: 'test://c22-erase',
    disclosure: 'public',
    scope: 'personal',
    content: '第 1 轮',
    createdBy: ERASE_OWNER,
  })
  const plannedErase = planDigestJob({
    db,
    bindingId: 'bind_erase',
    sessionRef: 'sess-erase',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(plannedErase.status, 'ready', 'T31 组合场景：八轮素材入队并封存')
  const eraseJobId = plannedErase.job?.jobId ?? ''
  eq(verifySealedJobInputs(db, eraseJobId).ok, true, 'T31 封存当时校验通过')

  // 走真实的 P5 擦除通道改写这条素材的正文。
  requestExternalSourceDeletion(db, { sourceId: 'src_erase1u', by: ERASE_OWNER, action: 'delete', reason: 'T31' })
  const afterWithdrawal = completeDigestJob({ db, jobId: eraseJobId, attempts: 1, now: new Date(T2),
    sourceIds: [], bodyJson: '{}', autoEnabled: false })
  eq(afterWithdrawal.status, 'authorization-changed', 'T31 未提交来源列表也要复核真实封存输入')
  requestErase(db, { sourceId: 'src_erase1u', by: ERASE_OWNER })
  beginErase(db, { sourceId: 'src_erase1u', by: ERASE_OWNER })
  const eraseProof = eraseSourceContent(db, { sourceId: 'src_erase1u', by: ERASE_OWNER })
  completeErase(db, { sourceId: 'src_erase1u', by: ERASE_OWNER, proofDigest: eraseProofDigest(eraseProof) })
  eq(eraseStatusOf(db, 'src_erase1u'), 'erased', 'T31 P5 擦除完成')

  const afterErase = verifySealedJobInputs(db, eraseJobId)
  eq(afterErase.ok, false, 'T31 擦除之后封存校验失败关闭')
  eq(afterErase.ok === false ? afterErase.reason : '', 'row-mismatch', 'T31 失败原因是逐行哈希对不上')

  // 队列里还有别的绑定的在途任务，所以要领空队列才能看到这条被冻结（同 T29 的理由）。
  const erasedFailedCount = (): number =>
    Number(
      db.get<{ n?: number | null }>(
        `SELECT COUNT(*) AS n FROM digest_jobs WHERE status = 'failed' AND error_code LIKE 'sealed_inputs_changed:%'`,
      )?.n ?? 0,
    )
  const drainedErase: string[] = []
  for (let i = 0; i < 200; i += 1) {
    const before = erasedFailedCount()
    const claimed = claimDigestJob({ db, now: new Date(T2) })
    if (claimed !== null) {
      drainedErase.push(claimed.jobId)
      continue
    }
    if (erasedFailedCount() > before) continue
    break
  }
  eq(
    drainedErase.includes(eraseJobId),
    false,
    'T31 擦除后该任务不会被领取，占位符不会交给模型',
  )

  const erasedJobRow = db.get<{ status: string | null; error_code: string | null }>(
    'SELECT status, error_code FROM digest_jobs WHERE job_id = ?',
    [eraseJobId],
  )
  eq(erasedJobRow?.status, 'failed', 'T31 领到该任务时被冻结，不会把占位符喂给模型')
  eq(
    String(erasedJobRow?.error_code ?? ''),
    'sealed_inputs_changed:row-mismatch',
    'T31 冻结原因与删来源那条路径一致',
  )

  const mappedAfterErase = db.get<{ n?: number | null }>(
    'SELECT COUNT(*) AS n FROM digest_turn_seq WHERE binding_id = ?',
    ['bind_erase'],
  )
  eq(Number(mappedAfterErase?.n ?? 0), 8, 'T31 擦除素材不牵连消费序号映射')
  let mappedDeleteRejected = false
  try {
    db.run('DELETE FROM digest_turn_seq WHERE binding_id = ? AND turn_id = ?', ['bind_erase', 'turn@1'])
  } catch {
    mappedDeleteRejected = true
  }
  eq(mappedDeleteRejected, true, 'T31 擦除之后映射依然不可删')
  const inputsAfterErase = db.get<{ n?: number | null }>(
    'SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?',
    [eraseJobId],
  )
  eq(Number(inputsAfterErase?.n ?? 0), 16, 'T31 擦除之后封存素材行原样保留（擦的是 sources.text）')
}

// ── T32（C2-2 第 85/8 轮 R2）：迟到素材与重复消费保护
//
// GPT 给的七行场景表，这里锁住其中能在 Core 单测里证明的四行：
//   1 已封存轮次收到迟到素材 → 原封存不变 + 持久化登记待复查
//   2 已消费轮次收到迟到素材 → 登记待复查、不回退水位
//   3 尚未分配序号的迟到轮次 → 不插入旧区间（映射条数不变）
//   6 同一 turn_id 下不同事件 → 正常保留、不得一律拒绝
// 第 4、5 行（同内容幂等 / 不同内容 E_CAPTURE_CONFLICT）由采集侧锁住：
// test/capture.ts:86、test/capture-concurrent.ts:116-143。第 7 行由 T28/T29/T31 覆盖。
{
  seedProject('proj_late')
  seedBinding('bind_late', 'proj_late', 'sess-late', null)
  for (let i = 1; i <= 8; i += 1) seedTurn('sess-late', i, 'late')

  const plannedLate = planDigestJob({
    db,
    bindingId: 'bind_late',
    sessionRef: 'sess-late',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  const lateJobId = plannedLate.job?.jobId ?? ''
  eq(plannedLate.status, 'ready', 'T32 基线：八轮素材先正常封存')
  eq(plannedLate.latePendingReview ?? 0, 0, 'T32 基线：首次封存没有迟到素材可登记')

  const claimedLate = claimDigestJob({ db, now: new Date(T2) })
  const lateSourceIds = db
    .all<{ source_id: string }>('SELECT source_id FROM sources WHERE session_ref = ?', ['sess-late'])
    .map((row) => row.source_id)
  const completedLate = completeDigestJob({
    db,
    jobId: lateJobId,
    attempts: claimedLate?.attempts ?? 0,
    bodyJson: '{"summary":"late"}',
    sourceIds: lateSourceIds,
    now: new Date(T2),
  })
  eq(completedLate.status, 'completed', 'T32 基线：任务正常提交、水位前推')

  const watermarkBefore = db.get<{ committed_to_seq: number; committed_consumption_seq: number }>(
    'SELECT committed_to_seq, committed_consumption_seq FROM project_session_bindings WHERE binding_id = ?',
    ['bind_late'],
  )
  eq(Number(watermarkBefore?.committed_to_seq ?? 0), 0, 'T32 基线：旧轮号水位保持只读（不再推进）')
  eq(Number(watermarkBefore?.committed_consumption_seq ?? 0), 8, 'T32 基线：消费序号水位推到 8')

  // 场景 1+2：已消费的第 1 轮又来一条用户消息（同一 turn_id、不同事件）。
  seedRow({ sourceId: 'src_late1u_extra', sessionRef: 'sess-late', turn: 1, origin: 'user', text: '迟到补充' })
  const afterLate = planDigestJob({
    db,
    bindingId: 'bind_late',
    sessionRef: 'sess-late',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(afterLate.latePendingReview ?? 0, 1, 'R2-1 迟到素材被登记待复查（1 条）')

  const lateQuarantine = db.all<{ source_id: string; reason: string }>(
    `SELECT source_id, reason FROM quarantined_sources WHERE source_id LIKE 'src_late%' ORDER BY source_id`,
  )
  eq(
    lateQuarantine.map((row) => `${row.source_id}:${row.reason}`).join(','),
    'src_late1u_extra:late-capture-after-seal',
    'R2-1 待复查落成持久化记录，reason 可辨认',
  )
  eq(
    Number(db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM sources WHERE source_id = 'src_late1u_extra'`)?.n ?? 0),
    1,
    'R2-1 迟到素材本身保留（登记不是删除）',
  )
  eq(
    JSON.stringify(verifySealedJobInputs(db, lateJobId)),
    JSON.stringify({ ok: true }),
    'R2-1 原封存集合不变：迟到素材没有被塞进已封批次',
  )
  eq(
    Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?', [lateJobId])?.n ?? 0),
    16,
    'R2-1 封存素材行数仍是 16（迟到素材没有追加）',
  )

  const watermarkAfter = db.get<{ committed_to_seq: number; committed_consumption_seq: number }>(
    'SELECT committed_to_seq, committed_consumption_seq FROM project_session_bindings WHERE binding_id = ?',
    ['bind_late'],
  )
  eq(Number(watermarkAfter?.committed_to_seq ?? 0), 0, 'R2-2 旧轮号水位仍保持只读（迟到也不改它）')
  eq(Number(watermarkAfter?.committed_consumption_seq ?? 0), 8, 'R2-2 迟到素材不回退消费序号水位')

  // 场景 3：迟到素材不得插进旧区间——映射仍是 1..8，不因迟到多出一条。
  const lateMapping = db.all<{ turn_id: string; consumption_seq: number }>(
    'SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = ? ORDER BY consumption_seq',
    ['bind_late'],
  )
  eq(
    lateMapping.map((row) => Number(row.consumption_seq)).join(','),
    '1,2,3,4,5,6,7,8',
    'R2-3 迟到素材不插入旧区间，消费序号仍连续 1..8',
  )

  // 幂等：同一条迟到素材重复规划不会重复登记。
  const againLate = planDigestJob({
    db,
    bindingId: 'bind_late',
    sessionRef: 'sess-late',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(againLate.latePendingReview ?? 0, 0, 'R2-4 重复规划不重复登记待复查')
  eq(
    Number(
      db.get<{ n?: number | null }>(
        `SELECT COUNT(*) AS n FROM quarantined_sources WHERE source_id LIKE 'src_late%'`,
      )?.n ?? 0,
    ),
    1,
    'R2-4 待复查记录仍是 1 条（幂等）',
  )

  // 场景 6：同一 turn_id 下的不同事件正常保留——它们只是「来得晚」，
  // 不是「被改写」，所以原行一条不少。
  eq(
    Number(db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM sources WHERE session_ref = 'sess-late' AND turn_id = 'turn@1'`)?.n ?? 0),
    3,
    'R2-6 同一 turn_id 下不同事件都保留（用户/自己/迟到各一条）',
  )
}

// ── T33（第 86/8 轮第 2、3 条）：登记入口与 R2a–R2f 行为锁
//
// GPT 指出 T32 只证明了「已消费轮次的迟到素材」，其余场景与「登记不能只依赖下一次规划」
// 都没锁。这里补两个真实入口：采集时逐行检测（registerLateSourceOnCapture）与启动补偿
// （compensateLateCaptureReviews），并用 R2a–R2f 六条锁住边界。
{
  seedProject('proj_r2b')
  seedBinding('bind_r2b', 'proj_r2b', 'sess-r2b', null)
  for (let i = 1; i <= 8; i += 1) seedTurn('sess-r2b', i, 'r2b')

  const plannedR2b = planDigestJob({
    db,
    bindingId: 'bind_r2b',
    sessionRef: 'sess-r2b',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  const r2bJobId = plannedR2b.job?.jobId ?? ''
  eq(plannedR2b.status, 'ready', 'T33 基线：八轮正常封存')

  const r2bLateCount = () =>
    Number(
      db.get<{ n?: number | null }>(
        `SELECT COUNT(*) AS n FROM quarantined_sources WHERE source_id LIKE 'src_r2b%'`,
      )?.n ?? 0,
    )
  const r2bSealedCount = () =>
    Number(
      db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?', [
        r2bJobId,
      ])?.n ?? 0,
    )

  // R2a：任务已封存但还没被领取（pending）。
  seedRow({
    sourceId: 'src_r2b_planlate',
    sessionRef: 'sess-r2b',
    turn: 3,
    origin: 'user',
    at: '2026-11-26T07:00:00.000Z',
    text: '规划之后才出现的迟到素材',
  })
  eq(
    registerLateSourceOnCapture({ db, sourceId: 'src_r2b_planlate', now: new Date(T2) }),
    1,
    'R2a 已规划未领取时收到迟到素材：采集入口立刻登记',
  )
  eq(r2bSealedCount(), 16, 'R2a 登记不改封存集合（仍 16 行）')
  eq(r2bLateCount(), 1, 'R2a 待复查记录已持久化')

  // R2b：任务 running 时收到迟到素材。
  const claimedR2b = claimDigestJob({ db, now: new Date(T2) })
  eq(claimedR2b?.jobId, r2bJobId, 'T33 基线：领取到该任务')
  seedRow({
    sourceId: 'src_r2b_runlate',
    sessionRef: 'sess-r2b',
    turn: 5,
    origin: 'user',
    at: '2026-11-26T07:10:00.000Z',
    text: '任务运行中才出现的迟到素材',
  })
  eq(
    registerLateSourceOnCapture({ db, sourceId: 'src_r2b_runlate', now: new Date(T2) }),
    1,
    'R2b running 时收到迟到素材：同样登记',
  )
  eq(r2bSealedCount(), 16, 'R2b 登记不改封存集合')
  eq(
    String(
      db.get<{ status?: string | null }>('SELECT status FROM digest_jobs WHERE job_id = ?', [r2bJobId])
        ?.status ?? '',
    ),
    'running',
    'R2b 登记不改变任务状态（模型输入不变）',
  )

  // 完成这一批：迟到的两条不在封存集合里，所以校验仍然通过、水位正常推进。
  const r2bSourceIds = db
    .all<{ source_id: string }>('SELECT source_id FROM sources WHERE session_ref = ?', ['sess-r2b'])
    .map((row) => row.source_id)
  const completedR2b = completeDigestJob({
    db,
    jobId: r2bJobId,
    attempts: claimedR2b?.attempts ?? 0,
    bodyJson: '{"summary":"r2b"}',
    sourceIds: r2bSourceIds,
    now: new Date(T2),
  })
  eq(completedR2b.status, 'completed', 'T33 迟到素材不阻塞本批完成')

  // R2c（第 89/8 轮口径修正）：迟到只认「历史」轮次——轮号小于已封存的最大轮号。
  //
  // 落在封存边界之后的、从来没有消费序号的轮次不是迟到素材，而是「下一批还没规划的正常
  // 新轮次」。旧实现在这里按时间戳判，会把这类素材也登记成待复查；改成固定封存判据之后，
  // 这里必须锁住「不误登记」这一侧，否则 R2c 会因为过宽而失去意义。
  const mappingBefore = Number(
    db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_turn_seq WHERE binding_id = ?', [
      'bind_r2b',
    ])?.n ?? 0,
  )
  seedRow({
    sourceId: 'src_r2b_unmapped',
    sessionRef: 'sess-r2b',
    turn: 99,
    origin: 'user',
    at: '2026-11-26T07:20:00.000Z',
    text: '封存边界之后才出现的新轮次',
  })
  compensateLateCaptureReviews(db, new Date(T2))
  eq(
    Number(
      db.get<{ n?: number | null }>(
        `SELECT COUNT(*) AS n FROM quarantined_sources WHERE source_id = 'src_r2b_unmapped'`,
      )?.n ?? 0,
    ),
    0,
    'R2c 边界之后的新轮次不被误登记为迟到素材',
  )
  eq(
    Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_turn_seq WHERE binding_id = ?', [
      'bind_r2b',
    ])?.n ?? 0),
    mappingBefore,
    'R2c 登记路径不为新轮次分配消费序号（映射条数不变）',
  )

  // R2d：重启/重复补偿不重复登记，记录仍可读。
  const totalAfterFirst = countLateCapturePending(db)
  eq(compensateLateCaptureReviews(db, new Date(T2)), 0, 'R2d 重复补偿不重复登记')
  eq(countLateCapturePending(db), totalAfterFirst, 'R2d 记录数不变，重开可读')
  eq(totalAfterFirst >= 3, true, 'R2d 累计待复查总量可查询（不再只看本次新增）')

  // R2e：已有其他隔离原因的来源不被覆盖。
  seedRow({
    sourceId: 'src_r2b_keep',
    sessionRef: 'sess-r2b',
    turn: 4,
    origin: 'user',
    at: '2026-11-26T07:30:00.000Z',
    text: '已经被注入隔离的素材',
  })
  db.run(
    `INSERT INTO quarantined_sources (source_id, reason, note, quarantined_at) VALUES (?, 'runtime-injection', NULL, ?)`,
    ['src_r2b_keep', T2],
  )
  eq(
    registerLateSourceOnCapture({ db, sourceId: 'src_r2b_keep', now: new Date(T2) }),
    0,
    'R2e 已有隔离原因时不重复登记',
  )
  eq(
    String(
      db.get<{ reason?: string | null }>(
        `SELECT reason FROM quarantined_sources WHERE source_id = 'src_r2b_keep'`,
      )?.reason ?? '',
    ),
    'runtime-injection',
    'R2e 不覆盖既有隔离原因、不错误解除隔离',
  )

  // R2f：被隔离素材不进入封存素材与有效轮计数。
  // 多补两轮：第九轮被隔离后该轮作废，剩下的轮数仍要够最小批次。
  for (let i = 9; i <= 18; i += 1) seedTurn('sess-r2b', i, 'r2b')
  db.run(`DELETE FROM sources WHERE source_id = 'src_r2b9u'`)
  seedRow({
    sourceId: 'src_r2b9u',
    sessionRef: 'sess-r2b',
    turn: 9,
    origin: 'user',
    at: '2026-11-26T07:40:00.000Z',
    text: '被注入隔离的第九轮提问',
  })
  db.run(
    `INSERT INTO quarantined_sources (source_id, reason, note, quarantined_at) VALUES (?, 'runtime-injection', NULL, ?)`,
    ['src_r2b9u', T2],
  )
  const plannedR2f = planDigestJob({
    db,
    bindingId: 'bind_r2b',
    sessionRef: 'sess-r2b',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(plannedR2f.status, 'ready', 'R2f 后续批次仍能规划')
  const sealedIds = db
    .all<{ source_id: string }>('SELECT source_id FROM digest_job_inputs WHERE job_id = ?', [
      plannedR2f.job?.jobId ?? '',
    ])
    .map((row) => row.source_id)
  eq(sealedIds.includes('src_r2b9u'), false, 'R2f 被隔离素材不进入封存集合')
  eq(
    Number(plannedR2f.diagnostics?.excluded?.quarantined ?? 0) >= 1,
    true,
    'R2f 被隔离素材计入 excluded.quarantined',
  )
}

// ── T34（第 89/8 轮第 3 条 R2c）：未分配消费序号的历史轮次
//
// 封存时该轮还不完整（只有用户那句），被排除在批次外、拿不到消费序号；封存之后补齐另一半。
// 它落在已封存最大轮号之前，属于「已消费区间里的历史遗留」，必须登记待复查，且不得插进
// 已封存的旧区间（映射条数不变、水位不退）。
{
  seedProject('proj_r2c')
  seedBinding('bind_r2c', 'proj_r2c', 'sess-r2c', null)
  // 第四轮缺席：它是在封存之后才被补采回来的（乱序到达），所以封存时根本没有它的行，
  // 也就拿不到消费序号；而它的轮号小于已封存的最大轮号——这正是「历史迟到」的定义。
  for (const i of [1, 2, 3, 5, 6, 7, 8, 9]) seedTurn('sess-r2c', i, 'r2c')

  const plannedR2c = planDigestJob({
    db,
    bindingId: 'bind_r2c',
    sessionRef: 'sess-r2c',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(plannedR2c.status, 'ready', 'T34 基线：缺席一轮也能凑满最小批次')
  const r2cJobId = plannedR2c.job?.jobId ?? ''
  eq(
    Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?', [r2cJobId])?.n ?? 0),
    16,
    'T34 基线：封存 8 轮 16 行（第四轮当时还不存在）',
  )

  // 领取是全局 FIFO：T33 末尾还给 bind_r2b 排了一条，先把队列里前面的任务跑掉，
  // 否则这里领到的会是别人的任务。
  let claimedR2c = claimDigestJob({ db, now: new Date(T2) })
  for (let guard = 0; guard < 8 && claimedR2c !== null && claimedR2c.jobId !== r2cJobId; guard += 1) {
    const otherIds = db
      .all<{ source_id: string }>('SELECT source_id FROM digest_job_inputs WHERE job_id = ?', [claimedR2c.jobId])
      .map((row) => row.source_id)
    completeDigestJob({
      db,
      jobId: claimedR2c.jobId,
      attempts: claimedR2c.attempts,
      bodyJson: '{"summary":"drain"}',
      sourceIds: otherIds,
      now: new Date(T2),
    })
    claimedR2c = claimDigestJob({ db, now: new Date(T2) })
  }
  eq(claimedR2c?.jobId, r2cJobId, 'T34 基线：领取到该任务')
  const r2cSourceIds = db
    .all<{ source_id: string }>('SELECT source_id FROM digest_job_inputs WHERE job_id = ?', [r2cJobId])
    .map((row) => row.source_id)
  const completedR2c = completeDigestJob({
    db,
    jobId: r2cJobId,
    attempts: claimedR2c?.attempts ?? 0,
    bodyJson: '{"summary":"r2c"}',
    sourceIds: r2cSourceIds,
    now: new Date(T2),
  })
  eq(completedR2c.status, 'completed', 'T34 基线：本批完成')
  eq(Number(legacyWatermark(db, 'bind_r2c')), 0, 'T34 历史水位保持只读')

  const mappingCountR2c = () =>
    Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_turn_seq WHERE binding_id = ?', ['bind_r2c'])?.n ?? 0)
  const mappingBeforeR2c = mappingCountR2c()
  const waterBeforeR2c = Number(successfulWatermark(db, 'bind_r2c'))

  // 封存之后第四轮才被补采回来：两行都不在封存集合里，也没有消费序号，
  // 但轮号小于已封存的最大轮号。
  seedRow({
    sourceId: 'src_r2c4u',
    sessionRef: 'sess-r2c',
    turn: 4,
    origin: 'user',
    at: '2026-11-26T07:50:00.000Z',
    text: '第四轮迟到的提问',
  })
  seedRow({
    sourceId: 'src_r2c4a',
    sessionRef: 'sess-r2c',
    turn: 4,
    origin: 'self',
    at: '2026-11-26T07:50:00.000Z',
    text: '第四轮迟到的回复',
  })
  eq(
    compensateLateCaptureReviews(db, new Date(T2)) >= 1,
    true,
    'R2c 未分配序号的历史轮次被补偿入口登记',
  )
  const r2cFlagged = Number(
    db.get<{ n?: number | null }>(
      `SELECT COUNT(*) AS n FROM quarantined_sources WHERE reason = 'late-capture-after-seal' AND source_id LIKE 'src_r2c4%'`,
    )?.n ?? 0,
  )
  eq(r2cFlagged >= 1, true, 'R2c 该轮素材落成待复查记录')
  eq(mappingCountR2c(), mappingBeforeR2c, 'R2c 登记不为历史轮次补消费序号')
  eq(Number(successfulWatermark(db, 'bind_r2c')), waterBeforeR2c, 'R2c 登记不回退也不推进水位')
  eq(
    compensateLateCaptureReviews(db, new Date(T2)),
    0,
    'R2c 重复补偿不重复登记',
  )
}

// ── T35（第 89/8 轮第 3 条 R2i/R2j）：判定只看封存成员关系，不看任务生命周期时间
//
// 旧实现按 captured_at > COALESCE(finished_at, claimed_at, created_at) 判迟到，会漏掉两类：
//   R2i 事件本身发生在封存之前、但这一行是封存之后才补采入库的（created_at 晚、captured_at 早）；
//   R2j 反过来——同一批素材重复入库时不能重复登记。
// 新实现按「落在固定封存区间、且不在该任务的封存集合里」判定，两条都自然成立。
{
  seedProject('proj_r2i')
  seedBinding('bind_r2i', 'proj_r2i', 'sess-r2i', null)
  for (let i = 1; i <= 8; i += 1) seedTurn('sess-r2i', i, 'r2i')

  const plannedR2i = planDigestJob({
    db,
    bindingId: 'bind_r2i',
    sessionRef: 'sess-r2i',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(plannedR2i.status, 'ready', 'T35 基线：八轮正常封存')
  const r2iJobId = plannedR2i.job?.jobId ?? ''

  // R2i：captured_at 早于封存、created_at 晚于封存（补采入库）。
  db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
     VALUES (?, 'main', 'desktop', 'desktop', ?, 'user', 'message', ?, ?, ?, ?, ?)`,
    ['src_r2i_late_created', 'sess-r2i', '封存后才入库的补采', eventMeta, T0, '2026-11-26T07:55:00.000Z', 'turn@3'],
  )
  eq(
    registerLateSourceOnCapture({ db, sourceId: 'src_r2i_late_created', now: new Date(T2) }),
    1,
    'R2i 事件早于封存、入库晚于封存：按成员关系判定仍然登记',
  )

  // R2j：已经在封存集合里的素材再次走登记入口，不新增记录。
  const sealedSourceId = String(
    db.get<{ source_id?: string | null }>('SELECT source_id FROM digest_job_inputs WHERE job_id = ? LIMIT 1', [
      r2iJobId,
    ])?.source_id ?? '',
  )
  eq(
    registerLateSourceOnCapture({ db, sourceId: sealedSourceId, now: new Date(T2) }),
    0,
    'R2j 已封存素材重复捕获不新增登记',
  )
  eq(
    Number(
      db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM quarantined_sources WHERE source_id = ?', [
        sealedSourceId,
      ])?.n ?? 0,
    ),
    0,
    'R2j 已封存素材没有被写进待复查',
  )
  eq(
    Number(
      db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?', [r2iJobId])?.n ?? 0,
    ),
    16,
    'R2j 登记动作不改封存集合',
  )
}

// ── T36（第 90/8 轮第 1 条）：迟到登记不能以「任务已成功」为前提
//
// 两个边界：
//   R2c'：第一批任务已封存、但还停在 pending 时，历史迟到轮次也必须登记
//         （旧判据要求绑定里有 succeeded 任务，任务没跑完就永远等不到登记）。
//   R2h ：running 期间入库、那一刻没走登记入口，任务完成后再跑补偿仍然登记；
//         而且补偿只写旁路表，不许改动已封存的素材集合。
{
  seedProject('proj_r2h')
  seedBinding('bind_r2h', 'proj_r2h', 'sess-r2h', null)
  // 第四轮缺席：封存时没有它，拿不到消费序号；补采回来的轮号小于已封存最大轮号。
  for (const i of [1, 2, 3, 5, 6, 7, 8, 9]) seedTurn('sess-r2h', i, 'r2h')

  const plannedR2h = planDigestJob({
    db,
    bindingId: 'bind_r2h',
    sessionRef: 'sess-r2h',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq(plannedR2h.status, 'ready', 'T36 基线：八轮凑满最小批次并封存')
  const r2hJobId = plannedR2h.job?.jobId ?? ''
  const sealedCountR2h = () =>
    Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?', [r2hJobId])?.n ?? 0)
  const sealedBeforeR2h = sealedCountR2h()
  eq(sealedBeforeR2h, 16, 'T36 基线：封存 16 行')

  // R2c'：任务还停在 pending，此时补采回来的历史轮次必须能被补偿入口看见。
  seedRow({
    sourceId: 'src_r2h_late4u',
    sessionRef: 'sess-r2h',
    turn: 4,
    origin: 'user',
    at: '2026-11-26T05:30:00.000Z',
    text: '第四轮迟到的提问',
  })
  eq(
    compensateLateCaptureReviews(db, new Date(T2)) >= 1,
    true,
    'R2c 第一批任务仍在 pending 时，历史迟到轮次也能登记（不要求任务成功）',
  )
  eq(
    Number(
      db.get<{ n?: number | null }>(
        `SELECT COUNT(*) AS n FROM quarantined_sources WHERE reason = 'late-capture-after-seal' AND source_id LIKE 'src_r2h_late4%'`,
      )?.n ?? 0,
    ) >= 1,
    true,
    'R2c 该素材落成待复查记录',
  )
  eq(sealedCountR2h(), sealedBeforeR2h, 'R2c 登记不动已封存素材集合')

  // R2h：领取成 running，这段时间再入库一行，且**跳过**登记入口（模拟当时没跑采集钩子）。
  let claimedR2h = claimDigestJob({ db, now: new Date(T2) })
  for (let guard = 0; guard < 8 && claimedR2h !== null && claimedR2h.jobId !== r2hJobId; guard += 1) {
    const otherIds = db
      .all<{ source_id: string }>('SELECT source_id FROM digest_job_inputs WHERE job_id = ?', [claimedR2h.jobId])
      .map((row) => row.source_id)
    completeDigestJob({
      db,
      jobId: claimedR2h.jobId,
      attempts: claimedR2h.attempts,
      bodyJson: '{"summary":"drain"}',
      sourceIds: otherIds,
      now: new Date(T2),
    })
    claimedR2h = claimDigestJob({ db, now: new Date(T2) })
  }
  eq(claimedR2h?.jobId, r2hJobId, 'T36 基线：领取到本任务（状态 running）')
  const r2hWaterBefore = Number(successfulWatermark(db, 'bind_r2h'))

  seedRow({
    sourceId: 'src_r2h_late6a',
    sessionRef: 'sess-r2h',
    turn: 6,
    origin: 'self',
    at: '2026-11-26T05:40:00.000Z',
    text: '第六轮 running 期间补采的回复',
  })
  eq(
    Number(
      db.get<{ n?: number | null }>(
        `SELECT COUNT(*) AS n FROM quarantined_sources WHERE source_id = 'src_r2h_late6a'`,
      )?.n ?? 0,
    ),
    0,
    'R2h 前置：这一行当时没有被登记（模拟采集钩子没跑）',
  )

  const r2hSourceIds = db
    .all<{ source_id: string }>('SELECT source_id FROM digest_job_inputs WHERE job_id = ?', [r2hJobId])
    .map((row) => row.source_id)
  const completedR2h = completeDigestJob({
    db,
    jobId: r2hJobId,
    attempts: claimedR2h?.attempts ?? 0,
    bodyJson: '{"summary":"r2h"}',
    sourceIds: r2hSourceIds,
    now: new Date(T2),
  })
  eq(completedR2h.status, 'completed', 'R2h 基线：running 期间入库不影响本批完成')
  eq(sealedCountR2h(), sealedBeforeR2h, 'R2h 完成后封存集合仍是原来的行数')

  const r2hLateCount = () =>
    Number(
      db.get<{ n?: number | null }>(
        `SELECT COUNT(*) AS n FROM quarantined_sources WHERE reason = 'late-capture-after-seal' AND source_id = 'src_r2h_late6a'`,
      )?.n ?? 0,
    )
  // 完成时的续排与启动补偿都会走同一条固定判据，谁先到谁登记；这里只要求「最终一定在」。
  compensateLateCaptureReviews(db, new Date(T2))
  eq(r2hLateCount(), 1, 'R2h running 期间入库的素材最终落成待复查记录（续排或启动补偿都能补上）')
  eq(sealedCountR2h(), sealedBeforeR2h, 'R2h 补偿只写旁路表，不改封存素材集合')
  eq(Number(successfulWatermark(db, 'bind_r2h')), r2hWaterBefore + 8, 'R2h 本批正常推进消费水位')
  eq(
    compensateLateCaptureReviews(db, new Date(T2)),
    0,
    'R2h 重复补偿不重复登记',
  )
}


db.close?.()

try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  /* Windows 句柄延迟释放 */
}

console.log(`[digest-scope] ${passed} 通过 / ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)

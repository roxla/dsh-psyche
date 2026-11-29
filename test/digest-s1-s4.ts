/**
 * S1–S4 稳定轮次身份（第 95/8 轮：M1–M5 收口后直接进 S1–S4）。
 *
 * 采集侧 + 规划侧双侧证据，编号沿用第 79 轮，不重新定义：
 *   S1 宿主重启后新建轮次 —— 采集：turn@N 身份不碰撞；规划：不合并不同轮次
 *   S2 插件重启后补采既有轮次 —— 采集：恢复原稳定身份；规划：不重复分配消费序号
 *   S3 无法证明轮次身份 —— 采集：保留 Source、标 unproven；规划：排除并诊断、不推进水位
 *   S4 历史 turn-N —— 采集：保留、不改写、不猜测；规划：unstableTurnId，不参与消费
 *
 * 第 80 轮硬约束同时钉住：用户消息先于 turn/start 到达不得归入上一轮、
 * 禁止用「最近一次 turn/start」兜底、无法证明时宁可暂不摘要。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { planDigestJob } from '../packages/core/dist/index.js'
import { bindSession, ensureProject } from '../packages/core/dist/project-handoff-store.js'
import { normalizeSessionEvent } from '../dist/lib/capture-host.js'

type Db = Awaited<ReturnType<typeof openDatabase>>['db']

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const BOUND_AT = '2026-11-22T10:00:00.000Z'
const SEED_AT = '2026-11-22T10:30:00.000Z'
const NOW = new Date('2026-11-22T12:00:00.000Z')
const EVENT_META = '{"dsh":{"timeSource":"event"}}'

let passed = 0
let failed = 0

function eq(name: string, actual: unknown, expected: unknown): void {
  if (actual === expected) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}：期望 ${String(expected)}，实际 ${String(actual)}`)
  }
}

function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}${detail === undefined ? '' : `：${JSON.stringify(detail)}`}`)
  }
}

const session = { id: 's-capture' }

function userEvent(seq: number, text: string) {
  return {
    type: 'user/message',
    seq,
    time: '2026-11-22T10:30:00.000Z',
    data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }
}

function metadataOf(capture: { input: { metadata?: unknown } } | null): Record<string, unknown> {
  const raw = capture?.input?.metadata
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Record<string, unknown>
    } catch {
      return {}
    }
  }
  if (raw !== null && typeof raw === 'object') return raw as Record<string, unknown>
  return {}
}

function turnIdOf(capture: { input: { turnId?: string | null } } | null): string | null {
  return capture?.input?.turnId ?? null
}

function dshOf(capture: { input: { metadata?: unknown } } | null): Record<string, unknown> {
  const meta = metadataOf(capture)
  const dsh = meta.dsh
  return dsh !== null && typeof dsh === 'object' ? (dsh as Record<string, unknown>) : {}
}

/** 采集侧：给定 turn/start 的宿主 seq，用户消息应该落到哪个 turnId。 */
function captureWith(turnStartSeq: number | null) {
  return normalizeSessionEvent(session, userEvent(turnStartSeq === null ? 900 : turnStartSeq + 1, '采集一句'), {
    turnStartSeq,
    turn: 1,
  })
}

function seedSource(
  db: Db,
  sessionRef: string,
  sourceId: string,
  turnId: string | null,
  text: string,
  origin: 'user' | 'self' = 'user',
): void {
  db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
     VALUES (?, 'main', 'desktop', 'desktop', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [sourceId, sessionRef, origin, origin === 'user' ? 'message' : 'model', text, EVENT_META, SEED_AT, SEED_AT, turnId],
  )
}

function seedTurn(db: Db, sessionRef: string, tag: string, turn: number): void {
  seedSource(db, sessionRef, `src_${tag}${turn}u`, `turn@${turn}`, `第 ${turn} 轮用户`, 'user')
  seedSource(db, sessionRef, `src_${tag}${turn}a`, `turn@${turn}`, `第 ${turn} 轮回复`, 'self')
}

const created: string[] = []
const opened: Db[] = []

async function setup(): Promise<{ db: Db; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-digest-s-'))
  const handle = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
  await migrate(handle.db, quiet)
  created.push(dir)
  opened.push(handle.db)
  return { db: handle.db, dir }
}

try {
  // ── 采集侧 S1：不同轮的 turn/start seq 得到不同身份，不碰撞
  {
    const first = captureWith(100)
    const second = captureWith(200)
    eq('S1 采集侧第一轮身份', turnIdOf(first), 'turn@100')
    eq('S1 采集侧第二轮身份', turnIdOf(second), 'turn@200')
    check('S1 采集侧两轮身份不碰撞', turnIdOf(first) !== turnIdOf(second))
    eq('S1 采集侧身份来源标记为 event', dshOf(first).turnSource, 'event')

    // 同一轮的两个事件必须落到同一个身份上
    const sameTurnAgain = captureWith(100)
    eq('S1 同一轮第二次捕获仍是同一个身份', turnIdOf(sameTurnAgain), turnIdOf(first))
  }

  // ── 采集侧 S2/S3：拿不到 turn/start 时不猜
  {
    const unproven = captureWith(null)
    eq('S3 采集侧拿不到轮次身份时 turnId 为 null', turnIdOf(unproven), null)
    eq('S3 采集侧标记为 unproven', dshOf(unproven).turnSource, 'unproven')
    check('S3 采集侧仍然保留这条 Source（不丢数据）', String(unproven?.input?.text ?? '').includes('采集一句'), unproven?.input?.text)

    // 第 80 轮硬约束：不能把「用户消息早于 turn/start 到达」归到上一轮
    const beforeTurnStart = normalizeSessionEvent(session, userEvent(50, '抢在 turn/start 之前'), { turnStartSeq: null, turn: null })
    check('S3 早于 turn/start 的用户消息不会被归入上一轮', turnIdOf(beforeTurnStart) === null, dshOf(beforeTurnStart))

    // 第 80 轮硬约束：不许用「最近一次 turn/start」兜底
    const noFallback = normalizeSessionEvent(session, userEvent(51, '不许兜底'), {
      turn: 7,
      // 故意不传 turnStartSeq：如果实现拿「最近一轮」兜底，这里就会得到非 null
    })
    eq('S3 禁止用最近一次 turn/start 兜底', turnIdOf(noFallback), null)
  }

  // ── 采集侧 S4：历史 turn-N 不会被沿用
  {
    const legacyEvent = {
      ...userEvent(60, '历史编号事件'),
      data: { id: 'u60', role: 'user', content: [{ type: 'text', text: '历史编号事件' }], source: { kind: 'user' }, turn: 3 },
    }
    const captured = normalizeSessionEvent(session, legacyEvent, { turnStartSeq: null })
    eq('S4 采集侧不会把宿主 turn 号写成轮次身份', turnIdOf(captured), null)
    check(
      'S4 采集侧不会产出 turn-N 形态的身份',
      !String(turnIdOf(captured) ?? '').startsWith('turn-'),
      dshOf(captured),
    )
  }

  // ── 规划侧 S1：不同轮次各自成单位，不被合并
  {
    const { db } = await setup()
    ensureProject(db, { projectId: 'p_s1', canonicalName: 'S1' })
    bindSession(db, { bindingId: 'b_s1', projectId: 'p_s1', platform: 'desktop', sessionRef: 's_s1', grantGeneration: 'g1' })
    db.run(`UPDATE project_session_bindings SET bound_at = ? WHERE binding_id = ?`, [BOUND_AT, 'b_s1'])
    for (let i = 1; i <= 8; i += 1) {
      seedTurn(db, 's_s1', 's1_', i)
    }
    const planned = planDigestJob({ db, bindingId: 'b_s1', sessionRef: 's_s1', personaId: 'main', platform: 'desktop', now: NOW })
    const jobId = planned.job?.jobId ?? ''
    eq('S1 规划出任务', planned.status, 'ready')
    eq('S1 八轮各自成单位（16 条素材）', Number(planned.job?.jobId ? db.get<{ n?: number | null }>('SELECT input_count AS n FROM digest_jobs WHERE job_id = ?', [jobId])?.n ?? -1 : -1), 16)
    const distinctTurns = Number(
      db.get<{ n?: number | null }>('SELECT COUNT(DISTINCT turn_id) AS n FROM digest_job_inputs WHERE job_id = ?', [jobId])?.n ?? -1,
    )
    eq('S1 不合并不同轮次（仍是 8 个轮次）', distinctTurns, 8)
  }

  // ── 规划侧 S2：既有轮次的补采不重新分配消费序号
  {
    const { db } = await setup()
    ensureProject(db, { projectId: 'p_s2', canonicalName: 'S2' })
    bindSession(db, { bindingId: 'b_s2', projectId: 'p_s2', platform: 'desktop', sessionRef: 's_s2', grantGeneration: 'g1' })
    db.run(`UPDATE project_session_bindings SET bound_at = ? WHERE binding_id = ?`, [BOUND_AT, 'b_s2'])
    for (let i = 1; i <= 8; i += 1) {
      seedTurn(db, 's_s2', 's2_', i)
    }
    planDigestJob({ db, bindingId: 'b_s2', sessionRef: 's_s2', personaId: 'main', platform: 'desktop', now: NOW })
    const beforeSeq = Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_turn_seq WHERE binding_id = ?', ['b_s2'])?.n ?? -1)
    // 同一轮补采一条（插件重启后补采既有轮次的典型形态）
    seedSource(db, 's_s2', 'src_s2_3u_again', 'turn@3', '第 3 轮补采')
    const replan = planDigestJob({ db, bindingId: 'b_s2', sessionRef: 's_s2', personaId: 'main', platform: 'desktop', now: NOW })
    const afterSeq = Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_turn_seq WHERE binding_id = ?', ['b_s2'])?.n ?? -1)
    eq('S2 补采不重新分配消费序号', afterSeq, beforeSeq)
    eq('S2 补采不新建区间（规划如实报阻塞）', replan.status, 'blocked-by-uncommitted-range')
  }

  // ── 规划侧 S3/S4：无法证明身份的轮次不进摘要，也不推进水位
  {
    const { db } = await setup()
    ensureProject(db, { projectId: 'p_s3', canonicalName: 'S3' })
    bindSession(db, { bindingId: 'b_s3', projectId: 'p_s3', platform: 'desktop', sessionRef: 's_s3', grantGeneration: 'g1' })
    db.run(`UPDATE project_session_bindings SET bound_at = ? WHERE binding_id = ?`, [BOUND_AT, 'b_s3'])
    for (let i = 1; i <= 8; i += 1) {
      seedTurn(db, 's_s3', 's3_', i)
    }
    // 一个无法证明身份的轮次（turn_id 为空）＋ 一个历史编号轮次
    seedSource(db, 's_s3', 'src_s3_unproven', null, '无法证明身份的一句')
    seedSource(db, 's_s3', 'src_s3_legacy', 'turn-9', '历史编号的一句')

    const planned = planDigestJob({ db, bindingId: 'b_s3', sessionRef: 's_s3', personaId: 'main', platform: 'desktop', now: NOW })
    const jobId = planned.job?.jobId ?? ''
    const diagnostics = planned.diagnostics as unknown as { excluded?: Record<string, number> } | undefined
    const excluded = diagnostics?.excluded ?? {}
    eq('S3 规划出任务（八轮正常轮次仍可摘要）', planned.status, 'ready')
    check('S3 无法证明身份的轮次被计入 missingTurnId', Number(excluded.missingTurnId ?? 0) >= 1, excluded)
    check('S4 历史 turn-N 被计入 unstableTurnId', Number(excluded.unstableTurnId ?? 0) >= 1, excluded)
    eq('S3 无法证明身份的素材没有进封存集合', Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?', [jobId])?.n ?? -1), 16)
    eq(
      'S4 历史编号素材没有被当成正常轮次',
      Number(
        db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ? AND turn_id = 'turn-9'`, [jobId])?.n ?? -1,
      ),
      0,
    )
    eq('S3 水位没有被这两类素材推进', Number(db.get<{ n?: number | null }>('SELECT committed_consumption_seq AS n FROM project_session_bindings WHERE binding_id = ?', ['b_s3'])?.n ?? -1), 0)
  }
} finally {
  for (const db of opened) {
    try {
      db.close?.()
    } catch {
      /* 关闭失败不影响断言结论 */
    }
  }
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 临时目录清理失败不影响断言结论 */
    }
  }
}

console.log(`\n[digest-s1-s4] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

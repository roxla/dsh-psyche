/**
 * M1–M5 封存完整性收口核验（第 94/8 轮：R3 冻结后直接进入 M1–M5）。
 *
 * 沿用第 79 轮的原始编号与契约，不重新编号：
 *   M1 素材封存         —— 任务入队时把「这一批的素材」按内容哈希钉死
 *   M2 追加保护         —— 封存后不允许再往同一任务里塞素材
 *   M3 删除保护         —— 封存素材不可删，任务行也不可删
 *   M4 重试一致性       —— 失败重试复用同一份封存素材，不重新选材
 *   M5 封存后拒绝改写   —— 素材行任何字段都不可改
 *
 * 覆盖第 94/8 轮点名的五类场景：规划后领取前新增素材、领取后新增素材、
 * 失败重试、素材缺失或哈希不符、非法修改。
 *
 * 本套件只做「核验」，不改生产代码。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import {
  claimDigestJob,
  completeDigestJob,
  failDigestJobResult,
  planDigestJob,
  verifySealedJobInputs,
} from '../packages/core/dist/index.js'
import { bindSession, ensureProject } from '../packages/core/dist/project-handoff-store.js'

type Db = Awaited<ReturnType<typeof openDatabase>>['db']

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const BOUND_AT = '2026-11-24T10:00:00.000Z'
const SEED_AT = '2026-11-24T10:30:00.000Z'
const NOW = new Date('2026-11-24T12:00:00.000Z')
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

function threw(fn: () => unknown): boolean {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

function seedTurns(db: Db, sessionRef: string, tag: string): void {
  for (let i = 1; i <= 8; i += 1) {
    const turnId = `turn@${i}`
    for (const [origin, suffix, text] of [
      ['user', 'u', `第 ${i} 轮说的话`],
      ['self', 'a', `第 ${i} 轮的回复`],
    ] as const) {
      db.run(
        `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
         VALUES (?, 'main', 'desktop', 'desktop', ?, ?, 'message', ?, ?, ?, ?, ?)`,
        [`src_${tag}${i}${suffix}`, sessionRef, origin, text, EVENT_META, SEED_AT, SEED_AT, turnId],
      )
    }
  }
}

function seed(db: Db, bindingId: string, projectId: string, sessionRef: string): void {
  ensureProject(db, { projectId, canonicalName: `M ${projectId}` })
  bindSession(db, { bindingId, projectId, platform: 'desktop', sessionRef, grantGeneration: 'g1' })
  db.run(`UPDATE project_session_bindings SET bound_at = ? WHERE binding_id = ?`, [BOUND_AT, bindingId])
  seedTurns(db, sessionRef, `${bindingId}_`)
}

function plan(db: Db, bindingId: string, sessionRef: string) {
  return planDigestJob({ db, bindingId, sessionRef, personaId: 'main', platform: 'desktop', now: NOW })
}

function jobOf(db: Db, bindingId: string) {
  return db.get<{
    job_id?: string | null
    input_count?: number | null
    input_digest?: string | null
    from_consumption_seq?: number | null
    to_consumption_seq?: number | null
    status?: string | null
    attempts?: number | null
  }>(`SELECT job_id, input_count, input_digest, from_consumption_seq, to_consumption_seq, status, attempts FROM digest_jobs WHERE binding_id = ?`, [
    bindingId,
  ])
}

function inputsOf(db: Db, jobId: string) {
  return db.all<{ source_id?: string | null; ordinal?: number | null; content_hash?: string | null; turn_id?: string | null }>(
    `SELECT source_id, ordinal, content_hash, turn_id FROM digest_job_inputs WHERE job_id = ? ORDER BY ordinal`,
    [jobId],
  )
}

const created: string[] = []
const opened: Db[] = []

async function setup(): Promise<{ db: Db; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-digest-m-'))
  const handle = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
  await migrate(handle.db, quiet)
  created.push(dir)
  opened.push(handle.db)
  return { db: handle.db, dir }
}

try {
  // ── M1 素材封存：任务入队时把这一批素材按内容哈希钉死
  {
    const { db } = await setup()
    seed(db, 'b_m1', 'p_m1', 's_m1')
    const planned = plan(db, 'b_m1', 's_m1')
    const jobId = planned.job?.jobId ?? ''
    const job = jobOf(db, 'b_m1')
    eq('M1 规划出任务', planned.status, 'ready')
    eq('M1 任务带封存素材条数', Number(job?.input_count ?? -1), 16)
    check('M1 任务带集合摘要', /^[0-9a-f]{64}$/.test(String(job?.input_digest ?? '')), job?.input_digest)
    eq('M1 消费区间下界', Number(job?.from_consumption_seq ?? -1), 1)
    eq('M1 消费区间上界', Number(job?.to_consumption_seq ?? -1), 8)
    const rows = inputsOf(db, jobId)
    eq('M1 封存素材行数与 input_count 一致', rows.length, 16)
    const ordinals = rows.map((row) => Number(row.ordinal ?? 0))
    eq('M1 序号从 1 连续排到 16', ordinals.join(','), Array.from({ length: 16 }, (_, i) => i + 1).join(','))
    const hashes = new Set(rows.map((row) => String(row.content_hash ?? '')))
    eq('M1 每条素材都有独立内容哈希', hashes.size, 16)
    check(
      'M1 内容哈希都是 sha256 十六进制',
      rows.every((row) => /^[0-9a-f]{64}$/.test(String(row.content_hash ?? ''))),
    )
    check('M1 读取侧自校验通过', verifySealedJobInputs(db, jobId).ok === true)
  }

  // ── M2 追加保护：规划后领取前、领取后新增素材，都不许改封存集合
  {
    const { db } = await setup()
    seed(db, 'b_m2', 'p_m2', 's_m2')
    const planned = plan(db, 'b_m2', 's_m2')
    const jobId = planned.job?.jobId ?? ''
    const before = jobOf(db, 'b_m2')

    // 场景一：规划后、领取前，同一轮又来了新素材
    db.run(
      `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
       VALUES ('src_m2_late1', 'main', 'desktop', 'desktop', 's_m2', 'user', 'message', '规划后补采', ?, ?, ?, 'turn@3')`,
      [EVENT_META, SEED_AT, '2026-11-24T11:30:00.000Z'],
    )
    check('M2 规划后新增素材不会改写封存集合', verifySealedJobInputs(db, jobId).ok === true)
    eq('M2 封存条数不变', Number(jobOf(db, 'b_m2')?.input_count ?? -1), Number(before?.input_count ?? -2))

    // 场景二：领取后（running）再补采
    claimDigestJob({ db, now: NOW })
    db.run(
      `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
       VALUES ('src_m2_late2', 'main', 'desktop', 'desktop', 's_m2', 'self', 'message', '领取后补采', ?, ?, ?, 'turn@5')`,
      [EVENT_META, SEED_AT, '2026-11-24T11:40:00.000Z'],
    )
    check('M2 领取后新增素材不会改写封存集合', verifySealedJobInputs(db, jobId).ok === true)
    eq('M2 封存行数仍为 16', inputsOf(db, jobId).length, 16)

    // 直接往已封存任务里追加一行必须被拒
    check(
      'M2 封存后追加素材被拒绝',
      threw(() =>
        db.run(
          `INSERT INTO digest_job_inputs (job_id, source_id, ordinal, turn_id, content_hash)
           VALUES (?, 'src_m2_late1', 17, 'turn@3', ?)`,
          [jobId, 'x'.repeat(64)],
        ),
      ),
    )
  }

  // ── M3 删除保护：素材不可删、任务行也不可删（含已取消、已成功）
  {
    const { db } = await setup()
    seed(db, 'b_m3', 'p_m3', 's_m3')
    const planned = plan(db, 'b_m3', 's_m3')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    eq('M3 领到任务', claimed?.jobId, jobId)
    eq('M3 完成', completeDigestJob({ db, jobId, attempts: Number(claimed?.attempts ?? 0), now: NOW, bodyJson: '{"s":"m3"}', sourceIds: [] }).status, 'completed')

    check('M3 成功后删封存素材被拒', threw(() => db.run(`DELETE FROM digest_job_inputs WHERE job_id = ?`, [jobId])))
    check('M3 成功后删任务行被拒', threw(() => db.run(`DELETE FROM digest_jobs WHERE job_id = ?`, [jobId])))
    db.run(`UPDATE digest_jobs SET status = 'cancelled' WHERE job_id = ?`, [jobId])
    check('M3 取消后删封存素材仍被拒（v45：取消不是删除授权）', threw(() => db.run(`DELETE FROM digest_job_inputs WHERE job_id = ?`, [jobId])))
    eq('M3 封存行数原样保留', inputsOf(db, jobId).length, 16)
  }

  // ── M4 重试一致性：失败重领复用同一份封存素材，不重新选材
  {
    const { db } = await setup()
    seed(db, 'b_m4', 'p_m4', 's_m4')
    const planned = plan(db, 'b_m4', 's_m4')
    const jobId = planned.job?.jobId ?? ''
    const firstDigest = String(jobOf(db, 'b_m4')?.input_digest ?? '')
    const firstRows = inputsOf(db, jobId).map((row) => `${row.source_id}:${row.content_hash}`)

    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    eq('M4 首次领取 attempts 是 1', attempts, 1)
    eq('M4 失败被记录', failDigestJobResult({ db, jobId, attempts, now: NOW, errorCode: 'provider_down' }).status, 'recorded')
    eq('M4 失败后回到 pending', jobOf(db, 'b_m4')?.status, 'pending')
    eq('M4 重试仍是同一条任务', claimDigestJob({ db, now: NOW })?.jobId, jobId)

    const retryRows = inputsOf(db, jobId)
    eq('M4 封存行数不变', retryRows.length, 16)
    eq('M4 集合摘要不变', String(jobOf(db, 'b_m4')?.input_digest ?? ''), firstDigest)
    eq(
      'M4 每一行素材与哈希都没被重选',
      retryRows.map((row) => `${row.source_id}:${row.content_hash}`).join('|'),
      firstRows.join('|'),
    )
    check('M4 重试期间封存自校验仍通过', verifySealedJobInputs(db, jobId).ok === true)
  }

  // ── M5 封存后拒绝改写 + 素材缺失/哈希不符
  {
    const { db } = await setup()
    seed(db, 'b_m5', 'p_m5', 's_m5')
    const planned = plan(db, 'b_m5', 's_m5')
    const jobId = planned.job?.jobId ?? ''
    const row = inputsOf(db, jobId)[0]
    check('M5 改写内容哈希被拒', threw(() => db.run(`UPDATE digest_job_inputs SET content_hash = ? WHERE job_id = ? AND ordinal = 1`, ['f'.repeat(64), jobId])))
    check('M5 改写序号被拒', threw(() => db.run(`UPDATE digest_job_inputs SET ordinal = 99 WHERE job_id = ? AND ordinal = 1`, [jobId])))
    check('M5 改写轮次归属被拒', threw(() => db.run(`UPDATE digest_job_inputs SET turn_id = 'turn@99' WHERE job_id = ? AND ordinal = 1`, [jobId])))
    eq('M5 改写后素材原样', inputsOf(db, jobId)[0]?.content_hash, row?.content_hash)

    // 素材缺失：删掉一条来源行，读取侧必须报 row-mismatch 而不是静默通过
    db.run(`DELETE FROM sources WHERE source_id = ?`, [String(row?.source_id ?? '')])
    const missing = verifySealedJobInputs(db, jobId)
    eq('M5 素材缺失时报 row-mismatch', missing.ok === false ? missing.reason : 'ok', 'row-mismatch')
    eq('M5 素材缺失后任务不会被领起来', claimDigestJob({ db, now: NOW }), null)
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

console.log(`\n[digest-m1-m5] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

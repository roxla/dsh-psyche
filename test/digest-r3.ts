/**
 * R3：连续水位与空洞修复（第 91/8 轮冻结 R2 后直接开工的下一阶段）。
 *
 * 这一套只做一件事：把第 86/8 轮的七行口径与第 91/8 轮新增的五条并发锁
 * 逐条钉成断言，任何一条红都说明「空洞能被绕过」或「同一个区间被结算两次」。
 *
 *   R3a 失败任务重新排队       —— 原任务、区间、封存素材不变
 *   R3b cancelled 任务         —— 不自动恢复，保留原区间
 *   R3c 租约到期后重新领取     —— 原素材不变，旧令牌失效
 *   R3d 短空洞低于普通阈值     —— 独立触发修复（阈值不参与）
 *   R3e 后续区间提前成功       —— 水位不跨越空洞
 *   R3f 空洞修复成功           —— 推进至连续成功前缀末端
 *   R3g 封存校验失败           —— 隔离绑定，不重新选材
 *   R3h 两个 worker 并发领取   —— 同一任务只有一个有效租约
 *   R3i 两个完成入口并发结算   —— 只产生一次有效结算，不重复写入摘要
 *   R3j 旧/新租约持有者交错    —— 旧令牌被拒，新令牌正常完成
 *   R3k 提交前故障             —— 整体回滚，任务状态与水位不变
 *   R3l 成功完成后重复请求     —— 幂等返回，不产生额外写入
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import {
  DIGEST_LEASE_MS,
  DIGEST_RANGE_VERSION,
  claimDigestJob,
  completeDigestJob,
  enqueueDigestJob,
  failDigestJobResult,
  planDigestJob,
  planEligibleDigestJob,
  successfulWatermark,
} from '../packages/core/dist/index.js'
import { bindSession, ensureProject, saveCheckpoint } from '../packages/core/dist/project-handoff-store.js'
import { assignPendingConsumptionWindows } from './digest-fixture.ts'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

const BOUND_AT = '2026-11-25T10:00:00.000Z'
const SEED_AT = '2026-11-25T10:30:00.000Z'
const NOW = new Date('2026-11-25T12:00:00.000Z')
const LATER = new Date(NOW.getTime() + DIGEST_LEASE_MS + 60_000)
const EVENT_META = '{"dsh":{"timeSource":"event"}}'

let passed = 0
let failed = 0

function eq(name: string, actual: unknown, expected: unknown): void {
  try {
    assert.equal(actual, expected)
    passed += 1
    console.log(`  ok   ${name}`)
  } catch {
    failed += 1
    console.log(`  FAIL ${name} -> actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`)
  }
}

function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
    return
  }
  failed += 1
  console.log(`  FAIL ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
}

function threw(fn: () => unknown): boolean {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

type Db = Awaited<ReturnType<typeof openDatabase>>['db']

async function setup(): Promise<{ db: Db; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-digest-r3-'))
  const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
  await migrate(opened.db, quiet)
  return { db: opened.db, dir }
}

/** 第二条独立连接：同一个库文件、独立连接，用来验证并发时没有靠进程内状态兜底。 */
async function secondConnection(dir: string): Promise<Db> {
  const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
  return opened.db
}

function seedDigestFixture(db: Db, bindingId: string, projectId: string, sessionRef: string): void {
  ensureProject(db, { projectId, canonicalName: `R3 ${projectId}` })
  bindSession(db, { bindingId, projectId, platform: 'desktop', sessionRef, grantGeneration: 'g1' })
  db.run(`UPDATE project_session_bindings SET bound_at = ? WHERE binding_id = ?`, [BOUND_AT, bindingId])
  seedTurns(db, sessionRef, 1, 8, `${bindingId}_`)
}

function seedTurns(db: Db, sessionRef: string, from: number, to: number, tag: string): void {
  for (let i = from; i <= to; i += 1) {
    const turnId = `turn@${i}`
    db.run(
      `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
       VALUES (?, 'main', 'desktop', 'desktop', ?, 'user', 'message', ?, ?, ?, ?, ?)`,
      [`src_${tag}${i}u`, sessionRef, `第 ${i} 轮说的话`, EVENT_META, SEED_AT, SEED_AT, turnId],
    )
    db.run(
      `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
       VALUES (?, 'main', 'desktop', 'desktop', ?, 'self', 'message', ?, ?, ?, ?, ?)`,
      [`src_${tag}${i}a`, sessionRef, `第 ${i} 轮的回复`, EVENT_META, SEED_AT, SEED_AT, turnId],
    )
  }
}

function plan(db: Db, bindingId: string, sessionRef: string, extra: { minTurns?: number; now?: Date } = {}) {
  return planDigestJob({
    db,
    bindingId,
    sessionRef,
    personaId: 'main',
    platform: 'desktop',
    now: extra.now ?? NOW,
    ...(extra.minTurns === undefined ? {} : { minTurns: extra.minTurns }),
  })
}

function watermark(db: Db, bindingId: string): number {
  return successfulWatermark(db, bindingId)
}

function inputsOf(db: Db, jobId: string): string[] {
  return db
    .all<{ source_id: string }>('SELECT source_id FROM digest_job_inputs WHERE job_id = ? ORDER BY ordinal', [jobId])
    .map((row) => row.source_id)
}

function jobRow(db: Db, jobId: string): { status: string; attempts: number; from_consumption_seq: number | null; to_consumption_seq: number | null } | undefined {
  return db.get(
    `SELECT status, attempts, from_consumption_seq, to_consumption_seq FROM digest_jobs WHERE job_id = ?`,
    [jobId],
  )
}

function complete(db: Db, jobId: string, attempts: number, now: Date = NOW): ReturnType<typeof completeDigestJob> {
  return completeDigestJob({
    db,
    jobId,
    attempts,
    bodyJson: JSON.stringify({ summary: jobId }),
    sourceIds: inputsOf(db, jobId),
    now,
  })
}

const created: string[] = []

try {
  // ── R3a 失败任务重新排队：原任务、区间、封存素材不变
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3a', 'p_r3a', 's_r3a')
    const planned = plan(db, 'b_r3a', 's_r3a')
    eq('R3a 规划出任务', planned.status, 'ready')
    const jobId = planned.job?.jobId ?? ''
    const before = inputsOf(db, jobId)
    const claimed = claimDigestJob({ db, now: NOW })
    eq('R3a 领到该任务', claimed?.jobId, jobId)
    const failedResult = failDigestJobResult({
      db,
      jobId,
      attempts: Number(claimed?.attempts ?? 0),
      errorCode: 'model-error',
      now: NOW,
    })
    eq('R3a 失败被记录', failedResult.status, 'recorded')
    eq('R3a 任务回到 pending', jobRow(db, jobId)?.status, 'pending')
    eq('R3a 封存素材不变', inputsOf(db, jobId).join(','), before.join(','))
    const retried = plan(db, 'b_r3a', 's_r3a', { now: LATER })
    eq('R3a 重试复用原任务（不新建区间）', retried.status, 'blocked-by-uncommitted-range')
    eq('R3a 阻塞信息指向原任务', retried.blockedBy?.jobId, jobId)
    const reclaimed = claimDigestJob({ db, now: LATER })
    eq('R3a 重新领取仍是同一条任务', reclaimed?.jobId, jobId)
    eq('R3a 消费区间没被重排', jobRow(db, jobId)?.from_consumption_seq, 1)
    eq('R3a 消费区间上界也没变', jobRow(db, jobId)?.to_consumption_seq, 8)
    db.close?.()
  }

  // ── R3b cancelled 任务：不自动恢复，保留原区间
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3b', 'p_r3b', 's_r3b')
    const planned = plan(db, 'b_r3b', 's_r3b')
    const jobId = planned.job?.jobId ?? ''
    db.run(`UPDATE digest_jobs SET status = 'cancelled' WHERE job_id = ?`, [jobId])
    const blocked = plan(db, 'b_r3b', 's_r3b', { now: LATER })
    eq('R3b 取消后规划停下', blocked.status, 'blocked-by-uncommitted-range')
    eq('R3b 阻塞信息报出被取消的任务', blocked.blockedBy?.status, 'cancelled')
    eq('R3b 取消不产生新任务', blocked.job, null)
    const claimed = claimDigestJob({ db, now: LATER })
    eq('R3b 取消的任务不会被自动领取', claimed?.jobId, undefined)
    eq('R3b 消费区间仍保留在库里', jobRow(db, jobId)?.from_consumption_seq, 1)
    db.close?.()
  }

  // ── R3c 租约到期后重新领取：原素材不变，旧令牌失效
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3c', 'p_r3c', 's_r3c')
    const planned = plan(db, 'b_r3c', 's_r3c')
    const jobId = planned.job?.jobId ?? ''
    const first = claimDigestJob({ db, now: NOW })
    const firstAttempts = Number(first?.attempts ?? 0)
    const before = inputsOf(db, jobId)
    const second = claimDigestJob({ db, now: LATER })
    eq('R3c 租约过期后能重新领取同一条任务', second?.jobId, jobId)
    eq('R3c 令牌递增', Number(second?.attempts ?? 0), firstAttempts + 1)
    eq('R3c 原封存素材不变', inputsOf(db, jobId).join(','), before.join(','))
    const stale = complete(db, jobId, firstAttempts, LATER)
    eq('R3c 旧令牌不能完成', stale.status, 'lease-lost')
    eq('R3c 旧令牌被拒后仍停在 running', jobRow(db, jobId)?.status, 'running')
    db.close?.()
  }

  // ── R3d 短空洞低于普通阈值：独立触发修复
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3d', 'p_r3d', 's_r3d')
    const first = plan(db, 'b_r3d', 's_r3d')
    const firstJob = first.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    eq('R3d 第一批任务领到', claimed?.jobId, firstJob)
    eq('R3d 第一批完成', complete(db, firstJob, Number(claimed?.attempts ?? 0)).status, 'completed')

    // 只补 3 轮（低于普通阈值 8）并单独封成一条短区间，再取消它制造 3 轮空洞。
    seedTurns(db, 's_r3d', 9, 11, 'b_r3d_short_')
    const shortPlan = plan(db, 'b_r3d', 's_r3d', { minTurns: 3 })
    eq('R3d 允许按小阈值封出短区间', shortPlan.status, 'ready')
    eq('R3d 短区间是 9..11', shortPlan.job?.toSeq, 11)
    const shortJob = shortPlan.job?.jobId ?? ''
    db.run(`UPDATE digest_jobs SET status = 'cancelled' WHERE job_id = ?`, [shortJob])
    const blocked = plan(db, 'b_r3d', 's_r3d', { minTurns: 8 })
    eq('R3d 普通阈值下仍报阻塞（不因阈值高就跳过）', blocked.status, 'blocked-by-uncommitted-range')
    eq('R3d 阻塞指向被取消的短任务', blocked.blockedBy?.jobId, shortJob)
    eq('R3d 短空洞不会新建区间', blocked.job, null)
    // 修复：把它放回可领状态，凭原任务原区间完成，阈值不参与。
    db.run(`UPDATE digest_jobs SET status = 'pending', next_retry_at = NULL WHERE job_id = ?`, [shortJob])
    const repairClaim = claimDigestJob({ db, now: LATER })
    eq('R3d 低于阈值的空洞照样能被领起来修', repairClaim?.jobId, shortJob)
    eq('R3d 修复完成', complete(db, shortJob, Number(repairClaim?.attempts ?? 0), LATER).status, 'completed')
    eq('R3d 修复后水位推到 11', watermark(db, 'b_r3d'), 11)
    db.close?.()
  }

  // ── R3e / R3f 后续区间提前成功不跨越空洞；修复成功后推进到连续前缀末端
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3ef', 'p_r3ef', 's_r3ef')
    seedTurns(db, 's_r3ef', 9, 24, 'b_r3ef_late_')
    // 直接造两条已封存区间，模拟「[9,16] 在途、[17,24] 先成功」。
    eq('R3e 先入队 [9,16]', enqueueDigestJob({ db, bindingId: 'b_r3ef', fromSeq: 9, toSeq: 16, now: NOW }).status, 'created')
    eq('R3e 再入队 [17,24]', enqueueDigestJob({ db, bindingId: 'b_r3ef', fromSeq: 17, toSeq: 24, now: NOW }).status, 'created')
    // 生产里发号按轮号升序，这里先按同样口径铺好映射（digest_turn_seq 一旦写入就不可删，
    // 所以只能先铺 mapping、再建任务、最后回写区间）。
    for (let turn = 9; turn <= 24; turn += 1) {
      db.run(
        `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
         VALUES ('b_r3ef', 's_r3ef', ?, ?, ?)`,
        [`turn@${turn}`, turn - 8, NOW.toISOString()],
      )
    }
    db.run(`UPDATE digest_jobs SET from_consumption_seq = 1, to_consumption_seq = 8 WHERE binding_id = 'b_r3ef' AND from_seq = 9`)
    db.run(`UPDATE digest_jobs SET from_consumption_seq = 9, to_consumption_seq = 16 WHERE binding_id = 'b_r3ef' AND from_seq = 17`)
    const later = db.get<{ job_id: string }>(
      `SELECT job_id FROM digest_jobs WHERE binding_id = 'b_r3ef' AND from_seq = 17`,
    )
    const earlier = db.get<{ job_id: string }>(
      `SELECT job_id FROM digest_jobs WHERE binding_id = 'b_r3ef' AND from_seq = 9`,
    )
    const laterJob = String(later?.job_id ?? '')
    const earlierJob = String(earlier?.job_id ?? '')
    // claimDigestJob() 是全局 FIFO（不接受 jobId 参数）；同 created_at 时按 job_id
    // 升序，所以先领到的正是后段 [17,24]。两条都领出来，再让后段先完成。
    const laterClaim = claimDigestJob({ db, now: NOW })
    eq('R3e 先领到后段任务', laterClaim?.jobId, laterJob)
    const earlierClaim = claimDigestJob({ db, now: NOW })
    eq('R3e 再领到前段任务', earlierClaim?.jobId, earlierJob)
    eq('R3e 后段先完成', complete(db, laterJob, Number(laterClaim?.attempts ?? 0)).status, 'completed')
    eq('R3e 水位不跨越空洞', watermark(db, 'b_r3ef'), 0)
    eq('R3f 前段完成后补齐', complete(db, earlierJob, Number(earlierClaim?.attempts ?? 0)).status, 'completed')
    eq('R3f 水位一次推到连续成功前缀末端（消费序号 16）', watermark(db, 'b_r3ef'), 16)
    db.close?.()
  }

  // ── R3g 封存校验失败：隔离绑定，不重新选材
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3g', 'p_r3g', 's_r3g')
    const planned = plan(db, 'b_r3g', 's_r3g')
    const jobId = planned.job?.jobId ?? ''
    db.run(`DELETE FROM sources WHERE source_id = ?`, ['src_b_r3g_3u'])
    const claimed = claimDigestJob({ db, now: NOW })
    eq('R3g 封存被改的任务不会交给 worker', claimed?.jobId, undefined)
    eq('R3g 任务被冻结成 failed', jobRow(db, jobId)?.status, 'failed')
    const plannedAgain = planEligibleDigestJob({
      db,
      bindingId: 'b_r3g',
      sessionRef: 's_r3g',
      personaId: 'main',
      platform: 'desktop',
      now: LATER,
    })
    eq('R3g 该绑定暂停摘要', plannedAgain.eligibility, 'sealed-inputs-quarantined')
    eq('R3g 不重新选材', plannedAgain.job, null)
    eq('R3g 水位没动', watermark(db, 'b_r3g'), 0)
    db.close?.()
  }

  // ── R3h 两个 worker 并发领取：同一任务只有一个有效租约
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3h', 'p_r3h', 's_r3h')
    const planned = plan(db, 'b_r3h', 's_r3h')
    const jobId = planned.job?.jobId ?? ''
    const workerA = claimDigestJob({ db, now: NOW })
    const workerB = claimDigestJob({ db, now: NOW })
    eq('R3h 先到的领到任务', workerA?.jobId, jobId)
    eq('R3h 后到的领不到同一条（没有第二份租约）', workerB, null)
    eq('R3h 令牌没有被并发领取抬高', jobRow(db, jobId)?.attempts, Number(workerA?.attempts ?? 0))
    db.close?.()
  }

  // ── R3h2 两个独立数据库连接竞争同一任务（第 92/8 轮要求：不能只靠同进程内状态）
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3h2', 'p_r3h2', 's_r3h2')
    const planned = plan(db, 'b_r3h2', 's_r3h2')
    const jobId = planned.job?.jobId ?? ''
    const other = await secondConnection(dir)
    const workerA = claimDigestJob({ db, now: NOW })
    const workerB = claimDigestJob({ db: other, now: NOW })
    eq('R3h2 连接 A 领到任务', workerA?.jobId, jobId)
    eq('R3h2 连接 B 拿不到第二份租约', workerB, null)
    eq('R3h2 跨连接观察到的令牌只被加过一次', jobRow(other, jobId)?.attempts, 1)
    other.close?.()
    db.close?.()
  }

  // ── R3i 两个完成入口并发结算同一任务：只产生一次有效结算
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3i', 'p_r3i', 's_r3i')
    const planned = plan(db, 'b_r3i', 's_r3i')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    eq('R3i 摘要入口完成', complete(db, jobId, attempts).status, 'completed')
    const digestCount = () =>
      Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM session_digests WHERE job_id = ?', [jobId])?.n ?? 0)
    eq('R3i 只有一条摘要', digestCount(), 1)
    const viaHandoff = threw(() =>
      saveCheckpoint(db, {
        projectId: 'p_r3i',
        bindingId: 'b_r3i',
        fromSeq: 1,
        toSeq: 8,
        algorithmVersion: DIGEST_RANGE_VERSION,
        attempts,
        now: NOW,
        digest: { bodyJson: '{"dup":true}' },
        revision: revisionInput(),
      }),
    )
    eq('R3i 第二个入口被拒（同一个租约不能结算两次）', viaHandoff, true)
    eq('R3i 摘要数没变多', digestCount(), 1)
    eq('R3i 水位仍是一次结算的结果', watermark(db, 'b_r3i'), 8)
    db.close?.()
  }

  // ── R3i2 两条完成入口用两个独立连接竞争结算（含交接入口先成功的反向场景）
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3i2', 'p_r3i2', 's_r3i2')
    const planned = plan(db, 'b_r3i2', 's_r3i2')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    const other = await secondConnection(dir)
    // 反向：交接入口先结算成功
    const handoffFirst = saveCheckpoint(other, {
      projectId: 'p_r3i2',
      bindingId: 'b_r3i2',
      fromSeq: 1,
      toSeq: 8,
      algorithmVersion: DIGEST_RANGE_VERSION,
      attempts,
      now: NOW,
      digest: { bodyJson: '{"winner":"handoff"}' },
      revision: revisionInput(),
    })
    eq('R3i2 连接 B 的交接入口先成功', handoffFirst.saved, true)
    const loser = complete(other, jobId, attempts)
    eq('R3i2 连接 A 的摘要入口再来结算按重放处理（不再写第二份）', loser.status, 'replayed')
    const digests = Number(
      other.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM session_digests WHERE job_id = ?', [jobId])?.n ?? 0,
    )
    eq('R3i2 摘要只落一条（不因两个连接竞争变成两条）', digests, 1)
    eq('R3i2 交接修订只落一条', Number(other.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM checkpoint_revisions')?.n ?? 0), 1)
    eq('R3i2 水位是一次结算的结果', watermark(other, 'b_r3i2'), 8)
    other.close?.()
    db.close?.()
  }

  // ── R3j 旧租约持有者与新租约持有者交错完成
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3j', 'p_r3j', 's_r3j')
    const planned = plan(db, 'b_r3j', 's_r3j')
    const jobId = planned.job?.jobId ?? ''
    const oldHolder = claimDigestJob({ db, now: NOW })
    const newHolder = claimDigestJob({ db, now: LATER })
    eq('R3j 新持有者拿到同一条任务', newHolder?.jobId, jobId)
    eq('R3j 旧令牌被拒', complete(db, jobId, Number(oldHolder?.attempts ?? 0), LATER).status, 'lease-lost')
    eq('R3j 新令牌正常完成', complete(db, jobId, Number(newHolder?.attempts ?? 0), LATER).status, 'completed')
    eq('R3j 水位按新令牌这一次推进', watermark(db, 'b_r3j'), 8)
    db.close?.()
  }

  // ── R3k 摘要写入后、事务提交前发生故障：整体回滚
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3k', 'p_r3k', 's_r3k')
    const planned = plan(db, 'b_r3k', 's_r3k')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    // 第 92/8 轮要求：故障必须发生在「摘要已经写入同一事务」之后，
    // 所以触发器挂在 AFTER INSERT 上——行已写进去、随后 ABORT，整事务回滚。
    db.run(
      `CREATE TRIGGER trg_r3k_boom AFTER INSERT ON session_digests
        BEGIN SELECT RAISE(ABORT, 'r3k 模拟摘要已写入、提交前发生故障'); END;`,
    )
    const failedHard = threw(() => complete(db, jobId, attempts))
    db.run(`DROP TRIGGER trg_r3k_boom`)
    eq('R3k 故障让完成失败', failedHard, true)
    eq('R3k 任务没有变成 succeeded', jobRow(db, jobId)?.status, 'running')
    eq('R3k 没有留下摘要行', Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM session_digests WHERE job_id = ?', [jobId])?.n ?? 0), 0)
    eq('R3k 水位没有被推进', watermark(db, 'b_r3k'), 0)
    // 故障恢复后同一条任务仍能完成（没有卡死）。
    eq('R3k 故障恢复后仍可完成', complete(db, jobId, attempts, NOW).status, 'completed')
    eq('R3k 恢复后水位正常推进', watermark(db, 'b_r3k'), 8)
    db.close?.()
  }

  // ── R3k2 同一条故障走交接入口（第 91/8 轮：R3i、R3k 必须覆盖两条实际完成入口）
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3k2', 'p_r3k2', 's_r3k2')
    const planned = plan(db, 'b_r3k2', 's_r3k2')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    db.run(
      `CREATE TRIGGER trg_r3k2_boom AFTER INSERT ON session_digests
        BEGIN SELECT RAISE(ABORT, 'r3k2 模拟摘要已写入、提交前发生故障'); END;`,
    )
    const failedHard = threw(() =>
      saveCheckpoint(db, {
        projectId: 'p_r3k2',
        bindingId: 'b_r3k2',
        fromSeq: 1,
        toSeq: 8,
        algorithmVersion: DIGEST_RANGE_VERSION,
        attempts,
        now: NOW,
        digest: { bodyJson: '{"goal":"故障"}' },
        revision: revisionInput(),
      }),
    )
    db.run(`DROP TRIGGER trg_r3k2_boom`)
    eq('R3k2 交接入口同样整体失败', failedHard, true)
    eq('R3k2 任务没有变成 succeeded', jobRow(db, jobId)?.status, 'running')
    eq(
      'R3k2 没有留下摘要行',
      Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM session_digests WHERE job_id = ?', [jobId])?.n ?? 0),
      0,
    )
    eq(
      'R3k2 没有留下交接修订',
      Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM checkpoint_revisions')?.n ?? 0),
      0,
    )
    eq('R3k2 水位没有被推进', watermark(db, 'b_r3k2'), 0)
    const settled = saveCheckpoint(db, {
      projectId: 'p_r3k2',
      bindingId: 'b_r3k2',
      fromSeq: 1,
      toSeq: 8,
      algorithmVersion: DIGEST_RANGE_VERSION,
      attempts,
      now: NOW,
      digest: { bodyJson: '{"goal":"恢复"}' },
      revision: revisionInput(),
    })
    eq('R3k2 故障恢复后交接入口能完成', settled.saved, true)
    eq('R3k2 恢复后水位推进', watermark(db, 'b_r3k2'), 8)
    db.close?.()
  }

  // ── R3l 成功完成后重复请求：幂等返回，不产生额外写入
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3l', 'p_r3l', 's_r3l')
    const planned = plan(db, 'b_r3l', 's_r3l')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    eq('R3l 首次完成', complete(db, jobId, attempts).status, 'completed')
    const second = complete(db, jobId, attempts)
    eq('R3l 重复请求按重放返回', second.status, 'replayed')
    eq('R3l 摘要仍只有一条', Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM session_digests WHERE job_id = ?', [jobId])?.n ?? 0), 1)
    eq('R3l 水位没被抬高', watermark(db, 'b_r3l'), 8)
    db.close?.()
  }
  // ── R3h3 真实并发领取（第 93/8 轮）：两个 worker、两条独立连接、统一启动屏障
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3h3', 'p_r3h3', 's_r3h3')
    plan(db, 'b_r3h3', 's_r3h3')
    db.close?.()

    const results = await raceWorkers([
      { file: join(dir, 'memory.sqlite3'), nowIso: NOW.toISOString(), action: 'claim' },
      { file: join(dir, 'memory.sqlite3'), nowIso: NOW.toISOString(), action: 'claim' },
    ])
    const winners = results.filter((r) => r.ok && r.jobId !== null && r.jobId !== undefined)
    eq('R3h3 并发领取只有一个拿到租约', winners.length, 1)
    eq('R3h3 拿到租约的那次 attempts 是 1', Number(winners[0]?.attempts ?? -1), 1)

    const after = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
    const claimedRow = after.db.get<{ status?: string | null; attempts?: number | null }>(
      `SELECT status, attempts FROM digest_jobs WHERE binding_id = 'b_r3h3'`,
    )
    eq('R3h3 库里任务只有一个 running', claimedRow?.status, 'running')
    eq('R3h3 库里 attempts 只加过一次', Number(claimedRow?.attempts ?? -1), 1)
    eq('R3h3 落败方没有产生额外任务', Number(after.db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM digest_jobs WHERE binding_id = 'b_r3h3'`)?.n ?? 0), 1)
    after.db.close?.()
  }

  // ── R3i3 真实并发双入口结算（第 93/8 轮）：摘要入口与交接入口同时进入
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3i3', 'p_r3i3', 's_r3i3')
    const planned = plan(db, 'b_r3i3', 's_r3i3')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    db.close?.()

    const results = await raceWorkers([
      { file: join(dir, 'memory.sqlite3'), nowIso: NOW.toISOString(), action: 'complete', jobId, attempts },
      {
        file: join(dir, 'memory.sqlite3'),
        nowIso: NOW.toISOString(),
        action: 'handoff',
        jobId,
        attempts,
        projectId: 'p_r3i3',
        bindingId: 'b_r3i3',
        fromSeq: 1,
        toSeq: 8,
        algorithmVersion: DIGEST_RANGE_VERSION,
      },
    ])
    // 竞争失败方可能拿到 SQLITE_BUSY（单一写者），也可能按重放处理；两种都不许留下第二份证据。
    const okCount = results.filter((r) => r.ok).length
    check('R3i3 至少一方完成或按重放返回', okCount >= 1, results)

    const after = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
    eq(
      'R3i3 并发结算只落一条摘要',
      Number(after.db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM session_digests WHERE job_id = ?', [jobId])?.n ?? 0),
      1,
    )
    check(
      'R3i3 并发结算最多一条交接修订',
      Number(after.db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM checkpoint_revisions')?.n ?? 0) <= 1,
    )
    eq('R3i3 水位推进到 8', watermark(after.db, 'b_r3i3'), 8)
    eq(
      'R3i3 任务只被结算一次（不是 running）',
      after.db.get<{ status?: string | null }>('SELECT status FROM digest_jobs WHERE job_id = ?', [jobId])?.status !== 'running',
      true,
    )
    after.db.close?.()
  }

  // ── R3k3 事务级回滚（摘要入口）：摘要行已写入、提交前的状态更新失败
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3k3', 'p_r3k3', 's_r3k3')
    const planned = plan(db, 'b_r3k3', 's_r3k3')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    // 故障点放在 session_digests 已经写进同一事务之后：摘要把任务标成 succeeded 时触发。
    db.run(
      `CREATE TRIGGER trg_r3k3_boom AFTER UPDATE OF status ON digest_jobs
       WHEN NEW.status IN ('succeeded','no_change')
       BEGIN SELECT RAISE(ABORT, 'r3k3 模拟提交前故障'); END;`,
    )
    check('R3k3 提交前故障抛错', threw(() => complete(db, jobId, attempts)))
    eq(
      'R3k3 已写入的摘要整体回滚',
      Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM session_digests WHERE job_id = ?', [jobId])?.n ?? 0),
      0,
    )
    eq('R3k3 任务仍 running', db.get<{ status?: string | null }>('SELECT status FROM digest_jobs WHERE job_id = ?', [jobId])?.status, 'running')
    eq('R3k3 水位没有被推进', watermark(db, 'b_r3k3'), 0)
    db.run('DROP TRIGGER trg_r3k3_boom')
    eq('R3k3 去掉故障后可完成', complete(db, jobId, attempts).status, 'completed')
    eq('R3k3 恢复后水位推进', watermark(db, 'b_r3k3'), 8)
    db.close?.()
  }

  // ── R3k4 事务级回滚（交接入口）：摘要行已写入、写交接修订时失败
  {
    const { db, dir } = await setup()
    created.push(dir)
    seedDigestFixture(db, 'b_r3k4', 'p_r3k4', 's_r3k4')
    const planned = plan(db, 'b_r3k4', 's_r3k4')
    const jobId = planned.job?.jobId ?? ''
    const claimed = claimDigestJob({ db, now: NOW })
    const attempts = Number(claimed?.attempts ?? 0)
    db.run(
      `CREATE TRIGGER trg_r3k4_boom AFTER INSERT ON checkpoint_revisions
       BEGIN SELECT RAISE(ABORT, 'r3k4 模拟提交前故障'); END;`,
    )
    const deliver = () =>
      saveCheckpoint(db, {
        projectId: 'p_r3k4',
        bindingId: 'b_r3k4',
        fromSeq: 1,
        toSeq: 8,
        algorithmVersion: DIGEST_RANGE_VERSION,
        attempts,
        now: NOW,
        digest: { bodyJson: '{"goal":"提交前故障"}' },
        revision: revisionInput(),
      })
    check('R3k4 提交前故障抛错', threw(deliver))
    eq(
      'R3k4 已写入的摘要整体回滚',
      Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM session_digests WHERE job_id = ?', [jobId])?.n ?? 0),
      0,
    )
    eq('R3k4 没有留下交接修订', Number(db.get<{ n?: number | null }>('SELECT COUNT(*) AS n FROM checkpoint_revisions')?.n ?? 0), 0)
    eq('R3k4 任务仍 running', db.get<{ status?: string | null }>('SELECT status FROM digest_jobs WHERE job_id = ?', [jobId])?.status, 'running')
    eq('R3k4 水位没有被推进', watermark(db, 'b_r3k4'), 0)
    db.run('DROP TRIGGER trg_r3k4_boom')
    eq('R3k4 去掉故障后可完成', deliver().saved, true)
    eq('R3k4 恢复后水位推进', watermark(db, 'b_r3k4'), 8)
    db.close?.()
  }
} finally {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 临时目录清理失败不影响断言结论 */
    }
  }
}

/**
 * 起两个 worker，各自开一条独立数据库连接，等两边都 ready 之后再统一放行。
 * 这样两边进入「领任务 / 结算」的时间差只有一个 postMessage，足够暴露竞争。
 */
async function raceWorkers(payloads: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const workers = payloads.map(
    (payload) =>
      new Worker(new URL('./digest-r3-worker.ts', import.meta.url), {
        workerData: payload,
      }),
  )
  const readies = workers.map(
    (worker) =>
      new Promise<void>((resolve, reject) => {
        worker.once('message', (message: { ready?: boolean }) => {
          if (message?.ready) resolve()
          else reject(new Error('worker 没有报到'))
        })
        worker.once('error', reject)
      }),
  )
  const results = workers.map(
    (worker) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        worker.on('message', (message: Record<string, unknown>) => {
          if (message?.ready) return
          resolve(message)
        })
        worker.once('error', reject)
      }),
  )
  await Promise.all(readies)
  for (const worker of workers) worker.postMessage('go')
  const settled = await Promise.all(results)
  await Promise.all(workers.map((worker) => worker.terminate()))
  return settled
}

function revisionInput() {
  return {
    repoRef: 'dsh-psyche@main@r3',
    lastActiveAt: NOW.toISOString(),
    currentGoal: 'R3 验收',
    completed: ['R2 冻结'],
    blockers: [] as string[],
    nextSteps: ['R3'],
    dependencies: ['better-sqlite3'],
    decisions: ['空洞只由原任务修复'],
    confidence: 'medium' as const,
    generator: 'rules:v1',
  }
}

console.log(`\n[digest-r3] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

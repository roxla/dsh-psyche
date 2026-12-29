/**
 * 水位与空洞：规划只按「连续成功前缀」推进，且不得跨越空洞。
 *
 * 第 87/8 轮方案 B 之后，唯一有效的推进水位是消费序号水位
 * `project_session_bindings.committed_consumption_seq`（旧的 `committed_to_seq`
 * 按轮号计数，C2-2 起只读保留）。这个夹具因此改按消费序号验收：
 *
 *   G1 新绑定读数是 0；
 *   G2 `[1,8]` 完成后消费水位是 8，旧轮号水位保持 0；
 *   G3 已封存但没提交的块会把规划挡住（不新建区间、返回 blocked-by-uncommitted-range
 *      并给出阻塞任务与区间），重试时复用原任务；
 *   G4 补完那块之后水位一次推到 16，下一批从第 17 轮开始；
 *   G5 租约过期的 manual running 不被领取；manual succeeded 也不推水位；
 *   G6/G7 空洞（任务被取消）会让规划 fail-closed，人工恢复后才能继续；
 *   G8 短空洞（3 轮，低于普通阈值 8）同样能被原任务独立修复——阈值不参与空洞修复。
 *
 * 关键约束（R3）：空洞只由它自己那条任务修复，不得重新选材、不得重新分配序号，
 * 也不得用「往后规划一段新区间」的方式绕过去——封存按轮号升序发号，后段先封存
 * 会拿到紧接水位的号，被当成已消费直接推过去，原本那几轮就永远进不了摘要。
 *
 * 这里刻意**全部走 `planDigestJob`** 生产任务（它会当场封存素材），而不是
 * 直接 `enqueueDigestJob`：绕开规划造出来的任务没有封存素材，完成时既没有封存
 * 校验可验，也会让「迟到素材」判定把刚消费的轮次误认成未封存。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resumeDigestOnStartup } from '../dist/lib/digest-resume.js'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import {
  DIGEST_RANGE_VERSION,
  claimDigestJob,
  completeDigestJob,
  failDigestJobResult,
  planDigestJob,
  advanceCommittedConsumptionSeq,
  successfulWatermark,
} from '../packages/core/dist/index.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

let passed = 0
let failed = 0

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-digest-gap-'))
const file = join(dir, 'memory.sqlite3')
const opened = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
const db = opened.db

const NOW = new Date('2026-11-23T12:00:00.000Z')
const iso = NOW.toISOString()
/** 绑定时间：窗口起点必须早于素材时间，否则整轮会被当成「跨窗口」排除掉。 */
const BOUND_AT = '2026-11-23T11:00:00.000Z'
/** 素材时间：落在 (BOUND_AT, NOW) 之间，才既在窗口内又没越界。 */
const SEED_AT = '2026-11-23T11:30:00.000Z'

const BINDING = 'bind_gap'
const SESSION = 'sess-gap-read'
const MANUAL_BINDING = 'bind_gap_manual'
const MANUAL_SESSION = 'sess-gap-manual'
const SHORT_BINDING = 'bind_gap_short'
const SHORT_SESSION = 'sess-gap-short'
const THRESHOLD_BINDING = 'bind_gap_threshold'
const THRESHOLD_SESSION = 'sess-gap-threshold'
const TINY_BINDING = 'bind_gap_tiny'
const TINY_SESSION = 'sess-gap-tiny'
const HANDOFF_BINDING = 'bind_gap_handoff'
const HANDOFF_SESSION = 'sess-gap-handoff'

/** 消费序号水位（唯一有效水位）。 */
function bindingWatermark(bindingId: string): number {
  const row = db.get<{ committed_consumption_seq?: number }>(
    `SELECT committed_consumption_seq FROM project_session_bindings WHERE binding_id = ?`,
    [bindingId],
  )
  return Number(row?.committed_consumption_seq ?? 0)
}

function plan(
  bindingId: string,
  sessionRef: string,
  extra: { minTurns?: number } = {},
): ReturnType<typeof planDigestJob> {
  return planDigestJob({
    db,
    bindingId,
    sessionRef,
    personaId: 'main',
    platform: 'desktop',
    now: NOW,
    ...extra,
  })
}

/** 领取指定任务并完成，断言完成前后的读数一致。 */
function claimAndComplete(
  bindingId: string,
  jobId: string,
  outcome: 'succeeded' | 'no_change' = 'succeeded',
): void {
  const claimed = claimDigestJob({ db, jobId, now: NOW })
  assert.notEqual(claimed, null, `任务 ${jobId} 应该能领到`)
  const done = completeDigestJob({
    db,
    jobId,
    attempts: claimed?.attempts ?? 0,
    bodyJson: JSON.stringify({ summary: jobId }),
    sourceIds: [],
    outcome,
    now: NOW,
  })
  assert.equal(done.status, 'completed', `任务 ${jobId} 应该完成`)
  assert.equal(
    successfulWatermark(db, bindingId),
    bindingWatermark(bindingId),
    '读数必须等于绑定上的连续前缀',
  )
}

function seedTurns(sessionRef: string, from: number, to: number, tag: string): void {
  for (let i = from; i <= to; i += 1) {
    const turnId = `turn@${i}`
    db.run(
      `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
       VALUES (?, 'main', 'desktop', 'desktop', ?, 'user', 'message', ?, '{"dsh":{"timeSource":"event"}}', ?, ?, ?)`,
      [`src_${tag}${i}u`, sessionRef, `第 ${i} 轮说的话`, SEED_AT, SEED_AT, turnId],
    )
    db.run(
      `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
       VALUES (?, 'main', 'desktop', 'desktop', ?, 'self', 'message', ?, '{"dsh":{"timeSource":"event"}}', ?, ?, ?)`,
      [`src_${tag}${i}a`, sessionRef, `第 ${i} 轮的回复`, SEED_AT, SEED_AT, turnId],
    )
  }
}

/** 把待办任务标成取消，制造空洞（封存素材不可删，只能这样模拟任务消失）。 */
function cancelRangeJobs(bindingId: string): void {
  db.run(
    `UPDATE digest_jobs SET status = 'cancelled'
      WHERE binding_id = ? AND mode = 'range' AND status IN ('pending','running')`,
    [bindingId],
  )
}

try {
  await migrate(db, quiet)

  db.run(
    `INSERT INTO projects (project_id, persona_id, canonical_name, created_at, updated_at) VALUES (?, 'main', ?, ?, ?)`,
    ['proj_gap', '水位空洞测试项目', iso, iso],
  )
  for (const [bindingId, sessionRef] of [
    [BINDING, SESSION],
    [MANUAL_BINDING, MANUAL_SESSION],
    [SHORT_BINDING, SHORT_SESSION],
    [THRESHOLD_BINDING, THRESHOLD_SESSION],
    [TINY_BINDING, TINY_SESSION],
    [HANDOFF_BINDING, HANDOFF_SESSION],
    ['bind_hidden_request', 'sess-hidden-request'],
  ] as const) {
    db.run(
      `INSERT INTO project_session_bindings (
         binding_id, project_id, persona_id, platform, session_ref, grant_generation,
         committed_to_seq, bound_at
       ) VALUES (?, 'proj_gap', 'main', 'desktop', ?, 'gen-1', 0, ?)`,
      [bindingId, sessionRef, BOUND_AT],
    )
  }

  await test('G1 新绑定水位是 0', () => {
    assert.equal(successfulWatermark(db, BINDING), 0)
    assert.equal(bindingWatermark(BINDING), 0)
  })

  await test('G2 [1,8] 完成后消费水位是 8，旧轮号水位保持只读', () => {
    seedTurns(SESSION, 1, 8, 'g')
    const planned = plan(BINDING, SESSION)
    assert.equal(planned.status, 'ready', '8 轮应该能排一批')
    assert.equal(planned.job?.fromSeq, 1)
    assert.equal(planned.job?.toSeq, 8)
    claimAndComplete(BINDING, planned.job?.jobId ?? '')
    assert.equal(bindingWatermark(BINDING), 8, '消费序号水位推到 8')
    assert.equal(successfulWatermark(db, BINDING), 8)
    const legacy = db.get<{ committed_to_seq?: number | null }>(
      `SELECT committed_to_seq FROM project_session_bindings WHERE binding_id = ?`,
      [BINDING],
    )
    assert.equal(
      Number(legacy?.committed_to_seq ?? 0),
      0,
      '旧轮号水位不再由摘要路径推进（第 87/8 轮方案 B）',
    )
  })

  await test('G3 已封存未提交的块挡住后续规划，重试复用同一条任务', () => {
    seedTurns(SESSION, 9, 16, 'g')
    const planned = plan(BINDING, SESSION)
    assert.equal(planned.status, 'ready', '水位 8 之后还有 8 轮，应该能排一批')
    assert.equal(planned.job?.fromSeq, 9, '从第 9 轮开始')
    assert.equal(planned.job?.toSeq, 16)

    // 模拟失败：任务回 pending，已封存的区间与消费序号都还在库里。
    const claimed = claimDigestJob({ db, jobId: planned.job?.jobId ?? '', now: NOW })
    assert.notEqual(claimed, null, '失败前先领到它')
    const failedResult = failDigestJobResult({
      db,
      jobId: String(claimed?.jobId ?? ''),
      attempts: Number(claimed?.attempts ?? 0),
      errorCode: 'model-error',
      now: NOW,
    })
    assert.equal(failedResult.status, 'recorded', '失败被记录，任务回到可领状态')

    const again = plan(BINDING, SESSION)
    assert.equal(
      again.status,
      'blocked-by-uncommitted-range',
      '空洞存在时规划必须停下，且必须与「素材不够」区分开（第 88/8 轮第 1 条）',
    )
    assert.equal(again.pendingTurns, 0, '空洞之后没有未封存素材，不算待办')
    assert.equal(again.job, null, '不得新建区间')
    assert.equal(again.blockedBy?.jobId, planned.job?.jobId, '阻塞信息指向那条在途任务')
    assert.equal(again.blockedBy?.status, 'pending', '失败后它回到 pending')
    assert.equal(again.blockedBy?.fromConsumptionSeq, 9, '阻塞信息给出消费区间下界')
    assert.equal(again.blockedBy?.toConsumptionSeq, 16, '阻塞信息给出消费区间上界')

    const retry = claimDigestJob({ db, now: NOW })
    assert.equal(retry?.jobId, planned.job?.jobId, '重试拿回原任务，不重新选材')
    assert.equal(retry?.fromSeq, 9)
  })

  await test('G4 空洞补完后水位一次推到 16，下一批从 17 开始', () => {
    // G3 结尾已经把它领成 running（租约还在），这里直接按库里的 attempts 收口。
    const pending = db.get<{ job_id?: string; attempts?: number }>(
      `SELECT job_id, attempts FROM digest_jobs WHERE binding_id = ? AND mode = 'range'
         AND status IN ('pending','running') ORDER BY from_seq LIMIT 1`,
      [BINDING],
    )
    const jobId = String(pending?.job_id ?? '')
    assert.notEqual(jobId, '', 'G3 结束后它还是在途任务')
    const done = completeDigestJob({
      db,
      jobId,
      attempts: Number(pending?.attempts ?? 0),
      bodyJson: JSON.stringify({ summary: 'gap' }),
      sourceIds: [],
      outcome: 'no_change',
      now: NOW,
    })
    assert.equal(done.status, 'completed', '空洞任务应该能正常收口')
    assert.equal(bindingWatermark(BINDING), 16, '补上 9..16 后连续前缀到 16')
    assert.equal(successfulWatermark(db, BINDING), 16)

    seedTurns(SESSION, 17, 24, 'g')
    const next = plan(BINDING, SESSION)
    assert.equal(next.status, 'ready')
    assert.equal(next.job?.fromSeq, 17, '下一批从第 17 轮开始')
    assert.equal(next.job?.toSeq, 24)
    cancelRangeJobs(BINDING)
  })

  await test('G5 租约过期的 manual running 不被领取；manual succeeded 不推水位', () => {
    seedTurns(MANUAL_SESSION, 1, 8, 'm')
    db.run(
      `INSERT INTO digest_jobs (job_id, binding_id, from_seq, to_seq, algorithm_version, status, attempts, claimed_at, created_at, updated_at, mode, request_id)
       VALUES ('job_gap_manual_running', ?, 1, 8, '${DIGEST_RANGE_VERSION}', 'running', 1, '2020-01-01T00:00:00.000Z', ?, ?, 'manual', 'req-manual-run')`,
      [MANUAL_BINDING, iso, iso],
    )
    const claimed = claimDigestJob({ db, now: NOW })
    assert.notEqual(claimed?.jobId, 'job_gap_manual_running', '租约过期的 manual 任务不该被领走')
    const manual = db.get<{ status?: string }>(
      `SELECT status FROM digest_jobs WHERE job_id = 'job_gap_manual_running'`,
    )
    assert.equal(manual?.status, 'running', 'manual 任务状态保持 running')

    // manual succeeded 没有消费区间，因此不参与连续水位。
    db.run(
      `INSERT INTO digest_jobs (job_id, binding_id, from_seq, to_seq, algorithm_version, status, attempts, finished_at, created_at, updated_at, mode, request_id)
       VALUES ('job_gap_manual_done', ?, 1, 8, '${DIGEST_RANGE_VERSION}', 'succeeded', 1, ?, ?, ?, 'manual', 'req-manual-done')`,
      [MANUAL_BINDING, iso, iso, iso],
    )
    assert.equal(bindingWatermark(MANUAL_BINDING), 0, 'manual 任务不推进消费水位')
    assert.equal(successfulWatermark(db, MANUAL_BINDING), 0)
  })

  await test('G6 空洞任务被取消后规划 fail-closed，人工恢复后才能继续', () => {
    seedTurns(SHORT_SESSION, 1, 8, 's')
    const first = plan(SHORT_BINDING, SHORT_SESSION)
    assert.equal(first.status, 'ready')
    claimAndComplete(SHORT_BINDING, first.job?.jobId ?? '')
    assert.equal(bindingWatermark(SHORT_BINDING), 8)

    // 把 [9,16] 封存好以后取消掉：素材已占号、但谁也没提交——这就是空洞。
    seedTurns(SHORT_SESSION, 9, 16, 's')
    const hole = plan(SHORT_BINDING, SHORT_SESSION)
    assert.equal(hole.status, 'ready')
    assert.equal(hole.job?.fromSeq, 9)
    cancelRangeJobs(SHORT_BINDING)

    const blocked = plan(SHORT_BINDING, SHORT_SESSION)
    assert.equal(
      blocked.status,
      'blocked-by-uncommitted-range',
      '有空洞就不能再往后规划，且要如实说成阻塞而不是低于阈值',
    )
    assert.equal(blocked.pendingTurns, 0, '空洞之后没有未封存素材')
    assert.equal(blocked.job, null, '不得跳过空洞新建区间')

    // 人工把它恢复成 pending，重试拿回同一条任务，完成之后水位才继续走。
    db.run(`UPDATE digest_jobs SET status = 'pending' WHERE job_id = ?`, [hole.job?.jobId ?? ''])
    claimAndComplete(SHORT_BINDING, hole.job?.jobId ?? '', 'no_change')
    assert.equal(bindingWatermark(SHORT_BINDING), 16, '补完 9..16 后水位到 16')
    assert.equal(successfulWatermark(db, SHORT_BINDING), 16)
  })

  await test('G7 有空洞时提高阈值也不会排新任务；补齐后普通素材仍遵守阈值', () => {
    seedTurns(THRESHOLD_SESSION, 1, 8, 't')
    const first = plan(THRESHOLD_BINDING, THRESHOLD_SESSION)
    assert.equal(first.status, 'ready')
    claimAndComplete(THRESHOLD_BINDING, first.job?.jobId ?? '')
    assert.equal(bindingWatermark(THRESHOLD_BINDING), 8)

    seedTurns(THRESHOLD_SESSION, 9, 16, 't')
    const hole = plan(THRESHOLD_BINDING, THRESHOLD_SESSION)
    assert.equal(hole.status, 'ready')
    cancelRangeJobs(THRESHOLD_BINDING)

    const blocked = plan(THRESHOLD_BINDING, THRESHOLD_SESSION, { minTurns: 20 })
    assert.equal(
      blocked.status,
      'blocked-by-uncommitted-range',
      '空洞不该被「阈值更高」绕过去，也不该被说成低于阈值',
    )
    assert.equal(blocked.job, null)

    // 恢复空洞并补完，之后只剩 3 轮普通素材：仍然低于 20 轮阈值。
    db.run(`UPDATE digest_jobs SET status = 'pending' WHERE job_id = ?`, [hole.job?.jobId ?? ''])
    claimAndComplete(THRESHOLD_BINDING, hole.job?.jobId ?? '', 'no_change')
    assert.equal(bindingWatermark(THRESHOLD_BINDING), 16)
    seedTurns(THRESHOLD_SESSION, 17, 19, 't')
    const ordinary = plan(THRESHOLD_BINDING, THRESHOLD_SESSION, { minTurns: 20 })
    assert.equal(ordinary.status, 'below-threshold', '普通新增素材仍遵守原阈值')
    assert.equal(ordinary.job, null)
  })

  await test('G8 短空洞（3 轮，低于普通阈值）同样能被原任务独立修复', () => {
    // 先正常消费 8 轮，水位到 8。
    seedTurns(TINY_SESSION, 1, 8, 'y')
    const first = plan(TINY_BINDING, TINY_SESSION)
    assert.equal(first.status, 'ready')
    claimAndComplete(TINY_BINDING, first.job?.jobId ?? '')
    assert.equal(bindingWatermark(TINY_BINDING), 8)

    // 只有 3 轮：普通阈值 8 排不出来，把阈值降到 3 才封出 [9,11]。
    seedTurns(TINY_SESSION, 9, 11, 'y')
    const tiny = plan(TINY_BINDING, TINY_SESSION, { minTurns: 3 })
    assert.equal(tiny.status, 'ready', '降低阈值后 3 轮可以成批')
    assert.equal(tiny.job?.fromSeq, 9)
    assert.equal(tiny.job?.toSeq, 11)
    cancelRangeJobs(TINY_BINDING)

    // 关键断言：3 轮空洞在**普通阈值**下也必须被识别成「阻塞」，而不是「低于阈值」。
    // 否则一个 3 轮的小空洞会被伪装成正常等待素材，永远不修。
    const blocked = plan(TINY_BINDING, TINY_SESSION)
    assert.equal(
      blocked.status,
      'blocked-by-uncommitted-range',
      '短空洞同样要如实报阻塞（第 88/8 轮第 1 条点名 G7/G8）',
    )
    assert.equal(blocked.pendingTurns, 0, '空洞之后没有未封存素材')
    assert.equal(blocked.job, null, '短空洞也不能被阈值绕过去')
    assert.equal(blocked.blockedBy?.jobId, tiny.job?.jobId, '阻塞信息指向那条短空洞任务')
    assert.equal(blocked.blockedBy?.fromConsumptionSeq, 9)
    assert.equal(blocked.blockedBy?.toConsumptionSeq, 11)

    // 修复路径只靠原任务重试，与阈值无关：阈值仍是 8，一样能把它补完。
    db.run(`UPDATE digest_jobs SET status = 'pending' WHERE job_id = ?`, [tiny.job?.jobId ?? ''])
    claimAndComplete(TINY_BINDING, tiny.job?.jobId ?? '', 'no_change')
    assert.equal(bindingWatermark(TINY_BINDING), 11, '短空洞补完后水位到 11')
    assert.equal(successfulWatermark(db, TINY_BINDING), 11)
  })

  await test('G9 任何把 range 任务标成成功的路径都必须推进消费水位，否则会假空洞停摆', () => {
    seedTurns(HANDOFF_SESSION, 1, 8, 'h')
    const planned = plan(HANDOFF_BINDING, HANDOFF_SESSION)
    assert.equal(planned.status, 'ready')
    const jobId = planned.job?.jobId ?? ''

    // 模拟「另一条完成路径」：直接把任务标成 succeeded，不走 completeDigestJob。
    // 项目交接的 saveCheckpoint 就是这么收尾的（人工把摘要落成检查点）。
    db.run(
      `UPDATE digest_jobs SET status = 'succeeded', finished_at = ?, updated_at = ? WHERE job_id = ?`,
      [iso, iso, jobId],
    )

    // 没有推进消费水位时，规划会看到「序号超过水位、却没有在途任务」——这就是假空洞：
    // 既 blocked 又指不出该恢复哪条任务，自动摘要从此停摆。
    const stalled = plan(HANDOFF_BINDING, HANDOFF_SESSION)
    assert.equal(stalled.status, 'blocked-by-uncommitted-range', '假空洞会把规划挡住')
    assert.equal(stalled.blockedBy, undefined, '它指不出阻塞任务，因为那条已经 succeeded')

    // 共享推进函数补上这一步之后，水位到 8，规划恢复正常。
    const advanced = advanceCommittedConsumptionSeq(db, HANDOFF_BINDING)
    assert.equal(advanced, 8, '连续成功前缀直接推到 8')
    assert.equal(successfulWatermark(db, HANDOFF_BINDING), 8)

    seedTurns(HANDOFF_SESSION, 9, 16, 'h')
    const next = plan(HANDOFF_BINDING, HANDOFF_SESSION)
    assert.equal(next.status, 'ready', '补上水位后可以继续排下一批')
    assert.equal(next.job?.fromSeq, 9)
  })

  await test('G10 派发未决：定位首个缺口，重启只报数量，后八轮不覆盖原作业', () => {
    const bindingId = 'bind_hidden_request'
    const session = 'sess-hidden-request'
    seedTurns(session, 1, 8, 'hidden')
    const first = plan(bindingId, session)
    assert.ok(first.job)
    db.run(`UPDATE digest_jobs SET status='failed', attempts=1, error_code='digest-dispatch-unresolved',
            finished_at=? WHERE job_id=?`, [iso, first.job.jobId])
    seedTurns(session, 9, 16, 'hidden')
    const next = plan(bindingId, session)
    assert.equal(next.status, 'blocked-by-uncommitted-range')
    assert.equal(next.blockedBy?.jobId, first.job.jobId)
    assert.equal(next.blockedBy?.dispatchUnresolved, true)
    assert.equal(next.blockedBy?.fromConsumptionSeq, 1)
    assert.equal(next.blockedBy?.toConsumptionSeq, 8)
    assert.equal(next.pendingTurns, 8)
    const logs: string[] = []
    const resume = (allowed: boolean) => resumeDigestOnStartup({
      db, now: NOW, allowBinding: b => allowed && b.bindingId === bindingId, log: line => logs.push(line),
    })
    assert.equal(resume(false)?.unresolvedDispatches, 0)
    assert.equal(logs.some(line => line.includes('摘要派发结果待核对')), false)
    assert.equal(resume(true)?.unresolvedDispatches, 1)
    const warnings = logs.filter(line => line.includes('摘要派发结果待核对'))
    assert.equal(warnings.length, 1)
    assert.doesNotMatch(warnings[0], /bind_hidden_request|sess-hidden-request|第 1 轮/)
    assert.equal(warnings[0].includes(first.job.jobId), false)
    assert.equal(bindingWatermark(bindingId), 0)
    assert.equal(db.get<{ n: number }>('SELECT count(*) AS n FROM digest_jobs WHERE binding_id=?', [bindingId])?.n, 1)
  })

  await test('G11 无归属响应同样待核对，普通失败不得误报已派发', () => {
    const bindingId = 'bind_hidden_request'
    const session = 'sess-hidden-request'
    const code = (value: string) => db.run(
      "UPDATE digest_jobs SET error_code=? WHERE binding_id=? AND status='failed'", [value, bindingId],
    )
    assert.equal(code('digest-response-unattributed').changes, 1)
    assert.equal(plan(bindingId, session).blockedBy?.dispatchUnresolved, true)
    assert.equal(code('digest-summary-invalid').changes, 1)
    const ordinary = plan(bindingId, session)
    assert.equal(ordinary.status, 'blocked-by-uncommitted-range')
    assert.equal(ordinary.blockedBy?.dispatchUnresolved, undefined)
    assert.equal(ordinary.job, null)
    assert.equal(bindingWatermark(bindingId), 0)
  })

  await test('G12 首段普通失败不掩盖同绑定后段待核，按绑定计数且不越过水位', () => {
    const bindingId = 'bind_hidden_request'
    const session = 'sess-hidden-request'
    const resume = (allowed: boolean) => resumeDigestOnStartup({
      db, now: NOW, allowBinding: b => allowed && b.bindingId === bindingId, log() {},
    })
    assert.equal(resume(true)?.unresolvedDispatches, 0)
    db.run(`INSERT INTO digest_jobs (job_id,binding_id,from_seq,to_seq,from_consumption_seq,to_consumption_seq,
      algorithm_version,status,attempts,error_code,created_at,updated_at,mode)
      VALUES ('later-orphan',?,9,16,9,16,?,'failed',1,'digest-response-unattributed',?,?,'range')`,
      [bindingId, DIGEST_RANGE_VERSION, iso, iso])
    assert.equal(resume(false)?.unresolvedDispatches, 0)
    for (let i = 0; i < 2; i++) {
      assert.equal(resume(true)?.unresolvedDispatches, 1)
      assert.equal(plan(bindingId, session).blockedBy?.dispatchUnresolved, undefined)
      assert.equal(bindingWatermark(bindingId), 0)
      assert.equal(db.get<{ n: number }>('SELECT count(*) AS n FROM digest_jobs WHERE binding_id=?', [bindingId])?.n, 2)
    }
  })

  console.log(`\n[digest-watermark-gap] ${passed} 通过 / ${failed} 失败`)
} finally {
  try {
    db.close()
  } catch {
    /* 关闭失败不影响结论 */
  }
  rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) process.exitCode = 1

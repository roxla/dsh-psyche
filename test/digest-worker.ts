/**
 * C2-2D D2：摘要执行器（生产 worker）的验收。
 *
 * 零模型、临时库、可控时钟。判据来自第 224 轮外部评审给的四条：
 *   1. 先判能力再领取——没有 summarizer 时状态 / attempts / 水位一律不动；
 *   2. `bodyJson` 沿用 C2-2 已冻结字段，另外记区间、轮数与 provider/model；
 *   3. 领取与结算各用一次自己的租约，`lease-lost` 后立刻收手；
 *   4. 归属核验：同序号不同会话时，传给模型的输入与落库摘要只能属于作业所属会话。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Core } from '../packages/core/dist/store.js'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import {
  DIGEST_LEASE_MS,
  claimDigestJob,
  enqueueDigestJob,
  readActivityBudget,
  readActivityBudgetLimits,
  resumeDigestBacklog,
  hasQuarantinedSeal,
  successfulWatermark,
} from '../packages/core/dist/index.js'
import type { transportAdmission } from '../dist/lib/transport-admission.js'

function frozenProjection(messages: Parameters<DigestStreamLike['stream']>[0]['messages']) {
  const copy = structuredClone(messages)
  for (const message of copy) {
    Object.freeze(message.source)
    for (const part of message.content) Object.freeze(part)
    Object.freeze(message.content)
    Object.freeze(message)
  }
  return Object.freeze(copy)
}
import type { HostUsageOptions } from '../dist/lib/host-usage.js'
import { createDigestSummarizer, type DigestStreamLike } from '../dist/lib/digest-summarizer.js'
import { internalUsageId, readSelfUsage, recordSelfCall, UsageWriter } from '../dist/lib/self-usage.js'
import { runDigestWorkerOnce, type DigestWorkerInput } from '../dist/lib/digest-worker.js'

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

const dir = mkdtempSync(join(tmpdir(), 'psyche-digest-worker-'))
const file = join(dir, 'memory.sqlite3')
const opened = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
const db = opened.db

const T0 = new Date('2026-12-01T00:00:00.000Z')
const LEASE = DIGEST_LEASE_MS
const iso = (d: Date): string => d.toISOString()

/** 测试时钟：默认停在 T0，需要时可以往前拨（模拟租约过期）。 */
let clock = T0
const now = (): Date => clock

function seedProject(projectId: string): void {
  db.run(
    `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
     VALUES (?, 'main', ?, 'active', ?, ?)`,
    [projectId, `${projectId} 项目`, iso(T0), iso(T0)],
  )
}

function seedBinding(bindingId: string, projectId: string, sessionRef: string): void {
  db.run(
    `INSERT INTO project_session_bindings (
       binding_id, project_id, persona_id, platform, session_ref, grant_generation, committed_to_seq, bound_at
     ) VALUES (?, ?, 'main', 'desktop', ?, 'gen-1', 0, ?)`,
    [bindingId, projectId, sessionRef, iso(T0)],
  )
}

function seedSource(sourceId: string, sessionRef: string, text: string, turnId: string): void {
  const at = iso(T0)
  db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
     VALUES (?, 'main', 'desktop', 'desktop', ?, 'user', 'message', ?, ?, ?, ?, ?)`,
    [sourceId, sessionRef, text, JSON.stringify({ dsh: { timeSource: 'event', eventAt: at } }), at, at, turnId],
  )
}

/** 造一行带指定事件时间的素材（sources 只增不改，所以时间只能插进去）。 */
function seedTimedSource(
  sourceId: string,
  sessionRef: string,
  text: string,
  turnId: string,
  capturedAt: string,
  timeSource: 'event' | 'capture',
  /** 第 22 轮：可信事件时间。默认与 captured_at 同刻；传 null 模拟「只有标记、没有 eventAt」的旧行。 */
  eventAt: string | null = capturedAt,
): void {
  db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
     VALUES (?, 'main', 'desktop', 'desktop', ?, 'user', 'message', ?, ?, ?, ?, ?)`,
    [
      sourceId,
      sessionRef,
      text,
      JSON.stringify({ dsh: { timeSource, ...(eventAt === null ? {} : { eventAt }) } }),
      capturedAt,
      capturedAt,
      turnId,
    ],
  )
}

/** 封存一行素材（不写 input_count，绕开「封存集合校验」，测的是 worker 自己）。 */
function sealInput(jobId: string, ordinal: number, sourceId: string, turnId: string): void {
  db.run(
    `INSERT INTO digest_job_inputs (job_id, source_id, ordinal, turn_id, content_hash)
     VALUES (?, ?, ?, ?, ?)`,
    [jobId, sourceId, ordinal, turnId, `hash-${sourceId}`],
  )
}

function jobRow(jobId: string): { status: string; attempts: number; error_code: string | null } | undefined {
  return db.get(
    `SELECT status, attempts, error_code FROM digest_jobs WHERE job_id = ?`,
    [jobId],
  )
}

function onlyJobId(bindingId: string): string {
  const row = db.get<{ job_id: string }>(
    `SELECT job_id FROM digest_jobs WHERE binding_id = ? ORDER BY created_at DESC LIMIT 1`,
    [bindingId],
  )
  return String(row?.job_id ?? '')
}

function digests(jobId?: string): readonly { body_json: string; source_ids_json: string }[] {
  return jobId === undefined
    ? db.all(`SELECT body_json, source_ids_json FROM session_digests`)
    : db.all(`SELECT body_json, source_ids_json FROM session_digests WHERE job_id = ?`, [jobId])
}

/** 只留被测绑定可领：其余绑定解绑、在途任务收成终态。 */
function isolate(bindingId: string): void {
  db.run(`UPDATE project_session_bindings SET unbound_at = ? WHERE binding_id <> ? AND unbound_at IS NULL`, [
    iso(T0),
    bindingId,
  ])
  db.run(
    `UPDATE digest_jobs SET status = 'cancelled', finished_at = ?, updated_at = ?
      WHERE binding_id <> ? AND status IN ('pending', 'running')`,
    [iso(T0), iso(T0), bindingId],
  )
}

/** 造一条「已规划 + 已封存素材」的作业，返回 jobId。 */
function seedJob(options: {
  bindingId: string
  projectId: string
  sessionRef: string
  sources: readonly { id: string; text: string; turn: string }[]
  fromSeq?: number
  toSeq?: number
}): string {
  seedProject(options.projectId)
  seedBinding(options.bindingId, options.projectId, options.sessionRef)
  for (const source of options.sources) seedSource(source.id, options.sessionRef, source.text, source.turn)
  enqueueDigestJob({
    db,
    bindingId: options.bindingId,
    fromSeq: options.fromSeq ?? 1,
    toSeq: options.toSeq ?? 2,
    now: T0,
  })
  const jobId = onlyJobId(options.bindingId)
  options.sources.forEach((source, index) => sealInput(jobId, index + 1, source.id, source.turn))
  // 补消费区间，否则完成时推不动水位。
  db.run(
    `UPDATE digest_jobs SET from_consumption_seq = ?, to_consumption_seq = ? WHERE job_id = ?`,
    [options.fromSeq ?? 1, options.toSeq ?? 2, jobId],
  )
  return jobId
}

try {
  await test('没有 summarizer 时一条也不领，状态与水位都不动', async () => {
    clock = T0
    isolate('none')
    const jobId = seedJob({
      bindingId: 'bind_w0',
      projectId: 'proj_w0',
      sessionRef: 'sess-w0',
      sources: [
        { id: 'src_w0_u', text: '先把方案写出来', turn: 'turn@1' },
        { id: 'src_w0_a', text: '好的，先写方案', turn: 'turn@1' },
      ],
    })
    const before = jobRow(jobId)
    const run = await runDigestWorkerOnce({ db, now, summarize: null })
    assert.equal(run.processed, 0, '能力缺失时不应领取')
    assert.equal(run.skipped, 'no-summarizer')
    assert.deepEqual(jobRow(jobId), before, '作业行必须原样不动')
    assert.equal(digests(jobId).length, 0, '不应写摘要')
    assert.equal(successfulWatermark(db, 'bind_w0'), 0, '水位不应推进')
  })

  await test('正常一轮：模型看到 A 的素材，摘要与证据落库，水位推进', async () => {
    clock = T0
    isolate('bind_w1')
    const jobId = seedJob({
      bindingId: 'bind_w1',
      projectId: 'proj_w1',
      sessionRef: 'sess-w1',
      sources: [
        { id: 'src_w1_u', text: '甲标记：先把摘要 worker 写出来', turn: 'turn@1' },
        { id: 'src_w1_a', text: '甲标记：好，先接领取与结算', turn: 'turn@1' },
        { id: 'src_w1_b', text: '甲标记：再补归属校验', turn: 'turn@2' },
      ],
    })
    const seen: DigestWorkerInput[] = []
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async (input) => {
        seen.push(input)
        return {
          goal: '把摘要 worker 接上',
          completed: ['领取与结算'],
          blockers: [],
          nextSteps: ['补归属校验'],
          provider: 'probe',
          model: 'probe',
        }
      },
    })
    assert.equal(run.processed, 1)
    assert.equal(run.succeeded, 1)
    assert.equal(run.failed, 0)
    assert.equal(seen.length, 1, '模型只应被调一次')
    assert.equal(seen[0]?.turnCount, 2, '两个 turn 应合成两条轮次')
    assert.deepEqual(
      [...(seen[0]?.sourceIds ?? [])].sort(),
      ['src_w1_a', 'src_w1_b', 'src_w1_u'],
      '交给模型的证据只有本作业封存的来源',
    )
    const written = digests(jobId)
    assert.equal(written.length, 1, '应写一条摘要')
    const body = JSON.parse(String(written[0]?.body_json ?? '{}')) as Record<string, unknown>
    assert.equal(body.itemKey, 'auto')
    assert.equal(body.goal, '把摘要 worker 接上')
    assert.equal(body.turns, 2)
    assert.equal(body.fromSeq, 1)
    assert.equal(body.toSeq, 2)
    assert.equal(body.provider, 'probe')
    assert.equal(body.model, 'probe')
    assert.deepEqual(body.completed, ['领取与结算'])
    assert.deepEqual(JSON.parse(String(written[0]?.source_ids_json ?? '[]')).sort(), [
      'src_w1_a',
      'src_w1_b',
      'src_w1_u',
    ])
    assert.equal(jobRow(jobId)?.status, 'succeeded')
    assert.equal(successfulWatermark(db, 'bind_w1'), 2, '水位应推进到 to_consumption_seq')
  })

  await test('重放：同一作业不会再被领，摘要仍只有一条', async () => {
    const second = await runDigestWorkerOnce({
      db,
      now: () => new Date(T0.getTime() + 1000),
      summarize: async () => ({ goal: '不该被调用', provider: 'probe', model: 'probe' }),
    })
    assert.equal(second.processed, 0, '已完成的作业不应再被领')
    assert.equal(digests().filter((row) => row.body_json.includes('把摘要 worker 接上')).length, 1)
  })

  await test('模型抛错：记失败、回 pending，不写摘要、不动水位', async () => {
    clock = T0
    isolate('bind_w2')
    const jobId = seedJob({
      bindingId: 'bind_w2',
      projectId: 'proj_w2',
      sessionRef: 'sess-w2',
      sources: [{ id: 'src_w2_u', text: '甲标记：跑一下', turn: 'turn@1' }],
    })
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        throw new Error('boom')
      },
    })
    assert.equal(run.failed, 1)
    assert.equal(run.steps[0]?.failure, 'summarize-failed')
    const row = jobRow(jobId)
    assert.equal(row?.status, 'pending', '失败应回到 pending 等重试')
    assert.equal(row?.attempts, 1)
    assert.equal(row?.error_code, 'digest-summarize-failed')
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, 'bind_w2'), 0)
  })

  await test('空正文：当失败处理，不写空摘要', async () => {
    clock = T0
    isolate('bind_w3')
    const jobId = seedJob({
      bindingId: 'bind_w3',
      projectId: 'proj_w3',
      sessionRef: 'sess-w3',
      sources: [{ id: 'src_w3_u', text: '甲标记：空正文', turn: 'turn@1' }],
    })
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => ({ goal: '   ', provider: 'probe', model: 'probe' }),
    })
    assert.equal(run.failed, 1)
    assert.equal(run.steps[0]?.failure, 'empty-summary')
    assert.equal(jobRow(jobId)?.error_code, 'digest-summary-empty')
    assert.equal(digests(jobId).length, 0)
  })

  await test('归属：同序号不同会话时，输入与摘要只属于作业所属会话', async () => {
    clock = T0
    isolate('bind_w4')
    // 乙会话先落同序号素材，制造「序号相同、正文不同」的诱饵。
    seedProject('proj_w4b')
    seedBinding('bind_w4b', 'proj_w4b', 'sess-w4b')
    seedSource('src_w4b_u', 'sess-w4b', '乙标记：不该出现', 'turn@1')
    db.run(
      `INSERT INTO digest_jobs (job_id, binding_id, from_seq, to_seq, algorithm_version, status, mode, attempts, created_at, updated_at)
       VALUES ('job_w4b', 'bind_w4b', 1, 1, 'digest-v4', 'succeeded', 'range', 1, ?, ?)`,
      [iso(T0), iso(T0)],
    )
    db.run(`UPDATE digest_jobs SET finished_at = ? WHERE job_id = 'job_w4b'`, [iso(T0)])

    const jobId = seedJob({
      bindingId: 'bind_w4a',
      projectId: 'proj_w4a',
      sessionRef: 'sess-w4a',
      sources: [{ id: 'src_w4a_u', text: '甲标记：只应有我', turn: 'turn@1' }],
      fromSeq: 1,
      toSeq: 1,
    })
    const seen: DigestWorkerInput[] = []
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async (input) => {
        seen.push(input)
        return { goal: '甲标记的摘要', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(run.succeeded, 1)
    const joined = JSON.stringify(seen[0]?.turns ?? [])
    assert.ok(joined.includes('甲标记：只应有我'), '应看到自己的素材')
    assert.ok(!joined.includes('乙标记：不该出现'), '不应看到别的会话素材')
    assert.deepEqual(seen[0]?.sourceIds, ['src_w4a_u'])
    const written = digests(jobId)
    assert.equal(written.length, 1)
    assert.deepEqual(JSON.parse(String(written[0]?.source_ids_json ?? '[]')), ['src_w4a_u'])
    assert.equal(successfulWatermark(db, 'bind_w4b'), 0, '乙的水位必须保持原值')
    assert.equal(successfulWatermark(db, 'bind_w4a'), 1)
  })

  await test('结算时租约已过期：报 lease-lost，不收口、不写摘要', async () => {
    clock = T0
    isolate('bind_w5')
    const jobId = seedJob({
      bindingId: 'bind_w5',
      projectId: 'proj_w5',
      sessionRef: 'sess-w5',
      sources: [{ id: 'src_w5_u', text: '甲标记：慢模型', turn: 'turn@1' }],
    })
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        // 模型耗时超过租期：结算时这条领取凭据已经不算数了。
        clock = new Date(T0.getTime() + LEASE + 5_000)
        return { goal: '迟到的摘要', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(run.steps[0]?.status, 'lease-lost')
    assert.equal(digests(jobId).length, 0, '过期结算不应写摘要')
    assert.equal(jobRow(jobId)?.status, 'running', '作业仍挂在原领取者名下，等人重领')
    assert.equal(successfulWatermark(db, 'bind_w5'), 0)
  })

  await test('maxJobs 限制单轮领取数', async () => {
    clock = T0
    isolate('bind_w6')
    seedJob({
      bindingId: 'bind_w6',
      projectId: 'proj_w6',
      sessionRef: 'sess-w6',
      sources: [{ id: 'src_w6_u1', text: '甲标记：第一批', turn: 'turn@1' }],
      fromSeq: 1,
      toSeq: 1,
    })
    seedJob({
      bindingId: 'bind_w6b',
      projectId: 'proj_w6b',
      sessionRef: 'sess-w6b',
      sources: [{ id: 'src_w6b_u1', text: '乙标记：第二批', turn: 'turn@1' }],
      fromSeq: 1,
      toSeq: 1,
    })
    // 两条绑定都活动：claim 是跨绑定的，单轮最多领 maxJobs 条。
    db.run(`UPDATE project_session_bindings SET unbound_at = NULL WHERE binding_id IN ('bind_w6', 'bind_w6b')`)
    let calls = 0
    const run = await runDigestWorkerOnce({
      db,
      now,
      maxJobs: 1,
      summarize: async () => {
        calls += 1
        return { goal: '一条', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(run.processed, 1, '单轮只应处理一条')
    assert.equal(calls, 1)
  })

  await test('作业没有封存素材：失败关闭，不调模型', async () => {
    clock = T0
    isolate('bind_w7')
    seedProject('proj_w7')
    seedBinding('bind_w7', 'proj_w7', 'sess-w7')
    enqueueDigestJob({ db, bindingId: 'bind_w7', fromSeq: 1, toSeq: 1, now: T0 })
    const jobId = onlyJobId('bind_w7')
    db.run(`UPDATE digest_jobs SET from_consumption_seq = 1, to_consumption_seq = 1 WHERE job_id = ?`, [jobId])
    let calls = 0
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        calls += 1
        return { goal: '不该被调用', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(calls, 0, '没有素材就不应调模型')
    assert.equal(run.steps[0]?.failure, 'inputs-missing')
    assert.equal(jobRow(jobId)?.error_code, 'DIGEST_INPUTS_MISSING')
    assert.equal(digests(jobId).length, 0)
  })
  await test('封存素材早于绑定时刻：停住作业、零模型调用、不烧 attempts', async () => {
    clock = T0
    isolate('bind_w18')
    seedProject('proj_w18')
    seedBinding('bind_w18', 'proj_w18', 'sess-w18')
    // 事件时间是绑定前两小时——晚到消息在修复前的样子。
    const early = iso(new Date(T0.getTime() - 2 * 60 * 60 * 1000))
    seedTimedSource('src_w18_early', 'sess-w18', '绑定前说过的话', 'turn@w18', early, 'event')
    enqueueDigestJob({ db, bindingId: 'bind_w18', fromSeq: 1, toSeq: 1, now: T0 })
    const jobId = onlyJobId('bind_w18')
    sealInput(jobId, 1, 'src_w18_early', 'turn@w18')
    db.run(`UPDATE digest_jobs SET from_consumption_seq = 1, to_consumption_seq = 1 WHERE job_id = ?`, [jobId])
    let calls = 0
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        calls += 1
        return { goal: '不该被调用', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(calls, 0, '越界素材不应发给模型')
    assert.equal(run.steps[0]?.status, 'deferred')
    assert.equal(run.steps[0]?.failure, 'attribution-unverified')
    assert.equal(jobRow(jobId)?.status, 'pending', '退回到待处理，不是 failed')
    assert.equal(jobRow(jobId)?.attempts, 0, '不消耗模型失败次数')
    assert.equal(digests(jobId).length, 0)
  })

  await test('时间来源不可信（capture）：同样停住，零模型调用', async () => {
    clock = T0
    isolate('bind_w9')
    seedProject('proj_w19')
    seedBinding('bind_w19', 'proj_w19', 'sess-w19')
    seedTimedSource('src_w19_capture', 'sess-w19', '补采时间的话', 'turn@w19', iso(T0), 'capture')
    enqueueDigestJob({ db, bindingId: 'bind_w19', fromSeq: 1, toSeq: 1, now: T0 })
    const jobId = onlyJobId('bind_w19')
    sealInput(jobId, 1, 'src_w19_capture', 'turn@w19')
    db.run(`UPDATE digest_jobs SET from_consumption_seq = 1, to_consumption_seq = 1 WHERE job_id = ?`, [jobId])
    let calls = 0
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        calls += 1
        return { goal: '不该被调用', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(calls, 0, '时间来源不可信时不应发给模型')
    assert.equal(run.steps[0]?.status, 'deferred')
    assert.equal(jobRow(jobId)?.status, 'pending')
    assert.equal(jobRow(jobId)?.attempts, 0)
    assert.equal(digests(jobId).length, 0)
  })

  await test('只有时间标记、没有可追溯 eventAt 的旧行：同样停住，零模型调用', async () => {
    clock = T0
    isolate('bind_w20')
    seedProject('proj_w20')
    seedBinding('bind_w20', 'proj_w20', 'sess-w20')
    seedTimedSource('src_w20_legacy', 'sess-w20', '旧行没有 eventAt', 'turn@w20', iso(T0), 'event', null)
    enqueueDigestJob({ db, bindingId: 'bind_w20', fromSeq: 1, toSeq: 1, now: T0 })
    const jobId = onlyJobId('bind_w20')
    sealInput(jobId, 1, 'src_w20_legacy', 'turn@w20')
    db.run(`UPDATE digest_jobs SET from_consumption_seq = 1, to_consumption_seq = 1 WHERE job_id = ?`, [jobId])
    let calls = 0
    const run = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        calls += 1
        return { goal: '不该被调用', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(calls, 0, '缺 eventAt 时不应发给模型')
    assert.equal(run.steps[0]?.status, 'deferred')
    assert.equal(run.steps[0]?.failure, 'attribution-unverified')
    assert.equal(jobRow(jobId)?.status, 'pending')
    assert.equal(jobRow(jobId)?.attempts, 0)
    assert.equal(digests(jobId).length, 0)
  })

  await test('领取后撤销授权：零模型调用、无摘要、attempts 不涨', async () => {
    clock = T0
    isolate('bind_w8')
    const jobId = seedJob({
      bindingId: 'bind_w8',
      projectId: 'proj_w8',
      sessionRef: 'sess-w8',
      sources: [{ id: 'src_w8_u', text: '甲标记：撤权前排队', turn: 'turn@1' }],
    })
    const before = jobRow(jobId)
    let calls = 0
    let allowed = true
    const run = await runDigestWorkerOnce({
      db,
      now,
      resolveRoute: (target) => {
        // 就在「领取之后、发请求之前」撤权：这正是评审担心的窗口。
        if (target.sessionRef === 'sess-w8') allowed = false
        return { provider: 'probe', model: 'probe' }
      },
      authorize: () => allowed,
      summarize: async () => {
        calls += 1
        return { goal: '不该被调用', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(calls, 0, '撤权后一次模型都不该调')
    assert.equal(run.steps[0]?.status, 'deferred')
    assert.equal(run.steps[0]?.failure, 'not-authorized')
    assert.equal(digests(jobId).length, 0, '不应落摘要')
    assert.equal(successfulWatermark(db, 'bind_w8'), 0, '水位不动')
    assert.equal(jobRow(jobId)?.status, 'pending', '退回队列等下一次')
    assert.equal(jobRow(jobId)?.attempts, before?.attempts ?? 0, 'attempts 必须原样退回')
  })

  await test('旧领取者迟到结算：B 重领后 A 的迟到成功与迟到失败都改不动 B', async () => {
    clock = T0
    isolate('bind_w9')
    const jobId = seedJob({
      bindingId: 'bind_w9',
      projectId: 'proj_w9',
      sessionRef: 'sess-w9',
      sources: [{ id: 'src_w9_u', text: '甲标记：先让 A 挂住', turn: 'turn@1' }],
    })

    let openGate: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    // A：领到就挂起，等 B 重领并结算之后再回来。
    const first = runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        await gate
        return { goal: 'A 迟到的摘要', provider: 'probe', model: 'probe' }
      },
    })

    // 租约过期，B 重领并成功。
    clock = new Date(T0.getTime() + LEASE + 5_000)
    let bCalls = 0
    const second = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        bCalls += 1
        return { goal: 'B 的摘要', provider: 'probe-b', model: 'probe-b' }
      },
    })
    assert.equal(bCalls, 1, 'B 应当重领并跑一次')
    assert.equal(second.steps[0]?.status, 'succeeded')
    const watermarkAfterB = successfulWatermark(db, 'bind_w9')

    ;(openGate as (() => void) | null)?.()
    const firstRun = await first
    assert.equal(firstRun.steps[0]?.status, 'lease-lost', 'A 的迟到结算必须认输')
    const store = digests(jobId)
    assert.equal(store.length, 1, '只应留下 B 的一条摘要')
    assert.equal(String(JSON.parse(store[0]?.body_json ?? '{}').goal), 'B 的摘要')
    assert.equal(successfulWatermark(db, 'bind_w9'), watermarkAfterB, '水位只推进一次')
    assert.equal(jobRow(jobId)?.status, 'succeeded', '终态属于 B')
  })

  await test('无路由不烧 attempts，也不饿死后面的可执行作业', async () => {
    clock = T0
    db.run(`UPDATE project_session_bindings SET unbound_at = NULL WHERE unbound_at IS NULL`)
    db.run(
      `UPDATE digest_jobs SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE status IN ('pending', 'running')`,
      [iso(T0), iso(T0)],
    )
    const blocked = seedJob({
      bindingId: 'bind_w10a',
      projectId: 'proj_w10a',
      sessionRef: 'sess-w10a',
      sources: [{ id: 'src_w10a_u', text: '甲标记：这条没有路由', turn: 'turn@1' }],
    })
    const runnable = seedJob({
      bindingId: 'bind_w10b',
      projectId: 'proj_w10b',
      sessionRef: 'sess-w10b',
      sources: [{ id: 'src_w10b_u', text: '甲标记：这条可以跑', turn: 'turn@1' }],
    })
    // 让没有路由的那条排在队首。
    db.run(`UPDATE digest_jobs SET created_at = ? WHERE job_id = ?`, [iso(new Date(T0.getTime() - 60_000)), blocked])

    const resolveRoute = (target: { sessionRef: string }): { provider: string; model: string } | null =>
      target.sessionRef === 'sess-w10a' ? null : { provider: 'probe', model: 'probe' }
    let calls = 0
    const summarize = async (): Promise<{ goal: string; provider: string; model: string }> => {
      calls += 1
      return { goal: 'B 的摘要', provider: 'probe', model: 'probe' }
    }

    const first = await runDigestWorkerOnce({ db, now, maxJobs: 1, resolveRoute, summarize })
    assert.equal(calls, 0, '无路由不该调模型')
    assert.equal(first.steps[0]?.status, 'deferred')
    assert.equal(jobRow(blocked)?.status, 'pending')
    assert.equal(jobRow(blocked)?.attempts, 0, '无路由不得消耗重试次数')

    const second = await runDigestWorkerOnce({ db, now, maxJobs: 1, resolveRoute, summarize })
    assert.equal(calls, 1, '下一轮应当轮到可执行的作业')
    assert.equal(second.steps[0]?.status, 'succeeded')
    assert.equal(jobRow(runnable)?.status, 'succeeded')
  })
  await test('加载素材期间撤权：发请求前再核一次，Provider 调用为 0', async () => {
    clock = T0
    isolate('bind_w11')
    const jobId = seedJob({
      bindingId: 'bind_w11',
      projectId: 'proj_w11',
      sessionRef: 'sess-w11',
      sources: [{ id: 'src_w11_u', text: '甲标记：加载期间会被撤权', turn: 'turn@1' }],
    })
    let checks = 0
    let calls = 0
    const run = await runDigestWorkerOnce({
      db,
      now,
      resolveRoute: () => ({ provider: 'probe', model: 'probe' }),
      authorize: () => {
        checks += 1
        // 第一次（领取后）放行，第二次（素材加载完、发请求前）拒绝。
        return checks === 1
      },
      summarize: async () => {
        calls += 1
        return { goal: '不该被调用', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(checks, 2, '发请求前必须再核一次授权')
    assert.equal(calls, 0, '撤权后一次模型都不该调')
    assert.equal(run.steps[0]?.status, 'deferred')
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, 'bind_w11'), 0)
    assert.equal(jobRow(jobId)?.attempts, 0, 'attempts 必须原样退回')
  })

  await test('模型返回前撤权：丢弃正文并保持作业水位', async () => {
    isolate('bind_w11_late')
    const jobId = seedJob({
      bindingId: 'bind_w11_late',
      projectId: 'proj_w11_late',
      sessionRef: 'sess-w11-late',
      sources: [{ id: 'src_w11_late', text: '模型调用开始后才撤权', turn: 'turn@1' }],
    })
    let authorised = true
    const run = await runDigestWorkerOnce({
      db,
      now,
      resolveRoute: () => ({ provider: 'probe', model: 'probe' }),
      authorize: () => authorised,
      summarize: async () => {
        authorised = false
        return { goal: '已撤回的摘要', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(run.steps[0]?.failure, 'not-authorized')
    assert.equal(run.steps[0]?.status, 'deferred')
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, 'bind_w11_late'), 0)
    assert.equal(jobRow(jobId)?.attempts, 0)
  })

  await test('前台忙碌时保留摘要作业，派发前冲突也不耗尝试次数', async () => {
    clock = T0
    isolate('bind_foreground')
    const jobId = seedJob({
      bindingId: 'bind_foreground', projectId: 'proj_foreground', sessionRef: 'sess-foreground',
      sources: [{ id: 'src_foreground', text: '后台摘要应让出模型资源', turn: 'turn@1' }],
    })
    const untouched = jobRow(jobId)
    let calls = 0
    const busy = await runDigestWorkerOnce({
      db, now, canStart: () => false,
      summarize: async () => { calls++; throw new Error('不应进入摘要器') },
    })
    assert.equal(busy.processed, 0)
    assert.deepEqual(jobRow(jobId), untouched)
    assert.equal(calls, 0)
    const raced = await runDigestWorkerOnce({
      db, now, canStart: () => true,
      summarize: async () => { throw new Error('ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY') },
    })
    assert.equal(raced.steps[0]?.status, 'deferred')
    assert.equal(raced.steps[0]?.failure, 'foreground-busy')
    assert.equal(jobRow(jobId)?.attempts, 0)
    assert.equal(jobRow(jobId)?.status, 'pending')
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, 'bind_foreground'), 0)
    clock = new Date(T0.getTime() + 61_000)
    const idle = await runDigestWorkerOnce({
      db, now, canStart: () => true,
      summarize: async () => { calls++; return { goal: '前台空闲后写入摘要', provider: 'probe', model: 'probe' } },
    })
    assert.equal(idle.succeeded, 1)
    assert.equal(calls, 1)
  })

  await test('默认受限素材在准备摘要时拦下，零模型调用', async () => {
    clock = T0
    isolate('bind_private')
    const jobId = seedJob({
      bindingId: 'bind_private', projectId: 'proj_private', sessionRef: 'sess-private',
      sources: [{ id: 'src_private', text: '一次性资料', turn: 'turn@1' }],
    })
    const core = new Core({ db, config: {}, logger: quiet, dataDir: dir })
    await core.remember({ kind: 'fact', statement: '一次性资料', sourceIds: ['src_private'] })
    let calls = 0
    await runDigestWorkerOnce({ db, now, summarize: async () => {
      calls++
      return { goal: '不可派发', provider: 'probe', model: 'probe' }
    } })
    assert.equal(calls, 0)
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, 'bind_private'), 0)
  })

  await test('模型处理中遗忘证据对应的结论会拦下迟到摘要', async () => {
    clock = T0
    isolate('bind_forget')
    const jobId = seedJob({
      bindingId: 'bind_forget', projectId: 'proj_forget', sessionRef: 'sess-forget',
      sources: [{ id: 'src_forget', text: '一次性资料', turn: 'turn@1' }],
    })
    const core = new Core({ db, config: {}, logger: quiet, dataDir: dir })
    const fact = await core.remember({ kind: 'fact', statement: '一次性资料', sourceIds: ['src_forget'], disclosure: 'public' })
    let forgotten = false
    await runDigestWorkerOnce({
      db, now,
      summarize: async () => {
        await core.forget({ artifactId: fact.artifactId! })
        forgotten = true
        return { goal: '迟到的旧资料', provider: 'probe', model: 'probe' }
      },
    })
    assert.ok(forgotten)
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, 'bind_forget'), 0)
  })

  await test('提交事务入口发生撤权：结算再次核对且不写正文', async () => {
    clock = T0
    isolate('bind_w11_commit')
    const jobId = seedJob({
      bindingId: 'bind_w11_commit',
      projectId: 'proj_w11_commit',
      sessionRef: 'sess-w11-commit',
      sources: [{ id: 'src_w11_commit', text: '授权在事务开始时失效', turn: 'turn@1' }],
    })
    let providerReturned = false
    let authorized = true
    const guardedDb = {
      get: db.get.bind(db), all: db.all.bind(db), run: db.run.bind(db),
      transaction<T>(work: () => T): T {
        return db.transaction(() => {
          if (providerReturned) authorized = false
          return work()
        })
      },
    }
    const result = await runDigestWorkerOnce({
      db: guardedDb,
      now,
      authorize: () => authorized,
      resolveRoute: () => ({ provider: 'probe', model: 'probe' }),
      summarize: async () => {
        providerReturned = true
        return { goal: '已失效的摘要', provider: 'probe', model: 'probe' }
      },
    })
    assert.equal(result.steps[0]?.failure, 'not-authorized')
    assert.equal(result.steps[0]?.status, 'deferred')
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, 'bind_w11_commit'), 0)
    assert.equal(jobRow(jobId)?.attempts, 0)
  })

  await test('摘要逐次准入：等待期间素材隔离、换路由、换人格和租约过期都禁止发送', async () => {
    const writer = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
    try {
      for (const action of ['quarantine', 'control', 'route', 'persona', 'expired', 'retry', 'missing', 'projected-route', 'unmapped-retry', 'late-stop']) {
        clock = T0
        const bindingId = 'bind_admit_' + action
        isolate(bindingId)
        const source = 'src_admit_' + action
        const jobId = seedJob({ bindingId, projectId: 'proj_admit_' + action, sessionRef: 'sess-admit-' + action,
          sources: [{ id: source, text: '测试摘要准入', turn: 'turn@1' }] })
        let current = true
        let provider = 'fixture'
        let sent = 0
        let closed = 0
        type Gate = NonNullable<ReturnType<typeof transportAdmission>>
        let admit: Parameters<Gate['bind']>[1] | undefined
        let bound: HostUsageOptions | undefined
        const stream: DigestStreamLike & { transportAdmission: Gate } = {
          transportAdmission: {
            protocol: 'dsh.transport-admission/2',
            bind(request, callback) {
              bound = request
              admit = callback
              return () => { closed++ }
            },
          },
          async *stream(request) {
            const attempt = (id: string) => {
              if (!admit) {
                sent++
                return
              }
              const effective = Object.freeze({ ...request, messages: frozenProjection(request.messages),
                provider: action === 'projected-route' ? 'switched-after-queue' : request.provider })
              admit({ id, request, effective, accept() {
                assert.equal(db.inTransaction, true)
                sent++
                return true
              } })
            }
            if (action === 'retry' || action === 'unmapped-retry') attempt('first')
            if (action === 'quarantine' || action === 'retry') {
              writer.db.run('INSERT INTO quarantined_sources(source_id,reason,quarantined_at) VALUES (?,?,?)',
                [source, 'withdrawn', iso(T0)])
            }
            if (action === 'route') provider = 'different'
            if (action === 'persona') current = false
            if (action === 'expired') clock = new Date(T0.getTime() + LEASE)
            if (action !== 'missing') attempt('dispatch')
            yield { type: 'text-delta', text: '{"goal":"测试结果"}' }
            if (action === 'late-stop') yield { type: 'finish', reason: { kind: 'tool-calls' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
        const result = await runDigestWorkerOnce({
          db, now, authorize: () => true, resolveRoute: () => ({ provider, model: 'test' }),
          summarize: createDigestSummarizer({ stream, admission: { db, current: () => current } }),
        })
        const delivered = { control: 1, retry: 1, 'unmapped-retry': 2, 'late-stop': 1 } as Record<string, number>
        assert.equal(sent, delivered[action] ?? 0, action)
        assert.equal(closed, 1, action)
        assert.ok(bound && Object.isFrozen(bound) && Object.isFrozen(bound.messages))
        assert.equal(digests(jobId).length, action === 'control' ? 1 : 0, action)
        assert.equal(result.succeeded, action === 'control' ? 1 : 0, action)
        if (action === 'late-stop') {
          assert.equal(result.failed, 1)
          assert.equal(result.steps[0]?.failure, 'summarize-failed')
          assert.equal(jobRow(jobId)?.attempts, 1)
          assert.equal(jobRow(jobId)?.status, 'pending')
          assert.equal(jobRow(jobId)?.error_code, 'digest-summarize-failed')
          assert.equal(successfulWatermark(db, bindingId), 0)
        } else if (action === 'retry') {
          // First ticket was consumed. Rejecting a later ticket cannot refund it.
          assert.equal(jobRow(jobId)?.attempts, 1)
          assert.equal(jobRow(jobId)?.status, 'failed')
          assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-unresolved')
        } else if (action === 'unmapped-retry') {
          assert.equal(jobRow(jobId)?.attempts, 1)
          assert.equal(jobRow(jobId)?.status, 'failed')
          assert.equal(jobRow(jobId)?.error_code, 'digest-response-unattributed')
        } else if (action !== 'control') assert.equal(jobRow(jobId)?.attempts, 0, action)
      }
    } finally { writer.db.close() }
  })

  await test('过期的终态失败不可写回；重开库后新领取只结算自己的摘要，两次用量各归一笔', async () => {
    const bindingId = 'bind_restart_settle'
    isolate(bindingId)
    clock = T0
    const jobId = seedJob({ bindingId, projectId: 'proj_restart_settle', sessionRef: 'sess-restart-settle',
      sources: [{ id: 'src_restart_settle', text: '合成材料', turn: 'restart@1' }] })
    const resolveRoute = () => ({ provider: 'fixture', model: 'local' })
    const summarize = (conn: typeof db, expired: boolean) => createDigestSummarizer({
      stream: { async *stream() {
        yield { type: 'usage', usage: { inputTokens: expired ? 8 : 12, outputTokens: 3 } }
        if (expired) clock = new Date(T0.getTime() + LEASE)
        yield { type: 'text-delta', index: 0, text: expired ? 'invalid' : '{"goal":"recovered"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } },
      recordUsage: receipt => recordSelfCall(conn, receipt),
    })
    const old = await runDigestWorkerOnce({ db, now, resolveRoute, retryDelayMs: [],
      summarize: summarize(db, true) })
    const before = jobRow(jobId)
    console.log('expired terminal:', old.steps[0]?.status, before?.status, before?.attempts)
    assert.equal(old.steps[0]?.status, 'lease-lost')
    assert.equal(before?.status, 'running')
    assert.equal(before?.attempts, 1)
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, bindingId), 0)
    const reopened = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
    try {
      const next = { db: reopened.db, now, resolveRoute, summarize: summarize(reopened.db, false) }
      assert.equal((await runDigestWorkerOnce(next)).succeeded, 1)
      assert.equal((await runDigestWorkerOnce(next)).processed, 0)
      assert.equal(jobRow(jobId)?.attempts, 2)
      assert.equal(digests(jobId).length, 1)
      assert.equal(JSON.parse(digests(jobId)[0].body_json).goal, 'recovered')
      assert.equal(successfulWatermark(db, bindingId), 2)
      const rows = reopened.db.all<{ call_id: string; tokens: number }>(
        'SELECT call_id, cache_miss + output AS tokens FROM self_usage_calls WHERE purpose = ? ORDER BY tokens', ['digest'])
      assert.equal(rows.length, 2)
      assert.notEqual(rows[0].call_id, rows[1].call_id)
      assert.deepEqual(rows.map(row => row.tokens), [11, 15])
      assert.equal(rows[0].call_id.split(':')[2], rows[1].call_id.split(':')[2])
      assert.equal(rows[0].call_id.split(':')[2].length, 64)
      console.log('reopen: 1 digest, 2 distinct receipts (11 + 15), 0 duplicate claims')
    } finally { reopened.db.close() }
  })

  await test('确认派发后租约恰好到期并撤权：旧回调不可退回未决作业或允许重发', async () => {
    const bindingId = 'bind_expire_revoke'
    isolate(bindingId)
    clock = T0
    const jobId = seedJob({ bindingId, projectId: 'proj_expire_revoke', sessionRef: 'sess-expire-revoke',
      sources: [{ id: 'src_expire_revoke', text: '合成材料', turn: 'turn@1' }] })
    const peer = (await openDatabase({ file, driverPreference: 'auto', logger: quiet })).db
    let allow = true
    let calls = 0
    try {
      const worker = { db, now, authorize: () => allow, resolveRoute: () => ({ provider: 'fixture', model: 'test' }),
        summarize: async () => {
          calls++
          assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-pending')
          clock = new Date(T0.getTime() + LEASE)
          allow = false
          return { goal: '过期结果不得落库', provider: 'fixture', model: 'test' }
        } }
      const out = await runDigestWorkerOnce(worker)
      assert.equal(out.steps[0]?.status, 'lease-lost')
      assert.equal(jobRow(jobId)?.attempts, 1)
      assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-pending')
      peer.run('UPDATE project_session_bindings SET unbound_at=? WHERE binding_id=?', [iso(clock), bindingId])
      allow = true
      clock = new Date(clock.getTime()+61000)
      assert.equal((await runDigestWorkerOnce({ ...worker, db: peer })).processed, 0)
      assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-unresolved')
      assert.equal(successfulWatermark(peer, bindingId), 0)
      assert.equal(digests(jobId).length, 0)
      assert.equal(calls, 1)
    } finally { peer.close() }
  })

  for (const fault of ['accept-throws', 'lost-stream', 'receipt-rollback', 'no-terminal', 'settlement-error']) {
    await test('真实摘要准入后的未决请求不重放：' + fault, async () => {
      const bindingId = 'bind_dispatch_' + fault
      isolate(bindingId)
      clock = T0
      const jobId = seedJob({ bindingId, projectId: 'proj_dispatch_' + fault, sessionRef: 'sess-dispatch-' + fault,
        sources: [{ id: 'src_dispatch_' + fault, text: '合成输入', turn: 't@1' }] })
      type Gate = NonNullable<ReturnType<typeof transportAdmission>>
      let admit: Parameters<Gate['bind']>[1] | undefined
      let calls = 0
      let usage = 0
      let allow = true
      const peer = (await openDatabase({ file, driverPreference: 'auto', logger: quiet })).db
      try {
        const stream: DigestStreamLike & { transportAdmission: Gate } = {
          transportAdmission: { protocol: 'dsh.transport-admission/2', bind(_r, cb) { admit = cb; return () => {} } },
          async *stream(request) {
            const effective = Object.freeze({ ...request, messages: frozenProjection(request.messages) })
            admit!({ id: 'only', request, effective, accept() {
              calls++
              if (fault === 'accept-throws') throw Error('lost transport ack')
              return true
            } })
            if (fault === 'lost-stream') { allow = false; throw Error('disconnected') }
            if (fault === 'no-terminal') return
            yield { type: 'text-delta', text: '{"goal":"ok"}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
        const summarize = createDigestSummarizer({ stream, admission: { db, current: () => true },
          recordUsage: () => { usage++ },
          activityBudget: async (_action, _signal, run) => {
            const value = await run()
            if (fault === 'settlement-error') throw Error('lost activity settlement')
            return value
          } })
        const worker = { db, now, authorize: () => allow, resolveRoute: () => ({ provider: 'fixture', model: 'test' }), summarize }
        if (fault === 'receipt-rollback') {
          db.run("CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE OF status ON digest_jobs WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'receipt rejected'); END")
          try { await assert.rejects(runDigestWorkerOnce(worker), /receipt rejected/) }
          finally { db.run('DROP TRIGGER reject_receipt') }
          assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-pending')
        } else await runDigestWorkerOnce(worker)
        allow = true
        clock = new Date(T0.getTime() + LEASE + 60001)
        const again = await runDigestWorkerOnce({ ...worker, db: peer })
        console.log(fault, calls, usage, jobRow(jobId)?.error_code)
        assert.equal(again.processed, 0)
        assert.equal(calls, 1)
        assert.equal(usage, 1)
        assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-unresolved')
        assert.equal(jobRow(jobId)?.attempts, 1)
        assert.equal(successfulWatermark(peer, bindingId), 0)
        assert.equal(digests(jobId).length, 0)
        resumeDigestBacklog({ db: peer, now: clock, autoEnabled: true })
        const { replanAfterCommit } = await import('../packages/core/dist/session-digest.js')
        const replanned = replanAfterCommit({ db: peer, bindingId, now: clock, leaseMs: LEASE, autoEnabled: true })
        assert.notEqual(replanned.replan, 'failed')
        assert.notEqual(replanned.replan, 'planned')
        assert.equal(claimDigestJob({ db: peer, now: clock }), null)
        assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-unresolved')
      } finally { peer.close() }
    })
  }

  await test('响应无法归属同时撤权：不得退还已派发的尝试或重新派发', async () => {
    const bindingId = 'bind_unattributed_revoke'
    isolate(bindingId)
    clock = T0
    const jobId = seedJob({ bindingId, projectId: 'proj_unattributed_revoke', sessionRef: 'sess-unattributed-revoke',
      sources: [{ id: 'src_unattributed_revoke', text: '合成材料', turn: 'revoke@1' }] })
    let allowed = true
    let calls = 0
    const worker = { db, now, authorize: () => allowed, summarize: async () => {
      calls++
      allowed = false
      throw Object.assign(new Error('unattributed'), { code: 'digest-response-unattributed' })
    } }
    const run = await runDigestWorkerOnce(worker)
    const first = jobRow(jobId)
    allowed = true
    clock = new Date(T0.getTime() + LEASE + 60000)
    const later = await runDigestWorkerOnce(worker)
    console.log('unattributed + revoked:', first?.status, first?.attempts, 'calls:', calls)
    assert.equal(calls, 1)
    assert.equal(later.processed, 0)
    assert.equal(run.steps[0]?.failure, 'response-unattributed')
    assert.equal(first?.status, 'failed')
    assert.equal(first?.attempts, 1)
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, bindingId), 0)
  })

  await test('撤权与无归属响应恰逢租约到期：新连接不能重发，其他绑定不受影响', async () => {
    const bindingId = 'bind_expired_revoke'
    isolate(bindingId)
    clock = T0
    const jobId = seedJob({ bindingId, projectId: 'proj_expired_revoke', sessionRef: 'sess-expired-revoke',
      sources: [{ id: 'src_expired_revoke', text: '合成材料', turn: 'expired-revoke@1' }] })
    let allowed = true
    let calls = 0
    const worker = { db, now, authorize: () => allowed, summarize: async () => {
      calls++
      clock = new Date(T0.getTime() + LEASE)
      allowed = false
      throw Object.assign(new Error('unattributed'), { code: 'digest-response-unattributed' })
    } }
    const old = await runDigestWorkerOnce(worker)
    assert.equal(old.steps[0]?.status, 'lease-lost')
    assert.equal(jobRow(jobId)?.status, 'running')
    allowed = true
    clock = new Date(T0.getTime() + LEASE + 60000)
    const reopened = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
    try {
      const later = await runDigestWorkerOnce({ ...worker, db: reopened.db })
      console.log('expiry + revoked + unattributed: sends', calls, 'attempts', jobRow(jobId)?.attempts)
      assert.equal(calls, 1)
      assert.equal(later.processed, 0)
      assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-unresolved')
      assert.equal(jobRow(jobId)?.status, 'failed')
      assert.equal(jobRow(jobId)?.attempts, 1)
      assert.equal(digests(jobId).length, 0)
      assert.equal(successfulWatermark(db, bindingId), 0)
      const other = seedJob({ bindingId: 'bind_after_expiry', projectId: 'proj_after_expiry', sessionRef: 'sess-after-expiry',
        sources: [{ id: 'src_after_expiry', text: '其他材料', turn: 'expired-revoke@1' }] })
      const next = await runDigestWorkerOnce({ db: reopened.db, now,
        summarize: async () => ({ goal: 'other', provider: 'test', model: 'local' }) })
      assert.equal(next.steps[0]?.jobId, other)
      assert.equal(next.succeeded, 1)
    } finally { reopened.db.close() }
  })

  await test('已授权派发后强杀子进程：租期内不抢占，到期只对账，重复轮询零发送', async () => {
    const bindingId = 'bind_digest_kill'
    isolate(bindingId)
    clock = T0
    const jobId = seedJob({ bindingId, projectId: 'proj_digest_kill', sessionRef: 'sess-digest-kill',
      sources: [{ id: 'src_digest_kill', text: '合成材料', turn: 'kill@1' }] })
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { openDatabase } from '${new URL('../packages/core/dist/adapter.js', import.meta.url).href}'
      import { runDigestWorkerOnce } from '${new URL('../dist/lib/digest-worker.js', import.meta.url).href}'
      import { writeSync } from 'node:fs'
      const {db} = await openDatabase({file:process.argv[1]})
      await runDigestWorkerOnce({db,now:()=>new Date(process.argv[2]),authorize:()=>true,
        summarize:async () => {
          writeSync(1, 'sent-once')
          process.kill(process.pid,'SIGKILL')
        }})
    `, file, iso(T0)], { windowsHide: true, encoding: 'utf8', timeout: 20000 })
    assert.equal(child.error, undefined)
    assert.notEqual(child.status, 0)
    assert.equal(child.stdout, 'sent-once')
    assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-pending')
    let calls = 0
    for (const offset of [LEASE - 1, LEASE, LEASE * 2]) {
      clock = new Date(T0.getTime() + offset)
      const result = await runDigestWorkerOnce({ db, now, authorize: () => true,
        summarize: async () => { calls++; throw new Error('unexpected replay') } })
      assert.equal(result.processed, 0)
      assert.equal(jobRow(jobId)?.status, offset < LEASE ? 'running' : 'failed')
    }
    assert.equal(calls, 0)
    assert.equal(jobRow(jobId)?.attempts, 1)
    assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-unresolved')
    assert.equal(digests(jobId).length, 0)
    assert.equal(successfulWatermark(db, bindingId), 0)
  })

  await test('同绑定已有后段排队：在途、超期未决及无归属响应均挡住领取，其他绑定仍可领', async () => {
    const bindingId = 'bind_a_dispatch_barrier'
    isolate(bindingId)
    const jobId = seedJob({ bindingId, projectId: 'proj_barrier', sessionRef: 'sess-barrier',
      sources: [{ id: 'src_barrier', text: '已派发', turn: 'barrier@1' }] })
    assert.equal(claimDigestJob({ db, now: T0 })?.jobId, jobId)
    const later = enqueueDigestJob({ db, bindingId, fromSeq: 3, toSeq: 4, now: T0 }).job!
    seedSource('src_later', 'sess-barrier', '后段', 'barrier@3')
    sealInput(later.jobId, 1, 'src_later', 'barrier@3')
    db.run('UPDATE digest_jobs SET from_consumption_seq=3,to_consumption_seq=4 WHERE job_id=?', [later.jobId])
    const other = seedJob({ bindingId: 'bind_z_independent', projectId: 'proj_other', sessionRef: 'sess-other',
      sources: [{ id: 'src_other', text: '独立', turn: 'other@1' }] })
    const peer = (await openDatabase({ file, driverPreference: 'auto', logger: quiet })).db
    try {
      const at = (ms: number) => new Date(T0.getTime() + ms)
      // 第一条已领但尚未写派发意图，另一进程也不能先把后段拿走。
      assert.equal(claimDigestJob({ db: peer, now: at(1) })?.jobId, other)
      db.run("UPDATE digest_jobs SET error_code='digest-dispatch-pending' WHERE job_id=?", [jobId])
      assert.equal(claimDigestJob({ db: peer, now: at(LEASE - 1) }), null)
      db.run("UPDATE digest_jobs SET status='cancelled' WHERE job_id=?", [other])
      for (const ms of [LEASE, LEASE + 1]) {
        assert.equal(claimDigestJob({ db: peer, now: at(ms) }), null)
        assert.equal(jobRow(jobId)?.error_code, 'digest-dispatch-unresolved')
      }
      db.run("UPDATE digest_jobs SET error_code='digest-response-unattributed' WHERE job_id=?", [jobId])
      assert.equal(claimDigestJob({ db: peer, now: at(LEASE + 2) }), null)
      assert.equal(jobRow(later.jobId)?.attempts, 0)
      assert.equal(jobRow(later.jobId)?.status, 'pending')
      assert.equal(successfulWatermark(peer, bindingId), 0)
      assert.equal(digests(later.jobId).length, 0)
      // 对照组：已有明确失败的普通作业沿用原领取语义。
      db.run("UPDATE digest_jobs SET error_code='digest-summary-invalid' WHERE job_id=?", [jobId])
      assert.equal(claimDigestJob({ db: peer, now: at(LEASE + 3) })?.jobId, later.jobId)
    } finally {
      peer.close()
    }
  })

  await test('后段先领，前段在派发前变为未决：不调用模型且只退回未派发的后段', async () => {
    const bindingId = 'bind_raced_dispatch'
    isolate(bindingId)
    const later = seedJob({ bindingId, projectId: 'proj_raced', sessionRef: 'sess-raced',
      sources: [{ id: 'src_raced', text: '后段', turn: 'raced@17' }], fromSeq: 17, toSeq: 24 })
    const first = enqueueDigestJob({ db, bindingId, fromSeq: 9, toSeq: 16, now: T0 }).job!
    db.run('UPDATE digest_jobs SET from_consumption_seq=9,to_consumption_seq=16 WHERE job_id=?', [first.jobId])
    const peer = (await openDatabase({ file, driverPreference: 'auto', logger: quiet })).db
    let calls = 0
    try {
      const run = await runDigestWorkerOnce({ db, now: () => T0, authorize: () => true,
        resolveRoute: () => {
          assert.equal(claimDigestJob({ db: peer, now: T0 })?.jobId, first.jobId)
          peer.run("UPDATE digest_jobs SET status='failed',error_code='digest-response-unattributed' WHERE job_id=?", [first.jobId])
          return { provider: 'probe', model: 'probe' }
        },
        summarize: async () => { calls++; throw new Error('unexpected dispatch') },
      })
      assert.equal(calls, 0)
      assert.equal(run.steps[0]?.status, 'deferred')
      assert.equal(jobRow(first.jobId)?.error_code, 'digest-response-unattributed')
      assert.equal(jobRow(later)?.status, 'pending')
      assert.equal(jobRow(later)?.attempts, 0)
      assert.equal(successfulWatermark(peer, bindingId), 0)
    } finally {
      peer.close()
    }
  })

  for (const damaged of [false, true]) await test(damaged
    ? '强杀后素材同时失效：先隔离再对账，重启与迟到回执均不重复扣量'
    : '预算派发后无响应强杀：重启即保守对账，迟到回执不复派或重复计费', async () => {
    const bindingId = damaged ? 'bind_budget_lost' : 'bind_budget_kill'
    isolate(bindingId)
    const jobId = seedJob({ bindingId, projectId: 'proj_' + bindingId, sessionRef: 'sess-' + bindingId,
      sources: [{ id: 'src_' + bindingId, text: '合成材料', turn: 'budget@1' }] })
    const beforeBudget = db.get<{ n: number }>("SELECT COUNT(*) n FROM activity_budget_runs WHERE action='model-call'")!.n
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { openDatabase, setActivityBudgetPolicy, readActivityBudgetLimits, runBudgetedActivity }
        from '${new URL('../packages/core/dist/index.js', import.meta.url).href}'
      import { runDigestWorkerOnce } from '${new URL('../dist/lib/digest-worker.js', import.meta.url).href}'
      import { createDigestSummarizer } from '${new URL('../dist/lib/digest-summarizer.js', import.meta.url).href}'
      import { UsageWriter, readSelfUsage } from '${new URL('../dist/lib/self-usage.js', import.meta.url).href}'
      import { writeSync } from 'node:fs'
      const { db } = await openDatabase({ file: process.argv[1] })
      setActivityBudgetPolicy(db, { actions: 2, concurrency: 1 })
      const writer = () => new UsageWriter(db, () => true, code => { throw new Error(code) })
      const usage = writer()
      await runDigestWorkerOnce({ db, authorize: () => true, resolveRoute: () => ({provider:'fixture', model:'local'}),
        summarize: createDigestSummarizer({
          beginUsage: receipt => usage.begin(receipt), recordUsage: receipt => usage.record(receipt),
          activityBudget: (action, signal, run, controls) =>
            runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, run, controls),
          stream: { async *stream() {
            writer().close()
            if (readSelfUsage(db, 0, Date.now(), {provider:'fixture'}).pendingReceipts !== 1)
              throw new Error('live process reclaimed')
            writeSync(1, 'issued-once')
            process.kill(process.pid, 'SIGKILL')
          } },
        }) })
    `, file], { windowsHide: true, encoding: 'utf8', timeout: 20000 })
    assert.equal(child.error, undefined)
    assert.notEqual(child.status, 0)
    assert.equal(child.stdout, 'issued-once', child.stderr)
    const reopened = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
    const conn = reopened.db
    try {
      const budget = () => conn.get<{ id: string; state: string; consumption: string | null; reservation: string }>(
        "SELECT run_id id, state, consumption, reservation FROM activity_budget_runs WHERE action='model-call' ORDER BY rowid DESC LIMIT 1")!
      const id = internalUsageId(budget().id, jobId)
      const at = conn.get<{ at: number }>('SELECT started_at at FROM self_usage_calls WHERE call_id=?', [id])!.at
      const receipt = { id, at, model: 'local', provider: 'fixture', purpose: 'digest' }
      const view = () => readSelfUsage(conn, 0, Date.now(), { runKey: budget().id })
      const start = (writable: boolean) => new UsageWriter(conn, () => writable, code => assert.fail(code))
      start(false).close()
      assert.equal(view().pendingReceipts, 1)
      assert.equal(budget().state, 'dispatched')
      if (damaged) {
        // 模拟恢复时发现原封存集合不完整，先执行启动清扫，再允许用量写入。
        conn.run('UPDATE digest_jobs SET input_count=2 WHERE job_id=?', [jobId])
        const reopen = (allowed: boolean) => resumeDigestBacklog({ db: conn, now: new Date(),
          allowBinding: b => allowed && b.bindingId === bindingId })
        assert.equal(reopen(false).unresolvedDispatches, 0)
        assert.equal(hasQuarantinedSeal(conn, bindingId), true)
        assert.equal(reopen(true).unresolvedDispatches, 1)
        assert.equal(reopen(true).quarantined, 0)
        assert.equal(jobRow(jobId)?.error_code, 'sealed_inputs_changed:dispatch-unresolved:count-mismatch')
      }
      const mismatched = internalUsageId(budget().id, 'unrelated-job')
      conn.run('UPDATE self_usage_calls SET call_id=? WHERE call_id=?', [mismatched, id])
      start(true).close()
      assert.equal(view().pendingReceipts, 1)
      assert.equal(budget().state, 'dispatched')
      conn.run('UPDATE self_usage_calls SET call_id=? WHERE call_id=?', [id, mismatched])
      const warnings: string[] = []
      conn.exec("CREATE TEMP TRIGGER prevent_settlement BEFORE UPDATE ON self_usage_calls BEGIN SELECT RAISE(IGNORE); END")
      new UsageWriter(conn, () => true, code => warnings.push(code)).close()
      assert.deepEqual(warnings, ['USAGE_RECOVERY_INCOMPLETE'])
      assert.equal(view().pendingReceipts, 1)
      assert.equal(budget().state, 'dispatched', 'a missing receipt update must roll back the budget change')
      conn.exec('DROP TRIGGER prevent_settlement')
      // A paused writer has no in-memory receipts. Release must restore the
      // durable orphan, including when the release races a local transaction.
      let writable = false
      const stale = new UsageWriter(conn, () => writable, code => assert.fail(code))
      stale.close()
      writable = true
      stale.resume()
      assert.equal(view().pendingReceipts, 1)
      writable = false
      const writer = new UsageWriter(conn, () => writable, code => assert.fail(code))
      assert.equal(writer.recoveryPaused, true)
      writer.resume()
      assert.equal(view().pendingReceipts, 1)
      assert.equal(writer.deferred, 0)
      writable = true
      if (damaged) {
        conn.transaction(() => {
          assert.equal(conn.inTransaction, true)
          writer.resume()
          assert.equal(budget().state, 'dispatched')
          assert.equal(view().pendingReceipts, 1)
        })
        for (let i = 0; i < 60 && view().pendingReceipts; i++) await new Promise(resolve => setTimeout(resolve, 25))
      } else writer.resume()
      assert.equal(view().pendingReceipts, 0)
      assert.equal(writer.recoveryPaused, false)
      writer.resume()
      assert.equal(budget().state, 'unknown')
      assert.equal(budget().consumption, budget().reservation)
      const { used } = readActivityBudget(conn, readActivityBudgetLimits(conn))
      assert.equal(used.modelCalls, beforeBudget + 1)
      assert.equal(used.unknown, beforeBudget + 1)
      assert.equal(used.modelPriceUnknown, beforeBudget + 1)
      assert.equal(used.concurrency, 0)
      assert.equal(view().pendingReceipts, 0)
      assert.equal(view().unconfirmedDispatches, 1)
      assert.equal(view().samples.length, 0)
      assert.equal(view().categories[0].calls, 0)
      assert.equal(jobRow(jobId)?.status, damaged ? 'failed' : 'running')
      clock = new Date(Date.now() + LEASE)
      const retry = () => runDigestWorkerOnce({ db: conn, now, authorize: () => true,
        summarize: async () => { throw new Error('unexpected replay') } })
      assert.equal((await retry()).processed, 0)
      assert.equal(jobRow(jobId)?.error_code, damaged
        ? 'sealed_inputs_changed:dispatch-unresolved:count-mismatch' : 'digest-dispatch-unresolved')
      assert.equal(successfulWatermark(db, bindingId), 0)
      writer.close()
      // The shared budget can also recover first, before a deferred usage
      // journal is available. Its terminal row must not be rewritten.
      conn.run('UPDATE self_usage_calls SET price_snapshot=? WHERE call_id=?', [JSON.stringify({ dispatch: 'pending' }), id])
      start(true).close()
      assert.equal(view().unconfirmedDispatches, 1)
      const late = { ...receipt, usage: { inputTokens: 8, outputTokens: 3 } }
      recordSelfCall(conn, { ...late, provider: 'different' })
      assert.equal(view().unconfirmedDispatches, 1)
      recordSelfCall(conn, late)
      recordSelfCall(conn, late)
      start(true).close()
      assert.equal(view().unconfirmedDispatches, 0)
      assert.equal(view().categories[0].calls, 1)
      assert.equal(view().categories[0].tokens, 11)
      assert.equal(budget().consumption, budget().reservation)
      assert.equal((await retry()).processed, 0)
      assert.equal(jobRow(jobId)?.attempts, 1)
      assert.equal(digests(jobId).length, 0)
    } finally { conn.close() }
  })

  await test('响应来源不明且用量未落盘：仅在派发进程退出后转待核，迟到用量仅记一次', async () => {
    const bindingId = 'bind_orphan_response'
    isolate(bindingId)
    const jobId = seedJob({ bindingId, projectId: 'proj_orphan_response', sessionRef: 'sess-orphan-response',
      sources: [{ id: 'src_orphan_response', text: '合成材料', turn: 'orphan@1' }] })
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { openDatabase, setActivityBudgetPolicy, readActivityBudgetLimits, runBudgetedActivity }
        from '${new URL('../packages/core/dist/index.js', import.meta.url).href}'
      import { runDigestWorkerOnce } from '${new URL('../dist/lib/digest-worker.js', import.meta.url).href}'
      import { UsageWriter, internalUsageId, readSelfUsage } from '${new URL('../dist/lib/self-usage.js', import.meta.url).href}'
      import assert from 'node:assert/strict'
      const { db } = await openDatabase({ file: process.argv[1] })
      setActivityBudgetPolicy(db, { actions: 3, concurrency: 1 })
      const start = () => new UsageWriter(db, () => true, code => assert.fail(code))
      const writer = start()
      const attempt = await runDigestWorkerOnce({ db, authorize: () => true, summarize: async input => {
        let runId
        const at = Date.now()
        return runBudgetedActivity(db, () => readActivityBudgetLimits(db), 'model-call',
          new AbortController().signal, async () => {
            writer.begin({ id: internalUsageId(runId, input.jobId), at, model: 'orphan', purpose: 'digest' })
            // The terminal job and conservative budget committed; the usage writer lost the final frame.
            throw Object.assign(new Error('unattributed'), { code: 'digest-response-unattributed' })
          }, { onDispatch: id => { runId = id } })
      } })
      assert.equal(attempt.steps[0].failure, 'response-unattributed')
      start().close()
      assert.equal(readSelfUsage(db, 0, Date.now(), { model: 'orphan' }).pendingReceipts, 1)
      db.close()
    `, file], { windowsHide: true, encoding: 'utf8', timeout: 20000 })
    assert.equal(child.status, 0, child.stderr)
    const { db: peer } = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
    try {
      const budget = () => peer.get<{ id: string; state: string; consumption: string }>(
        "SELECT run_id id,state,consumption FROM activity_budget_runs WHERE action='model-call' ORDER BY rowid DESC LIMIT 1")!
      const original = budget()
      assert.equal(original.state, 'unknown')
      const id = internalUsageId(original.id, jobId)
      const at = peer.get<{ at: number }>('SELECT started_at at FROM self_usage_calls WHERE call_id=?', [id])!.at
      const view = () => readSelfUsage(peer, 0, Date.now(), { runKey: original.id })
      const recover = () => new UsageWriter(peer, () => true, code => assert.fail(code)).close()
      assert.equal(view().pendingReceipts, 1)
      // Simulate an unrelated writer during activation. No receipt writes or
      // new digest turns should be needed to finish orphan reconciliation.
      const notices: string[] = []
      const timeout = peer.get<{ timeout: number }>('PRAGMA busy_timeout')!.timeout
      peer.exec('PRAGMA busy_timeout = 25')
      db.exec('BEGIN IMMEDIATE')
      let waiting: UsageWriter
      try {
        waiting = new UsageWriter(peer, () => true, code => notices.push(code))
        assert.equal(view().pendingReceipts, 1)
        assert.equal(peer.get<{ timeout: number }>('PRAGMA busy_timeout')!.timeout, 25)
        assert.equal(waiting.deferred, 0)
      } finally {
        db.exec('ROLLBACK')
        peer.exec('PRAGMA busy_timeout = ' + timeout)
      }
      try {
        for (let i = 0; i < 60 && view().pendingReceipts; i++) await new Promise(resolve => setTimeout(resolve, 25))
        assert.deepEqual([view().pendingReceipts, view().unconfirmedDispatches], [0, 1])
        assert.equal(waiting.incomplete, false)
        assert.deepEqual(notices, [])
        assert.equal(peer.get<{ timeout: number }>('PRAGMA busy_timeout')!.timeout, timeout)
      } finally { waiting.close() }
      recover()
      recover()
      assert.deepEqual([view().pendingReceipts, view().unconfirmedDispatches, view().samples.length], [0, 1, 0])
      const late = { id, at, purpose: 'digest', model: 'orphan', usage: { inputTokens: 5, outputTokens: 2 } }
      recordSelfCall(peer, late)
      recordSelfCall(peer, late)
      recover()
      assert.deepEqual([view().unconfirmedDispatches, view().categories[0].calls, view().categories[0].tokens], [0, 1, 7])
      assert.deepEqual(budget(), original)
      assert.equal(jobRow(jobId)?.error_code, 'digest-response-unattributed')
      assert.equal(jobRow(jobId)?.attempts, 1)
      assert.equal(claimDigestJob({ db: peer, now: new Date(Date.now() + LEASE) }), null)
      assert.equal(successfulWatermark(peer, bindingId), 0)
    } finally { peer.close() }
  })

  await test('旧领取者迟到失败：B 成功后 A 抛错也改不动 B', async () => {
    clock = T0
    isolate('bind_w12')
    const jobId = seedJob({
      bindingId: 'bind_w12',
      projectId: 'proj_w12',
      sessionRef: 'sess-w12',
      sources: [{ id: 'src_w12_u', text: '甲标记：A 会挂起再抛错', turn: 'turn@1' }],
    })

    let openGate: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    const first = runDigestWorkerOnce({
      db,
      now,
      summarize: async () => {
        await gate
        throw new Error('模型在 B 成功后才发现失败')
      },
    })

    clock = new Date(T0.getTime() + LEASE + 5_000)
    const second = await runDigestWorkerOnce({
      db,
      now,
      summarize: async () => ({ goal: 'B 的摘要', provider: 'probe-b', model: 'probe-b' }),
    })
    assert.equal(second.steps[0]?.status, 'succeeded')
    const watermarkAfterB = successfulWatermark(db, 'bind_w12')

    ;(openGate as (() => void) | null)?.()
    const firstRun = await first
    assert.equal(firstRun.steps[0]?.status, 'lease-lost', 'A 的迟到失败必须认输')
    const store = digests(jobId)
    assert.equal(store.length, 1)
    assert.equal(String(JSON.parse(store[0]?.body_json ?? '{}').goal), 'B 的摘要')
    assert.equal(successfulWatermark(db, 'bind_w12'), watermarkAfterB, '水位不得被 A 再推一次')
    assert.equal(jobRow(jobId)?.status, 'succeeded', 'A 的迟到失败不得改写终态')
  })
} finally {
  db.close?.()
  rmSync(dir, { recursive: true, force: true })
  console.log(`\n[digest-worker] ${passed} 通过 / ${failed} 失败`)
  if (failed > 0) process.exitCode = 1
}

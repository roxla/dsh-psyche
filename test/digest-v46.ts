/**
 * C2-2 / 第 89 轮：Schema v46 的验收锁（W6a–W6f）。
 *
 * 这一套只锁「字段语义拆分」这一件事：
 *   committed_to_seq        = 历史摘要水位，冻结只读
 *   committed_consumption_seq = 唯一摘要消费水位，只由合法摘要完成推进
 *   handoff_seq             = 独立项目交接进度，只由项目交接推进
 *
 * 任何一条被混写，都意味着「不可变区间」在业务层被绕过——数据库层的触发器管不到。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrate, openDatabase, SCHEMA_VERSION } from '../packages/core/dist/index.js'
import {
  claimDigestJob,
  completeDigestJob,
  DIGEST_RANGE_VERSION,
  legacyWatermark,
  planDigestJob,
  successfulWatermark,
} from '../packages/core/dist/session-digest.js'
import { bindSession, ensureProject, saveCheckpoint } from '../packages/core/dist/project-handoff-store.js'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-digest-v46-'))

const T0 = '2026-11-26T04:00:00.000Z'
const T1 = '2026-11-26T05:00:00.000Z'
const T2 = '2026-11-26T06:00:00.000Z'
const eventMeta = '{"dsh":{"timeSource":"event"}}'

let passed = 0
let failed = 0

function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${name}`)
    return
  }
  failed += 1
  console.log(`  FAIL ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
}

function eq(name: string, actual: unknown, expected: unknown): void {
  check(name, actual === expected, { actual, expected })
}

async function setup(): Promise<{ db: Awaited<ReturnType<typeof openDatabase>>['db']; file: string }> {
  const file = join(dir, `memory-${passed}-${Date.now()}.sqlite3`)
  const opened = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
  await migrate(opened.db, quiet)
  opened.db.run(
    `INSERT OR IGNORE INTO persona_config (persona_id, created_at, updated_at) VALUES ('main', ?, ?)`,
    [T0, T0],
  )
  return { db: opened.db, file }
}

type Db = Awaited<ReturnType<typeof openDatabase>>['db']

function seedDigestFixture(db: Db, bindingId: string, projectId: string, sessionRef: string): void {
  db.run(
    `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
     VALUES (?, 'main', ?, 'active', ?, ?)`,
    [projectId, projectId, T0, T0],
  )
  db.run(
    `INSERT INTO project_session_bindings (
       binding_id, project_id, persona_id, platform, session_ref, grant_generation,
       committed_to_seq, bound_at, unbound_at
     ) VALUES (?, ?, 'main', 'desktop', ?, 'gen-1', 0, ?, NULL)`,
    [bindingId, projectId, sessionRef, T0],
  )
  for (let turn = 1; turn <= 8; turn += 1) {
    for (const origin of ['user', 'self'] as const) {
      db.run(
        `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
         VALUES (?, 'main', 'desktop', 'desktop', ?, ?, 'message', ?, ?, ?, ?, ?)`,
        [
          `src_${bindingId}_${turn}${origin === 'user' ? 'u' : 'a'}`,
          sessionRef,
          origin,
          `第 ${turn} 轮 ${origin}`,
          eventMeta,
          T1,
          T1,
          `turn@${turn}`,
        ],
      )
    }
  }
}

function triple(db: Db, bindingId: string): { legacy: number; consumption: number; handoff: number } {
  const row = db.get<{ committed_to_seq?: number; committed_consumption_seq?: number; handoff_seq?: number }>(
    'SELECT committed_to_seq, committed_consumption_seq, handoff_seq FROM project_session_bindings WHERE binding_id = ?',
    [bindingId],
  )
  return {
    legacy: Number(row?.committed_to_seq ?? -1),
    consumption: Number(row?.committed_consumption_seq ?? -1),
    handoff: Number(row?.handoff_seq ?? -1),
  }
}

function revisionInput(goal: string) {
  return {
    repoRef: 'dsh-psyche@main@3e28d78',
    lastActiveAt: T1,
    currentGoal: goal,
    completed: ['v46'],
    blockers: [] as string[],
    nextSteps: ['验收'],
    dependencies: ['better-sqlite3'],
    decisions: ['历史水位只读'],
    confidence: 'medium' as const,
    generator: 'rules:v1',
  }
}

console.log('[digest-v46] W6 字段语义验收')

// ── W6a：项目交接只更新 handoff_seq，不动两个摘要水位
{
  const { db } = await setup()
  ensureProject(db, { projectId: 'p_w6a', canonicalName: 'W6A' })
  bindSession(db, { bindingId: 'b_w6a', projectId: 'p_w6a', platform: 'desktop', sessionRef: 's_w6a', grantGeneration: 'g1' })

  const saved = saveCheckpoint(db, {
    projectId: 'p_w6a',
    bindingId: 'b_w6a',
    fromSeq: 1,
    toSeq: 8,
    algorithmVersion: 'v1',
    digest: { bodyJson: '{"goal":"交接"}' },
    revision: revisionInput('交接'),
  })
  eq('W6a 项目交接保存成功', saved.saved, true)
  const after = triple(db, 'b_w6a')
  eq('W6a 交接进度推进到 8', after.handoff, 8)
  eq('W6a 摘要消费水位没被交接推动', after.consumption, 0)
  eq('W6a 历史水位仍是 0', after.legacy, 0)
}

// ── W6b：摘要完成只推进消费水位，不动交接进度与历史水位
{
  const { db } = await setup()
  seedDigestFixture(db, 'b_w6b', 'p_w6b', 's_w6b')
  const planned = planDigestJob({
    db,
    bindingId: 'b_w6b',
    sessionRef: 's_w6b',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  })
  eq('W6b 规划出任务', planned.status, 'ready', planned.status)
  const jobId = planned.job?.jobId ?? ''
  const claimed = claimDigestJob({ db, now: new Date(T2) })
  eq('W6b 领到该任务', claimed?.jobId, jobId)
  const sourceIds = db
    .all<{ source_id: string }>('SELECT source_id FROM digest_job_inputs WHERE job_id = ?', [jobId])
    .map((row) => row.source_id)
  const done = completeDigestJob({
    db,
    jobId,
    attempts: claimed?.attempts ?? 0,
    bodyJson: '{"summary":"w6b"}',
    sourceIds,
    now: new Date(T2),
  })
  eq('W6b 任务完成', done.status, 'completed', done.status)
  eq('W6b 消费水位推进到 8', successfulWatermark(db, 'b_w6b'), 8)
  eq('W6b 历史水位保持只读', legacyWatermark(db, 'b_w6b'), 0)
  eq('W6b 交接进度没被摘要推动', triple(db, 'b_w6b').handoff, 0)
}

// ── W6c：v45 → v46 保留历史混写值，不自动回填
{
  const { db } = await setup()
  // 还原成 v45 的形状：拆掉 v46 的触发器、删掉 v46 的列、抹掉迁移登记。
  db.run('DROP TRIGGER IF EXISTS trg_bindings_committed_to_seq_frozen')
  db.run('DROP TRIGGER IF EXISTS trg_bindings_committed_to_seq_no_replace')
  db.run('ALTER TABLE project_session_bindings DROP COLUMN handoff_seq')
  db.run('DELETE FROM schema_migrations WHERE version IN (46, 47, 48)')
  // v47 的额度账本两张表也要撤掉，否则重放迁移会撞「已存在」。
  db.run('DROP TABLE IF EXISTS qq_quota_reservations')
  db.run('DROP TABLE IF EXISTS qq_quota_meta')
  db.run('PRAGMA user_version = 45')
  ensureProject(db, { projectId: 'p_w6c', canonicalName: 'W6C' })
  bindSession(db, { bindingId: 'b_w6c', projectId: 'p_w6c', platform: 'desktop', sessionRef: 's_w6c', grantGeneration: 'g1' })
  // v45 时代这个列是两件事混写的：这里写一个「不可解释的 7」。
  db.run(`UPDATE project_session_bindings SET committed_to_seq = 7 WHERE binding_id = 'b_w6c'`)
  eq('W6c 已倒回 v45', Number(db.get<{ user_version?: number }>('PRAGMA user_version')?.user_version ?? 0), 45)

  await migrate(db, quiet)
  eq('W6c 重新迁移到 v46', Number(db.get<{ user_version?: number }>('PRAGMA user_version')?.user_version ?? 0), SCHEMA_VERSION)
  const after = triple(db, 'b_w6c')
  eq('W6c 历史混写值原样保留（不回填、不清零）', after.legacy, 7)
  eq('W6c 新的交接进度从 0 开始（不照抄历史水位）', after.handoff, 0)
}

// ── W6d：普通 UPDATE 与 REPLACE 都不能改写历史水位
{
  const { db } = await setup()
  ensureProject(db, { projectId: 'p_w6d', canonicalName: 'W6D' })
  bindSession(db, { bindingId: 'b_w6d', projectId: 'p_w6d', platform: 'desktop', sessionRef: 's_w6d', grantGeneration: 'g1' })

  let updateBlocked = false
  try {
    db.run(`UPDATE project_session_bindings SET committed_to_seq = 5 WHERE binding_id = 'b_w6d'`)
  } catch {
    updateBlocked = true
  }
  check('W6d 普通 UPDATE 改不动历史水位', updateBlocked)
  eq('W6d 历史水位仍是 0', triple(db, 'b_w6d').legacy, 0)

  let replaceBlocked = false
  try {
    db.run(
      `INSERT OR REPLACE INTO project_session_bindings (
         binding_id, project_id, persona_id, platform, session_ref, grant_generation,
         committed_to_seq, bound_at, unbound_at
       ) VALUES ('b_w6d', 'p_w6d', 'main', 'desktop', 's_w6d', 'gen-2', 9, ?, NULL)`,
      [T0],
    )
  } catch {
    replaceBlocked = true
  }
  check('W6d INSERT OR REPLACE 也绕不过历史水位冻结', replaceBlocked)
  eq('W6d REPLACE 之后历史水位没被改写', triple(db, 'b_w6d').legacy, 0)
}

// ── W6e：重复迁移、重启后字段语义与进度都保持一致
{
  const { db, file } = await setup()
  ensureProject(db, { projectId: 'p_w6e', canonicalName: 'W6E' })
  bindSession(db, { bindingId: 'b_w6e', projectId: 'p_w6e', platform: 'desktop', sessionRef: 's_w6e', grantGeneration: 'g1' })
  saveCheckpoint(db, {
    projectId: 'p_w6e',
    bindingId: 'b_w6e',
    fromSeq: 1,
    toSeq: 8,
    algorithmVersion: 'v1',
    digest: { bodyJson: '{"goal":"重启"}' },
    revision: revisionInput('重启'),
  })
  const again = await migrate(db, quiet)
  eq('W6e 重复迁移不产生新步骤', again.length, 0)
  db.close?.()

  const reopened = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
  const after = triple(reopened.db, 'b_w6e')
  eq('W6e 重启后交接进度仍是 8', after.handoff, 8)
  eq('W6e 重启后历史水位仍是 0', after.legacy, 0)
  eq('W6e 重启后消费水位仍是 0', after.consumption, 0)
  reopened.db.close()
}

// ── W6f：交接历史证据不足时，不错误跳过尚未覆盖的内容
{
  const { db } = await setup()
  ensureProject(db, { projectId: 'p_w6f', canonicalName: 'W6F' })
  bindSession(db, { bindingId: 'b_w6f', projectId: 'p_w6f', platform: 'desktop', sessionRef: 's_w6f', grantGeneration: 'g1' })
  // 先存一个从 9 开始的区间：前面的 1..8 没有覆盖，进度只能停在 0。
  saveCheckpoint(db, {
    projectId: 'p_w6f',
    bindingId: 'b_w6f',
    fromSeq: 9,
    toSeq: 16,
    algorithmVersion: 'v1',
    digest: { bodyJson: '{"goal":"跳过开头"}' },
    revision: revisionInput('跳过开头'),
  })
  eq('W6f 只存后半段时进度停在 0（不跳过未覆盖的 1..8）', triple(db, 'b_w6f').handoff, 0)

  saveCheckpoint(db, {
    projectId: 'p_w6f',
    bindingId: 'b_w6f',
    fromSeq: 1,
    toSeq: 8,
    algorithmVersion: 'v1',
    digest: { bodyJson: '{"goal":"补齐开头"}' },
    revision: revisionInput('补齐开头'),
  })
  eq('W6f 补齐开头后进度一次推到 16', triple(db, 'b_w6f').handoff, 16)
}

// ── W6g：saveCheckpoint() 走摘要任务的完成路径时，必须与 completeDigestJob() 等价
//   （第 90/8 轮第 2 条：租约令牌一致、封存校验通过、结算与水位推进同一事务）
{
  const { db } = await setup()
  seedDigestFixture(db, 'b_w6g', 'p_w6g', 's_w6g')
  const planNow = new Date(T2)
  const planned = planDigestJob({
    db,
    bindingId: 'b_w6g',
    sessionRef: 's_w6g',
    now: planNow,
    minTurns: 8,
    personaId: 'main',
    platform: 'desktop',
  })
  eq('W6g 规划出可执行任务', planned.status, 'ready')
  const claimed = claimDigestJob({ db, now: planNow })
  eq('W6g 领取到任务', claimed !== null, true)
  const jobId = String(claimed?.jobId ?? '')
  const attempts = Number(claimed?.attempts ?? 0)

  let missingToken = ''
  try {
    saveCheckpoint(db, {
      projectId: 'p_w6g',
      bindingId: 'b_w6g',
      fromSeq: 1,
      toSeq: 8,
      algorithmVersion: DIGEST_RANGE_VERSION,
      digest: { bodyJson: '{"goal":"缺令牌"}' },
      revision: revisionInput('缺令牌'),
    })
  } catch (error) {
    missingToken = String((error as Error).message ?? '')
  }
  check('W6g 缺租约令牌时拒收', missingToken.includes('租约令牌'), { missingToken })
  eq(
    'W6g 缺令牌被拒后任务仍在运行',
    String(db.get<{ status?: string }>('SELECT status FROM digest_jobs WHERE job_id = ?', [jobId])?.status ?? ''),
    'running',
  )

  let wrongToken = ''
  try {
    saveCheckpoint(db, {
      projectId: 'p_w6g',
      bindingId: 'b_w6g',
      fromSeq: 1,
      toSeq: 8,
      algorithmVersion: DIGEST_RANGE_VERSION,
      digest: { bodyJson: '{"goal":"错令牌"}' },
      revision: revisionInput('错令牌'),
      attempts: attempts + 7,
      now: planNow,
    })
  } catch (error) {
    wrongToken = String((error as Error).message ?? '')
  }
  check('W6g 令牌不一致时拒收', wrongToken.includes('未通过完成校验'), { wrongToken })
  check(
    'W6g 令牌不一致的拒绝原因记为 lease-lost',
    wrongToken.includes('lease-lost') || wrongToken.includes('租约'),
    { wrongToken },
  )

  db.run("DELETE FROM sources WHERE source_id = 'src_b_w6g_3u'")
  let tampered = ''
  try {
    saveCheckpoint(db, {
      projectId: 'p_w6g',
      bindingId: 'b_w6g',
      fromSeq: 1,
      toSeq: 8,
      algorithmVersion: DIGEST_RANGE_VERSION,
      digest: { bodyJson: '{"goal":"封存被改"}' },
      revision: revisionInput('封存被改'),
      attempts,
      now: planNow,
    })
  } catch (error) {
    tampered = String((error as Error).message ?? '')
  }
  check('W6g 封存素材被改动后拒收', tampered.includes('未通过完成校验'), { tampered })
  eq('W6g 封存校验失败不推进消费水位', triple(db, 'b_w6g').consumption, 0)

  seedDigestFixture(db, 'b_w6g2', 'p_w6g2', 's_w6g2')
  const planned2 = planDigestJob({
    db,
    bindingId: 'b_w6g2',
    sessionRef: 's_w6g2',
    now: planNow,
    minTurns: 8,
    personaId: 'main',
    platform: 'desktop',
  })
  eq('W6g 第二个绑定也规划出任务', planned2.status, 'ready')
  const claimed2 = claimDigestJob({ db, now: planNow })
  const jobId2 = String(claimed2?.jobId ?? '')
  const attempts2 = Number(claimed2?.attempts ?? 0)
  const settled = saveCheckpoint(db, {
    projectId: 'p_w6g2',
    bindingId: 'b_w6g2',
    fromSeq: 1,
    toSeq: 8,
    algorithmVersion: DIGEST_RANGE_VERSION,
    digest: { bodyJson: '{"goal":"正常结算"}' },
    revision: revisionInput('正常结算'),
    attempts: attempts2,
    now: planNow,
  })
  eq('W6g 令牌正确时保存成功', settled.saved, true)
  eq(
    'W6g 任务被结算成 succeeded',
    String(db.get<{ status?: string }>('SELECT status FROM digest_jobs WHERE job_id = ?', [jobId2])?.status ?? ''),
    'succeeded',
  )
  eq('W6g 消费水位推进到 8', triple(db, 'b_w6g2').consumption, 8)
  eq('W6g 历史水位仍保持 0', triple(db, 'b_w6g2').legacy, 0)

  // 重复结算：要么按重放直接返回 saved=false，要么被内核拒收——两条都不许再推水位。
  let replayed = ''
  let replayedSaved: boolean | null = null
  try {
    const again = saveCheckpoint(db, {
      projectId: 'p_w6g2',
      bindingId: 'b_w6g2',
      fromSeq: 1,
      toSeq: 8,
      algorithmVersion: DIGEST_RANGE_VERSION,
      digest: { bodyJson: '{"goal":"重复结算"}' },
      revision: revisionInput('重复结算'),
      attempts: attempts2,
      now: planNow,
    })
    replayedSaved = again.saved
  } catch (error) {
    replayed = String((error as Error).message ?? '')
  }
  check(
    'W6g 已结算的任务不能被交接路径重复结算',
    replayedSaved === false || replayed.includes('未通过完成校验'),
    { replayedSaved, replayed },
  )
  eq('W6g 重复结算后消费水位不变', triple(db, 'b_w6g2').consumption, 8)
}

dbClose()
console.log(`[digest-v46] ${passed} 通过 / ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)

function dbClose(): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* Windows 句柄延迟释放 */
  }
}

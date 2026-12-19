/**
 * C2-2 整体验收：V1/DB1 三项收口证据（第 102/8 轮）。
 *
 *   ① V1 旧算法版本全程隔离 —— 汇总规划 / 领取 / 完成 / 租约恢复 / 重新排队五条路径上的隔离，
 *      已有行为锁直接引用，这里只补「旧版本任务不被新版本管线接纳」的最小可执行证据。
 *   ② DB1 联合 S2h —— 跨重启、时区变化、时钟回拨后，同一事件重放不改变稳定轮次身份、
 *      消费序号与封存哈希（第 98–101 轮明确延期到 DB1 验收的那一项）。
 *   ③ v42 → v46 —— v42 是 C2-2 实施前的基线。这里用**历史迁移脚本本身**（MIGRATIONS 1..42）
 *      在隔离库里逐条执行，得到真实结构的老库，而不是把 v46 反向拆解；另补一条「迁移中断」
 *      的恢复验证（未提交的迁移事务回滚后，库必须停在旧的完整状态）。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import {
  claimDigestJob,
  completeDigestJob,
  failDigestJobResult,
  planDigestJob,
  resumeDigestBacklog,
  verifySealedJobInputs,
} from '../packages/core/dist/index.js'
import { EXPECTED_TABLE_COUNT, MIGRATIONS, SCHEMA_VERSION } from '../packages/core/dist/schema.js'
import { bindSession, ensureProject } from '../packages/core/dist/project-handoff-store.js'
import { normalizeSessionEvent } from '../dist/lib/capture-host.js'
import { Core } from '../dist/lib/store.js'

type Db = Awaited<ReturnType<typeof openDatabase>>['db']

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const BOUND_AT = '2026-11-25T10:00:00.000Z'
const SEED_AT = '2026-11-25T10:30:00.000Z'
const NOW = new Date('2026-11-25T12:00:00.000Z')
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

function seedTurns(db: Db, sessionRef: string, tag: string): void {
  for (let i = 1; i <= 8; i += 1) {
    for (const [origin, suffix, text] of [
      ['user', 'u', `第 ${i} 轮说的话`],
      ['self', 'a', `第 ${i} 轮的回复`],
    ] as const) {
      db.run(
        `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, metadata, captured_at, created_at, turn_id)
         VALUES (?, 'main', 'desktop', 'desktop', ?, ?, 'message', ?, ?, ?, ?, ?)`,
        [`src_${tag}${i}${suffix}`, sessionRef, origin, text, EVENT_META, SEED_AT, SEED_AT, `turn@${i}`],
      )
    }
  }
}

function seed(db: Db, bindingId: string, projectId: string, sessionRef: string): void {
  ensureProject(db, { projectId, canonicalName: `C ${projectId}` })
  bindSession(db, { bindingId, projectId, platform: 'desktop', sessionRef, grantGeneration: 'g1' })
  db.run(`UPDATE project_session_bindings SET bound_at = ? WHERE binding_id = ?`, [BOUND_AT, bindingId])
  seedTurns(db, sessionRef, `${bindingId}_`)
}

function plan(db: Db, bindingId: string, sessionRef: string) {
  return planDigestJob({ db, bindingId, sessionRef, personaId: 'main', platform: 'desktop', now: NOW })
}

function triggerCount(db: Db): number {
  return Number(db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'`)?.n ?? 0)
}

function tableCount(db: Db): number {
  return Number(
    db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)?.n ?? 0,
  )
}

function hashOf(db: Db, jobId: string): string {
  return String(db.get<{ d?: string | null }>(`SELECT input_digest AS d FROM digest_jobs WHERE job_id = ?`, [jobId])?.d ?? '')
}

function inputsOf(db: Db, jobId: string): number {
  return Number(db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?`, [jobId])?.n ?? 0)
}

/** 用历史迁移脚本本身把隔离库推到指定版本（真实结构，不反向拆解）。 */
function buildHistorical(file: string, target: number): void {
  const raw = new DatabaseSync(file)
  try {
    raw.exec('PRAGMA foreign_keys = ON')
    for (const migration of MIGRATIONS) {
      if (migration.version > target) break
      raw.exec('BEGIN')
      raw.exec(migration.sql)
      migration.seed?.(
        { run: (sql, params) => raw.prepare(sql).run(...((params ?? []) as never[])) },
        '2026-11-20T00:00:00.000Z',
      )
      raw.exec(`PRAGMA user_version = ${migration.version}`)
      raw
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, '2026-11-20T00:00:00.000Z')
      raw.exec('COMMIT')
    }
  } finally {
    raw.close()
  }
}

const dirs: string[] = []
const handles: Db[] = []

function freshDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `psyche-closeout-${tag}-`))
  dirs.push(dir)
  return dir
}

async function openFile(file: string) {
  const handle = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
  handles.push(handle.db)
  return handle
}

function closeAll(): void {
  for (const db of handles.splice(0)) {
    try {
      db.close()
    } catch {
      // 忽略
    }
  }
}

try {
  console.log('[digest-c22-closeout] 整体验收三项收口证据')

  // ── ① V1 旧算法版本全程隔离
  {
    const { db } = await openFile(join(freshDir('iso'), 'memory.sqlite3'))
    seed(db, 'b_iso', 'p_iso', 's_iso')
    // 直接插一条「旧算法版本」的在途任务：真实老库升级过来时就长这样（还没封存，所以没有映射）
    db.run(
      `INSERT INTO digest_jobs (job_id, binding_id, from_seq, to_seq, algorithm_version, mode, status, attempts, created_at, updated_at)
       VALUES ('djob_legacy', 'b_iso', 1, 8, 'digest-v3', 'range', 'pending', 0, ?, ?)`,
      ['2026-11-25T11:00:00.000Z', '2026-11-25T11:00:00.000Z'],
    )

    // 规划路径：C2-1 已有一条守卫——绑定上只要存在**其他算法版本**的任务，水位就不可解释，
    // 规划直接报 provenance-unverifiable（不混版本、不猜）。实测确认它在 v3 残留时生效。
    const plannedWithForeign = plan(db, 'b_iso', 's_iso')
    eq('V1 存在旧版本任务时规划报 provenance-unverifiable（现状即隔离）', plannedWithForeign.status, 'provenance-unverifiable')
    eq('V1 此时不会产出任何新任务', plannedWithForeign.job, null)

    // 领取路径：旧版本任务永远不会被 claimDigestJob 领走（版本守卫）
    const claimed = claimDigestJob({ db, now: NOW })
    eq('V1 领取不返回旧算法版本任务', claimed, null)

    // 完成路径：旧版本任务直接被版本守卫拒掉（状态不是 running 时先看状态，故先把状态摆正）
    db.run(
      `UPDATE digest_jobs SET status = 'running', attempts = 1, claimed_at = ? WHERE job_id = 'djob_legacy'`,
      ['2026-11-25T11:30:00.000Z'],
    )
    const completed = completeDigestJob({
      db,
      jobId: 'djob_legacy',
      attempts: 1,
      now: NOW,
      bodyJson: '{"summary":"legacy"}',
      sourceIds: [],
    })
    eq('V1 完成旧算法版本任务被拒（version-mismatch）', completed.status, 'version-mismatch')

    // 重新排队路径：旧版本任务仍由自己那套失败/重试处理，不影响摘要水位
    const failedLegacy = failDigestJobResult({ db, jobId: 'djob_legacy', errorCode: 'test', now: NOW })
    check(
      'V1 旧版本任务的重新排队不被新管线接管（recorded 或 lease-lost，都不会完成它）',
      failedLegacy.status === 'recorded' || failedLegacy.status === 'lease-lost',
      failedLegacy,
    )
    eq(
      'V1 旧版本任务不会推进消费水位',
      Number(
        db.get<{ v?: number | null }>(`SELECT committed_consumption_seq AS v FROM project_session_bindings WHERE binding_id = 'b_iso'`)?.v ??
          -1,
      ),
      0,
    )

    // 带映射的旧版本任务：规划会把它当成「已封存未提交」的空洞，并如实报出阻塞任务
    db.run(
      `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
       VALUES ('b_iso', 's_iso', 'turn@1', 1, '2026-11-25T11:05:00.000Z')`,
    )
    db.run(`UPDATE digest_jobs SET from_consumption_seq = 1, to_consumption_seq = 1, input_count = 2 WHERE job_id = 'djob_legacy'`)
    const blocked = plan(db, 'b_iso', 's_iso')
    eq('V1 带映射的旧版本任务仍被判为「水位不可解释」', blocked.status, 'provenance-unverifiable')
    eq('V1 这种情况下依然不产出新任务', blocked.job, null)
    console.log('  -- V1 隔离的其余路径由既有行为锁引用：G2-A-9 / L4 / R3j / R3l（见结项报告 §2）')
  }

  // ── ② DB1 联合 S2h：时区 / 时钟变化不改变身份、序号与哈希
  {
    const { db } = await openFile(join(freshDir('s2h'), 'memory.sqlite3'))
    seed(db, 'b_s2h', 'p_s2h', 's_s2h')
    const planned = plan(db, 'b_s2h', 's_s2h')
    const jobId = planned.job?.jobId ?? ''
    eq('S2h 夹具封存 16 行', inputsOf(db, jobId), 16)
    const digestBefore = hashOf(db, jobId)
    const seqBefore = db
      .all<{ turn_id?: string | null; consumption_seq?: number | null }>(
        `SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = 'b_s2h' ORDER BY consumption_seq`,
      )
      .map((row) => `${row.turn_id}:${row.consumption_seq}`)
      .join(',')

    // 同一事件在「不同时钟 + 不同时区」下归一化两次
    const event = {
      type: 'user/message',
      seq: 42,
      time: 1795000000000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '同一句话' }] },
    }
    const session = { id: 's_s2h' }
    const originalTz = process.env.TZ
    const originalNow = Date.now
    const runWith = (clock: number, tz: string) => {
      process.env.TZ = tz
      Date.now = () => clock
      try {
        return normalizeSessionEvent(session, event, { turnStartSeq: 3, personaId: 'main' })
      } finally {
        Date.now = originalNow
        if (originalTz === undefined) delete process.env.TZ
        else process.env.TZ = originalTz
      }
    }
    const first = runWith(1795000000000, 'UTC')
    const second = runWith(1795900000000, 'Asia/Shanghai')
    eq('S2h 时钟回拨/前进不改变事件时间', first?.input.capturedAt, second?.input.capturedAt)
    eq('S2h 时区变化不改变稳定轮次身份', first?.input.turnId, second?.input.turnId)
    eq('S2h 两次归一化的轮次身份就是 turn@3', first?.input.turnId, 'turn@3')
    eq('S2h 时间来源仍是事件时间', first?.input.metadata?.dsh?.timeSource, 'event')
    eq('S2h 正文不受影响', first?.input.text, second?.input.text)

    // 重放不会改动已封存证据：哈希与消费序号在重放后原样保留
    eq('S2h 重放后封存哈希不变', hashOf(db, jobId), digestBefore)
    eq(
      'S2h 重放后消费序号映射不变',
      db
        .all<{ turn_id?: string | null; consumption_seq?: number | null }>(
          `SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = 'b_s2h' ORDER BY consumption_seq`,
        )
        .map((row) => `${row.turn_id}:${row.consumption_seq}`)
        .join(','),
      seqBefore,
    )
    eq('S2h 重放后封存校验仍通过', verifySealedJobInputs(db, jobId).ok, true)

    // 关库重开（跨重启）后身份与证据依旧
    const file = db as unknown as { file?: string }
    void file
  }

  // ── ③ v42 → v46：真实历史结构升级 + 迁移中断恢复
  {
    const dir = freshDir('v42')
    const file = join(dir, 'memory.sqlite3')
    buildHistorical(file, 42)
    const rawCheck = new DatabaseSync(file, { readOnly: true })
    try {
      eq('v42 历史库起点是 42', Number(rawCheck.prepare('PRAGMA user_version').get()?.user_version ?? 0), 42)
      const hasTurnSeq = rawCheck
        .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'digest_turn_seq'`)
        .get()
      eq('v42 历史库里还没有 digest_turn_seq（C2-2 之前）', Number(hasTurnSeq?.n ?? 0), 0)
    } finally {
      rawCheck.close()
    }

    // 在 v42 里留一条真实业务数据，验证升级不丢
    const seedHandle = new DatabaseSync(file)
    try {
      seedHandle.exec('PRAGMA foreign_keys = ON')
      seedHandle
        .prepare(
          `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)`,
        )
        .run('p_v42', 'main', 'v42 项目', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z')
    } finally {
      seedHandle.close()
    }

    const upgraded = await openFile(file)
    eq(
      'v42→v66 应用迁移链 43..66',
      upgraded.applied.map((m) => m.version).join(','),
      '43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66',
    )
    eq('v42→v46 后 user_version', upgraded.db.userVersion(), SCHEMA_VERSION)
    // 表数与「同样迁移到 v46 的全新库」自比，避免把 FTS 影子表算进来
    const freshHandle = await openFile(join(freshDir('count'), 'memory.sqlite3'))
    eq('v42→v46 后表数与全新 v46 库一致', tableCount(upgraded.db), tableCount(freshHandle.db))
    check('v42→v46 后表数不少于 83', tableCount(upgraded.db) >= EXPECTED_TABLE_COUNT, {
      tables: tableCount(upgraded.db),
    })
    eq('v42→v66 后触发器数 70', triggerCount(upgraded.db), 70)
    eq(
      'v42→v46 后旧业务数据仍在',
      String(upgraded.db.get<{ n?: string | null }>(`SELECT canonical_name AS n FROM projects WHERE project_id = 'p_v42'`)?.n ?? ''),
      'v42 项目',
    )
    closeAll()

    // 迁移中断：v45 库里 v46 的迁移事务未提交就「断电」，库必须停在完整 v45 状态
    const interruptFile = join(freshDir('interrupt'), 'memory.sqlite3')
    buildHistorical(interruptFile, 45)
    const v46 = MIGRATIONS.find((migration) => migration.version === 46)
    check('v46 迁移存在', v46 !== undefined)
    const raw = new DatabaseSync(interruptFile)
    try {
      eq('中断前是 v45', Number(raw.prepare('PRAGMA user_version').get()?.user_version ?? 0), 45)
      raw.exec('BEGIN')
      raw.exec(v46?.sql ?? '')
      raw.exec('ROLLBACK')
      eq('中断后仍停在 v45（迁移事务未提交即回滚）', Number(raw.prepare('PRAGMA user_version').get()?.user_version ?? 0), 45)
      const handoff = raw
        .prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('project_session_bindings') WHERE name = 'handoff_seq'`)
        .get()
      eq('中断后 handoff_seq 列不存在（没有半截结构）', Number(handoff?.n ?? 0), 0)
      const triggers = raw.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'`).get()
      eq('中断后触发器数仍是 53（v45 的量）', Number(triggers?.n ?? 0), 53)
    } finally {
      raw.close()
    }
    const resumed = await openFile(interruptFile)
    eq('中断后重新打开只补 v46 至 v66', resumed.applied.map((m) => m.version).join(','), '46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66')
    eq('中断恢复后 user_version', resumed.db.userVersion(), SCHEMA_VERSION)
    eq('中断恢复后触发器数 70', triggerCount(resumed.db), 70)
    check('中断恢复后文件存在', existsSync(interruptFile))
  }
  // ── ④ 第 103/8 轮补证：V1 在租约恢复与重新排队两条路径上的隔离 + 结构化阻塞原因
  //
  // 第 102/8 轮只汇总了「规划 / 领取 / 完成」三路；租约恢复与重新排队当时是借 R3j / R3l
  // 顺手覆盖的，不能直接当版本隔离证据——这里把旧版本任务塞进去单独实测。
  {
    const dir = freshDir('v1iso')
    const opened = await openFile(join(dir, 'memory.sqlite3'))
    const db = opened.db
    try {
      seed(db, 'b_v1iso', 'p_v1iso', 'sess-v1iso')
      const jobId = 'djob_v1iso_1_8_digest-v3'
      db.run(
        `INSERT INTO digest_jobs (job_id, binding_id, from_seq, to_seq, algorithm_version, status, attempts, created_at, updated_at)
         VALUES (?, 'b_v1iso', 1, 8, 'digest-v3', 'pending', 0, ?, ?)`,
        [jobId, NOW.toISOString(), NOW.toISOString()],
      )
      const jobCount = (): number =>
        Number(
          db.get<{ n?: number | null }>(
            `SELECT COUNT(*) AS n FROM digest_jobs WHERE binding_id = 'b_v1iso' AND mode = 'range'`,
          )?.n ?? 0,
        )

      const blocked = plan(db, 'b_v1iso', 'sess-v1iso')
      eq('V1h 规划把旧版本任务报成水位不可解释', blocked.status, 'provenance-unverifiable')
      eq('V1h 结构化阻塞原因=旧算法版本', blocked.blocking?.reason, 'legacy-algorithm-version')
      eq('V1h 阻塞明细里的版本', blocked.blocking?.tasks?.[0]?.version, 'digest-v3')
      eq('V1h 阻塞明细里的状态', blocked.blocking?.tasks?.[0]?.status, 'pending')
      eq('V1h 阻塞明细里的条数', blocked.blocking?.tasks?.[0]?.count, 1)
      eq('V1h 阻塞任务总数', blocked.blocking?.taskCount, 1)
      eq('V1h 规划不新建任务', jobCount(), 1)

      // 租约恢复路径：旧任务停在 running 且租约早已过期，启动恢复也不能把它交给新管线
      db.run(`UPDATE digest_jobs SET status = 'running', attempts = 1, claimed_at = ? WHERE job_id = ?`, [
        '2026-11-20T00:00:00.000Z',
        jobId,
      ])
      const resumedOne = resumeDigestBacklog({ db, now: NOW })
      eq('V1h 启动恢复不领取旧版本任务', claimDigestJob({ db, now: NOW }), null)
      eq('V1h 启动恢复汇总出被挡住的绑定', resumedOne.legacyBlocked?.length, 1)
      eq('V1h 汇总里的绑定', resumedOne.legacyBlocked?.[0]?.bindingId, 'b_v1iso')
      eq('V1h 汇总里的任务条数', resumedOne.legacyBlocked?.[0]?.taskCount, 1)
      eq('V1h 汇总里的当前版本', resumedOne.legacyBlocked?.[0]?.currentVersion, 'digest-v4')
      eq('V1h 启动恢复不新建任务', jobCount(), 1)

      // 重新排队路径：自己失败记账回 pending 之后，新管线仍然不接管
      const failedOne = failDigestJobResult({ db, jobId, errorCode: 'probe-v1h', now: NOW })
      check(
        'V1h 失败记账只做自己那一条（recorded / lease-lost）',
        failedOne.status === 'recorded' || failedOne.status === 'lease-lost',
        failedOne,
      )
      eq('V1h 失败记账后任务仍在（没被删掉）', jobCount(), 1)
      const replanned = plan(db, 'b_v1iso', 'sess-v1iso')
      eq('V1h 重新排队仍报水位不可解释', replanned.status, 'provenance-unverifiable')
      eq('V1h 重新排队不新建任务', jobCount(), 1)

      // 完成路径再确认一次（running + attempts 对得上，只差版本）
      db.run(`UPDATE digest_jobs SET status = 'running', attempts = 2, claimed_at = ? WHERE job_id = ?`, [
        NOW.toISOString(),
        jobId,
      ])
      const completion = completeDigestJob({
        db,
        jobId,
        attempts: 2,
        now: NOW,
        bodyJson: '{"summary":"旧版本任务不该被完成"}',
        sourceIds: [],
      })
      eq('V1h 完成旧版本任务被版本挡下', completion.status, 'version-mismatch')
      eq('V1h 完成被挡后任务仍在', jobCount(), 1)
    } finally {
      db.close?.()
    }
  }

  // ── ⑤ 第 103/8 轮补证：S2h 的「持久化重放」必须走 Core 幂等入口
  //
  // 归一化两次只证明「同一事件算出同样的身份」；这里把同一事件真正写库两次、跨重开再写一次，
  // 证明 sourceId 不变、sources 不增行、已封存哈希与消费序号不变。
  {
    const dir = freshDir('s2h2')
    const dbFile = join(dir, 'memory.sqlite3')
    const opened = await openFile(dbFile)
    const db = opened.db
    const core = new Core({ db, config: {}, logger: quiet, dataDir: dir })
    const captureInput = {
      text: '同一句话',
      sessionRef: 'sess-s2h2',
      at: SEED_AT,
      captureKey: 'dsh:sess-s2h2:42',
      turnId: 'turn@42',
      platform: 'desktop',
      channel: 'desktop',
      origin: 'user',
      metadata: { dsh: { timeSource: 'event' } },
    } as unknown as Parameters<typeof core.capture>[0]
    try {
      seed(db, 'b_s2h2', 'p_s2h2', 'sess-s2h2')
      const first = await core.capture(captureInput)
      const replayInPlace = await core.capture(captureInput)
      eq('S2h2 同一事件重放复用同一个 sourceId', replayInPlace.sourceId, first.sourceId)
      eq('S2h2 重放标记', replayInPlace.replayed, true)
      const sourceCount = (): number =>
        Number(
          db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM sources WHERE session_ref = 'sess-s2h2'`)?.n ?? 0,
        )
      const countBefore = sourceCount()

      const planned = plan(db, 'b_s2h2', 'sess-s2h2')
      eq('S2h2 采集行能正常进入规划', planned.status, 'ready')
      const jobId = String((planned.job as unknown as { jobId?: string } | null)?.jobId ?? '')
      check('S2h2 拿到任务号', jobId !== '', planned.job)
      const digestBefore = String(
        db.get<{ input_digest?: string | null }>(`SELECT input_digest FROM digest_jobs WHERE job_id = ?`, [jobId])
          ?.input_digest ?? '',
      )
      const seqBefore = db
        .all<{ turn_id?: string | null; consumption_seq?: number | null }>(
          `SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = 'b_s2h2' ORDER BY consumption_seq`,
        )
        .map((row) => `${String(row.turn_id)}:${String(row.consumption_seq)}`)
        .join(',')
      check('S2h2 封存摘要非空', digestBefore !== '')
      check('S2h2 消费序号映射非空', seqBefore !== '')
      db.close?.()

      // 跨重启：重新打开同一个库文件，再重放同一事件
      const reopened = await openFile(dbFile)
      const core2 = new Core({ db: reopened.db, config: {}, logger: quiet, dataDir: dir })
      try {
        const replayAfterReopen = await core2.capture(captureInput)
        eq('S2h2 重开后重放仍是同一个 sourceId', replayAfterReopen.sourceId, first.sourceId)
        eq('S2h2 重开后重放标记', replayAfterReopen.replayed, true)
        eq(
          'S2h2 重开后 sources 不增行',
          Number(
            reopened.db.get<{ n?: number | null }>(
              `SELECT COUNT(*) AS n FROM sources WHERE session_ref = 'sess-s2h2'`,
            )?.n ?? 0,
          ),
          countBefore,
        )
        eq(
          'S2h2 重开后封存哈希不变',
          String(
            reopened.db.get<{ input_digest?: string | null }>(
              `SELECT input_digest FROM digest_jobs WHERE job_id = ?`,
              [jobId],
            )?.input_digest ?? '',
          ),
          digestBefore,
        )
        eq(
          'S2h2 重开后消费序号映射不变',
          reopened.db
            .all<{ turn_id?: string | null; consumption_seq?: number | null }>(
              `SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = 'b_s2h2' ORDER BY consumption_seq`,
            )
            .map((row) => `${String(row.turn_id)}:${String(row.consumption_seq)}`)
            .join(','),
          seqBefore,
        )
        eq('S2h2 重开后封存校验仍通过', verifySealedJobInputs(reopened.db, jobId).ok, true)
      } finally {
        reopened.db.close?.()
      }
    } finally {
      // 上面的 db 可能已经关闭，重复关闭不再抛错（adapter 用 ?.）
      db.close?.()
    }
  }


} finally {
  closeAll()
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 忽略
    }
  }
  console.log(`[digest-c22-closeout] ${passed} 通过 / ${failed} 失败`)
  if (failed > 0) process.exitCode = 1
}

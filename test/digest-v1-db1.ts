/**
 * V1/DB1：版本隔离与迁移回归（第 101/8 轮裁定：S1–S4 冻结后直接进入 V1/DB1）。
 *
 * 三块证据：
 *   V1  迁移矩阵     —— v43 / v44 / v45 三条老库各自升级到 v46，数据与封存证据原样保留
 *   DB1 回退演练     —— v45 备份 → 升级 v46 → 用备份恢复 → 再升级，数据一致且只补一条迁移
 *   DB1 只读冒烟     —— 老库 / 新库都能被只读连接打开并读到既有数据（不崩、不改）
 *
 * 老库的构造方式是「把 v46 库按本批次 DDL 反向拆解」：拆掉的只有 v44/v45/v46 这几批迁移，
 * 之后由真实的 migrate() 前向升级 —— 这样测的是真迁移路径，不是拼出来的假库。
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openHistoricalDb } from './helpers/historical-db.ts'

import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { planDigestJob, verifySealedJobInputs } from '../packages/core/dist/index.js'
import { SCHEMA_VERSION } from '../packages/core/dist/schema.js'
import { bindSession, ensureProject } from '../packages/core/dist/project-handoff-store.js'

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
  ensureProject(db, { projectId, canonicalName: `V ${projectId}` })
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

function appliedVersions(db: Db): number[] {
  return db
    .all<{ version?: number | null }>(`SELECT version FROM schema_migrations ORDER BY version`)
    .map((row) => Number(row.version ?? 0))
}

/**
 * 把 v46 库反向拆回指定老版本：只撤销本批次（v44/v45/v46）的 DDL，
 * 撤销之后交给真实的 migrate() 前向升级。
 */
function downgradeTo(db: Db, target: 43 | 44 | 45): void {
  // v47：额度账本两张表也要先撤掉，否则前向迁移会撞「已存在」/ 唯一约束。
  db.exec('DROP TABLE IF EXISTS qq_quota_reservations')
  db.exec('DROP TABLE IF EXISTS qq_quota_meta');
  db.exec('DROP TABLE IF EXISTS slang_evidence');
  db.exec('DROP TABLE IF EXISTS slang_entries')
  db.run('DELETE FROM schema_migrations WHERE version IN (47, 48, 49)')
  if (target < 46) {
    db.exec('DROP TRIGGER IF EXISTS trg_bindings_committed_to_seq_frozen')
    db.exec('DROP TRIGGER IF EXISTS trg_bindings_committed_to_seq_no_replace')
    db.exec('ALTER TABLE project_session_bindings DROP COLUMN handoff_seq')
    db.run('DELETE FROM schema_migrations WHERE version = 46')
  }
  if (target < 45) {
    // v45 把 no_delete 换成无条件 ABORT；回退成 v43 的「非 cancelled 才拒绝」版本
    db.exec('DROP TRIGGER IF EXISTS trg_digest_job_inputs_no_delete')
    db.exec(
      `CREATE TRIGGER trg_digest_job_inputs_no_delete BEFORE DELETE ON digest_job_inputs
       WHEN (SELECT status FROM digest_jobs WHERE job_id = OLD.job_id) IS NOT 'cancelled'
       BEGIN SELECT RAISE(ABORT, 'digest_job_inputs 只允许随任务取消清理'); END;`,
    )
    db.run('DELETE FROM schema_migrations WHERE version = 45')
  }
  if (target < 44) {
    for (const trigger of [
      'trg_digest_turn_seq_no_update',
      'trg_digest_turn_seq_no_delete',
      'trg_digest_turn_seq_strict_append',
      'trg_bindings_no_delete_with_turn_seq',
      'trg_bindings_consumption_seq_monotonic',
    ]) {
      db.exec(`DROP TRIGGER IF EXISTS ${trigger}`)
    }
    db.run('DELETE FROM schema_migrations WHERE version = 44')
  }
  db.exec(`PRAGMA user_version = ${target}`)
}

const dirs: string[] = []
const handles: Db[] = []

async function openFresh(name: string): Promise<{ db: Db; file: string }> {
  const dir = mkdtempSync(join(tmpdir(), `psyche-v1-db1-${name}-`))
  dirs.push(dir)
  const file = join(dir, 'memory.sqlite3')
  const db = openHistoricalDb(file, 49, quiet)
  handles.push(db)
  return { db, file }
}

function closeAll(): void {
  for (const db of handles.splice(0)) {
    try {
      db.close()
    } catch {
      // 关不掉不影响结论
    }
  }
}

try {
  console.log('[digest-v1-db1] 版本隔离与迁移回归')

  // ── V1 迁移矩阵：v43 / v44 / v45 → v46
  for (const target of [43, 44, 45] as const) {
    const bindingId = `b_v1_${target}`
    const sessionRef = `s_v1_${target}`
    const { db, file } = await openFresh(`m${target}`)
    eq(`V1 v${target} 起点确实是 v49（拆解前）`, db.userVersion(), 49)
    seed(db, bindingId, `p_v1_${target}`, sessionRef)
    const planned = plan(db, bindingId, sessionRef)
    eq(`V1 v${target} 夹具规划出可封存任务`, planned.status, 'ready')
    const jobId = planned.job?.jobId ?? ''
    const beforeInputs = Number(
      db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?`, [jobId])?.n ?? 0,
    )
    const beforeDigest = String(
      db.get<{ d?: string | null }>(`SELECT input_digest AS d FROM digest_jobs WHERE job_id = ?`, [jobId])?.d ?? '',
    )
    eq(`V1 v${target} 夹具封存了 16 行素材`, beforeInputs, 16)

    downgradeTo(db, target)
    eq(`V1 v${target} 反向拆解后 user_version`, db.userVersion(), target)
    check(
      `V1 v${target} 反向拆解后 handoff_seq 列已不存在`,
      target < 46 &&
        db
          .all<{ name?: string | null }>(`PRAGMA table_info(project_session_bindings)`)
          .every((column) => column.name !== 'handoff_seq'),
    )

    closeAll()

    const reopened = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
    handles.push(reopened.db)
    const upgraded = reopened.db
    console.log(`  -- v${target} → v46 应用：${reopened.applied.map((m) => `v${m.version}`).join(' ')}`)

    eq(
      `V1 v${target}→v46 只补必需的迁移`,
      reopened.applied.map((m) => m.version).join(','),
      Array.from({ length: SCHEMA_VERSION - target }, (_, index) => target + 1 + index).join(','),
    )
    eq(`V1 v${target}→v46 后 user_version`, upgraded.userVersion(), SCHEMA_VERSION)
    eq(`V1 v${target}→v${SCHEMA_VERSION} 后触发器数是 70`, triggerCount(upgraded), 70)
    check(
      `V1 v${target}→v46 后 schema_migrations 连续`,
      appliedVersions(upgraded).at(-1) === SCHEMA_VERSION,
      { versions: appliedVersions(upgraded).slice(-3) },
    )
    eq(
      `V1 v${target}→v46 后 handoff_seq 默认 0（不回填旧水位）`,
      Number(
        upgraded.get<{ v?: number | null }>(`SELECT handoff_seq AS v FROM project_session_bindings WHERE binding_id = ?`, [
          bindingId,
        ])?.v ?? -1,
      ),
      0,
    )
    eq(
      `V1 v${target}→v46 后封存素材行数不变`,
      Number(
        upgraded.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM digest_job_inputs WHERE job_id = ?`, [jobId])?.n ?? 0,
      ),
      beforeInputs,
    )
    eq(
      `V1 v${target}→v46 后封存摘要不变`,
      String(upgraded.get<{ d?: string | null }>(`SELECT input_digest AS d FROM digest_jobs WHERE job_id = ?`, [jobId])?.d ?? ''),
      beforeDigest,
    )
    eq(`V1 v${target}→v46 后封存校验仍然通过`, verifySealedJobInputs(upgraded, jobId).ok, true)
  }

  // ── DB1 回退演练：备份恢复（不承诺旧版程序写 v46 库）
  {
    const { db, file } = await openFresh('rollback')
    seed(db, 'b_db1', 'p_db1', 's_db1')
    const planned = plan(db, 'b_db1', 's_db1')
    const jobId = planned.job?.jobId ?? ''
    downgradeTo(db, 45)
    const snapshot = {
      version: db.userVersion(),
      jobs: Number(db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM digest_jobs`)?.n ?? 0),
      inputs: Number(db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM digest_job_inputs`)?.n ?? 0),
      digest: String(db.get<{ d?: string | null }>(`SELECT input_digest AS d FROM digest_jobs WHERE job_id = ?`, [jobId])?.d ?? ''),
    }
    eq('DB1 回退起点是 v45', snapshot.version, 45)

    // 备份必须在关库之后做：WAL 模式下未 checkpoint 的数据还在 -wal 里，
    // 只拷主文件会得到一份「v46 之前、甚至没有数据」的空库。
    closeAll()
    const backup = `${file}.v45.bak`
    copyFileSync(file, backup)
    const walFile = `${file}-wal`
    if (existsSync(walFile)) copyFileSync(walFile, `${backup}-wal`)
    check('DB1 备份文件已生成', existsSync(backup))

    // 升级到 v46（模拟部署了新版本）
    const upgradedHandle = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
    handles.push(upgradedHandle.db)
    eq('DB1 升级后是 v46', upgradedHandle.db.userVersion(), SCHEMA_VERSION)

    // 用备份恢复（旧版程序不改 v46 库，只把备份盖回去）
    closeAll()
    // 升级过程可能留下 -wal/-shm；不先清掉，恢复出来的库会被旧 WAL 覆盖成 v46
    for (const sidecar of [`${file}-wal`, `${file}-shm`, `${file}-journal`]) {
      if (existsSync(sidecar)) rmSync(sidecar, { force: true })
    }
    copyFileSync(backup, file)
    if (existsSync(`${backup}-wal`)) copyFileSync(`${backup}-wal`, `${file}-wal`)
    const restored = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
    handles.push(restored.db)
    eq('DB1 恢复备份后数据行数一致', Number(restored.db.get<{ n?: number | null }>(`SELECT COUNT(*) AS n FROM digest_jobs`)?.n ?? 0), snapshot.jobs)
    eq(
      'DB1 恢复备份后封存摘要一致',
      String(restored.db.get<{ d?: string | null }>(`SELECT input_digest AS d FROM digest_jobs WHERE job_id = ?`, [jobId])?.d ?? ''),
      snapshot.digest,
    )
    eq('DB1 恢复后再次升级只补 v46 至 v66', restored.applied.map((m) => m.version).join(','), '46,47,48,49,50,51,52,53,54,55,56,57,58,59,60,61,62,63,64,65,66')
    eq('DB1 恢复再升级后封存校验仍通过', verifySealedJobInputs(restored.db, jobId).ok, true)
  }

  // ── DB1 跨版本只读冒烟：老库与新库都能被只读连接打开并读到数据
  {
    const { db, file } = await openFresh('readonly')
    seed(db, 'b_ro', 'p_ro', 's_ro')
    plan(db, 'b_ro', 's_ro')
    migrate(db, quiet)
    const v46File = file
    closeAll()

    const readNew = new DatabaseSync(v46File, { readOnly: true })
    try {
      eq('DB1 只读打开 v66 库的 user_version', Number(readNew.prepare('PRAGMA user_version').get()?.user_version ?? 0), 66)
      const jobs = Number(readNew.prepare('SELECT COUNT(*) AS n FROM digest_jobs').get()?.n ?? 0)
      check('DB1 只读读 v46 库的摘要任务行', jobs >= 1, { jobs })
      const handoff = readNew.prepare('SELECT handoff_seq FROM project_session_bindings LIMIT 1').get()
      check('DB1 只读读 v46 库的 handoff_seq', handoff !== undefined, { handoff })
    } finally {
      readNew.close()
    }

    // 老库：把同一个文件拆回 v45，再只读打开
    const old = await openFresh('readonly-old')
    seed(old.db, 'b_ro', 'p_ro', 's_ro')
    plan(old.db, 'b_ro', 's_ro')
    downgradeTo(old.db, 45)
    closeAll()
    const readOld = new DatabaseSync(old.file, { readOnly: true })
    try {
      eq('DB1 只读打开 v45 老库的 user_version', Number(readOld.prepare('PRAGMA user_version').get()?.user_version ?? 0), 45)
      const jobs = Number(readOld.prepare('SELECT COUNT(*) AS n FROM digest_jobs').get()?.n ?? 0)
      check('DB1 只读读 v45 老库的摘要任务行', jobs >= 1, { jobs })
      const inputs = Number(readOld.prepare('SELECT COUNT(*) AS n FROM digest_job_inputs').get()?.n ?? 0)
      check('DB1 只读读 v45 老库的封存素材', inputs >= 16, { inputs })
    } finally {
      readOld.close()
    }
  }
} finally {
  closeAll()
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响结论
    }
  }
  console.log(`[digest-v1-db1] ${passed} 通过 / ${failed} 失败`)
  if (failed > 0) process.exitCode = 1
}

// ─────────────────────────────────────────────────────────────────────────────
// 恢复状态机（restore）的自检：三态判定 + P0-1 冻结验收（§34.14）。
//
// 跑法：node test/restore.ts（Node 24 直接执行 TS，不需要额外构建）
// 全部用临时目录；每个用例自己造「源人格 → 迁移包 → 目标数据根」，不碰真实数据根。
// 关键：替换目录前必须把库关掉——Windows 上打开着的库文件改不了名，这也正是
// 真实插件把 Apply 放到「下次启动、openDatabase 之前」的原因。
// ─────────────────────────────────────────────────────────────────────────────

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { openDatabase } from '../dist/lib/adapter.js'
import { appendSkillReview, readSkillReview, recordExternalSource, requestExternalSourceDeletion, requestErase, eraseSourceContent, eraseStatusOf, completeErase, eraseProofDigest } from '../packages/core/dist/index.js'
import { Core } from '../dist/lib/store.js'
import { decideGrowthCandidate, growthCandidateContentHash, listGrowthCandidates,
  readConfirmedGrowthChanges, reflectGrowthCandidates } from '../packages/core/dist/index.js'
import { MIGRATIONS, SCHEMA_VERSION } from '../dist/lib/schema.js'
import { applyRestore, createArchive, prepareRestore, verifyArchive } from '../dist/lib/archive.js'
import {
  applyPendingRestore,
  cancelRestore,
  confirmRestore,
  inspectTargetMemory,
  prepareRestorePackage,
  readRestoreJournal,
  restoreJournalPath,
  restoreStatus,
  writeRestoreJournal,
} from '../dist/lib/restore.js'
import type { RestoreDb } from '../dist/lib/restore.js'

let passed = 0
let failed = 0

function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    return
  }
  failed += 1
  console.log(`  FAIL ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`)
}

/** 期待某个同步调用抛错，返回错误（用来断言 code / message）。 */
function grab(action: () => unknown): Error | null {
  try {
    action()
    return null
  } catch (error) {
    return error as Error
  }
}

async function interruptRestore(dir: string, point: 'old' | 'installed' | 'validated'): Promise<void> {
  const child = fork(new URL('./helpers/restore-interrupt-child.mjs', import.meta.url), [dir, point])
  const exit = once(child, 'exit')
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
  try {
    const [where] = await Promise.race([once(child, 'message'), exit])
    assert.equal(where, point)
    assert.ok(child.kill('SIGKILL'))
    await exit
    const journal = readRestoreJournal(dir)!
    assert.equal(journal.phase, { old: 'pending', installed: 'old_moved', validated: 'validated' }[point])
    assert.ok(existsSync(journal.oldPath))
    assert.equal(existsSync(journal.targetPath), point !== 'old')
    assert.equal(existsSync(journal.stagingPath), point === 'old')
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
}

const sandbox = mkdtempSync(join(tmpdir(), 'psyche-restore-'))

/** 造一个真库（走生产同一条 openDatabase，migrate 自动建表）。 */
async function makeDataDir(name: string): Promise<{ dir: string; db: any }> {
  // 每个用例独占一个父目录：恢复状态文件与暂存目录都放在数据根的**同级**，
  // 共用父目录会让两个用例抢同一份状态文件（真实部署里一个父目录只有一个数据根）。
  const dir = join(sandbox, name, 'data')
  mkdirSync(dir, { recursive: true })
  const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto' })
  return { dir, db: opened.db }
}

/** 造一个有内容的人格（一条事件 + 人格原文），再打成迁移包。 */
async function makePackage(name: string): Promise<string> {
  const { dir, db } = await makeDataDir(name)
  const core = new Core({ db, config: {}, dataDir: dir })
  await core.capture({
    text: '主人喜欢深海和鲸鱼',
    channel: 'desktop',
    sessionRef: 'sess-restore-src',
    origin: 'user',
  })
  writeFileSync(join(dir, 'identity.md'), '# 心灵\n\n她是深海里的鲸。\n', 'utf8')
  const archive = createArchive({
    db,
    dataDir: dir,
    // 计数必须与库里真数一致：这轮起恢复前置检查会和库对账
    counts: { events: 0, sources: 1 },
    version: 'test',
    schemaVersion: SCHEMA_VERSION,
    algorithmVersion: 'grow-1',
  })
  db.close()
  return archive.file
}

/** 准备 + 确认（Used 时把包 ID 传进来）。 */
function prepareAndConfirm(
  dataDir: string,
  pkg: string,
  db: any,
  confirmation?: string,
): { phase: string; preRestore: string } {
  const view = prepareRestorePackage({ dataDir, file: pkg, schemaVersion: SCHEMA_VERSION, db })
  const result = confirmRestore({
    dataDir,
    restoreId: view.restoreId,
    confirmation,
    db,
    version: 'test',
    schemaVersion: SCHEMA_VERSION,
    algorithmVersion: 'grow-1',
  })
  return { phase: result.phase, preRestore: result.preRestoreArchive }
}

/** 只读数一个库里的 sources 行数（capture 落的是 Source；恢复后用它对账）。 */
function countSources(dir: string): number {
  const file = join(dir, 'memory.sqlite3')
  if (!existsSync(file)) return -1
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM sources').get() as Record<string, unknown> | undefined
    return Number(row ? Object.values(row)[0] : -1)
  } catch {
    return -2
  } finally {
    db.close()
  }
}

async function main(): Promise<void> {
  const pkg = await makePackage('source')

  // ── 1. 三态判定 ─────────────────────────────────────────────────────────
  {
    const empty = await makeDataDir('state-empty')
    const emptyView = inspectTargetMemory({ dataDir: empty.dir, db: empty.db })
    check('空库判成 empty', emptyView.state === 'empty', emptyView.state)
    check('空库没有用户表行', emptyView.totalRows === 0, emptyView.totalRows)
    check('空库 dbPresent=true', emptyView.dbPresent)
    empty.db.close()

    const used = await makeDataDir('state-used')
    await new Core({ db: used.db, config: {}, dataDir: used.dir }).capture({
      text: '一句会写进库的话',
      channel: 'desktop',
      sessionRef: 'sess-state-used',
      origin: 'user',
    })
    const usedView = inspectTargetMemory({ dataDir: used.dir, db: used.db })
    check('有事件判成 used', usedView.state === 'used', usedView.state)
    check('used 给出总行数', usedView.totalRows > 0, usedView.totalRows)
    check('used 的 reasons 非空', usedView.reasons.length > 0)
    used.db.close()

    // 库坏掉 → unknown（不猜，直接拒绝导入）
    const broken = join(sandbox, 'state-unknown')
    mkdirSync(broken, { recursive: true })
    writeFileSync(join(broken, 'memory.sqlite3'), 'not a database', 'utf8')
    const brokenView = inspectTargetMemory({ dataDir: broken })
    check('坏库判成 unknown', brokenView.state === 'unknown', brokenView.reasons)
  }

  // ── 2. 验收 1：Empty 直接导入，不要确认词；准备阶段不碰数据根 ────────────
  {
    const target = await makeDataDir('adopt')
    const view = prepareRestorePackage({ dataDir: target.dir, file: pkg, schemaVersion: SCHEMA_VERSION, db: target.db })
    check('空库准备：mode=adopt', view.mode === 'adopt', view.mode)
    check('空库准备：不用确认词', view.requiredConfirmation === null)
    check('空库准备：目标状态 empty', view.targetState === 'empty')
    check('准备阶段已解到暂存目录', existsSync(view.stagedDir))
    check('准备阶段不动数据根（事件仍是 0）', countSources(target.dir) === 0, countSources(target.dir))
    check('状态文件在数据根之外', !restoreJournalPath(target.dir).startsWith(target.dir))
    check('状态文件 phase=prepared', readRestoreJournal(target.dir)?.phase === 'prepared')

    const confirmed = confirmRestore({
      dataDir: target.dir,
      restoreId: view.restoreId,
      db: target.db,
      version: 'test',
      schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1',
    })
    check('空库确认后 phase=pending', confirmed.phase === 'pending', confirmed.phase)
    // 空人格（adopt）没有需要保护的内容，按设计不导预恢复包；非空覆盖才导（第 3 段验证）
    check('空库不导预恢复包（省一步风险）', confirmed.preRestoreArchive === '' && confirmed.preRestoreBytes === 0)

    target.db.close()
    const applied = applyPendingRestore({ dataDir: target.dir })
    check('应用成功且完成', applied.applied && applied.phase === 'completed', applied.reason)
    check('恢复后事件数为 1', countSources(target.dir) === 1, countSources(target.dir))
    check('恢复后人格原文换成包里的', readFileSync(join(target.dir, 'identity.md'), 'utf8').includes('深海里的鲸'))
    check('旧目录被保留', applied.keptDir !== null && existsSync(applied.keptDir))
  }

  // ── 3. 验收 2/3：Used 必须打对包 ID，覆盖后旧数据还在 .old ────────────────
  {
    const target = await makeDataDir('overwrite')
    await new Core({ db: target.db, config: {}, dataDir: target.dir }).capture({
      text: '这条是目标机上已有的记忆',
      channel: 'desktop',
      sessionRef: 'sess-overwrite',
      origin: 'user',
    })
    const view = prepareRestorePackage({
      dataDir: target.dir,
      file: pkg,
      schemaVersion: SCHEMA_VERSION,
      db: target.db,
    })
    check('非空准备：mode=overwrite', view.mode === 'overwrite', view.mode)
    check('非空准备：要求打完整包 ID', view.requiredConfirmation === view.packageId)

    const wrong = grab(() =>
      confirmRestore({
        dataDir: target.dir,
        restoreId: view.restoreId,
        confirmation: '不是这个包的编号',
        db: target.db,
        version: 'test',
        schemaVersion: SCHEMA_VERSION,
        algorithmVersion: 'grow-1',
      }),
    )
    check('确认词错误被拒（E_VALIDATION）', !!wrong && (wrong as any).code === 'E_VALIDATION', wrong?.message)
    check('拒绝后仍停在 prepared', readRestoreJournal(target.dir)?.phase === 'prepared')

    // 打错确认词之后是原地重试（真实交互也是这样：不重新准备，只再确认一次）
    const ok = confirmRestore({
      dataDir: target.dir,
      restoreId: view.restoreId,
      confirmation: view.packageId,
      db: target.db,
      version: 'test',
      schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1',
    })
    check('确认词正确 → pending', ok.phase === 'pending', ok.phase)

    target.db.close()
    const applied = applyPendingRestore({ dataDir: target.dir })
    check('覆盖式恢复完成', applied.applied, applied.reason)
    check('覆盖后事件数为 1（包里的）', countSources(target.dir) === 1, countSources(target.dir))
    check('旧数据目录仍保留', applied.keptDir !== null && existsSync(applied.keptDir), applied.keptDir)
  }

  {
    const { dir, db } = await makeDataDir('topic-withdrawal')
    const core = new Core({ db, config: {}, dataDir: dir })
    const source = await core.capture({ origin: 'user', channel: 'desktop', sessionRef: 'test', text: '本地主题' })
    const fact = await core.remember({ kind: 'fact', statement: '本地主题', sourceIds: [source.sourceId] })
    const follow = (value: number) => db.run(`INSERT INTO topic_follow_events
      (artifact_id,revision,owner_id,following,recorded_at) VALUES (?,1,'os:fixture',?,?)`, [fact.artifactId, value, Date.now()])
    follow(1)
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: 1, sources: 1 } })
    follow(0)
    const view = prepareRestorePackage({ dataDir: dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db })
    check('恢复旧包时显示已停止的主题数', view.privacyImpact?.stoppedTopics === 1)
    check('影响记录不含主题标识', !JSON.stringify(view.privacyImpact).includes(fact.artifactId!))
    const options = { dataDir: dir, db, restoreId: view.restoreId, confirmation: view.packageId, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' }
    check('仅确认包名不能恢复已停止的主题', (grab(() => confirmRestore(options)) as any)?.code === 'E_VALIDATION')
    follow(1)
    check('再次关注后拒绝旧影响确认', !!grab(() => confirmRestore({ ...options, privacyConfirmation: view.privacyImpact!.fingerprint })))
    cancelRestore({ dataDir: dir })
    const fresh = prepareRestorePackage({ dataDir: dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db })
    check('最新决定优先于早期停止事件', !fresh.privacyImpact)
    confirmRestore({ ...options, restoreId: fresh.restoreId })
    follow(0)
    db.close()
    const error = grab(() => applyPendingRestore({ dataDir: dir }))
    check('重启前新停止的主题阻止覆盖', (error as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED', error?.message)
  }

  {
    const { dir, db } = await makeDataDir('grant-lifetime')
    const core = new Core({ db, config: {}, dataDir: dir })
    await core.capture({ origin: 'user', channel: 'desktop', sessionRef: 'test', text: '授权续期' })
    const issue = (statement: string) => core.grantDisclosure({ statement, grantedBy: 'os:fixture', ttlMs: 60_000 })
    const prior = await issue('已撤销')
    await core.revokeDisclosureGrant({ grantId: prior.grantId, revokedBy: 'os:fixture' })
    const active = await issue('原库仍有效')
    const late = await issue('在备份后撤销')
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: 0, sources: 1 } })
    await core.revokeDisclosureGrant({ grantId: late.grantId, revokedBy: 'os:fixture' })
    const view = prepareRestorePackage({ dataDir: dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db })
    confirmRestore({ dataDir: dir, db, restoreId: view.restoreId, confirmation: view.packageId, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' })
    db.close()
    const result = applyPendingRestore({ dataDir: dir })
    check('新库应用后保留恢复前目录', result.applied && !!result.keptDir)
    const restored = new DatabaseSync(join(dir, 'memory.sqlite3'), { readOnly: true })
    const old = new DatabaseSync(join(result.keptDir!, 'memory.sqlite3'), { readOnly: true })
    try {
      const revokedBy = (database: DatabaseSync, grantId: string) => database.prepare(
        'SELECT revoked_by FROM disclosure_grants WHERE grant_id=?').get(grantId)?.revoked_by
      check('恢复后未使用的授权失效', revokedBy(restored, active.grantId) === 'system:restore')
      check('备份之后已撤销的授权不能复活', revokedBy(restored, late.grantId) === 'system:restore')
      check('保留备份中已撤销的原审计人', revokedBy(restored, prior.grantId) === 'os:fixture')
      check('原目录授权状态未被改写', revokedBy(old, active.grantId) === null && revokedBy(old, late.grantId) === 'os:fixture')
    } finally { old.close(); restored.close() }
  }

  {
    const sourceDir = join(sandbox, 'legacy-v7')
    mkdirSync(sourceDir)
    const db = new DatabaseSync(join(sourceDir, 'memory.sqlite3'))
    const at = '2025-01-01T00:00:00.000Z'
    const seed = { run: (sql, params = []) => db.prepare(sql).run(...params) }
    for (const migration of MIGRATIONS) {
      if (migration.version > 7) break
      db.exec(migration.sql)
      migration.seed?.(seed, at)
      db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)').run(migration.version, migration.name, at)
    }
    db.exec('PRAGMA user_version=7')
    db.prepare(`INSERT INTO disclosure_grants(grant_id,persona_id,content_hash,granted_by,
      before_disclosure,after_disclosure,created_at) VALUES ('v7','main',?,'os:test','restricted','public',?)`).run('a'.repeat(64), at)
    const archive = createArchive({ db, dataDir: sourceDir, version: 'test', schemaVersion: 7,
      algorithmVersion: 'grow-1', counts: { events: 0, sources: 0 } })
    db.close()
    const target = await makeDataDir('adopt-v7')
    const view = prepareRestorePackage({ dataDir: target.dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db: target.db })
    confirmRestore({ dataDir: target.dir, restoreId: view.restoreId, db: target.db, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' })
    target.db.close()
    check('导入真实 v7 迁移包', applyPendingRestore({ dataDir: target.dir }).applied)
    const upgraded = await openDatabase({ file: join(target.dir, 'memory.sqlite3') })
    try {
      const grant = upgraded.db.get("SELECT expires_at,revoked_at FROM disclosure_grants WHERE grant_id='v7'")
      check('历史授权随恢复过期', grant?.expires_at === new Date(0).toISOString() && grant.revoked_at === null)
      check('真实 v7 恢复后可升级至当前 Schema', upgraded.db.userVersion() === SCHEMA_VERSION)
    } finally { upgraded.db.close() }
  }

  {
    const candidate = await makeDataDir('restore-grant-write-failure')
    const core = new Core({ db: candidate.db, config: {}, dataDir: candidate.dir })
    await core.grantDisclosure({ statement: '恢复失败试验', grantedBy: 'os:fixture', ttlMs: 60_000 })
    candidate.db.exec(`CREATE TRIGGER fail_restore_grant BEFORE UPDATE ON disclosure_grants
      BEGIN SELECT RAISE(ABORT, 'restore grant fault'); END`)
    const archive = createArchive({ db: candidate.db, dataDir: candidate.dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: 0, sources: 0 } })
    candidate.db.close()
    const target = await makeDataDir('restore-grant-rollback')
    const old = new Core({ db: target.db, config: {}, dataDir: target.dir })
    await old.capture({ origin: 'user', channel: 'desktop', sessionRef: 'old', text: '原目录内容' })
    const view = prepareRestorePackage({ dataDir: target.dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db: target.db })
    const confirm = () => confirmRestore({ dataDir: target.dir, db: target.db, restoreId: view.restoreId,
      confirmation: view.packageId, version: 'test', schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' })
    check('授权退役失败在确认阶段拒绝', (grab(confirm) as any)?.code === 'E_VALIDATION')
    check('原库保留且任务可取消', countSources(target.dir) === 1 && readRestoreJournal(target.dir)?.phase === 'prepared')
    // Earlier journals predate the member digest and retire grants on installation.
    const legacy = readRestoreJournal(target.dir)!
    delete legacy.stagedFiles
    writeRestoreJournal(target.dir, legacy)
    confirm()
    target.db.close()
    const failure = grab(() => applyPendingRestore({ dataDir: target.dir }))
    check('失效授权事务故障时拒绝新库', failure?.message.includes('restore grant fault') === true, failure?.message)
    check('恢复旧库并保留失败状态', countSources(target.dir) === 1 && readRestoreJournal(target.dir)?.phase === 'recovery_required')
  }

  {
    const { dir, db } = await makeDataDir('delivery-archive')
    const core = new Core({ db, config: {}, dataDir: dir })
    const grant = await core.grantDisclosure({ statement: '导入前授权', grantedBy: 'os:fixture', ttlMs: 60_000 })
    const at = '2026-01-01T00:00:00Z'
    db.run(`INSERT INTO contacts(contact_id,persona_id,platform,stable_user_id,created_at,updated_at)
      VALUES('peer','main','qq','10001',?,?)`, [at, at])
    for (const channel of ['qq', 'desktop']) {
      db.run(`INSERT INTO reminders(reminder_id,persona_id,channel,contact_id,due_at,timezone,text,request_id,created_at,updated_at)
        VALUES (?, 'main', ?, 'peer', ?, 'Asia/Shanghai', '提醒', ?, ?, ?)`, [channel, channel, at, channel, at, at])
    }
    for (const [index, status] of ['pending', 'dispatching', 'sent'].entries()) {
      db.run(`INSERT INTO qq_reply_outbox(reply_id,persona_id,contact_id,platform,stable_user_id,session_id,session_seq,
        transport_id,target_kind,payload_text,text_hash,status,created_at,expires_at,updated_at,reminder_id)
        VALUES (?,'main','peer','qq','10001','session',?,'qq','private','回复','hash',?,?,?,?,?)`,
        [status, index + 1, status, at, at, at, index === 0 ? 'qq' : null])
      db.run(`INSERT INTO proactive_outbox(outbox_id,approval_id,draft_id,draft_revision,draft_hash,contact_id,platform,
        stable_user_id,transport_id,target_kind,payload_text,text_hash,status,decided_by,approval_decided_at,created_at,expires_at,updated_at)
        VALUES (?,?,'draft',1,'hash','peer','qq','10001','qq','private','主动消息','hash',?,'os:test',?,?,?,?)`,
        [status, status, status, at, at, at, at])
      db.run(`INSERT INTO qq_quota_reservations(reservation_id,account_id,scope,object_id,delivery_key,state,charged_at)
        VALUES (?,'20001','private','10001',?,?,?)`, [status, status, index ? status : 'reserved', Date.parse(at)])
    }
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: 0, sources: 0 } })
    db.close()
    const direct = await makeDataDir('direct-deliveries')
    direct.db.close()
    const plan = prepareRestore({ dataDir: direct.dir, file: archive.file, schemaVersion: SCHEMA_VERSION })
    assert.ok(plan.ok)
    assert.throws(() => applyRestore({ dataDir: plan.stagedDir, stagedDir: plan.stagedDir }), /独立的恢复暂存库/)
    applyRestore({ dataDir: direct.dir, stagedDir: plan.stagedDir })
    const snapshot = new DatabaseSync(join(direct.dir, 'memory.sqlite3'), { readOnly: true })
    try {
      check('直接导入也须退役旧授权', snapshot.prepare('SELECT revoked_by FROM disclosure_grants WHERE grant_id=?')
        .get(grant.grantId)?.revoked_by === 'system:restore')
      for (const table of ['qq_reply_outbox', 'proactive_outbox']) {
        check('直接导入未决投递须为 unknown ' + table,
          snapshot.prepare(`SELECT count(*) n FROM ${table} WHERE status='unknown'`).get()?.n === 2)
      }
    } finally { snapshot.close() }

    const target = await makeDataDir('restored-deliveries')
    const view = prepareRestorePackage({ dataDir: target.dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db: target.db })
    confirmRestore({ dataDir: target.dir, db: target.db, restoreId: view.restoreId, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' })
    target.db.close()
    check('安装包含待投递记录的备份', applyPendingRestore({ dataDir: target.dir }).applied)
    const installed = new DatabaseSync(join(target.dir, 'memory.sqlite3'), { readOnly: true })
    try {
      for (const table of ['qq_reply_outbox', 'proactive_outbox']) {
        check(`${table} 未决投递均为 unknown`, installed.prepare(
          `SELECT count(*) n FROM ${table} WHERE status='unknown' AND last_error_code='backup_restore'`).get()?.n === 2)
        check(`${table} 已发送状态保留`, installed.prepare(`SELECT count(*) n FROM ${table} WHERE status='sent'`).get()?.n === 1)
      }
      check('恢复后 QQ 提醒保留为未决', installed.prepare("SELECT delivery_state FROM reminders WHERE channel='qq'").get()?.delivery_state === 'unknown')
      check('桌面提醒独立保留', installed.prepare("SELECT delivery_state FROM reminders WHERE channel='desktop'").get()?.delivery_state === 'unsupported')
      check('未决额度不被退回', installed.prepare("SELECT count(*) n FROM qq_quota_reservations WHERE state='unknown'").get()?.n === 2)
    } finally { installed.close() }
  }

  {
    const { dir, db } = await makeDataDir('skill-source')
    const review = { instanceId: 'previous', generation: 2, component: 'example.skill', version: '1.0.0',
      declarationHash: 'a'.repeat(64), ownerId: 'host:owner:' + 'b'.repeat(64) }
    let eventId = 0
    for (const kind of ['testing', 'passed', 'approved'] as const) {
      eventId = appendSkillReview(db, review, eventId, kind, () => true)
    }
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: 0, sources: 0 } })
    db.close()
    const target = await makeDataDir('skill-target')
    const view = prepareRestorePackage({ dataDir: target.dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db: target.db })
    confirmRestore({ dataDir: target.dir, db: target.db, restoreId: view.restoreId, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' })
    target.db.close()
    applyPendingRestore({ dataDir: target.dir })
    const restored = await makeDataDir('skill-target')
    try {
      const next = { ...review, instanceId: 'replacement' }
      const status = readSkillReview(restored.db, next)
      check('技能审批仅为历史', status.state === 'candidate' && status.history.length === 3 &&
        status.history.every(event => !event.current))
      check('新实例需重新审批', grab(() => appendSkillReview(restored.db, next, 0, 'running', () => true))
        ?.message === 'ECOSYSTEM_SKILL_REVIEW_REQUIRED')
      for (const changed of [{ version: '2.0.0' }, { component: 'example.other' }]) {
        const other = { ...review, ...changed }
        check('跨版本或组件拒用原授权', readSkillReview(restored.db, other).state === 'expired' &&
          grab(() => appendSkillReview(restored.db, other, eventId, 'running', () => true))
            ?.message === 'ECOSYSTEM_SKILL_REVIEW_REQUIRED')
      }
    } finally { restored.db.close() }
  }

  for (const state of ['scheduled', 'waiting', 'running', 'completed']) {
    const { dir, db } = await makeDataDir('schedule-archive-' + state)
    db.run(`INSERT INTO web_activity_schedule(slot,schedule_id,consent,version,occurrence,due_at,wake_at,state)
      VALUES (1,'old','fixture',3,1,100,200,?)`, [state])
    for (const phase of ['reserved', 'dispatched']) {
      db.run(`INSERT INTO activity_budget_runs(run_id,category,action,process_id,reserved_at,dispatched_at,state,reservation)
        VALUES (?, 'web','read-public-page',?,100,?,?,'{}')`, [phase, process.pid, phase === 'reserved' ? null : 110, phase])
    }
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: 0, sources: 0 } })
    db.close()
    const target = await makeDataDir('schedule-import-' + state)
    const view = prepareRestorePackage({ dataDir: target.dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db: target.db })
    confirmRestore({ dataDir: target.dir, db: target.db, restoreId: view.restoreId, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' })
    target.db.close()
    applyPendingRestore({ dataDir: target.dir })
    const restored = new DatabaseSync(join(target.dir, 'memory.sqlite3'), { readOnly: true })
    try {
      const row = restored.prepare('SELECT state,version,reason FROM web_activity_schedule').get()
      const next = state === 'completed' ? 'completed' : state === 'running' ? 'unknown' : 'cancelled'
      check(`恢复预约 ${state} 转入 ${next}`, row?.state === next && (state === 'completed' ? row.version === 3 :
        row.version === 4 && row.reason === 'ECOSYSTEM_ACTIVITY_BACKUP_RESTORED'))
      check('保留已派发额度，退回未派发预约', restored.prepare(`SELECT count(*) n FROM activity_budget_runs WHERE
        (run_id='reserved' AND state='refunded') OR (run_id='dispatched' AND state='unknown' AND consumption=reservation)`).get()?.n === 2)
    } finally { restored.close() }
  }

  {
    const { dir, db } = await makeDataDir('participant-withdrawal')
    const core = new Core({ db, config: {}, dataDir: dir })
    const item = { provider: 'a'.repeat(64), component: 'fixture.notes', source: 'board', version: '1',
      text: '仅在个人插件最新版本中可见的文本', createdBy: 'os:fixture' }
    const authorize = () => {}
    const saved = await core.importParticipantSource(item, authorize)
    const duplicate = await core.importParticipantSource({ ...item, version: '2' }, authorize)
    check('同来源换版重投相同正文沿用原始证据', !duplicate.imported && duplicate.sourceId === saved.sourceId)
    const updated = await core.importParticipantSource({ ...item, version: '3', text: '有更新的版本' }, authorize)
    check('同来源正文变化形成新版本', updated.imported && updated.sourceId !== saved.sourceId)
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: 0, sources: 2 } })
    const entries = core.participantSources().items
    const withdraw = async (id: string) => {
      const entry = entries.find(row => row.sourceId === id)!
      await core.withdrawParticipantSource(id, entry.digest, item.createdBy, authorize)
    }
    await withdraw(saved.sourceId)
    const view = prepareRestorePackage({ dataDir: dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db })
    check('插件来源撤回进入恢复预览', view.privacyImpact?.withdrawn === 1)
    const stagedDir = readRestoreJournal(dir)!.stagingPath
    check('直接换目录入口拒绝覆盖本机撤回', grab(() => applyRestore({ dataDir: dir, stagedDir }))?.message.includes('隐私记录') === true)
    check('恢复记录不含插件来源正文', !JSON.stringify(readRestoreJournal(dir)).includes(item.text))
    const options = { dataDir: dir, db, restoreId: view.restoreId, confirmation: view.packageId, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' }
    check('恢复插件来源需要明确核对撤回影响', (grab(() => confirmRestore(options)) as any)?.code === 'E_VALIDATION')
    confirmRestore({ ...options, privacyConfirmation: view.privacyImpact!.fingerprint })
    const candidate = new DatabaseSync(join(stagedDir, 'memory.sqlite3'), { readOnly: true })
    try {
      check('仅撤回来源也在候选库中下线', candidate.prepare('SELECT source_id FROM external_source_deletion_events').get()?.source_id === saved.sourceId)
    } finally { candidate.close() }
    await withdraw(updated.sourceId)
    db.close()
    check('确认后新增插件撤回阻止旧包覆盖', (grab(() => applyPendingRestore({ dataDir: dir })) as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED')
    const current = new DatabaseSync(join(dir, 'memory.sqlite3'), { readOnly: true })
    try {
      check('保留两个来源版本的撤回记录', current.prepare('SELECT COUNT(*) n FROM external_source_deletion_events').get()?.n === 2)
    } finally { current.close() }
  }

  for (const mode of ['restricted', 'secret', 'late'] as const) {
    const { dir, db } = await makeDataDir('disclosure-privacy-' + mode)
    const core = new Core({ db, config: {}, dataDir: dir })
    const statement = '用户每周会整理一次项目进度记录。'
    const { sourceId } = await core.capture({ origin: 'user', channel: 'desktop', platform: 'desktop',
      text: statement, sessionRef: 'disclosure-restore' })
    const old = mode === 'secret' ? 'restricted' : 'public'
    const { artifactId } = await core.remember({ statement, kind: 'fact', sourceIds: [sourceId], disclosure: old })
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: db.get<{ n: number }>('SELECT COUNT(*) n FROM events')!.n, sources: 1 } })
    const restrict = (disclosure: string) => core.revise({ artifactId, statement: statement + '仅限本人查看。',
      sourceIds: [sourceId], refs: [artifactId], disclosure })
    if (mode !== 'late') await restrict(mode)
    const view = prepareRestorePackage({ dataDir: dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db })
    if (mode !== 'late') check(mode + ' 披露收紧进入恢复预览', view.privacyImpact?.restricted === 1)
    confirmRestore({ dataDir: dir, db, restoreId: view.restoreId, confirmation: view.packageId,
      version: 'test', schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1',
      privacyConfirmation: view.privacyImpact?.fingerprint })
    if (mode === 'late') await restrict('secret')
    db.close()
    if (mode === 'late') {
      check('恢复已排队时收紧披露阻止覆盖', (grab(() => applyPendingRestore({ dataDir: dir })) as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED')
      continue
    }
    assert.ok(applyPendingRestore({ dataDir: dir }).applied)
    const restored = (await openDatabase({ file: join(dir, 'memory.sqlite3') })).db
    try {
      const rows = restored.all('SELECT revision, statement, disclosure FROM artifact_revisions WHERE artifact_id=? ORDER BY revision', [artifactId])
      check(mode + ' 旧包只追加更严的披露，不抹掉历史', rows.length === 2 && rows[0].disclosure === old && rows[1].disclosure === mode)
      check(mode + ' 只恢复归档内的文字', rows.every(row => row.statement === statement))
    } finally { restored.close() }
  }

  for (const mode of ['confirmed', 'proposed', 'reject', 'late'] as const) {
    const { dir, db } = await makeDataDir('growth-privacy-' + mode)
    const core = new Core({ db, config: {}, dataDir: dir })
    const statement = '用户习惯在每周五下午整理本周的项目工作记录。'
    const source = await core.capture({ origin: 'user', channel: 'desktop', platform: 'desktop',
      text: statement, sessionRef: 'growth-restore' })
    await core.remember({ statement, kind: 'fact', sourceIds: [source.sourceId], disclosure: 'public' })
    assert.equal(reflectGrowthCandidates(db, { minBatch: 1 }).candidates, 1)
    const [{ candidateId }] = listGrowthCandidates(db)
    const expectedHash = growthCandidateContentHash(db, candidateId).hash
    const decide = (decision: 'confirm' | 'withdraw' | 'reject') =>
      decideGrowthCandidate(db, { candidateId, decision, expectedHash, decidedBy: 'os:restore-test' })
    if (mode === 'confirmed' || mode === 'late') decide('confirm')
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: db.get<{ n: number }>('SELECT COUNT(*) n FROM events')!.n, sources: 1 } })
    if (mode === 'proposed') decide('confirm')
    if (mode !== 'late') decide(mode === 'reject' ? 'reject' : 'withdraw')
    const ledger = 'SELECT confirmation_id, decision, content_hash FROM growth_confirmations ORDER BY rowid'
    const before = db.all(ledger)
    const view = prepareRestorePackage({ dataDir: dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db })
    const confirm = { dataDir: dir, db, restoreId: view.restoreId, confirmation: view.packageId,
      version: 'test', schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' }
    if (mode !== 'late') {
      check(mode + ' 成长否决进入旧包恢复预览', view.privacyImpact?.withdrawn === 1)
      check(mode + ' 恢复记录只含指纹和计数', !JSON.stringify(readRestoreJournal(dir)).includes(statement))
    }
    confirmRestore({ ...confirm, privacyConfirmation: view.privacyImpact?.fingerprint })
    if (mode === 'late') decide('withdraw')
    db.close()
    if (mode === 'late') {
      check('排队后撤回成长阻止旧包覆盖', (grab(() => applyPendingRestore({ dataDir: dir })) as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED')
      continue
    }
    assert.ok(applyPendingRestore({ dataDir: dir }).applied)
    const restored = (await openDatabase({ file: join(dir, 'memory.sqlite3') })).db
    try {
      check(mode + ' 旧包恢复后不复活成长', readConfirmedGrowthChanges(restored).length === 0 &&
        listGrowthCandidates(restored).length === 0)
      check(mode + ' 决策 ID、顺序和哈希保持一致', JSON.stringify(restored.all(ledger)) === JSON.stringify(before))
    } finally { restored.close() }
  }

  // 包内有原文，目标机后来遗忘、撤回并请求擦除。
  for (const scenario of ['pending', 'completed', 'interrupted', 'changed', 'kill-old', 'kill-installed', 'kill-rollback', 'kill-validated', 'kill-validated-changed']) {
    const { dir, db } = await makeDataDir('privacy-impact-' + scenario)
    const core = new Core({ db, config: {}, dataDir: dir })
    const grant = await core.grantDisclosure({ statement: '恢复时失效的测试授权', grantedBy: 'os:fixture', ttlMs: 60_000 })
    const text = '应当避免在恢复日志中留下的资料'
    const source = await core.capture({ origin: 'external', channel: 'web', sessionRef: 'test', text })
    const owner = 'os:fixture'
    recordExternalSource(db, { sourceId: source.sourceId, kind: 'web', provenance: 'test://restore',
      content: text, scope: 'personal', disclosure: 'public', createdBy: owner })
    const fact = await core.remember({ kind: 'fact', statement: text, sourceIds: [source.sourceId] })
    const archive = createArchive({ db, dataDir: dir, version: 'test', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1', counts: { events: 1, sources: 1 } })
    await core.forget({ artifactId: fact.artifactId! })
    requestExternalSourceDeletion(db, { sourceId: source.sourceId, by: owner, reason: 'test' })
    const deletion = { sourceId: source.sourceId, by: owner }
    requestErase(db, deletion)
    if (scenario !== 'pending') {
      const proof = eraseSourceContent(db, deletion)
      completeErase(db, { ...deletion, proofDigest: eraseProofDigest(proof) })
    }
    const view = prepareRestorePackage({ dataDir: dir, file: archive.file, schemaVersion: SCHEMA_VERSION, db })
    const impact = view.privacyImpact
    check('旧包预览显示三类记录的影响', impact?.forgotten === 1 && impact.withdrawn === 1 && impact.erasures === 1, impact)
    check('确认记录不含原文', !JSON.stringify(readRestoreJournal(dir)).includes(text))
    const options = { dataDir: dir, db, restoreId: view.restoreId, confirmation: view.packageId, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' }
    for (const privacyConfirmation of [undefined, 'previous']) {
      const error = grab(() => confirmRestore({ ...options, privacyConfirmation }))
      check('仅确认包 ID 或旧确认码不能覆盖新的隐私记录', (error as any)?.code === 'E_VALIDATION')
      check('拒绝后保留原任务与数据', readRestoreJournal(dir)?.phase === 'prepared' && countSources(dir) === 1)
    }
    confirmRestore({ ...options, privacyConfirmation: impact!.fingerprint })
    const journal = readRestoreJournal(dir)!
    check('确认后保留预恢复归档和暂存校验值', existsSync(journal.preRestoreArchive) && !!journal.privacyReplay)
    db.close()
    if (scenario === 'interrupted' || scenario === 'changed') {
      renameSync(dir, journal.oldPath)
      renameSync(journal.stagingPath, dir)
    }
    if (scenario.startsWith('kill-validated')) await interruptRestore(dir, 'validated')
    else if (scenario.startsWith('kill-')) await interruptRestore(dir, scenario === 'kill-old' ? 'old' : 'installed')
    if (scenario === 'kill-old') {
      const cancel = grab(() => cancelRestore({ dataDir: dir, restoreId: view.restoreId }))
      check('改名后日志仍在 pending 时取消不得删除续接文件',
        (cancel as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED' && existsSync(journal.stagingPath))
    }
    const rollback = scenario.endsWith('changed') || scenario === 'kill-rollback'
    if (rollback) {
      const changed = new DatabaseSync(join(dir, 'memory.sqlite3'))
      changed.exec('CREATE TABLE unexpected(id INTEGER)')
      changed.close()
      check('操作中断且暂存库变化，回退原目录', (grab(() => applyPendingRestore({ dataDir: dir })) as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED')
      check('异常现场隔离', readRestoreJournal(dir)?.phase === 'recovery_required' && !existsSync(journal.oldPath))
    } else {
      check('确认后启动恢复通过', applyPendingRestore({ dataDir: dir }).applied)
    }
    if (scenario.startsWith('kill-')) {
      const again = applyPendingRestore({ dataDir: dir })
      check('强杀后再启动只读回已完成或回滚状态 ' + scenario, !again.applied &&
        (rollback ? !again.ok && again.reason === 'recovery-required' : again.ok && again.reason === 'completed'))
    }
    const { db: restored } = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto' })
    try {
      const reopened = new Core({ db: restored, config: {}, dataDir: dir })
      check('成功恢复退役授权，回滚保留原库授权 ' + scenario,
        restored.get('SELECT revoked_by FROM disclosure_grants WHERE grant_id=?', [grant.grantId])?.revoked_by ===
          (rollback ? null : 'system:restore'))
      check('保留来源撤回及真实擦除完成状态', eraseStatusOf(restored, source.sourceId) === 'erased')
      check('旧包的原文和历史修订已清理', restored.get('SELECT text FROM sources')?.text === '[erased]' &&
        !restored.get("SELECT 1 FROM artifact_revisions WHERE statement<>''") &&
        !restored.get("SELECT 1 FROM fts_index WHERE raw_text<>'' OR bigram_text<>''"))
      check('最新修订仍为遗忘', restored.get('SELECT state FROM artifact_revisions ORDER BY revision DESC')?.state === 'forgotten')
      check('重开后召回无命中', !(await reopened.recall({ text }, { surface: 'personal' })).results.length)
    } finally { restored.close() }
  }

  {
    const { dir, db } = await makeDataDir('late-withdrawal')
    const core = new Core({ db, config: {}, dataDir: dir })
    const text = '确认覆盖后发生撤回'
    const source = await core.capture({ origin: 'external', channel: 'web', sessionRef: 'late', text })
    recordExternalSource(db, { sourceId: source.sourceId, kind: 'web', provenance: 'test://late',
      content: text, scope: 'personal', disclosure: 'public', createdBy: 'os:fixture' })
    const view = prepareRestorePackage({ dataDir: dir, file: pkg, schemaVersion: SCHEMA_VERSION, db })
    confirmRestore({ dataDir: dir, db, restoreId: view.restoreId, confirmation: view.packageId, version: 'test',
      schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' })
    requestExternalSourceDeletion(db, { sourceId: source.sourceId, by: 'os:fixture', reason: 'late' })
    db.close()
    const error = grab(() => applyPendingRestore({ dataDir: dir }))
    check('排队后撤回来源阻止覆盖', (error as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED', error?.message)
    const current = new DatabaseSync(join(dir, 'memory.sqlite3'), { readOnly: true })
    try {
      check('重启拒绝时保留新撤回记录', !!current.prepare('SELECT 1 FROM external_source_deletion_events WHERE source_id=?').get(source.sourceId))
    } finally { current.close() }
  }

  // ── 4. 验收 4：预恢复包生成失败 → 不留有效待恢复任务 ─────────────────────
  {
    const target = await makeDataDir('prefail')
    await new Core({ db: target.db, config: {}, dataDir: target.dir }).capture({
      text: '失败用例里的一条记忆',
      channel: 'desktop',
      sessionRef: 'sess-prefail',
      origin: 'user',
    })
    const view = prepareRestorePackage({
      dataDir: target.dir,
      file: pkg,
      schemaVersion: SCHEMA_VERSION,
      db: target.db,
    })
    // 「能数表、但 VACUUM INTO 会炸」的假连接：模拟磁盘满/权限不足
    const brokenDb: RestoreDb = {
      all: () => [{ n: 1 }],
      exec: () => {
        throw new Error('disk full')
      },
    }
    const error = grab(() =>
      confirmRestore({
        dataDir: target.dir,
        restoreId: view.restoreId,
        confirmation: view.packageId,
        db: brokenDb,
        version: 'test',
        schemaVersion: SCHEMA_VERSION,
        algorithmVersion: 'grow-1',
      }),
    )
    check('预恢复包失败时 confirm 抛错', !!error)
    const journal = readRestoreJournal(target.dir)
    check('失败后仍是 prepared（不是 pending）', journal?.phase === 'prepared', journal?.phase)
    check('失败后没记预恢复包路径', (journal?.preRestoreArchive ?? '') === '')
    target.db.close()
  }

  {
    const target = await makeDataDir('legacy-restore-path')
    prepareAndConfirm(target.dir, pkg, target.db)
    target.db.close()
    const journal = readRestoreJournal(target.dir)!
    const previous = join(dirname(target.dir), '.psyche-restore-1700000000000')
    renameSync(journal.stagingPath, previous)
    journal.restoreId = journal.restoreId.slice(0, 'restore-20260101-000000'.length)
    journal.stagingPath = previous
    delete journal.stagedFiles
    writeRestoreJournal(target.dir, journal)
    check('旧时间戳任务仍可续接', applyPendingRestore({ dataDir: target.dir }).applied)
  }

  {
    const target = await makeDataDir('mismatched-staging')
    const other = await makeDataDir('other-staging')
    const one = prepareRestorePackage({ dataDir: target.dir, file: pkg, schemaVersion: SCHEMA_VERSION, db: target.db })
    const two = prepareRestorePackage({ dataDir: other.dir, file: pkg, schemaVersion: SCHEMA_VERSION, db: other.db })
    const journal = readRestoreJournal(target.dir)!
    writeRestoreJournal(target.dir, { ...journal, stagingPath: two.stagedDir })
    const failure = grab(() => cancelRestore({ dataDir: target.dir, restoreId: one.restoreId }))
    check('暂存目录与任务编号不符时保留双方文件', (failure as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED' &&
      existsSync(one.stagedDir) && existsSync(two.stagedDir))
    target.db.close()
    other.db.close()
  }

  for (const change of ['preview', 'persona', 'database', 'extra', 'removed', 'installed']) {
    const target = await makeDataDir('staged-' + change)
    const view = prepareRestorePackage({ dataDir: target.dir, file: pkg, schemaVersion: SCHEMA_VERSION, db: target.db })
    const confirm = () => confirmRestore({ dataDir: target.dir, db: target.db, restoreId: view.restoreId,
      version: 'test', schemaVersion: SCHEMA_VERSION, algorithmVersion: 'grow-1' })
    const identity = join(view.stagedDir, 'identity.md')
    if (change === 'preview') {
      writeFileSync(identity, '已更改')
      check('确认拒绝预览后被修改的人格', (grab(confirm) as any)?.code === 'E_VALIDATION')
      check('保留可取消的预览', readRestoreJournal(target.dir)?.phase === 'prepared')
      target.db.close()
      cancelRestore({ dataDir: target.dir })
      continue
    }
    confirm()
    target.db.close()
    if (change === 'installed') {
      await interruptRestore(target.dir, 'installed')
      writeFileSync(join(target.dir, 'identity.md'), '已更改')
    } else if (change === 'database') {
      const altered = new DatabaseSync(join(view.stagedDir, 'memory.sqlite3'))
      altered.exec('CREATE TABLE extra_table(id INTEGER)')
      altered.close()
    } else if (change === 'extra') writeFileSync(join(view.stagedDir, 'config.json'), '{}')
    else if (change === 'removed') rmSync(identity)
    else writeFileSync(identity, '已更改')
    const failure = grab(() => applyPendingRestore({ dataDir: target.dir }))
    check('拒绝确认后内容变化 ' + change, (failure as any)?.code === 'E_RESTORE_RECOVERY_REQUIRED')
    check('原库仍可用 ' + change, countSources(target.dir) === 0)
  }

  // ── 5. 验收 6：旧目录已改名后崩溃 → 下次启动继续 ─────────────────────────
  {
    const target = await makeDataDir('crash-oldmoved')
    prepareAndConfirm(target.dir, pkg, target.db, undefined)
    target.db.close()
    const journal = readRestoreJournal(target.dir)
    if (!journal) throw new Error('拿不到 journal')
    renameSync(target.dir, journal.oldPath)
    const resumed = applyPendingRestore({ dataDir: target.dir })
    check('旧目录已移走的崩溃能续做', resumed.applied && resumed.phase === 'completed', resumed.reason)
    check('续做后数据是包里的', countSources(target.dir) === 1, countSources(target.dir))
  }

  // ── 6. 验收 7：新目录已装上后崩溃 → 启动时补校验并收尾 ───────────────────
  {
    const target = await makeDataDir('crash-newinstalled')
    prepareAndConfirm(target.dir, pkg, target.db, undefined)
    target.db.close()
    const journal = readRestoreJournal(target.dir)
    if (!journal) throw new Error('拿不到 journal')
    renameSync(target.dir, journal.oldPath)
    renameSync(journal.stagingPath, target.dir)
    writeRestoreJournal(target.dir, { ...journal, phase: 'new_installed' })
    const resumed = applyPendingRestore({ dataDir: target.dir })
    check('新目录已装上的崩溃能收尾', resumed.applied && resumed.phase === 'completed', resumed.reason)
    check('收尾后事件数为 1', countSources(target.dir) === 1, countSources(target.dir))
  }

  // ── 6b. 安装后校验失败 → 安全回退，旧目录仍然完整 ────────────────────────
  {
    const target = await makeDataDir('crash-badinstall')
    prepareAndConfirm(target.dir, pkg, target.db, undefined)
    target.db.close()
    const journal = readRestoreJournal(target.dir)
    if (!journal) throw new Error('拿不到 journal')
    // 模拟「新目录换成了一份坏库」：把暂存里的库换成垃圾字节，再按 new_installed 现场装上去
    renameSync(target.dir, journal.oldPath)
    renameSync(journal.stagingPath, target.dir)
    writeFileSync(join(target.dir, 'memory.sqlite3'), '不是数据库')
    writeRestoreJournal(target.dir, { ...journal, phase: 'new_installed' })
    const error = grab(() => applyPendingRestore({ dataDir: target.dir }))
    check('坏库触发 E_RESTORE_RECOVERY_REQUIRED', !!error && (error as any).code === 'E_RESTORE_RECOVERY_REQUIRED', error?.message)
    check('旧目录被换回原位', existsSync(join(target.dir, 'memory.sqlite3')), readdirSync(target.dir))
    check('换回来的库还是原来的（能数出原来的行）', countSources(target.dir) === 0, countSources(target.dir))
    check('坏掉的新目录被保留成 .failed-*，没被删掉', readdirSync(dirname(target.dir)).some((name) => name.includes('.failed-')), readdirSync(dirname(target.dir)))
    check('现场被记成 recovery_required', readRestoreJournal(target.dir)?.phase === 'recovery_required')
  }

  // ── 7. 验收 8：现场模糊 → E_RESTORE_RECOVERY_REQUIRED 且不动目录 ─────────
  {
    const target = await makeDataDir('ambiguous')
    prepareAndConfirm(target.dir, pkg, target.db, undefined)
    target.db.close()
    const journal = readRestoreJournal(target.dir)
    if (!journal) throw new Error('拿不到 journal')
    rmSync(target.dir, { recursive: true, force: true })
    rmSync(journal.stagingPath, { recursive: true, force: true })
    const error = grab(() => applyPendingRestore({ dataDir: target.dir }))
    check('现场模糊抛 E_RESTORE_RECOVERY_REQUIRED', !!error && (error as any).code === 'E_RESTORE_RECOVERY_REQUIRED', error?.message)
    check('模糊现场被记进状态文件', readRestoreJournal(target.dir)?.phase === 'recovery_required')
    check('不做任何清理（old 仍不存在）', !existsSync(journal.oldPath))
  }

  // ── 8. 目标在确认之后被改过 → 拒绝替换（指纹变了） ───────────────────────
  {
    const target = await makeDataDir('fingerprint')
    await new Core({ db: target.db, config: {}, dataDir: target.dir }).capture({
      text: '指纹用例里的一条记忆',
      channel: 'desktop',
      sessionRef: 'sess-fingerprint',
      origin: 'user',
    })
    const view = prepareRestorePackage({
      dataDir: target.dir,
      file: pkg,
      schemaVersion: SCHEMA_VERSION,
      db: target.db,
    })
    confirmRestore({
      dataDir: target.dir,
      restoreId: view.restoreId,
      confirmation: view.packageId,
      db: target.db,
      version: 'test',
      schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'grow-1',
    })
    target.db.close()
    writeFileSync(join(target.dir, 'identity.md'), '# 被人改过\n', 'utf8')
    const error = grab(() => applyPendingRestore({ dataDir: target.dir }))
    check('指纹变化 → 拒绝替换', !!error && (error as any).code === 'E_RESTORE_RECOVERY_REQUIRED', error?.message)
    check('拒绝后目标目录还在', existsSync(target.dir))
    check('拒绝后数据没被换（事件仍是 1）', countSources(target.dir) === 1, countSources(target.dir))
  }

  // ── 9. 验收 9：原始包被删掉，暂存的那份照样能用 ─────────────────────────
  {
    const target = await makeDataDir('pkg-gone')
    const copy = join(sandbox, 'copy-of-package.tar.gz')
    writeFileSync(copy, readFileSync(pkg))
    prepareAndConfirm(target.dir, copy, target.db, undefined)
    target.db.close()
    rmSync(copy, { force: true })
    const applied = applyPendingRestore({ dataDir: target.dir })
    check('原始包删掉后仍能应用', applied.applied, applied.reason)
    check('应用后数据正确', countSources(target.dir) === 1, countSources(target.dir))
  }

  // ── 10. status 视图：pending 标志 + 完成后说法 ───────────────────────────
  {
    const target = await makeDataDir('status')
    prepareAndConfirm(target.dir, pkg, target.db, undefined)
    const status = restoreStatus({ dataDir: target.dir, db: target.db })
    check('status.pending=true', status.pending)
    check('status 带 journal', status.journal !== null)
    check('status 给出可读说明', status.note.length > 0)
    target.db.close()
    applyPendingRestore({ dataDir: target.dir })
    const after = restoreStatus({ dataDir: target.dir })
    check('完成后再查 pending=false', after.pending === false)
    check('完成后再查说已完成', after.note.includes('已完成'), after.note)
  }

  // ── 11. 没有任务时 apply 是空操作 ────────────────────────────────────────
  {
    const target = await makeDataDir('noop')
    target.db.close()
    const before = statSync(join(target.dir, 'memory.sqlite3')).size
    const outcome = applyPendingRestore({ dataDir: target.dir })
    check('没有任务时 applied=false', outcome.applied === false && outcome.reason === 'no-pending', outcome.reason)
    check('没有任务时不动库文件', statSync(join(target.dir, 'memory.sqlite3')).size === before)
    check('没有任务时不写状态文件', !existsSync(restoreJournalPath(target.dir)))
  }

  rmSync(sandbox, { recursive: true, force: true })
  console.log(`\nrestore：${passed} 通过 ${failed} 失败`)
  if (failed > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error('restore 自检崩了：', error)
  process.exitCode = 1
})

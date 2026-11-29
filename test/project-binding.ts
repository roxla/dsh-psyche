/**
 * C1：项目绑定的唯一查询入口（`findActiveProjectBinding`）行为锁。
 *
 * 判据来自第 56/8 轮裁定：
 *   - persona_id / platform 必须参与匹配，不能靠省略参数绕过；
 *   - 绑定必须未解绑、项目必须 active；
 *   - 迟到事件不得触发新绑定的摘要（事件时间必须晚于绑定时间）；
 *   - 命中多条一律失败关闭，不「挑最新的一条」。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import {
  DIGEST_RANGE_VERSION,
  claimDigestJob,
  planDigestJob,
  planEligibleDigestJob,
  resumeDigestBacklog,
} from '../packages/core/dist/index.js'
import { findActiveProjectBinding, planDigestScopeFromCapture } from '../dist/lib/project-binding.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-project-binding-'))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const opened = await openDatabase({
  file: join(dir, 'memory.sqlite3'),
  driverPreference: 'auto',
  logger: quiet,
})
const db = opened.db
await migrate(db, quiet)

let passed = 0
let failed = 0

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(`       ${error instanceof Error ? error.message : String(error)}`)
  }
}

function eq(name: string, actual: unknown, expected: unknown): void {
  test(name, () => assert.deepEqual(actual, expected))
}

const T0 = '2026-11-26T01:00:00.000Z'
const T1 = '2026-11-26T02:00:00.000Z'
const T2 = '2026-11-26T03:00:00.000Z'
const T3 = '2026-11-26T04:00:00.000Z'

let seq = 0
function project(id: string, status = 'active', personaId = 'main'): void {
  seq += 1
  db.run(
    `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, personaId, `${id} 项目`, status, T0, T0],
  )
}

function binding(input: {
  id: string
  projectId: string
  sessionRef: string
  personaId?: string
  platform?: string
  boundAt?: string
  unboundAt?: string | null
  committedToSeq?: number
}): void {
  db.run(
    `INSERT INTO project_session_bindings (
       binding_id, project_id, persona_id, platform, session_ref, grant_generation,
       committed_to_seq, bound_at, unbound_at
     ) VALUES (?, ?, ?, ?, ?, 'gen-1', ?, ?, ?)`,
    [
      input.id,
      input.projectId,
      input.personaId ?? 'main',
      input.platform ?? 'desktop',
      input.sessionRef,
      input.committedToSeq ?? 0,
      input.boundAt ?? T1,
      input.unboundAt ?? null,
    ],
  )
}

function find(overrides: Partial<Parameters<typeof findActiveProjectBinding>[1]> = {}) {
  return findActiveProjectBinding(db as never, {
    sessionRef: 'sess-1',
    personaId: 'main',
    platform: 'desktop',
    eventAt: T2,
    ...overrides,
  })
}

// ── 正常命中 ────────────────────────────────────────────────────────────
project('proj-1')
binding({ id: 'bind-1', projectId: 'proj-1', sessionRef: 'sess-1', committedToSeq: 7 })

const hit = find()
eq('有效绑定命中', hit.ok, true)
eq('命中返回 bindingId', hit.ok ? hit.binding.bindingId : null, 'bind-1')
eq('命中返回 projectId', hit.ok ? hit.binding.projectId : null, 'proj-1')
eq('命中带回水位', hit.ok ? hit.binding.committedToSeq : null, 7)
eq('事件时间等于绑定时间也算命中', find({ eventAt: T1 }).ok, true)

// ── 作用域缺失 ──────────────────────────────────────────────────────────
eq('缺 sessionRef → missing-scope', find({ sessionRef: '' }), { ok: false, reason: 'missing-scope' })
eq('缺 personaId → missing-scope', find({ personaId: '  ' }), { ok: false, reason: 'missing-scope' })
eq('缺 platform → missing-scope', find({ platform: '' }), { ok: false, reason: 'missing-scope' })
eq('没有事件时间 → event-time-unknown', find({ eventAt: null }), {
  ok: false,
  reason: 'event-time-unknown',
})

// ── 作用域不符 ──────────────────────────────────────────────────────────
eq('platform 不符 → no-binding', find({ platform: 'qq' }), { ok: false, reason: 'no-binding' })
eq('persona 不符 → no-binding', find({ personaId: 'other' }), { ok: false, reason: 'no-binding' })
eq('sessionRef 不符 → no-binding', find({ sessionRef: 'sess-x' }), { ok: false, reason: 'no-binding' })

// ── 迟到事件：早于绑定时间的事件不属于这条绑定 ───────────────────────────
eq('事件早于绑定时间 → no-binding', find({ eventAt: '2026-11-26T00:30:00.000Z' }), {
  ok: false,
  reason: 'no-binding',
})

// ── 已解绑 / 项目暂停 ───────────────────────────────────────────────────
project('proj-2')
binding({ id: 'bind-2', projectId: 'proj-2', sessionRef: 'sess-2', unboundAt: T3 })
eq('已解绑的绑定不命中', find({ sessionRef: 'sess-2' }), { ok: false, reason: 'no-binding' })

project('proj-3', 'archived')
binding({ id: 'bind-3', projectId: 'proj-3', sessionRef: 'sess-3' })
eq('项目已归档时不命中', find({ sessionRef: 'sess-3' }), { ok: false, reason: 'no-binding' })

// ── 重新绑定：旧绑定的迟到事件不得命中新绑定 ─────────────────────────────
project('proj-a')
project('proj-b')
binding({ id: 'bind-a', projectId: 'proj-a', sessionRef: 'sess-rb', boundAt: T1, unboundAt: T2 })
binding({ id: 'bind-b', projectId: 'proj-b', sessionRef: 'sess-rb', boundAt: T2 })
eq('解绑后新绑定在绑定之后的事件命中新项目', find({ sessionRef: 'sess-rb', eventAt: T3 }).ok, true)
eq(
  'A 的迟到事件（早于 B 的绑定时间）不触发 B',
  find({ sessionRef: 'sess-rb', eventAt: '2026-11-26T01:30:00.000Z' }),
  { ok: false, reason: 'no-binding' },
)
// 解绑时间之后、重新绑定之前的事件同样不属于 B。
eq(
  '空窗期事件不触发任何绑定',
  find({ sessionRef: 'sess-rb', eventAt: '2026-11-26T01:59:59.999Z' }),
  { ok: false, reason: 'no-binding' },
)

// ── 多条命中：失败关闭 ──────────────────────────────────────────────────
// 库里有部分唯一索引（同一 persona/platform/session 只允许一条活动绑定），
// 所以「多条命中」只能用桩数据验证：判定必须失败关闭，不能挑最新那条。
const ambiguousDb = {
  all: () => [
    {
      bindingId: 'bind-x',
      projectId: 'proj-x',
      personaId: 'main',
      platform: 'desktop',
      sessionRef: 'sess-dup',
      committedToSeq: 1,
      boundAt: T1,
    },
    {
      bindingId: 'bind-y',
      projectId: 'proj-y',
      personaId: 'main',
      platform: 'desktop',
      sessionRef: 'sess-dup',
      committedToSeq: 2,
      boundAt: T2,
    },
  ],
}
eq(
  '同一会话多条有效绑定 → ambiguous（不挑最新）',
  findActiveProjectBinding(ambiguousDb as never, {
    sessionRef: 'sess-dup',
    personaId: 'main',
    platform: 'desktop',
    eventAt: T3,
  }),
  { ok: false, reason: 'ambiguous' },
)

// ── 同一 session 的不同平台互不干扰 ─────────────────────────────────────
project('proj-qq')
binding({ id: 'bind-qq', projectId: 'proj-qq', sessionRef: 'sess-multi', platform: 'qq' })
eq('查 desktop 不会命中 qq 绑定', find({ sessionRef: 'sess-multi' }), {
  ok: false,
  reason: 'no-binding',
})
eq('查 qq 命中 qq 绑定', find({ sessionRef: 'sess-multi', platform: 'qq' }).ok, true)

// ── 任务领取也要核绑定有效性（C1 第 4 条）──────────────────────────────
// 遗留任务在项目归档／绑定解绑之后不能再被领走，与规划/恢复同一口径。
project('proj-claim')
binding({ id: 'bind-claim', projectId: 'proj-claim', sessionRef: 'sess-claim' })
db.run(
  `INSERT INTO digest_jobs (job_id, binding_id, from_seq, to_seq, algorithm_version, status, attempts, created_at, updated_at)
   VALUES ('job-claim', 'bind-claim', 1, 8, ?, 'pending', 0, ?, ?)`,
  [DIGEST_RANGE_VERSION, T1, T1],
)
const claimedWhileActive = claimDigestJob({ db: db as never, now: new Date(T2) })
eq('绑定活动时任务可被领取', claimedWhileActive?.jobId ?? null, 'job-claim')

db.run(`UPDATE digest_jobs SET status = 'pending', claimed_at = NULL WHERE job_id = 'job-claim'`, [])
db.run(`UPDATE project_session_bindings SET unbound_at = ? WHERE binding_id = 'bind-claim'`, [T2])
eq('绑定解绑后遗留任务不可领取', claimDigestJob({ db: db as never, now: new Date(T3) }), null)

db.run(`UPDATE digest_jobs SET status = 'pending', claimed_at = NULL WHERE job_id = 'job-claim'`, [])
db.run(`UPDATE project_session_bindings SET unbound_at = NULL WHERE binding_id = 'bind-claim'`, [])
db.run(`UPDATE projects SET status = 'archived' WHERE project_id = 'proj-claim'`, [])
eq('项目归档后遗留任务不可领取', claimDigestJob({ db: db as never, now: new Date(T3) }), null)

// ── C1 第 1/2 条：时间非法、跨人格项目、规划入口二次校验 ─────────────────
eq('事件时间非法 ISO 一律拒绝（invalid-event-time）', find({ eventAt: 'not-a-time' }), {
  ok: false,
  reason: 'invalid-event-time',
})

// 跨人格项目：库里 FK 已约束「绑定 persona 必须等于项目 persona」，所以只能用
// 临时关闭 FK 的方式造脏数据，验证查询层仍然自己核一次（不靠 FK 兜底）。
db.run(`INSERT INTO persona_config (persona_id, created_at, updated_at) VALUES ('other', ?, ?)`, [T0, T0])
db.run(`PRAGMA foreign_keys = OFF`)
project('proj-foreign', 'active', 'other')
binding({ id: 'bind-foreign', projectId: 'proj-foreign', sessionRef: 'sess-foreign', personaId: 'main' })
db.run(`PRAGMA foreign_keys = ON`)
eq('绑定与项目人格不一致时不命中（查询层自核，不靠 FK）', find({ sessionRef: 'sess-foreign' }), {
  ok: false,
  reason: 'no-binding',
})

// 采集入口：归属只认采集记录自带的值，缺一项就失败关闭。
const fromCapture = planDigestScopeFromCapture
eq(
  '采集缺 persona 时失败关闭',
  fromCapture(db as never, { sessionRef: 'sess-1', personaId: '', platform: 'desktop', eventAt: T2 }),
  { planned: false, reason: 'scope-from-capture-missing' },
)
eq(
  '采集缺 platform 时失败关闭',
  fromCapture(db as never, { sessionRef: 'sess-1', personaId: 'main', platform: undefined, eventAt: T2 }),
  { planned: false, reason: 'scope-from-capture-missing' },
)
eq(
  '采集事件时间非法时失败关闭',
  fromCapture(db as never, { sessionRef: 'sess-1', personaId: 'main', platform: 'desktop', eventAt: 'x' }),
  { planned: false, reason: 'invalid-event-time' },
)
eq(
  '采集命中活动绑定时给出 bindingId',
  fromCapture(db as never, { sessionRef: 'sess-1', personaId: 'main', platform: 'desktop', eventAt: T2 }),
  { planned: true, bindingId: 'bind-1' },
)
// 第 72/8 轮第 2 条：生产 Capture 写的是 `dsh-session`，绑定行写的是 `desktop`；
// 两侧必须归一到同一平台，否则真实采集永远规划不出任务（只在计数侧统一是不够的）。
eq(
  '采集写 dsh-session、绑定写 desktop 时仍能命中（平台归一贯穿 C1）',
  fromCapture(db as never, { sessionRef: 'sess-1', personaId: 'main', platform: 'dsh-session', eventAt: T2 }),
  { planned: true, bindingId: 'bind-1' },
)
eq(
  'QQ 平台不会被归一成桌面，仍隔离',
  fromCapture(db as never, { sessionRef: 'sess-1', personaId: 'main', platform: 'qq', eventAt: T2 }),
  { planned: false, reason: 'no-binding' },
)

// 规划入口的二次校验：声明了别的人格/平台，就不能拿这条 bindingId 建任务。
function jobCount(bindingId: string): number {
  const row = db.get<{ n?: number }>(`SELECT COUNT(*) AS n FROM digest_jobs WHERE binding_id = ?`, [bindingId])
  return Number(row?.n ?? 0)
}
planDigestJob({
  db: db as never,
  bindingId: 'bind-1',
  sessionRef: 'sess-1',
  personaId: 'other',
  platform: 'desktop',
  now: new Date(T2),
})
eq('规划入口拒绝其他人格的 bindingId', jobCount('bind-1'), 0)
planDigestJob({
  db: db as never,
  bindingId: 'bind-1',
  sessionRef: 'sess-1',
  personaId: 'main',
  platform: 'qq',
  now: new Date(T2),
})
eq('规划入口拒绝其他平台的 bindingId', jobCount('bind-1'), 0)
eq(
  '资格复核把平台不符列为 scope-mismatch',
  planEligibleDigestJob({
    db: db as never,
    bindingId: 'bind-1',
    sessionRef: 'sess-1',
    personaId: 'main',
    platform: 'qq',
    now: new Date(T2),
  }).eligibility,
  'scope-mismatch',
)
eq(
  '资格复核把跨人格项目列为 project-persona-mismatch',
  planEligibleDigestJob({
    db: db as never,
    bindingId: 'bind-foreign',
    sessionRef: 'sess-foreign',
    personaId: 'main',
    platform: 'desktop',
    now: new Date(T2),
  }).eligibility,
  'project-persona-mismatch',
)

// 第 66/8 轮第 3 条：重新绑定后的迟到事件，走**生产入口**也不得给 B 建任务。
project('proj-rebind-b', 'active')
binding({ id: 'bind-rebind-b', projectId: 'proj-rebind-b', sessionRef: 'sess-rebind', boundAt: T2 })
eq(
  'A 的迟到事件（早于 B 绑定）经采集入口不命中 B',
  fromCapture(db as never, { sessionRef: 'sess-rebind', personaId: 'main', platform: 'desktop', eventAt: T1 }),
  { planned: false, reason: 'no-binding' },
)
eq('迟到事件没有给 B 建任何任务', jobCount('bind-rebind-b'), 0)
eq(
  'B 自己的事件仍能命中',
  fromCapture(db as never, { sessionRef: 'sess-rebind', personaId: 'main', platform: 'desktop', eventAt: T2 }),
  { planned: true, bindingId: 'bind-rebind-b' },
)

// 第 66/8 轮第 3 条：缺 persona/platform 的规划调用被拒绝，而不是「跳过校验」。
planDigestJob({
  db: db as never,
  bindingId: 'bind-1',
  sessionRef: 'sess-1',
  personaId: '',
  platform: 'desktop',
  now: new Date(T2),
})
eq('规划入口拒绝缺 persona 的调用', jobCount('bind-1'), 0)

// 第 66/8 轮第 3 条：启动恢复不为已解绑 / 已归档项目建任务。
project('proj-resume-gone', 'active')
binding({ id: 'bind-resume-gone', projectId: 'proj-resume-gone', sessionRef: 'sess-resume-gone', boundAt: T0, unboundAt: T1 })
project('proj-resume-archived', 'archived')
binding({ id: 'bind-resume-archived', projectId: 'proj-resume-archived', sessionRef: 'sess-resume-archived', boundAt: T0 })
const resumed = resumeDigestBacklog({ db: db as never, now: new Date(T2) })
eq('启动恢复不为已解绑 / 已归档项目建任务', jobCount('bind-resume-gone') + jobCount('bind-resume-archived'), 0)
eq(
  '启动恢复只扫活动绑定（解绑与归档的不出现在结果里）',
  resumed.results.filter((row) => row.bindingId === 'bind-resume-gone' || row.bindingId === 'bind-resume-archived').length,
  0,
)

// 第 67/8 轮：时间必须带时区、必须日历合法，并且按同一瞬间判定。
project('proj-instant', 'active')
binding({
  id: 'bind-instant',
  projectId: 'proj-instant',
  sessionRef: 'sess-instant',
  boundAt: '2026-11-26T03:00:00.000Z',
})
eq(
  '+08:00 写法与 Z 写法指同一瞬间，判定一致',
  [
    find({ sessionRef: 'sess-instant', eventAt: '2026-11-26T12:00:00+08:00' }).ok,
    find({ sessionRef: 'sess-instant', eventAt: '2026-11-26T04:00:00Z' }).ok,
  ],
  [true, true],
)
eq(
  '早于绑定时刻一小时 → no-binding',
  find({ sessionRef: 'sess-instant', eventAt: '2026-11-26T02:00:00Z' }),
  { ok: false, reason: 'no-binding' },
)
eq(
  '没有时区的本地时间 → invalid-event-time',
  find({ sessionRef: 'sess-instant', eventAt: '2026-11-26T04:00:00' }),
  { ok: false, reason: 'invalid-event-time' },
)
eq(
  '只有日期 → invalid-event-time',
  find({ sessionRef: 'sess-instant', eventAt: '2026-11-26' }),
  { ok: false, reason: 'invalid-event-time' },
)
eq(
  '日历非法的日期 → invalid-event-time（不能被静默滚成 3 月 2 日）',
  find({ sessionRef: 'sess-instant', eventAt: '2026-02-30T00:00:00Z' }),
  { ok: false, reason: 'invalid-event-time' },
)
eq(
  '没给事件时间 → event-time-unknown（不用补采时间兜底）',
  findActiveProjectBinding(db as never, {
    sessionRef: 'sess-instant',
    personaId: 'main',
    platform: 'desktop',
    eventAt: null,
  }),
  { ok: false, reason: 'event-time-unknown' },
)

try {
  opened.close?.()
  rmSync(dir, { recursive: true, force: true })
} catch {
  // Windows 上句柄还没释放时删不掉临时目录，不影响断言结果。
}

console.log(`\n${passed} 通过 / ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)

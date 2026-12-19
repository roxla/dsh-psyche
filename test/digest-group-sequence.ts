// 群摘要消费序号：跨作业的序列用例（评审第 33 轮裁定 B 第 4 条）。
//
// 这一组不接线、不改生产行为，只把「群发言轮怎么拿消费序号」钉成可复现的事实：
//   ① 群轮次没有自带轮号，`from/to_consumption_seq` 必须就是封存时分配的序号；
//   ② 最后一个群轮次是开放轮（同一个人可能继续说），封存它会让之后合法的续接永远
//      落在水位之前，所以只封已闭合的轮次；
//   ③ ABCDABCD 攒到 8 轮时只闭合 7 轮 → 不建作业；再来一条 A 才封 1–8；
//   ④ 第二个作业从 9 起，两个作业的来源集合**无交集**且**恰好覆盖**全部可封素材。
//
// 为什么不能只断言「第二个作业的 from > 第一个的 to」：跳号、漏轮、同一轮被封两次
// 都满足那个不等式。来源集合才是判据。
//
// 跑法：node test/digest-group-sequence.ts（需要先 npm run build）
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDatabase } from '../packages/core/dist/adapter.js'
import { Core } from '../packages/core/dist/store.js'
import { claimDigestJob, completeDigestJob, planDigestJob } from '../packages/core/dist/session-digest.js'

let passed = 0
let failed = 0
function eq<T>(actual: T, expected: T, label: string): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    passed += 1
    console.log('  ok ' + label)
  } else {
    failed += 1
    console.error('  FAIL ' + label, { actual, expected })
  }
}
function ok(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log('  ok ' + label)
  } else {
    failed += 1
    console.error('  FAIL ' + label, detail)
  }
}

const quiet = { info() {}, debug() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-group-sequence-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
const core = new Core({ db, config: {}, logger: quiet, dataDir: dir })

const HOLE = '43001'
const ACCOUNT = '99999'
const SESSION = `qq-group-${ACCOUNT}-${HOLE}`
const BINDING = 'bind_grp_seq'
const PROJECT = 'prj_grp_seq'
const T0 = Date.parse('2026-12-01T06:00:00.000Z')
const WINDOW_FROM = '2026-12-01T05:00:00.000Z'

console.log('[digest-group-sequence] 跨作业消费序号')
ok('测试用 Core 已建立', core !== undefined)

let tick = 0
/** 一个发言人发一条消息。同一个人连续发言会续接同一轮（store 的群轮次规则）。 */
async function speak(messageId: string, speaker: string, text: string): Promise<string> {
  tick += 1
  const at = new Date(T0 + tick * 1000).toISOString()
  const written = await core.ingestGroupMessage({
    externalRoomId: HOLE,
    stableUserId: speaker,
    messageId,
    selfId: ACCOUNT,
    mentions: [ACCOUNT],
    text,
    captureMode: 'mentioned_only',
    at,
    eventAt: at,
  })
  return String(written.sourceId)
}

const plan = () =>
  planDigestJob({
    db,
    bindingId: BINDING,
    sessionRef: SESSION,
    personaId: 'main',
    platform: 'qq',
    now: new Date(T0 + 600_000),
  })

const jobCount = (): number => Number(db.get(`SELECT COUNT(*) AS n FROM digest_jobs`).n ?? 0)
const seqCount = (): number => Number(db.get(`SELECT COUNT(*) AS n FROM digest_turn_seq`).n ?? 0)
const jobRanges = () => db.all(`SELECT from_consumption_seq AS f, to_consumption_seq AS t FROM digest_jobs ORDER BY from_consumption_seq`)
const jobSourceIds = (jobId: string): string[] =>
  db
    .all(`SELECT source_id AS s FROM digest_job_inputs WHERE job_id = ? ORDER BY ordinal`, [jobId])
    .map((row: { s: string }) => String(row.s))
const jobIds = (): string[] =>
  db.all(`SELECT job_id AS j FROM digest_jobs ORDER BY from_consumption_seq`).map((row: { j: string }) => String(row.j))
const turnSeqMap = (): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const row of db.all(`SELECT turn_id AS t, consumption_seq AS s FROM digest_turn_seq ORDER BY consumption_seq`)) {
    out[String(row.t)] = Number(row.s)
  }
  return out
}

// 项目 + 绑定：窗口必须早于所有素材。
db.run(
  `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
   VALUES (?, 'main', '群序列', 'active', ?, ?)`,
  [PROJECT, WINDOW_FROM, WINDOW_FROM],
)
db.run(
  `INSERT INTO project_session_bindings (
     binding_id, project_id, persona_id, platform, session_ref, grant_generation,
     committed_to_seq, bound_at, unbound_at
   ) VALUES (?, ?, 'main', 'qq', ?, 'gen-1', 0, ?, NULL)`,
  [BINDING, PROJECT, SESSION, WINDOW_FROM],
)

// ── ① ABCDABCD：8 轮，最后一条 D 是开放轮 → 只闭合 7 轮，不够阈值
const A = '33101'
const B = '33102'
const C = '33103'
const D = '33104'
const sources: string[] = []
sources.push(await speak('seq-01', A, 'T1-A'))
sources.push(await speak('seq-02', B, 'T2-B'))
sources.push(await speak('seq-03', C, 'T3-C'))
sources.push(await speak('seq-04', D, 'T4-D'))
sources.push(await speak('seq-05', A, 'T5-A'))
sources.push(await speak('seq-06', B, 'T6-B'))
sources.push(await speak('seq-07', C, 'T7-C'))
sources.push(await speak('seq-08', D, 'T8-D'))

const firstPlan = plan()
eq(firstPlan.status, 'below-threshold', 'S1 8 轮群发言里只有 7 轮闭合 → 不建作业')
eq(firstPlan.pendingTurns, 7, 'S2 待摘要轮数 = 闭合轮数 7（开放轮不算）')
eq(Number(firstPlan.diagnostics?.effectiveTurns ?? 0), 7, 'S3 有效轮也只数闭合的 7 轮')
eq(Number(firstPlan.diagnostics?.excluded?.openTurn ?? 0), 1, 'S4 开放轮单独记进 excluded.openTurn')
eq(jobCount(), 0, 'S5 没有作业')
eq(seqCount(), 0, 'S6 没封存就不分配消费序号')

// ── ② 补一条 A：第 8 轮（D）随之闭合，够 8 轮 → 封存 1–8
sources.push(await speak('seq-09', A, 'T9-A'))
const secondPlan = plan()
eq(secondPlan.status, 'ready', 'S7 第 9 条 A 让第 8 轮闭合，攒够 8 轮 → 建作业')
ok('S8 第一次作业拿到 job', secondPlan.job !== null, secondPlan.status)
eq(jobRanges(), [{ f: 1, t: 8 }], 'S9 第一次作业的 from/to_consumption_seq 是 1..8（不是 NaN）')
eq(seqCount(), 8, 'S10 封存同时给 8 个轮次分配了消费序号')
const firstJobId = jobIds()[0] as string
const firstSources = jobSourceIds(firstJobId)
eq(firstSources, sources.slice(0, 8), 'S11 第一次作业的素材 = 前 8 轮，按落库顺序')
ok('S12 开放轮（第 9 轮 A）没有被封进第一次作业', !firstSources.includes(sources[8] as string))
const mappingAfterFirst = turnSeqMap()
eq(new Set(Object.values(mappingAfterFirst)).size, 8, 'S13 8 个轮次拿到 8 个互不相同的序号')

// ── ③ 作业未完时反复规划：不得重编号、不得重新封存
plan()
plan()
eq(jobCount(), 1, 'S14 作业未完成时重复规划不新增作业')
eq(turnSeqMap(), mappingAfterFirst, 'S15 重复规划不改写已分配的序号映射')
eq(
  Number(db.get(`SELECT input_count AS n FROM digest_jobs WHERE job_id = ?`, [firstJobId]).n),
  8,
  'S16 重复规划不改动第一次作业的封存集合',
)

// ── ④ 完成第一次作业：水位 8；第 9 轮仍开放，还不能建第二个
const claim = claimDigestJob({ db, now: new Date(T0 + 1_200_000) })
ok('S17 领到第一次作业', claim !== null && claim.jobId === firstJobId, claim?.jobId)
completeDigestJob({
  db,
  jobId: firstJobId,
  attempts: Number(claim?.attempts ?? 1),
  bodyJson: JSON.stringify({ summary: '第 1 到 8 轮' }),
  sourceIds: [],
  now: new Date(T0 + 1_200_000),
})
const bindingAfterFirst = db.get(`SELECT committed_consumption_seq AS w FROM project_session_bindings WHERE binding_id = ?`, [BINDING])
eq(Number(bindingAfterFirst.w), 8, 'S18 第一次作业完成后水位推进到 8')
eq(jobCount(), 1, 'S19 第 9 轮还是开放轮，续排不会提前建第二个作业')
eq(seqCount(), 8, 'S20 开放轮没有因为续排被编号')

// ── ④b 同一轮的「连续续发」：水位推进后 A 又说一句，仍属第 9 轮（当时还是开放轮）。
// 这一条防的是「续发被当成新轮另编号」或「续发让开放轮提前封存」。
sources.push(await speak('seq-09b', A, 'T9b-A'))
const turnOfFirstA = String(db.get(`SELECT turn_id AS t FROM sources WHERE source_id = ?`, [sources[8]]).t)
const turnOfContinuedA = String(db.get(`SELECT turn_id AS t FROM sources WHERE source_id = ?`, [sources[9]]).t)
eq(turnOfContinuedA, turnOfFirstA, 'S20b 续发与首发同属第 9 轮（同一 turn_id）')
eq(seqCount(), 8, 'S20c 续发没有让开放轮提前拿到消费序号')

// ── ⑤ 续发：A 之后换人，把 9..16 攒齐（16 是新的开放轮）
sources.push(await speak('seq-10', B, 'T10-B'))
sources.push(await speak('seq-11', C, 'T11-C'))
sources.push(await speak('seq-12', D, 'T12-D'))
sources.push(await speak('seq-13', A, 'T13-A'))
sources.push(await speak('seq-14', B, 'T14-B'))
sources.push(await speak('seq-15', C, 'T15-C'))
sources.push(await speak('seq-16', D, 'T16-D'))
const beforeLast = plan()
eq(beforeLast.status, 'below-threshold', 'S21 9..15 只有 7 轮闭合 → 仍不建作业')
eq(jobCount(), 1, 'S22 第二个作业还没建')
sources.push(await speak('seq-17', A, 'T17-A'))
const thirdPlan = plan()
eq(thirdPlan.status, 'ready', 'S23 第 17 条 A 让第 16 轮闭合，攒够 8 轮 → 建第二个作业')
eq(jobRanges(), [{ f: 1, t: 8 }, { f: 9, t: 16 }], 'S24 第二次作业从 9 起，到 16 止')
const secondJobId = jobIds()[1] as string
const secondSources = jobSourceIds(secondJobId)
eq(secondSources, sources.slice(8, 17), 'S25 第二次作业的素材 = 第 9..16 轮，按落库顺序（第 9 轮含续发）')
eq(secondSources.length, 9, 'S25b 第二作业 9 条来源：第 9 轮的两条续发都在里面')
const seqOfFirstA = Number(
  db.get(`SELECT consumption_seq AS s FROM digest_turn_seq WHERE binding_id = ? AND turn_id = ?`, [BINDING, turnOfFirstA]).s,
)
eq(seqOfFirstA, 9, 'S25c 第 9 轮（含续发）的消费序号仍是 9')

// ── ⑥ 验收判据是来源集合：无交集、恰好覆盖、跨作业各出现一次
const overlap = firstSources.filter((sourceId) => secondSources.includes(sourceId))
eq(overlap, [], 'S26 两个作业的来源集合无交集')
const union = [...firstSources, ...secondSources].sort()
const sealable = [...sources.slice(0, 17)].sort()
eq(union, sealable, 'S27 两个作业的来源恰好覆盖全部可封素材（17 条）')
eq(new Set(union).size, union.length, 'S28 没有任何来源被封两次')
ok(
  'S29 A 的三条来源（第 1 轮一条、第 9 轮两条）各出现一次',
  firstSources.filter((s) => s === sources[0]).length === 1 &&
    secondSources.filter((s) => s === sources[8]).length === 1 &&
    secondSources.filter((s) => s === sources[9]).length === 1,
)
ok('S30 最新的开放轮（第 17 轮）没有被封', !firstSources.includes(sources[17] as string) && !secondSources.includes(sources[17] as string))

// ── ⑦ 序号映射与作业区间对得上
const finalMapping = turnSeqMap()
eq(new Set(Object.values(finalMapping)).size, 16, 'S31 16 个闭合轮次拿到 16 个互不相同的消费序号')
eq(
  Object.values(finalMapping).sort((l, r) => l - r),
  Array.from({ length: 16 }, (_, index) => index + 1),
  'S32 消费序号是连续的 1..16（没有跳号或回填）',
)

// ── ⑧ 重复规划仍然幂等
plan()
plan()
eq(jobCount(), 2, 'S33 重复规划不新增作业')
eq(turnSeqMap(), finalMapping, 'S34 重复规划不改写序号映射')

db.close?.()
rmSync(dir, { recursive: true, force: true })
console.log(`\n[digest-group-sequence] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

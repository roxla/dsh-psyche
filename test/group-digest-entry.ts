// C2-2D 第 5 片：群摘要生产规划入口。
//
// 三段：
//   ① 纯判定闸门：顺序与失败关闭（重放 → 未留存 → 无账号 → 来源不符 → 撤权 → 无路由）；
//   ② 来源归属回读：`session_ref` 里的账号与群号必须与入站一致；
//   ③ 真实采集入口用例（评审第 37 轮第 3 条）：8 个闭合轮 + 无路由 → 不建作业、不分配
//      消费序号；恢复路由后一条合格消息 → 只建一个作业，封的是此前未消费的闭合轮；
//      重放不产生增量。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDatabase } from '../packages/core/dist/adapter.js'
import { Core } from '../packages/core/dist/store.js'
import { planDigestJob } from '../packages/core/dist/session-digest.js'
import {
  decideGroupDigestEntry,
  groupResumeScopeAllows,
  readRetainedGroupSourceFacts,
  runGroupDigestEntry,
} from '../dist/lib/group-digest-entry.js'
import { resumeDigestOnStartup } from '../dist/lib/digest-resume.js'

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

const ACCOUNT = '99999'
const GROUP = '43001'
const SESSION = `qq-group-${ACCOUNT}-${GROUP}`
const FACTS = { sessionRef: SESSION, account: ACCOUNT, groupId: GROUP }

console.log('[group-digest-entry] 群摘要规划入口闸门')

// ── ① 纯判定 ──────────────────────────────────────────────────────────────
function base(overrides: Record<string, unknown> = {}) {
  return {
    replayed: false,
    sourceId: 'src_1',
    selfId: ACCOUNT,
    groupId: GROUP,
    eventAt: '2026-12-01T06:00:00.000Z',
    groupAllowed: true,
    routeAvailable: () => true,
    sourceFacts: FACTS,
    ...overrides,
  } as Parameters<typeof decideGroupDigestEntry>[0]
}

eq(decideGroupDigestEntry(base()), { plan: true, sessionRef: SESSION, eventAt: '2026-12-01T06:00:00.000Z' }, 'A1 四道闸全过才规划')
eq(decideGroupDigestEntry(base({ eventAt: null })), { plan: true, sessionRef: SESSION, eventAt: null }, 'A2 缺事件时间也交给规划器失败关闭')
eq(decideGroupDigestEntry(base({ eventAt: '  ' })), { plan: true, sessionRef: SESSION, eventAt: null }, 'A3 空白事件时间归一为 null')
eq(
  decideGroupDigestEntry(base({ eventAt: ' 2026-12-01T06:00:00.000Z ' })),
  { plan: true, sessionRef: SESSION, eventAt: '2026-12-01T06:00:00.000Z' },
  'A4 事件时间首尾空白被裁掉',
)

eq(decideGroupDigestEntry(base({ replayed: true })), { plan: false, reason: 'replayed' }, 'B1 重放直接短路')
eq(
  decideGroupDigestEntry(base({ replayed: true, groupAllowed: false, routeAvailable: () => false })),
  { plan: false, reason: 'replayed' },
  'B2 重放排第一：撤权/无路由都不影响原因码',
)
eq(
  decideGroupDigestEntry(base({ replayed: true, selfId: '', sourceId: null, sourceFacts: null })),
  { plan: false, reason: 'replayed' },
  'B3 重放排第一：缺账号/未留存/来源不符也不改变原因码',
)

eq(decideGroupDigestEntry(base({ sourceId: null })), { plan: false, reason: 'not-retained' }, 'C1 未留存不规划')
eq(decideGroupDigestEntry(base({ sourceId: '   ' })), { plan: false, reason: 'not-retained' }, 'C2 空白 sourceId 按未留存处理')
eq(
  decideGroupDigestEntry(base({ sourceId: null, selfId: '', groupAllowed: false })),
  { plan: false, reason: 'not-retained' },
  'C3 未留存优先于缺账号与撤权',
)

eq(decideGroupDigestEntry(base({ selfId: '' })), { plan: false, reason: 'no-account' }, 'D1 空账号不规划')
eq(decideGroupDigestEntry(base({ selfId: '   ' })), { plan: false, reason: 'no-account' }, 'D2 空白账号不规划')
eq(decideGroupDigestEntry(base({ selfId: null })), { plan: false, reason: 'no-account' }, 'D3 null 账号不规划')
eq(decideGroupDigestEntry(base({ selfId: undefined })), { plan: false, reason: 'no-account' }, 'D4 undefined 账号不规划')
eq(
  decideGroupDigestEntry(base({ selfId: '', groupAllowed: false, routeAvailable: () => false })),
  { plan: false, reason: 'no-account' },
  'D5 缺账号优先于撤权与路由',
)

eq(decideGroupDigestEntry(base({ sourceFacts: null })), { plan: false, reason: 'source-mismatch' }, 'E1 读不出来源归属 → 来源不符')
eq(
  decideGroupDigestEntry(base({ sourceFacts: { ...FACTS, account: '88888' } })),
  { plan: false, reason: 'source-mismatch' },
  'E2 来源里的账号与当前可信账号不一致 → 来源不符',
)
eq(
  decideGroupDigestEntry(base({ sourceFacts: { ...FACTS, groupId: '49999' } })),
  { plan: false, reason: 'source-mismatch' },
  'E3 来源里的群号与入站群号不一致 → 来源不符',
)
eq(
  decideGroupDigestEntry(base({ sourceFacts: { ...FACTS, sessionRef: `qq-group-${ACCOUNT}-49999` } })),
  { plan: false, reason: 'source-mismatch' },
  'E4 来源会话 id 与入站推出的会话 id 不一致 → 来源不符',
)
eq(
  decideGroupDigestEntry(base({ sourceFacts: null, groupAllowed: false, routeAvailable: () => false })),
  { plan: false, reason: 'source-mismatch' },
  'E5 来源不符优先于撤权与路由',
)

eq(decideGroupDigestEntry(base({ groupAllowed: false })), { plan: false, reason: 'group-not-allowed' }, 'F1 群被撤权不规划')
eq(
  decideGroupDigestEntry(base({ groupAllowed: false, routeAvailable: () => false })),
  { plan: false, reason: 'group-not-allowed' },
  'F2 撤权排在路由前：原因码必须是撤权',
)
let routeProbed = 0
decideGroupDigestEntry(
  base({ groupAllowed: false, routeAvailable: () => { routeProbed += 1; return false } }),
)
eq(routeProbed, 0, 'F3 撤权后不再探测路由（不制造误导日志）')

eq(decideGroupDigestEntry(base({ routeAvailable: () => false })), { plan: false, reason: 'no-route' }, 'G1 无路由不规划')
eq(
  decideGroupDigestEntry(base({ routeAvailable: () => { throw new Error('agent-gone') } })),
  { plan: false, reason: 'no-route' },
  'G2 路由探测抛错按不可用处理（失败关闭）',
)
let probedSession = ''
decideGroupDigestEntry(base({ routeAvailable: (sessionRef: string) => { probedSession = sessionRef; return true } }))
eq(probedSession, SESSION, 'G3 路由探测拿到的是账号化 session_ref')
eq(
  decideGroupDigestEntry(base({ routeAvailable: () => 'true' as unknown as boolean })),
  { plan: false, reason: 'no-route' },
  'G4 非 true 的返回值不当作有路由',
)

// ── ② 来源归属回读 + ③ 真实采集入口 ────────────────────────────────────────
const quiet = { info() {}, debug() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-group-digest-entry-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
const core = new Core({ db, config: {}, logger: quiet, dataDir: dir })

const T0 = '2026-12-01T06:00:00.000Z'
const ts = (n: number) => new Date(Date.parse(T0) + n * 60_000).toISOString()
const SPEAKERS = ['43101', '43102', '43103', '43104']
let tick = 0
const speak = async (messageId: string, speaker: string, text: string) => {
  tick += 1
  return core.ingestGroupMessage({
    externalRoomId: GROUP,
    stableUserId: speaker,
    messageId,
    selfId: ACCOUNT,
    mentions: [ACCOUNT],
    text,
    captureMode: 'mentioned_only',
    at: ts(tick),
    eventAt: ts(tick),
  })
}

// H：归属回读
const first = await speak('entry-01', SPEAKERS[0], 'H-A')
eq(readRetainedGroupSourceFacts(db, String(first.sourceId)), FACTS, 'H1 回读来源归属：账号与群号来自落库的会话 id')
eq(readRetainedGroupSourceFacts(db, 'src_missing'), null, 'H2 来源不存在 → null')
db.run(
  `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, captured_at, created_at, metadata)
   VALUES ('src_legacy_shape', 'main', 'qq', 'group', 'qq-group-43001', 'user', 'message', 'x', ?, ?, '{}')`,
  [T0, T0],
)
eq(readRetainedGroupSourceFacts(db, 'src_legacy_shape'), null, 'H3 旧形态会话（无账号段）读不出归属 → null')

// 绑定（生产规划器的有效绑定）
db.run(
  `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
   VALUES ('prj_entry', 'main', '群入口', 'active', ?, ?)`,
  [T0, T0],
)
db.run(
  `INSERT INTO project_session_bindings (
     binding_id, project_id, persona_id, platform, session_ref, grant_generation,
     committed_to_seq, bound_at, unbound_at
   ) VALUES ('bind_entry', 'prj_entry', 'main', 'qq', ?, 'gen-1', 0, ?, NULL)`,
  [SESSION, T0],
)

const jobCount = () => Number(db.get(`SELECT COUNT(*) AS n FROM digest_jobs`).n)
const seqCount = () => Number(db.get(`SELECT COUNT(*) AS n FROM digest_turn_seq`).n)
const jobRange = () =>
  db.get(`SELECT from_consumption_seq AS f, to_consumption_seq AS t, input_count AS n FROM digest_jobs`) as
    | { f: number; t: number; n: number }
    | undefined

let routeReady = false
const planCalls: Array<{ sessionRef: string; eventAt: string | null }> = []
const runtime = {
  db,
  routeAvailable: () => routeReady,
  plan: (sessionRef: string, eventAt: string | null) => {
    planCalls.push({ sessionRef, eventAt })
    // 这里复刻生产的「作用域解析 → 规划器」：绑定按会话 id 取，作用域不缺参。
    const binding = db.get<{ binding_id: string }>(
      `SELECT binding_id FROM project_session_bindings WHERE session_ref = ? AND unbound_at IS NULL`,
      [sessionRef],
    )
    if (binding === undefined) return
    planDigestJob({
      db,
      bindingId: binding.binding_id,
      sessionRef,
      personaId: 'main',
      platform: 'qq',
      now: new Date(ts(tick + 30)),
    })
  },
  log: null,
}

const entryOf = (result: { replayed: boolean; sourceId: string | null }, eventAt: string | null) => ({
  replayed: result.replayed,
  sourceId: result.sourceId,
  selfId: ACCOUNT,
  // 注意：`result.roomId` 是内部 room id，不是群号；生产调用方传的是入站群号。
  groupId: GROUP,
  eventAt,
  groupAllowed: true,
  routeAvailable: () => routeReady,
})

// 先凑 8 个闭合轮 + 1 个开放轮：首轮同一人连说两句（2 条来源），换人开新轮；
// 再补一条同人续发把第 9 轮打开、但没人接话，所以它是开放轮（1 条来源）。
for (let i = 0; i < 8; i += 1) await speak(`entry-${String(i + 2).padStart(2, '0')}`, SPEAKERS[i % 4], `t${i}`)
await speak('entry-open', SPEAKERS[0], 't-open')
eq(
  Number(db.get(`SELECT COUNT(*) AS n FROM sources WHERE session_ref = ?`, [SESSION]).n),
  10,
  'I1 已留存 10 条群来源（8 个闭合轮共 9 条 + 1 个开放轮 1 条）',
)

// 无路由：入口直接跳过，不建作业、不分配序号
const blocked = runGroupDigestEntry(entryOf({ replayed: false, sourceId: String(first.sourceId), roomId: GROUP }, T0), runtime)
eq(blocked, { plan: false, reason: 'no-route' }, 'I2 无路由时入口跳过')
eq(planCalls.length, 0, 'I3 无路由时根本没有调用规划器')
eq(jobCount(), 0, 'I4 无路由时不建作业')
eq(seqCount(), 0, 'I5 无路由时不分配消费序号')

// 恢复路由：再来一条合格消息（同一开放轮续发）→ 只建一个作业，封 1..8
routeReady = true
const resumed = await speak('entry-10', SPEAKERS[0], 't-open-continued')
const allowed = runGroupDigestEntry(entryOf(resumed, ts(tick)), runtime)
eq(allowed, { plan: true, sessionRef: SESSION, eventAt: ts(tick) }, 'I6 有路由时入口放行')
eq(planCalls.length, 1, 'I7 只调用一次规划器')
eq(jobCount(), 1, 'I8 只建一个作业')
// 封存的是 8 个闭合轮：第 1 轮同一人连说两句（2 条）+ 第 2..8 轮各 1 条 = 9 条来源。
eq(jobRange(), { f: 1, t: 8, n: 9 }, 'I9 作业封存的是此前未消费的 8 个闭合轮（9 条来源）')
eq(seqCount(), 8, 'I10 恰好分配 8 个消费序号（按轮，不按来源）')
eq(Number(db.get(`SELECT COUNT(*) AS n FROM digest_job_inputs`).n), 9, 'I11 封存输入 9 条')
eq(
  Number(db.get(`SELECT COUNT(*) AS n FROM sources WHERE session_ref = ?`, [SESSION]).n),
  11,
  'I12 开放轮的续发落库后共 11 条来源',
)
eq(
  Number(
    db.get(
      `SELECT COUNT(*) AS n FROM sources s
        WHERE s.session_ref = ?
          AND s.source_id NOT IN (SELECT source_id FROM digest_job_inputs)`,
      [SESSION],
    ).n,
  ),
  2,
  'I13 未封存的正好是开放轮的 2 条来源',
)
eq(
  Number(
    db.get(
      `SELECT COUNT(*) AS n FROM digest_job_inputs i
         JOIN sources s ON s.source_id = i.source_id
        WHERE s.session_ref = ? AND s.turn_id = (
          SELECT s2.turn_id FROM sources s2 WHERE s2.session_ref = ?
           ORDER BY s2.rowid DESC LIMIT 1
        )`,
      [SESSION, SESSION],
    ).n,
  ),
  0,
  'I14 开放轮的 2 条来源一条都没被封存',
)

// 重放同一条：入口跳过，不产生增量
const replayed = runGroupDigestEntry(
  { ...entryOf(resumed, ts(tick)), replayed: true },
  runtime,
)
eq(replayed, { plan: false, reason: 'replayed' }, 'I15 重放时入口跳过')
eq(jobCount(), 1, 'I16 重放不新增作业')
eq(seqCount(), 8, 'I17 重放不新增消费序号')
eq(planCalls.length, 1, 'I18 重放不调用规划器')

// 规划器抛错：入口吞掉，不把异常抛给采集
const throwing = {
  ...runtime,
  plan: () => {
    throw new Error('planner-boom')
  },
  log: { info() {}, warn: (line: string) => { warnings.push(line) } },
}
const warnings: string[] = []
routeReady = true
const afterThrow = await speak('entry-11', SPEAKERS[1], 't-after-throw')
const survived = runGroupDigestEntry(entryOf(afterThrow, ts(tick)), throwing)
eq(survived.plan, true, 'I19 规划抛错时入口仍返回「本应规划」')
eq(
  warnings.length === 1 && warnings[0].includes('planner-boom'),
  true,
  'I20 规划抛错只记一条 warn，不向调用方抛',
)

// ── ④ 启动恢复也要过同一组条件（评审第 37 轮第 2 条）────────────────────────
// 为什么单独测：`resumeDigestBacklog` 会遍历所有活动绑定自己建作业，是「不经过
// 采集入口」的第二条新建筑路径；群会话没有活 Agent 时它同样读不到路由。
const RESUME_SPEAKERS = ['44101', '44102', '44103', '44104']
const RESUME_GROUP = '44001'
const RESUME_SESSION = `qq-group-${ACCOUNT}-${RESUME_GROUP}`

async function seedResumeDb(prefix: string) {
  const resumeDir = mkdtempSync(join(tmpdir(), `psyche-group-entry-${prefix}-`))
  const opened = await openDatabase({ file: join(resumeDir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
  const resumeCore = new Core({ db: opened.db, config: {}, logger: quiet, dataDir: resumeDir })
  for (let i = 0; i < 9; i += 1) {
    const at = ts(i)
    await resumeCore.ingestGroupMessage({
      externalRoomId: RESUME_GROUP,
      stableUserId: RESUME_SPEAKERS[i % 4],
      messageId: `${prefix}-${i}`,
      selfId: ACCOUNT,
      mentions: [ACCOUNT],
      text: `r${i}`,
      captureMode: 'mentioned_only',
      at,
      eventAt: at,
    })
  }
  opened.db.run(
    `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
     VALUES ('prj_resume', 'main', '群恢复', 'active', ?, ?)`,
    [T0, T0],
  )
  opened.db.run(
    `INSERT INTO project_session_bindings (
       binding_id, project_id, persona_id, platform, session_ref, grant_generation,
       committed_to_seq, bound_at, unbound_at
     ) VALUES ('bind_resume', 'prj_resume', 'main', 'qq', ?, 'gen-1', 0, ?, NULL)`,
    [RESUME_SESSION, T0],
  )
  return opened
}

const resumeBlocked = await seedResumeDb('blocked')
const blockedResume = resumeDigestOnStartup({
  db: resumeBlocked.db as never,
  now: new Date(T0),
  log: null,
  allowBinding: () => false,
})
eq(blockedResume?.planned ?? -1, 0, 'J1 启动恢复被入口条件拦下时不建作业')
eq(blockedResume?.skippedByScope ?? -1, 1, 'J2 跳过计数单独记出来（不是静默丢弃）')
eq(Number(resumeBlocked.db.get(`SELECT COUNT(*) AS n FROM digest_jobs`).n), 0, 'J3 被拦下时确实没有作业')

const resumeAllowed = await seedResumeDb('allowed')
const allowedResume = resumeDigestOnStartup({
  db: resumeAllowed.db as never,
  now: new Date(T0),
  log: null,
  allowBinding: (binding) => binding.sessionRef === RESUME_SESSION,
})
eq(allowedResume?.planned ?? -1, 1, 'J4 条件满足时启动恢复照常补出作业')
eq(
  resumeAllowed.db.get(`SELECT from_consumption_seq AS f, to_consumption_seq AS t FROM digest_jobs`) as unknown,
  { f: 1, t: 8 },
  'J5 恢复补出的仍是此前的 8 个闭合轮',
)

const resumeThrows = await seedResumeDb('throws')
const throwingResume = resumeDigestOnStartup({
  db: resumeThrows.db as never,
  now: new Date(T0),
  log: null,
  allowBinding: () => {
    throw new Error('gate-boom')
  },
})
eq(throwingResume?.planned ?? -1, 0, 'J6 闸门抛错按不允许处理，不建作业')
eq(Number(resumeThrows.db.get(`SELECT COUNT(*) AS n FROM digest_jobs`).n), 0, 'J7 抛错时也没有作业')

// ── ⑤ 启动恢复的账号归属（评审第 38 轮第 1 条）──────────────────────────────
// 反例：甲建的绑定、进程后来换上乙的登录态；乙也允许同一个群。只看群白名单会把甲
// 的绑定当成可恢复，于是借乙的登录态替甲封存作业。
const scopeAllows = (input: { sessionRef: string; currentAccount: string; group?: boolean; route?: boolean }) =>
  groupResumeScopeAllows({
    sessionRef: input.sessionRef,
    currentAccount: input.currentAccount,
    groupAllowed: () => input.group ?? true,
    routeAvailable: () => input.route ?? true,
  })

eq(scopeAllows({ sessionRef: RESUME_SESSION, currentAccount: ACCOUNT }), true, 'J8 账号一致 + 白名单 + 路由 → 放行')
eq(
  scopeAllows({ sessionRef: `qq-group-11111-${RESUME_GROUP}`, currentAccount: ACCOUNT }),
  false,
  'J9 绑定属于甲（11111）、当前登录乙（99999）时跳过',
)
eq(scopeAllows({ sessionRef: RESUME_SESSION, currentAccount: '' }), false, 'J10 当前账号未知时跳过')
eq(scopeAllows({ sessionRef: RESUME_SESSION, currentAccount: '   '}), false, 'J11 当前账号是空白时跳过')
eq(
  scopeAllows({ sessionRef: `qq-group-${RESUME_GROUP}`, currentAccount: ACCOUNT }),
  false,
  'J12 旧形态绑定（无账号段）跳过',
)
eq(scopeAllows({ sessionRef: RESUME_SESSION, currentAccount: ACCOUNT, group: false }), false, 'J13 群已撤权时跳过')
eq(scopeAllows({ sessionRef: RESUME_SESSION, currentAccount: ACCOUNT, route: false }), false, 'J14 无路由时跳过')
eq(scopeAllows({ sessionRef: 'qq-private-99999-33001', currentAccount: '' }), true, 'J15 私聊绑定不受这条闸影响')
eq(
  groupResumeScopeAllows({
    sessionRef: RESUME_SESSION,
    currentAccount: ACCOUNT,
    groupAllowed: () => {
      throw new Error('allow-boom')
    },
    routeAvailable: () => true,
  }),
  false,
  'J16 白名单判定抛错按不允许处理',
)
eq(
  groupResumeScopeAllows({
    sessionRef: RESUME_SESSION,
    currentAccount: ACCOUNT,
    groupAllowed: () => true,
    routeAvailable: () => {
      throw new Error('route-boom')
    },
  }),
  false,
  'J17 路由判定抛错按不允许处理',
)

console.log(`[group-digest-entry] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

/**
 * QQ 记忆读隔离：同一私聊对端 / 同一个群，两个登录账号不能互读（评审第 45 轮）。
 *
 * 缺陷：记忆按 Contact/Room 存，但 Contact/Room 不区分「本机登录的是哪个机器人账号」。
 * 甲、乙两个账号面对同一个对端（同一个 contactId）或同一个群（同一个 roomId）时，
 * 只按 contact/room 过滤会让 `psyche_fetch`（以及 recall）读到另一侧的记忆。
 *
 * 这里用临时库 + 虚构账号验证：
 * 1. 甲、乙各自在同一私聊对端、同一群里写入带唯一标记的记忆；
 * 2. 以甲的会话身份 recall/fetch：只读得到甲侧；乙的 id 一律 missing；
 * 3. 反过来以乙的会话身份：只读得到乙侧；
 * 4. 正向：同账号同对象仍能 recall/fetch（不是靠「全部拒读」蒙混）；
 * 5. 写入侧：QQ 表面 remember 的来源由宿主补、私聊 Subject 强制当前联系人。
 *
 * 跑法：node test/qq-memory-isolation.ts（需先 npm run build；不碰真实库、不发消息）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, migrate } from '../dist/lib/adapter.js'
import { Core } from '../dist/lib/store.js'
import type { RecallScope } from '../dist/lib/store.js'
import { buildTools } from '../dist/lib/tools.js'
import { qqSessionIdFor } from '../dist/lib/qq-bridge.js'

let passed = 0
let failed = 0
function eq(actual: unknown, expected: unknown, label: string): void {
  try {
    assert.deepEqual(actual, expected)
    passed += 1
    console.log(`ok ${label}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${label}: ${String((error as Error).message).slice(0, 240)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-memory-isolation-'))
const log = { info() {}, debug() {}, warn() {}, error() {} }
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: log })
const db = opened.db
migrate(db, log)
const core = new Core({ db, config: {}, logger: log, dataDir: dir })
const now = '2026-12-03T00:00:00.000Z'

// 两个虚构登录账号；对端与群在两边完全相同（这才是隔离缺陷的触发条件）。
const ACCOUNT_A = '3320171744'
const ACCOUNT_B = '695115698'
const PEER = '7000001'
const GROUP = '473972987'
const CONTACT_ID = 'ct_iso_peer'
const ROOM_ID = 'rm_iso_group'
const PRIV_A = `qq-private-${ACCOUNT_A}-${PEER}`
const PRIV_B = `qq-private-${ACCOUNT_B}-${PEER}`
const GROUP_A = `qq-group-${ACCOUNT_A}-${GROUP}`
const GROUP_B = `qq-group-${ACCOUNT_B}-${GROUP}`

db.run(
  `INSERT INTO contacts (contact_id, persona_id, platform, stable_user_id, display_name, created_at, updated_at)
   VALUES (?, 'main', 'qq', ?, '同一对端', ?, ?)`,
  [CONTACT_ID, PEER, now, now],
)
db.run(
  `INSERT INTO rooms (room_id, persona_id, platform, channel, external_room_id, title, capture_mode, active, created_at, updated_at)
   VALUES (?, 'main', 'qq', 'group', ?, '同一个群', 'mentioned_only', 1, ?, ?)`,
  [ROOM_ID, GROUP, now, now],
)

let seq = 0
function insertSource({ channel, sessionRef, text }) {
  seq += 1
  const sourceId = `src_iso_${seq}`
  db.run(
    `INSERT INTO sources (source_id, persona_id, kind, platform, channel, session_ref, sender_contact_id, room_id, text, captured_at, created_at, origin, metadata)
     VALUES (?, 'main', 'message', 'qq', ?, ?, ?, ?, ?, ?, ?, 'user', '{}')`,
    [sourceId, channel, sessionRef, CONTACT_ID, channel === 'group' ? ROOM_ID : null, text, now, now],
  )
  return sourceId
}

const srcPrivA = insertSource({ channel: 'private', sessionRef: PRIV_A, text: '甲私聊 ALPHAMARKA 记录' })
const srcPrivB = insertSource({ channel: 'private', sessionRef: PRIV_B, text: '乙私聊 BETAMARKB 记录' })
const srcGroupA = insertSource({ channel: 'group', sessionRef: GROUP_A, text: '甲群 GAMMAMARKC 记录' })
const srcGroupB = insertSource({ channel: 'group', sessionRef: GROUP_B, text: '乙群 DELTAMARKD 记录' })

async function write(sessionRef: string, sourceId: string, text: string, statement: string) {
  const result = await core.remember({
    text,
    statement,
    kind: 'fact',
    disclosure: 'public',
    sourceIds: [sourceId],
    subjectRefs: [CONTACT_ID],
    sessionRef,
  })
  return result.artifactId ?? null
}

const artPrivA = await write(PRIV_A, srcPrivA, '甲私聊 ALPHAMARKA 记录', '甲的私聊结论 ALPHAMARKA')
const artPrivB = await write(PRIV_B, srcPrivB, '乙私聊 BETAMARKB 记录', '乙的私聊结论 BETAMARKB')
const artGroupA = await write(GROUP_A, srcGroupA, '甲群 GAMMAMARKC 记录', '甲的群结论 GAMMAMARKC')
const artGroupB = await write(GROUP_B, srcGroupB, '乙群 DELTAMARKD 记录', '乙的群结论 DELTAMARKD')

eq(
  [artPrivA !== null, artPrivB !== null, artGroupA !== null, artGroupB !== null],
  [true, true, true, true],
  'A0 四条记忆都已升成结论（后面才有的可读）',
)

// 模拟 index.ts 的 recallScope：可信身份只来自宿主注入，模型参数进不到这里。
function scopeFor(sessionId: string): RecallScope {
  if (sessionId.startsWith('qq-group-')) {
    return { contactId: CONTACT_ID, channel: 'qq', platform: 'qq', groupId: GROUP, surface: 'group' }
  }
  return { contactId: CONTACT_ID, channel: 'qq', platform: 'qq', groupId: null, surface: 'private' }
}

const toolsA = buildTools(core as never, { recallScope: (exec) => scopeFor((exec as any)?.agent?.id ?? '') })
const toolsB = buildTools(core as never, { recallScope: (exec) => scopeFor((exec as any)?.agent?.id ?? '') })

type Tool = { execute: (args: unknown, exec?: unknown) => Promise<any> }
const toolOf = (tools: unknown[], name: string): Tool => tools.find((tool) => (tool as { name?: string }).name === name) as Tool
const recallA = toolOf(toolsA, 'psyche_recall')
const fetchA = toolOf(toolsA, 'psyche_fetch')
const recallB = toolOf(toolsB, 'psyche_recall')
const fetchB = toolOf(toolsB, 'psyche_fetch')

const asA = { agent: { id: PRIV_A } }
const asB = { agent: { id: PRIV_B } }
const groupAsA = { agent: { id: GROUP_A } }
const groupAsB = { agent: { id: GROUP_B } }

const statements = (result: any): string[] => (result?.results ?? []).map((item: any) => String(item.statement))
const ids = (result: any): string[] => (result?.results ?? []).map((item: any) => String(item.artifactId))
const fetchTypes = (result: any): string[] => (result?.items ?? []).map((item: any) => String(item.type))

// 反证：Scope 只带 Contact/Room、不带账号化会话 id 时，同一对端/群的两条都会可见。
// 这不是「期望行为」，而是用来证明上面的隔离确实来自 sessionRef，而不是碰巧查不到。
const leakNoSession = await core.recall({ text: '结论' }, { contactId: CONTACT_ID, roomId: ROOM_ID, surface: 'group' })
eq(statements(leakNoSession).includes('甲的群结论 GAMMAMARKC'), true, 'A1 无 sessionRef 时对方（甲）结论可见（隔离来自 sessionRef）')
eq(statements(leakNoSession).includes('乙的群结论 DELTAMARKD'), true, 'A2 无 sessionRef 时对方（乙）结论可见（隔离来自 sessionRef）')

// ── 私聊：同一对端、两个登录账号 ───────────────────────────────
// 查询词故意用四条结论共有的「结论」：若隔离失效，对方那条一定会一起被检索出来。
// 若只按各自唯一标记查，命中的候选本来就只有自己的一条，测不出跨账号泄漏。
const privRecallA = await recallA.execute({ text: '结论' }, asA)
eq(statements(privRecallA).includes('甲的私聊结论 ALPHAMARKA'), true, 'B1 甲读得到自己的私聊记忆')
eq(statements(privRecallA).includes('乙的私聊结论 BETAMARKB'), false, 'B2 甲读不到乙的私聊记忆')
eq(ids(privRecallA).includes(artPrivB as string), false, 'B3 甲召回结果不含乙的结论 id')

const privRecallB = await recallB.execute({ text: '结论' }, asB)
eq(statements(privRecallB).includes('乙的私聊结论 BETAMARKB'), true, 'B4 乙读得到自己的私聊记忆')
eq(statements(privRecallB).includes('甲的私聊结论 ALPHAMARKA'), false, 'B5 乙读不到甲的私聊记忆')

const fetchOwnA = await fetchA.execute({ ids: `${srcPrivA},${artPrivA}` }, asA)
eq(fetchTypes(fetchOwnA), ['source', 'artifact'], 'B6 甲取得到自己的来源与结论原文')
const fetchCrossA = await fetchA.execute({ ids: `${srcPrivB},${artPrivB}` }, asA)
eq(fetchTypes(fetchCrossA), ['missing', 'missing'], 'B7 甲按 id 取乙的私聊来源/结论 → missing')
const fetchCrossB = await fetchB.execute({ ids: `${srcPrivA},${artPrivA}` }, asB)
eq(fetchTypes(fetchCrossB), ['missing', 'missing'], 'B8 乙按 id 取甲的私聊来源/结论 → missing')

// ── 群：同一个群、两个登录账号 ───────────────────────────────
const groupRecallA = await recallA.execute({ text: '结论' }, groupAsA)
eq(statements(groupRecallA).includes('甲的群结论 GAMMAMARKC'), true, 'C1 甲读得到自己的群记忆')
eq(statements(groupRecallA).includes('乙的群结论 DELTAMARKD'), false, 'C2 甲读不到乙的群记忆')

const groupRecallB = await recallB.execute({ text: '结论' }, groupAsB)
eq(statements(groupRecallB).includes('乙的群结论 DELTAMARKD'), true, 'C3 乙读得到自己的群记忆')
eq(statements(groupRecallB).includes('甲的群结论 GAMMAMARKC'), false, 'C4 乙读不到甲的群记忆')

const groupFetchCross = await fetchA.execute({ ids: `${srcGroupB},${artGroupB}` }, groupAsA)
eq(fetchTypes(groupFetchCross), ['missing', 'missing'], 'C5 甲在群里按 id 取乙的群来源/结论 → missing')
const groupFetchOwn = await fetchA.execute({ ids: `${srcGroupA},${artGroupA}` }, groupAsA)
eq(fetchTypes(groupFetchOwn), ['source', 'artifact'], 'C6 甲在群里仍取得到自己的群来源/结论')

// 私聊身份不能借群 id：跨表面也不行
const surfaceCross = await fetchA.execute({ ids: `${srcGroupB},${artGroupB}` }, asA)
eq(fetchTypes(surfaceCross), ['missing', 'missing'], 'D1 甲用私聊身份取乙的群原文 → missing')

// 写入侧不做 QQ 特判：来源由宿主补的既有行为由 test/qq-remember-evidence.ts 覆盖，
// 本轮只隔离「读」（recall/fetch）；越权 source_id 即使被写进证据，也会因证据域不匹配而无人可读。

// ── E 组：跨会话召回的边界（同一机器人、同一联系人，换 sessionId 会怎样）─────
// 隔离键是 `sources.session_ref`，而 QQ 的 session_ref 就是**账号化会话 id**
// （`qq-private-<登录账号>-<对端号>`）。所以「换一个新会话 id 还能不能读回旧记忆」
// 完全取决于会话 id 是否稳定——qqSessionIdFor 对同一 (账号, 对端) 是确定性的，
// 因此同一个联系人在不同轮次、不同进程里落在同一个 session_ref 上，旧记忆照旧可读。
const PRIV_A2 = `qq-private-${ACCOUNT_A}-${PEER}-2`
const GROUP_A2 = `qq-group-${ACCOUNT_A}-${GROUP}-2`
const asA2 = { agent: { id: PRIV_A2 } }
const groupAsA2 = { agent: { id: GROUP_A2 } }

eq(
  qqSessionIdFor({ kind: 'private', userId: PEER }, ACCOUNT_A),
  PRIV_A,
  'E0 私聊会话 id = qq-private-<账号>-<对端>，且对同一 (账号, 对端) 稳定',
)
eq(
  qqSessionIdFor({ kind: 'group', groupId: GROUP }, ACCOUNT_A),
  GROUP_A,
  'E0b 群会话 id 同样稳定带账号',
)

// 人为造出的另一个会话 id（不等于生产会生成的任何 id）：绝不能因此读到别人的记忆。
const recallA2 = await recallA.execute({ text: '结论' }, asA2)
eq(statements(recallA2).includes('乙的私聊结论 BETAMARKB'), false, 'E2 另一个会话 id 不会把别人的结论带进来')
const fetchA2 = await fetchA.execute({ ids: `${srcPrivB},${artPrivB}` }, asA2)
eq(fetchTypes(fetchA2), ['missing', 'missing'], 'E3 另一个会话 id 按 id 也取不到别人的原文')

const groupRecallA2 = await recallA.execute({ text: '结论' }, groupAsA2)
eq(statements(groupRecallA2).includes('乙的群结论 DELTAMARKD'), false, 'E5 群维度另一个会话 id 也不越权')

// ── 收尾 ────────────────────────────────────────────────────
// Windows 上必须先关库再删目录，否则 sqlite 文件仍被占用（删不掉不算测试失败）。
try {
  db.close()
  rmSync(dir, { recursive: true, force: true })
} catch {
  // 临时目录清理失败不影响断言结果
}
console.log(`${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

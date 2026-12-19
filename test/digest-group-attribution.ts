// 群采集独立批次第 2 段：授权与会话归属的核对。
//
// 这一组不接线、不改生产行为，只把两件事钉成可复现的事实：
//   ① 摘要外发前的群授权复核（`digestGroupStillAllowed`）在撤权后必须拒绝；
//   ② 群来源的 `session_ref` 目前**不带账号**，因此按账号绑定的群会话拿不到任何来源，
//      而按旧形态绑定的群会话会把同一群里两个登录账号的原文混在一起。
//
// 第 ② 项目前是「已知缺陷」，测试锁定的是现状与边界，不是期望终态。修法要动
// `sources.session_ref` 的写入形态（核心层），属于需要单独评审的变更。
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDatabase } from '../packages/core/dist/adapter.js'
import { Core } from '../packages/core/dist/store.js'
import { planDigestJob } from '../packages/core/dist/session-digest.js'
import { digestGroupGapCounts } from '../dist/lib/digest-gaps.js'
import { digestGroupAccountMatches, digestGroupStillAllowed } from '../dist/lib/digest-authz.js'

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

const quiet = { info() {}, debug() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-group-attribution-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: quiet })
const core = new Core({ db, config: {}, logger: quiet, dataDir: dir })

console.log('[digest-group-attribution] 授权与归属')
assert.ok(core)

// ── ① 授权：只有群会话才需要「此刻仍被允许」
eq(digestGroupStillAllowed({ sessionRef: 'qq-private-99999-10001' }), true, 'A1 私聊不受群白名单影响')
eq(
  digestGroupStillAllowed({ sessionRef: 'qq-group-99999-41001', groupAllowed: () => true }),
  true,
  'A2 群仍在白名单 → 允许',
)
eq(
  digestGroupStillAllowed({ sessionRef: 'qq-group-99999-41001', groupAllowed: () => false }),
  false,
  'A3 撤掉群白名单 → 拒绝',
)
eq(digestGroupStillAllowed({ sessionRef: 'qq-group-99999-41001' }), false, 'A4 拿不到判定 → 拒绝（默认不放行）')
eq(
  digestGroupStillAllowed({
    sessionRef: 'qq-group-99999-41001',
    groupAllowed: () => {
      throw new Error('boom')
    },
  }),
  false,
  'A5 判定本身抛错 → 拒绝',
)
eq(digestGroupStillAllowed({ sessionRef: 'qq-group-' }), false, 'A6 会话 id 没有群号 → 拒绝')
eq(
  digestGroupStillAllowed({ sessionRef: 'qq-group-41001', groupAllowed: (groupId) => groupId === '41001' }),
  true,
  'A7 旧形态群会话（不带账号）也能核出群号',
)

// ── ② 归属：同群两个登录账号的采集
const ROOM = '42001'
const T = '2026-12-01T06:00:00.000Z'
const seed = async (messageId: string, selfId: string, text: string) =>
  core.ingestGroupMessage({
    externalRoomId: ROOM,
    stableUserId: '33001',
    messageId,
    selfId,
    mentions: [selfId],
    text,
    captureMode: 'mentioned_only',
    at: T,
    eventAt: T,
  })

const fromA = await seed('g-a', '99999', 'GROUP-ACCOUNT-A-BODY')
const fromB = await seed('g-b', '88888', 'GROUP-ACCOUNT-B-BODY')
const rowA = db.get('SELECT session_ref, metadata FROM sources WHERE source_id = ?', [fromA.sourceId])
const rowB = db.get('SELECT session_ref, metadata FROM sources WHERE source_id = ?', [fromB.sourceId])

eq(rowA.session_ref, 'qq-group-99999-42001', 'B1 群来源的 session_ref 带登录账号')
eq(rowB.session_ref, 'qq-group-88888-42001', 'B2 同群另一个账号的来源落进另一个会话（账号隔离）')
eq(
  Object.prototype.hasOwnProperty.call(JSON.parse(String(rowA.metadata)), 'accountKey'),
  false,
  'B3 没有 room policy 时，群来源不写 accountKey（账号只体现在 session_ref 上）',
)
const turnA = db.get('SELECT turn_id FROM sources WHERE source_id = ?', [fromA.sourceId])
eq(
  typeof turnA.turn_id === 'string' && String(turnA.turn_id).startsWith('qq-turn:'),
  true,
  'B3b 群来源已带发言轮 id（第 31 轮）',
)
eq(
  db.get(`SELECT COUNT(*) AS n FROM sources WHERE session_ref = ?`, ['qq-group-99999-42001']).n,
  1,
  'B3c 甲的会话里只有甲自己的来源',
)
eq(
  db.get(`SELECT COUNT(*) AS n FROM sources WHERE session_ref = ? AND text LIKE '%GROUP-ACCOUNT-B-BODY%'`, [
    'qq-group-99999-42001',
  ]).n,
  0,
  'B3d 乙的原文没有混进甲的会话',
)

// 绑定按账号化会话 id（与私聊同口径）
db.run(
  `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
   VALUES ('prj_grp_a', 'main', '群甲', 'active', ?, ?)`,
  [T, T],
)
db.run(
  `INSERT INTO project_session_bindings (
     binding_id, project_id, persona_id, platform, session_ref, grant_generation,
     committed_to_seq, bound_at, unbound_at
   ) VALUES ('bind_grp_a', 'prj_grp_a', 'main', 'qq', 'qq-group-99999-42001', 'gen-1', 0, ?, NULL)`,
  [T],
)
const qualified = planDigestJob({
  db,
  bindingId: 'bind_grp_a',
  sessionRef: 'qq-group-99999-42001',
  personaId: 'main',
  platform: 'qq',
  now: new Date('2026-12-01T07:00:00.000Z'),
})
eq(qualified.diagnostics?.candidateRows ?? 0, 1, 'B4 账号化绑定拿到自己会话的来源（1 条候选）')
eq(
  Number(qualified.diagnostics?.excluded?.missingTurnId ?? 0),
  0,
  'B4b 候选不再因「缺 turn_id」被排除',
)

// 旧形态会话（不带账号）已经没有来源了：新行都写进账号化会话
db.run(
  `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
   VALUES ('prj_grp_legacy', 'main', '群旧', 'active', ?, ?)`,
  [T, T],
)
db.run(
  `INSERT INTO project_session_bindings (
     binding_id, project_id, persona_id, platform, session_ref, grant_generation,
     committed_to_seq, bound_at, unbound_at
   ) VALUES ('bind_grp_legacy', 'prj_grp_legacy', 'main', 'qq', 'qq-group-42001', 'gen-1', 0, ?, NULL)`,
  [T],
)
const legacy = planDigestJob({
  db,
  bindingId: 'bind_grp_legacy',
  sessionRef: 'qq-group-42001',
  personaId: 'main',
  platform: 'qq',
  now: new Date('2026-12-01T07:00:00.000Z'),
})
eq(legacy.diagnostics?.candidateRows ?? 0, 0, 'B5 旧形态（不带账号）的绑定拿不到任何来源')
eq(
  Number(legacy.diagnostics?.excluded?.missingTurnId ?? 0),
  0,
  'B5b 账号化之后新行不再写进旧会话，旧绑定连行都没有（不是「缺轮次」）',
)

// ── ③ 账号归属：切号后不能借别人的白名单
eq(digestGroupAccountMatches({ sessionRef: 'qq-private-99999-10001', currentAccount: '88888' }), true, 'C1 私聊不受账号闸影响')
eq(
  digestGroupAccountMatches({ sessionRef: 'qq-group-99999-42001', currentAccount: '99999' }),
  true,
  'C2 群作业的账号 = 当前账号 → 允许',
)
eq(
  digestGroupAccountMatches({ sessionRef: 'qq-group-99999-42001', currentAccount: '88888' }),
  false,
  'C3 甲建了作业、进程切到乙 → 拒绝（乙的白名单不能替甲背书）',
)
eq(digestGroupAccountMatches({ sessionRef: 'qq-group-42001', currentAccount: '99999' }), false, 'C4 旧形态群会话缺账号凭据 → 拒绝')
eq(digestGroupAccountMatches({ sessionRef: 'qq-group-99999-42001', currentAccount: '  ' }), false, 'C5 当前账号不明 → 拒绝')

// ── ④ 只读缺口计数：旧形态来源「看不见」不等于「隔离生效」
const roomRow = db.get('SELECT room_id FROM sources WHERE source_id = ?', [fromA.sourceId])
db.run(
  `INSERT INTO sources (
     source_id, persona_id, platform, channel, room_id, session_ref, sender_contact_id,
     message_id, mentions, quoted_source_refs, origin, kind, text, metadata, captured_at, created_at
   ) VALUES ('src_grp_legacy', 'main', 'qq', 'group', ?, 'qq-group-42001', NULL,
     'g-legacy', '[]', '[]', 'user', 'message', 'LEGACY-GROUP-BODY', '{}', ?, ?)`,
  [roomRow.room_id, T, T],
)
const gaps = digestGroupGapCounts(db as never)
eq(gaps.missingAccount, 1, 'D1 旧形态（无账号）的群来源被单独计数')
eq(
  db.get(`SELECT COUNT(*) AS n FROM sources WHERE channel = 'group' AND turn_id IS NULL`).n,
  1,
  'D2 只有那条旧格式来源缺轮次（新行都已成轮）',
)
eq(
  Number(db.get(`SELECT COUNT(*) AS n FROM sources WHERE channel = 'group'`).n),
  3,
  'D3 三条群来源都在库里，只是判据不同',
)

db.close?.()
console.log(`\n[digest-group-attribution] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1
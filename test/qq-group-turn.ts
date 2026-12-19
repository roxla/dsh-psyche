// QQ 群「发言轮」（第 31 轮裁定）。
//
// 冻结条件（评审第 31 轮）：
//   ① 同一账号、同一群内，发言人不变 → 续接同一轮；换人 → 开新轮，旧轮关闭；
//   ② 「连续」按首次成功落库的顺序，`room_batch` 边界、重连、接收间隔都不切轮；
//   ③ 轮次 id 由「账号化 session_ref + 该轮首条稳定 message_id」哈希得到，
//      重放与分批到达必须得到同一个 id；
//   ④ 身份不明的发言打断连续性、自身不成轮（A、未知、A 形成两个 A 轮）；
//   ⑤ 缺可信账号 → `turn_id` 为 NULL（与私聊同口径）。
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDatabase } from '../packages/core/dist/adapter.js'
import { Core } from '../packages/core/dist/store.js'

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
const dir = mkdtempSync(join(tmpdir(), 'psyche-group-turn-'))
const file = join(dir, 'memory.sqlite3')
const ROOM = '43001'
const SELF = '99999'
const T = '2026-12-01T08:00:00.000Z'

let { db } = await openDatabase({ file, driverPreference: 'auto', logger: quiet })
let core = new Core({ db, config: {}, logger: quiet, dataDir: dir })

console.log('[qq-group-turn] 发言轮')

const seed = (messageId: string, stableUserId: string, text: string, extra: { selfId?: string; displayName?: string } = {}) =>
  core.ingestGroupMessage({
    externalRoomId: ROOM,
    stableUserId,
    ...(extra.displayName === undefined ? {} : { displayName: extra.displayName }),
    messageId,
    selfId: extra.selfId ?? SELF,
    mentions: [extra.selfId ?? SELF],
    text,
    captureMode: 'mentioned_only',
    at: T,
    eventAt: T,
  })

const turnOf = (messageId: string): string | null =>
  (db.get('SELECT turn_id FROM sources WHERE channel = ? AND message_id = ?', ['group', messageId]) as { turn_id: string | null })
    .turn_id

// ── ① A A B B C C D D → 4 轮
const AA = ['m1', 'm2']
const BB = ['m3', 'm4']
const CC = ['m5', 'm6']
const DD = ['m7', 'm8']
for (const id of AA) await seed(id, '33001', `A ${id}`)
for (const id of BB) await seed(id, '33002', `B ${id}`)
for (const id of CC) await seed(id, '33003', `C ${id}`)
for (const id of DD) await seed(id, '33004', `D ${id}`)

const flat = [...AA, ...BB, ...CC, ...DD].map(turnOf)
eq(new Set(flat).size, 4, '1 AABBCCDD 形成 4 轮')
eq(typeof flat[0] === 'string' && String(flat[0]).startsWith('qq-turn:'), true, '2 轮次 id 带 qq-turn: 前缀')
eq([flat[0], flat[1]], [flat[0], flat[0]], '3 同一发言人的连续消息续接同一轮')
eq(flat[1] === flat[2], false, '4 换人开新轮')

// ── ② A B C D A B C D → 8 轮
const ALT = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8']
const ALT_USERS = ['34001', '34002', '34003', '34004', '34001', '34002', '34003', '34004']
for (const [i, id] of ALT.entries()) await seed(id, ALT_USERS[i]!, `ALT ${id}`)
const altTurns = ALT.map(turnOf)
eq(new Set(altTurns).size, 8, '5 ABC DABCD 交替形成 8 轮')

// ── ③ 昵称变化不切轮
const nick1 = await seed('nick-a', '35001', '我先说一句')
const nick2 = await seed('nick-b', '35001', '换个昵称继续说', { displayName: '新名字' })
const nickTurn = db.get('SELECT turn_id FROM sources WHERE message_id = ?', ['nick-a']) as { turn_id: string }
eq(turnOf('nick-b'), nickTurn.turn_id, '6 同一 stable_user_id 换昵称仍续接同一轮')
assert.ok(nick1.retained && nick2.retained)

// ── ④ 身份不明的发言打断连续性：A、未知、A → 两个 A 轮
await seed('unk-1', '36001', '甲第一条')
const roomRow = db.get('SELECT room_id, session_ref FROM sources WHERE message_id = ?', ['unk-1']) as {
  room_id: string
  session_ref: string
}
db.run(
  `INSERT INTO sources (
     source_id, persona_id, platform, channel, room_id, session_ref, sender_contact_id,
     message_id, mentions, quoted_source_refs, origin, kind, text, metadata, captured_at, created_at, turn_id
   ) VALUES ('src_unk', 'main', 'qq', 'group', ?, ?, NULL, 'unk-src', '[]', '[]', 'user', 'message',
     '身份不明的发言', '{}', ?, ?, NULL)`,
  [roomRow.room_id, roomRow.session_ref, T, T],
)
await seed('unk-2', '36001', '甲第二条')
eq(turnOf('unk-1') === turnOf('unk-2'), false, '7 中间夹一条身份不明的发言 → 甲的两条不再同一轮')

// ── ⑤ 重放与跨重启
const beforeReplay = (db.get(`SELECT COUNT(*) AS n FROM sources WHERE channel = 'group'`).n as number)
const replay = await seed('m3', '33002', 'B m3')
eq(replay.replayed, true, '8 同 message_id 重放被识别为 replayed')
eq(turnOf('m3'), flat[2], '9 重放沿用原轮次 id（不重新挑首条）')
eq(
  (db.get(`SELECT COUNT(*) AS n FROM sources WHERE channel = 'group'`).n as number),
  beforeReplay,
  '10 重放不新增来源',
)

// 跨重启：关库重开、继续投递同一会话
db.close?.()
;({ db } = await openDatabase({ file, driverPreference: 'auto', logger: quiet }))
core = new Core({ db, config: {}, logger: quiet, dataDir: dir })
await seed('restart-a', '37001', '重启后第一句')
await seed('restart-b', '37001', '重启后第二句')
await seed('restart-c', '37002', '换人')
eq(turnOf('restart-a'), turnOf('restart-b'), '11 跨重启后同一发言人的连续消息仍续接')
eq(turnOf('restart-b') === turnOf('restart-c'), false, '12 跨重启后换人仍开新轮')

// ── ⑥ 缺可信账号 → 不记轮次
await core.ingestGroupMessage({
  externalRoomId: '43002',
  stableUserId: '38001',
  messageId: 'noacct-1',
  selfId: '',
  mentions: ['38001'],
  text: '没有可信账号的群消息',
  captureMode: 'all_visible_messages',
  at: T,
  eventAt: T,
})
eq(turnOf('noacct-1'), null, '13 缺可信账号的群来源不记轮次（摘要规划会跳过）')
eq(
  db.get(`SELECT session_ref FROM sources WHERE message_id = ?`, ['noacct-1']) as never,
  { session_ref: 'qq-group-43002' },
  '14 缺账号时退回旧形态 session_ref',
)

// ── ⑦ 轮次与规划器口径对齐：qq-turn: 是稳定轮次 id
const { planDigestJob } = await import('../packages/core/dist/session-digest.js')
db.run(
  `INSERT INTO projects (project_id, persona_id, canonical_name, status, created_at, updated_at)
   VALUES ('prj_turn', 'main', '轮次', 'active', ?, ?)`,
  [T, T],
)
db.run(
  `INSERT INTO project_session_bindings (
     binding_id, project_id, persona_id, platform, session_ref, grant_generation,
     committed_to_seq, bound_at, unbound_at
   ) VALUES ('bind_turn', 'prj_turn', 'main', 'qq', ?, 'gen-1', 0, ?, NULL)`,
  [String(roomRow.session_ref), T],
)
const plan = planDigestJob({
  db,
  bindingId: 'bind_turn',
  sessionRef: String(roomRow.session_ref),
  personaId: 'main',
  platform: 'qq',
  now: new Date('2026-12-01T09:00:00.000Z'),
})
eq(Number(plan.diagnostics?.excluded?.unstableTurnId ?? 0), 0, '15 qq-turn 轮次不被判成不稳定身份')
eq(Number(plan.diagnostics?.excluded?.missingTurnId ?? 0) >= 1, true, '16 身份不明那条仍被记成缺轮次')

db.close?.()
console.log(`\n[qq-group-turn] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

// QQ 私聊/群的「记一下」自动来源：跨账号隔离。
//
// 评审第 44 轮要的一条：同一台机器两个登录账号进同一个群时，
// rememberEvidence 不能把乙的来源补到甲的结论上。
// 这里用临时库直接验选择规则（不跑真机、不切号）。
//
// 验收：
// 1. 私聊只取当前会话 + 当前联系人的来源；
// 2. 私聊联系人不同 → null；
// 3. 群聊只取当前会话（账号化 session_ref）在该群的来源，乙的更新也不串；
// 4. 群号对不上 → null；没有入站来源 → null；
// 5. 作用域不完整（无 sessionId）→ null；查询异常 → null。
//
// 跑法：node test/qq-remember-evidence-scope.ts（需要先 npm run build）
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, migrate } from '../dist/lib/adapter.js'
import { selectRememberEvidenceSource } from '../dist/lib/qq-remember-evidence.js'
import { buildTools } from '../dist/lib/tools.js'
import { Core } from '../packages/core/dist/store.js'

let passed = 0
let failed = 0

function ok(label, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
  }
}

const eq = (label, actual, expected) =>
  ok(label, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })

const dir = mkdtempSync(join(tmpdir(), 'psyche-remember-evidence-'))
const log = { info() {}, debug() {}, warn() {}, error() {} }
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: log })
const db = opened.db
migrate(db, log)

const ACCOUNT_A = '111111'
const ACCOUNT_B = '222222'
const GROUP = '473972987'
const SESSION_A = `qq-group-${ACCOUNT_A}-${GROUP}`
const SESSION_B = `qq-group-${ACCOUNT_B}-${GROUP}`
const PRIVATE_A = `qq-private-${ACCOUNT_A}-7000001`
const CONTACT_A = 'ct_test_contact_a'
const CONTACT_B = 'ct_test_contact_b'

let seq = 0
function insertSource({ sessionRef, channel, contactId = null, roomId = null, text }) {
  seq += 1
  const sourceId = `src_test_${seq}`
  const at = `2026-12-03T00:00:${String(seq).padStart(2, '0')}.000Z`
  db.run(
    `INSERT INTO sources (source_id, persona_id, kind, platform, channel, session_ref, sender_contact_id, room_id, text, captured_at, created_at, origin, metadata)
     VALUES (?, 'main', 'message', 'qq', ?, ?, ?, ?, ?, ?, ?, 'user', '{}')`,
    [sourceId, channel, sessionRef, contactId, roomId, text, at, at],
  )
  return sourceId
}

// 私聊来源的 sender_contact_id 有外键，先把两个联系人落库。
for (const [id, uid] of [
  [CONTACT_A, '7000001'],
  [CONTACT_B, '7000002'],
]) {
  db.run(
    `INSERT INTO contacts (contact_id, persona_id, platform, stable_user_id, display_name, created_at, updated_at)
     VALUES (?, 'main', 'qq', ?, '测试联系人', ?, ?)`,
    [id, uid, '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z'],
  )
}

// 群房间：同一外部群号只落一行（内部 room_id 与账号无关）。
const roomId = 'rm_test_group'
db.run(
  `INSERT INTO rooms (room_id, persona_id, platform, channel, external_room_id, created_at, updated_at)
   VALUES (?, 'main', 'qq', 'group', ?, ?, ?)`,
  [roomId, GROUP, '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z'],
)

console.log('\n[QQ-REMEMBER-EVIDENCE-SCOPE] 自动来源的跨账号隔离')

// ── 群聊：甲、乙各留一条，乙更新；甲的执行上下文只能取到甲那条 ─────────────
const groupSourceA = insertSource({ sessionRef: SESSION_A, channel: 'group', roomId, text: '甲的群发言' })
const groupSourceB = insertSource({ sessionRef: SESSION_B, channel: 'group', roomId, text: '乙的群发言（更新）' })

eq(
  'E1 甲的执行上下文只取甲的来源（不串乙）',
  selectRememberEvidenceSource(db, { sessionId: SESSION_A, groupId: GROUP }),
  { sourceIds: [groupSourceA], roomId },
)
eq(
  'E2 乙的执行上下文只取乙的更新来源',
  selectRememberEvidenceSource(db, { sessionId: SESSION_B, groupId: GROUP }),
  { sourceIds: [groupSourceB], roomId },
)
eq('E3 群号对不上 → null', selectRememberEvidenceSource(db, { sessionId: SESSION_A, groupId: '999999' }), null)
eq('E4 会话不在该群 → null', selectRememberEvidenceSource(db, { sessionId: 'qq-group-333333-473972987', groupId: GROUP }), null)

// ── 私聊：只取当前会话 + 当前联系人 ────────────────────────────────────
const privateA = insertSource({ sessionRef: PRIVATE_A, channel: 'private', contactId: CONTACT_A, text: '甲私聊第一句' })
insertSource({ sessionRef: PRIVATE_A, channel: 'private', contactId: CONTACT_B, text: '另一个联系人的私聊（不该被取到）' })
const privateA2 = insertSource({ sessionRef: PRIVATE_A, channel: 'private', contactId: CONTACT_A, text: '甲私聊第二句（更新）' })

eq(
  'E5 私聊取当前联系人最新一条',
  selectRememberEvidenceSource(db, { sessionId: PRIVATE_A, contactId: CONTACT_A }),
  { sourceIds: [privateA2], roomId: null },
)
ok('E6 私聊最新一条确实是第二条', privateA2 !== privateA, { privateA, privateA2 })
eq('E7 联系人不同 → null', selectRememberEvidenceSource(db, { sessionId: PRIVATE_A, contactId: 'ct_nobody' }), null)
eq('E8 会话不匹配 → null', selectRememberEvidenceSource(db, { sessionId: 'qq-private-999999-7000001', contactId: CONTACT_A }), null)

// ── 作用域不完整 / 异常 ─────────────────────────────────────────────
eq('E9 无 sessionId → null', selectRememberEvidenceSource(db, { sessionId: '  ', contactId: CONTACT_A }), null)
eq('E10 无联系人也无群号 → null', selectRememberEvidenceSource(db, { sessionId: PRIVATE_A }), null)
eq(
  'E11 查询抛错 → null（不把异常抛给工具层）',
  selectRememberEvidenceSource(
    {
      get() {
        throw new Error('db is gone')
      },
    },
    { sessionId: PRIVATE_A, contactId: CONTACT_A },
  ),
  null,
)

// ── 端到端：走真正的工具入口，确认 core.remember 收到的就是甲的来源 ──────────
// 说明：`artifact_evidence` 由 core.remember 自己写；工具这一层的责任是**把哪条来源交过去**。
// 所以这里断言的是边界：调用 psyche_remember（不带来源）后，core 收到的 sourceIds/roomId。
{
  const sink = []
  const core = {
    remember: async (input) => {
      sink.push(input)
      return { ok: true, eventId: 'evt_test', artifactId: 'art_test', revision: 1, artifactKind: 'fact', state: 'active', independentEvidenceCount: 1 }
    },
  }
  const tools = buildTools(core, {
    rememberEvidence: (exec) => {
      const agentId = exec?.agent?.id
      const groupId = typeof agentId === 'string' && agentId.startsWith('qq-group-') ? GROUP : null
      return selectRememberEvidenceSource(db, { sessionId: agentId, groupId })
    },
  })
  const remember = tools.find((tool) => tool?.name === 'psyche_remember')
  await remember.execute({ text: '甲的群里说的这件事' }, { agent: { id: SESSION_A } })
  eq('E12 工具把甲的来源交给 core.remember', sink[0]?.sourceIds, [groupSourceA])
  eq('E13 群场景同时带上 roomId', sink[0]?.roomId, roomId)
  sink.length = 0
  await remember.execute({ text: '乙的群里说的这件事' }, { agent: { id: SESSION_B } })
  eq('E14 乙的上下文不会被补成甲的来源', sink[0]?.sourceIds, [groupSourceB])
}

// ── 落库回读：真 Core 写一条结论，读回 artifact_evidence 的来源集合 ─────────
{
  const core = new Core({ db, config: {}, logger: log, dataDir: dir })
  const remembered = await core.remember({
    kind: 'fact',
    statement: '甲的群里说的这件事（落库回读）',
    subjectRefs: ['user'],
    sourceIds: [groupSourceA],
    roomId,
  })
  const rows = db.all(
    'SELECT source_id FROM artifact_evidence WHERE artifact_id = ?',
    [remembered.artifactId],
  )
  eq('E15 落库后 artifact_evidence 只关联甲的来源', rows.map((row) => row.source_id), [groupSourceA])
}

console.log(`\n${passed} 通过 / ${failed} 失败`)
// Windows 上库文件仍被打开时删不掉，先关�
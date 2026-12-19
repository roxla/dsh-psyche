// 第 223 轮：UI-5 四缺口里可在存储/纯模块层闭合的三项（证据受众 / 剩余预算 / 页面编辑）。
// 群聊注入点在 group-host-turn：这里只验它的注入入口（拼好的正文、零注入），
// 群回复整条链路见 test/group-host-turn.ts 的注入用例。

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { groupHash } from '../packages/core/dist/group-policy.js'
import { QqSlangStore } from '../dist/lib/qq-slang.js'
import { SlangProjectionBudgetStore } from '../dist/lib/slang-projection-budget.js'
import {
  effectiveSlangChars,
  injectSlangText,
  normalizeSlangBudget,
} from '../dist/lib/slang-injection.js'

let passed = 0
let failed = 0
function ok(label: string, value: unknown, extra?: unknown): void {
  if (value) { passed += 1; console.log(`  ok   ${label}`) } else { failed += 1; console.error(`  FAIL ${label} ${JSON.stringify(extra)}`) }
}
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }

const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-slang-gaps-'))
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger })
migrate(opened.db, logger)
const db = opened.db as unknown as {
  all: (sql: string, params?: unknown[]) => Array<Record<string, unknown>>
  run: (sql: string, params?: unknown[]) => unknown
}
const store = new QqSlangStore({ db })

const ACCOUNT = '10001'
const PRIVATE_A = 'private:10001'
const GROUP_B = 'group:30003'

// ① 页面编辑：改释义不撤确认、不丢启用；同名另一对象不受影响
const aEntry = store.create({ accountId: ACCOUNT, objectKey: PRIVATE_A, term: '上车', meaning: '私聊里的释义:开始干活', source: 'manual' })
store.confirm(ACCOUNT, PRIVATE_A, aEntry.entryId, 'owner')
const bEntry = store.create({ accountId: ACCOUNT, objectKey: GROUP_B, term: '上车', meaning: '群里的释义:开黑组队', source: 'manual' })
store.confirm(ACCOUNT, GROUP_B, bEntry.entryId, 'owner')
ok('编辑成功', store.update(ACCOUNT, PRIVATE_A, aEntry.entryId, { meaning: '私聊里的释义:改过之后的意思' })?.meaning === '私聊里的释义:改过之后的意思')
ok('编辑不撤销确认', store.get(ACCOUNT, PRIVATE_A, aEntry.entryId)?.status === 'confirmed')
ok('编辑不丢启用', store.get(ACCOUNT, PRIVATE_A, aEntry.entryId)?.enabled === true)
const rebuilt = store.selectForPrompt(ACCOUNT, PRIVATE_A, { relatedText: '上车' })
ok('编辑后的释义进入模型输入', rebuilt.text.includes('改过之后的意思'), rebuilt.text)
ok('另一对象同名词条保持原值', store.get(ACCOUNT, GROUP_B, bEntry.entryId)?.meaning === '群里的释义:开黑组队')
// 第 223 轮：完整编辑允许改词面；唯一约束只拒绝同账号同对象已存在的归一化词面。
ok('改词面成功', store.update(ACCOUNT, PRIVATE_A, aEntry.entryId, { term: '开车' })?.term === '开车')
ok('改词面后取词用的是新词面', store.selectForPrompt(ACCOUNT, PRIVATE_A, { relatedText: '开车' }).lines[0]?.term === '开车')
const dup = store.create({ accountId: ACCOUNT, objectKey: PRIVATE_A, term: '开车', meaning: '重复词面', source: 'manual' })
ok('重复词面只加计数不新建', dup.entryId === aEntry.entryId)
const other = store.create({ accountId: ACCOUNT, objectKey: PRIVATE_A, term: '慢摇', meaning: '另一条', source: 'manual' })
ok('改成同对象已存在的词面被拒', store.update(ACCOUNT, PRIVATE_A, other.entryId, { term: '开车' }) === null)
ok('另一对象同名不受影响', store.update(ACCOUNT, GROUP_B, bEntry.entryId, { term: '开车' })?.term === '开车')

// ② 证据受众：只认「来源同时属于本登录账号 + 同一个对象」的证据（第 223 轮②）
db.run("INSERT OR IGNORE INTO contacts (contact_id, persona_id, platform, stable_user_id, created_at, updated_at) VALUES ('ct_10001','main','qq','10001','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
db.run("INSERT OR IGNORE INTO contacts (contact_id, persona_id, platform, stable_user_id, created_at, updated_at) VALUES ('ct_30003','main','qq','30003','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
db.run("INSERT OR IGNORE INTO rooms (room_id, persona_id, platform, channel, external_room_id, title, created_at, updated_at) VALUES ('rm_30003','main','qq','group','30003','群','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
const insertSource = (
  id: string,
  channel: string,
  roomId: string | null,
  senderId: string | null,
  sessionRef: string | null = null,
  metadata: Record<string, unknown> | null = null,
): void => {
  db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, room_id, session_ref, sender_contact_id, origin, kind, text, metadata, captured_at, created_at)
     VALUES (?, 'main', 'qq', ?, ?, ?, ?, 'external', 'message', NULL, ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    [id, channel, roomId, sessionRef, senderId, JSON.stringify(metadata ?? {})],
  )
}
// 带账号的会话引用 = 私聊入站现在的写法。
insertSource('src_1', 'private', null, 'ct_10001', 'qq-private-10001-10001')
// 只带元数据里的账号（时段外采集等路径）。
insertSource('src_meta', 'private', null, 'ct_10001', null, { qqAccountId: '10001' })
// 同一个对象、不同登录账号：证明不了是本账号看到的。
insertSource('src_other_account', 'private', null, 'ct_10001', 'qq-private-20002-10001')
// 没有账号线索的旧来源。
insertSource('src_legacy', 'private', null, 'ct_10001', null)
// 群来源：采集时只落账号哈希。
insertSource('src_b', 'group', 'rm_30003', 'ct_30003', 'qq-group-10001-30003', { accountKey: groupHash('10001') })
insertSource('src_b_other', 'group', 'rm_30003', 'ct_30003', 'qq-group-20002-30003', { accountKey: groupHash('20002') })
ok('会话引用带本账号时可挂证据', store.attachEvidence(ACCOUNT, PRIVATE_A, aEntry.entryId, 'src_1', 'evt_1'))
ok('读到证据引用', store.listEvidence(ACCOUNT, PRIVATE_A, aEntry.entryId)[0]?.eventId === 'evt_1')
ok('只有元数据账号也能挂证据', store.attachEvidence(ACCOUNT, PRIVATE_A, aEntry.entryId, 'src_meta', 'evt_m'))
ok('同对象但换账号挂不上', store.attachEvidence(ACCOUNT, PRIVATE_A, aEntry.entryId, 'src_other_account', 'evt_o') === false)
ok('换账号来源零写入', store.listEvidence(ACCOUNT, PRIVATE_A, aEntry.entryId).length === 2)
ok('没有账号线索的旧来源挂不上', store.attachEvidence(ACCOUNT, PRIVATE_A, aEntry.entryId, 'src_legacy', 'evt_l') === false)
ok('别的对象挂不上证据', store.attachEvidence(ACCOUNT, GROUP_B, aEntry.entryId, 'src_1', 'evt_x') === false)
ok('跨受众的来源挂不上', store.attachEvidence(ACCOUNT, PRIVATE_A, aEntry.entryId, 'src_b', 'evt_b') === false)
ok('群来源按账号哈希核受众', store.attachEvidence(ACCOUNT, GROUP_B, bEntry.entryId, 'src_b', 'evt_g') === true)
ok('群来源换账号哈希也挂不上', store.attachEvidence(ACCOUNT, GROUP_B, bEntry.entryId, 'src_b_other', 'evt_g2') === false)
db.run("DELETE FROM sources WHERE source_id = 'src_1'")
ok('来源消失后读不到引用', store.listEvidence(ACCOUNT, PRIVATE_A, aEntry.entryId).length === 1)

// ③ 剩余预算：标题与「另有 N 条未注入」都算进去，整段不超上限
for (let i = 0; i < 9; i += 1) {
  const e = store.create({ accountId: ACCOUNT, objectKey: GROUP_B, term: `词条${i}`, meaning: `第${i}条的释义文字，用来把段落撑长一点。`, source: 'manual' })
  store.confirm(ACCOUNT, GROUP_B, e.entryId, 'owner')
}
const tight = store.selectForPrompt(ACCOUNT, GROUP_B, { maxBlockChars: 120 })
ok('预算收紧后整段不超过上限', tight.chars <= 120, tight.chars)
ok('预算收紧后说明还漏了几条', tight.omitted > 0 && tight.text.includes('另有'), { omitted: tight.omitted })
ok('预算收紧后确实少给了词条', tight.lines.length < 10, tight.lines.length)
const roomy = store.selectForPrompt(ACCOUNT, GROUP_B, { maxBlockChars: 600 })
ok('预算放宽后给满 8 条', roomy.lines.length === 8, roomy.lines.length)
ok('预算放宽后仍有漏条说明', roomy.omitted === 2 && roomy.text.includes('另有 2 条'))

// ④ 第 223 轮③：预算允许低于 120 直至零，并服从宿主剩余
ok('预算法低于 120 被接受', normalizeSlangBudget(60) === 60)
ok('预算为零就是零', normalizeSlangBudget(0) === 0)
ok('负预算归零', normalizeSlangBudget(-10) === 0)
ok('缺省预算 600', normalizeSlangBudget(undefined) === 600)
ok('超上限仍封顶 600', normalizeSlangBudget(9999) === 600)
ok('剩余未知时只受配置上限', effectiveSlangChars(600, null) === 600)
ok('剩余更小就服从剩余', effectiveSlangChars(600, 45) === 45)
ok('剩余为零就整段放弃', effectiveSlangChars(600, 0) === 0)
ok('剩余为负也按零算', effectiveSlangChars(600, -5) === 0)

const budget = new SlangProjectionBudgetStore()
ok('没有样本时剩余未知', budget.remaining('qq-group-10001-30003') === null)
budget.record({ sessionId: 'qq-group-10001-30003', chars: 480, tokens: 400 })
ok('按会话取到剩余', budget.remaining('qq-group-10001-30003')?.tokens === 400)
ok('token 更紧时压到字符上限', budget.remaining('qq-group-10001-30003')?.chars === 333)
ok('别的会话不串用样本', budget.remaining('qq-group-10001-99999') === null)
budget.record({ sessionId: 'qq-group-10001-30003', chars: 0, tokens: 0 })
ok('剩余清零就记零', budget.remaining('qq-group-10001-30003')?.chars === 0)
ok('最近样本可读', budget.snapshot()?.sessionId === 'qq-group-10001-30003')

const groupInjected = injectSlangText({
  store,
  accountId: ACCOUNT,
  target: { kind: 'group', groupId: '30003' },
  allowed: true,
  text: '本轮的群投影原文',
  budgetChars: 600,
  remainingChars: 200,
  remainingTokens: 2000,
  byteBoundApplies: true,
})
ok('剩余预算内仍会注入', groupInjected.includes('本对话对象的黑话') && groupInjected.includes('本轮的群投影原文'))

// 第 224 轮第 5 轮裁定：剩下的判断是「当前模型适不适用字节上界」。模型契约没核验时不许猜——
// 额度充足、词条确实命中，最终输入也必须逐字等于原话。
const unverified = injectSlangText({
  store,
  accountId: ACCOUNT,
  target: { kind: 'group', groupId: '30003' },
  allowed: true,
  text: '本轮的群投影原文',
  budgetChars: 600,
  remainingChars: 200,
  remainingTokens: 2000,
})
ok('分词契约未核验时额度再足也不注入', unverified === '本轮的群投影原文')
ok(
  '注入段整段按字节上界核过 token',
  groupInjected.length > 0 && new TextEncoder().encode(groupInjected.slice(0, groupInjected.length - '本轮的群投影原文'.length)).length <= 2000,
)
// 第 224 轮第 4 轮裁定：拿不到剩余 token 就无法证明放得下 → 整段不注入、原话逐字传递。
ok(
  '额度信号缺失时不注入',
  injectSlangText({
    store,
    accountId: ACCOUNT,
    target: { kind: 'group', groupId: '30003' },
    allowed: true,
    text: '本轮的群投影原文',
    budgetChars: 600,
    remainingChars: 200,
  }) === '本轮的群投影原文',
)
// 字节能放下、但按字节数上界核不过（剩余 token 少于整段字节数）→ 同样不注入。
ok(
  'token 少于整段字节时不注入',
  injectSlangText({
    store,
    accountId: ACCOUNT,
    target: { kind: 'group', groupId: '30003' },
    allowed: true,
    text: '本轮的群投影原文',
    budgetChars: 600,
    remainingTokens: 3,
  }) === '本轮的群投影原文',
)
ok('剩余为零时零注入', injectSlangText({
  store,
  accountId: ACCOUNT,
  target: { kind: 'group', groupId: '30003' },
  allowed: true,
  text: '本轮的群投影原文',
  budgetChars: 600,
  remainingChars: 0,
  remainingTokens: 0,
}) === '本轮的群投影原文')
ok('撤权后零注入', injectSlangText({
  store,
  accountId: ACCOUNT,
  target: { kind: 'group', groupId: '30003' },
  allowed: false,
  text: '本轮的群投影原文',
  budgetChars: 600,
  remainingTokens: 400,
}) === '本轮的群投影原文')

// ⑤ 第 224 轮：证据的第三维——当前披露权限。
// Source/Event 在 v49 没有披露列，披露只能从「派生结论」读：这里直接造 Artifact 行，
// 走的是和 Core 一样的表结构（artifacts / artifact_revisions / artifact_evidence）。
insertSource('src_disc', 'private', null, 'ct_10001', 'qq-private-10001-10001')
db.run("INSERT INTO artifacts (artifact_id, persona_id, kind, created_at, updated_at) VALUES ('art_disc','main','fact','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
const insertRevision = (revision: number, disclosure: string): void => {
  db.run(
    `INSERT INTO artifact_revisions (artifact_id, revision, state, statement, disclosure, created_at, updated_at)
     VALUES ('art_disc', ?, 'active', '一条从那段私聊里推出来的结论', ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    [revision, disclosure],
  )
  db.run(
    `INSERT INTO artifact_evidence (artifact_id, revision, source_id, relation, independence_key, created_at)
     VALUES ('art_disc', ?, 'src_disc', 'supports', 'ind_disc', '2026-12-01T00:00:00Z')`,
    [revision],
  )
}
insertRevision(1, 'restricted')
const discEntry = store.create({ accountId: ACCOUNT, objectKey: PRIVATE_A, term: '避雷', meaning: '这段私聊里的释义', source: 'manual' })
store.confirm(ACCOUNT, PRIVATE_A, discEntry.entryId, 'owner')
ok(
  '同受众但已受限的证据挂不上',
  store.attachEvidenceVerdict(ACCOUNT, PRIVATE_A, discEntry.entryId, 'src_disc', '')?.ok === false,
)
ok(
  '受限证据的原因是 disclosure 而不是受众',
  (store.attachEvidenceVerdict(ACCOUNT, PRIVATE_A, discEntry.entryId, 'src_disc', '') as { reason?: string }).reason === 'disclosure',
)
ok('受限证据零写入', store.listEvidence(ACCOUNT, PRIVATE_A, discEntry.entryId).length === 0)
// 放宽到 public：同一份来源就能挂了。
insertRevision(2, 'public')
ok('披露放宽后可挂', store.attachEvidence(ACCOUNT, PRIVATE_A, discEntry.entryId, 'src_disc', '') === true)
ok('挂上后能读到引用 ID', store.listEvidence(ACCOUNT, PRIVATE_A, discEntry.entryId)[0]?.sourceId === 'src_disc')
// 之后又收紧：已挂的引用不再返回（旧版 public 不算数，只看当前 head）。
insertRevision(3, 'restricted')
ok('证据后来受限后不再返回引用 ID', store.listEvidence(ACCOUNT, PRIVATE_A, discEntry.entryId).length === 0)
ok('受限后重挂也被拒', store.attachEvidence(ACCOUNT, PRIVATE_A, discEntry.entryId, 'src_disc', '') === false)
// 事件维度：ed 触发出来的结论受限，同样能挡住。
db.run("INSERT INTO events (event_id, persona_id, kind, type, at, text, created_at) VALUES ('evt_disc','main','interaction','conversation','2026-12-01T00:00:00Z','那条私聊发生了','2026-12-01T00:00:00Z')")
db.run("INSERT OR IGNORE INTO event_sources (event_id, source_id) VALUES ('evt_disc','src_disc')")
db.run("INSERT INTO artifacts (artifact_id, persona_id, kind, created_at, updated_at) VALUES ('art_evt','main','fact','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
db.run(
  `INSERT INTO artifact_revisions (artifact_id, revision, state, statement, disclosure, created_at, updated_at)
   VALUES ('art_evt', 1, 'active', '由那次事件触发的结论', 'secret', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
)
db.run("INSERT INTO artifact_trigger_events (artifact_id, revision, event_id) VALUES ('art_evt', 1, 'evt_disc')")
ok(
  '事件路径上的受限结论也挡住挂接',
  (store.attachEvidenceVerdict(ACCOUNT, PRIVATE_A, discEntry.entryId, 'src_disc', 'evt_disc') as { reason?: string }).reason ===
    'disclosure',
)
// 没有派生结论的来源仍然按 public 处理（不改既有行为）。
ok('无派生结论的来源照旧可挂', store.attachEvidence(ACCOUNT, PRIVATE_A, discEntry.entryId, 'src_meta', 'evt_m2') === true)

// ⑥ 第 224 轮第 2 轮裁定②：同一份证据同时关联 public 与受限 head 时，优先取最严。
// 顺序写死成「secret 最严，其次 restricted，最后 public」——公开分支不许盖过受限分支。
insertRevision(4, 'public')
db.run("INSERT INTO artifacts (artifact_id, persona_id, kind, created_at, updated_at) VALUES ('art_mix','main','fact','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
const insertMixed = (revision: number, disclosure: string): void => {
  db.run(
    `INSERT INTO artifact_revisions (artifact_id, revision, state, statement, disclosure, created_at, updated_at)
     VALUES ('art_mix', ?, 'active', '同一段私聊的另一条结论', ?, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    [revision, disclosure],
  )
  db.run(
    `INSERT INTO artifact_evidence (artifact_id, revision, source_id, relation, independence_key, created_at)
     VALUES ('art_mix', ?, 'src_disc', 'supports', 'ind_mix', '2026-12-01T00:00:00Z')`,
    [revision],
  )
}
insertMixed(1, 'public')
const mixEntry = store.create({ accountId: ACCOUNT, objectKey: PRIVATE_A, term: '并存', meaning: '公开与受限并存时的释义', source: 'manual' })
store.confirm(ACCOUNT, PRIVATE_A, mixEntry.entryId, 'owner')
ok('两条 head 都是 public 时可挂', store.attachEvidence(ACCOUNT, PRIVATE_A, mixEntry.entryId, 'src_disc', '') === true)
insertMixed(2, 'secret')
const mixLate = store.create({ accountId: ACCOUNT, objectKey: PRIVATE_A, term: '并存二', meaning: '受限盖过公开', source: 'manual' })
store.confirm(ACCOUNT, PRIVATE_A, mixLate.entryId, 'owner')
ok(
  '公开与 secret 并存时挂接零写入',
  (store.attachEvidenceVerdict(ACCOUNT, PRIVATE_A, mixLate.entryId, 'src_disc', '') as { reason?: string }).reason === 'disclosure',
)
ok('公开与 secret 并存时新挂的证据零写入', store.listEvidence(ACCOUNT, PRIVATE_A, mixLate.entryId).length === 0)
ok('公开与 secret 并存时已挂引用也被隐藏', store.listEvidence(ACCOUNT, PRIVATE_A, mixEntry.entryId).length === 0)

// 第 224 轮第 2 轮裁定②补正：两个不同 Artifact 各自当前 head 并存——一个 public、一个 secret。
// 上面那组用的是同一 Artifact 的新旧 revision（旧 revision 已不是当前 head），证明力不够。
insertRevision(5, 'public')
db.run("INSERT INTO artifacts (artifact_id, persona_id, kind, created_at, updated_at) VALUES ('art_two','main','fact','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
db.run(
  `INSERT INTO artifact_revisions (artifact_id, revision, state, statement, disclosure, created_at, updated_at)
   VALUES ('art_two', 1, 'active', '另一条结论', 'secret', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
)
db.run(
  `INSERT INTO artifact_evidence (artifact_id, revision, source_id, relation, independence_key, created_at)
   VALUES ('art_two', 1, 'src_disc', 'supports', 'ind_two', '2026-12-01T00:00:00Z')`,
)
const twoHeads = store.create({ accountId: ACCOUNT, objectKey: PRIVATE_A, term: '两结论', meaning: '一公开一私密', source: 'manual' })
store.confirm(ACCOUNT, PRIVATE_A, twoHeads.entryId, 'owner')
ok(
  '两个 Artifact 的当前 head 一 public 一 secret 时挂接零写入',
  (store.attachEvidenceVerdict(ACCOUNT, PRIVATE_A, twoHeads.entryId, 'src_disc', '') as unknown as { reason?: string }).reason ===
    'disclosure',
)
ok('两个 Artifact 并存时新挂的证据零写入', store.listEvidence(ACCOUNT, PRIVATE_A, twoHeads.entryId).length === 0)

console.log(`[qq-slang-gaps] ${passed} 通过 / ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)

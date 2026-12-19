// QQ-UI-5：黑话词库（Schema v49）——账号 + 对象键隔离、状态闸门、注入上限与截断计数。
//
// 最要紧的一条反例：同一个词面在 A（私聊）与 B（群）各有不同释义，两边各自触发时，
// 送进模型的文本里只能出现自己那边的释义标记，绝不能串到对方。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { QqSlangStore, normalizeSlangTerm } from '../dist/lib/qq-slang.js'

let passed = 0
let failed = 0
function ok(label: string, value: unknown, extra?: unknown): void {
  if (value) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label} ${JSON.stringify(extra)}`)
  }
}

const logger = { info() {}, warn() {}, error() {}, debug() {} }
const dir = mkdtempSync(join(tmpdir(), 'qq-slang-'))
const opened = await openDatabase({ file: join(dir, 'slang.sqlite3'), driverPreference: 'auto', logger })
migrate(opened.db, logger)
const db = opened.db as any

let tick = Date.parse('2026-12-01T10:00:00Z')
const store = new QqSlangStore({ db, now: () => (tick += 1000) })

const A = { accountId: '10001', objectKey: 'private:20002' }
const B = { accountId: '10001', objectKey: 'group:30003' }

// ① 归一化只在同一对象内去重
ok('归一化：全角/大小写/空白', normalizeSlangTerm('  ＹＹＤＳ ') === 'yyds')
const created = store.create({ ...A, term: 'YYDS', meaning: 'A 的解释：永远的神' })
ok('新建默认是候选', created.status === 'candidate')
ok('候选不进 prompt', store.selectForPrompt(A.accountId, A.objectKey, { relatedText: 'YYDS' }).lines.length === 0)
const confirmed = store.confirm(A.accountId, A.objectKey, created.entryId, 'owner')
ok('确认后状态是 confirmed', confirmed?.status === 'confirmed' && confirmed.confirmedBy === 'owner')
const injectedA = store.selectForPrompt(A.accountId, A.objectKey, { relatedText: '今天 yyds' })
ok('确认后进入 prompt', injectedA.lines.length === 1 && injectedA.lines[0].entryId === created.entryId)
ok('prompt 文本含 A 的解释', injectedA.text.includes('A 的解释'))

// ② 同名不同义：A 与 B 各自一条，互不串味
const bEntry = store.create({ ...B, term: 'YYDS', meaning: 'B 的解释：永远单身' })
store.confirm(B.accountId, B.objectKey, bEntry.entryId, 'owner')
const viaA = store.selectForPrompt(A.accountId, A.objectKey, { relatedText: 'YYDS' })
const viaB = store.selectForPrompt(B.accountId, B.objectKey, { relatedText: 'YYDS' })
ok('A 侧只有 A 的释义，没有 B 的标记', viaA.text.includes('A 的解释') && !viaA.text.includes('B 的解释'), viaA.text)
ok('B 侧只有 B 的释义，没有 A 的标记', viaB.text.includes('B 的解释') && !viaB.text.includes('A 的解释'), viaB.text)
ok('两个对象的 entryId 不同', created.entryId !== bEntry.entryId)

// ③ 账号隔离：同一对象键、另一个登录账号
const otherAccount = store.create({ accountId: '10009', objectKey: A.objectKey, term: 'YYDS', meaning: 'C 账号的解释' })
store.confirm('10009', A.objectKey, otherAccount.entryId, 'owner')
const viaOther = store.selectForPrompt('10009', A.objectKey, { relatedText: 'YYDS' })
ok('切账号后只读到自己的词条', viaOther.text.includes('C 账号的解释') && !viaOther.text.includes('A 的解释'))
ok('原账号读不到别人的词条', !store.selectForPrompt(A.accountId, A.objectKey, { relatedText: 'YYDS' }).text.includes('C 账号'))

// ④ 状态闸门与停用
const rejectedSeed = store.create({ ...A, term: '工具人', meaning: 'A：被使唤的人' })
store.reject(A.accountId, A.objectKey, rejectedSeed.entryId)
ok('rejected 不进 prompt', !store.selectForPrompt(A.accountId, A.objectKey, { relatedText: '工具人' }).text.includes('被使唤'))
const archivedSeed = store.create({ ...A, term: '退退退', meaning: 'A：走开' })
store.confirm(A.accountId, A.objectKey, archivedSeed.entryId, 'owner')
store.archive(A.accountId, A.objectKey, archivedSeed.entryId)
ok('archived 不进 prompt', !store.selectForPrompt(A.accountId, A.objectKey, { relatedText: '退退退' }).text.includes('走开'))
const disabled = store.setEnabled(A.accountId, A.objectKey, created.entryId, false)
ok('停用不撤销确认结论', disabled?.status === 'confirmed' && disabled.enabled === false)
ok('停用后不进 prompt', !store.selectForPrompt(A.accountId, A.objectKey, { relatedText: 'YYDS' }).text.includes('A 的解释'))
store.setEnabled(A.accountId, A.objectKey, created.entryId, true)

// ⑤ 同对象重复出现：只加计数，不覆盖人工释义
const before = store.list(A.accountId, A.objectKey).find((entry) => entry.entryId === created.entryId)!
const again = store.create({ ...A, term: 'yyds', meaning: '不该覆盖' })
ok('重复词面复用同一条', again.entryId === created.entryId)
ok('计数 +1', store.list(A.accountId, A.objectKey).find((entry) => entry.entryId === created.entryId)!.count === before.count + 1)
ok('人工释义没被覆盖', again.meaning === 'A 的解释：永远的神')

// ⑥ 上限 8 条 + 截断计数（12 条全部命中，8 条放得下 → 另有 4 条）
for (let index = 0; index < 12; index += 1) {
  const entry = store.create({
    accountId: A.accountId,
    objectKey: 'private:29999',
    term: `词${index}`,
    meaning: `释义${index}`,
  })
  store.confirm(A.accountId, 'private:29999', entry.entryId, 'owner')
}
const twelve = store.selectForPrompt(A.accountId, 'private:29999', { relatedText: '词0 词1 词2 词3 词4 词5 词6 词7 词8 词9 词10 词11' })
ok('最多 8 条', twelve.lines.length === 8, twelve.lines.length)
ok('截断计数为 4', twelve.omitted === 4, twelve.omitted)
ok('文本写明另有 4 条未注入', twelve.text.includes('另有 4 条未注入'), twelve.text)
ok('整段不超过 600 字', twelve.chars <= 600, twelve.chars)

// ⑦ 预算：超长释义被截断且不超上限
const longSeed = store.create({ accountId: '10001', objectKey: 'private:28888', term: '超长', meaning: '长'.repeat(400) })
store.confirm('10001', 'private:28888', longSeed.entryId, 'owner')
const longBlock = store.selectForPrompt('10001', 'private:28888')
ok('单条超长被截断', longBlock.lines.length === 1 && (longBlock.lines[0].meaning ?? '').length <= 400)
ok('整段仍不超过 600 字', longBlock.chars <= 600, longBlock.chars)

// ⑧ 证据只挂引用，且受众不符不写（第 222 轮：受众按来源当前的房间/发送者判定）
// 第 223 轮②：受众还要核登录账号——来源必须带可证明账号的会话引用（或 metadata.qqAccountId）。
// 造一组合法来源：A 是 private:20002（账号 10001），B 是 group:30003（账号 10001）。
db.run("INSERT OR IGNORE INTO contacts (contact_id, persona_id, platform, stable_user_id, display_name, created_at, updated_at) VALUES ('ct_20002','main','qq','20002','对端','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
db.run("INSERT OR IGNORE INTO contacts (contact_id, persona_id, platform, stable_user_id, display_name, created_at, updated_at) VALUES ('ct_30003','main','qq','30003','群里的人','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
db.run("INSERT OR IGNORE INTO rooms (room_id, persona_id, platform, channel, external_room_id, title, created_at, updated_at) VALUES ('rm_30003','main','qq','group','30003','群','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
const insertSource = (id: string, channel: string, roomId: string | null, senderId: string | null, sessionRef: string | null = null): void => {
  db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, room_id, session_ref, sender_contact_id, origin, kind, text, captured_at, created_at)
     VALUES (?, 'main', 'qq', ?, ?, ?, ?, 'external', 'message', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    [id, channel, roomId, sessionRef, senderId],
  )
}
insertSource('src_1', 'private', null, 'ct_20002', 'qq-private-10001-20002')
insertSource('src_b', 'group', 'rm_30003', 'ct_30003', 'qq-group-10001-30003')
insertSource('src_other_account', 'private', null, 'ct_20002', 'qq-private-10009-20002')
ok('挂证据成功', store.attachEvidence(A.accountId, A.objectKey, created.entryId, 'src_1', 'evt_1'))
ok('读到证据引用', store.listEvidence(A.accountId, A.objectKey, created.entryId)[0]?.eventId === 'evt_1')
ok('别的对象挂不上证据', store.attachEvidence(B.accountId, B.objectKey, created.entryId, 'src_1', 'evt_x') === false)
ok('跨受众的来源挂不上', store.attachEvidence(A.accountId, A.objectKey, created.entryId, 'src_b', 'evt_b') === false)
ok('同对象换账号挂不上', store.attachEvidence(A.accountId, A.objectKey, created.entryId, 'src_other_account', 'evt_o') === false)
ok('跨受众来源没被写进去', store.listEvidence(A.accountId, A.objectKey, created.entryId).length === 1)
ok('来源不存在时挂不上', store.attachEvidence(A.accountId, A.objectKey, created.entryId, 'src_ghost', 'evt_g') === false)
db.run("DELETE FROM sources WHERE source_id = 'src_1'")
ok('来源消失后读不到引用', store.listEvidence(A.accountId, A.objectKey, created.entryId).length === 0)

// ⑨ 库里不存消息正文列（只允许术语字段）
const columns = db.all("PRAGMA table_info('slang_entries')").map((row: any) => String(row.name))
ok('没有 content/text/body 列', !columns.some((name: string) => ['content', 'text', 'body', 'message'].includes(name)), columns)
const evidenceColumns = db.all("PRAGMA table_info('slang_evidence')").map((row: any) => String(row.name))
ok('证据表只存引用', evidenceColumns.join(',') === 'entry_id,source_id,event_id,created_at', evidenceColumns)

console.log(`[qq-slang] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)

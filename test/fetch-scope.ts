// QQ-UI-4 / 第 203 轮隐私：psyche_fetch 必须按可信 Scope 复核每个 id。
//
// 这条用例只证明一件事：**同一个 id，换一个受众就取不到**——不吐正文，也不确认存在性。
// 跑法：node test/fetch-scope.ts（需要先 npm run build）

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core } from '../packages/core/dist/store.js'
import { migrate, openDatabase } from '../dist/lib/adapter.js'

let passed = 0
let failed = 0
function ok(label, condition, detail) {
  if (condition) {
    passed += 1
    console.log('  ok  ', label)
  } else {
    failed += 1
    console.log('  FAIL', label, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-fetch-scope-'))
const log = { info() {}, debug() {}, warn() {}, error() {} }
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: log })
const db = opened.db
migrate(db, log)
const core = new Core({ db, config: {}, logger: log, dataDir: dir })
const now = new Date().toISOString()

for (const [contactId, stable] of [
  ['ct_a', 'user-a'],
  ['ct_b', 'user-b'],
]) {
  db.run(
    `INSERT INTO contacts (contact_id, persona_id, platform, stable_user_id, created_at, updated_at)
     VALUES (?, 'main', 'qq', ?, ?, ?)`,
    [contactId, stable, now, now],
  )
}
db.run(
  `INSERT INTO rooms (room_id, persona_id, platform, channel, external_room_id, title, capture_mode, active, created_at, updated_at)
   VALUES ('rr_g1', 'main', 'qq', 'group', 'room-001', 'G1', 'mentioned_only', 1, ?, ?)`,
  [now, now],
)

let seq = 0
async function capture(text, channel, extra = {}) {
  seq += 1
  const captured = await core.capture({
    platform: 'qq',
    channel,
    sessionRef: `fetch-scope-s${seq}`,
    origin: 'user',
    kind: 'message',
    text,
    ...extra,
  })
  return captured.sourceId
}

const srcA = await capture('A 说下周三要面试', 'private', { senderContactId: 'ct_a' })
const srcB = await capture('B 说周末去爬山', 'private', { senderContactId: 'ct_b' })
const srcGroup = await capture('群里有人问去哪吃饭', 'group', { roomId: 'rr_g1' })

const artA = await core.remember({
  text: 'A 下周三要面试',
  kind: 'fact',
  statement: 'A 下周三要面试',
  sourceIds: [srcA],
  disclosure: 'public',
})
if (!artA.artifactId) throw new Error(`未升格：${JSON.stringify(artA)}`)

const A = { surface: 'private', contactId: 'ct_a' }
const B = { surface: 'private', contactId: 'ct_b' }
const G = { surface: 'group', roomId: 'rr_g1' }

function textOf(result, id) {
  const item = result.items.find((entry) => entry.id === id)
  return item === undefined ? '<absent>' : item.type === 'missing' ? '<missing>' : item.text
}

const asA = await core.fetch([srcA, srcB, srcGroup], 4000, A)
ok('A 自己的私聊原话取得到', textOf(asA, srcA).includes('面试'))
ok('A 取不到 B 的私聊原话', textOf(asA, srcB) === '<missing>')
ok('A 取不到群里的原话', textOf(asA, srcGroup) === '<missing>')

const asB = await core.fetch([srcA, srcB], 4000, B)
ok('B 自己的原话取得到', textOf(asB, srcB).includes('爬山'))
ok('B 拿 A 的 source id 也读不到原文（不给正文、不确认存在）', textOf(asB, srcA) === '<missing>')

const asGroup = await core.fetch([srcGroup, srcA], 4000, G)
ok('群里读得到群来源', textOf(asGroup, srcGroup).includes('吃饭'))
ok('群里读不到 A 的私聊来源', textOf(asGroup, srcA) === '<missing>')

const artAsB = await core.fetch([artA.artifactId], 4000, B)
ok('B 按 artifact id 也读不到 A 的结论', textOf(artAsB, artA.artifactId) === '<missing>')

const artAsA = await core.fetch([artA.artifactId], 4000, A)
ok('A 自己读得到这条结论', textOf(artAsA, artA.artifactId).includes('面试'))

const noScope = await core.fetch([srcA], 4000)
ok('未声明 Scope（诊断/单测）仍按原样可读', textOf(noScope, srcA).includes('面试'))

const desktop = { surface: 'personal' }
const asDesktop = await core.fetch([srcA], 4000, desktop)
ok('桌面 Surface 读不到 QQ 私聊来源', textOf(asDesktop, srcA) === '<missing>')

// Windows 上 SQLite 还持有文件句柄时 rmSync 会 EPERM：清理失败不该让断言结果变红。
try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  /* 临时目录留给系统清理 */
}
console.log(`\n[fetch-scope] ${passed} 通过 ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)

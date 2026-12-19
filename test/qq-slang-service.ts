// QQ-UI-5：管理入口的词库读写（服务层，不经过 HTTP）。
//
// 验的是「谁能读写到什么」：账号缺失直接 409，对象不合法 400，确认/停用与取词的关系一致。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { QqAdminService } from '../dist/lib/qq-admin-service.js'
import { QqSlangStore } from '../dist/lib/qq-slang.js'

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

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-slang-service-'))
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger })
migrate(opened.db, logger)
const store = new QqSlangStore({ db: opened.db })
// 第 223 轮②：证据受众要核登录账号（这里 selfId=99999），来源必须带可证明账号的会话引用。
opened.db.run("INSERT OR IGNORE INTO contacts (contact_id, persona_id, platform, stable_user_id, display_name, created_at, updated_at) VALUES ('ct_10001','main','qq','10001','对端','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
const insertSource = (id: string, sessionRef: string): void => {
  opened.db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, sender_contact_id, origin, kind, captured_at, created_at)
     VALUES (?, 'main', 'qq', 'private', ?, 'ct_10001', 'external', 'message', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    [id, sessionRef],
  )
}
insertSource('src_1', 'qq-private-99999-10001')
insertSource('src_other_account', 'qq-private-20002-10001')

const settings = {
  overlay: { effective: () => ({ contactLimits: {}, quotaLimits: {}, quotaDefaults: {} }), hostAccess: () => undefined, hostModel: () => undefined, apply: () => {} },
  hostAccess: () => ({ owner: '10001', extra: [] }),
  hostModel: () => ({ provider: 'deepseek', model: 'deepseek-v3' }),
  apply: () => {},
  runtime: { slang: () => store, selfId: () => '99999' },
} as never

const service = new QqAdminService(settings, logger)

const view = (object: string, q = '') =>
  service.slangView({ object, q }) as { status: number; body: Record<string, unknown> }
const save = (payload: Record<string, unknown>) =>
  service.saveSlang(payload, 'host:owner:trusted-fixture') as { status: number; body: Record<string, unknown> }

// ① 空对象：可用但没有词条
const empty = view('private:10001')
ok('空对象可读', empty.status === 200 && empty.body.available === true, empty)
ok('空对象没有词条', Array.isArray(empty.body.items) && (empty.body.items as unknown[]).length === 0, empty.body)

// ② 对象键非法
const bad = view('private:17**22')
ok('脱敏键被拒', bad.status === 400 && bad.body.error === 'invalid-object', bad)
const bad2 = view('all')
ok('全账号请求被拒', bad2.status === 400, bad2)

// ③ 新建：候选态，不进 prompt
const created = save({ action: 'create', object: 'private:10001', term: '大肥鱼', meaning: '群主本人' })
ok('新建成功', created.status === 200, created)
const entryId = String((created.body.entry as Record<string, unknown>).entryId)
ok('新建是候选态', (created.body.entry as Record<string, unknown>).status === 'candidate', created.body.entry)
const beforeConfirm = view('private:10001')
ok('候选态不进 prompt', (beforeConfirm.body.prompt as Record<string, unknown>).count === 0, beforeConfirm.body.prompt)

// ④ 确认：进 prompt
const confirmed = save({ action: 'confirm', object: 'private:10001', entryId, by: 'untrusted-request-field' })
ok('确认成功', confirmed.status === 200 && (confirmed.body.entry as Record<string, unknown>).status === 'confirmed', confirmed)
ok('确认人来自通过验证的请求身份', store.get('99999', 'private:10001', entryId)?.confirmedBy === 'host:owner:trusted-fixture')
const afterConfirm = view('private:10001')
ok('确认后进 prompt', (afterConfirm.body.prompt as Record<string, unknown>).count === 1, afterConfirm.body.prompt)

// ⑤ 停用：不进 prompt，但状态仍是 confirmed
const disabled = save({ action: 'disable', object: 'private:10001', entryId })
ok('停用成功', disabled.status === 200, disabled)
ok('停用不改确认结论', (disabled.body.entry as Record<string, unknown>).status === 'confirmed', disabled.body.entry)
const afterDisable = view('private:10001')
ok('停用后不进 prompt', (afterDisable.body.prompt as Record<string, unknown>).count === 0, afterDisable.body.prompt)
save({ action: 'enable', object: 'private:10001', entryId })

// ⑥ 改解释不撤销确认；搜索能命中释义与别名
const updated = save({ action: 'update', object: 'private:10001', entryId, meaning: '群主本人（不是鱼）', aliases: ['鲸鱼'] })
ok('改解释后仍是确认态', (updated.body.entry as Record<string, unknown>).status === 'confirmed', updated.body.entry)
ok('按释义搜索命中', (view('private:10001', '不是鱼').body.items as unknown[]).length === 1, view('private:10001', '不是鱼').body)
ok('按别名搜索命中', (view('private:10001', '鲸鱼').body.items as unknown[]).length === 1, view('private:10001', '鲸鱼').body)
ok('搜不到时为空', (view('private:10001', '无关词').body.items as unknown[]).length === 0)

// ⑦ 换对象：读不到别人的词条
const other = view('private:10002')
ok('换对象读不到', (other.body.items as unknown[]).length === 0, other.body)

// ⑧ 拒绝：只对候选；已确认的走归档（保留确认结论）
const candidate2 = save({ action: 'create', object: 'private:10001', term: '待拒绝', meaning: 'y' })
const candidate2Id = String((candidate2.body.entry as Record<string, unknown>).entryId)
const rejected = save({ action: 'reject', object: 'private:10001', entryId: candidate2Id })
ok('拒绝候选成功', rejected.status === 200 && (rejected.body.entry as Record<string, unknown>).status === 'rejected', rejected)
const archiveConfirmed = save({ action: 'archive', object: 'private:10001', entryId })
ok('已确认词条走归档', archiveConfirmed.status === 200 && (archiveConfirmed.body.entry as Record<string, unknown>).status === 'archived', archiveConfirmed)
const afterReject = view('private:10001')
ok('拒绝后不进 prompt', (afterReject.body.prompt as Record<string, unknown>).count === 0, afterReject.body.prompt)

// ⑨ 挂证据：只要 sourceId；同对象换登录账号的证据不算
const again = save({ action: 'create', object: 'private:10001', term: '有来源', meaning: 'x' })
const againId = String((again.body.entry as Record<string, unknown>).entryId)
const attach = save({ action: 'attach-evidence', object: 'private:10001', entryId: againId, sourceId: 'src_1' })
ok('挂证据成功', attach.status === 200, attach)
const otherAccount = save({ action: 'attach-evidence', object: 'private:10001', entryId: againId, sourceId: 'src_other_account' })
ok('换账号的证据被拒', otherAccount.status === 409 && otherAccount.body.error === 'evidence-audience-mismatch', otherAccount)
const attached = store.listEvidence('99999', 'private:10001', againId)
ok('证据挂上后可读', attached.length === 1 && attached[0]?.sourceId === 'src_1', attached)
const missingSource = save({ action: 'attach-evidence', object: 'private:10001', entryId: againId })
ok('缺 sourceId 被拒', missingSource.status === 400 && missingSource.body.error === 'source-required', missingSource)

// ⑨b 页面编辑（第 224 轮，GPT 第 1 项）：改词面与释义后「关掉重开」能读回新值；
// 同域重名不生成新记录、原记录与它的证据引用都还在；候选能从页面拒绝。
{
  const page = readFileSync(fileURLToPath(new URL('../src/client/tabs/qq.ts', import.meta.url)), 'utf8')
  ok('页面有编辑入口', page.includes("'lb-slang-edit-' + String(item.entryId)"), page.length)
  ok('页面编辑同时带词面与释义', page.includes("body.term = slangEdit.term.trim()") && page.includes("body.meaning = slangEdit.meaning.trim()"))
  ok('页面候选可拒绝', page.includes("'lb-slang-reject-' + String(item.entryId)") && page.includes("void saveSlang('reject'"))
  ok('页面把重名讲清楚', page.includes('slang-duplicate-term'))

  const created = save({ action: 'create', object: 'private:10001', term: '大肥鱼', meaning: '指的是群主本人' })
  const editId = String((created.body.entry as Record<string, unknown>).entryId)
  save({ action: 'attach-evidence', object: 'private:10001', entryId: editId, sourceId: 'src_1' })
  const renamed = save({ action: 'update', object: 'private:10001', entryId: editId, term: '大肥鱼本鱼', meaning: '指的是群主本人（更正）' })
  ok('改词面与释义成功', renamed.status === 200, renamed)
  // 关掉重开：换一个服务实例，同一库重新读。
  const reopened = new QqAdminService(settings, logger)
  const reread = (reopened.slangView({ object: 'private:10001' }) as { status: number; body: Record<string, unknown> })
  const rereadItem = (reread.body.items as Array<Record<string, unknown>>).find(item => String(item.entryId) === editId)
  ok('重开后读回新词面', rereadItem?.term === '大肥鱼本鱼', rereadItem)
  ok('重开后读回新释义', rereadItem?.meaning === '指的是群主本人（更正）', rereadItem)
  ok('改名没换 entry id', rereadItem?.entryId === editId && store.get('99999', 'private:10001', editId)?.term === '大肥鱼本鱼')
  const stillEvidence = store.listEvidence('99999', 'private:10001', editId)
  ok('改名后证据引用仍完整', stillEvidence.length === 1 && stillEvidence[0]?.sourceId === 'src_1', stillEvidence)

  const squatter = save({ action: 'create', object: 'private:10001', term: '撞名词', meaning: '另一条' })
  const squatterId = String((squatter.body.entry as Record<string, unknown>).entryId)
  const clash = save({ action: 'update', object: 'private:10001', entryId: editId, term: '撞名词' })
  ok('同域重名被拒', clash.status === 409 && clash.body.error === 'slang-duplicate-term', clash)
  const keptOriginal = store.get('99999', 'private:10001', squatterId)
  ok('重名时原记录没动', keptOriginal?.term === '撞名词' && keptOriginal?.entryId === squatterId, keptOriginal)
  ok('重名时自己的词面也没被改掉', store.get('99999', 'private:10001', editId)?.term === '大肥鱼本鱼')
  ok('重名时自己的证据仍在', store.listEvidence('99999', 'private:10001', editId).length === 1)

  const toReject = save({ action: 'create', object: 'private:10001', term: '候选待拒', meaning: 'z' })
  const toRejectId = String((toReject.body.entry as Record<string, unknown>).entryId)
  const pageReject = save({ action: 'reject', object: 'private:10001', entryId: toRejectId })
  ok('候选可从页面拒绝', pageReject.status === 200 && (pageReject.body.entry as Record<string, unknown>).status === 'rejected', pageReject)
}

// ⑩ 账号缺失：409，不回落成 self
const noAccount = new QqAdminService(
  { ...(settings as Record<string, unknown>), runtime: { slang: () => store, selfId: () => null } } as never,
  logger,
)
const blocked = noAccount.slangView({ object: 'private:10001' }) as { status: number; body: Record<string, unknown> }
ok('账号缺失 409', blocked.status === 409 && blocked.body.error === 'account-unknown', blocked)

// ⑪ 词库没挂：available:false
const noStore = new QqAdminService({ ...(settings as Record<string, unknown>), runtime: {} } as never, logger)
const none = noStore.slangView({ object: 'private:10001' }) as { status: number; body: Record<string, unknown> }
ok('没挂词库时 available:false', none.status === 200 && none.body.available === false, none)

try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  // 清理失败不影响结论
}

console.log(`\nqq-slang-service: ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

/**
 * v29.201：**「聊天对象」卡与管理页必须是同一份名单**。
 *
 * 用户现象：在「联系人策略」里加了人，首屏「聊天对象」卡仍然是空的（或只有 Owner）。
 * 根因：对象行按启动时读到的宿主配置 `qqAccessIds` 生成，而管理页写的是覆盖层
 * `qq-overrides.json`——两份名单互不相认。
 *
 * 这个用例验两件事，缺一不可：
 *   1. 语义层：覆盖层有 access 组时，`effective()` 的有效值**盖住**宿主配置
 *      （用真实 `QqSettingsOverlay` + 临时文件跑，不 mock 业务逻辑）。
 *   2. 接线层：`src/index.ts` 的对象行生成与句柄白名单复检**都走**那个有效值，
 *      不再直接用启动时那份快照。
 *
 * 只做源码断言是弱证据，所以第 1 组是真跑的语义验证；第 2 组因为生成函数是插件闭包
 * 内部实现、无法直接实例化，才退成结构断言（和 `test/qq-6c-account-open.ts` 同一口径）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { QqSettingsOverlay } from '../dist/lib/qq-settings-overlay.js'
import { QqAdminService } from '../dist/lib/qq-admin-service.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX_SOURCE = readFileSync(join(HERE, '..', 'src', 'index.ts'), 'utf8')
const QQ_CLIENT_SOURCE = readFileSync(join(HERE, '..', 'src', 'client', 'tabs', 'qq.ts'), 'utf8')

let passed = 0
let failed = 0
function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a === b) {
    passed += 1
    return
  }
  failed += 1
  console.error(`✗ ${name}\n  实际 ${a}\n  预期 ${b}`)
}
function ok(name: string, condition: boolean): void {
  if (condition) {
    passed += 1
    return
  }
  failed += 1
  console.error(`✗ ${name}`)
}

const dir = mkdtempSync(join(tmpdir(), 'lb-ws-access-'))
try {
  const file = join(dir, 'qq-overrides.json')
  const host = { owner: '695115698', extra: [] as string[], groups: ['473972987'] }
  const overlay = new QqSettingsOverlay({ file, logger: { info: () => {}, warn: () => {}, error: () => {} } as never })

  // A1 没有覆盖文件时，有效值 = 宿主配置（不能把空覆盖当成「清空了名单」）。
  {
    const snapshot = overlay.effective(host, { provider: 'p', model: 'm' })
    eq('A1 无覆盖时 owner 取宿主值', snapshot.access.owner, '695115698')
    eq('A1 无覆盖时 accessSource 为 host', snapshot.accessSource, 'host')
  }

  // A2 覆盖层写了 access 组，有效值必须换成覆盖层那份——这就是用户加人后的状态。
  {
    writeFileSync(
      file,
      JSON.stringify({ revision: 21, access: { owner: '3320171744', extra: ['695115698', '2831104467'], groups: ['473972987'] } }),
      'utf8',
    )
    const snapshot = overlay.effective(host, { provider: 'p', model: 'm' })
    eq('A2 覆盖层 owner 盖住宿主值', snapshot.access.owner, '3320171744')
    eq('A2 覆盖层 extra 两项都在', snapshot.access.extra, ['695115698', '2831104467'])
    eq('A2 accessSource 为 overlay', snapshot.accessSource, 'overlay')
  }

  // A3 覆盖层里 owner 自己又被写进 extra 时要去重（否则对象卡会多一行重复的 Owner）。
  {
    writeFileSync(
      file,
      JSON.stringify({ revision: 22, access: { owner: '3320171744', extra: ['3320171744', '695115698'], groups: [] } }),
      'utf8',
    )
    const snapshot = overlay.effective(host, { provider: 'p', model: 'm' })
    eq('A3 extra 里的 owner 被去掉', snapshot.access.extra, ['695115698'])
  }
  {
    const options = { hostAccess: () => host, hostModel: () => ({ provider: 'p', model: 'm' }), apply() {} }
    const service = new QqAdminService({ ...options, overlay })
    const saved = await service.saveAccess({ revision: 22, owner: '10001', extra: ['10002', '10003', '10001', '10003'] })
    eq('B1-01 实际服务回执保留两个不同号码', saved.body.extra, ['10002', '10003'])
    const reopened = new QqAdminService({ ...options, overlay: new QqSettingsOverlay({ file }) })
    eq('B1-01 重新打开实际覆盖文件仍保留两条', reopened.accessView().body.extra, ['10002', '10003'])
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// B 组：接线断言——对象行与句柄复检都必须用 qqEffectiveAccess()。
{
  ok('B1 定义了 qqEffectiveAccess 且读覆盖层', /const qqEffectiveAccess = \(\): \{ owner: string; extra: string\[\]; groups: string\[\] \} => \{[\s\S]*?qqOverlay\.effective\(/.test(INDEX_SOURCE))
  ok('B2 对象行取有效名单', /const access = qqEffectiveAccess\(\)\s*\n\s*push\('private', access\.owner, 'Owner'\)/.test(INDEX_SOURCE))
  ok('B3 对象行的私聊/群也取有效名单', /for \(const id of access\.extra\) push\('private', id, '私聊'\)/.test(INDEX_SOURCE))
  ok('B4 句柄使用桥接运行时授权', /new QqObjectAccess\(\(\) => qqApplyFailedReason === null \? qqBridge : null\)/.test(INDEX_SOURCE))
  ok('B5 对象行不再直接读启动快照', !/push\('private', qqAccessIds\.owner, 'Owner'\)/.test(INDEX_SOURCE))
  ok('B6 句柄复检不再直接读启动快照', !/entry\.id === qqAccessIds\.owner/.test(INDEX_SOURCE))
  ok('B7 覆盖层坏掉时退回启动快照（管理页不被卡死）', /catch \{[\s\S]{0,200}return qqAccessIds/.test(INDEX_SOURCE))
}

// C 组：v29.202 两处收口——「账号与授权」卡要读有效名单，历史失败要说人话。
{
  ok('C1 快照带上有效名单摘要', /let objects = qqWorkspaceObjects\(accountId, members\)/.test(INDEX_SOURCE) && /objects,\s*\n\s*access: qqAccessSummary\(\)/.test(INDEX_SOURCE))
  ok('C2 摘要里的 owner 也脱敏', /ownerMasked: maskQqId\(access\.owner\) \?\? ''/.test(INDEX_SOURCE))
  ok('C3 摘要说明名单来源', /\.accessSource\b/.test(INDEX_SOURCE) && /^\s+source,$/m.test(INDEX_SOURCE))
  ok('C4 宿主说「会话不存在」时翻译成人话', /history-not-found/.test(INDEX_SOURCE) && /这个对象还没有会话/.test(INDEX_SOURCE))
  ok('C5 只对 not found 兜底，其它错误照旧抛', /if \(\/not\\s\*found\/i\.test\(reason\)\) \{/.test(INDEX_SOURCE))
  ok('C6 账号与授权卡优先读快照里的有效名单', /\(workspaceCard as any\)\?\.access \?\? data\?\.allowFrom/.test(QQ_CLIENT_SOURCE))
  ok('C7 账号与授权卡不再只读宿主配置', !/row\('额外授权', `\$\{data\?\.allowFrom\.extraCount/.test(QQ_CLIENT_SOURCE))
  ok('C8 卡上标出名单来源', /row\('名单来源', accessSourceLabel\)/.test(QQ_CLIENT_SOURCE))
}

// D 组（v29.203）：对象行的三态——会话存在性、工作区成员资格、宿主实际选中，必须分开判。
{
  ok('D1 会话 id 走账号化解析，不再手拼', /const sessionId = qqSessionIdFor\(target, accountId\)/.test(INDEX_SOURCE))
  ok('D2 不再用「工作区成员」冒充「会话存在」', !/state: memberIds === null \? 'unknown' : memberIds\.includes\(sessionId\)/.test(INDEX_SOURCE))
  ok('D3 出厂态是 unknown，不预判', /state: 'unknown' as 'unknown' \| 'created' \| 'detached' \| 'none'/.test(INDEX_SOURCE))
  ok('D4 存在性问宿主 filterSessions（一次问全量）', /filterSessions\(\[\{ kind: 'id', values: wanted \}\]\)/.test(INDEX_SOURCE))
  ok('D5 存在且有会话 = created，存在但没进工作区 = detached', /row\.state = exists[\s\S]{0,120}'created'[\s\S]{0,80}'detached'/.test(INDEX_SOURCE))
  ok('D6 确认不存在才是 none', /: 'none'/.test(INDEX_SOURCE) && /row\.state = exists/.test(INDEX_SOURCE))
  ok('D7 查不到就保持 unknown（不猜）', /catch \{\s*\n\s*return\s*\n\s*\}/.test(INDEX_SOURCE))
  ok('D8 快照先完成可访问对象的存在性判定', /await qqMarkObjectExistence\(objects\.filter\(\(row\) => row\.handle !== ''\)\)/.test(INDEX_SOURCE))
  ok(
    'D8b 登录账号未确认时不查存在性（否则会把「查不到」误判成「确认没有会话」）',
    /if \(accountId !== ''\) await qqMarkObjectExistence/.test(INDEX_SOURCE),
  )
  ok('D9 页面区分「已有会话 · 未加入工作区」', /'已有会话 · 未加入工作区'/.test(QQ_CLIENT_SOURCE))
  ok('D10 页面区分「会话状态未核验」', /'会话状态未核验'/.test(QQ_CLIENT_SOURCE))
  ok('D11 只有确认没会话才给「创建并打开」', /const openLabel = item\.state === 'none' \? '创建并打开'/.test(QQ_CLIENT_SOURCE))
  ok('D12 运行管理只有一份对象清单', !QQ_CLIENT_SOURCE.includes('lb-ws-obj-open-') && QQ_CLIENT_SOURCE.includes('lb-obj-open-'))
  ok('D13 打开回执仍不覆盖整张对象列表', /setWorkspaceCard\(\(current: any\) => \(current === null \? partial : \{ \.\.\.current, \.\.\.partial \}\)\)/.test(QQ_CLIENT_SOURCE))
}

if (failed > 0) {
  console.error(`\n${passed} 通过 / ${failed} 失败`)
  process.exit(1)
}
console.log(`qq 工作区名单来源 ${passed} 通过`)

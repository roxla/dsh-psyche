/**
 * QQ-UI-6b 退役后的守卫锁（原「前置验收」对照锁的退役后形态）。
 *
 * 6b 已经把旧控制中心（内嵌 iframe + 它自己的 loopback HTTP 服务）删掉了。
 * 这份锁改成防止「删完之后能力悄悄回退」：对照表里的原生路由必须还在、
 * 共享授权/配置/回执能力必须还在、旧入口不许被谁悄悄加回来。
 *
 * 口径：只读源码字符串，不起服务、不碰库。真实宿主点击归 UI-7。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const ROOT = join(import.meta.dirname, '..')
const read = (relative: string): string => readFileSync(join(ROOT, relative), 'utf8')

function sliceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `找不到起点：${start}`)
  const to = source.indexOf(end, from + start.length)
  assert.ok(to > from, `找不到终点：${end}`)
  return source.slice(from, to)
}

const index = read('src/index.ts')
const qqPage = read('src/client/tabs/qq.ts')
const routes = read('packages/qq/src/business/qq-admin-routes.ts')

let passed = 0
let failed = 0
function ok(name: string, body: () => void): void {
  try {
    body()
    passed += 1
    console.log(`ok ${passed + failed} - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}\n      ${(error as Error).message}`)
  }
}

/** 退役前对照表里的原生落点：现在必须全部还在。 */
const NATIVE_ROUTES: ReadonlyArray<string> = [
  '/api/psyche/qq/admin/access',
  '/api/psyche/qq/admin/access/clear',
  '/api/psyche/qq/admin/access/reapply',
  '/api/psyche/qq/admin/model',
  '/api/psyche/qq/admin/model/clear',
  '/api/psyche/qq/admin/model/efforts',
  '/api/psyche/qq/admin/workspace',
  '/api/psyche/qq/admin/reply-schedules',
  '/api/psyche/qq/admin/snowluma',
  '/api/psyche/qq/admin/bridge',
]

// ── 一、退役真的发生了 ──────────────────────────────────────────────

ok('控制中心的实现与它的旧测试文件都已删除', () => {
  assert.ok(!existsSync(join(ROOT, 'src/lib/qq-control-center.ts')), '实现文件还在')
  assert.ok(!existsSync(join(ROOT, 'test/qq-control-center.ts')), '旧测试文件还在')
})

ok('两条旧入口路由已删除，且没有残留引用', () => {
  assert.ok(!index.includes("path: '/api/psyche/qq/control/open'"), '打开控制中心的路由还在')
  assert.ok(!index.includes("path: '/api/psyche/qq/control/embed'"), '内嵌控制中心的路由还在')
  for (const token of ['ensureQqControl', 'QqControlCenter', 'qqControl']) {
    assert.ok(!index.includes(token), `src/index.ts 里还残留 ${token}`)
  }
})

ok('客户端不再请求旧入口，也不再有 iframe 容器', () => {
  assert.ok(!qqPage.includes('/api/psyche/qq/control/embed'), 'QQ 页还在请求内嵌控制中心')
  assert.ok(!qqPage.includes("id: 'qq-control-center'"), 'QQ 页还在渲染控制中心 iframe')
})

ok('源码里不再有旧控制中心的一次性令牌头', () => {
  assert.ok(!index.includes('x-control-token'), '宿主侧还带着旧控制中心的令牌头')
  assert.ok(!qqPage.includes('x-control-token'), '客户端还带着旧控制中心的令牌头')
})

// ── 二、能力没有净损失：对照表里的原生落点必须都在 ──────────────────

ok('对照表的 10 个原生管理路由全部还在', () => {
  assert.ok(index.includes('...createQqAdminRoutes<HttpRequest, HttpResponse>'), '宿主没注册独立包路由')
  for (const path of NATIVE_ROUTES) {
    assert.ok(routes.includes(`route('${path.replace('/api/psyche/qq/admin/', '')}',`), `原生侧没有 ${path}（对照表里的落点）`)
  }
})

ok('原生管理路由仍只做「闸门 + 形状转换」，保存/校验都在共享服务里', () => {
  for (const path of NATIVE_ROUTES) {
    const start = routes.indexOf(`route('${path.replace('/api/psyche/qq/admin/', '')}',`)
    const end = routes.indexOf('\n    route(', start + 1)
    const body = routes.slice(start, end > 0 ? end : undefined)
    assert.ok(body.includes('withService(') && index.includes('return ensureQqAdmin()'), `${path} 没走共享 admin 服务`)
    assert.ok(!body.includes('.prepare('), `${path} 自己写了 SQL`)
  }
})

ok('装配回执只剩原生出口，视图函数仍只有一份', () => {
  const receipt = read('src/lib/assembly-receipt.ts')
  assert.equal(receipt.match(/export function assemblyReceiptView/g)?.length, 1, '视图函数被复制了')
  const start = index.indexOf("path: '/api/psyche/assemblies'")
  assert.ok(start > 0, '原生没有装配回执出口')
  const end = index.indexOf('\n      },', start)
  const body = index.slice(start, end > 0 ? end : start + 2000)
  assert.ok(body.includes('guardAdmin('), '原生回执出口没走管理闸门')
  assert.ok(!qqPage.includes('/api/diagnostics/assemblies'), 'QQ 页还在直接读旧回执接口')
})

ok('SnowLuma 目录持久化仍在宿主侧，原生「打开 WebUI」仍在', () => {
  const hostSetDir = sliceBetween(index, 'const setQqSnowlumaDir = (dir: string): void => {', 'const openLocalUrl =')
  assert.ok(hostSetDir.includes('writeSnowlumaDirFile(stateDir, dir)'), '宿主侧不再持久化 SnowLuma 目录')
  assert.ok(hostSetDir.includes('snowlumaStateDir()'), '宿主侧写的不是同一个状态目录')
  assert.ok(index.includes('openBrowser: openLocalUrl'), '原生侧「打开 WebUI」的出口丢了')
})

ok('管理令牌仍只在内存里，不落盘', () => {
  const auth = read('src/lib/qq-admin-auth.ts')
  assert.ok(!auth.includes('writeFileSync'), '令牌开始落盘了')
  assert.ok(auth.includes('randomBytes(32).toString(')
    || auth.includes("randomBytes(32).toString('"), '令牌生成方式变了')
})

// ── 三、共享能力与替代物都还在 ─────────────────────────────────────

ok('CAS 仍只有一处，原生写入口仍经 overlay', () => {
  const overlay = read('packages/qq/src/business/qq-settings-overlay.ts')
  assert.equal(overlay.match(/expectedRevision !== raw\.revision/g)?.length, 1, 'CAS 判断被复制成两份')
  const service = read('packages/qq/src/business/qq-admin-service.ts')
  assert.ok(service.includes('await settings.overlay.saveAccess('), 'admin 服务没经 overlay 写访问控制')
})

ok('「最近动作」的替代物仍在（持久化审计 + 运行日志）', () => {
  const behavior = read('src/lib/behavior.ts')
  assert.ok(behavior.includes('config-audit.jsonl'), '持久化配置审计不见了')
  assert.ok(qqPage.includes('运行日志'), 'QQ 页的运行日志入口不见了')
})

ok('每个原生管理路由都过 guardAdmin（授权仍是一道闸门）', () => {
  const admin = sliceBetween(index, '...createQqAdminRoutes<HttpRequest, HttpResponse>', 'readBody: readJsonBody')
  assert.match(admin, /if \(!guardAdmin\(request, response, \{ method \}\)\) return null/u)
  assert.ok(admin.includes('authenticatedOwner(request)'))
  assert.match(routes, /options\.owner\(request, response, method\)\s+if \(!owner\) return/u)
  assert.ok(NATIVE_ROUTES.every(path => routes.includes(`route('${path.replace('/api/psyche/qq/admin/', '')}',`)))
})

console.log(`\n[qq-6b-preflight] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

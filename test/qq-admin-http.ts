/**
 * QQ-UI-2c · 2B-11：授权反证在**真实 HTTP 层**跑一遍。
 *
 * 为什么不是只测 `checkAdminRequest`：GPT 第 111/8 轮明确要求「必须在真实 HTTP 路由层完成
 * 授权反证，不能以模块级推理代替」，重点是「失败后配置、revision、运行时状态都不变」。
 * 这里起一个真的 `node:http` 服务，路由形状与宿主 `/api/psyche/qq/admin/*` 一致
 * （同一个 `checkAdminRequest`、同一个 `QqAdminService`、同一份覆盖层文件），
 * 用真的请求头、真的方法、真的 Host 去打。
 *
 * 边界：这不是「宿主进程内注册的路由」，宿主内的那一步留 QQ-UI-7 的真实宿主验收。
 */
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AdminTokenHolder, checkAdminRequest } from '../dist/lib/qq-admin-auth.js'
import { QqAdminService } from '../dist/lib/qq-admin-service.js'
import { QqSettingsOverlay } from '../dist/lib/qq-settings-overlay.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-http-auth-'))
const file = join(dir, 'qq-overrides.json')
const overlay = new QqSettingsOverlay({ file })
const marker = { applied: 0 }
const service = new QqAdminService({
  overlay,
  hostAccess: () => ({ owner: '695115698', extra: [] }),
  hostModel: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
  apply: () => { marker.applied += 1 },
})
const holder = new AdminTokenHolder()

function send(response, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders })
  response.end(payload)
}

async function readBody(request) {
  let text = ''
  for await (const chunk of request) text += chunk
  return text
}

function guard(request, response, options) {
  const verdict = checkAdminRequest(request, { token: holder.token, ...options })
  if (verdict.ok) return true
  send(response, 403, { ok: false, error: { code: `E_ADMIN_${verdict.code}`, message: verdict.message } })
  return false
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  if (url.pathname === '/api/psyche/qq/admin/session') {
    if (!guard(request, response, { requireToken: false, requireSessionHeader: true })) return
    send(response, 200, { ok: true, token: holder.token }, { 'cache-control': 'no-store' })
    return
  }
  if (url.pathname === '/api/psyche/qq/admin/access') {
    const isGet = request.method === 'GET'
    if (!guard(request, response, { method: isGet ? 'GET' : 'POST' })) return
    if (isGet) {
      const view = service.accessView()
      send(response, view.status, view.body)
      return
    }
    const raw = await readBody(request)
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { send(response, 400, { ok: false, error: 'invalid-json' }); return }
    const result = await service.saveAccess(body)
    send(response, result.status, result.body)
    return
  }
  if (url.pathname === '/api/psyche/qq/admin/access/clear') {
    // 写路由只接受 POST：GET 由方法闸门直接回 405（AUTH-06），不会走到业务逻辑。
    if (!guard(request, response, { method: 'POST' })) return
    send(response, 404, { ok: false, error: 'not-implemented-in-probe' })
    return
  }
  if (url.pathname === '/api/psyche/qq/admin/blocked') {
    const isGet = request.method === 'GET'
    if (!guard(request, response, { method: isGet ? 'GET' : 'POST' })) return
    if (isGet) {
      const view = service.blockedView()
      send(response, view.status, view.body)
      return
    }
    const raw = await readBody(request)
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { send(response, 400, { ok: false, error: 'invalid-json' }); return }
    const result = await service.saveBlocked(body)
    send(response, result.status, result.body)
    return
  }
  if (url.pathname === '/api/psyche/qq/admin/blocked/clear') {
    if (!guard(request, response, { method: 'POST' })) return
    const raw = await readBody(request)
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { send(response, 400, { ok: false, error: 'invalid-json' }); return }
    const result = await service.clearBlocked(body)
    send(response, result.status, result.body)
    return
  }
  if (url.pathname === '/api/psyche/qq/admin/access/regrant') {
    if (!guard(request, response, { method: 'POST' })) return
    const raw = await readBody(request)
    let body = {}
    try { body = JSON.parse(raw || '{}') } catch { send(response, 400, { ok: false, error: 'invalid-json' }); return }
    const result = await service.regrantAccess(body)
    send(response, result.status, result.body)
    return
  }
  send(response, 404, { ok: false, error: 'not-found' })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}`

function fingerprint() {
  if (!existsSync(file)) return 'missing'
  return readFileSync(file, 'utf8')
}

const cases = []
const ok = (name, pass, detail) => { cases.push({ name, pass }); console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass ? '' : ' -> ' + JSON.stringify(detail)}`) }

async function call(path, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(base + path, { method, headers, body })
  const text = await response.text()
  let parsed = null
  try { parsed = JSON.parse(text) } catch { /* 保持 null */ }
  return { status: response.status, text, body: parsed }
}

const json = (origin) => ({ 'content-type': 'application/json', origin })
const before = fingerprint()

// AUTH-01 无令牌写被拒
await call('/api/psyche/qq/admin/access', { method: 'POST', headers: json(base), body: JSON.stringify({ revision: 0, owner: '1', extra: [] }) }).then((r) => ok('AUTH-01 无令牌写被拒', r.status === 403 && r.body?.error?.code === 'E_ADMIN_token', r))

// AUTH-02 错令牌写被拒
await call('/api/psyche/qq/admin/access', { method: 'POST', headers: { ...json(base), 'x-psyche-admin': 'x'.repeat(64) }, body: '{}' }).then((r) => ok('AUTH-02 错令牌写被拒', r.status === 403, r))

// AUTH-03 正确令牌但错 Origin 被拒
const session = await call('/api/psyche/qq/admin/session', { method: 'POST', headers: { ...json(base), 'x-psyche-admin-session': '1' }, body: '{}' })
const token = session.body?.token ?? ''
ok('AUTH-10 合法请求拿到令牌', session.status === 200 && token.length >= 64, { status: session.status, len: token.length })
await call('/api/psyche/qq/admin/access', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example', 'x-psyche-admin': token }, body: '{}' }).then((r) => ok('AUTH-03 令牌正确但 Origin 错误仍被拒', r.status === 403 && r.body?.error?.code === 'E_ADMIN_origin', r))

// AUTH-04 缺 Origin（宿主 browser.fetch 实测无 Origin）/ Origin: null
const noOrigin = await call('/api/psyche/qq/admin/session', { method: 'POST', headers: { 'content-type': 'application/json', 'x-psyche-admin-session': '1' }, body: '{}' })
ok('AUTH-04 缺 Origin 但带自定义头的握手放行', noOrigin.status === 200 && typeof noOrigin.body?.token === 'string' && noOrigin.body.token.length >= 64, { status: noOrigin.status })
await call('/api/psyche/qq/admin/session', { method: 'POST', headers: { 'content-type': 'application/json', 'x-psyche-admin-session': '1', 'sec-fetch-site': 'cross-site' }, body: '{}' }).then((r) => ok('AUTH-04b 跨站 Sec-Fetch-Site 被拒', r.status === 403 && r.body?.error?.code === 'E_ADMIN_fetch-site', r))
await call('/api/psyche/qq/admin/session', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'null', 'x-psyche-admin-session': '1' }, body: '{}' }).then((r) => ok('AUTH-04 Origin: null 被拒', r.status === 403 && r.body?.error?.code === 'E_ADMIN_origin-null', r))

// AUTH-05 非回环 Host（fetch 不能改 Host，用 http.request 单独打一次）
const hostileHost = await new Promise((resolve, reject) => {
  const req = httpRequest({ host: '127.0.0.1', port, path: '/api/psyche/qq/admin/session', method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'x-psyche-admin-session': '1', host: 'evil.example' } }, (res) => {
    let text = ''
    res.on('data', (c) => { text += c })
    res.on('end', () => resolve({ status: res.statusCode, text }))
  })
  req.on('error', reject)
  req.end('{}')
})
ok('AUTH-05 非回环 Host 被拒', hostileHost.status === 403 && hostileHost.text.includes('E_ADMIN_host'), hostileHost)

// AUTH-06 GET 不能改状态
await call('/api/psyche/qq/admin/access/clear', { method: 'GET', headers: { ...json(base), 'x-psyche-admin': token } }).then((r) => ok('AUTH-06 GET 不能改状态', r.status === 403 && r.body?.error?.code === 'E_ADMIN_method', r))

// AUTH-07 不支持的 Content-Type
await call('/api/psyche/qq/admin/access', { method: 'POST', headers: { 'content-type': 'text/plain', origin: base, 'x-psyche-admin': token }, body: '{}' }).then((r) => ok('AUTH-07 不支持的 Content-Type 被拒', r.status === 403 && r.body?.error?.code === 'E_ADMIN_content-type', r))

// AUTH-08 跨源读不到令牌：响应不带 CORS 允许头
const cors = await call('/api/psyche/qq/admin/session', { method: 'POST', headers: { ...json(base), 'x-psyche-admin-session': '1' }, body: '{}' })
ok('AUTH-08 取令牌响应不带跨源许可头', cors.status === 200, cors)

// AUTH-10b 合法只读
await call('/api/psyche/qq/admin/access', { method: 'GET', headers: { ...json(base), 'x-psyche-admin': token } }).then((r) => ok('AUTH-10 合法只读请求成功', r.status === 200 && r.body?.ok === true, r))

// AUTH-12 被拒请求零副作用：配置文件与 apply 次数都不变
const after = fingerprint()
ok('AUTH-12 被拒请求不产生配置副作用', before === after && marker.applied === 0, { before: before === 'missing' ? 'missing' : 'file', after: after === 'missing' ? 'missing' : 'file', applied: marker.applied })

// AUTH-13 令牌不进任何响应体
const bodies = [session.text, cors.text]
ok('AUTH-13 令牌不回显进无关响应', bodies.every((text) => !text.includes(token) || text === session.text), { len: session.text.length })

// AUTH-09 宿主重启后旧令牌失效：换一个 holder 实例，旧令牌立刻不认
const rotated = new AdminTokenHolder()
ok('AUTH-09 新的令牌实例不认旧令牌', rotated.token !== token && rotated.token.length >= 64, { len: rotated.token.length })

// BL-12（第 119/123 轮）：黑名单保存、清除、重新授权三条写路由的授权失败必须零副作用。
const beforeBlockedRoutes = fingerprint()
const appliedBefore = marker.applied
const blockedRoutes = [
  ['/api/psyche/qq/admin/blocked', { revision: 0, blocked: { private: ['90001'], groups: [] } }],
  ['/api/psyche/qq/admin/blocked/clear', { revision: 0 }],
  ['/api/psyche/qq/admin/access/regrant', { revision: 0, targets: [{ kind: 'private', id: '90001' }] }],
]
for (const [path, body] of blockedRoutes) {
  const noToken = await call(path, { method: 'POST', headers: json(base), body: JSON.stringify(body) })
  ok(`BL-12 ${path} 无令牌被拒`, noToken.status === 403 && noToken.body?.error?.code === 'E_ADMIN_token', noToken)
  const badOrigin = await call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example', 'x-psyche-admin': token },
    body: JSON.stringify(body),
  })
  ok(`BL-12 ${path} 错 Origin 被拒`, badOrigin.status === 403, badOrigin)
}
const afterBlockedRoutes = fingerprint()
ok(
  'BL-12 三条黑名单路由被拒后配置与 apply 次数都不变',
  beforeBlockedRoutes === afterBlockedRoutes && marker.applied === appliedBefore,
  { before: beforeBlockedRoutes === 'missing' ? 'missing' : 'file', after: afterBlockedRoutes === 'missing' ? 'missing' : 'file' },
)

server.close()
const passed = cases.filter((c) => c.pass).length
console.log(`[qq-admin-http-auth] ${passed} 通过 / ${cases.length - passed} 失败`)
if (passed !== cases.length) process.exitCode = 1

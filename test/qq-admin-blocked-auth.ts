// v29.200：管理路由授权极性的**行为层**验收（真实 HTTP + 真实覆盖层文件）。
//
// 与 test/qq-guard-polarity.ts 的分工：
//   · 那边盯宿主路由的调用点写法（`if (!guardAdmin(...)) return`）——这是缺陷真正的发生地；
//   · 这边盯「被拒时业务调用为零、配置与 revision 不变；合法请求只完成一次」这条肉眼可验的语义。
// 两条合起来，才能说「授权被拒不会误清黑名单」是站得住的。
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { QqConnectionControl } from '../dist/lib/qq-business-lifecycle.js'
import { ManagedProcess } from '../dist/lib/managed-process.js'
import { AdminTokenHolder, checkAdminRequest } from '../dist/lib/qq-admin-auth.js'
import { QqAdminService } from '../dist/lib/qq-admin-service.js'
import { QqSettingsOverlay } from '../dist/lib/qq-settings-overlay.js'
import { createQqAdminRoutes } from 'dsh-psyche-qq/business/qq-admin-routes'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-blocked-auth-'))
const file = join(dir, 'qq-overrides.json')
const overlay = new QqSettingsOverlay({ file })
const holder = new AdminTokenHolder()
const calls = { blockedView: 0, clearBlocked: 0 }

let workspaceWrites = 0
let waitForWorkspace = async (): Promise<void> => {}
const workspaceWrite = async (assertOwner: () => void) => {
  await waitForWorkspace()
  assertOwner()
  workspaceWrites++
}
const connection = new QqConnectionControl()
let onDrain: () => void = () => {}
let starts = 0
let reconnects = 0
const reconcile = async () => {
  if (!connection.paused) starts++
  await Promise.resolve()
  onDrain()
}
const manager = new ManagedProcess('fixture')
const fixture = { name: 'fixture', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 3000)'], cwd: dir }
const service = new QqAdminService({
  runtime: { bridge: {
    connect: current => connection.resume(current, reconcile),
    reconnect: current => connection.resume(current, reconcile, () => { reconnects++ }),
    disconnect: () => connection.pause(),
    snapshot: () => null,
  }, snowluma: {
    dir: () => dir,
    setDir: () => assert.fail(),
    openBrowser: () => assert.fail(),
    manager: {
      start: () => assert.fail(),
      restart: (_spec, current) => manager.restart(fixture, current),
      stop: () => manager.stop(),
    },
  }, workspace: {
    snapshot: async () => ({}),
    rename: async (_title, assertOwner) => { await workspaceWrite(assertOwner); return {} },
    openObject: async (_handle, assertOwner) => {
      await workspaceWrite(assertOwner)
      return { sessionId: 'qq-private-fixture', created: true }
    },
  } },
  overlay,
  hostAccess: () => ({ owner: '695115698', extra: [], groups: [] }),
  hostModel: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
  apply: () => {},
})

const originalView = service.blockedView.bind(service)
service.blockedView = () => {
  calls.blockedView += 1
  return originalView()
}
const originalClear = service.clearBlocked.bind(service)
service.clearBlocked = async (body: unknown) => {
  calls.clearBlocked += 1
  return originalClear(body)
}

function send(response: any, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

/** 与宿主 src/index.ts 的 guardAdmin 同语义：返回 true = 放行；被拒时自己写 403。 */
function guard(request: any, response: any, options: Record<string, unknown>): boolean {
  const verdict = checkAdminRequest(request, { token: holder.token, ...options } as any)
  if (verdict.ok) return true
  send(response, 403, { ok: false, error: { code: `E_ADMIN_${verdict.code}`, message: verdict.message } })
  return false
}

async function readBody(request: any): Promise<string> {
  let text = ''
  for await (const chunk of request) text += chunk
  return text
}

let authorizationCurrent = true
let onLoadService: () => void = () => {}
const routes = createQqAdminRoutes<{ method?: string; url?: string }, any>({
  owner(request, response, method) {
    if (!guard(request, response, { method })) return null
    return { id: 'host:owner:trusted-fixture', isCurrent: () => authorizationCurrent }
  },
  send,
  noStore() {},
  readBody: async request => JSON.parse((await readBody(request)).trim() || '{}'),
  async service() { onLoadService(); return service },
  providerSwitch: null,
  async switchProvider() { assert.fail('blocked fixture has no provider') },
  async pauseProvider() { assert.fail('blocked fixture has no provider') },
  async diagnostics() { assert.fail('blocked fixture has no diagnostics') },
  issueSlangHandle() { return '' },
  resolveSlangHandle() { throw new Error('missing handle') },
})
const server = createServer(async (request, response) => {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  const route = routes.find(item => item.path === pathname)
  if (route) { await route.handler(request, response); return }
  send(response, 404, { ok: false })
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
const port = (server.address() as any).port
const base = `http://127.0.0.1:${port}`

interface Reply { status: number; body: any }
function call(path: string, method: string, headers: Record<string, string> = {}, payload?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = payload === undefined ? '' : JSON.stringify(payload)
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        // checkAdminRequest 只认 JSON；不带 content-type 会先在 content-type 那道被拒。
        'content-type': 'application/json',
        ...(data === '' ? {} : { 'content-length': String(Buffer.byteLength(data)) }),
        ...headers,
      },
    }, (response) => {
      let text = ''
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => {
        let body: any = null
        try { body = text === '' ? null : JSON.parse(text) } catch { body = text }
        resolve({ status: response.statusCode ?? 0, body })
      })
    })
    request.on('error', reject)
    if (data !== '') request.write(data)
    request.end()
  })
}

const revisionOf = (): number => {
  const raw = readFileSync(file, 'utf8')
  const parsed = JSON.parse(raw) as { revision?: number }
  return typeof parsed.revision === 'number' ? parsed.revision : -1
}
const bytesOf = (): string => readFileSync(file, 'utf8')

// 先在覆盖层里放一条黑名单：后面「被拒不能改它」才有东西可验。
const seeded = await service.saveBlocked({ revision: 0, blocked: { private: ['10009'], groups: [] } })
assert.equal(seeded.status, 200, `种子黑名单没写进去：${JSON.stringify(seeded.body)}`)
const seededBytes = bytesOf()
const seededRevision = revisionOf()
assert.ok(seededRevision >= 1, '黑名单没写进覆盖层，测试前提不成立')

// BA-01：不带令牌读黑名单 → 403，业务零调用，文件与 revision 不变。
await test('BA-01 无令牌 GET /blocked：403 且 blockedView 零调用', async () => {
  calls.blockedView = 0
  const reply = await call('/api/psyche/qq/admin/blocked', 'GET')
  assert.equal(reply.status, 403)
  assert.equal(calls.blockedView, 0)
  assert.equal(bytesOf(), seededBytes)
  assert.equal(revisionOf(), seededRevision)
})

// BA-02：错令牌清黑名单 → 403，业务零调用，文件与 revision 不变（这正是「授权写反会误清」的检查点）。
await test('BA-02 错令牌 POST /blocked/clear：403 且 clearBlocked 零调用、文件字节不变', async () => {
  calls.clearBlocked = 0
  const reply = await call('/api/psyche/qq/admin/blocked/clear', 'POST', { 'x-psyche-admin': 'wrong-token' }, {})
  assert.equal(reply.status, 403)
  assert.equal(calls.clearBlocked, 0)
  assert.equal(bytesOf(), seededBytes)
  assert.equal(revisionOf(), seededRevision)
})

// BA-03：方法不对（GET 打 clear）→ 403，业务依然零调用。
await test('BA-03 GET 打 /blocked/clear：403 且不碰黑名单', async () => {
  calls.clearBlocked = 0
  const reply = await call('/api/psyche/qq/admin/blocked/clear', 'GET', { 'x-psyche-admin': holder.token })
  assert.equal(reply.status, 403)
  assert.equal(calls.clearBlocked, 0)
  assert.equal(revisionOf(), seededRevision)
})

// BA-04：合法令牌读黑名单 → 200，业务恰好一次。
await test('BA-04 合法令牌 GET /blocked：200 且 blockedView 恰好一次', async () => {
  calls.blockedView = 0
  const reply = await call('/api/psyche/qq/admin/blocked', 'GET', { 'x-psyche-admin': holder.token })
  assert.equal(reply.status, 200)
  assert.equal(calls.blockedView, 1)
  assert.deepEqual(reply.body?.blocked, { private: ['10009'], groups: [] })
})

// BA-05：合法令牌清黑名单 → 200，业务恰好一次，revision 前进一位，名单真的空了。
await test('BA-05 合法令牌 POST /blocked/clear：200、只执行一次、revision 前进', async () => {
  calls.clearBlocked = 0
  const reply = await call('/api/psyche/qq/admin/blocked/clear', 'POST', { 'x-psyche-admin': holder.token }, { revision: revisionOf() })
  assert.equal(reply.status, 200)
  assert.equal(calls.clearBlocked, 1)
  assert.equal(revisionOf(), seededRevision + 1)
  const view = service.blockedView()
  assert.deepEqual((view.body as any).blocked, { private: [], groups: [] })
})

// BA-06：清完之后列表里确实没有 10009 了（防止「200 但没清」）。
await test('BA-06 清完之后 10009 不在黑名单里', async () => {
  const view = service.blockedView().body as any
  assert.deepEqual(view.blocked, { private: [], groups: [] })
})

await test('BA-07 等待服务时撤回权限，真实路由禁止修改配置', async () => {
  const revision = revisionOf()
  const before = bytesOf()
  calls.clearBlocked = 0
  onLoadService = () => { authorizationCurrent = false }
  try {
    const reply = await call('/api/psyche/qq/admin/blocked/clear', 'POST', { 'x-psyche-admin': holder.token }, { revision })
    assert.equal(reply.status, 403)
    assert.equal(calls.clearBlocked, 0)
    assert.equal(bytesOf(), before)
    assert.equal(revisionOf(), revision)
  } finally {
    authorizationCurrent = true
    onLoadService = () => {}
  }
})

await test('BA-08 打开与改名在宿主读取期间撤权，写入前重新核验', async () => {
  for (const command of [{ action: 'open', handle: 'AbCdEfGhIjKlMnOpQrStUv' }, { title: '临时工作区' }]) {
    const post = () => call('/api/psyche/qq/admin/workspace', 'POST', { 'x-psyche-admin': holder.token }, command)
    const before = workspaceWrites
    let entered = false
    waitForWorkspace = async () => { await Promise.resolve(); entered = true; authorizationCurrent = false }
    try {
      const denied = await post()
      assert.ok(entered)
      assert.equal(denied.status, 403)
      assert.equal(workspaceWrites, before)
    } finally {
      authorizationCurrent = true
      waitForWorkspace = async () => {}
    }
    assert.equal((await post()).status, 200)
    assert.equal(workspaceWrites, before + 1)
  }
})

const adminPost = (path: string, action: string) => call('/api/psyche/qq/admin/' + path, 'POST',
  { 'x-psyche-admin': holder.token }, { action, confirm: true })

await test('BA-09 等待断开期间撤权保持暂停，重连期间撤权不再调用 reconnectNow', async () => {
  connection.pause()
  onDrain = () => { authorizationCurrent = false }
  try {
    assert.equal((await adminPost('bridge', 'connect')).status, 403)
    assert.equal(starts, 0)
    assert.equal(connection.paused, true)
    authorizationCurrent = true
    onDrain = () => {}
    assert.equal((await adminPost('bridge', 'connect')).status, 200)
    assert.equal(starts, 1)
    onDrain = () => { authorizationCurrent = false }
    assert.equal((await adminPost('bridge', 'reconnect')).status, 403)
    assert.equal(reconnects, 0)
  } finally {
    authorizationCurrent = true
    onDrain = () => {}
  }
  assert.equal((await adminPost('bridge', 'reconnect')).status, 200)
  assert.equal(reconnects, 1)
})

await test('BA-10 新的暂停使先前等待中的连接失效', async () => {
  connection.pause()
  const before = starts
  const pending = connection.resume(() => true, reconcile)
  connection.pause()
  await assert.rejects(pending, /QQ_CONNECTION_SUPERSEDED/)
  assert.equal(starts, before)
  assert.equal(connection.paused, true)
})

await test('BA-11 重启仅管理测试子进程，停止后撤权阻止再启动', async () => {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@snowluma/runtime' }))
  writeFileSync(join(dir, 'launcher.sh'), '')
  const stop = manager.stop.bind(manager)
  try {
    assert.equal(manager.start(fixture).ok, true)
    const pid = manager.snapshot().pid
    assert.ok(pid)
    assert.equal((await manager.restart(fixture, () => false)).error, 'E_OWNER_RESULT_EXPIRED')
    assert.equal(manager.snapshot().pid, pid)
    manager.stop = async () => {
      const result = await stop()
      authorizationCurrent = false
      return result
    }
    const denied = await adminPost('snowluma', 'restart')
    assert.equal(denied.status, 403)
    assert.equal(manager.running, false)
    assert.equal(manager.logs().filter(line => line.text.startsWith('start ')).length, 1)
    authorizationCurrent = true
    manager.stop = stop
    assert.equal((await adminPost('snowluma', 'restart')).status, 200)
    assert.equal((await adminPost('snowluma', 'restart')).status, 200)
    assert.ok(manager.snapshot().pid)
    assert.equal(manager.logs().filter(line => line.text.startsWith('start ')).length, 3)
  } finally {
    manager.stop = stop
    authorizationCurrent = true
    if (manager.running) await stop()
  }
})

server.close()
rmSync(dir, { recursive: true, force: true })
console.log(`\n[qq-admin-blocked-auth] ${passed} 通过 / 0 失败`)

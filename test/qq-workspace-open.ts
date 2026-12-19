/**
 * QQ-UI-6c 第 2 项：白名单对象的「点开」入口（服务层）。
 *
 * 只验服务端的收口：句柄缺失/形态不对要 400、缺 runtime 要 503、合法句柄原样交给 runtime
 * 并回报 `created`、runtime 报错时把原文带回页面（句柄失效要能被读出来，不能变成静默 500）。
 * 真正的 `session/create`、账号绑定与去重都在宿主/插件实例里，不在这一层假装能验。
 */
import assert from 'node:assert/strict'
import { QqAdminService } from '../dist/lib/qq-admin-service.js'
import type { QqAdminRuntime } from '../dist/lib/qq-admin-service.js'

let passed = 0
let failed = 0
const ok = (label: string, condition: boolean): void => {
  if (condition) {
    passed += 1
    console.log(`  ok ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}`)
  }
}

const settings = (runtime?: QqAdminRuntime): any => ({
  overlay: null,
  hostAccess: () => null,
  hostModel: () => null,
  apply: () => {},
  catalog: null,
  runtime,
})

const HANDLE = 'AbCdEfGhIjKlMnOpQrStUv'

const serviceWithout = new QqAdminService(settings())
const missing = await serviceWithout.workspaceOpenObject({ handle: HANDLE })
ok('O1 没有 runtime 时回 503（不是 500）', missing.status === 503)
ok('O2 503 带 available:false', (missing.body as any).available === false)

let seen = ''
const opened: string[] = []
const runtime: QqAdminRuntime = {
  workspace: {
    snapshot: async () => ({}),
    rename: async () => ({}),
    openObject: async (handle: string) => {
      seen = handle
      opened.push(handle)
      return { sessionId: 'qq-private-10001', created: opened.length === 1 }
    },
  },
} as unknown as QqAdminRuntime
const service = new QqAdminService(settings(runtime))

const empty = await service.workspaceOpenObject({})
ok('O3 缺句柄回 400', empty.status === 400)
ok('O4 缺句柄带 handle-invalid', (empty.body as any).error === 'handle-invalid')

const malformed = await service.workspaceOpenObject({ handle: 'private:10001' })
ok('O5 非句柄形态（带冒号/原号）回 400', malformed.status === 400)

const tooShort = await service.workspaceOpenObject({ handle: 'short' })
ok('O6 过短串回 400', tooShort.status === 400)

const first = await service.workspaceOpenObject({ handle: HANDLE })
ok('O7 合法句柄回 200', first.status === 200)
ok('O8 句柄原样交给 runtime（不解码、不改写）', seen === HANDLE)
ok('O9 首次打开回报 created:true', (first.body as any).created === true)
ok('O10 会话 id 带回页面', (first.body as any).sessionId === 'qq-private-10001')

const second = await service.workspaceOpenObject({ handle: HANDLE })
ok('O11 再次打开回报 created:false（幂等）', (second.body as any).created === false)

const boom = new QqAdminService(
  settings({
    workspace: {
      snapshot: async () => ({}),
      rename: async () => ({}),
      openObject: async () => {
        throw new Error('句柄已失效，请刷新列表')
      },
    },
  } as unknown as QqAdminRuntime),
)
const stale = await boom.workspaceOpenObject({ handle: HANDLE })
ok('O12 句柄失效回 400 且带可读原因', stale.status === 400 && /句柄已失效/.test(String((stale.body as any).message)))

assert.equal(failed, 0)
console.log(`[qq-workspace-open] ${passed} passed, ${failed} failed`)

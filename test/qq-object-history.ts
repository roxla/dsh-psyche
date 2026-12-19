/**
 * v29.198：QQ 管理页「看历史」的服务层收口。
 *
 * 只验这一层能验的：句柄形态、limit 夹取、缺 runtime 回 503、runtime 原样收到
 * (handle, limit)、失败原因带回页面。真正的会话日志读取在插件实例里（走宿主的
 * sessionQuery），不在这一层假装能验；「不建会话」由 runtime 只实现 readHistory 证明。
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
const HISTORY = {
  sessionId: 'qq-private-<acct>-10001',
  kind: 'private',
  total: 2,
  messages: [
    { seq: 1, at: 1_700_000_000_000, role: 'user', text: '在吗' },
    { seq: 2, at: 1_700_000_001_000, role: 'assistant', text: '在的' },
  ],
}

// H1/H2：没有 runtime（或没实现 readHistory）时必须是 503，不是 500。
const noRuntime = new QqAdminService(settings())
const unavailable = await noRuntime.workspaceObjectHistory({ handle: HANDLE })
ok('H1 没有 runtime 时回 503', unavailable.status === 503)
ok('H2 503 带 available:false', (unavailable.body as any).available === false)

let seenHandle = ''
let seenLimit = 0
const runtime = {
  workspace: {
    snapshot: async () => ({}),
    rename: async () => ({}),
    // 故意不实现 openObject：本用例要证明「看历史」这条路不需要建会话。
    readHistory: async (handle: string, limit: number) => {
      seenHandle = handle
      seenLimit = limit
      return HISTORY
    },
  },
} as unknown as QqAdminRuntime
const service = new QqAdminService(settings(runtime))

const missing = await service.workspaceObjectHistory({})
ok('H3 缺句柄回 400', missing.status === 400)
ok('H4 缺句柄带 handle-invalid', (missing.body as any).error === 'handle-invalid')

const malformed = await service.workspaceObjectHistory({ handle: 'private:10001' })
ok('H5 非句柄形态（原号/带冒号）回 400', malformed.status === 400)

const tooShort = await service.workspaceObjectHistory({ handle: 'short' })
ok('H6 过短串回 400', tooShort.status === 400)

const first = await service.workspaceObjectHistory({ handle: HANDLE })
ok('H7 合法句柄回 200', first.status === 200)
ok('H8 句柄原样交给 runtime', seenHandle === HANDLE)
ok('H9 默认 limit 是 50', seenLimit === 50)
ok('H10 历史原样带回页面（sessionId）', (first.body as any).sessionId === HISTORY.sessionId)
ok('H11 消息条数带回页面', Array.isArray((first.body as any).messages) && (first.body as any).messages.length === 2)
ok('H12 角色与正文没有被改写', (first.body as any).messages[0].text === '在吗' && (first.body as any).messages[1].role === 'assistant')

await service.workspaceObjectHistory({ handle: HANDLE, limit: '3' })
ok('H13 页面传 limit 时原样生效', seenLimit === 3)
await service.workspaceObjectHistory({ handle: HANDLE, limit: '9999' })
ok('H14 limit 上限夹到 200', seenLimit === 200)
await service.workspaceObjectHistory({ handle: HANDLE, limit: '-5' })
ok('H15 limit 下限夹到 1', seenLimit === 1)
await service.workspaceObjectHistory({ handle: HANDLE, limit: 'abc' })
ok('H16 非法 limit 退回 50', seenLimit === 50)

// H17：句柄失效/切号这类原因必须能读出来，而不是静默 500。
const boom = new QqAdminService(
  settings({
    workspace: {
      snapshot: async () => ({}),
      rename: async () => ({}),
      readHistory: async () => {
        throw new Error('登录账号已切换，请刷新列表')
      },
    },
  } as unknown as QqAdminRuntime),
)
const stale = await boom.workspaceObjectHistory({ handle: HANDLE })
ok('H17 失败回 400 且带可读原因', stale.status === 400 && /登录账号已切换/.test(String((stale.body as any).message)))

assert.equal(failed, 0)
console.log(`[qq-object-history] ${passed} passed, ${failed} failed`)

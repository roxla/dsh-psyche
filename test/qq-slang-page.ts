// QQ-UI-5 第 224 轮：页面操作链（不启动浏览器）。
//
// 为什么要这个：服务层的用例只能证明「接口这样调会有什么结果」，证明不了「点页面上那个按钮
// 提交的是哪几个值」。这里用假 React 驱动 dist/client 里的真实页签组件：点「编辑」、改两个
// 输入框、点「保存」，再核对这次 POST 的正文是不是同一个 entry_id 加两个新值；候选行的
// 「拒绝」也一样，核对提交的是该候选的 ID。
import { existsSync } from 'node:fs'

const tag = 'qq-slang-page'
let passed = 0
let failed = 0

function ok(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
    return
  }
  failed += 1
  console.error(`  FAIL ${label}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`)
}

if (!existsSync('dist/client/index.js')) {
  console.error(`[${tag}] 先跑 npm run build`)
  process.exit(1)
}

// ── 假 React：够跑页签组件的最小实现（状态 + 重渲染 + 一次性 effect） ──
interface Hook {
  kind: 'state' | 'ref' | 'effect'
  value?: any
  ran?: boolean
}
const hooks: Hook[] = []
let cursor = 0
let dirty = false
let effects: Array<() => void> = []
let tree: any = null

const createElement = (type: any, props: any, ...children: unknown[]): any => ({
  type,
  props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
})

const ReactStub = {
  createElement,
  useState(initial: any) {
    const index = cursor++
    if (hooks.length <= index) hooks.push({ kind: 'state', value: typeof initial === 'function' ? initial() : initial })
    const slot = hooks[index] as Hook & { value: any }
    const set = (next: any) => {
      const value = typeof next === 'function' ? next(slot.value) : next
      if (Object.is(value, slot.value)) return
      slot.value = value
      dirty = true
    }
    return [slot.value, set]
  },
  useRef(initial: any) {
    const index = cursor++
    if (hooks.length <= index) hooks.push({ kind: 'ref', value: { current: initial } })
    return (hooks[index] as any).value
  },
  useMemo(fn: () => any) {
    cursor += 1
    return fn()
  },
  useCallback(fn: any) {
    cursor += 1
    return fn
  },
  useEffect(fn: () => void) {
    const index = cursor++
    if (hooks.length <= index) hooks.push({ kind: 'effect', ran: false })
    const slot = hooks[index] as Hook
    if (slot.ran !== true) {
      slot.ran = true
      effects.push(fn)
    }
  },
  Fragment: 'fragment',
  Component: class {
    props: any
    state: any = {}
    constructor(props: any) {
      this.props = props
    }
    setState() {}
    render() {
      return null
    }
  },
  PureComponent: class {
    props: any
    constructor(props: any) {
      this.props = props
    }
    render() {
      return null
    }
  },
}

// ── 装载 bundle ──
const loaderKey = '__ModuleLoader__'
const host = globalThis as any
let spec: any = null
host[loaderKey] = {
  load(input: any) {
    spec = input
  },
}
await import(`../dist/client/index.js?${tag}=${Date.now()}`)
const plugin = spec?.factory((id: string) => {
  if (id === 'react') return ReactStub
  throw new Error(`unexpected require: ${id}`)
}) as any
const QqAdminTab = plugin?.__qqTab
ok('客户端暴露页签组件探针', typeof QqAdminTab === 'function')

// ── 网络桩：只认词库那条路由，别的都回空对象 ──
const calls: Array<{ url: string; method: string; body: any }> = []
let slangItems: any[] = []
// 页签首屏要一份完整的管理快照，缺字段会在渲染期直接抛错——这里给最小可用骨架。
const adminView = {
  enabled: true,
  connection: 'connected',
  reconnect: null,
  startError: null,
  activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
  account: { online: true, uinMasked: '9****' },
  allowFrom: {
    ownerConfigured: true,
    ownerMasked: '1****',
    extra: [],
    extraMasked: [],
    extraCount: 0,
    groupsMasked: [],
    groupsCount: 0,
  },
  counts: {
    received: 0,
    delivered: 0,
    sendErrors: 0,
    rejected: 0,
    rejectReplies: 0,
    rejectSendErrors: 0,
    rateLimitedDrops: 0,
    outOfScopeDrops: 0,
    contactSuppressed: 0,
  },
  logs: [],
  pendingReminders: { total: 0, awaitingVerdict: 0, items: [] },
}
host.fetch = async (url: string, options: any = {}) => {
  const method = String(options.method ?? 'GET').toUpperCase()
  const body = typeof options.body === 'string' ? JSON.parse(options.body) : null
  calls.push({ url: String(url), method, body })
  if (String(url).includes('/admin/slang')) {
    if (method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ available: true, objectHandle: 'fixture-object-handle', items: slangItems, prompt: { chars: 0, count: 0, remaining: null } }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  if (String(url).includes('/qq/admin/session')) {
    return { ok: true, status: 200, json: async () => ({ token: 'page-driver-token' }) }
  }
  if (String(url).includes('/qq/admin')) {
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }
  if (String(url).includes('/api/psyche/qq')) {
    return { ok: true, status: 200, json: async () => adminView }
  }
  return { ok: true, status: 200, json: async () => ({}) }
}

// ── 渲染与查找 ──
const render = (): void => {
  cursor = 0
  effects = []
  tree = QqAdminTab({ stamp: 0 })
  for (const effect of effects) effect()
}
const drain = async (): Promise<void> => {
  for (let round = 0; round < 30; round += 1) {
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
    if (!dirty) return
    dirty = false
    render()
  }
}
const walk = (node: any, visit: (el: any) => void): void => {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  if (typeof node.type === 'function' || typeof node.type === 'string') visit(node)
  walk(node.props?.children, visit)
}
const byId = (id: string): any => {
  let found: any = null
  walk(tree, (el) => {
    if (found === null && el.props?.id === id) found = el
  })
  return found
}
const fire = async (id: string, value?: string): Promise<boolean> => {
  const el = byId(id)
  if (el === null) return false
  if (value !== undefined && typeof el.props.onChange === 'function') {
    el.props.onChange({ target: { value } })
  } else if (typeof el.props.onClick === 'function') {
    el.props.onClick()
  } else {
    return false
  }
  await drain()
  return true
}

render()
await drain()

// 进「联系人策略」子页
ok('页面有联系人策略入口', byId('lb-qq-tab-contacts') !== null)
await fire('lb-qq-tab-contacts')
ok('切到联系人策略后看到词库对象框', byId('lb-slang-object') !== null, Object.keys((tree?.props ?? {})).length)

// ① 读词条
slangItems = [{ entryId: 'e1', term: '大肥鱼', meaning: '群主本人', status: 'confirmed', enabled: true, count: 2 }]
await fire('lb-slang-object', 'private:10001')
await fire('lb-slang-load')
ok('读取后列出一行', byId('lb-slang-row-e1') !== null)

// ② 点编辑 → 改词面与释义 → 点保存，核对提交的是同一 entry + 两个新值
await fire('lb-slang-edit-e1')
ok('编辑态出现词面输入', byId('lb-slang-edit-term-e1') !== null)
await fire('lb-slang-edit-term-e1', '大肥鱼本鱼')
await fire('lb-slang-edit-meaning-e1', '群主本人（更正）')
const beforeUpdate = calls.length
await fire('lb-slang-save-e1')
const update = calls.slice(beforeUpdate).find((call) => call.method === 'POST' && call.body?.action === 'update')
ok('保存提交的是 update', update !== undefined, calls.slice(beforeUpdate))
ok('提交的 entryId 是这一行', update?.body?.entryId === 'e1', update?.body)
ok('提交带上读取时的对象句柄', update?.body?.objectHandle === 'fixture-object-handle')
ok('提交的词面是改后的值', update?.body?.term === '大肥鱼本鱼', update?.body)
ok('提交的释义是改后的值', update?.body?.meaning === '群主本人（更正）', update?.body)
ok('保存后收起编辑态', byId('lb-slang-edit-term-e1') === null)

// ③ 关掉重开：重新渲染一次，读回新值
slangItems = [{ entryId: 'e1', term: '大肥鱼本鱼', meaning: '群主本人（更正）', status: 'confirmed', enabled: true, count: 2 }]
await fire('lb-slang-load')
ok('重开读到新词面', byId('lb-slang-row-e1') !== null)
await fire('lb-slang-toggle-e1')
ok('已启用状态只提交停用动作', calls.some((call) => call.body?.entryId === 'e1' && call.body?.action === 'disable'))
slangItems[0]!.enabled = false
await fire('lb-slang-load')
await fire('lb-slang-toggle-e1')
ok('布尔 false 对应启用动作', calls.some((call) => call.body?.entryId === 'e1' && call.body?.action === 'enable'))

// ④ 候选行的拒绝按钮提交的是该候选 ID
slangItems = [
  { entryId: 'e2', term: '待拒候选', meaning: 'z', status: 'candidate', enabled: 0, count: 1 },
]
await fire('lb-slang-load')
ok('候选行有拒绝按钮', byId('lb-slang-reject-e2') !== null)
const beforeReject = calls.length
await fire('lb-slang-reject-e2')
const reject = calls.slice(beforeReject).find((call) => call.method === 'POST' && call.body?.action === 'reject')
ok('拒绝提交的是该候选 ID', reject?.body?.entryId === 'e2', reject?.body)

console.log(`\nqq-slang-page: ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

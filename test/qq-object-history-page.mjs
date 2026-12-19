// v29.198：QQ 管理页「对象列表在首屏 + 看历史」的行为验收。
// 只驱动 dist/client/index.js（与 qq-contacts-objects.mjs 同一套假 React 装置），不改生产源码。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { openRunningQqPanel } from './helpers/running-panel.mjs'

let passed = 0
const failures = []
function ok(name, value) { if (value) passed++; else failures.push(name); console.log(`  ${value ? 'ok' : 'FAIL'} ${name}`) }
function eq(name, actual, expected) { ok(`${name}：${JSON.stringify(actual)}`, JSON.stringify(actual) === JSON.stringify(expected)) }

let active
const React = {
  Component: class {}, Fragment: Symbol('Fragment'),
  createElement(type, props, ...children) { return { type, props: { ...props, children } } },
  useState(initial) { const r = active, i = r.cursor++; if (!(i in r.slots)) r.slots[i] = typeof initial === 'function' ? initial() : initial; return [r.slots[i], next => { r.slots[i] = typeof next === 'function' ? next(r.slots[i]) : next; r.dirty = true }] },
  useRef(initial) { const r = active, i = r.cursor++; return r.slots[i] ??= { current: initial } },
  useEffect(fn, deps) { const r = active, i = r.cursor++, old = r.slots[i]; if (!old || !deps || deps.some((d, j) => d !== old.deps[j])) { r.slots[i] = { deps, cleanup: old?.cleanup }; r.effects.push(() => { r.slots[i].cleanup?.(); r.slots[i].cleanup = fn() }) } },
  useMemo(fn, deps) { const r = active, i = r.cursor++, old = r.slots[i]; if (!old || !deps || deps.some((d, j) => d !== old.deps[j])) r.slots[i] = { deps, value: fn() }; return r.slots[i].value },
}
function mount(fn, props = {}) {
  const r = { slots: [], cursor: 0, effects: [], dirty: true, tree: null, props,
    render() { let loops = 0; do { if (++loops > 30) throw Error('render loop'); this.dirty = false; this.cursor = 0; active = this; this.tree = fn(this.props); const effects = this.effects.splice(0); for (const f of effects) f() } while (this.dirty); return this.tree },
  }; r.render(); return r
}
function find(tree, predicate) {
  if (!tree || typeof tree !== 'object') return null
  if (Array.isArray(tree)) { for (const n of tree) { const result = find(n, predicate); if (result) return result } return null }
  if (predicate(tree)) return tree
  return find(tree.props?.children, predicate)
}
function collect(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) { for (const n of tree) collect(n, predicate, out); return out }
  if (predicate(tree)) out.push(tree)
  collect(tree.props?.children, predicate, out)
  return out
}
const deepText = node => {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(deepText).join('')
  return deepText(node.props?.children)
}
const byId = (tree, id) => find(tree, n => n.props?.id === id)

function createPage() {
  const requests = []
  let next = 0, plugin, Page
  const doc = { activeElement: null, getElementById() { return null }, querySelector() { return null } }
  const context = {
    console, AbortController, URLSearchParams,
    document: doc,
    setInterval() { return ++next }, clearInterval() {},
    setTimeout() { return ++next }, clearTimeout() {},
    fetch(url, options = {}) { return new Promise((resolve, reject) => requests.push({ url: String(url), options, resolve, reject })) },
    __ModuleLoader__: { load(spec) { plugin = spec.factory(() => React) } },
  }
  vm.runInNewContext(readFileSync('dist/client/index.js', 'utf8'), context)
  plugin.apply({ slots: { inject(_name, cb) { return cb() }, register(meta, component) { if (meta.name === 'main') Page = component; return () => {} } } })
  const unwrapHost = el => { let node = el; while (node && node.type?.prototype?.render) node = Array.isArray(node.props.children) ? node.props.children[0] : node.props.children; return node }
  const child = unwrapHost(Page({}).props.children[0])
  const page = mount(child.type)
  const open = id => { find(page.render(), n => n.props?.id === 'lb-tab-' + id).props.onClick(); page.render() }
  const settle = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); page.render() }
  const reply = async (request, body, status = 200) => { request.resolve({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body }); await settle() }
  return { page, requests, open, settle, reply }
}

const HANDLE = 'AbCdEfGhIjKlMnOpQrStUv'
const WORKSPACE = {
  ok: true, available: true, state: 'ready', dir: 'D:/project/psyche',
  selfId: '10001',
  objects: [
    { handle: HANDLE, label: 'Owner · 1****01', kind: 'private', state: 'created' },
    { handle: 'ZyXwVuTsRqPoNmLkJiHgFe', label: '分组 · 1****22', kind: 'group', state: 'none' },
  ],
}
const HISTORY = {
  ok: true,
  sessionId: 'qq-private-10001-170001',
  kind: 'private',
  total: 3,
  messages: [
    { seq: 1, at: 1_700_000_000_000, role: 'user', text: '在吗' },
    { seq: 2, at: 1_700_000_001_000, role: 'assistant', text: '在的' },
  ],
}

const historyState = { fail: false, urls: [] }
const answer = (url, options = {}) => {
  const method = String(options.method ?? 'GET').toUpperCase()
  if (url.includes('/qq/admin/session-history')) {
    historyState.urls.push(url)
    if (historyState.fail) return { status: 400, body: { ok: false, error: 'history-unavailable', message: '登录账号已切换，请刷新列表' } }
    return HISTORY
  }
  // 管理页所有写/读都先换一次内存令牌；漏了这条，页面拿不到 token，历史请求根本发不出去。
  if (url.includes('/qq/admin/session') && !url.includes('session-history')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/reply-schedules')) return { ok: true, available: true, revision: 1, items: [] }
  if (url.includes('/qq/admin/reply-status')) return { ok: true, available: true, status: 'applied', items: [] }
  if (url.includes('/qq/admin/contact-limits')) return { ok: true, available: true, applied: true, items: [] }
  if (url.includes('/qq/diagnostics')) return { ok: true, items: [] }
  if (url.includes('/qq/admin/access')) return { ok: true, available: true, revision: 1, owner: '10001', extra: [], groups: [], source: 'host' }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/qq/admin/snowluma')) return { ok: true, available: true, dir: 'D:/SnowLuma' }
  if (url.includes('/qq/admin/quota')) return { ok: true, available: true, verified: true, defaults: {}, items: [] }
  if (url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) return WORKSPACE
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected',
      account: { uinMasked: '1****01', nickname: 'x', online: true },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****01', extraCount: 0, extraMasked: [], groupsCount: 0, groupsMasked: [] },
      counts: { received: 0, delivered: 0, sendErrors: 0, rejected: 0, rejectReplies: 0, rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0 },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
      logs: [], pendingReminders: { items: [], available: true },
      blocked: { available: true, counts: { private: 0, groups: 0 }, items: [] },
      workspace: WORKSPACE,
    }
  }
  return { ok: true }
}
const flush = async ({ p }) => {
  for (let guard = 0; guard < 120 && p.requests.length > 0; guard++) {
    const request = p.requests.shift()
    const raw = answer(request.url, request.options ?? {})
    const shaped = raw && typeof raw === 'object' && typeof raw.status === 'number' && 'body' in raw ? raw : { status: 200, body: raw }
    await p.reply(request, shaped.body, shaped.status)
  }
  return p.requests.length
}

const p = createPage()
await openRunningQqPanel(p)
const node = find(p.page.render(), n => n.type?.name === 'QqAdminTab')
if (!node) throw new Error('QqAdminTab not mounted')
const qq = mount(node.type, node.props)
const env = { p, qq }
for (let round = 0; round < 6; round++) { await flush(env); qq.render() }

// 一、首屏（默认「运行管理」）就该看到对象清单，且每行都有「打开会话」和「看历史」。
const screen = deepText(qq.render())
ok(`默认页出现「聊天对象」：${screen.includes('聊天对象')}`, screen.includes('聊天对象'))
ok(`默认页写出对象个数：${screen.includes('白名单对象')}`, screen.includes('白名单对象'))
ok('首行有「打开会话」按钮', byId(qq.render(), `lb-obj-open-${HANDLE}`) !== null)
ok('首行有「看历史」按钮', byId(qq.render(), `lb-obj-history-${HANDLE}`) !== null)
ok('尚未创建的对象写「创建并打开」', deepText(byId(qq.render(), 'lb-obj-row-ZyXwVuTsRqPoNmLkJiHgFe') ?? '') !== '')
ok('已有会话的对象标「已有会话」', deepText(byId(qq.render(), `lb-obj-row-${HANDLE}`) ?? '').includes('已有会话'))
eq('没点历史时不显示历史卡', byId(qq.render(), 'lb-obj-history-close'), null)

// 二、点「看历史」：只发一条只读 GET，不碰 workspace 的 POST。
byId(qq.render(), `lb-obj-history-${HANDLE}`).props.onClick()
await p.settle()
for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
eq('只发了一次历史请求', historyState.urls.length, 1)
ok(`历史请求带句柄与 limit：${historyState.urls[0]}`, historyState.urls[0].includes(`handle=${HANDLE}`) && historyState.urls[0].includes('limit=50'))
const historyText = deepText(qq.render())
ok(`历史卡显示对象名：${historyText.includes('Owner')}`, historyText.includes('Owner') && historyText.includes('会话历史'))
ok(`历史卡显示会话 id：${historyText.includes(HISTORY.sessionId)}`, historyText.includes(HISTORY.sessionId))
ok(`历史卡写着记录条数：${historyText.includes('3 条')}`, historyText.includes('3 条'))
ok('历史行带角色：对方', historyText.includes('对方'))
ok('历史行带正文', historyText.includes('在吗') && historyText.includes('在的'))
ok('历史行有稳定 id', byId(qq.render(), 'lb-obj-history-row-1') !== null)

// 三、关闭历史：卡片消失，请求不再增长。
byId(qq.render(), 'lb-obj-history-close').props.onClick()
qq.render()
eq('关闭后历史卡消失', byId(qq.render(), 'lb-obj-history-close'), null)
eq('关闭不发新请求', historyState.urls.length, 1)

// 四、失败要能读出来，而不是空卡。
historyState.fail = true
byId(qq.render(), `lb-obj-history-${HANDLE}`).props.onClick()
await p.settle()
for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
const failText = deepText(byId(qq.render(), 'lb-obj-history-error') ?? '')
ok(`失败原因显示在卡里：${failText}`, failText.includes('登录账号已切换'))

console.log(`\n[qq-object-history-page] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length) {
  for (const name of failures) console.log(`  - ${name}`)
  process.exitCode = 1
}

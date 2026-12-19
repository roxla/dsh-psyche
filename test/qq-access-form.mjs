// v29.199：QQ 管理页两个回归——对象清单的数据源、白名单输入的草稿与服务端跳过。
// 用户 m01351 原话：「聊天对象里面没有数据，我在联系人那里添加了也没出现在这，
// 另外，聊天白名单中我添加第二个后输入框中没显示第二个的，还是只有第一个的。」
// 只驱动 dist/client/index.js（与 qq-object-history-page.mjs 同一套假 React 装置）。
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
    { handle: HANDLE, label: 'Owner · 1****01', kind: 'private', state: 'none' },
    { handle: 'ZyXwVuTsRqPoNmLkJiHgFe', label: '私聊 · 1****22', kind: 'private', state: 'none' },
  ],
}

const ACCESS = { ok: true, available: true, revision: 7, owner: '10001', extra: ['10002'], groups: [], source: 'overlay', hasOverride: true }
const state = { workspaceUrls: [], accessGets: 0, accessPosts: [], access: { ...ACCESS } }

const answer = (url, options = {}) => {
  const method = String(options.method ?? 'GET').toUpperCase()
  if (url.includes('/qq/admin/session') && !url.includes('session-history')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/workspace')) { state.workspaceUrls.push(url); return WORKSPACE }
  if (url.includes('/qq/workspace')) { state.workspaceUrls.push(url); return { ok: true, available: true, state: 'ready' } }
  if (url.includes('/qq/admin/access/reapply')) {
    state.rechecked = true
    return { ok: true, peers: ['private:10002'] }
  }
  if (url.includes('/qq/admin/access/clear')) { state.access = { ...ACCESS, extra: [], hasOverride: false }; return state.access }
  if (url.includes('/qq/admin/access')) {
    if (method === 'POST') {
      const body = JSON.parse(String(options.body ?? '{}'))
      state.accessPosts.push(body)
      // 与服务端 normalizeQqAccess 同口径：等于 Owner 的、重复的号码会被丢掉（这才是页面要说明的那件事）。
      const owner = String(body.owner ?? '')
      const seen = new Set()
      const extra = []
      for (const id of body.extra ?? []) {
        if (id === '' || id === owner || seen.has(id)) continue
        seen.add(id)
        extra.push(id)
      }
      state.access = { ...ACCESS, revision: (state.access.revision ?? 7) + 1, owner, extra, groups: body.groups ?? [] }
      return state.access
    }
    state.accessGets += 1
    return state.access
  }
  if (url.includes('/qq/admin/reply-schedules')) return { ok: true, available: true, revision: 1, items: [] }
  if (url.includes('/qq/admin/reply-status')) return { ok: true, available: true, status: 'applied', items: [] }
  if (url.includes('/qq/admin/contact-limits')) return { ok: true, available: true, applied: true, items: [] }
  if (url.includes('/qq/diagnostics')) return { ok: true, items: [] }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/qq/admin/snowluma')) return { ok: true, available: true, dir: 'D:/SnowLuma' }
  if (url.includes('/qq/admin/quota')) return { ok: true, available: true, verified: true, defaults: {}, items: [] }
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected',
      protocol: { profile: 'onebot11', accountVerification: 'verified',
        access: state.rechecked ? { state: 'ready', pending: 0 } : { state: 'pending', pending: 1 } },
      account: { uinMasked: '1****01', nickname: 'x', online: true, selfId: '10001' },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****01', extraCount: 1, extraMasked: ['1****02'], groupsCount: 0, groupsMasked: [] },
      access: { owner: '10001', extra: ['10002'], groups: [] },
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

// 一、对象清单必须来自管理接口——只读路由回的宿主卡里没有 objects。
ok(`对象卡读的是管理接口：${state.workspaceUrls[0] ?? ''}`, state.workspaceUrls.some(url => url.includes('/qq/admin/workspace')))
ok('对象卡没有退回只读路由', !state.workspaceUrls.some(url => url.includes('/api/psyche/qq/workspace')))
const firstScreen = deepText(qq.render())
ok(`首屏对象卡列出了 Owner 行：${firstScreen.includes('1****01')}`, firstScreen.includes('1****01'))
ok('首屏对象卡不再写「名单是空的」', !firstScreen.includes('名单是空的'))

// 二、进联系人策略：草稿一变就提示「未保存」，自动刷新不许回填。
const extraBox = () => byId(qq.render(), 'lb-access-extra')
const openSection = id => { byId(qq.render(), 'lb-qq-tab-' + id).props.onClick(); qq.render() }
openSection('contacts')
for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
eq('进入联系人策略后读了一次名单', state.accessGets, 1)
eq('名单输入框回填当前值', extraBox()?.props.value, '10002')

ok('显示待确认状态', deepText(qq.render()).includes('1 个对象待确认'))
find(qq.render(), n => n.type === 'button' && deepText(n) === '重新校验').props.onClick()
for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
ok('校验后重新读取状态', state.rechecked && !deepText(qq.render()).includes('1 个对象待确认'))
ok('校验结果显示数量', deepText(qq.render()).includes('已重新校验 1 个对象的授权'))
const reread = find(qq.render(), n => n.type === 'button' && deepText(n) === '重新读取')
reread.props.onClick()
await p.settle()
const staleIndex = p.requests.findIndex((request) => request.url.endsWith('/qq/admin/access') && request.options.method === 'GET')
ok('第一份名单刷新已在飞', staleIndex >= 0)
const [stale] = p.requests.splice(staleIndex, 1)

extraBox().props.onChange({ target: { value: '10002\n10003' } })
qq.render()
ok('刚敲的号码留在输入框里', String(extraBox()?.props.value ?? '').includes('10003'))
ok('出现「有未保存的修改」提示', deepText(qq.render()).includes('名单有未保存的修改'))

// 三、切走再切回：不重新回填，草稿还在（这就是用户看到的「第二个不见了」）。
const getsBefore = state.accessGets
openSection('ops'); openSection('contacts')
for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
eq('有未保存修改时不重读名单', state.accessGets, getsBefore)
ok('切回后草稿仍在', String(extraBox()?.props.value ?? '').includes('10003'))

// 四、保存：Owner 的号码写进私聊名单会被服务端跳过，页面必须说出来，不能只显示「已保存」。
extraBox().props.onChange({ target: { value: '10002\n10003\n10001' } })
qq.render()
const saveButton = find(qq.render(), n => n.type === 'button' && deepText(n) === '保存名单')
saveButton.props.onClick()
await p.settle()
for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
eq('保存把用户输入原样提交（规范化在服务端）', state.accessPosts.length > 0 ? state.accessPosts[0].extra : null, ['10002', '10003', '10001'])
const noteText = deepText(qq.render())
ok(`说明哪一条没写进名单：${noteText.includes('10001（与 Owner 相同')}`, noteText.includes('10001（与 Owner 相同'))
ok('保存后不再提示未保存', !noteText.includes('名单有未保存的修改'))
eq('保存后输入框剩两条', String(extraBox()?.props.value ?? ''), '10002\n10003')
await p.reply(stale, ACCESS)
qq.render()
eq('B1-01 迟到的单号码 GET 不能覆盖保存回执', extraBox()?.props.value, '10002\n10003')
find(qq.render(), n => n.type === 'button' && deepText(n) === '重新读取').props.onClick()
await p.settle()
for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
eq('B1-01 显式读回仍有两个号码', extraBox()?.props.value, '10002\n10003')

console.log(`\n[qq-access-form] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length) {
  for (const name of failures) console.log(`  - ${name}`)
  process.exitCode = 1
}

// v29.200：QQ 管理页的四类竞态/表单回归（只驱动 dist/client/index.js，不改生产源码）。
//   Q1 迟到的历史响应不得覆盖新对象（标题 B、正文 A 的那种错位）；
//   Q2 关掉历史卡后，在飞的响应不得把卡片重新填出来；
//   Q3 打开会话只回 {ok,created,sessionId}，不得把对象列表整张抹掉，并且要重读一次快照；
//   Q4 默认额度只改「分钟」时，提交体里不能带 maxPerDay / timeZone（否则清掉每日额度）；
//   Q5 一格都没改就点保存，不发请求、给一句「没有修改」。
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
  const settle = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); page.render() }
  const reply = async (request, body, status = 200) => { request.resolve({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body }); await settle() }
  const open = id => { find(page.render(), n => n.props?.id === 'lb-tab-' + id).props.onClick(); page.render() }
  return { page, requests, settle, reply, open }
}

const HANDLE_A = 'AbCdEfGhIjKlMnOpQrStUv'
const HANDLE_B = 'ZyXwVuTsRqPoNmLkJiHgFe'
const WORKSPACE = {
  ok: true, available: true, state: 'ready', dir: 'D:/project/psyche', selfId: '10001',
  objects: [
    { handle: HANDLE_A, label: 'Owner · 1****01', kind: 'private', state: 'created' },
    { handle: HANDLE_B, label: '分组 · 1****22', kind: 'group', state: 'none' },
  ],
}
const historyOf = (sessionId, text) => ({
  ok: true, sessionId, kind: 'private', total: 1,
  messages: [{ seq: 1, at: 1_700_000_000_000, role: 'user', text }],
})
const QUOTA_7 = {
  ok: true, available: true, verified: true, revision: 7,
  defaults: { maxPerMinute: { value: 30 }, maxPerDay: { value: 50 }, timeZone: { value: 'Asia/Shanghai' } },
  items: [],
}
const QUOTA_8 = {
  ok: true, available: true, verified: true, revision: 8,
  defaults: { maxPerMinute: { value: 40 }, maxPerDay: { value: 50 }, timeZone: { value: 'Asia/Shanghai' } },
  items: [],
}

const seen = { historyUrls: [], quotaPosts: [] }
const quotaState = { view: QUOTA_7 }
const answer = (url, options = {}) => {
  const method = String(options.method ?? 'GET').toUpperCase()
  if (url.includes('/qq/admin/session-history')) { seen.historyUrls.push(url); return historyOf('unused', 'x') }
  if (url.includes('/qq/admin/session') && !url.includes('session-history')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/reply-schedules')) return { ok: true, available: true, revision: 1, items: [] }
  if (url.includes('/qq/admin/reply-status')) return { ok: true, available: true, status: 'applied', items: [] }
  if (url.includes('/qq/admin/contact-limits')) return { ok: true, available: true, applied: true, items: [] }
  if (url.includes('/qq/admin/access')) return { ok: true, available: true, revision: 1, owner: '10001', extra: [], groups: [], source: 'host' }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/qq/admin/snowluma')) return { ok: true, available: true, dir: 'D:/SnowLuma' }
  if (url.includes('/qq/admin/quota')) { if (method === 'POST') seen.quotaPosts.push(JSON.parse(options.body ?? '{}')); return quotaState.view }
  if (url.includes('/qq/diagnostics')) return { ok: true, items: [] }
  if ((url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) && method === 'POST') return { ok: true, created: true, sessionId: 'qq-private-10001-170001' }
  if (url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) return WORKSPACE
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected',
      account: { uinMasked: '1****01', nickname: 'x', online: true },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****01', extraCount: 0, extraMasked: [], groupsCount: 0, groupsMasked: [] },
      counts: { received: 0, delivered: 0, sendErrors: 0, rejected: 0, rejectReplies: 0, rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0 },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null }, logs: [],
      pendingReminders: { items: [], available: true },
      blocked: { available: true, counts: { private: 0, groups: 0 }, items: [] },
      workspace: WORKSPACE,
    }
  }
  return { ok: true }
}
const drain = async (p, qq, rounds = 6) => {
  for (let round = 0; round < rounds; round++) {
    while (p.requests.length > 0) {
      const request = p.requests.shift()
      await p.reply(request, answer(request.url, request.options ?? {}))
    }
    qq.render()
    await p.settle()
  }
}

const p = createPage()
await openRunningQqPanel(p)
const node = find(p.page.render(), n => n.type?.name === 'QqAdminTab')
if (!node) throw new Error('QqAdminTab not mounted')
const qq = mount(node.type, node.props)
for (let i = 0; i < 8; i++) await drain(p, qq, 1)

// —— Q1 迟到的历史响应不得覆盖新对象 ——
byId(qq.render(), `lb-obj-history-${HANDLE_A}`).props.onClick()
await p.settle()
byId(qq.render(), `lb-obj-history-${HANDLE_B}`).props.onClick()
await p.settle()
eq('两次点击各发一条历史请求', p.requests.filter(r => r.url.includes('/qq/admin/session-history')).length, 2)
const lateA = p.requests.findIndex(r => r.url.includes(HANDLE_A))
const liveB = p.requests.findIndex(r => r.url.includes(HANDLE_B))
ok('A 的请求先到、B 的请求后到', lateA >= 0 && liveB > lateA)
const requestA = p.requests.splice(lateA, 1)[0]
const indexB = p.requests.findIndex(r => r.url === requestA.url ? false : r.url.includes(HANDLE_B))
const requestB = p.requests.splice(indexB, 1)[0]
await p.reply(requestB, historyOf('qq-private-10001-BBB', '这是 B 的正文'))
eq('B 的响应照常显示', deepText(qq.render()).includes('qq-private-10001-BBB'), true)
await p.reply(requestA, historyOf('qq-private-10001-AAA', '这是 A 的正文'))
const afterLate = deepText(qq.render())
ok('迟到的 A 不得覆盖 B 的会话 id', !afterLate.includes('qq-private-10001-AAA'))
ok('迟到的 A 不得覆盖 B 的正文', !afterLate.includes('这是 A 的正文'))
ok('B 的内容仍在', afterLate.includes('qq-private-10001-BBB') && afterLate.includes('这是 B 的正文'))
byId(qq.render(), 'lb-obj-history-close').props.onClick()
qq.render()

// —— Q2 关掉卡片后，在飞的响应不得把卡片重新填出来 ——
byId(qq.render(), `lb-obj-history-${HANDLE_A}`).props.onClick()
await p.settle()
ok('点历史后先出现卡片', byId(qq.render(), 'lb-obj-history-close') !== null)
byId(qq.render(), 'lb-obj-history-close').props.onClick()
eq('关闭后卡片消失', byId(qq.render(), 'lb-obj-history-close'), null)
const inFlight = p.requests.shift()
await p.reply(inFlight, historyOf('qq-private-10001-AAA', '这是 A 的正文'))
eq('在飞响应回来后卡片不再出现', byId(qq.render(), 'lb-obj-history-close'), null)
ok('在飞响应也不在正文里露头', !deepText(qq.render()).includes('这是 A 的正文'))

// —— Q3 打开会话不得抹掉对象列表，并且要重读一次快照 ——
const beforeOpen = deepText(qq.render())
ok('打开前对象行都在', beforeOpen.includes('Owner') && beforeOpen.includes('分组'))
byId(qq.render(), `lb-obj-open-${HANDLE_A}`).props.onClick()
await p.settle()
for (let i = 0; i < 4 && p.requests.length > 0; i++) {
  const request = p.requests.shift()
  await p.reply(request, answer(request.url, request.options ?? {}))
}
qq.render()
const afterOpen = deepText(qq.render())
ok('打开会话后对象行还在', byId(qq.render(), `lb-obj-row-${HANDLE_A}`) !== null && byId(qq.render(), `lb-obj-row-${HANDLE_B}`) !== null)
ok('打开会话后仍然写着「聊天对象」', afterOpen.includes('聊天对象'))
ok('打开会话只提示宿主确认的创建结果', afterOpen.includes('已创建会话') && !afterOpen.includes('已创建并打开会话'))

// —— Q4 只改分钟：提交体里不能出现 maxPerDay / timeZone ——
byId(qq.render(), 'lb-qq-tab-contacts') ?? null
const contactsTab = find(qq.render(), n => n.props?.id === 'lb-qq-tab-contacts')
contactsTab.props.onClick()
await p.settle()
await drain(p, qq, 4)
const minuteInput = byId(qq.render(), 'lb-quota-default-minute')
ok('默认额度卡回填了服务端的每分钟额度', minuteInput !== null && String(minuteInput.props.value) === '30')
eq('默认每日额度也回填了', String(byId(qq.render(), 'lb-quota-default-day').props.value), '50')
eq('时区也回填了', String(byId(qq.render(), 'lb-quota-default-zone').props.value), 'Asia/Shanghai')
byId(qq.render(), 'lb-quota-default-minute').props.onChange({ target: { value: '40' } })
qq.render()
quotaState.view = QUOTA_8
byId(qq.render(), 'lb-quota-default-save').props.onClick()
await p.settle()
await drain(p, qq, 4)
eq('只发了一次额度保存', seen.quotaPosts.length, 1)
eq('提交体只带改动过的 maxPerMinute', seen.quotaPosts[0].defaults, { maxPerMinute: 40 })
eq('提交体带上当前 revision', seen.quotaPosts[0].revision, 7)
eq('保存后卡片显示新值', String(byId(qq.render(), 'lb-quota-default-minute').props.value), '40')
eq('每日额度没有被清掉', String(byId(qq.render(), 'lb-quota-default-day').props.value), '50')

// —— Q5 一格都没改就点保存：不发请求，给一句「没有修改」 ——
byId(qq.render(), 'lb-quota-default-save').props.onClick()
await p.settle()
await drain(p, qq, 2)
eq('没改就不发请求', seen.quotaPosts.length, 1)
ok('提示说没有修改', deepText(byId(qq.render(), 'lb-quota-default-note') ?? '').includes('没有修改'))

console.log(`\n[qq-admin-race-page] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length) {
  for (const name of failures) console.log(`  - ${name}`)
  process.exitCode = 1
}

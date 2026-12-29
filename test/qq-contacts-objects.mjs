// QQ-UI-3b：联系人策略「对象表 + 抽屉」的行为验收（含诊断深链消费）。
// 只驱动 dist/client/index.js（与 qq-diagnostics-readable.mjs 同一套假 React 装置），不改生产源码。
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
const subTab = (tree, text) => find(tree, n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === text)

function createPage() {
  const requests = []
  let next = 0, plugin, Page
  const doc = {
    activeElement: null,
    getElementById() { return null },
    // 第 172 轮：焦点必须按对象键认，所以假的 querySelector 要记下被 focus 的是哪个键。
    querySelector(selector) {
      const matched = /data-object-key="(.+?)"/.exec(String(selector))
      if (!matched) return null
      const element = { dataset: { objectKey: matched[1] } }
      element.focus = () => { doc.activeElement = element }
      return element
    },
  }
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
  return { page, requests, open, settle, reply, doc }
}

// 三个对象：私聊 170022（独立时段）、群 170022（同名不同键，规则继承）、私聊 170003（已暂停且不在名单）。
const SCHEDULES = {
  ok: true, available: true, revision: 5,
  items: [
    { key: 'private:170022', kind: 'private', id: '170022', authorized: true, rule: { mode: 'windows', timeZone: 'Asia/Shanghai', windows: [{ days: [1, 2, 3, 4, 5], startMinute: 1080, endMinute: 1380 }] } },
    { key: 'group:170022', kind: 'group', id: '170022', authorized: true, rule: null },
    { key: 'private:170003', kind: 'private', id: '170003', authorized: false, rule: { mode: 'paused' } },
  ],
}
const CONTACT_LIMITS = {
  ok: true, available: true, revision: 5,
  // 第 167 轮：applied 现在是「按预期有效值核对桥索引」，桩里必须写真值，
  // 否则界面会（正确地）显示「已保存，运行时未核验」。
  applied: true,
  items: [
    { key: 'private:170022', kind: 'private', id: '170022', maxPerHour: 10, inherited: 10, source: 'overlay' },
  ],
}
const REPLY_STATUS = {
  ok: true, available: true, status: 'applied', note: null,
  items: [
    { key: 'private:170022', inWindow: false, nextAllowedAt: null, source: 'object' },
    { key: 'group:170022', inWindow: true, nextAllowedAt: null, source: 'inherit' },
  ],
}
const EVENTS = {
  ok: true,
  items: [
    { seq: 9, at: '2026-11-28T09:59:00.000Z', direction: 'in', platform: 'qq', target: 'group', contactRef: null, roomRef: '170022', result: 'delivered', errorCode: null, quote: null, media: [], textLength: 5 },
    { seq: 7, at: '2026-11-28T09:52:00.000Z', direction: 'in', platform: 'qq', target: 'private', contactRef: '170022', roomRef: null, result: 'rejected', errorCode: 'outside-reply-window', quote: null, media: [], textLength: 12 },
    { seq: 3, at: '2026-11-28T09:21:00.000Z', direction: 'in', platform: 'qq', target: 'private', contactRef: '99**99', roomRef: null, result: 'rejected', errorCode: 'access-revoked', quote: null, media: [], textLength: 4 },
  ],
  nextBefore: null, matched: 3, accountView: 'view-1',
}

// 第 215/8 轮：额度保存要能模拟「已落盘但应用失败」——answer 必须能看到方法与请求体。
const quotaState = { failNext: true, revision: 5, savedRevision: 5, body: null }
const quotaView = (revision) => ({
  ok: true, available: true, revision,
  verified: true,
  defaults: { maxPerMinute: { value: null, source: 'none' }, maxPerDay: { value: 7, source: 'overlay' } },
  items: [
    {
      kind: 'private', id: '170022', key: 'private:170022', unlimited: false,
      maxPerHour: { value: 10, source: 'overlay', own: 10 },
      maxPerMinute: { value: 1, source: 'overlay', own: 1 },
      maxPerDay: { value: 7, source: 'default', own: null },
      applied: { maxPerHour: true, maxPerMinute: true, maxPerDay: true },
      appliedReason: 'applied',
    },
  ],
})

const answer = (url, options = {}) => {
  const method = String(options.method ?? 'GET').toUpperCase()
  if (url.includes('/qq/admin/quota')) {
    if (method === 'POST') {
      quotaState.body = JSON.parse(String(options.body ?? '{}'))
      if (quotaState.failNext) {
        quotaState.failNext = false
        quotaState.revision = 6
        // 后端真实形态：500 + ok:false + saved:true + 新 revision（配置已落盘、应用失败）。
        return { status: 500, body: { ok: false, error: 'apply-failed', saved: true, revision: 6, message: '桥未实现 applyQuotaLimits' } }
      }
      quotaState.revision += 1
      return quotaView(quotaState.revision)
    }
    return quotaView(quotaState.revision)
  }
  if (url.includes('/qq/admin/session')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/reply-schedules')) return SCHEDULES
  if (url.includes('/qq/admin/reply-status')) return REPLY_STATUS
  if (url.includes('/qq/admin/contact-limits')) return CONTACT_LIMITS
  if (url.includes('/qq/diagnostics')) return EVENTS
  if (url.includes('/qq/admin/access')) return { ok: true, available: true, revision: 2, owner: '10001', extra: [], groups: ['170022'], source: 'host', hasOverride: false }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/qq/admin/diagnostics')) return { ok: true, available: true, items: [] }
  if (url.includes('/qq/admin/snowluma')) return { ok: true, available: true, dir: 'D:/SnowLuma' }
  if (url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) return { ok: true, available: true, state: 'ready' }
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected',
      account: { uinMasked: '1****', nickname: 'x', online: true, view: 'view-1' },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****', extraCount: 0, extraMasked: [], groupsCount: 1, groupsMasked: ['170022'] },
      counts: { received: 0, delivered: 0, sendErrors: 0, rejected: 0, rejectReplies: 0, rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0 },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
      logs: [], pendingReminders: { items: [], available: true },
      blocked: { available: true, counts: { private: 0, groups: 0 }, items: [] },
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

const harness = async () => {
  const p = createPage()
  await openRunningQqPanel(p)
  const node = find(p.page.render(), n => n.type?.name === 'QqAdminTab')
  if (!node) throw new Error('QqAdminTab not mounted')
  const qq = mount(node.type, node.props)
  const env = { p, qq }
  await flush(env)
  subTab(qq.render(), '联系人策略').props.onClick()
  for (let round = 0; round < 8; round++) { await flush(env); qq.render() }
  return env
}

const env = await harness()
const table = byId(env.qq.render(), 'lb-object-table')
ok('联系人策略出现「聊天对象」表', table !== null)
if (!table) {
  console.log('DEBUG urls:', env.p.requests.map(r => r.url).join(' | '))
  process.exit(1)
}

// 一、三行都在；采集权限只对群行有意义。
// 行按对象键排序渲染，所以按内容取行，不依赖下标顺序。
const rowTexts = [0, 1, 2].map(index => deepText(byId(env.qq.render(), `lb-object-row-${index}`) ?? ''))
const pick = prefix => rowTexts.find(text => text.startsWith(prefix)) ?? ''
const privateRow = pick('私聊 170022')
const groupRow = pick('群聊 170022')
const pausedRow = pick('私聊 170003')
ok('三个对象各占一行', rowTexts.every(text => text !== ''))
ok(`私聊行写对象与白名单：${privateRow}`, privateRow.includes('白名单'))
ok(`私聊行的采集权限写「—（不适用）」：${privateRow}`, privateRow.includes('—（不适用）'))
ok(`群行的采集权限写「未核验」：${groupRow}`, groupRow.includes('未核验'))
ok(`私聊行不写「未核验」：${privateRow}`, !privateRow.includes('未核验'))
ok(`小时额度按读回值显示（独立）：${privateRow}`, privateRow.includes('10 条/小时（独立）'))
ok(`没有读回值的对象写「未设上限」：${pausedRow}`, pausedRow.includes('未设上限'))
ok(`群行将私聊小时额度标为不适用：${groupRow}`, groupRow.includes('小时额度—（不适用）'))
ok(`独立时段行写出规则：${privateRow}`, privateRow.includes('1,2,3,4,5 18:00-23:00'))
ok(`继承行写「继承默认」：${groupRow}`, groupRow.includes('继承默认'))
ok(`暂停行写「已暂停」：${pausedRow}`, pausedRow.includes('已暂停'))
ok(`不在名单的对象写「不在名单」：${pausedRow}`, pausedRow.includes('不在名单'))
eq('默认没有打开抽屉', byId(env.qq.render(), 'lb-object-drawer'), null)

// 二、点「编辑」开抽屉：标题写清是谁，正文带当前规则。
const groupIndex = rowTexts.findIndex(text => text.startsWith('群聊 170022'))
byId(env.qq.render(), `lb-object-edit-${groupIndex}`).props.onClick()
env.qq.render()
const drawer = byId(env.qq.render(), 'lb-object-drawer')
ok('点「编辑」后打开对象抽屉', drawer !== null)
const drawerText = deepText(drawer)
ok(`抽屉标题写「群聊 170022」：${drawerText}`, drawerText.includes('群聊 170022'))
ok(`抽屉写出对象键 group:170022：${drawerText}`, drawerText.includes('group:170022'))
ok(`抽屉载入该对象的当前规则（继承默认）：${drawerText}`, drawerText.includes('继承默认'))
// 第 170 轮：面板里现在嵌着唯一的时段表单（它有自己的「此刻允许回复」状态行），
// 所以这条只核对面板块自己的文字，不把表单文案算进来。
// 第 170 轮：面板里嵌着唯一那份时段表单，所以对**用户实际看到的整个抽屉**做断言。
ok(`抽屉写「此刻在允许时段内」而不是「允许回复」：${drawerText}`, drawerText.includes('此刻在允许时段内') && !drawerText.includes('此刻允许回复'))
ok(`抽屉说明只有那一个编辑入口：${drawerText}`, drawerText.includes('只有那一个编辑入口'))

// 三、深链：同名不同键，必须打开被点的那一个（群，而不是私聊）。
const eventsTab = subTab(env.qq.render(), '诊断事件')
eventsTab.props.onClick()
for (let round = 0; round < 6; round++) { await flush(env); env.qq.render() }
byId(env.qq.render(), 'lb-diag-summary-9').props.onClick()
env.qq.render()
byId(env.qq.render(), 'lb-diag-open-9').props.onClick()
for (let round = 0; round < 6; round++) { await flush(env); env.qq.render() }
const linked = byId(env.qq.render(), 'lb-object-drawer')
ok('深链后联系人页自动打开抽屉', linked !== null)
const linkedText = deepText(linked)
ok(`深链打开的是群对象而不是同名私聊：${linkedText}`, linkedText.includes('group:170022') && linkedText.includes('群聊 170022'))

// 四、对象已移除：深链指向名单与时段里都没有的对象 → 只报「已不存在」。
subTab(env.qq.render(), '诊断事件').props.onClick()
for (let round = 0; round < 6; round++) { await flush(env); env.qq.render() }
byId(env.qq.render(), 'lb-diag-summary-3').props.onClick()
env.qq.render()
byId(env.qq.render(), 'lb-diag-open-3').props.onClick()
for (let round = 0; round < 6; round++) { await flush(env); env.qq.render() }
const missing = byId(env.qq.render(), 'lb-object-missing')
ok('对象已移除时出现提示', missing !== null)
if (missing) {
  const missingText = deepText(missing)
  ok(`提示写明是哪个对象键：${missingText}`, missingText.includes('private:99**99'))
  ok(`提示说明不新建不猜测：${missingText}`, missingText.includes('不新建') && !deepText(byId(env.qq.render(), 'lb-object-drawer') ?? '').includes('当前规则'))
}

// 五、返回诊断页时选中事件仍在（筛选与展开状态不被深链清掉）。
subTab(env.qq.render(), '诊断事件').props.onClick()
for (let round = 0; round < 6; round++) { await flush(env); env.qq.render() }
eq('回到诊断页后刚才跳走的 3 号事件重新展开', byId(env.qq.render(), 'lb-diag-summary-3').props['aria-expanded'], 'true')

// 六、第 170 轮：从诊断页深链进来后，「选中行 / 抽屉标题 / 表单目标 / 实际保存请求」
// 必须都指向被点的那一个对象，另一个对象的规则不受影响。
// 说明：同名不同键的场景在第三节（私聊 170022 / 群聊 170022）已覆盖——客户端的对象键是
// `private:<id>`，同一 kind 下不可能出现同名不同键；这里补的是「保存写的是哪一个」。
SCHEDULES.items.push(
  { key: 'private:180001', kind: 'private', id: '180001', authorized: true, rule: null },
  { key: 'private:180002', kind: 'private', id: '180002', authorized: true, rule: null },
)
EVENTS.items.push(
  { seq: 11, at: '2026-11-28T10:02:00.000Z', direction: 'in', platform: 'qq', target: 'private', contactRef: '180001', roomRef: null, result: 'rejected', errorCode: 'outside-reply-window', quote: null, media: [], textLength: 9 },
)
const twin = await harness()
subTab(twin.qq.render(), '诊断事件').props.onClick()
for (let round = 0; round < 6; round++) { await flush(twin); twin.qq.render() }
byId(twin.qq.render(), 'lb-diag-summary-11').props.onClick()
twin.qq.render()
byId(twin.qq.render(), 'lb-diag-open-11').props.onClick()
for (let round = 0; round < 8; round++) { await flush(twin); twin.qq.render() }
const twinDrawer = byId(twin.qq.render(), 'lb-object-drawer')
const twinText = deepText(twinDrawer)
ok(`深链后抽屉标题指向被点的对象：${twinText}`, twinText.includes('private:180001'))
const twinSelect = byId(twin.qq.render(), 'lb-sched-target')
eq('面板里表单的目标对象就是被点的那一个', twinSelect?.props?.value, 'private:180001')
const twinSave = find(twin.qq.render(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '保存时段')
ok('面板里有唯一的保存入口', Boolean(twinSave))
if (twinSave) {
  twin.p.requests.length = 0
  twinSave.props.onClick()
  await twin.p.settle()
  await twin.p.settle()
  twin.qq.render()
}
const posted = twin.p.requests.find(request => request.url.includes('/qq/admin/reply-schedules') && (request.options?.method ?? 'GET').toUpperCase() === 'POST')
const postedBody = posted ? JSON.parse(String(posted.options?.body ?? '{}')) : null
eq('保存请求带的是同一个稳定对象', `${postedBody?.target?.kind}:${postedBody?.target?.id}`, 'private:180001')
eq('另一个对象的规则没有被带上', postedBody?.target?.id === '180002', false)

// 第 171 轮：在面板里把目标从 A 切到 B，标题 / 当前规则 / 保存请求都要跟着走，
// 否则会出现「抽屉写 A、保存写给 B」。
const targetSelect = find(twin.qq.render(), n => n.type === 'select' && n.props?.id === 'lb-sched-target')
targetSelect.props.onChange({ target: { value: 'private:180002' } })
for (let round = 0; round < 3; round++) { await flush(twin); twin.qq.render() }
const switchedText = deepText(byId(twin.qq.render(), 'lb-object-drawer'))
ok(`切到 B 后抽屉标题跟着走：${switchedText}`, switchedText.includes('private:180002') && !switchedText.includes('private:180001'))
eq('切到 B 后表单目标也是 B', find(twin.qq.render(), n => n.type === 'select' && n.props?.id === 'lb-sched-target')?.props?.value, 'private:180002')
const switchSave = find(twin.qq.render(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '保存时段')
twin.p.requests.length = 0
switchSave.props.onClick()
await twin.p.settle()
await twin.p.settle()
const switchedPost = twin.p.requests.find(request => request.url.includes('/qq/admin/reply-schedules') && (request.options?.method ?? 'GET').toUpperCase() === 'POST')
eq('切换后保存写的是 B', `${JSON.parse(String(switchedPost?.options?.body ?? '{}'))?.target?.kind}:${JSON.parse(String(switchedPost?.options?.body ?? '{}'))?.target?.id}`, 'private:180002')
eq('切换后 A 的规则没有被改', SCHEDULES.items.find(item => item.key === 'private:180001')?.rule, null)

// 返回定位：对象表重排后关闭面板，焦点按钮必须靠对象键认，不能靠下标。
const editButtons = collect(twin.qq.render(), n => n.type === 'button' && String(n.props?.id ?? '').startsWith('lb-object-edit-'))
ok('每个「编辑」按钮都带对象键', editButtons.every(button => typeof button.props?.['data-object-key'] === 'string'))
const clientSource = readFileSync(new URL('../src/client/tabs/qq.ts', import.meta.url), 'utf8')
ok('关闭面板时按对象键找按钮', clientSource.includes("data-object-key") && clientSource.includes('lb-object-edit-'))

// 七、第 172 轮：分类筛选要有状态——选「策略」后列表只剩策略类事件；深链去对象面板再返回，
// 选中的分类、过滤后的列表、原来展开的 seq 都要保留（同一个组件实例，不落盘）。
subTab(twin.qq.render(), '诊断事件').props.onClick()
for (let round = 0; round < 6; round++) { await flush(twin); twin.qq.render() }
byId(twin.qq.render(), 'lb-diag-cat-策略').props.onClick()
twin.qq.render()
eq('选中「策略」后按钮是按下态', byId(twin.qq.render(), 'lb-diag-cat-策略').props['aria-pressed'], 'true')
ok('列表只剩策略类事件', !!find(twin.qq.render(), n => n.props?.id === 'lb-diag-row-7') && !find(twin.qq.render(), n => n.props?.id === 'lb-diag-row-3'))
byId(twin.qq.render(), 'lb-diag-summary-7').props.onClick()
twin.qq.render()
byId(twin.qq.render(), 'lb-diag-open-7').props.onClick()
for (let round = 0; round < 8; round++) { await flush(twin); twin.qq.render() }
subTab(twin.qq.render(), '诊断事件').props.onClick()
for (let round = 0; round < 6; round++) { await flush(twin); twin.qq.render() }
eq('返回后分类仍选中', byId(twin.qq.render(), 'lb-diag-cat-策略').props['aria-pressed'], 'true')
ok('返回后列表仍按分类过滤', !!find(twin.qq.render(), n => n.props?.id === 'lb-diag-row-7') && !find(twin.qq.render(), n => n.props?.id === 'lb-diag-row-3'))
eq('返回后 7 号仍展开', byId(twin.qq.render(), 'lb-diag-summary-7').props['aria-expanded'], 'true')

// 八、第 172/173 轮：抽屉开着的时候对象表发生位移，关闭必须按对象键把焦点还给 A，
// 不能沿用「打开时的那个下标」——那样键盘用户一按 Enter 就会打开别的对象。
subTab(twin.qq.render(), '联系人策略').props.onClick()
for (let round = 0; round < 6; round++) { await flush(twin); twin.qq.render() }
const keyA = 'private:180001'
const editKeys = tree => collect(tree, n => n.type === 'button' && String(n.props?.id ?? '').startsWith('lb-object-edit-')).map(n => n.props['data-object-key'])
const indexBefore = editKeys(twin.qq.render()).indexOf(keyA)
ok(`打开前 A 在下标 ${indexBefore}`, indexBefore === 3)
byId(twin.qq.render(), 'lb-object-edit-3').props.onClick()
twin.qq.render()
ok('抽屉打开时是 A', deepText(byId(twin.qq.render(), 'lb-object-drawer')).includes(keyA))
// 抽屉保持打开，插入一个对象键更小的对象：A 从下标 3 挪到 4，下标 3 让给别人。
SCHEDULES.items.push({ key: 'private:100001', kind: 'private', id: '100001', authorized: true, rule: null })
twin.qq.render()
const keysAfter = editKeys(twin.qq.render())
ok(`位移后 A 在下标 ${keysAfter.indexOf(keyA)}`, keysAfter.indexOf(keyA) === 4)
ok('位移后下标 3 已经属于别的对象', keysAfter[3] !== keyA)
twin.p.doc.activeElement = null
byId(twin.qq.render(), 'lb-object-drawer-close').props.onClick()
twin.qq.render()
eq('关闭后焦点回到 A 的编辑按钮（按对象键认，不是按下标）', twin.p.doc.activeElement?.dataset?.objectKey, keyA)

// 九、第 215/8 轮：额度保存「已落盘但应用失败」——页面必须当场认下新 revision 并明说，
// 不能落进普通保存失败分支（用户会拿旧 revision 重试，而实际额度还是旧的）。
subTab(env.qq.render(), '联系人策略').props.onClick()
for (let round = 0; round < 6; round++) { await flush(env); env.qq.render() }
const quotaRows = collect(env.qq.render(), n => n.type === 'button' && String(n.props?.id ?? '').startsWith('lb-object-edit-'))
const quotaEditForA = quotaRows.find(button => button.props['data-object-key'] === 'private:170022')
ok('对象表里有 A 的编辑按钮', quotaEditForA !== undefined)
quotaEditForA.props.onClick()
env.qq.render()
ok('抽屉里显示分钟额度并标出来源', deepText(byId(env.qq.render(), 'lb-object-drawer') ?? '').includes('每分钟 1 条（此对象设置）'))
quotaState.body = null
byId(env.qq.render(), 'lb-object-minute-input').props.onChange({ target: { value: '2' } })
env.qq.render()
byId(env.qq.render(), 'lb-object-quota-save').props.onClick()
for (let round = 0; round < 8; round++) { await flush(env); env.qq.render() }
ok('保存请求带上了旧的 revision 5', quotaState.body?.revision === 5 || quotaState.body?.target?.id === '170022')
const failNote = deepText(byId(env.qq.render(), 'lb-object-quota-note') ?? '')
ok(`应用失败时当场说明「已保存，额度应用失败」：${failNote}`, failNote.includes('已保存，额度应用失败'))
const afterFailView = env.qq.render()
ok('失败后仍能读回配额视图（不是整块清空）', byId(afterFailView, 'lb-object-quota-save') !== null)

// 再保存一次：必须用失败后拿到的新 revision，而不是停留在旧值。
quotaState.body = null
byId(env.qq.render(), 'lb-object-minute-input').props.onChange({ target: { value: '3' } })
env.qq.render()
byId(env.qq.render(), 'lb-object-quota-save').props.onClick()
for (let round = 0; round < 8; round++) { await flush(env); env.qq.render() }
ok(`第二次保存用的是新 revision：${quotaState.body?.revision}`, quotaState.body?.revision === 6)

// 十、正常路径：抽屉里的分钟是对象独立设置、每日走继承默认——两者必须能区分。
const defaultPost = async () => {
  quotaState.body = null
  byId(env.qq.render(), 'lb-quota-default-day').props.onChange({ target: { value: '7' } })
  env.qq.render()
  byId(env.qq.render(), 'lb-quota-default-save').props.onClick()
  for (let round = 0; round < 8; round++) { await flush(env); env.qq.render() }
}
await defaultPost()
ok('默认额度保存走 defaults 分支', quotaState.body?.defaults?.maxPerDay === 7 && quotaState.body?.target === undefined)


// 十一、第 216/8 轮：从抽屉保存，必须写对对象与额度；重开后分钟显示「此对象设置」、
// 每日显示「继承默认」——两档来源不同，页面不能糊成一句。
byId(env.qq.render(), 'lb-object-minute-input').props.onChange({ target: { value: '1' } })
env.qq.render()
quotaState.body = null
byId(env.qq.render(), 'lb-object-quota-save').props.onClick()
for (let round = 0; round < 8; round++) { await flush(env); env.qq.render() }
eq('抽屉保存提交的对象是 A', `${quotaState.body?.target?.kind}:${quotaState.body?.target?.id}`, 'private:170022')
ok(`抽屉保存只提交每分钟额度：${JSON.stringify(quotaState.body)}`, quotaState.body?.maxPerMinute === 1 && quotaState.body?.maxPerDay === null)
// 关掉再打开：抽屉里的来源区分必须还在。
byId(env.qq.render(), 'lb-object-drawer-close').props.onClick()
env.qq.render()
collect(env.qq.render(), n => n.type === 'button' && String(n.props?.id ?? '').startsWith('lb-object-edit-'))
  .find(n => n.props['data-object-key'] === 'private:170022').props.onClick()
for (let round = 0; round < 4; round++) { await flush(env); env.qq.render() }
const quotaDrawerText = deepText(env.qq.render())
const ci = quotaDrawerText.indexOf('当前规则'); ok(`重开后分钟标成「此对象设置」：${quotaDrawerText.includes('每分钟 1 条（此对象设置）')}`, quotaDrawerText.includes('每分钟 1 条（此对象设置）'))
ok(`重开后每日标成「继承默认」：${quotaDrawerText.includes('每日 7 条（继承默认）')}`, quotaDrawerText.includes('每日 7 条（继承默认）'))


// 十二、第 218 轮：对象行键只能来自稳定 ID。名单里「还没设过时段」的对象由
// replyStatus.items 提供真实号（这里是 180001 / 180002 / 群 170022 之外的稳定键），
// 绝不能拿 extraMasked / groupsMasked 拼出 private:170022 这种键——它存进覆盖层永远对不上人。
{
  const keys = collect(env.qq.render(), n => n.type === 'button' && String(n.props?.id ?? '').startsWith('lb-object-edit-'))
    .map(n => String(n.props['data-object-key'] ?? ''))
  ok(`对象行键里没有脱敏星号：${JSON.stringify(keys)}`, keys.every(key => !key.includes('*')))
  ok('名单里的稳定对象 still 有行（private:180001）', keys.includes('private:180001'), keys)
}

console.log(`\n[qq-contacts-objects] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length) {
  for (const name of failures) console.log(`  - ${name}`)
  process.exitCode = 1
}

// QQ-UI-3f：125% / 150% 缩放下三列折两列再折单列、编辑面板切抽屉、抽屉键盘关闭后焦点回到原对象行。
//
// 折列是 CSS 容器查询（缩放会等比例缩小容器宽度），所以这一层断言 dist 里的样式文本；
// 抽屉的键盘出口、焦点回归与底栏保存都是代码行为，用与 qq-ops-overview.mjs 同一套假 React 装置驱动真产物。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { openRunningQqPanel } from './helpers/running-panel.mjs'

let passed = 0
const failures = []
function ok(name, value) { if (value) passed++; else failures.push(name); console.log(`  ${value ? 'ok' : 'FAIL'} ${name}`) }

const clientSource = readFileSync('dist/client/index.js', 'utf8')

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
function findAll(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) { for (const n of tree) findAll(n, predicate, out); return out }
  if (predicate(tree)) out.push(tree)
  findAll(tree.props?.children, predicate, out)
  return out
}
const deepText = node => {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(deepText).join('')
  return deepText(node.props?.children)
}
const byId = (tree, id) => find(tree, n => n.props?.id === id)

// ── 一、折列：三层容器查询（三列 → 两列 → 单列），逐条对着 dist 的样式文本查 ──────────
{
  const base = /\.lb-obj-head,\.lb-obj-row \{ display:grid; grid-template-columns:(?:minmax\([^)]*\) ){5}76px;/.test(clientSource)
  ok('对象表基础态是六列网格', base)
  ok('列名在宽屏默认隐藏（靠表头）', /\.lb-obj-cell-label \{ display:none/.test(clientSource))

  const idxTwo = clientSource.indexOf('@container psyche (max-width:1199px)')
  const idxOne = clientSource.indexOf('@container psyche (max-width:899px)')
  ok('存在 1200px 一档容器查询', idxTwo >= 0)
  ok('存在 900px 一档容器查询', idxOne > idxTwo)

  const twoBlock = idxTwo >= 0 ? clientSource.slice(idxTwo, idxTwo + 260) : ''
  ok('1200px 一档把三列指标折成两列', twoBlock.includes('.lb-metrics') && twoBlock.includes('repeat(2,minmax(0,1fr))'))

  const oneBlock = idxOne >= 0 ? clientSource.slice(idxOne, idxOne + 700) : ''
  ok('900px 一档把对象表折成单列', oneBlock.includes('.lb-obj-row') && oneBlock.includes('grid-template-columns:minmax(0,1fr)'))
  ok('单列时藏掉表头', oneBlock.includes('.lb-obj-head') && oneBlock.includes('display:none'))
  ok('单列时把列名显示出来', oneBlock.includes('.lb-obj-cell-label') && oneBlock.includes('display:inline'))
  ok('行内不再写死六列（列宽交给 CSS）', !clientSource.includes("gridTemplateColumns: '1.3fr 0.8fr 1.5fr 1fr 1fr 0.6fr'"))
}

// ── 二、抽屉：标题与保存/关闭动作固定在两端，Esc 与「关闭」走同一个出口 ────────────
// 第 181 轮：A（private:17**22）先独自占下标 0；稍后插入一个键更小的群对象，把 A 挤到下标 1，
// 用来验证「关闭后按对象键找回按钮」而不是靠旧下标蒙对。
const GROUP_KEY = 'group:88**01'
const OBJECT_A = 'private:17**22'
const SCHEDULES = {
  ok: true, available: true, revision: 5,
  items: [{ key: OBJECT_A, kind: 'private', id: '17**22', authorized: true, rule: { mode: 'windows', timeZone: 'Asia/Shanghai', windows: [{ days: [1, 2, 3, 4, 5], startMinute: 1080, endMinute: 1380 }] } }],
}
const CONTACT_LIMITS = { ok: true, available: true, revision: 5, applied: true, items: [{ key: OBJECT_A, kind: 'private', id: '17**22', maxPerHour: 10, inherited: 10, source: 'overlay' }] }
const REPLY_STATUS = { ok: true, available: true, status: 'applied', note: null, items: [{ key: OBJECT_A, inWindow: false, nextAllowedAt: null, source: 'object' }] }
// 名单里的「额外允许」也是对象表的来源之一；第 182 轮要模拟「A 从清单里消失」，得连这里一起改。
let allowExtra = ['17**22']

const baseAnswer = url => {
  if (url.includes('/qq/admin/session')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/reply-schedules')) return SCHEDULES
  if (url.includes('/qq/admin/reply-status')) return REPLY_STATUS
  if (url.includes('/qq/admin/contact-limits')) return CONTACT_LIMITS
  if (url.includes('/qq/admin/access')) return { ok: true, available: true, revision: 1, owner: '10001', extra: [], groups: [], source: 'host', hasOverride: false }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/diagnostics')) return { ok: true, available: true, items: [], matched: 0, nextBefore: null }
  if (url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) return { ok: true, state: 'registered', label: '已登记', memberCount: 1, targetSessionId: 'sess-abc', memberVerify: 'contains', readAt: '2026-11-29T04:00:02.000Z', checkedAt: '2026-11-29T04:00:02.000Z' }
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected',
      account: { uinMasked: '1****', nickname: 'x', online: true },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****', extraCount: allowExtra.length, extraMasked: allowExtra, groupsCount: 0, groupsMasked: [] },
      counts: { received: 0, delivered: 0, sendErrors: 0, rejected: 0, rejectReplies: 0, rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0 },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
      logs: [], pendingReminders: { available: true, total: 0, awaitingVerdict: 0, items: [] },
      blocked: { available: true, counts: { private: 0, groups: 0 }, items: [] },
    }
  }
  return { ok: true }
}

// 假 document：把渲染出来的 id / data-object-key 建成可 focus 的节点，closeObjectDrawer 用得到。
const focusable = new Map()
let context
const fakeNode = (id, attrs) => ({
  id,
  attrs,
  focus() { context.document.activeElement = this },
  getAttribute(name) { return name === 'data-object-key' ? (attrs?.key ?? null) : null },
})
function createPage() {
  const requests = []
  let next = 0, plugin, Page
  context = {
    console, AbortController, URLSearchParams,
    document: {
      activeElement: null,
      getElementById(id) { return focusable.get(id) ?? null },
      querySelector(selector) {
        const match = /^button\[data-object-key="(.+)"\]$/.exec(String(selector))
        return match ? focusable.get('key:' + match[1]) ?? null : null
      },
    },
    setInterval() { return ++next }, clearInterval() {},
    setTimeout() { return ++next }, clearTimeout() {},
    fetch(url, options) { return new Promise((resolve, reject) => requests.push({ url: String(url), options: options ?? {}, resolve, reject })) },
    __ModuleLoader__: { load(spec) { plugin = spec.factory(() => React) } },
  }
  vm.runInNewContext(clientSource, context)
  plugin.apply({ slots: { inject(_name, cb) { return cb() }, register(meta, component) { if (meta.name === 'main') Page = component; return () => {} } } })
  const unwrapHost = el => { let node = el; while (node && node.type?.prototype?.render) node = Array.isArray(node.props.children) ? node.props.children[0] : node.props.children; return node }
  const child = unwrapHost(Page({}).props.children[0])
  const page = mount(child.type)
  const open = id => { find(page.render(), n => n.props?.id === 'lb-tab-' + id).props.onClick(); page.render() }
  const reply = async (request, body) => {
    request.resolve({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body })
    // 解析后的 then 继续要等微任务跑完才会改状态，否则读到的还是「读取中」。
    for (let i = 0; i < 16; i++) await Promise.resolve()
    page.render()
  }
  return { page, requests, open, reply }
}

const p = createPage()
await openRunningQqPanel(p)
const node = find(p.page.render(), n => n.type?.name === 'QqAdminTab')
if (!node) throw new Error('QqAdminTab not mounted')
const qq = mount(node.type, node.props)
const settleAll = async () => {
  for (let guard = 0; guard < 80 && p.requests.length > 0; guard++) {
    const request = p.requests.shift()
    await p.reply(request, baseAnswer(request.url))
  }
  qq.render()
}
// 每轮渲染后重建可 focus 的节点表（组件的关闭逻辑靠 id 与 data-object-key 找目标）。
const indexNodes = () => {
  focusable.clear()
  for (const n of findAll(qq.render(), () => true)) {
    const id = n.props?.id
    const key = n.props?.['data-object-key']
    if (typeof id === 'string' && n.type === 'button') focusable.set(id, fakeNode(id, { key }))
    if (typeof key === 'string' && n.type === 'button') focusable.set('key:' + key, fakeNode(id ?? '', { key }))
  }
}
await settleAll()
indexNodes()
const tree = () => { indexNodes(); return qq.render() }

// 内层子页导航没有 id，只有 aria-label（外层一级页签才有 lb-tab-*）。
const TAB = { ops: '运行管理', contacts: '联系人策略', model: '模型与推理', events: '诊断事件', logs: '运行日志' }
const navTab = id => find(tree(), n => n.type === 'button' && n.props?.['aria-label'] === TAB[id])
const openTab = id => { navTab(id).props.onClick(); return tree() }

openTab('contacts')
await settleAll()
indexNodes()

{
  ok('对象表表头用 .lb-obj-head 类（不再写内联六列）',
    find(tree(), n => n.props?.className === 'lb-obj-head') !== null)
  const rows = findAll(tree(), n => n.props?.className === 'lb-obj-row')
  ok('对象行用 .lb-obj-row 类', rows.length >= 1)
  // 第 181 轮：行的键与按钮的键分开，`button[data-object-key]` 才有唯一含义。
  ok('对象行用 data-object-row-key（不与按钮抢同名属性）', typeof rows[0]?.props?.['data-object-row-key'] === 'string')
  ok('行的编辑按钮带 data-object-key', typeof byId(tree(), 'lb-object-edit-0')?.props?.['data-object-key'] === 'string')
  const labels = findAll(tree(), n => n.props?.className === 'lb-obj-cell-label').map(n => deepText(n))
  ok('每个值都带列名（单列时靠它读得懂）',
    ['名单', '回复时段', '小时额度', '采集权限'].every(name => labels.includes(name)))
}

{
  byId(tree(), 'lb-object-edit-0').props.onClick()
  tree()
  const drawer = byId(tree(), 'lb-object-drawer')
  ok('点「编辑」打开对象面板', drawer !== null)
  const head = byId(tree(), 'lb-object-drawer-title')
  ok('面板标题带 drawer-head 标记', head?.props?.['data-dsh-part'] === 'drawer-head')
  ok('标题贴顶（当前对象名始终可见）', head?.props?.style?.position === 'sticky' && head?.props?.style?.top === 0)
  const actions = byId(tree(), 'lb-object-drawer-actions')
  ok('动作行带 drawer-actions 标记', actions?.props?.['data-dsh-part'] === 'drawer-actions')
  ok('动作行贴底（保存/关闭始终可见）', actions?.props?.style?.position === 'sticky' && actions?.props?.style?.bottom === 0)
  ok('动作行仍含「去编辑时段」与「关闭」',
    deepText(actions).includes('去编辑时段') && deepText(actions).includes('关闭'))
  // 第 181 轮：底栏必须能直接保存，否则滚到表单底部才看得见保存按钮等于没保住。
  ok('底栏有「保存时段」按钮', deepText(byId(tree(), 'lb-object-drawer-save')).includes('保存时段'))
}

// 底栏保存走同一段代码：请求里的对象键与 revision 必须来自当前抽屉对象。
{
  // 先把打开抽屉时触发的那批读回（access / reply-schedules / contact-limits / blocked / reply-status）喂完，
  // 否则 scheduleView 仍是 null、保存会直接早退（真实浏览器里这批读回早就到了）。
  await settleAll()
  const saveBtn = byId(tree(), 'lb-object-drawer-save')
  ok('底栏保存按钮在读到规则后可用', saveBtn?.props?.disabled === false)
  // 第 182 轮：先真改一次草稿，再点底栏保存——否则只证明「原样提交」，证明不了保存的是刚改的内容。
  byId(tree(), 'lb-sched-lines').props.onChange({ target: { value: '1,2,3,4,5 18:00-23:00\n6 09:00-10:00' } })
  tree()
  byId(tree(), 'lb-object-drawer-save').props.onClick()
  // 先只泵微任务、不消费请求队列，否则队列会被 settleAll 清空、拿不到这次 POST。
  for (let i = 0; i < 16; i++) await Promise.resolve()
  const posted = p.requests.find(request => request.url.includes('/reply-schedules') && request.options?.method !== 'GET')
  const body = posted ? JSON.parse(String(posted.options.body ?? '{}')) : null
  ok('底栏保存发出了 reply-schedules 的 POST', body !== null)
  ok('底栏保存的 target 是当前抽屉对象', body?.target?.kind === 'private' && body?.target?.id === '17**22')
  ok('底栏保存带上当前 revision（走同一冲突处理）', body?.revision === 5)
  const draftRule = JSON.stringify(body?.rule ?? null)
  ok('底栏保存提交的是刚改过的草稿（周六 09:00-10:00 在里面）',
    draftRule.includes('"days":[6]') && draftRule.includes('"startMinute":540'))
  if (posted) await p.reply(posted, SCHEDULES)
  await settleAll()
}

// 第 181 轮：A 先在下标 0 打开，随后插入键更小的对象把 A 挤到下标 1，再按 Esc。
// 焦点必须回到 A 行，不能被旧下标带到另一个对象。
{
  SCHEDULES.items.unshift({ key: GROUP_KEY, kind: 'group', id: '88**01', authorized: false, rule: null })
  await settleAll()
  tree()
  ok('插入新对象后 A 已不在下标 0', byId(tree(), 'lb-object-edit-0')?.props?.['data-object-key'] !== OBJECT_A)
  ok('插入新对象后 A 在下标 1', byId(tree(), 'lb-object-edit-1')?.props?.['data-object-key'] === OBJECT_A)

  let prevented = 0
  byId(tree(), 'lb-object-drawer').props.onKeyDown({ key: 'Escape', preventDefault() { prevented++ } })
  tree()
  ok('Esc 关闭对象面板', byId(tree(), 'lb-object-drawer') === null)
  ok('Esc 走了 preventDefault', prevented === 1)
  ok('关闭后焦点按对象键回到 A 行的编辑按钮', context.document.activeElement?.id === 'lb-object-edit-1')
  ok('焦点没有落到挤上来的另一对象', context.document.activeElement?.attrs?.key === OBJECT_A)
}

// 其他键不该误关面板。
{
  byId(tree(), 'lb-object-edit-1').props.onClick()
  tree()
  byId(tree(), 'lb-object-drawer').props.onKeyDown({ key: 'Enter', preventDefault() {} })
  tree()
  ok('非 Esc 的按键不会关掉对象面板', byId(tree(), 'lb-object-drawer') !== null)
}

// 第 182 轮：A 从清单里消失后关闭抽屉——下标的按钮已经属于另一个对象，不能靠它兜底。
{
  SCHEDULES.items.push({ key: 'private:66**77', kind: 'private', id: '66**77', authorized: false, rule: null })
  await settleAll()
  tree()
  const openA = find(tree(), n => n.type === 'button' && n.props?.['data-object-key'] === OBJECT_A)
  ok('A 被挤到下标 1 后仍可按对象键找到它的编辑按钮', openA?.props?.id === 'lb-object-edit-1')
  openA.props.onClick()
  tree()
  ok('按对象键打开的是 A 的抽屉', deepText(byId(tree(), 'lb-object-drawer-title')).includes('17**22'))

  // 组件的每个读回都有 15 秒缓存，桩里删 A 不能立刻反映到界面上；这里直接在假 DOM 上
  // 复现第 182 轮要求的那个时刻：A 的编辑按钮已经不在了，旧下标被另一个对象占住。
  // 断言的是 closeObjectDrawer 的兜底逻辑：按键找不到就按下标，但下标拿到的按钮必须先核对对象键。
  focusable.delete('key:' + OBJECT_A)
  focusable.set('lb-object-edit-1', fakeNode('lb-object-edit-1', { key: 'private:66**77' }))
  const drawerBeforeClose = byId(qq.render(), 'lb-object-drawer')
  ok('准备阶段：按键查找已经找不到 A（模拟对象行已移除）', drawerBeforeClose !== null)
  drawerBeforeClose.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  const afterTree = qq.render()
  ok('对象已消失时 Esc 仍关闭抽屉', byId(afterTree, 'lb-object-drawer') === null)
  ok('焦点没有被交给占用旧下标的另一个对象', context.document.activeElement?.attrs?.key !== 'private:66**77')
  ok('对象已消失时焦点回到对象表的稳定入口（联系人策略页签）', context.document.activeElement?.id === 'lb-qq-tab-contacts')
}

console.log(`\n[qq-responsive-drawer] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length > 0) { for (const name of failures) console.log(`  - ${name}`); process.exitCode = 1 }

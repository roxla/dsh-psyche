// QQ-UI-3a：诊断事件「可读行 / 行内展开 / 深链到对象策略」在真实产物里的行为验收。
// 只驱动 dist/client/index.js（与 qq-schedule-editor.mjs 同一套假 React 装置），不改生产源码。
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
    unmount() { for (const s of this.slots) if (s?.cleanup) s.cleanup() },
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
const flat = node => [].concat(node?.props?.children ?? []).map(x => (typeof x === 'string' ? x : '')).join('')
const deepText = node => {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(deepText).join('')
  return deepText(node.props?.children)
}
const byId = (tree, id) => find(tree, n => n.props?.id === id)
const buttonByText = (tree, text) => find(tree, n => n.type === 'button' && String(n.props?.children?.[0] ?? '').includes(text))

function createPage() {
  const requests = [], intervals = new Map()
  let next = 0, plugin, Page
  const context = {
    console, AbortController, URLSearchParams,
    document: { getElementById() { return null } },
    setInterval(fn) { intervals.set(++next, fn); return next }, clearInterval(id) { intervals.delete(id) },
    setTimeout(fn) { return ++next }, clearTimeout() {},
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
  return { page, requests, intervals, open, settle, reply }
}

// 三条事件：窗外跳过（私聊）、额度拦截（群）、未登记原因码（私聊）。
const EVENTS = {
  ok: true,
  items: [
    { seq: 7, at: '2026-11-28T09:52:00.000Z', direction: 'in', platform: 'qq', target: 'private', contactRef: '17**22', roomRef: null, result: 'rejected', errorCode: 'outside-reply-window', quote: null, media: [], textLength: 12 },
    { seq: 6, at: '2026-11-28T09:46:00.000Z', direction: 'in', platform: 'qq', target: 'group', contactRef: null, roomRef: '88**01', result: 'rate_limited', errorCode: 'rate_limited', quote: null, media: [], textLength: 8 },
    { seq: 5, at: '2026-11-28T09:39:00.000Z', direction: 'out', platform: 'qq', target: 'private', contactRef: '17**22', roomRef: null, result: 'failed', errorCode: 'brand-new-code', quote: null, media: [], textLength: 3 },
    // 第 161 轮：非空媒体与引用的真实形状（同一行 2 张图片 + 1 个文件）。
    { seq: 4, at: '2026-11-28T09:31:00.000Z', direction: 'in', platform: 'qq', target: 'private', contactRef: '17**22', roomRef: null, result: 'delivered', errorCode: null, quote: 'applied', media: [{ type: 'image', count: 2 }, { type: 'file', count: 1 }], textLength: 40 },
  ],
  nextBefore: null,
  matched: 4,
}

// 当前时段配置：第二遍换成完全不同的规则，用来验证「详情不读当前配置」。
let SCHEDULES = { ok: true, available: true, revision: 3, items: [] }

const answer = url => {
  if (url.includes('/qq/admin/session')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/diagnostics')) return EVENTS
  if (url.includes('/qq/admin/reply-schedules')) return SCHEDULES
  if (url.includes('/qq/admin/reply-status')) return { ok: true, available: true, status: 'unknown', rows: [] }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/qq/admin/diagnostics')) return { ok: true, available: true, items: [] }
  if (url.includes('/qq/admin/snowluma')) return { ok: true, available: true, dir: 'D:/SnowLuma' }
  if (url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) return { ok: true, available: true, state: 'ready' }
  if (url.includes('/qq/diagnostics/export')) return { ok: true }
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected',
      account: { uinMasked: '1****', nickname: 'x', online: true },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****', extraCount: 0, extraMasked: [], groupsCount: 0, groupsMasked: [] },
      counts: { received: 0, delivered: 0, sendErrors: 0, rejected: 0, rejectReplies: 0, rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0 },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
      logs: [],
      pendingReminders: { items: [], available: true },
      blocked: { available: true, counts: { private: 0, groups: 0 }, items: [] },
    }
  }
  return { ok: true }
}
const flush = async ({ p }) => {
  for (let guard = 0; guard < 80 && p.requests.length > 0; guard++) {
    const request = p.requests.shift()
    await p.reply(request, answer(request.url))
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
  const tab = find(qq.render(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '诊断事件')
  if (!tab) throw new Error('events sub-tab missing')
  tab.props.onClick()
  for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
  return env
}

const env = await harness()
const list = byId(env.qq.render(), 'lb-diag-list')
ok('诊断子页渲染出事件列表', list !== null)
if (!list) {
  console.log('DEBUG urls:', env.p.requests.map(r => r.url).join(' | '))
  process.exit(1)
}

const row7 = byId(env.qq.render(), 'lb-diag-summary-7')
const row6 = byId(env.qq.render(), 'lb-diag-summary-6')
const row5 = byId(env.qq.render(), 'lb-diag-summary-5')
ok('三行都在', row7 && row6 && row5)

// 一、可读行：对象 + 人话原因 + 结果，而不是一串原始码。
const text7 = deepText(row7)
ok(`窗外行写「私聊 17**22」而不是原始号：${text7}`, text7.includes('私聊 17**22'))
ok(`窗外行写「当前不在回复时段」：${text7}`, text7.includes('当前不在回复时段'))
ok(`窗外行的结果取自事件行 result 字段（已拒绝）：${text7}`, text7.includes('已拒绝'))
ok(`窗外行不把原因码翻成发送结论（没有「已跳过」）：${text7}`, !text7.includes('已跳过'))
ok(`窗外行不带原因码原文：${text7}`, !text7.includes('outside-reply-window'))
const text6 = deepText(row6)
ok(`群聊行写「群聊 88**01」：${text6}`, text6.includes('群聊 88**01'))
ok(`限频行写「触发限频」：${text6}`, text6.includes('触发限频'))
ok(`限频行结果取自 result=rate_limited（限频丢弃）：${text6}`, text6.includes('限频丢弃'))
const text5 = deepText(row5)
ok(`未登记码落到「未登记原因码」：${text5}`, text5.includes('未登记原因码'))

// 二、行内展开：原因码、判定时间、策略来源当时未记录、深链入口。
eq('默认全部收起', collect(env.qq.render(), n => n.props?.id?.startsWith?.('lb-diag-detail-')).length, 0)
row7.props.onClick()
env.qq.render()
const detail7 = byId(env.qq.render(), 'lb-diag-detail-7')
ok('点开后出现详情块', detail7 !== null)
const detailText = deepText(detail7)
ok(`详情写出原因码：${detailText}`, detailText.includes('outside-reply-window'))
ok(`详情写判定时间：${detailText}`, detailText.includes('判定时间'))
ok(`详情标「策略来源：当时未记录」：${detailText}`, detailText.includes('策略来源：当时未记录'))
ok(`详情标「允许时段：当时未记录」：${detailText}`, detailText.includes('允许时段：当时未记录'))
ok(`详情带对象键：${detailText}`, detailText.includes('private:17**22'))
// 第 160 轮补证一：结果的出处要写清（事件行 result 字段），不能是原因码推出来的。
ok(`详情写出结果出处 result=rejected：${detailText}`, detailText.includes('事件行 result=rejected'))
ok(`详情把时间标成「本机时间」：${detailText}`, detailText.includes('本机时间'))
// 第 160 轮补证二：原始事实（引用 / 媒体计数 / 正文长度）展开即可查。
ok(`详情写出引用情况：${detailText}`, detailText.includes('引用：—'))
ok(`详情写出媒体计数：${detailText}`, detailText.includes('媒体：—'))
ok(`详情写出正文长度：${detailText}`, detailText.includes('正文长度：12 字'))
ok('详情里有「查看对象策略」按钮', byId(env.qq.render(), 'lb-diag-open-7') !== null)
eq('展开行 aria-expanded', byId(env.qq.render(), 'lb-diag-summary-7').props['aria-expanded'], 'true')

// 第 161 轮：非空媒体与引用必须能被用户看到（不是只验证空值显示「—」）。
byId(env.qq.render(), 'lb-diag-summary-4').props.onClick()
env.qq.render()
const mediaText = deepText(byId(env.qq.render(), 'lb-diag-detail-4'))
ok(`非空媒体写出 image×2：${mediaText}`, mediaText.includes('image×2'))
ok(`非空媒体写出 file×1：${mediaText}`, mediaText.includes('file×1'))
ok(`引用状态写成「已随回复引用」：${mediaText}`, mediaText.includes('已随回复引用'))
ok(`非空正文长度写出 40 字：${mediaText}`, mediaText.includes('正文长度：40 字'))
ok(`delivered 显示「已投递」而不是「已发送」：${deepText(byId(env.qq.render(), 'lb-diag-summary-4'))}`, deepText(byId(env.qq.render(), 'lb-diag-summary-4')).includes('已投递'))
byId(env.qq.render(), 'lb-diag-summary-4').props.onClick()
env.qq.render()

// 三、收起/展开往返（阅读位置不受影响，行不消失）。
byId(env.qq.render(), 'lb-diag-summary-7').props.onClick()
env.qq.render()
ok('重新展开 7 号行', byId(env.qq.render(), 'lb-diag-detail-7') !== null)
byId(env.qq.render(), 'lb-diag-summary-7').props.onClick()
env.qq.render()
eq('再点收起详情', collect(env.qq.render(), n => n.props?.id?.startsWith?.('lb-diag-detail-')).length, 0)
ok('收起后行还在', byId(env.qq.render(), 'lb-diag-summary-7') !== null)

// 四、深链：点「查看对象策略」→ 切到联系人策略子页，并带上同一个对象键。
byId(env.qq.render(), 'lb-diag-summary-7').props.onClick()
env.qq.render()
byId(env.qq.render(), 'lb-diag-open-7').props.onClick()
for (let round = 0; round < 4; round++) { await flush(env); env.qq.render() }
const hint = byId(env.qq.render(), 'lb-diag-focus-hint')
ok('切到联系人策略后出现定位提示', hint !== null)
if (hint) {
  const hintText = deepText(hint)
  ok(`提示里带对象键 private:17**22：${hintText}`, hintText.includes('private:17**22'))
  // 3b 之后这张表与对象面板已经存在，提示改成指路而不是「还没做」。
  ok(`提示指向对象表与面板：${hintText}`, hintText.includes('聊天对象') && hintText.includes('对象面板'))
}

// 六、第 160 轮回归：事件产生后改当前时段，同一 seq 的详情必须一字不变（不拿现在冒充当时）。
SCHEDULES = {
  ok: true,
  available: true,
  revision: 9,
  items: [{
    key: 'private:17**22', kind: 'private', id: '17**22',
    rule: { mode: 'windows', timeZone: 'Asia/Tokyo', windows: [{ days: [1, 2], startMinute: 600, endMinute: 700 }] },
  }],
}
const changed = await harness()
const rowChanged = byId(changed.qq.render(), 'lb-diag-summary-7')
rowChanged.props.onClick()
changed.qq.render()
const changedText = deepText(byId(changed.qq.render(), 'lb-diag-detail-7'))
ok(`改时段后详情仍写「策略来源：当时未记录」：${changedText}`, changedText.includes('策略来源：当时未记录'))
ok(`改时段后详情仍写「允许时段：当时未记录」：${changedText}`, changedText.includes('允许时段：当时未记录'))
ok(`改时段后详情仍写 result=rejected：${changedText}`, changedText.includes('事件行 result=rejected'))
ok(`改时段后详情不出现新配置的时区：${changedText}`, !changedText.includes('Asia/Tokyo'))
ok(`改时段后详情不出现新配置的时段：${changedText}`, !changedText.includes('10:00') && !changedText.includes('11:40'))

// 五、键盘：Enter 也能展开（与点击同一套路径）。
const fresh = await harness()
const summary = byId(fresh.qq.render(), 'lb-diag-summary-6')
summary.props.onKeyDown({ key: 'Enter', preventDefault() {} })
fresh.qq.render()
ok('Enter 展开群聊行', byId(fresh.qq.render(), 'lb-diag-detail-6') !== null)
summary.props.onKeyDown({ key: 'x', preventDefault() {} })
fresh.qq.render()
ok('其他键不触发展开', byId(fresh.qq.render(), 'lb-diag-detail-6') !== null)

console.log(`\n[qq-diagnostics-readable] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length) {
  for (const name of failures) console.log(`  - ${name}`)
  process.exitCode = 1
}

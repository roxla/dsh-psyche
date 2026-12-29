// QQ-UI-3d：运行日志改成全宽表格、按钮文案统一、行内详情直接给原因码与脱敏对象。
//
// 只驱动 dist/client/index.js（与 qq-model-effective.mjs 同一套假 React 装置）。
// 画面层的滚动位置恢复用「ref 指到可读写 scrollTop 的假节点」验时序，不依赖真实 DOM（见第 ⑤ 段）。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { openRunningQqPanel } from './helpers/running-panel.mjs'

let passed = 0
const failures = []
function ok(name, value) { if (value) passed++; else failures.push(name); console.log(`  ${value ? 'ok' : 'FAIL'} ${name}`) }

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
const subTab = (tree, text) => find(tree, n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === text)

const LOGS = [
  { seq: 11, at: '2026-11-29T03:00:00.000Z', level: 'info', message: '[psyche][qq] 配置已应用 revision=3', reason: 'config-applied' },
  { seq: 12, at: '2026-11-29T03:00:05.000Z', level: 'warn', message: '[psyche][qq] 联系人策略抑制', reason: 'contact-suppressed', object: '17***22' },
  { seq: 13, at: '2026-11-29T03:00:09.000Z', level: 'error', message: '[psyche][qq] 投递失败', object: '群 17***22' },
]

const baseAnswer = url => {
  if (url.includes('/qq/admin/session')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/access')) return { ok: true, available: true, revision: 1, owner: '10001', extra: [], groups: [], source: 'host', hasOverride: false }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  // 先匹配 diagnostics：`/api/psyche/qq/diagnostics` 也包含 `/api/psyche/qq`，
  // 顺序反了会把它当成主视图，`diag.items` 就成 undefined。
  if (url.includes('/diagnostics')) return { ok: true, available: true, items: [] }
  if (url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) return { ok: true, available: true, state: 'ready' }
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected',
      account: { view: 'initial', uinMasked: '1****', nickname: 'x', online: true },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****', extraCount: 0, extraMasked: [], groupsCount: 0, groupsMasked: [] },
      counts: { received: 0, delivered: 0, sendErrors: 0, rejected: 0, rejectReplies: 0, rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0 },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
      logs: LOGS, pendingReminders: { items: [], available: true },
      blocked: { available: true, counts: { private: 0, groups: 0 }, items: [] },
    }
  }
  return { ok: true }
}

function createPage() {
  const requests = []
  let next = 0, plugin, Page
  const context = {
    console, AbortController, URLSearchParams,
    document: { activeElement: null, getElementById() { return null }, querySelector() { return null } },
    setInterval() { return ++next }, clearInterval() {},
    setTimeout() { return ++next }, clearTimeout() {},
    fetch(url) { return new Promise((resolve, reject) => requests.push({ url: String(url), options: {}, resolve, reject })) },
    __ModuleLoader__: { load(spec) { plugin = spec.factory(() => React) } },
  }
  vm.runInNewContext(readFileSync('dist/client/index.js', 'utf8'), context)
  plugin.apply({ slots: { inject(_name, cb) { return cb() }, register(meta, component) { if (meta.name === 'main') Page = component; return () => {} } } })
  const unwrapHost = el => { let node = el; while (node && node.type?.prototype?.render) node = Array.isArray(node.props.children) ? node.props.children[0] : node.props.children; return node }
  const child = unwrapHost(Page({}).props.children[0])
  const page = mount(child.type)
  const open = id => { find(page.render(), n => n.props?.id === 'lb-tab-' + id).props.onClick(); page.render() }
  const settle = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); page.render() }
  const reply = async (request, body) => { request.resolve({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body }); await settle() }
  return { page, requests, open, settle, reply }
}

const harness = async () => {
  const p = createPage()
  await openRunningQqPanel(p)
  const node = find(p.page.render(), n => n.type?.name === 'QqAdminTab')
  if (!node) throw new Error('QqAdminTab not mounted')
  const qq = mount(node.type, node.props)
  const flush = async () => {
    for (let guard = 0; guard < 120 && p.requests.length > 0; guard++) {
      const request = p.requests.shift()
      await p.reply(request, baseAnswer(request.url))
    }
  }
  await flush()
  subTab(qq.render(), '运行日志').props.onClick()
  for (let round = 0; round < 8; round++) { await flush(); qq.render() }
  const refresh = async (view, logs) => {
    qq.props = { ...qq.props, stamp: (qq.props.stamp ?? 0) + 1 }
    qq.render()
    await p.settle()
    const index = p.requests.findIndex(r => r.url === '/api/psyche/qq')
    if (index < 0) throw Error('panel refresh missing')
    const panel = baseAnswer('/api/psyche/qq')
    panel.account.view = view
    panel.logs = logs
    await p.reply(p.requests.splice(index, 1)[0], panel)
    qq.render()
    await flush()
  }
  return { qq, refresh }
}

const { qq, refresh } = await harness()
const tree = () => qq.render()

// ① 全宽表格：容器、三列表头、每行按 seq 有稳定 id。
{
  const table = byId(tree(), 'lb-log-table')
  ok('运行日志有表格容器 lb-log-table', table !== null)
  ok('表格是整宽（width:100%）', table?.props?.style?.width === '100%')
  const header = deepText(table).includes('时间') && deepText(table).includes('级别') && deepText(table).includes('内容')
  ok('表头有 时间 / 级别 / 内容 三列', header)
  const rows = findAll(tree(), n => typeof n.props?.id === 'string' && n.props.id.startsWith('lb-log-row-'))
  ok('每条日志是一行，id 用 seq 命名', rows.length === 3 && rows.some(r => r.props.id === 'lb-log-row-13'))
  ok('行是网格三列（不是一行纯文本）', rows[0]?.props?.style?.display === 'grid')
}

// ② 按钮文案：清空当前视图；不再出现「清屏」。
{
  const text = deepText(tree())
  ok('清空按钮文案是「清空当前视图」', text.includes('清空当前视图'))
  ok('不再出现旧文案「清屏」', !text.includes('清屏'))
  ok('清空按钮有稳定 id', byId(tree(), 'lb-log-clear') !== null)
}

// ③ 行内详情：结构化字段直接显示；没有就是「未记录」，不猜。
{
  const openRow = seq => { byId(tree(), `lb-log-row-${seq}`).props.onClick(); }
  openRow(13)
  const detail = deepText(byId(tree(), 'lb-log-detail-object'))
  ok('有对象时详情直接写出脱敏对象', detail.includes('群 17***22'))
  const reasonMissing = deepText(byId(tree(), 'lb-log-detail-reason'))
  ok('该条没有原因码时写「未记录」', reasonMissing.includes('未记录'))

  openRow(13)
  openRow(12)
  ok('有原因码时详情写原因码', deepText(byId(tree(), 'lb-log-detail-reason')).includes('contact-suppressed'))
  ok('有对象时详情写对象', deepText(byId(tree(), 'lb-log-detail-object')).includes('17***22'))
}

// ④ 暂停：内容冻结（行集合不变）、按钮切到「继续」，再点回来恢复实时。
{
  const pause = find(tree(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '暂停滚动')
  ok('有暂停按钮', pause !== null)
  pause.props.onClick()
  const pausedIds = findAll(tree(), n => typeof n.props?.id === 'string' && n.props.id.startsWith('lb-log-row-')).map(r => r.props.id)
  ok('暂停后按钮变成「继续」', find(tree(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '继续') !== null)
  ok('暂停后仍是同样的三行（位置不因新数据跳动）', pausedIds.length === 3)
  find(tree(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '继续').props.onClick()
  ok('恢复后按钮变回「暂停滚动」', find(tree(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '暂停滚动') !== null)
}

// ⑤ 暂停保留阅读位置（第 177 轮点名的行为证据）：
// 把容器 ref 指到一个可读写 scrollTop 的节点，暂停时记下 137；在记录之后、effect 执行之前
// 把位置打回 0 模拟渲染扰动，effect 必须把它写回 137。删掉写回逻辑这条会失败。
{
  const rows = byId(tree(), 'lb-log-rows')
  ok('滚动容器挂了 ref', rows?.props?.ref !== null && typeof rows?.props?.ref === 'object')
  const scroller = { scrollTop: 137 }
  rows.props.ref.current = scroller
  const pause = find(tree(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '暂停滚动')
  ok('暂停前按钮仍是「暂停滚动」', pause !== null)
  pause.props.onClick()
  scroller.scrollTop = 0
  tree() // 触发渲染，暂停态的 effect 在这里执行
  ok('暂停后把阅读位置恢复到 137（不是回到顶部）', scroller.scrollTop === 137)
  find(tree(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '') === '继续').props.onClick()
  tree()
  ok('恢复后不把位置再写一次（保持用户当前阅读位置）', scroller.scrollTop === 137)
}

// 相同脱敏账号、相同序号不能证明仍是原来的桥和账号代次。
{
  const logs = message => [{ ...LOGS[1], message }]
  const table = () => deepText(byId(tree(), 'lb-log-table'))
  const search = () => find(tree(), n => n.props?.['aria-label'] === '搜索日志内容')
  subTab(tree(), '暂停滚动').props.onClick()
  search().props.onChange({ target: { value: '联系人' } })
  await refresh('initial', logs('NEW_IN_INITIAL'))
  ok('同代刷新保留暂停内容和展开行', table().includes('联系人策略抑制') && !!byId(tree(), 'lb-log-detail-reason'))
  await refresh('next', logs('NEXT_BRIDGE'))
  ok('换桥立即舍弃旧快照与筛选', table().includes('NEXT_BRIDGE') && !table().includes('联系人策略抑制') && search().props.value === '')
  ok('相同序号不复用详情或暂停状态', !byId(tree(), 'lb-log-detail-reason') && !!subTab(tree(), '暂停滚动'))
  byId(tree(), 'lb-log-row-12')?.props.onClick()
  byId(tree(), 'lb-log-clear').props.onClick()
  ok('清空视图同时关闭选中详情', !byId(tree(), 'lb-log-detail-reason'))
  await refresh('next', logs('ALREADY_CLEARED'))
  ok('同代继续隐藏已清空的日志', !table().includes('ALREADY_CLEARED'))
  await refresh(undefined, logs('GLOBAL_ONLY'))
  ok('停用桥后不继承账号清空位置', table().includes('GLOBAL_ONLY'))
  byId(tree(), 'lb-log-clear').props.onClick()
  await refresh('reconnected', logs('RECONNECTED'))
  ok('重新登录不继承无账号时的清空位置', table().includes('RECONNECTED'))
}

console.log(`\n[qq-logs-view] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length > 0) {
  console.log('失败项：', failures.join(' | '))
  process.exitCode = 1
}

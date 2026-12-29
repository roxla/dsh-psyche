// QQ-UI-3e：运行概览三个计数可点去对应记录、工作区四行并列。
//
// 与 qq-logs-view.mjs 同一套假 React 装置，只驱动 dist/client/index.js。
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

const WORKSPACE = {
  ok: true, state: 'registered', label: '已登记',
  cwd: 'D:\\ws\\psyche', cwdSource: 'config',
  expectedTitle: '心灵工作区', actualTitle: '心灵工作区', memberCount: 2,
  targetSessionId: 'sess-abc', attempt: { ok: true, step: 'append', at: '2026-11-29T04:00:00.000Z' },
  memberVerify: 'contains', readAt: null, checkedAt: '2026-11-29T04:00:02.000Z', reason: null,
}

// 第 179 轮：贯通验收用的对象与提醒数据（引用 3b 已冻结的对象面板口径）。
const SCHEDULES = {
  ok: true, available: true, revision: 5,
  items: [
    { key: 'private:17**22', kind: 'private', id: '17**22', authorized: true, rule: { mode: 'windows', timeZone: 'Asia/Shanghai', windows: [{ days: [1, 2, 3, 4, 5], startMinute: 1080, endMinute: 1380 }] } },
  ],
}
const CONTACT_LIMITS = { ok: true, available: true, revision: 5, applied: true, items: [{ key: 'private:17**22', kind: 'private', id: '17**22', maxPerHour: 10, inherited: 10, source: 'overlay' }] }
const REPLY_STATUS = { ok: true, available: true, status: 'applied', note: null, items: [{ key: 'private:17**22', inWindow: false, nextAllowedAt: null, source: 'object' }] }

const DIAG_ITEMS = [
  { seq: 31, at: '2026-11-29T04:10:00.000Z', direction: 'in', target: 'private', contactRef: '17**22', result: 'delivered', errorCode: null, textLength: 5, media: [], quote: null },
  { seq: 32, at: '2026-11-29T04:11:00.000Z', direction: 'out', target: 'private', contactRef: '17**22', result: 'failed', errorCode: 'transport-error', textLength: 8, media: [], quote: null },
  { seq: 33, at: '2026-11-29T04:12:00.000Z', direction: 'in', target: 'private', contactRef: '18**33', result: 'rejected', errorCode: 'unauthorized-private', textLength: 3, media: [], quote: null },
  { seq: 34, at: '2026-11-29T04:13:00.000Z', direction: 'in', target: 'private', contactRef: '17**22', result: 'accepted', errorCode: 'outside-reply-window', textLength: 12, media: [], quote: null },
]

const answerDiagnostics = url => {
  const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '')
  const items = DIAG_ITEMS.filter(item => {
    if (query.get('direction') && query.get('direction') !== item.direction) return false
    if (query.get('target') && query.get('target') !== item.target) return false
    if (query.get('result') && query.get('result') !== item.result) return false
    if (query.get('contactRef') && query.get('contactRef') !== item.contactRef) return false
    return true
  })
  return { ok: true, available: true, items, matched: items.length, nextBefore: null, accountView: 'view-1' }
}

let channelState = {}
const baseAnswer = url => {
  if (url.includes('/qq/admin/session')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/reply-schedules')) return SCHEDULES
  if (url.includes('/qq/admin/reply-status')) return REPLY_STATUS
  if (url.includes('/qq/admin/contact-limits')) return CONTACT_LIMITS
  if (url.includes('/qq/admin/access')) return { ok: true, available: true, revision: 1, owner: '10001', extra: [], groups: [], source: 'host', hasOverride: false }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/diagnostics')) return answerDiagnostics(url)
  if (url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) return WORKSPACE
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected', ...channelState,
      account: { uinMasked: '1****', nickname: 'x', online: true, view: 'view-1' },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****', extraCount: 1, extraMasked: ['17**22'], groupsCount: 0, groupsMasked: [] },
      counts: { received: 12, delivered: 7, sendErrors: 3, rejected: 2, rejectReplies: 0, rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0 },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
      logs: [],
      pendingReminders: {
        available: true, total: 1, awaitingVerdict: 1,
        items: [{ reminderId: 'rm_abc123def456', dueAt: '2026-11-29T05:00:00.000Z', scheduledAt: '2026-11-29T06:30:00.000Z', state: 'waiting' }],
      },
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
    for (let guard = 0; guard < 120 && p.requests.length > 0; guard++) await p.reply(p.requests.shift(), baseAnswer(p.requests[0]?.url ?? ''))
  }
  const settleAll = async () => {
    for (let guard = 0; guard < 60 && p.requests.length > 0; guard++) {
      const request = p.requests.shift()
      await p.reply(request, baseAnswer(request.url))
    }
    qq.render()
  }
  await settleAll()
  return { qq, settleAll, p }
}

channelState = { enabled: false, blockedReason: 'participant-unavailable', connection: 'unknown',
  channel: { source: 'plugin', status: 'missing', version: null, available: false } }
const unavailable = await harness()
const unavailableTree = unavailable.qq.render()
ok('独立 QQ 组件未注册时给出启用提示', deepText(unavailableTree).includes('未检测到独立 QQ 插件'))
ok('未注册时禁用桥接连接', find(unavailableTree, n => n.type === 'button' && n.props?.key === 'connect')?.props.disabled === true)
channelState = { channel: { source: 'plugin', status: 'active', version: '0.0.15', available: true },
  protocol: {profile:'snowluma-compat', accountVerification:'legacy', receiptMode:'legacy-isolated', pendingSends:2} }
const { qq, settleAll, p } = await harness()
ok('回执关联规则及等待数', deepText(qq.render()).includes('每次独立连接，兼容无标识回执 · 等待 2 笔'))
ok('实际可用的独立组件显示版本与授权', deepText(qq.render()).includes('独立 QQ 插件 · 0.0.15 · 已授权'))
const tree = () => qq.render()
const TAB = { ops: '运行管理', contacts: '联系人策略', model: '模型与推理', events: '诊断事件', logs: '运行日志' }
const navTab = id => find(tree(), n => n.type === 'button' && n.props?.['aria-label'] === TAB[id])
const navSelected = id => navTab(id)?.props?.['aria-selected'] === true
const openTab = id => { navTab(id).props.onClick(); tree() }
const resultSelect = () => findAll(tree(), n => n.type === 'select').find(n => findAll(n, m => m.type === 'option' && m.props?.value === 'failed').length > 0)
const optionSelect = value => findAll(tree(), n => n.type === 'select').find(n => findAll(n, m => m.type === 'option' && m.props?.value === value).length > 0)
const inputByPlaceholder = text => find(tree(), n => n.props?.placeholder === text)
const diagRows = () => findAll(tree(), n => typeof n.props?.id === 'string' && n.props.id.startsWith('lb-diag-row-')).map(n => n.props.id)

// ① 三个计数可点，且「收到」不做假链接。
{
  ok('已投递计数是可点的按钮', byId(tree(), 'lb-stat-delivered')?.type === 'button')
  ok('发送失败计数是可点的按钮', byId(tree(), 'lb-stat-send-errors')?.type === 'button')
  ok('未授权私聊计数是可点的按钮', byId(tree(), 'lb-stat-rejected')?.type === 'button')
  ok('「收到」没有对应事件结果码，不做链接', byId(tree(), 'lb-stat-received') === null)
  ok('计数区写明两套口径不同', deepText(byId(tree(), 'lb-stat-hint')).includes('口径不同'))
  ok('计数区写明「发送失败」含超时未知', deepText(byId(tree(), 'lb-stat-hint')).includes('结果未知'))
}

// ② 点「发送失败」跳到诊断事件，并带出方向=出站 + 结果=发送失败的筛选。
{
  byId(tree(), 'lb-stat-send-errors').props.onClick()
  tree()
  ok('点计数后切到诊断事件段', navSelected('events'))
  ok('结果筛选被设成 failed', resultSelect()?.props?.value === 'failed')
  ok('方向筛选被设成 out', optionSelect('out')?.props?.value === 'out')
  ok('诊断页仍是同一个卡片实例（原因分类筛选还在）', byId(tree(), 'lb-diag-cat-全部') !== null)
  await settleAll()
  ok('列表只显示发送失败那条（已投递被排除）', diagRows().includes('lb-diag-row-32') && !diagRows().includes('lb-diag-row-31'))
}

// ③ 换一个计数：已投递 → delivered（入站）／未授权私聊 → rejected（入站 · 私聊）。
{
  openTab('ops')
  byId(tree(), 'lb-stat-delivered').props.onClick()
  tree()
  ok('点「已投递」把结果筛选设成 delivered', resultSelect()?.props?.value === 'delivered')
  ok('点「已投递」同时把方向设成入站', optionSelect('in')?.props?.value === 'in')
  await settleAll()
  ok('「已投递」只看得到已投递那条', diagRows().includes('lb-diag-row-31') && !diagRows().includes('lb-diag-row-32'))
  openTab('ops')
  byId(tree(), 'lb-stat-rejected').props.onClick()
  tree()
  ok('点「未授权私聊」把结果筛选设成 rejected', resultSelect()?.props?.value === 'rejected')
  ok('点「未授权私聊」同时把方向设成入站、对象设成私聊', optionSelect('in')?.props?.value === 'in' && optionSelect('private')?.props?.value === 'private')
}

// ③b 第 179 轮：从概览进入要清掉上一批无关筛选（否则会看到空表或别的对象）。
{
  // 先造一批残留：原因分类选「权限」、对象与时间筛选填上值。
  openTab('events')
  const perm = byId(tree(), 'lb-diag-cat-权限')
  if (perm) perm.props.onClick()
  tree()
  inputByPlaceholder('Contact 脱敏号').props.onChange({ target: { value: '18***33' } })
  tree()
  inputByPlaceholder('Room 脱敏号').props.onChange({ target: { value: '99***88' } })
  tree()
  await settleAll()
  openTab('ops')
  byId(tree(), 'lb-stat-send-errors').props.onClick()
  tree()
  ok('从概览进入时原因分类回到「全部」', byId(tree(), 'lb-diag-cat-全部')?.props?.['aria-pressed'] === 'true')
  ok('从概览进入时对象筛选被清空', (inputByPlaceholder('Contact 脱敏号')?.props?.value ?? '') === '' && (inputByPlaceholder('Room 脱敏号')?.props?.value ?? '') === '')
  await settleAll()
  ok('清掉残留筛选后能看到目标失败行', diagRows().includes('lb-diag-row-32'))
  ok('清掉残留筛选后不会漏成空表', diagRows().length === 1)
}

// ④ 工作区四行并列：目标会话 / 登记回执 / 成员核验 / 最近有效读回，且排在状态与目录之前。
{
  openTab('ops')
  const advanced = find(tree(), n => n.type === 'button' && n.props?.['aria-label'] === '高级诊断')
  ok('有高级诊断开关', advanced !== null)
  advanced.props.onClick()
  tree()
  await settleAll()
  ok('工作区四行容器存在', byId(tree(), 'lb-ws-four') !== null)
  ok('第一行是目标会话', deepText(byId(tree(), 'lb-ws-target')).includes('sess-abc'))
  ok('第二行是登记回执（成功 · append）', deepText(byId(tree(), 'lb-ws-receipt')).includes('成功') && deepText(byId(tree(), 'lb-ws-receipt')).includes('append'))
  ok('第三行是成员核验（清单里已包含它）', deepText(byId(tree(), 'lb-ws-verify')).includes('清单里已包含它'))
  ok('第四行是最近有效读回，没读到就写「未核验」', deepText(byId(tree(), 'lb-ws-readback')).includes('未核验'))
  const text = deepText(byId(tree(), 'lb-ws-four'))
  const order = ['目标会话', '登记回执', '成员核验', '最近有效读回'].map(label => text.indexOf(label))
  ok('四行顺序固定（目标会话 → 登记回执 → 成员核验 → 最近有效读回）', order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])))
  const page = deepText(tree())
  ok('四行排在「状态 / 目录」之前', page.indexOf('目标会话') < page.indexOf('宿主实际名'))
}

// ⑤ 第 159 轮留给 3e 的贯通证据：从运行管理看「窗外判定」，再进同一对象的「当前规则」；
//    提醒侧从待投递提醒读出「已延后」与下一次时间。对象面板本身是 3b 已冻结的覆盖，这里只验贯通落点。
{
  openTab('ops')
  if (find(tree(), n => n.type === 'button' && n.props?.['aria-label'] === '高级诊断')?.props?.['aria-expanded'] === 'false') {
    const toggle = find(tree(), n => n.type === 'button' && n.props?.['aria-label'] === '高级诊断')
    if (toggle) toggle.props.onClick()
    tree()
    await settleAll()
  }
  const text = deepText(tree())

  ok('待投递提醒显示「已延后」', text.includes('已延后'))
  ok('待投递提醒给出预计最早时间', text.includes('预计最早'))
  ok('待投递提醒标出「待裁决」条数', text.includes('待裁决'))

  openTab('events')
  // 三组筛选回到「全部」：分别用各 select 独有的 option 定位（方向 out / 目标 private / 结果 failed）。
  for (const marker of ['out', 'private', 'failed']) {
    const select = findAll(tree(), n => n.type === 'select').find(n => findAll(n, m => m.type === 'option' && m.props?.value === marker).length > 0)
    if (select) select.props.onChange({ target: { value: 'all' } })
  }
  tree()
  await settleAll()
  const summary = byId(tree(), 'lb-diag-summary-34')
  ok('诊断事件里有窗外判定那条', summary !== null)
  summary.props.onClick()
  tree()
  const detail = deepText(byId(tree(), 'lb-diag-detail-34'))
  ok('详情写出窗外判定原因（原因码 + 分类）', detail.includes('outside-reply-window') && detail.includes('策略'))
  ok('详情照抄事件行的 result', detail.includes('result=accepted'))
  byId(tree(), 'lb-diag-open-34').props.onClick()
  tree()
  // 进入联系人段后才会发起那五路读回，答复完再渲染一次面板才齐全。
  await settleAll()
  tree()
  await settleAll()
  tree()
  ok('深链进入联系人策略段', navSelected('contacts'))
  const drawer = byId(tree(), 'lb-object-drawer')
  ok('同一对象的当前规则面板被打开', drawer !== null)
  ok('面板指向那条事件的对象键', deepText(drawer ?? '').includes('private:17**22'))
  ok('面板给出当前规则', deepText(drawer ?? '').includes('当前规则'))
}

console.log(`\n[qq-ops-overview] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length > 0) {
  console.log('失败项：', failures.join(' | '))
  process.exitCode = 1
}

// Exercise the shipped script bundle through its registered page and real handlers.
// The small hook runner supplies scheduling only; no production source is rewritten.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
let passed = 0
const failures = []
function ok(name, value) { if (value) passed++; else failures.push(name); console.log(`  ${value ? 'ok' : 'FAIL'} ${name}`) }
function eq(name, actual, expected) { ok(name, JSON.stringify(actual) === JSON.stringify(expected)) }
let active
const React = {
  Component: class {}, Fragment: Symbol('Fragment'),
  createElement(type, props, ...children) { return { type, props: { ...props, children } } },
  useState(initial) { const r = active, i = r.cursor++; if (!(i in r.slots)) r.slots[i] = typeof initial === 'function' ? initial() : initial; return [r.slots[i], next => { r.slots[i] = typeof next === 'function' ? next(r.slots[i]) : next; r.dirty = true }] },
  useRef(initial) { const r = active, i = r.cursor++; return r.slots[i] ??= { current: initial } },
  useEffect(fn, deps) { const r = active, i = r.cursor++, old = r.slots[i]; if (!old || deps.some((d, j) => d !== old.deps[j])) { r.slots[i] = { deps, cleanup: old?.cleanup }; r.effects.push(() => { r.slots[i].cleanup?.(); r.slots[i].cleanup = fn() }) } },
  useMemo(fn, deps) { const r = active, i = r.cursor++, old = r.slots[i]; if (!old || deps.some((d, j) => d !== old.deps[j])) r.slots[i] = { deps, value: fn() }; return r.slots[i].value },
}
function mount(fn, props = {}) {
  const r = { slots: [], cursor: 0, effects: [], dirty: true, tree: null, props,
    render() { let loops = 0; do { if (++loops > 20) throw Error('render loop'); this.dirty = false; this.cursor = 0; active = this; this.tree = fn(this.props); const effects = this.effects.splice(0); for (const f of effects) f() } while (this.dirty); return this.tree },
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
const textOf = node => { const text = node?.props?.children; return Array.isArray(text) ? text.join('') : text }
function createPage(appearance = new Map()) {
  const requests = [], intervals = new Map(), timers = new Map()
  let next = 0, plugin, Page
  const context = {
    console, AbortController, URLSearchParams,
    localStorage: {
      getItem(key) { return appearance?.get(key) ?? null },
      setItem(key, value) { if (!appearance) throw new Error('blocked'); appearance.set(key, value) },
    },
    setInterval(fn) { intervals.set(++next, fn); return next }, clearInterval(id) { intervals.delete(id) },
    setTimeout(fn) { timers.set(++next, fn); return next }, clearTimeout(id) { timers.delete(id) },
    fetch(url, options = {}) { return new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })) },
    __ModuleLoader__: { load(spec) { plugin = spec.factory(() => React) } },
  }
  vm.runInNewContext(readFileSync('dist/client/index.js', 'utf8'), context)
  plugin.apply({ slots: { inject(_name, cb) { return cb() }, register(meta, component) { if (meta.name === 'main') Page = component; return () => {} } } })
  // PanelHost 外面现在包了一层页签级错误边界（class 组件）：这里的假 React 不渲染 class，
  // 所以往下剥到真正的页面组件再挂。真 React 的隔离行为由 test/panel-boundary.ts 负责验。
  const unwrapHost = el => { let node = el; while (node && node.type?.prototype?.render) node = Array.isArray(node.props.children) ? node.props.children[0] : node.props.children; return node }
  const child = unwrapHost(Page({}).props.children[0])
  const page = mount(child.type)
  const settings = () => find(page.render(), n => n.type?.name === 'SettingsTab')
  const open = id => { find(page.render(), n => n.props?.id === 'lb-tab-' + id).props.onClick(); page.render() }
  const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); page.render() }
  const reply = async (request, body, status = 200) => { request.resolve({ ok: status >= 200 && status < 300, status, json: async () => body }); await settle() }
  const poll = () => { [...intervals.values()][0](); page.render(); return requests.at(-1) }
  return { page, requests, intervals, timers, settings, open, settle, reply, poll }
}
const snapshot = (sea = false, promptSection = null) => ({ ok: true, enabled: true, prefs: { sea, promptSection }, settings: [], personaInit: null, notes: [], state: null, proposals: [], behavior: null,
  bootstrap: { ready: true, reason: null, protectedExisting: true } })
async function createRunningPage(appearance) {
  const host = createPage(appearance)
  await host.reply(host.requests[0], snapshot())
  return host
}
const ack = (sea, promptSection) => ({ ok: true, prefs: { sea, promptSection } })
const p = createPage()
ok('normal settings navigation is absent before bootstrap is known', !find(p.page.tree, n => n.props?.id === 'lb-tab-settings'))
await p.reply(p.requests[0], { ...snapshot(), bootstrap: { ready: false, reason: 'setup', protectedExisting: false } })
const setup = find(p.page.tree, n => n.type?.name === 'BootstrapPage')
ok('setup cannot present default preferences as confirmed', Boolean(setup) && !p.settings())
const brokenSetup = mount(setup.type, { ...setup.props, data: { ...snapshot(), bootstrap: {
  ready: false, reason: 'setup', protectedExisting: true,
  diagnostics: [{at:'2026-12-16T01:00:00Z', scope:'人格校验', message:'identity-drift · 暂停运行'}],
} } })
ok('setup shows startup faults before the operations tab is available',
  Boolean(find(brokenSetup.tree, n => n.props?.['data-dsh-part'] === 'startup-diagnostics')) &&
  JSON.stringify(brokenSetup.tree).includes('identity-drift'))
await p.reply(p.poll(), snapshot())
p.open('settings')
eq('reads raw null inheritance state', p.settings().props.data.prefs, { sea: false, promptSection: null })
let node = p.settings(), settingsUi = mount(node.type, node.props)
const select = find(settingsUi.tree, n => n.props?.id === 'lb-pref-promptSection')
eq('three-state selector preserves inherit', select.props.value, 'inherit')
eq('three-state selector offers all options', select.props.children.filter(Boolean).map(n => n.props.value), ['inherit', 'true', 'false'])
select.props.onChange({ target: { value: 'true' } }); p.page.render()
eq('true written as boolean', JSON.parse(p.requests.at(-1).options.body), { promptSection: true })
eq('does not update before server confirmation', p.settings().props.data.prefs.promptSection, null)
ok('only changed field locked', p.settings().props.prefs.promptSection.pending && !p.settings().props.prefs.sea.pending)
const write1 = p.requests.at(-1), length = p.requests.length
p.settings().props.onPref('promptSection', false)
eq('rapid second action on locked field does not send', p.requests.length, length)
p.settings().props.onPref('sea', true)
const write2 = p.requests.at(-1)
ok('other field can save concurrently', write2 !== write1)
const oldRead = p.poll()
await p.reply(write2, ack(true, true))
eq('ack applies only its own field', p.settings().props.data.prefs, { sea: true, promptSection: null })
await p.reply(write1, ack(false, true))
eq('reverse complete responses cannot overwrite newer other field', p.settings().props.data.prefs, { sea: true, promptSection: true })
await p.reply(oldRead, snapshot(false, null))
eq('panel read started during writes cannot revert confirmed fields', p.settings().props.data.prefs, { sea: true, promptSection: true })
ok('both fields unlock and show saved', Object.values(p.settings().props.prefs).every(s => !s.pending && s.saved))
p.settings().props.onPref('promptSection', false)
eq('false written as boolean', JSON.parse(p.requests.at(-1).options.body), { promptSection: false })
await p.reply(p.requests.at(-1), ack(true, false))
eq('false confirmed', p.settings().props.data.prefs.promptSection, false)
p.settings().props.onPref('promptSection', null)
eq('inherit written as JSON null', JSON.parse(p.requests.at(-1).options.body), { promptSection: null })
await p.reply(p.requests.at(-1), ack(true, null))
eq('null confirmed', p.settings().props.data.prefs.promptSection, null)
const beforeWriteRead = p.poll()
p.settings().props.onPref('sea', false)
await p.reply(p.requests.at(-1), ack(false, null))
await p.reply(beforeWriteRead, snapshot(true, true))
eq('read predating write cannot revert that field', p.settings().props.data.prefs.sea, false)
eq('unmodified field accepts newer read', p.settings().props.data.prefs.promptSection, true)
p.settings().props.onPref('sea', true)
const failedWrite = p.requests.at(-1)
p.open('overview'); p.open('settings')
ok('switching tabs preserves pending state', p.settings().props.prefs.sea.pending)
await p.reply(failedWrite, { ok: false, error: { code: 'E_IO', message: 'sensitive/path' } }, 503)
eq('HTTP failure keeps last confirmed value', p.settings().props.data.prefs.sea, false)
ok('failure unlocks only its row with stable status/code', !p.settings().props.prefs.sea.pending && /503.*E_IO/.test(p.settings().props.prefs.sea.error))
ok('server raw details not echoed', !p.settings().props.prefs.sea.error.includes('sensitive'))
node = p.settings(); settingsUi.unmount(); settingsUi = mount(node.type, node.props)
ok('save failure is visible inline alert', find(settingsUi.tree, n => n.props?.role === 'alert' && n.props?.id === 'lb-pref-status-sea'))
p.settings().props.onPref('sea', true)
await p.reply(p.requests.at(-1), { ok: true, prefs: { sea: 'true', promptSection: null } })
eq('malformed success response cannot update preference', p.settings().props.data.prefs.sea, false)
ok('malformed success reported as unconfirmed', /SAVE_UNCONFIRMED/.test(p.settings().props.prefs.sea.error))
p.settings().props.onPref('sea', true)
p.requests.at(-1).reject(Error('offline')); await p.settle()
ok('network failure unlocks with reconciliation guidance', !p.settings().props.prefs.sea.pending && /刷新核对/.test(p.settings().props.prefs.sea.error))
await p.reply(p.poll(), { error: 'unavailable' }, 500)
node = p.settings(); settingsUi.unmount(); settingsUi = mount(node.type, node.props)
eq('panel read failure disables both controls', ['sea', 'promptSection'].map(k => find(settingsUi.tree, n => n.props?.id === 'lb-pref-' + k).props.disabled), [true, true])
const countBefore = p.requests.length
p.settings().props.onPref('sea', true)
eq('handler also refuses writes while read failed', p.requests.length, countBefore)
ok('read failure retains last successful snapshot', p.settings().props.data !== null)
ok('read failure displays retry action', find(settingsUi.tree, n => n.type === 'button' && n.props.children.includes('重试读取')))
await p.reply(p.poll(), snapshot(true, null))
ok('successful retry clears read error', p.settings().props.error === null)
eq('successful later read can reconcile external changes', p.settings().props.data.prefs, { sea: true, promptSection: null })
p.settings().props.onPref('sea', false)
const lateWrite = p.requests.at(-1)
p.page.unmount(); settingsUi.unmount()
ok('unmount aborts pending request', lateWrite.options.signal.aborted)
eq('unmount removes polling', p.intervals.size, 0)
const oldData = p.settings().props.data
// A late response from a transport ignoring AbortSignal must also be harmless.
await p.reply(lateWrite, ack(false, false))
eq('late response after unmount does not replace snapshot', p.settings().props.data, oldData)
eq('settled requests release timeout handles', p.timers.size, 0)

const q = createPage()
await q.reply(q.requests[0], { ok: true })
const unavailable = find(q.page.tree, n => n.type?.name === 'BootstrapPage')
ok('missing prefs never treated as defaults', unavailable?.props.data === null && unavailable?.props.error === 'PREFS_UNAVAILABLE')
q.page.unmount()

// UI-2a1：六页导航（v29.67 起「花费」由设置下的隐藏路由升为一级页签）+ 隐藏路由可达性。
const nav = await createRunningPage()
nav.open('overview')
const headingOf = tree => { const node = find(tree, n => n.type === 'h1'); return textOf(node) }
const tabLabels = tree => collect(tree, n => n.props?.role === 'tab').map(textOf)
eq('UI-2a1 six top-level tabs', tabLabels(nav.page.render()).slice(0, 6), ['概览', '记忆', '情绪', '花费', 'QQ', '设置'])
eq('UI-2a1 exactly six visible tabs', nav.page.render() && tabLabels(nav.page.render()).length, 6)
eq('UI-2a1 overview is default route', headingOf(nav.page.render()), '概览')
nav.open('usage')
let navTree = nav.page.render()
eq('UI-2a1 spend is a first-class route with its own heading', headingOf(navTree), '花费')
ok('UI-2a1 spend route renders the usage page', Boolean(find(navTree, n => n.type?.name === 'UsageSpendTab')))
const spendTab = find(navTree, n => n.props?.role === 'tab' && textOf(n) === '花费')
ok('UI-2a1 spend tab is highlighted on its own route', spendTab.props['aria-selected'] === true)
nav.open('settings')
const usageEntry = find(nav.page.render(), n => n.type === 'button' && textOf(n) === '用量与花费')
const settingsNavComponent = nav.settings()
const settingsNav = mount(settingsNavComponent.type, settingsNavComponent.props)
const opsEntry = find(settingsNav.tree, n => n.type === 'button' && textOf(n) === '运维')
ok('UI-2a1 settings no longer duplicates the spend entry', usageEntry == null)
ok('UI-2a1 settings still exposes ops entry', Boolean(opsEntry))
opsEntry.props.onClick()
settingsNav.unmount()
navTree = nav.page.render()
eq('UI-2a1 hidden ops route keeps title', headingOf(navTree), '运维')
const backToSettings = find(navTree, n => n.type === 'button' && textOf(n) === '返回设置')
ok('UI-2a1 hidden route can return to parent', Boolean(backToSettings))
const settingsTab = find(navTree, n => n.props?.role === 'tab' && textOf(n) === '设置')
ok('UI-2a1 parent tab stays highlighted on hidden route', settingsTab.props['aria-selected'] === true)
backToSettings.props.onClick()
nav.page.render()
eq('UI-2a1 back returns to settings', headingOf(nav.page.render()), '设置')
const settingsComponent = nav.settings()
const settingsUi2 = mount(settingsComponent.type, settingsComponent.props)
const settingsTree = settingsUi2.tree
const sectionTitles = collect(settingsTree, n => n.type === 'h2').map(textOf)
eq('settings has appearance, runtime and maintenance sections', sectionTitles, ['个性化', 'DSH 运行配置', '高级与维护'])
ok('settings puts the appearance and runtime cards in the responsive grid', find(settingsTree,
  n => n.props?.className === 'lb-settings-grid')?.props.children.length === 2)
ok('settings links to DSH Plugins page', Boolean(find(settingsTree, n => n.type === 'button' && textOf(n) === '打开宿主插件设置')))
ok('UI-2a2 settings drops category filter', !find(settingsTree, n => n.props?.['aria-label'] === '设置分类'))
const effectTexts = collect(settingsTree, n => typeof n.type === 'string').map(textOf).filter(t => typeof t === 'string')
eq('UI-2a2 settings marks immediate effects', effectTexts.filter(t => t === '即时').length, 2)
ok('UI-2a2 settings marks restart effects', effectTexts.includes('重启后') || effectTexts.some(t => /暂不可用/.test(t)))
settingsUi2.unmount()

// Apply the rendered radio controls to the registered panel. Theme settings belong to the client.
const storage = new Map()
const themed = await createRunningPage(storage)
const selectedTheme = () => themed.page.render().props['data-lb-theme']
const themeControl = (page, value) => {
  const settings = page.settings()
  const tree = mount(settings.type, settings.props)
  const radioGroup = find(tree.tree, n => n.type?.name === 'ThemePicker')
  const radio = find(radioGroup.type(radioGroup.props), n => n.type === 'input' && n.props.value === value)
  tree.unmount()
  return radio
}
eq('appearance defaults to host', selectedTheme(), 'host')
themed.open('settings')
const requestCount = themed.requests.length
const first = themeControl(themed, 'host')
ok('theme picker exposes checked native radio for following host', first.props.type === 'radio' && first.props.checked)
themeControl(themed, 'dark').props.onChange()
eq('deep blue applies immediately to panel root', selectedTheme(), 'dark')
eq('theme selection does not post panel prefs', themed.requests.length, requestCount)
themed.open('qq')
eq('theme persists across panel routes', selectedTheme(), 'dark')
const reopened = await createRunningPage(storage)
eq('new panel mount restores client theme', reopened.page.render().props['data-lb-theme'], 'dark')
reopened.open('settings')
themeControl(reopened, 'host').props.onChange()
eq('one click restores host theme', reopened.page.render().props['data-lb-theme'], 'host')
const disabledStorage = await createRunningPage(null)
disabledStorage.open('settings')
themeControl(disabledStorage, 'dark').props.onChange()
ok('session remains usable when local storage is blocked',
  disabledStorage.page.render().props['data-lb-theme'] === 'dark' && disabledStorage.settings().props.appearance.sessionOnly)
for (const page of [themed, reopened, disabledStorage]) page.page.unmount()
// UI-2b：记忆页结论检索 + 情绪页八维卡（只验结构，不造真实数据结论）。
const memData = {
  ...snapshot(true, null),
  salience: ['喜欢雨天', '习惯晚间整理笔记', '重视承诺', '最近在学 SQLite', '怕吵'].map((statement, index) => ({
    artifactId: 'a' + index, kind: 'fact', statement, score: 10 - index, solid: index === 0, reasons: index === 0 ? ['独立来源 2'] : [],
  })),
  contacts: [],
  growth: null,
}
await nav.reply(nav.poll(), memData)
nav.open('memory')
const memTree = nav.page.render()
const memNode = find(memTree, n => n.type?.name === 'MemoryTab')
const memUi = mount(memNode.type, memNode.props)
const memoryHistoryNode = find(memUi.tree, n => n.type?.name === 'MemoryHistorySection')
ok('C4 history entry is exposed from the memory page', Boolean(memoryHistoryNode))
const memoryHistoryUi = mount(memoryHistoryNode.type, memoryHistoryNode.props)
ok('C4 history page describes browsing without a memory ID',
  collect(memoryHistoryUi.tree, n => typeof n.type === 'string').some(n => textOf(n).includes('记忆 ID 留空时')))
memoryHistoryUi.unmount()
ok('UI-2b memory exposes conclusion search', Boolean(find(memUi.tree, n => n.props?.['aria-label'] === '搜索记忆结论')))
const localSearch = () => find(memUi.tree, n => n.type === 'button' && textOf(n) === '搜索本地记忆')
ok('local memory search does not enumerate on an empty query', localSearch()?.props.disabled)
eq('UI-2b memory defaults to five conclusions', collect(memUi.tree, n => n.props?.className === 'lb-memory-item').length, 5)
ok('UI-2b memory keeps proposal owner boundary', Boolean(find(memUi.tree, n => n.type?.name === 'ProposalsTab')))
const search = find(memUi.tree, n => n.props?.['aria-label'] === '搜索记忆结论')
search.props.onChange({ target: { value: 'SQLite' } })
memUi.render()
eq('memory search caps input at 80 characters', search.props.maxLength, 80)
ok('local search is an explicit action', Boolean(localSearch()))
eq('UI-2b memory search filters conclusions', collect(memUi.tree, n => n.props?.className === 'lb-memory-item').length, 1)
search.props.onChange({ target: { value: '不存在的词' } })
memUi.render()
ok('UI-4 memory search no-match empty state', collect(memUi.tree, n => typeof n.type === 'string').some(n => textOf(n) === '没有匹配的结论。'))
memUi.unmount()
const emptyMemory = mount(memNode.type, { ...memNode.props, data: { ...memData, salience: [] } })
ok('UI-4 memory empty state', collect(emptyMemory.tree, n => typeof n.type === 'string').some(n => textOf(n) === '还没有可展示的记忆结论。'))
emptyMemory.unmount()
for (const [transport, enabled, wording] of [
  ['local-only', true, '仅本地召回'], ['per-attempt', true, '以本轮记忆回执为准'],
  [undefined, true, '尚未确认'], ['per-attempt', false, '自动召回已关闭'],
]) {
  const data = { ...memData, memoryTransport: transport, behavior: { injection:enabled, capture:false } }
  const tab = mount(memNode.type, { ...memNode.props, data })
  const note = textOf(find(tab.tree, n => n.props?.['data-dsh-part'] === 'memory-mode'))
  ok('memory mode is explicit ' + wording, note?.includes(wording) && note.includes('自动采集已关闭'))
  tab.unmount()
}
nav.open('mood')
const moodNode = find(nav.page.render(), n => n.type?.name === 'MoodTab')
const moodUi = mount(moodNode.type, moodNode.props)
const radarNode = find(moodUi.tree, n => n.type?.name === 'MoodRadarCard')
const radarUi = mount(radarNode.type, radarNode.props)
const moodRead = nav.requests.at(-1)
await nav.reply(moodRead, {
  ok: true,
  tone: { tone: '平稳', secondary: null, neutral: true, projectionVersion: 3 },
  groups: { basic: [{ key: 'calm', label: '平静', layer: 'basic', value: 50, baseline: 45, halfLifeHours: 2 }], compound: [], contemporary: [] },
  history: [], historyLimit: 60, historyTotal: 0,
})
radarUi.render()
const radarTree = radarUi.tree
ok('UI-2b mood shows radar card', collect(radarTree, n => typeof n.type === 'string').some(n => textOf(n) === '情绪八维'))
ok('UI-2b mood offers radar/number toggle', ['雷达', '数字'].every(label => Boolean(find(radarTree, n => n.type === 'button' && textOf(n) === label))))
radarUi.unmount(); moodUi.unmount(); nav.page.unmount()

// UI-2c：QQ 页默认只看状态/授权/计数，日志与诊断收进「高级诊断」。
const qq = await createRunningPage()
qq.open('qq')
const qqData = {
  ok: true,
  enabled: true,
  connection: 'connected',
  account: { uinMasked: '1***9', nickname: '心灵', online: true },
  allowFrom: { ownerConfigured: true, ownerMasked: '1***9', extraCount: 0, extraMasked: [] },
  counts: {
    received: 1, delivered: 1, sendErrors: 0, rejected: 0, rejectReplies: 0,
    rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0,
  },
  activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
  logs: [{ seq: 1, at: '2026-11-23T00:00:00.000Z', level: 'info', message: 'QQ fixture connected' }],
}
// v29.49：工作区卡的五态数据由宿主现算，这里只按形状回放。
const qqWorkspace = {
  ok: true,
  state: 'registered',
  label: '已登记',
  reason: 'QQ 聊天',
  expectedTitle: 'QQ 聊天',
  cwd: 'C:\\ws\\QQ 聊天',
  cwdSource: 'default',
  workspaceId: 'ws-1',
  actualTitle: 'QQ 聊天',
  memberCount: 2,
  attempt: { at: '2026-11-23T00:00:00.000Z', step: 'created', ok: true },
  checkedAt: '2026-11-23T00:00:01.000Z',
}
const qqNode = find(qq.page.tree, n => n.type?.name === 'QqAdminTab')
const qqUi = mount(qqNode.type, qqNode.props)
let qqHandled = 0
for (let round = 0; round < 3; round += 1) {
  qqUi.render()
  await qq.settle()
  while (qqHandled < qq.requests.length) {
    const request = qq.requests[qqHandled++]
    // 管理接口由下面的显式断言按顺序回复；这里跳过，避免把快照当令牌用。
    // 例外：工作区卡现在走管理路由，令牌与管理快照都必须给，否则卡永远停在读取中。
    if (request.url.includes('/qq/admin/session')) await qq.reply(request, { ok: true, token: 'x'.repeat(64) })
    else if (request.url.includes('/qq/admin/workspace')) await qq.reply(request, qqWorkspace)
    else if (request.url.includes('/api/psyche/qq/admin/')) continue
    else if (request.url.includes('/qq/diagnostics')) await qq.reply(request, { ok: true, items: [], matched: 0, nextBefore: null })
    else if (request.url.includes('/qq/workspace')) await qq.reply(request, qqWorkspace)
    else if (request.url.includes('/api/psyche/qq')) await qq.reply(request, qqData)
    else await qq.reply(request, snapshot())
  }
}
qqUi.render()
const qqToggle = find(qqUi.tree, n => n.props?.['aria-label'] === '高级诊断')
ok('UI-2c QQ offers advanced diagnostics toggle', Boolean(qqToggle))
eq('UI-2c QQ advanced is collapsed by default', qqToggle?.props?.['aria-expanded'], 'false')
// QQ-UI-6b：旧控制中心（内嵌 iframe）已退役——页面上不再有入口，也不再请求旧接口。
ok('QQ-UI-6b QQ 页不再有「打开控制中心」入口', !find(qqUi.tree, n => n.type === 'button' && String(textOf(n) ?? '').includes('控制中心')))
ok('QQ-UI-6b QQ 页没有 iframe', !find(qqUi.tree, n => n.type === 'iframe'))
ok('QQ-UI-6b 客户端不再请求旧控制中心接口', !qq.requests.some(request => request.url.includes('/api/psyche/qq/control/')))
const qqToggleAfterEmbed = find(qqUi.tree, n => n.props?.['aria-label'] === '高级诊断')
qqToggleAfterEmbed.props.onClick()
qqUi.render()
const qqExpanded = find(qqUi.tree, n => n.props?.['aria-label'] === '高级诊断')
eq('UI-2c QQ advanced expands on demand', qqExpanded?.props?.['aria-expanded'], 'true')
// v29.49：运行管理段有工作区五态卡，读的是宿主现算的状态；编辑入口在内嵌控制中心。
const wsTexts = collect(qqUi.tree, n => typeof n.type === 'string').map(textOf).filter(text => typeof text === 'string')
ok('v2949 QQ 工作区卡出现', wsTexts.some(text => text.includes('QQ 工作区')))
ok('v2949 QQ 工作区卡显示五态标签', wsTexts.some(text => text.includes('已登记')))
ok('v2949 QQ 工作区卡透传成员数', wsTexts.some(text => text === '2'))
ok('v2949 QQ 工作区卡标明目录来源', wsTexts.some(text => text.includes('默认（数据目录同级）')))
// QQ-UI-6b：工作区改名走原生入口（宿主写入口 + revision CAS），不再借道内嵌控制中心。
ok('QQ-UI-6b QQ 工作区卡有原生改名入口', Boolean(find(qqUi.tree, n => n.type === 'button' && String(textOf(n) ?? '').includes('保存显示名'))))
// P8-4：QQ 页五段只读视图（运行管理/联系人策略/模型与推理/诊断事件/运行日志）。
for (const label of ['运行管理', '联系人策略', '模型与推理', '诊断事件', '运行日志']) {
  ok('P8-4 QQ nav ' + label, Boolean(find(qqUi.tree, n => n.type === 'button' && n.props?.['aria-label'] === label)))
}
const contactsNav = find(qqUi.tree, n => n.type === 'button' && n.props?.['aria-label'] === '联系人策略')
contactsNav.props.onClick()
qqUi.render()
// QQ-UI-2a：名单改成原生编辑，不再跳控制中心（同一项配置只能有一个可编辑入口）。
const contactsTexts = collect(qqUi.tree, n => typeof n.type === 'string').map(textOf).filter(text => typeof text === 'string')
ok('QQ-UI-2a QQ contacts 有原生保存入口', Boolean(find(qqUi.tree, n => n.type === 'button' && String(textOf(n) ?? '').includes('保存名单'))))
ok('QQ-UI-2a QQ contacts 保留恢复与重校验', Boolean(find(qqUi.tree, n => n.type === 'button' && String(textOf(n) ?? '').includes('恢复宿主配置'))) && Boolean(find(qqUi.tree, n => n.type === 'button' && String(textOf(n) ?? '').includes('重新校验'))))
ok('QQ-UI-2d QQ contacts 不再声称群名单留到后续批次', !contactsTexts.some(text => text.includes('QQ-UI-2b')))
ok('QQ-UI-2a QQ contacts 不再出现跳控制中心按钮', !contactsTexts.some(text => text.includes('管理 Owner 与白名单')))
// QQ-UI-2d：群白名单可原生增删，但状态必须写成「名单」与「群回复」两件事。
ok('QQ-UI-2d QQ contacts 有群白名单编辑框', contactsTexts.some(text => text.includes('群白名单')))
// 用户 m16579 第 3 条：不提供黑名单——把号码从白名单移除就等同拉黑。
// 因此这里反过来断言「这一页不再有黑名单写入口」，数据层保留但不暴露。
ok('QQ-UI-2e QQ contacts 不再有黑名单输入', !contactsTexts.some(text => text.includes('黑名单 QQ 号（每行一个）')))
ok('QQ-UI-2e 不再提供原子移入黑名单按钮', !contactsTexts.some(text => text.includes('拉黑并移出白名单')))
ok(
  'QQ-UI-2e 不再有黑名单卡（写入口只通过白名单）',
  !contactsTexts.some(text => text.includes('清空黑名单')),
)
ok(
  'QQ-UI-2e 明写「移出白名单即等同拉黑」',
  Boolean(find(qqUi.tree, n => n.type === 'p' && String(textOf(n) ?? '').includes('从白名单里移出'))),
)
ok('QQ-UI-2d QQ contacts 群名单状态与群回复关闭分开写', contactsTexts.some(text => text.includes('群回复仍关闭')))
// QQ-UI-2b：对象级允许回复时段仍在本页编辑，且明确不解除群回复关闭。
// 第 170 轮起表单只在对象面板里渲染（卡片位只留「编辑当前对象时段」入口），
// 这个夹具没有时段读回、抽屉打不开，所以这里核到产物里的入口与说明文案。
ok('QQ-UI-2b QQ contacts 有允许回复时段卡', contactsTexts.some(text => text.includes('允许回复时段')))
const clientBundle = readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8')
ok('QQ-UI-2b QQ contacts 有时段编辑入口（卡片位打开对象面板）', clientBundle.includes('lb-sched-open-drawer') && clientBundle.includes('编辑当前对象时段'))
ok('QQ-UI-2b QQ contacts 有保存时段入口', clientBundle.includes('保存时段'))
ok('QQ-UI-2b QQ contacts 说明群时段不开启群回复', clientBundle.includes('群聊回复总开关仍是关闭的'))
// v29.48：模型与推理段只放内嵌控制中心，不再重复父页那几张只读卡片。
const modelNav = find(qqUi.tree, n => n.type === 'button' && n.props?.['aria-label'] === '模型与推理')
modelNav.props.onClick()
qqUi.render()
const modelTexts = collect(qqUi.tree, n => typeof n.type === 'string').map(textOf).filter(text => typeof text === 'string')
// QQ-UI-2a：模型段整页换成原生编辑卡（目录来自宿主，档位只保存不生效）。
ok('QQ-UI-2a QQ model 段有原生保存入口', Boolean(find(qqUi.tree, n => n.type === 'button' && String(textOf(n) ?? '').includes('保存为默认模型'))))
ok('QQ-UI-2a QQ model 段标注档位不生效', modelTexts.some(text => text.includes('保存但不生效')))
// 「不再内嵌」= 页面上没有控制中心卡片/入口按钮；页脚那句说明仍可以提到它。
ok('QQ-UI-2a QQ model 段不再内嵌控制中心', !find(qqUi.tree, n => n.props?.id === 'qq-control-center') && !find(qqUi.tree, n => n.type === 'button' && String(textOf(n) ?? '').includes('控制中心')))
ok('v2948 QQ model 段不重复启动顺序卡', !modelTexts.some(text => text.includes('QQ 通道按下面顺序启动')))
// QQ-UI-2c：桥接、SnowLuma 进程与工作区改名在运行管理页原生完成；同一功能不再有第二个入口。
const opsNav = find(qqUi.tree, n => n.type === 'button' && n.props?.['aria-label'] === '运行管理')
opsNav.props.onClick()
qqUi.render()
const opsAdv = find(qqUi.tree, n => n.props?.['aria-label'] === '高级诊断')
if (opsAdv && String(opsAdv.props?.['aria-expanded']) === 'false') { opsAdv.props.onClick(); qqUi.render() }
const opsTexts = collect(qqUi.tree, n => typeof n.type === 'string').map(textOf).filter(text => typeof text === 'string')
ok('QQ-UI-2c QQ ops 有 SnowLuma 服务卡', opsTexts.some(text => text.includes('SnowLuma 服务')))
for (const label of ['连接', '断开', '重连', '测试', '启动', '重启', '停止', '打开 WebUI', '保存目录', '保存显示名']) {
  ok('QQ-UI-2c QQ ops 有按钮 ' + label, Boolean(find(qqUi.tree, n => n.type === 'button' && String(textOf(n) ?? '').includes(label))))
}
const logNav = find(qqUi.tree, n => n.type === 'button' && n.props?.['aria-label'] === '运行日志')
logNav.props.onClick()
qqUi.render()
ok('QQ-UI-6a 运行日志页有日志搜索框', Boolean(find(qqUi.tree, n => n.type === 'input' && n.props?.placeholder === '搜索日志内容')))
// 命中一条日志行并点开：详情区必须给出序号/时间/级别/内容四项，而不是只把原文再重复一遍。
const logRow = find(qqUi.tree, n => n.props?.id === 'lb-log-row-1')
if (logRow && typeof logRow.props.onClick === 'function') {
  logRow.props.onClick()
  qqUi.render()
}
const detailTexts = collect(qqUi.tree, n => typeof n.type === 'string').map(textOf).filter(text => typeof text === 'string')
ok('QQ-UI-6a 运行日志页点开真实日志行', Boolean(logRow) && detailTexts.some(text => text.startsWith('序号 ')))
ok('QQ-UI-6a 运行日志页详情含时间/级别/内容', Boolean(logRow) && detailTexts.some(text => text.startsWith('时间 ')) && detailTexts.some(text => text.startsWith('级别 ')) && detailTexts.some(text => text.startsWith('内容 ')))
qqUi.unmount()

// UI-4：概览读取失败态（组件级；真实宿主视觉仍 NOT VERIFIED）。
const errPage = createPage()
await errPage.reply(errPage.requests[0], { error: 'boom' }, 500)
await errPage.settle()
errPage.page.render()
const failedBootstrap = find(errPage.page.tree, n => n.type?.name === 'BootstrapPage')
const failedPage = mount(failedBootstrap.type, failedBootstrap.props)
ok('UI-4 initial read failure state', Boolean(find(failedPage.tree, n => n.props?.role === 'alert')))
failedPage.unmount()
errPage.page.unmount()

console.log(`client-ui-preferences: ${passed} 通过 / ${failures.length} 失败`)
if (failures.length) process.exitCode = 1

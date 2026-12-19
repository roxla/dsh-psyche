// QQ-UI-1B：时段编辑器（文本 / 7×24 网格）在真实产物里的行为验收。
// 只驱动 dist/client/index.js 的公开入口（与 client-ui-preferences.mjs 同一套装置），不改生产源码。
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
const textOf = node => { const text = node?.props?.children; return Array.isArray(text) ? text.join('') : String(text ?? '') }
const byId = (tree, id) => find(tree, n => n.props?.id === id)
const flat = node => [].concat(node?.props?.children ?? []).map(x => (typeof x === 'string' ? x : '')).join('')
const buttonByText = (tree, text) => find(tree, n => n.type === 'button' && (flat(n).includes(text) || String(n.props?.children?.[0] ?? '').includes(text)))

function createPage() {
  const requests = [], intervals = new Map()
  let next = 0, plugin, Page
  const context = {
    console, AbortController, URLSearchParams,
    // 网格的方向键会 focus 下一格；装置里没有真 DOM，给一个查不到就返回 null 的 document 即可。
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

// 时段视图：一个私聊对象，规则是周一~周五 08:30-17:45（510/1065）。
const RULE = { mode: 'windows', timeZone: 'Asia/Shanghai', windows: [{ days: [1, 2, 3, 4, 5], startMinute: 510, endMinute: 1065 }] }
const view = (items, revision = 3) => ({ ok: true, available: true, revision, items })
const ITEM = { key: 'private:10001', kind: 'private', id: '10001', rule: RULE }

const replyStatus = { ok: true, available: true, status: 'unknown', rows: [] }
const answer = url => {
  if (url.includes('/qq/admin/session')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/reply-schedules')) return view([ITEM])
  if (url.includes('/qq/admin/reply-status')) return replyStatus
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/qq/admin/diagnostics')) return { ok: true, available: true, items: [] }
  if (url.includes('/qq/diagnostics')) return { ok: true, available: true, items: [], total: 0 }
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
  for (let guard = 0; guard < 60 && p.requests.length > 0; guard++) {
    const request = p.requests.shift()
    await p.reply(request, answer(request.url))
  }
  return p.requests.length
}
const target = env => find(env.qq.render(), n => n.type === 'select' && collect(n, x => x.type === 'option' && x.props?.value === ITEM.key).length > 0)
const harness = async () => {
  const p = createPage()
  await openRunningQqPanel(p)
  const node = find(p.page.render(), n => n.type?.name === 'QqAdminTab')
  if (!node) throw new Error('QqAdminTab not mounted')
  const qq = mount(node.type, node.props)
  const env = { p, qq }
  await flush(env)
  // 时段卡在「联系人策略」子页里，进去才会读一次 reply-schedules（与产品行为一致）。
  const contacts = find(qq.render(), n => n.type === 'button' && String(n.props?.children?.[0] ?? '').includes('联系人策略'))
  if (!contacts) throw new Error('contacts sub-tab missing')
  contacts.props.onClick()
  qq.render()
  // 子页切换是在 effect 里异步把接口打出去的，所以要多泵几轮：应答 → 重渲染 → 再应答。
  for (let round = 0; round < 6; round++) { await flush(env); qq.render() }
  // 第 170 轮：唯一的时段表单搬进了对象面板，先按卡片位的入口把它打开（同一个编辑实例）。
  if (!target(env)) {
    const open = byId(qq.render(), 'lb-sched-open-drawer')
    if (!open) {
      console.log('DEBUG urls:', env.p.requests.map(r => r.url).join(' | '))
      throw new Error('schedule drawer opener missing')
    }
    open.props.onClick()
    qq.render()
    await flush(env)
    qq.render()
  }
  if (!target(env)) {
    console.log('DEBUG urls:', env.p.requests.map(r => r.url).join(' | '))
    console.log('DEBUG options:', collect(qq.render(), n => n.type === 'option').map(n => n.props?.value).join(','))
    throw new Error('schedule target select missing')
  }
  return env
}
const scheduleTree = ({ qq }) => qq.render()
const lines = env => byId(scheduleTree(env), 'lb-sched-lines')?.props?.value
const save = env => { buttonByText(scheduleTree(env), '保存时段').props.onClick() }
const lastPost = p => [...p.requests].reverse().find(r => r.options?.method === 'POST' && r.url.includes('reply-schedules'))
const postBody = p => JSON.parse(lastPost(p)?.options?.body ?? 'null')

// ── VIS-01：加载即保存，语义不变（不编辑） ────────────────────────────────
{
  const env = await harness()
  eq('装载后文本视图就是规则原文', lines(env), '1,2,3,4,5 08:30-17:45')
  save(env)
  await flush(env)
  eq('VIS-01 不编辑直接保存：规则逐字不变', postBody(env.p)?.rule?.windows, RULE.windows)
  eq('VIS-07 保存带当前 revision（沿用既有 CAS）', postBody(env.p)?.revision, 3)
}

// ── VIS-07：冲突（409）在卡片上可见，不静默 ──────────────────────────────
{
  const env = await harness()
  save(env)
  await env.p.settle()
  const request = lastPost(env.p)
  await env.p.reply(request, { ok: false, error: { code: 'E_REVISION_CONFLICT', message: '修订号对不上，请刷新后重试' } }, 409)
  const note = collect(scheduleTree(env), n => n.props?.className === 'lb-help').map(textOf).join(' ')
  ok('VIS-07 冲突在卡片上可见，不静默', note.includes('修订') || note.includes('409'))
}

// ── VIS-02：非整点（09:10-18:50）不自动取整 ──────────────────────────────
{
  const env = await harness()
  byId(scheduleTree(env), 'lb-sched-pane-grid').props.onClick(); env.qq.render()
  byId(scheduleTree(env), 'lb-sched-seg-days').props.onChange({ target: { value: '6' } })
  byId(scheduleTree(env), 'lb-sched-seg-from').props.onChange({ target: { value: '09:10' } })
  byId(scheduleTree(env), 'lb-sched-seg-to').props.onChange({ target: { value: '18:50' } })
  byId(scheduleTree(env), 'lb-sched-seg-add').props.onClick()
  env.qq.render()
  save(env)
  await flush(env)
  const added = (postBody(env.p)?.rule?.windows ?? []).find(w => w.startMinute === 550 && w.endMinute === 1130)
  ok('VIS-02 非整点按分钟保存，不被取整', Boolean(added) && added.days.join(',') === '6')
}

// ── VIS-03：跨夜段保持 22:00-06:00 的原方向 ──────────────────────────────
{
  const env = await harness()
  byId(scheduleTree(env), 'lb-sched-pane-grid').props.onClick(); env.qq.render()
  byId(scheduleTree(env), 'lb-sched-seg-days').props.onChange({ target: { value: '7' } })
  byId(scheduleTree(env), 'lb-sched-seg-from').props.onChange({ target: { value: '22:00' } })
  byId(scheduleTree(env), 'lb-sched-seg-to').props.onChange({ target: { value: '06:00' } })
  byId(scheduleTree(env), 'lb-sched-seg-add').props.onClick()
  env.qq.render()
  save(env)
  await flush(env)
  const windows = postBody(env.p)?.rule?.windows ?? []
  ok('VIS-03 跨夜段不被交换成 06:00-22:00', windows.some(w => w.startMinute === 1320 && w.endMinute === 360 && w.days.join(',') === '7'))
}

// ── VIS-04：文本 ↔ 网格切换不丢规则，且改格子能回写文本 ──────────────────
{
  const env = await harness()
  byId(scheduleTree(env), 'lb-sched-pane-grid').props.onClick(); env.qq.render()
  const before = lines(env)
  eq('VIS-04 网格铺满 7×24 个格子', collect(scheduleTree(env), n => n.props?.className === 'lb-sched-cell').length, 168)
  byId(scheduleTree(env), 'lb-sched-cell-1-9').props.onClick(); env.qq.render()
  byId(scheduleTree(env), 'lb-sched-pane-text').props.onClick(); env.qq.render()
  ok('VIS-04 改格子后切回文本能看到同一份草稿', lines(env) !== before && lines(env).includes('08:30-09:00'))
  save(env)
  await flush(env)
  const windows = postBody(env.p)?.rule?.windows ?? []
  const spans = day => windows.filter(w => w.days.includes(day)).map(w => [w.startMinute, w.endMinute])
  const covered = day => spans(day).reduce((sum, [a, b]) => sum + (b - a), 0)
  ok('VIS-04 只挖掉周一 09:00-10:00（周一覆盖 495 分钟），其余四天原样 08:30-17:45',
    covered(1) === 495 &&
    [2, 3, 4, 5].every(day => spans(day).length === 1 && spans(day)[0][0] === 510 && spans(day)[0][1] === 1065))
}

// ── VIS-05：暂停 / 继承 / 空时段语义不变 ────────────────────────────────
{
  const env = await harness()
  const modeSelect = find(scheduleTree(env), n => n.type === 'select' && collect(n, x => x.type === 'option' && x.props?.value === 'paused').length > 0)
  ok('VIS-05 模式下拉里仍有「继承 / 暂停 / 时段」三态', ['inherit', 'paused', 'windows'].every(value => collect(modeSelect, x => x.type === 'option').some(x => x.props?.value === value)))
  modeSelect.props.onChange({ target: { value: 'paused' } }); env.qq.render()
  save(env)
  await flush(env)
  eq('VIS-05 暂停保存成 {mode:paused}', postBody(env.p)?.rule, { mode: 'paused' })
}

// ── VIS-06：格子是可聚焦 button，键盘与鼠标同一条 onClick ────────────────
{
  const env = await harness()
  byId(scheduleTree(env), 'lb-sched-pane-grid').props.onClick(); env.qq.render()
  const cell = byId(scheduleTree(env), 'lb-sched-cell-3-10')
  eq('VIS-06 格子是 button（Enter/Space 原生触发同一个 onClick）', cell?.type, 'button')
  ok('VIS-06 格子带可读的 aria-label 与 aria-pressed', String(cell?.props?.['aria-label'] ?? '').includes('周三 10:00 到 11:00') && cell?.props?.['aria-pressed'] === 'true')
  const before = byId(scheduleTree(env), 'lb-sched-cell-3-10').props['aria-pressed']
  cell.props.onClick(); env.qq.render()
  const flipped = byId(scheduleTree(env), 'lb-sched-cell-3-10').props['aria-pressed']
  byId(scheduleTree(env), 'lb-sched-cell-3-10').props.onClick(); env.qq.render()
  const restored = byId(scheduleTree(env), 'lb-sched-cell-3-10').props['aria-pressed']
  ok('VIS-06 同一格点：改一次翻转、再点回原状态', before === 'true' && flipped === 'false' && restored === 'true')
}

// ── 第 153 轮复核：网格的行列语义与方向键移格 ────────────────────────────
{
  const env = await harness()
  byId(scheduleTree(env), 'lb-sched-pane-grid').props.onClick(); env.qq.render()
  const tree = scheduleTree(env)
  const grid = byId(tree, 'lb-sched-grid')
  eq('网格容器带 role=grid', grid?.props?.role, 'grid')
  ok('网格有可读的 aria-label', String(grid?.props?.['aria-label'] ?? '').includes('7 天'))
  const cells = collect(tree, n => n.props?.className === 'lb-sched-cell')
  ok('每个格子都是 role=gridcell', cells.every(n => n.props?.role === 'gridcell'))
  const rows = collect(tree, n => n.props?.className === 'lb-sched-row')
  ok('每行都是 role=row', rows.every(n => n.props?.role === 'row'))
  // roving focus：只有一格 tabIndex=0
  ok('roving focus：只有一格 tabIndex=0', cells.filter(n => n.props?.tabIndex === 0).length === 1)
  // 方向键：从 3-10 往右 → 3-11；往下 → 4-11；边界处不绕圈。
  byId(tree, 'lb-sched-cell-3-10').props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
  env.qq.render()
  ok('方向键右移一格（3-10 → 3-11）', byId(scheduleTree(env), 'lb-sched-cell-3-11')?.props?.tabIndex === 0)
  byId(scheduleTree(env), 'lb-sched-cell-3-11').props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  env.qq.render()
  ok('方向键下移一行（3-11 → 4-11）', byId(scheduleTree(env), 'lb-sched-cell-4-11')?.props?.tabIndex === 0)
  byId(scheduleTree(env), 'lb-sched-cell-1-0').props.onKeyDown({ key: 'ArrowUp', preventDefault() {} })
  env.qq.render()
  ok('上边界不绕到周日（1-0 仍是唯一聚焦格）', byId(scheduleTree(env), 'lb-sched-cell-1-0')?.props?.tabIndex === 0)
}

// ── 第 153 轮复核：非法文本不得被旧草稿静默覆盖 ──────────────────────────
{
  const env = await harness()
  const box = byId(scheduleTree(env), 'lb-sched-lines')
  box.props.onChange({ target: { value: '1,2,3,4,5 08:30-17:45\n7 22:00-' } })
  env.qq.render()
  const error = byId(scheduleTree(env), 'lb-sched-text-error')
  ok('文本解析不了时给出可见错误，不静默', String(error?.props?.children ?? '').includes('解析不了') || String(textOf(error ?? {})).includes('第 2 行'))
  const text = lines(env)
  ok('错误状态下文本仍保留用户刚写的内容', text.includes('7 22:00-'))
  byId(scheduleTree(env), 'lb-sched-pane-grid').props.onClick(); env.qq.render()
  ok('错误状态下点「网格」不切换（不拿旧草稿覆盖文本）',
    byId(scheduleTree(env), 'lb-sched-pane-text')?.props?.['aria-pressed'] === 'true' &&
    byId(scheduleTree(env), 'lb-sched-grid') === null &&
    lines(env).includes('7 22:00-'))
  // 改回合法后错误消失、网格可用
  byId(scheduleTree(env), 'lb-sched-lines').props.onChange({ target: { value: '1,2,3,4,5 08:30-17:45\n7 22:00-06:00' } })
  env.qq.render()
  ok('改回合法后错误消失', byId(scheduleTree(env), 'lb-sched-text-error') === null)
}

// ── 第 153 轮复核：保存成功后仍报「实际生效状态」（saved 与 applied 分开） ─
{
  replyStatus.status = 'applied'
  const env = await harness()
  save(env)
  await env.p.settle()
  const post = lastPost(env.p)
  if (post === undefined) throw new Error('save 没发出去')
  await env.p.reply(post, view([ITEM]))
  const notes = collect(scheduleTree(env), n => n.props?.className === 'lb-help').map(textOf).join(' ')
  const noteNodes = collect(scheduleTree(env), n => n.type === 'p' && n.props?.style?.color === '#e6c07a')
  if (!notes.includes('已保存')) console.log('DEBUG noteNodes:', noteNodes.map(textOf).join(' | ') || '(none)', '| busy:', byId(scheduleTree(env), 'lb-sched-lines') === null && 'no-text')
  ok('保存成功提示与「已生效」分开表述', notes.includes('已保存') && notes.includes('生效状态'))
  ok('生效状态取自 reply-status（applied → 配置已生效）', notes.includes('配置已生效'))
  replyStatus.status = 'unknown'
}

// ── 第 154 轮复核：全天允许（VIS-05）——文本与网格都能表达，且都能正常保存 ──
{
  const env = await harness()
  byId(scheduleTree(env), 'lb-sched-lines').props.onChange({ target: { value: '1,2,3,4,5,6,7 00:00-24:00' } })
  env.qq.render()
  save(env)
  await flush(env)
  const savedWindows = postBody(env.p)?.rule?.windows ?? []
  const covered = new Set()
  for (const window of savedWindows) for (const day of window.days) covered.add(day)
  ok(
    '全天允许：文本写 00:00-24:00 后保存，七天各一段整日',
    savedWindows.length > 0 && savedWindows.every((w) => w.startMinute === 0 && w.endMinute === 1440) && covered.size === 7,
    savedWindows,
  )
}
{
  const env = await harness()
  // 先把草稿清空，再从空草稿逐格点亮 168 格——这才是「网格能表达全天允许」。
  byId(scheduleTree(env), 'lb-sched-lines').props.onChange({ target: { value: '' } })
  env.qq.render()
  byId(scheduleTree(env), 'lb-sched-pane-grid').props.onClick(); env.qq.render()
  for (let day = 1; day <= 7; day += 1) {
    for (let hour = 0; hour < 24; hour += 1) {
      const cell = byId(scheduleTree(env), `lb-sched-cell-${day}-${hour}`)
      if (!cell) throw new Error(`grid cell missing: ${day}-${hour}`)
      cell.props.onClick()
      env.qq.render()
    }
  }
  save(env)
  await flush(env)
  const savedWindows = postBody(env.p)?.rule?.windows ?? []
  const covered = new Set()
  for (const window of savedWindows) for (const day of window.days) covered.add(day)
  ok(
    '全天允许：网格点亮 168 格后保存，七天各一段整日',
    savedWindows.length > 0 && savedWindows.every((w) => w.startMinute === 0 && w.endMinute === 1440) && covered.size === 7,
    savedWindows,
  )
}

// ── VIS-07（revision 与 409 可见性）已在 VIS-01 块内一并断言 ──────────────

console.log(`[qq-schedule-editor] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length > 0) { for (const name of failures) console.log('  - ' + name); process.exitCode = 1 }

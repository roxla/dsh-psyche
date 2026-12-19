// QQ-UI-3c：模型页第一张卡要分开回答「宿主在跑什么」和「QQ 新会话将用什么」。
//
// 只驱动 dist/client/index.js（与 qq-contacts-objects.mjs 同一套假 React 装置）：
// 数据来自 service 层，这里验的是「页面有没有把两件事分开写、有没有在覆盖时给出待应用提示」。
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
  const context = {
    console, AbortController, URLSearchParams,
    document: { activeElement: null, getElementById() { return null }, querySelector() { return null } },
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

const baseAnswer = (modelView) => (url) => {
  if (url.includes('/qq/admin/session')) return { ok: true, token: 'x'.repeat(64) }
  if (url.includes('/qq/admin/model')) return modelView
  if (url.includes('/qq/admin/access')) return { ok: true, available: true, revision: 1, owner: '10001', extra: [], groups: [], source: 'host', hasOverride: false }
  if (url.includes('/qq/admin/blocked')) return { ok: true, available: true, counts: { private: 0, groups: 0 }, items: [] }
  if (url.includes('/qq/admin/diagnostics')) return { ok: true, available: true, items: [] }
  if (url.includes('/qq/admin/snowluma')) return { ok: true, available: true, dir: 'D:/SnowLuma' }
  if (url.includes('/qq/workspace') || url.includes('/qq/admin/workspace')) return { ok: true, available: true, state: 'ready' }
  if (url.includes('/api/psyche/qq')) {
    return {
      ok: true, enabled: true, connection: 'connected',
      account: { uinMasked: '1****', nickname: 'x', online: true },
      allowFrom: { ownerConfigured: true, ownerMasked: '1****', extraCount: 0, extraMasked: [], groupsCount: 0, groupsMasked: [] },
      counts: { received: 0, delivered: 0, sendErrors: 0, rejected: 0, rejectReplies: 0, rateLimitedDrops: 0, rejectSendErrors: 0, outOfScopeDrops: 0, contactSuppressed: 0 },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
      logs: [], pendingReminders: { items: [], available: true },
      blocked: { available: true, counts: { private: 0, groups: 0 }, items: [] },
    }
  }
  return { ok: true }
}

const harness = async (modelView) => {
  const p = createPage()
  await openRunningQqPanel(p)
  const node = find(p.page.render(), n => n.type?.name === 'QqAdminTab')
  if (!node) throw new Error('QqAdminTab not mounted')
  const qq = mount(node.type, node.props)
  const env = { p, qq }
  const flush = async () => {
    for (let guard = 0; guard < 120 && p.requests.length > 0; guard++) {
      const request = p.requests.shift()
      await p.reply(request, baseAnswer(modelView)(request.url))
    }
  }
  await flush()
  subTab(qq.render(), '模型与推理').props.onClick()
  for (let round = 0; round < 8; round++) { await flush(); qq.render() }
  return env
}

const view = (extra = {}) => ({
  ok: true, available: true, corrupt: false, revision: 3,
  hasOverride: false, source: 'host',
  host: { provider: 'deepseek-account', model: 'deepseek-flash' },
  nextSession: { provider: 'deepseek-account', model: 'deepseek-flash' },
  appliesTo: 'new-sessions',
  saved: { provider: 'deepseek-account', model: 'deepseek-flash' },
  effortEffective: false,
  catalogSource: 'host',
  catalog: { providers: ['deepseek-account'], models: ['deepseek-flash'], efforts: [] },
  ...extra,
})

// ① 没有覆盖：两行都在，值相同，没有适用范围说明。
{
  const env = await harness(view())
  const text = deepText(env.qq.render())
  ok('模型页出现「QQ 模型配置与适用范围」卡', text.includes('QQ 模型配置与适用范围'))
  ok('写明「宿主当前配置」', text.includes('宿主当前配置'))
  ok('写明「新建 QQ Agent 的模型配置」', text.includes('新建 QQ Agent 的模型配置'))
  ok('无覆盖时状态是跟随宿主', text.includes('跟随宿主配置（没有覆盖）'))
  ok('无覆盖时不出现适用范围说明', byId(env.qq.render(), 'lb-model-scope-note') === null)
}

// ② 有覆盖：宿主配置不动、新建 Agent 的值变、出现常驻范围说明（不是告警语气）。
{
  const env = await harness(view({
    hasOverride: true,
    source: 'overlay',
    nextSession: { provider: 'deepseek-account', model: 'deepseek-flash-mini' },
    saved: { provider: 'deepseek-account', model: 'deepseek-flash-mini' },
  }))
  const text = deepText(env.qq.render())
  ok('覆盖时仍把宿主配置写出来', text.includes('deepseek-account / deepseek-flash'))
  ok('覆盖时新建 Agent 的配置写出 mini', text.includes('deepseek-account / deepseek-flash-mini'))
  ok('覆盖时状态说明只影响此后新建的 Agent', text.includes('只影响此后新建的 QQ Agent'))
  const note = byId(env.qq.render(), 'lb-model-scope-note')
  ok('覆盖时出现适用范围说明', note !== null)
  ok('说明写「创建新的 QQ Agent 时使用此配置」', deepText(note).includes('创建新的 QQ Agent 时使用此配置'))
  ok('说明写「已有 Agent 继续使用创建时的模型」', deepText(note).includes('已有 Agent 继续使用创建时的模型'))
}

// ③ 第 175 轮要求的回归：宿主配置改了，宿主行跟着变，新建 Agent 行仍是覆盖值。
{
  const env = await harness(view({
    hasOverride: true,
    source: 'overlay',
    host: { provider: 'deepseek-account', model: 'deepseek-flash-v2' },
    nextSession: { provider: 'deepseek-account', model: 'deepseek-flash-mini' },
    saved: { provider: 'deepseek-account', model: 'deepseek-flash-mini' },
  }))
  const text = deepText(env.qq.render())
  ok('宿主配置变后宿主行跟随新值', text.includes('deepseek-account / deepseek-flash-v2'))
  ok('宿主配置变后新建 Agent 行仍是覆盖值', text.includes('deepseek-account / deepseek-flash-mini'))
  ok('宿主配置变后仍标明有覆盖', text.includes('只影响此后新建的 QQ Agent'))
}

// ④ 读回不可用/损坏：状态必须是「未核验」，不能落到「跟随宿主」。
for (const broken of [{ available: false }, { corrupt: true, error: '解析失败' }]) {
  const env = await harness(view(broken))
  const text = deepText(env.qq.render())
  ok(`${JSON.stringify(broken)} 时状态写「未核验」`, text.includes('未核验'))
  ok(`${JSON.stringify(broken)} 时不写「跟随宿主」`, !text.includes('跟随宿主配置（没有覆盖）'))
  ok(`${JSON.stringify(broken)} 时不出现适用范围说明`, byId(env.qq.render(), 'lb-model-scope-note') === null)
}

console.log(`\n[qq-model-effective] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length > 0) {
  console.log('失败项：', failures.join(' | '))
  process.exitCode = 1
}

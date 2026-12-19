// 面板容错（第 259 轮，外部评审裁定 P1/P3）：用**真实 React** 验两件事。
//
// 为什么不能用假 React：这个用例验的是错误边界与「Hook 数量漂移」这类只存在于真
// React 里的行为，假渲染器（test/qq-slang-page.ts 里那套）只按顺序取 hook，永远不会
// 抛 Invalid hook 错误，也就永远证明不了「某一页炸了只影响那一页」。
//
// 验什么：
//   1) 边界只换掉自己包住的那一块：导航还在、还能点；
//   2) 同一页「重试」能复位；resetKey 变化（换页签 / 换子页）自动复位；
//   3) 生产入口（PanelHost，经 apply 注册进 main 槽）在真实 React 下能挂载、
//      六个页签能切换、健康页不会落到兜底块；卸载后重新挂载（离开面板再回来）仍正常。
import { existsSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { generateKeyPairSync } from 'node:crypto'
import { OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { AdminTokenHolder } from '../dist/lib/qq-admin-auth.js'
import { sendJson } from '../dist/lib/bootstrap-http.js'

const tag = 'panel-boundary'
let passed = 0
let failed = 0

function ok(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
    return
  }
  failed += 1
  console.error(`  FAIL ${label}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`)
}

if (!existsSync('dist/client/index.js')) {
  console.error(`[${tag}] 先跑 npm run build`)
  process.exit(1)
}

// ── 最小 DOM 环境：jsdom 不实现 fetch，自己补一个永不结算的桩 ──
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/' })
const win: any = dom.window
const g: any = globalThis
g.window = win
g.document = win.document
// Node 24 的 globalThis.navigator 是只读 getter，只能 defineProperty 覆盖。
try {
  Object.defineProperty(g, 'navigator', { value: win.navigator, configurable: true })
} catch {
  // 覆盖不了就算了：React 只读 userAgent 之类的字段，缺了也能挂。
}
g.HTMLElement = win.HTMLElement
g.Node = win.Node
g.requestAnimationFrame = (cb: any) => setTimeout(() => cb(Date.now()), 0)
g.cancelAnimationFrame = (id: any) => clearTimeout(id)
g.IS_REACT_ACT_ENVIRONMENT = true
// 面板挂上后 usePanel 会立刻取数；这里让它永不结算，页面停在「正在读取…」，
// 用例就不必依赖任何真实快照字段的形状。
const keys = generateKeyPairSync('ed25519')
const authority = new OwnerHttpAuthority(new EcosystemOwner(keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')), new AdminTokenHolder())
const panelSnapshot = { ok: true, bootstrap: { ready: true }, prefs: { sea: false, promptSection: null } }
authority.register({ kind: 'exact', path: '/api/psyche/panel', handler(_request, response) {
  sendJson(response, 200, panelSnapshot)
} })
authority.register({ kind: 'exact', path: '/api/psyche/injection', handler(_request, response) {
  sendJson(response, 200, { ok: true, found: true, injection: { turn: 2, items: [{ statement: '仅已授权轮次可见' }] } })
} })
const gateway = authority.gateway()
const panelFetch = async (url: string, init?: RequestInit) => {
  const method = init?.method ?? 'GET'
  const response = { statusCode: 200, body: '', setHeader() {}, end(body?: string) { this.body = body ?? '' } }
  await gateway.handler({ method, url, headers: { host: '127.0.0.1', ...init?.headers },
    ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}) }, response)
  return new Response(response.body, { status: response.statusCode })
}
win.fetch = panelFetch
win.ResizeObserver = class { observe(): void {} unobserve(): void {} disconnect(): void {} }
win.matchMedia = () => ({ matches: false, addEventListener(): void {}, removeEventListener(): void {}, addListener(): void {}, removeListener(): void {} })

// ── 真实 React ──
const ReactMod: any = await import('react')
const React: any = ReactMod.default ?? ReactMod
const ClientMod: any = await import('react-dom/client')
const createRoot: any = (ClientMod.default ?? ClientMod).createRoot
const act: any = React.act ?? (async (fn: any) => fn())
const h: any = React.createElement

// ── 装载 dist/client（factory 里的 req('react') 给真 React） ──
const loaderKey = '__ModuleLoader__'
let spec: any = null
win[loaderKey] = { load(input: any) { spec = input } }
await import(`../dist/client/index.js?${tag}=${Date.now()}`)
const plugin: any = spec?.factory((id: string) => {
  if (id === 'react') return React
  throw new Error(`unexpected require: ${id}`)
})
const PageBoundary = plugin?.__pageBoundary
ok('客户端暴露错误边界探针', typeof PageBoundary === 'function')

// ── 1) 边界只换自己那一块 ──
function Boom(): any {
  React.useState(0)
  throw new Error('boom')
}
function NavAndContent(props: any): any {
  const [clicks, setClicks] = React.useState(0)
  const inner = props.broken
    ? h(Boom)
    : h('div', { id: 'lb-probe-content' }, '内容正常')
  return h(
    'div',
    null,
    h('button', { id: 'lb-probe-nav', type: 'button', onClick: () => setClicks((n: number) => n + 1) }, '导航 ' + clicks),
    h(PageBoundary, { label: '探针页', resetKey: props.resetKey }, inner),
  )
}

const container = win.document.getElementById('root')
const root = createRoot(container)
const errors: any[] = []
const realConsoleError = console.error
console.error = (...args: any[]) => { errors.push(args) }

await act(async () => { root.render(h(NavAndContent, { broken: false, resetKey: 'a' })) })
ok('健康页正常渲染，没有兜底块', container.querySelector('#lb-probe-content') !== null &&
  container.querySelector('[data-dsh-part="page-boundary-failed"]') === null)

await act(async () => { root.render(h(NavAndContent, { broken: true, resetKey: 'a' })) })
const fallback = container.querySelector('[data-dsh-part="page-boundary-failed"]')
ok('子页抛错只换掉那一块（出现兜底块）', fallback !== null)
ok('兜底块文案写清可重试或切换页签', String(fallback?.textContent ?? '').includes('可重试或切换页签'))
ok('导航仍在、仍可点（没被一起换掉）', container.querySelector('#lb-probe-nav') !== null)
await act(async () => {
  const nav: any = container.querySelector('#lb-probe-nav')
  nav?.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
})
ok('报错后点导航仍能更新', String(container.querySelector('#lb-probe-nav')?.textContent ?? '').includes('导航 1'))
ok('componentDidCatch 记下了 scope 与组件栈', errors.some((args: any[]) =>
  args[0] === '[psyche] 页面渲染失败' && args[1]?.scope === '探针页' && typeof args[1]?.componentStack === 'string' && args[1].componentStack !== ''))

// ── 2) 同页重试 / 换 resetKey 自动复位 ──
await act(async () => { root.render(h(NavAndContent, { broken: false, resetKey: 'a' })) })
ok('同页不自动复位（仍停在兜底块）', container.querySelector('[data-dsh-part="page-boundary-failed"]') !== null)
await act(async () => {
  const retry: any = container.querySelector('[data-dsh-part="page-boundary-retry"]')
  retry?.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
})
ok('点「重试」后内容回来', container.querySelector('#lb-probe-content') !== null)
await act(async () => { root.render(h(NavAndContent, { broken: true, resetKey: 'a' })) })
ok('再次抛错又进兜底', container.querySelector('[data-dsh-part="page-boundary-failed"]') !== null)
await act(async () => { root.render(h(NavAndContent, { broken: false, resetKey: 'b' })) })
ok('resetKey 变化（换页签/子页）自动复位', container.querySelector('#lb-probe-content') !== null)

// ── 3) 生产入口：PanelHost 走 apply 注册进 main 槽 ──
const registered: any[] = []
plugin.apply({
  slots: {
    inject: (_name: string, callback: any) => callback(),
    register: (meta: any, component: any) => {
      registered.push({ meta, component })
      return () => {}
    },
  },
})
const mainEntry = registered.find((item: any) => item?.meta?.name === 'main')
ok('PanelHost 注册到了 main 槽', typeof mainEntry?.component === 'function')

await act(async () => { root.render(h(mainEntry.component, {})) })
const chipEntry = registered.find((item: any) => item.meta.name === 'conversation.chat.turnTail')
const chipBox = win.document.createElement('div')
const chipRoot = createRoot(chipBox)
const renderChip = async (sessionId: string) => {
  await act(async () => { chipRoot.render(h(chipEntry.component, { sessionId, turn: { turn: 2, status: 'closed' } })) })
}
const settleChip = async (value: string) => {
  for (let i = 0; i < 40 && !chipBox.textContent.includes(value); i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
  }
  return chipBox.textContent.includes(value)
}
await renderChip('first')
ok('锁定时引导验证', chipBox.textContent.includes('验证 Owner') && !chipBox.textContent.includes('失败'))
const privateKeyInput: any = container.querySelector('[data-dsh-part="owner-sign-in"] input[type="file"]')
ok('严格模式明确显示手动验证', container.textContent.includes('严格模式') && container.textContent.includes('手动验证'))
ok('未认证时只显示 Owner 验证页面', Boolean(privateKeyInput) && container.querySelector('[role="tab"]') === null)
await act(async () => {
  const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' })
  Object.defineProperty(privateKeyInput, 'files', { value: [new File([pem], 'owner.pem')] })
  privateKeyInput.dispatchEvent(new win.Event('change', { bubbles: true }))
})
ok('选取凭据后需明确提交授权', container.querySelector('[role="tab"]') === null)
await act(async () => {
  privateKeyInput.form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))
})
for (let attempt = 0; attempt < 30 && container.querySelector('[role="tab"]') === null; attempt++) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
}
ok('面板解锁后已挂载的记忆标签可按需展开', await settleChip('记忆上下文') && !chipBox.textContent.includes('1 条'))
const expandChip = () => act(async () => { chipBox.querySelector('button').click() })
await expandChip()
const expanded = await settleChip('仅已授权轮次可见')
ok('同轮可展开回执', expanded && chipBox.textContent.includes('已组装 1 条'))
let late: (() => void) | undefined
win.fetch = async (url: string, init?: RequestInit) => {
  if (url.includes('/injection?session=forbidden')) return Response.json({ ok: false }, { status: 403 })
  if (url.includes('/injection?session=busy')) return Response.json({}, { status: 429 })
  if (url.includes('/injection?session=error')) return Response.json({}, { status: 500 })
  const response = await panelFetch(url, init)
  if (url.includes('/injection?session=late')) await new Promise<void>(release => { late = release })
  return response
}
await renderChip('forbidden')
await expandChip()
ok('跨会话立刻清空旧回执，403 引导授权', !chipBox.textContent.includes('仅已授权轮次可见') && await settleChip('未获授权'))
await renderChip('busy')
await expandChip()
ok('服务繁忙与授权失效分开显示', await settleChip('记忆服务繁忙'))
await renderChip('error')
await expandChip()
ok('真实故障提供重试', await settleChip('读取失败'))
await renderChip('late')
await expandChip()
for (let i = 0; !late && i < 40; ++i) await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
ok('在途请求确已通过 Owner 校验', !!late)
const panel = container.querySelector('[data-dsh-part="panel"]')
ok('面板在真实 React 下挂载成功', panel !== null)
const tabLabels = Array.from(container.querySelectorAll('[role="tab"]')).map((node: any) => String(node.textContent ?? ''))
ok('六个一级页签都在', tabLabels.join(',') === '概览,记忆,情绪,花费,QQ,设置', tabLabels)
ok('健康页不会落到兜底块', container.querySelector('[data-dsh-part="page-boundary-failed"]') === null)

await act(async () => {
  const memoryTab: any = win.document.getElementById('lb-tab-memory')
  memoryTab?.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
})
ok('点「记忆」页签切换成功', String(container.querySelector('h1')?.textContent ?? '') === '记忆')
ok('切换后仍没有兜底块', container.querySelector('[data-dsh-part="page-boundary-failed"]') === null)

await act(async () => { root.render(h('div', { id: 'lb-away' }, '离开面板')) })
ok('卸载面板（离开去会话视图）', container.querySelector('[data-dsh-part="panel"]') === null)
await act(async () => { root.render(h(mainEntry.component, {})) })
for (let attempt = 0; attempt < 30 && container.querySelector('[role="tab"]') === null; attempt++) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
}
ok('返回面板后重新挂载成功', container.querySelector('[role="tab"]') !== null)

// The real panel registration also renders the five QQ pages when the bridge snapshot fails.
win.fetch = async (url: string, init?: RequestInit) => {
  if (url.startsWith('/api/psyche/owner/') || url === '/api/psyche/panel' || url === '/api/psyche/qq/admin/session') {
    return panelFetch(url, init)
  }
  if (url === '/api/psyche/ops') return Response.json({
    counters: {}, logs: [], logCounts: { warn: 0 }, operations: { total: 0, recent: [] }, backups: [],
  })
  if (url === '/api/psyche/qq') return new Response(JSON.stringify({ error: 'bridge snapshot fixture' }), { status: 503 })
  const body = url.includes('/admin/session') ? { token: 'panel-fixture-token' }
    : url.includes('diagnostics') ? { ok: true, items: [], nextBefore: null }
      : url.includes('/admin/workspace') ? { ok: true, objects: [] } : { ok: true, available: false }
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
}
const click = async (id: string) => act(async () => {
  const element = win.document.getElementById(id)
  if (!element) throw new Error(`missing control ${id}`)
  element.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
  await new Promise(resolve => setTimeout(resolve, 15))
})
await click('lb-tab-qq')
await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
const qq = (id: string) => win.document.getElementById(id)
ok('QQ 快照失败后五子页仍都在', ['ops', 'contacts', 'model', 'events', 'logs'].every((section) => qq('lb-qq-tab-' + section)))
ok('QQ 快照失败仍显示对象卡和状态原因', container.textContent.includes('聊天对象') && container.textContent.includes('状态读取失败'))
await click('lb-qq-tab-contacts')
ok('真实 React 切到联系人策略，显示词库并卸载运行管理日志预览', qq('lb-slang-object') !== null &&
  container.querySelector('[data-dsh-part="qq-log-more"]') === null)
await click('lb-qq-tab-model')
ok('真实 React 切到模型，词库退场', qq('lb-slang-object') === null && container.textContent.includes('模型与推理'))
await click('lb-qq-tab-events')
ok('独立诊断事件页直接有诊断分类，日志不在同页', qq('lb-diag-cat-全部') !== null && qq('lb-log-clear') === null)
await click('lb-qq-tab-logs')
ok('独立运行日志页直接有清屏，诊断不在同页', qq('lb-log-clear') !== null && qq('lb-diag-cat-全部') === null)
await click('lb-qq-tab-ops')
ok('回运行管理仍有聊天对象并保持健康', container.textContent.includes('聊天对象') &&
  container.querySelector('[data-dsh-part="page-boundary-failed"]') === null)
await click('lb-tab-settings')
const opsButton = container.querySelector('[aria-label="打开运维"]')
await act(async () => { opsButton.click() })
for (let i = 0; i < 40 && !container.textContent.includes('还没有备份'); i++) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
}
const logoutGate = Promise.withResolvers<void>()
win.fetch = async (url: string, init?: RequestInit) => {
  if (url === '/api/psyche/owner/logout') await logoutGate.promise
  return panelFetch(url, init)
}
ok('运维从加载到读回保持 Hook 顺序', container.textContent.includes('还没有备份') && !container.textContent.includes('渲染失败'))
const lock: any = [...container.querySelectorAll('button')].find((el: any) => el.textContent === '锁定面板')
await act(async () => { lock.click() })
ok('锁定通知已传到会话', await settleChip('验证 Owner'))
ok('宿主确认前已清空面板', container.textContent.includes('等待宿主撤销') && !container.querySelector('[role="tab"]'))
logoutGate.resolve()
for (let i = 0; i < 40 && !container.textContent.includes('主动锁定'); i++) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
}
ok('主动锁定后清除面板并显示解锁方式', container.textContent.includes('主动锁定') && !container.querySelector('[role="tab"]'))
await act(async () => { late?.(); await new Promise(resolve => setTimeout(resolve, 20)) })
ok('锁定后迟到的成功结果不能恢复记忆', chipBox.textContent.includes('验证 Owner') && !chipBox.querySelector('button'))
await act(async () => { chipRoot.unmount(); root.unmount() })

console.error = realConsoleError
console.log(`\n[${tag}] ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

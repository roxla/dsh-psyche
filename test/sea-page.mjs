import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://127.0.0.1/', pretendToBeVisual: true })
const win = dom.window
globalThis.window = win
globalThis.document = win.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
win.HTMLCanvasElement.prototype.getContext = () => null
win.ResizeObserver = class { observe() {} disconnect() {} }
win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { default: React } = await import('react')
const { createRoot } = await import('react-dom/client')
let spec
win.__ModuleLoader__ = { load: (value) => { spec = value } }
const client = readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8')
const revokeAccess = new Function(client + '\nreturn invalidateMemoryViews')()
const { __seaTab: SeaTab, __seaVisitBaseline, __seaDiff, __seaChanges } = spec.factory((name) => {
  assert.equal(name, 'react')
  return React
})

const instant = '2026-11-10T00:00:00.000Z'
const node = (id, label) => ({
  id, label, kind: 'fact', x: 0, y: 5, z: 0, cluster: 'user', clusterName: '用户',
  at: instant, createdAt: instant, revisedAt: instant, state: 'active', subjects: ['user'],
  marker: 'memory', weight: 1, reason: '支持证据', meta: 'active', recency: 1, disputed: false,
})
const A = node('art_a', '第一条')
const B = node('art_b', '第二条')
const scene = {
  ok: true, layout: 3, bounds: { from: instant, to: instant }, instanceKey: 'probe', diffAvailable: true, fingerprint: 'sea-v3:probe',
  islands: [{ key: 'user', name: '用户', x: 0, z: 0, memories: 2, events: 0 }],
  nodes: [A, B], edges: [], stats: { artifacts: 2, events: 0, totalArtifacts: 2, totalEvents: 0, truncated: false }, note: '',
}
const response = (data, status = 200) => ({ ok: status < 300, status, json: async () => data })
const detail = (id, statement) => ({ ok: true, id, instanceKey: scene.instanceKey, kind: 'artifact', head: { statement } })
const pending = new Map()
const calls = []
let reply = scene
let renew
let renewActive
let expireDetail
let busy = false
let heldScene
const backoff = []
const nativeTimeout = win.setTimeout.bind(win)
win.setTimeout = (callback, ms, ...args) => {
  if (ms === 10000) renew = callback
  if (ms === 3000) renewActive = callback
  if (ms === 8000 && callback.name === 'expireSeaDetail') expireDetail = callback
  if (busy && [2000, 4000, 8000].includes(ms) && callback.name === 'retryScene') backoff.push({ ms, callback })
  return nativeTimeout(callback, ms, ...args)
}
let disabled = 0
win.fetch = async (path, init) => {
  const url = new URL(path, win.location.href)
  calls.push({ url, init })
  if (url.pathname === '/api/psyche/qq/admin/session') return response({ token: 'fixture' })
  assert.equal(init.headers['x-psyche-admin'], 'fixture')
  if (url.pathname === '/api/psyche/node') {
    return new Promise((resolve) => pending.set(url.searchParams.get('id'), { resolve, signal: init.signal }))
  }
  if (url.searchParams.has('state')) return response({ ok: true })
  if (heldScene) return heldScene.promise
  if (busy) return response({ ok: false, error: { code: 'E_OWNER_BUSY' } }, 429)
  return response(reply)
}
const container = win.document.getElementById('root')
const root = createRoot(container)
const step = async (work) => {
  await React.act(async () => { await work() })
  await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)) })
}
const click = (element) => { assert.ok(element); element.click() }
let pass = 0
const check = (name, result) => { assert.ok(result, name); pass++; console.log('ok ' + pass + ' - ' + name) }
try {
  await step(() => root.render(React.createElement(SeaTab, { onDisabled: () => { disabled++ } })))
  check('only one handshake is shared by scene and independent HUD', calls.filter(({ url }) => url.pathname.endsWith('/session')).length === 1)
  check('a drawable scene was requested from its real route', container.querySelectorAll('.lb-sea-entry').length === 2)
  check('client negotiates V4 even against a V3 service', calls.some(c => c.url.searchParams.get('layout') === '4'))
  check('no snapshot is committed if canvas does not render', win.localStorage.length === 0)
  const origin = container.querySelectorAll('.lb-sea-entry')[0]
  origin.focus()
  await step(() => click(origin))
  check('opening a memory focuses the accessible detail region', win.document.activeElement === container.querySelector('.lb-sea-detail'))
  const first = pending.get(A.id)
  await step(() => click(container.querySelectorAll('.lb-sea-entry')[1]))
  const second = pending.get(B.id)
  check('selecting B aborts request A', first.signal.aborted)
  const evidence = (page) => ({
    ...detail(B.id, 'B 的详情'), head: { statement: 'B 的详情', revision: 7 },
    evidencePage: page, evidencePages: 2, evidenceTotal: 6,
    evidence: [{ revision: 7, createdAt: instant, relation: 'supports', channel: 'web',
      preview: { title: '来源第' + page + '页', url: 'https://public.example/a' } }],
  })
  await step(() => second.resolve(response(evidence(1))))
  await step(() => first.resolve(response(detail(A.id, 'A 的迟到详情'))))
  check('late A cannot overwrite title or body of B', /B 的详情/.test(container.querySelector('.lb-sea-detail').textContent)
    && !/A 的迟到详情/.test(container.textContent))
  check('shows totals and disables previous on page one', container.textContent.includes('证据 · 6 条') &&
    container.querySelector('[aria-label="上一页证据"]').disabled)
  await step(() => click(container.querySelector('[aria-label="下一页证据"]')))
  const query = calls.at(-1).url.searchParams
  check('page request pins head and removes old evidence', query.get('evidencePage') === '2' &&
    query.get('headRevision') === '7' && !container.textContent.includes('来源第1页'))
  await step(() => pending.get(B.id).resolve(response({...evidence(2), linkPage:1, moreLinks:true,
    relations:[{targetId:A.id, relation:'supports', targetStatement:'关联第一页'}]})))
  check('last page displays new evidence', container.textContent.includes('来源第2页') &&
    container.querySelector('[aria-label="下一页证据"]').disabled)
  check('first link page cannot go backwards', container.querySelector('[aria-label="上一页关联"]').disabled)
  await step(() => click(container.querySelector('[aria-label="下一页关联"]')))
  const linkQuery = calls.at(-1).url.searchParams
  check('link paging retains evidence and head', linkQuery.get('linkPage') === '2' &&
    linkQuery.get('evidencePage') === '2' && linkQuery.get('headRevision') === '7' &&
    !container.textContent.includes('关联第一页'))
  await step(() => pending.get(B.id).resolve(response({...evidence(2),linkPage:2,moreLinks:false,historyPage:1,moreHistory:true,
    relations:[{targetId:A.id,relation:'supports',targetStatement:'关联第二页'}]})))
  check('last link page disables forward navigation',container.textContent.includes('关联第二页') &&
    container.querySelector('[aria-label="下一页关联"]').disabled)
  await step(() => click(container.querySelector('[aria-label="下一页修订"]')))
  const historyQuery = calls.at(-1).url.searchParams
  check('history pins current version and both pages', historyQuery.get('headRevision') === '7' &&
    historyQuery.get('linkPage') === '2' && historyQuery.get('historyPage') === '2' &&
    historyQuery.get('evidencePage') === '2' && !container.textContent.includes('关联第二页'))
  await step(() => pending.get(B.id).resolve(response({...evidence(2),linkPage:2,historyPage:2,
    revisions:[{revision:7,statement:'B 的详情',createdAt:instant},{revision:1,statement:'早期版本',createdAt:instant}]})))
  check('history keeps head and disables forward on last page', container.textContent.includes('早期版本') &&
    container.textContent.includes('B 的详情') && container.querySelector('[aria-label="下一页修订"]').disabled)
  await step(() => click(container.querySelector('[aria-label="上一页证据"]')))
  check('evidence navigation keeps history and clears old body',calls.at(-1).url.searchParams.get('historyPage') === '2' &&
    !container.textContent.includes('早期版本'))
  check('evidence navigation keeps link page', calls.at(-1).url.searchParams.get('linkPage') === '2')
  const previousPage = pending.get(B.id)
  await step(() => click(container.querySelectorAll('.lb-sea-entry')[0]))
  await step(() => previousPage.resolve(response(evidence(1))))
  check('switch aborts previous page and drops late evidence', previousPage.signal.aborted && !container.textContent.includes('来源第1页'))
  const closing = pending.get(A.id)
  check('new node returns to the first page', !calls.at(-1).url.searchParams.has('evidencePage'))
  await step(() => click(container.querySelector('[aria-label="退出深潜"]')))
  await step(() => closing.resolve(response(detail(A.id, '关闭后到达'))))
  check('closing the dive restores the keyboard origin', win.document.activeElement === origin)
  check('closing detail aborts request and drops late result', closing.signal.aborted && !container.querySelector('.lb-sea-detail'))
  await step(() => click(container.querySelectorAll('.lb-sea-entry')[0]))
  await step(() => click(container.querySelectorAll('.lb-sea-entry')[1]))
  const discarded = pending.get(B.id)
  await step(() => win.document.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  check('Escape pops one level and reads the previous target again', discarded.signal.aborted && calls.at(-1).url.searchParams.get('id') === A.id)
  const hiding = pending.get(A.id)
  const visibility = async (value) => step(() => {
    Object.defineProperty(win.document, 'visibilityState', { configurable: true, value })
    win.document.dispatchEvent(new win.Event('visibilitychange'))
  })
  await visibility('hidden')
  await step(() => hiding.resolve(response(detail(A.id, '隐藏后迟到'))))
  check('hiding clears the scene, details, HUD and canvas', hiding.signal.aborted &&
    !container.querySelector('.lb-sea-detail, .lb-sea-entry, [data-dsh-part=sea-state-hud]') &&
    !container.textContent.includes('隐藏后迟到') && container.querySelector('canvas').width === 0)
  await visibility('visible')
  check('showing the tab refreshes the session and scene', calls.filter(({ url }) => url.pathname.endsWith('/session')).length === 2 &&
    container.querySelectorAll('.lb-sea-entry').length === 2)
  await step(() => click(container.querySelectorAll('.lb-sea-entry')[0]))
  await step(() => click(container.querySelectorAll('.lb-sea-entry')[1]))
  await step(() => pending.get(B.id).resolve(response(evidence(1))))
  await step(() => click(container.querySelector('[aria-label="下一页证据"]')))
  await step(() => pending.get(B.id).resolve(response({...evidence(1),evidencePages:1,evidenceTotal:1})))
  check('a shrinking evidence set may clamp to its last page',container.textContent.includes('来源第1页'))
  await step(() => click(container.querySelector('[aria-label="退出深潜"]')))
  await step(() => click(container.querySelectorAll('.lb-sea-entry')[1]))
  await step(() => pending.get(B.id).resolve(response(evidence(2))))
  check('an unexpected page cannot populate the reopened dive',!container.textContent.includes('来源第2页') &&
    !container.querySelector('.lb-sea-detail'))
  await step(() => click(container.querySelectorAll('.lb-sea-entry')[0]))
  const revoked = pending.get(A.id)
  await step(() => revoked.resolve(response({ ok: false, error: { code: 'E_SEA_DISABLED' } }, 403)))
  check('disabled response clears scene, detail and HUD and exits through shell callback', disabled === 1
    && !container.querySelector('.lb-sea-detail') && !container.querySelector('.lb-sea-entry') && !container.querySelector('[data-dsh-part=sea-state-hud]'))
  const previous = { at: instant, instanceKey: 'probe', fingerprint: 'sea-v3:probe' }
  const now = Date.parse(instant) + 100
  const fingerprint = 'sea-v4:' + 'f'.repeat(64)
  const modern = { ...scene, layout: 4, core: 'locked', clusters: scene.islands, fingerprint }
  delete modern.islands
  const old = { ...modern, nodes: [{ ...A, revision: 1 }] }
  const fresh = { ...modern, nodes: [
    { ...A, revision: 2, revisedAt: new Date(now).toISOString() },
    { ...B, revision: 1, createdAt: new Date(now).toISOString() },
  ] }
  assert.deepEqual([...__seaChanges(old, fresh, now - 1, now)], [[A.id, 'updated'], [B.id, 'new']])
  check('no fabricated changes on first visit, repeated reads, identity changes or older data',
    [null, fresh, { ...old, fingerprint: 'another' }, { ...old, instanceKey: 'another' }]
      .every(base => __seaChanges(base, fresh, now - 1, now).size === 0)
      && !__seaChanges(old, fresh, now, now + 1).size)
  check('legacy visit excluded from the new layout', !__seaVisitBaseline(previous, modern, now)
    && __seaVisitBaseline({ fingerprint, at: instant }, modern, now)?.at === instant)
  reply = modern
  await step(() => click([...container.querySelectorAll('button')].find(b => b.textContent === '重试')))
  check('V4 clusters load on retry', container.querySelectorAll('.lb-sea-entry').length === 2)
  const linkState = value => step(()=>{
    const select = container.querySelector('[aria-label="记忆状态"]')
    select.value = value
    select.dispatchEvent(new win.Event('change',{bubbles:true}))
  })
  const beforeFilter = calls.length
  await linkState('topicOnly')
  check('topic-only excludes unlinked entries',container.querySelectorAll('.lb-sea-entry').length===0)
  await linkState('isolated')
  check('local filter finds both isolated entries',container.querySelectorAll('.lb-sea-entry').length===2 &&
    container.textContent.includes('本图无连线 · 2') && calls.length===beforeFilter)
  await linkState('')
  reply = { ...modern, nodes: [
    { ...A, subjects: ['山谷', '夜航'] }, { ...B, cluster: 'other', subjects: ['岛屿', '夜航'] },
    { ...B, id:'similar', label:'夜航', subjects: ['夜航计划'] },
  ] }
  await step(() => renew())
  await step(() => click(container.querySelector('.lb-sea-entry')))
  const previousCalls = calls.length
  await step(() => click(container.querySelector('[aria-label="查看同主题记忆 夜航"]')))
  check('secondary subject crosses clusters and excludes partial matches', calls.length === previousCalls &&
    container.querySelectorAll('.lb-sea-entry').length === 2 && !container.querySelector('.lb-sea-detail') &&
    container.querySelector('[aria-label="清除主题筛选 夜航"]').textContent.includes('2'))
  reply = modern
  await step(() => renew())
  check('retired subject is removed on refresh', !container.textContent.includes('夜航') &&
    container.querySelectorAll('.lb-sea-entry').length === 2)
  check('V4 shows one identity and abstract labels', container.textContent.includes('人格核心 · 已锁定')
    && container.textContent.includes('意识簇目录') && !/群岛|灯塔|海岸|水下经历/.test(container.textContent))
  await step(() => click(container.querySelector('.lb-sea-entry')))
  const stale = pending.get(A.id)
  const detailCalls = () => calls.filter(({url}) => url.pathname === '/api/psyche/node').length
  const priorDetails = detailCalls()
  heldScene = Promise.withResolvers()
  await step(() => renew())
  await step(() => stale.resolve(response(detail(A.id, '旧详情迟到'))))
  check('renewal retires the old request before fetching another detail', stale.signal.aborted &&
    detailCalls() === priorDetails && !container.textContent.includes('旧详情迟到'))
  reply = { ...modern, nodes: [B], clusters: [{ ...modern.clusters[0], memories: 1 }] }
  await step(() => heldScene.resolve(response(reply)))
  heldScene = null
  check('foreground renewal drops removed nodes and pending drill-down', stale.signal.aborted &&
    detailCalls() === priorDetails && !container.textContent.includes('第一条') && !container.textContent.includes('旧详情迟到') &&
    container.querySelectorAll('.lb-sea-entry').length === 1)
  await step(() => click(container.querySelector('.lb-sea-entry')))
  await step(() => pending.get(B.id).resolve(response(detail(B.id, '上次可见正文'))))
  check('the selected entry has a readable detail before refresh', container.textContent.includes('上次可见正文'))
  heldScene = Promise.withResolvers()
  await step(() => click(container.querySelector('[aria-label="刷新意识空间"]')))
  check('manual refresh hides the previous body during revalidation',
    !container.textContent.includes('上次可见正文') && detailCalls() === priorDetails + 1)
  await step(() => heldScene.resolve(response(reply)))
  heldScene = null
  await step(() => pending.get(B.id).resolve(response(detail(B.id, '新核对正文'))))
  check('an unchanged selection gets exactly one fresh detail after revalidation',
    container.textContent.includes('新核对正文') && detailCalls() === priorDetails + 2)
  await step(() => click(container.querySelector('[aria-label="退出深潜"]')))
  const button = text => [...container.querySelectorAll('button')].find(b => b.textContent === text)
  const topicA = {...A,revision:1,label:'第一条 扬帆 月光'}
  const topicB = {...B,revision:2,label:'第二条 扬帆 月光',cluster:'other'}
  const topicEdge = {a:A.id,b:B.id,kind:'topic',label:'扬帆、月光',score:.2,
    why:{aRevision:1,bRevision:2,terms:['扬帆','月光']}}
  reply = {...modern,nodes:[topicA,topicB],edges:[
    {...topicEdge,why:{...topicEdge.why,terms:['扬帆','未披露']}},
    {...topicEdge,kind:'caused',label:'resultedIn'},
    {...topicEdge,kind:'trigger',label:'触发'},
    {...topicEdge,kind:'relation',label:'未知关系'},
  ]}
  await step(()=>click(button('刷新')))
  check('inconsistent reasons and mismatched endpoint kinds cannot affect counts',
    container.textContent.includes('本图无连线 · 2'))
  reply = {...modern,nodes:[topicA,topicB],edges:[topicEdge]}
  await step(()=>click(button('刷新')))
  await linkState('topicOnly')
  check('topic filter preserves weak links off by default',button('显示主题连线') &&
    container.querySelectorAll('.lb-sea-entry').length===2)
  await step(()=>click(container.querySelector('.lb-sea-entry')))
  await step(()=>pending.get(A.id).resolve(response({...detail(A.id,'第一条'),head:{revision:1,statement:'第一条'}})))
  const beforeTopic = calls.length
  await step(()=>click(button('显示主题连线')))
  check('explicit topic layer reveals only checked reasons',
    container.textContent.includes('共同词「扬帆」「月光」') && calls.length===beforeTopic)
  await step(()=>click(button('隐藏主题连线')))
  check('hiding topic removes reason and preserves filter',
    !container.textContent.includes('共同词「扬帆」「月光」') && calls.length===beforeTopic &&
    container.querySelectorAll('.lb-sea-entry').length===2)
  await step(()=>click(container.querySelector('[aria-label="退出深潜"]')))
  await linkState('')
  const neighbors = Array.from({length:10}, (_,i)=>({...node('other_'+i, '连线目标'+i),revision:1}))
  reply = { ...modern, nodes:[{...A,revision:1},...neighbors], edges:neighbors.map(n=>({
    a:A.id,b:n.id,kind:'relation',label:'relatedTo',why:{aRevision:1,bRevision:1}
  })) }
  await step(() => click(button('刷新')))
  await step(() => click(container.querySelector('.lb-sea-entry')))
  await step(() => pending.get(A.id).resolve(response({...detail(A.id,'第一条'),head:{revision:1,statement:'第一条'}})))
  const lines = () => container.querySelector('.lb-sea-detail details')
  await step(() => click(lines().querySelector('summary')))
  const countBefore = calls.length
  check('bounded initial connection labels',lines().querySelectorAll('li').length === 8 &&
    !lines().textContent.includes('连线目标9'))
  await step(() => click(lines().querySelector('[aria-label="下一页连线"]')))
  check('local connection paging needs no request', calls.length === countBefore &&
    lines().querySelectorAll('li').length === 2 && lines().textContent.includes('连线目标9') &&
    lines().querySelector('[aria-label="下一页连线"]').disabled)
  await step(() => click(lines().querySelector('.lb-sea-link')))
  check('connection follows visible endpoint',calls.at(-1).url.searchParams.get('id') === 'other_8' &&
    calls.at(-1).url.searchParams.get('headRevision') === '1')
  await step(() => click(button('上一级')))
  check('back requests original endpoint and clears nested detail', calls.at(-1).url.searchParams.get('id') === A.id &&
    pending.get('other_8').signal.aborted && !lines())
  await step(() => click(container.querySelector('[aria-label="退出深潜"]')))
  await step(() => click(container.querySelector('.lb-sea-entry')))
  await step(() => pending.get(A.id).resolve(response({...detail(A.id,'第一条'),head:{revision:1,statement:'第一条'},
    relations:[{targetId:'offscreen',targetStatement:'上一页的目标正文',targetRevision:5,relation:'relatedTo'}]})))
  await step(() => click(button('相关 · 上一页的目标正文')))
  const offscreen = pending.get('offscreen')
  check('outside scene, pin target revision without reusing old statement',
    calls.at(-1).url.searchParams.get('headRevision') === '5' && !container.textContent.includes('上一页的目标正文'))
  await step(() => expireDetail())
  await step(() => offscreen.resolve(response({...detail('offscreen','逾时内容'),head:{revision:5,statement:'逾时内容'}})))
  check('expired detail cannot repopulate an unverified target', offscreen.signal.aborted &&
    container.textContent.includes('详情读取超时') && !container.textContent.includes('逾时内容') &&
    !container.textContent.includes('上一页的目标正文'))
  await step(() => click(button('上一级')))
  check('back preserves the revision of the original detail',calls.at(-1).url.searchParams.get('headRevision') === '1')
  await step(() => click(container.querySelector('[aria-label="退出深潜"]')))
  reply = { ...modern, nodes: [{ ...B, revision: 1, recallStage: 'composed' }] }
  await step(() => click(button('刷新')))
  check('visible receipts use the active foreground interval', typeof renewActive === 'function' &&
    container.textContent.includes('本轮已组装'))
  await step(() => click(container.querySelector('.lb-sea-entry')))
  check('first detail read pins the same revision as the receipt', calls.at(-1).url.searchParams.get('headRevision') === '1')
  check('selected detail has the active receipt', container.querySelector('.lb-sea-detail').textContent.includes('本轮已组装'))
  reply = { ...modern, nodes: [{ ...B, revision: 1, subjects: ['当前可见主题'] }] }
  await step(() => renewActive())
  check('open detail tracks the live receipt and subjects without changing revision',
    container.querySelector('.lb-sea-detail')?.textContent.includes('当前可见主题') && !container.textContent.includes('本轮已组装'))
  await step(() => pending.get(B.id).resolve(response({ ...detail(B.id, '错版正文'), head: { revision: 2, statement: '错版正文' } })))
  check('mismatched revision cannot populate the selected detail', !container.textContent.includes('错版正文') &&
    !container.querySelector('.lb-sea-detail'))
  reply = modern
  await step(() => click(button('刷新')))
  check('completed turn clears receipt labels', !container.textContent.includes('本轮已组装'))
  await step(() => click(container.querySelector('.lb-sea-entry')))
  const pendingAccess = pending.get(A.id)
  await linkState('isolated')
  reply = { ...modern, nodes: [B] }
  await step(() => revokeAccess())
  await step(() => pendingAccess.resolve(response(detail(A.id, '权限已撤回的内容'))))
  check('scope switch clears active link filter and old totals',
    container.querySelector('[aria-label="记忆状态"]').value==='' && !container.textContent.includes('本图无连线 · 2'))
  check('local scope changes abort pending detail and reload the authorized scene',
    pendingAccess.signal.aborted && !container.textContent.includes('权限已撤回的内容') &&
    container.querySelectorAll('.lb-sea-entry').length === 1)
  await step(() => click(container.querySelector('.lb-sea-entry')))
  const leaving = pending.get(B.id)
  await step(() => win.dispatchEvent(new win.Event('pagehide')))
  const hiddenCalls = calls.length
  await visibility('visible')
  await step(() => leaving.resolve(response(detail(B.id, '缓存页面旧详情'))))
  check('pagehide retires requests even before visibilitychange', leaving.signal.aborted &&
    !container.querySelector('.lb-sea-detail, .lb-sea-entry') && container.querySelector('canvas').width === 0 &&
    !container.textContent.includes('缓存页面旧详情') && calls.length === hiddenCalls)
  reply = { ...modern, nodes: [A] }
  await step(() => win.dispatchEvent(new win.Event('pageshow')))
  check('pageshow opens a new authorized snapshot', calls.slice(hiddenCalls).some(call => call.url.pathname.endsWith('/session')) &&
    container.textContent.includes('第一条') && !container.textContent.includes('第二条'))
  const end = new Date(now + 9000).toISOString()
  reply = { ...modern, bounds: { from: instant, to: end }, adjacent: { previous: null, next: end } }
  await step(() => click(button('刷新')))
  await step(() => click(button('潮汐观察')))
  const advance = async label => {
    await step(() => click(button(label)))
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 170)) })
    return calls.filter(call => call.url.searchParams.has('from')).at(-1)?.url.searchParams
  }
  const startQuery = await advance('下一时刻')
  check('single step begins at the first authorized instant', startQuery.get('from') === instant && startQuery.get('to') === instant)
  reply = { ...reply, adjacent: { previous: instant, next: null } }
  const endQuery = await advance('下一时刻')
  check('step uses the real next instant and stops at the boundary', endQuery.get('from') === end &&
    endQuery.get('to') === end && button('下一时刻').disabled)
  reply = { ...reply, nodes: [B], adjacent: { previous: null, next: end } }
  const reverse = await advance('上一时刻')
  check('reverse step re-reads authorization instead of replaying old text', reverse.get('from') === instant &&
    !container.textContent.includes('第一条'))
  await step(() => click(button('返回当前')))
  check('return to present clears replay progress', !container.querySelector('progress'))
  busy = true
  await step(() => click(button('刷新')))
  check('busy foreground clears old nodes before retry', !container.querySelector('.lb-sea-entry') &&
    container.textContent.includes('自动重试'))
  for (const ms of [2000, 4000, 8000]) {
    const current = backoff.shift()
    assert.equal(current?.ms, ms)
    await step(() => current.callback())
  }
  check('repeated busy stops automatic reads', !backoff.length && container.textContent.includes('手动重试'))
  busy = false
  reply = modern
  await step(() => click(button('重试')))
  check('manual recovery reauthorizes and reloads', container.querySelectorAll('.lb-sea-entry').length === 2)
  reply = { ...modern, layout: 99 }
  await step(() => click([...container.querySelectorAll('button')].find(b => b.textContent === '刷新')))
  check('unknown layout clears content and provides a return route', !container.querySelector('.lb-sea-entry')
    && container.textContent.includes('返回记忆页') && container.textContent.includes('请更新'))
  check('same instance baseline is independent of window stats', __seaVisitBaseline(previous, { ...scene, stats: {} }, now) === previous)
  check('restored instance and unreliable identity discard the previous baseline', __seaVisitBaseline(previous, { ...scene, instanceKey: 'other' }, now) === null
    && __seaVisitBaseline(previous, { ...scene, diffAvailable: false }, now) === null)
  check('new takes priority over updated with the fixed previous-visit timestamp',
    __seaDiff(previous, { createdAt: new Date(now).toISOString(), revisedAt: new Date(now).toISOString() }) === 'new'
    && __seaDiff(previous, { createdAt: instant, revisedAt: new Date(now).toISOString() }) === 'updated')
} finally {
  await React.act(async () => root.unmount())
  dom.window.close()
}
console.log('[sea-page] ' + pass + ' 通过 / 0 失败')

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const dom = new JSDOM('<div id="root"></div>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const root = createRoot(document.getElementById('root'))
window.__ModuleLoader__ = { load(spec) { spec.factory(() => React) } }
const requests = []
const timers = new Map()
const context = vm.createContext({
  window, console, URL, AbortController, Response,
  setTimeout(fn, delay) { timers.set(fn, delay); return fn },
  clearTimeout(fn) { timers.delete(fn) },
  send(path, init) {
    assert.equal(path, '/api/psyche/project-handoff/continue')
    assert.equal(init.cache, 'no-store')
    const gate = Promise.withResolvers()
    requests.push({ ...gate, body: JSON.parse(init.body), signal: init.signal })
    return gate.promise
  },
})
vm.runInContext(readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8'), context)
const panel = vm.runInContext('ownerHttpFetch = send; setPsycheOwnerKey({}); DesktopContinuationPanel', context)
const button = name => [...document.querySelectorAll('button')].find(b => b.textContent === name)
const click = name => act(async () => button(name).click())
const answer = value => act(async () => requests.at(-1).resolve({ ok: true, json: async () => ({ ok: true, ...value }) }))
const preview = { text: '查看当前目标', effects: { returned: 2, pending: 8, unknown: 1, events: [12], limited: true } }
const first = { counts: preview.effects, entries: [{ seq: 12, state: 'pending' }], page: 0, more: true, revision: 'a'.repeat(64) }
try {
  await act(async () => root.render(React.createElement(panel, { sessionId: 'target', suggestion: 'point' })))
  await click('预览待接续进度')
  await answer(preview)
  await click('查看待核对工具')
  assert.deepEqual(requests.at(-1).body, { sessionId: 'target', action: 'receipts', id: 'point', page: 0 })
  await answer(first)
  assert.match(document.body.textContent, /原会话事件 12 · 未收到回执/)
  assert.doesNotMatch(document.body.textContent, /当前目标/)
  await click('下一页')
  assert.equal(requests.at(-1).body.revision, first.revision)
  assert.equal(requests.at(-1).body.page, 1)
  await answer({ ...first, page: 1, more: false, entries: [{ seq: 2, state: 'unknown' }] })
  assert.match(document.body.textContent, /原会话事件 2 · 结果待确认/)
  assert.ok(button('上一页') && !button('下一页'))
  await click('刷新回执')
  await answer({ ...first, changed: true, more: false, revision: 'b'.repeat(64) })
  assert.match(document.body.textContent, /已回到第一页/)
  assert.doesNotMatch(document.body.textContent, /原会话事件 2 ·/)
  await click('返回预览')
  await answer({ ...preview, replayed: true })
  assert.ok(!button('在本会话接续'))
  await click('查看正常返回工具')
  assert.deepEqual(requests.at(-1).body, { sessionId: 'target', action: 'receipts', id: 'point', page: 0, filter: 'returned' })
  const returned = { ...first, filter: 'returned', revision: 'c'.repeat(64),
    entries: [{ seq: 9, resultSeq: 11, state: 'returned' }] }
  await answer(returned)
  assert.match(document.body.textContent, /原会话事件 9 · 回执事件 11/)
  assert.match(document.body.textContent, /不代表已送达或扣费/)
  assert.doesNotMatch(document.body.textContent, /当前目标|结果待确认/)
  await click('下一页')
  assert.equal(requests.at(-1).body.filter, 'returned')
  assert.equal(requests.at(-1).body.revision, returned.revision)
  await answer({ ...returned, page: 1, more: false })
  await click('刷新回执')
  assert.equal(requests.at(-1).body.filter, 'returned')
  await answer({ ...returned, changed: true, more: false })
  assert.match(document.body.textContent, /已回到第一页/)
  await click('返回预览')
  await answer({ ...preview, effects: { returned: 1, pending: 0, unknown: 0, events: [] } })
  assert.ok(!button('查看待核对工具') && button('查看正常返回工具'))
  await click('查看正常返回工具')
  await answer(returned)
  assert.equal(timers.size, 1)
  const [[expire, delay]] = timers
  assert.equal(delay, 60000)
  await act(async () => expire())
  assert.doesNotMatch(document.body.textContent, /原会话事件/)
  assert.ok(requests.every(({ body }) => ['preview', 'receipts'].includes(body.action)))
  await click('选择接续点')
  const item = { id: 'anchor', created: 123, local: false, claimed: false }
  await answer({ items: [item], nextCursor: item.id })
  await click('更早接续点')
  assert.deepEqual(requests.at(-1).body, { sessionId: 'target', action: 'list', cursor: item.id })
  await answer({ items: [{ ...item, id: 'older' }] })
  assert.match(document.body.textContent, /第 2 页/)
  assert.ok(!button('更早接续点'))
  await click('预览')
  assert.deepEqual(requests.at(-1).body, { sessionId: 'target', action: 'preview', id: 'older' })
  await answer(preview)
  assert.ok(button('返回接续点列表'))
  await click('查看待核对工具')
  await answer(first)
  await click('返回预览')
  await answer(preview)
  await click('返回接续点列表')
  assert.deepEqual(requests.at(-1).body, { sessionId: 'target', action: 'list', cursor: item.id })
  assert.doesNotMatch(document.body.textContent, /查看当前目标|原会话事件 12/)
  await answer({ items: [{ ...item, id: 'older' }] })
  assert.match(document.body.textContent, /第 2 页/)
  assert.ok(requests.every(({ body }) => ['preview', 'receipts', 'list'].includes(body.action)))
  await click('较新接续点')
  assert.deepEqual(requests.at(-1).body, { sessionId: 'target', action: 'list' })
  await answer({ items: [] })
  assert.ok(!button('较新接续点'))
  await click('选择接续点')
  await answer({ items: [item], nextCursor: item.id })
  await click('更早接续点')
  await answer({ items: [{ ...item, id: 'owned', local: true }] })
  await click('取消接续')
  assert.deepEqual(requests.at(-1).body, { action: 'cancel', sessionId: 'target', id: 'owned' })
  await answer({ cancelled: true })
  await click('返回接续点列表')
  assert.deepEqual(requests.at(-1).body, { action: 'list', sessionId: 'target', cursor: item.id })
  await answer({ items: [] })
  assert.match(document.body.textContent, /本页已没有可用/)
  assert.ok(button('较新接续点') && !button('预览'))
  await click('较新接续点')
  await answer({ items: [item] })
  await click('预览')
  await answer(preview)
  await click('在本会话接续')
  await answer({ ...preview, replayed: false })
  await click('返回接续点列表')
  assert.deepEqual(requests.at(-1).body, { action: 'list', sessionId: 'target' })
  await answer({ ok: false, error: '授权已变更' })
  assert.doesNotMatch(document.body.textContent, /查看当前目标|原会话事件 12/)
  assert.equal(requests.filter(x => x.body.action === 'claim').length, 1)
  assert.equal(requests.filter(x => x.body.action === 'cancel').length, 1)
  const invalidate = async (feedback = false) => act(async () => {
    vm.runInContext('invalidateMemoryViews(false,' + String(feedback) + ')', context)
  })
  const freshPreview = async () => {
    await click('选择接续点')
    await answer({ items: [item] })
    await click('预览')
  }
  await freshPreview()
  await answer(preview)
  await invalidate(true)
  assert.match(document.body.textContent, /查看当前目标/)
  await invalidate()
  assert.doesNotMatch(document.body.textContent, /查看当前目标|在本会话接续/)
  assert.equal(timers.size, 0)
  await freshPreview()
  const pending = requests.at(-1)
  await invalidate()
  assert.equal(pending.signal.aborted, true)
  await answer(preview)
  assert.doesNotMatch(document.body.textContent, /查看当前目标|在本会话接续/)
  await freshPreview()
  await answer(preview)
  await click('查看待核对工具')
  await answer(first)
  await invalidate()
  assert.doesNotMatch(document.body.textContent, /原会话事件 12|返回预览/)
  const opened = []
  let selected = 'target'
  const workspace = { archivedSessionIds: [], items: [{ sessionIds: ['target', 'original'] }] }
  const services = {
    sessions: {
      list: { getSnapshot: () => ({ byId: { target: { id: 'target' }, original: { id: 'original' } } }) },
      retainInfo: id => ({ getSnapshot: () => ({ retainedBy: { mainView: Number(selected === id) } }) }),
    },
    workspaces: { list: { getSnapshot: () => workspace } },
    uiWorkspace: { openSession(id) { opened.push(id); selected = id } },
  }
  context.services = services
  vm.runInContext('hostContext = { get: key => services[key] }', context)
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  for (const state of ['other', 'archived', 'different-workspace', 'missing', 'ok']) {
    await click('选择接续点')
    await answer({ items: [{ ...item, id: 'point', local: false, claimed: true }] })
    await click('预览')
    await answer({ ...preview, replayed: true })
    await click('回原会话核对')
    assert.deepEqual(requests.at(-1).body, { action: 'origin', id: 'point', sessionId: 'target' })
    selected = state === 'other' ? 'elsewhere' : 'target'
    workspace.archivedSessionIds = state === 'archived' ? ['original'] : []
    workspace.items = [{ sessionIds: state === 'different-workspace' ? ['target'] : ['target', 'original'] }]
    await answer({ originSession: state === 'missing' ? 'missing' : 'original' })
    assert.deepEqual(opened, state === 'ok' ? ['original'] : [])
  }
  assert.equal(requests.filter(x => x.body.action === 'claim').length, 1)
  // Re-open the source panel after navigation. Return is a fresh read on the
  // original receiver, never a claim or a destination supplied by the page.
  const mountSession = async sessionId => act(async () => root.render(React.createElement(panel, { sessionId, key: sessionId })))
  const returnLink = async () => {
    selected = 'target'
    await mountSession('target')
    await click('选择接续点')
    await answer({ items: [{ ...item, id: 'point', claimed: true }] })
    await click('预览')
    await answer({ ...preview, replayed: true })
    await click('回原会话核对')
    await answer({ originSession: 'original' })
    assert.equal(selected, 'original')
    await mountSession('original')
  }
  await mountSession('original')
  await click('返回接续会话')
  assert.deepEqual(requests.at(-1).body, { action: 'origin', id: 'point', sessionId: 'target' })
  await answer({ originSession: 'original' })
  assert.deepEqual(opened, ['original', 'target'])
  assert.ok(!button('返回接续会话'))
  for (const scenario of ['changed', 'cancelled', 'archived', 'background', 'revoked']) {
    await returnLink()
    await click('返回接续会话')
    if (scenario === 'archived') workspace.archivedSessionIds = ['target']
    if (scenario === 'background') selected = 'elsewhere'
    if (scenario === 'revoked') vm.runInContext('setPsycheOwnerKey(null); setPsycheOwnerKey({})', context)
    const before = opened.length
    await answer({ ok: scenario !== 'cancelled', originSession: scenario === 'changed' ? 'other' : 'original' })
    assert.equal(opened.length, before, scenario)
    workspace.archivedSessionIds = []
    await mountSession('original')
    assert.ok(!button('返回接续会话'), scenario)
  }
  await returnLink()
  await invalidate()
  assert.ok(!button('返回接续会话'))
  await returnLink()
  vm.runInContext('desktopReturn.until = Date.now() - 1', context)
  const count = requests.length
  await click('返回接续会话')
  assert.equal(requests.length, count)
  assert.equal(selected, 'original')
  assert.equal(requests.filter(x => x.body.action === 'claim').length, 1)
  for (const scenario of ['invalidated', 'revoked', 'archived', 'other', 'hidden', 'missing', 'ok']) {
    const invalidated = scenario === 'invalidated'
    await click('选择接续点')
    await answer({ items: [{ ...item, id: 'point', claimed: true, local: true }] })
    await click('打开已接续会话')
    assert.deepEqual(requests.at(-1).body, { action: 'receiver', id: 'point', sessionId: 'original' })
    const before = opened.length
    if (scenario === 'revoked') vm.runInContext('setPsycheOwnerKey(null); setPsycheOwnerKey({})', context)
    if (invalidated) await invalidate()
    if (scenario === 'archived') workspace.archivedSessionIds = ['target']
    if (scenario === 'other') selected = 'elsewhere'
    Object.defineProperty(document, 'hidden', { value: scenario === 'hidden', configurable: true })
    await answer({ receiverSession: scenario === 'missing' ? 'missing' : 'target' })
    assert.equal(opened.length, before + Number(scenario === 'ok'), scenario)
    if (scenario === 'other') selected = 'original'
    workspace.archivedSessionIds = []
  }
  assert.equal(selected, 'target')
  assert.equal(requests.filter(x => x.body.action === 'claim').length, 1)
  console.log('Desktop receipts client PASS: page, refresh, stale list, return, expiry and point history navigation without duplicate claims')
} finally {
  await act(async () => root.unmount())
  dom.window.close()
}

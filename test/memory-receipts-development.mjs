import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const dom = new JSDOM('<div id="root"></div>')
globalThis.window = dom.window
globalThis.document = window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let channel
const messages = []
window.BroadcastChannel = class {
  constructor() { channel = this }
  postMessage(message) { messages.push(message) }
  close() { this.closed = true }
}
const root = createRoot(document.getElementById('root'))
let plugin, Chip, dispose
window.__ModuleLoader__ = { load(spec) { plugin = spec.factory(() => React) } }
const context = vm.createContext({ window, console, URL, AbortController, Response })
vm.runInContext(readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8'), context)
plugin.apply({
  effect(register) { dispose = register() },
  slots: {
    inject: (_, register) => register(),
    register(meta, component) {
      if (meta.name === 'conversation.chat.turnTail') Chip = component
      return () => {}
    },
  },
})
const requests = []
let gate = Promise.withResolvers()
let active = 0
let peak = 0
context.mockFetch = async (path, init) => {
  assert.equal(init.cache, 'no-store')
  const query = new URL(path, 'http://localhost').searchParams
  const turn = Number(query.get('turn'))
  requests.push({ path, signal: init.signal })
  peak = Math.max(peak, ++active)
  await gate.promise
  active--
  return Response.json({ ok: true, found: true, hostLocalRecallOnly: turn === 1 ? true : undefined, injection: {
    turn, delivery: turn === 4 ? { accepted: 1, rejected: 1, unknown: 0 } :
      turn === 5 ? { accepted: 0, rejected: 0, unknown: 1 } :
      turn === 6 ? { accepted: 0, rejected: 1, unknown: 0 } :
      turn === 7 ? { accepted: 1, rejected: 0, unknown: 1 } :
      turn === 8 ? { accepted: 0, rejected: -1, unknown: 1 } : undefined,
    items: [{ kind: 'fact', useStage: [undefined, 'local', 'confirmed', 'response', 'sent', 'unknown', 'denied'][turn], statement: 'receipt-' + query.get('session') + '-' + turn }],
  } })
}
vm.runInContext('ownerHttpFetch = mockFetch; setPsycheOwnerKey({})', context)
const render = (sessionId, turns) => act(async () => {
  root.render(turns.map((turn, i) => React.createElement(Chip, { key: i, sessionId, turn: { turn, status: 'closed' } })))
})
const expand = () => act(async () => {
  for (const button of document.querySelectorAll('button')) button.click()
})
try {
  await render('a', Array.from({ length: 200 }, (_, i) => i))
  assert.equal(document.querySelectorAll('button').length, 200)
  assert.equal(requests.length, 0)
  await render('a', [1, 1, 2, 3, 4, 5, 6])
  await expand()
  assert.equal(requests.length, 4)
  await act(async () => gate.resolve())
  assert.equal(requests.length, 6)
  assert.equal(peak, 4)
  assert.equal(document.body.textContent.match(/receipt-a-1/g)?.length, 2)
  assert.match(document.body.textContent, /已组装/)
  assert.equal(document.body.textContent.match(/当前宿主仅支持本地召回/g)?.length, 2)
  assert.equal(document.body.textContent.match(/用户已确认使用/g)?.length, 1)
  assert.equal(document.body.textContent.match(/模型有响应/g)?.length, 1)
  assert.match(document.body.textContent, /已交付，响应待核/)
  assert.match(document.body.textContent, /交付 1 次，拒绝 1 次，结果未知 0 次/)
  assert.match(document.body.textContent, /发送结果未知/)
  assert.match(document.body.textContent, /交付 0 次，拒绝 0 次，结果未知 1 次/)
  assert.match(document.body.textContent, /交付 0 次，拒绝 1 次，结果未知 0 次/)
  assert.equal(document.body.textContent.match(/请先核对回执/g)?.length, 1)
  assert.equal(document.body.textContent.match(/交付 \d+ 次/g)?.length, 3)
  assert.match(document.body.textContent, /已拒绝发送/)
  assert.equal(document.body.textContent.match(/仅本地组装/g)?.length, 2)
  await act(async () => vm.runInContext('clearMemoryReceipts()', context))
  assert.doesNotMatch(document.body.textContent, /receipt-/)
  assert.deepEqual(messages, [])
  await act(async () => vm.runInContext('invalidateMemoryViews()', context))
  assert.deepEqual(messages, ['invalidate'])
  await render('old', [7])
  gate = Promise.withResolvers()
  await expand()
  await render('new', [7])
  assert.ok(requests.at(-1).signal.aborted)
  await act(async () => gate.resolve())
  assert.doesNotMatch(document.body.textContent, /receipt-/)
  await expand()
  assert.match(document.body.textContent, /receipt-new-7/)
  assert.match(document.body.textContent, /交付 1 次，拒绝 0 次，结果未知 1 次/)
  assert.match(document.body.textContent, /请先核对回执/)
  await act(async () => channel.onmessage({ data: 'other' }))
  assert.match(document.body.textContent, /receipt-new-7/)
  await act(async () => channel.onmessage({ data: 'invalidate' }))
  assert.doesNotMatch(document.body.textContent, /receipt-/)
  assert.deepEqual(messages, ['invalidate'], 'remote clear never echoes')
  await render('other', [8])
  await expand()
  assert.match(document.body.textContent, /receipt-other-8/)
  assert.doesNotMatch(document.body.textContent, /拒绝 -1|请先核对回执/)
  await act(async () => channel.onmessage({ data: 'lock' }))
  assert.equal(vm.runInContext('psycheOwnerKey', context), null)
  assert.deepEqual(messages, ['invalidate'], 'remote lock never echoes')
  assert.doesNotMatch(document.body.textContent, /receipt-/)
  assert.equal(vm.runInContext('receiptTasks.size', context), 0)
  assert.equal(requests.length, 9)
  console.log('Memory receipt development PASS: 200 collapsed, 0 reads, 6 unique, peak 4, cleared on switch, revoke and lock')
} finally {
  await act(async () => root.unmount())
  dispose()
  assert.equal(channel.closed, true)
  dom.window.close()
}

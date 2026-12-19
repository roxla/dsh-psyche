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
const root = createRoot(document.getElementById('root'))
window.__ModuleLoader__ = { load(spec) { spec.factory(() => React) } }
const context = vm.createContext({ window, console, URL, AbortController, Response })
vm.runInContext(readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8'), context)

const requests = []
context.request = (path, body, signal) => {
  assert.equal(path, body.revision ? '/api/psyche/desktop-policy' : '/api/psyche/host-doctor')
  const gate = Promise.withResolvers()
  requests.push({ ...gate, body, signal })
  return gate.promise
}
vm.runInContext('postLocalAdminJson = request; setPsycheOwnerKey({})', context)
const timers = new Map()
let index = 0
window.setTimeout = (run, ms) => {
  timers.set(++index, {run, ms})
  return index
}
window.clearTimeout = id => timers.delete(id)
const expire = ms => act(async () => {
  assert.equal(timers.size, 1)
  const [[id, timer]] = timers
  assert.equal(timer.ms, ms)
  timers.delete(id)
  timer.run()
})
const render = sessionId => act(async () => {
  const view = vm.runInContext(sessionId ? 'SessionObservationRow' : 'HostDoctorSection', context)
  root.render(React.createElement(view, { sessionId }))
})
const button = () => document.querySelector('button')
const click = () => act(async () => { button().click() })
const answer = (i, value) => act(async () => requests[i].resolve({ ok: true, ...value }))
const snapshot = {session: { registered: ['CUWin 操作'], overlap: true }, desktopGuard: true}
try {
  await render('a')
  assert.equal(requests.length, 0)
  await click()
  assert.equal(requests[0].body.sessionId, 'a')
  await expire(8000)
  assert.equal(requests[0].signal.aborted, true)
  assert.match(document.body.textContent, /超时/)
  await click()
  await answer(0, snapshot)
  assert.equal(button().disabled, true)
  assert.doesNotMatch(document.body.textContent, /CUWin/)
  await answer(1, snapshot)
  assert.match(document.body.textContent, /拦截 DSH/)
  await expire(60000)
  assert.equal(requests.length, 2)
  assert.doesNotMatch(document.body.textContent, /CUWin/)
  assert.match(document.body.textContent, /过期/)
  await click()
  await render('b')
  assert.equal(requests[2].signal.aborted, true)
  await answer(2, snapshot)
  assert.doesNotMatch(document.body.textContent, /CUWin/)
  await click()
  await answer(3, { session: null })
  assert.match(document.body.textContent, /无法核对/)
  await render()
  await click()
  await answer(4, { checks: [], artifactSha256: 'current-build' })
  assert.match(document.body.textContent, /current-build/)
  await click()
  assert.doesNotMatch(document.body.textContent, /current-build/)
  await expire(8000)
  assert.equal(button().disabled, false)
  await click()
  await act(async () => vm.runInContext('setPsycheOwnerKey(null)', context))
  assert.equal(requests[6].signal.aborted, true)
  assert.equal(timers.size, 0)
  await act(async () => vm.runInContext('setPsycheOwnerKey({})', context))
  await render('policy')
  await click()
  const policy = {revision: 'first', watchOnly: false}
  await answer(7, {...snapshot, session: {...snapshot.session, policy}})
  const toggle = () => act(async () => document.querySelectorAll('button')[1].click())
  await toggle()
  assert.deepEqual({...requests[8].body}, {sessionId:'policy', revision:'first', watchOnly:true})
  await answer(8, {...snapshot, session: {...snapshot.session, policy:{revision:'second', watchOnly:true}}})
  assert.match(document.body.textContent, /仅观看已开启/)
  await toggle()
  assert.deepEqual({...requests[9].body}, {sessionId:'policy', revision:'second', watchOnly:false})
  await expire(8000)
  assert.match(document.body.textContent, /结果未知/)
  assert.equal(document.querySelectorAll('button').length, 1)
  await click()
  const reading = region => ({desktopGuard:true, session:{registered:['区域指纹'],
    policy:{revision:'sample', watchOnly:true, region}}})
  await answer(10, reading())
  const compare = () => act(async () => document.querySelectorAll('button')[2].click())
  await compare()
  assert.equal(requests[11].body.compareRegion, true)
  await answer(11, reading('changed'))
  assert.match(document.body.textContent, /同区域采样有变化/)
  await compare()
  assert.equal(requests[12].body.compareRegion, false)
  await answer(12, reading())
  assert.doesNotMatch(document.body.textContent, /同区域采样有变化/)
  await act(async () => document.querySelectorAll('button')[3].click())
  assert.equal(requests[13].body.blockObservation, true)
  await answer(13, {desktopGuard:true,session:{ registered:[],
    policy:{revision:'off', watchOnly:true, blockObservation:true}}})
  assert.match(document.body.textContent, /已关闭桌面观察和操作/)
  assert.doesNotMatch(document.body.textContent, /比较区域变化/)
  console.log('Host Doctor client PASS: timeout, retry, stale response, expiry, session and owner changes')
} finally {
  await act(async () => root.unmount())
  dom.window.close()
}

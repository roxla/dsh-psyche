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
  await answer(4, { checks: [], artifactSha256: 'current-build',
    hostRuntime: '0.3.0-rc.2', memoryTransport: { mode: 'local-only', protocol: null }, contextPressure: {
    at: new Date().toISOString(), contextWindow: 1048576, reservedOutput: 256000, availableInput: 792576,
    projectedTokens: 795409, pendingTokens: 1500, pendingTextBytes: 1500, capacity: 'insufficient',
    remainingTokens: 109727, ratio: 795409 / 792576, autoCompaction: 'disabled', compactCommand: false,
    warning: 'overflow', lastCompaction: null, measuredTokens: 793909, routeKey: 'ab3456789012',
    basis: 'estimated', toolSchemaTokens: 1040, attachmentDeltaTokens: -150,
  } })
  const budget = document.querySelector('[data-dsh-part="context-pressure"]')
  assert.match(budget.textContent, /自动压缩已关闭.*可用输入 792,576/)
  assert.match(budget.textContent, /估算依据.*宿主估算.*ab3456789012.*当前上下文 793,909.*工具定义 1,040.*换算差额 -150/)
  assert.match(budget.textContent, /超限.*保存检查点并新开会话/)
  assert.doesNotMatch(budget.textContent, /执行 \/compact|估算剩余| · 已用 /)
  assert.match(budget.textContent, /超限.*余量待重新核算/)
  assert.match(budget.textContent, /待追加文本按 1,500 字节保守估算/)
  assert.match(document.body.textContent, /current-build/)
  assert.match(document.body.textContent, /0\.3\.0-rc\.2.*仅本地召回.*未发送给模型/)
  await click()
  assert.doesNotMatch(document.body.textContent, /current-build|792,576/)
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
  await render()
  await click()
  await answer(14, { checks: [], contextPressure: {
    at: new Date().toISOString(), contextWindow: 1048576, reservedOutput: 256000, availableInput: 792576,
    projectedTokens: null, partialTokens: 900100, remainingTokens: null, ratio: null, basis: 'unknown',
    capacity: 'insufficient', autoCompaction: 'unknown', warning: 'high', lastCompaction: null,
  } })
  const mixed = document.querySelector('[data-dsh-part="context-pressure"]')
  assert.match(mixed.textContent, /可估算部分约 900,100 tokens.*总量待核实.*容量不足/)
  assert.doesNotMatch(mixed.textContent, /估算剩余| · 已用 /)
  for (const [warning, result, overflowRecovery] of [
    ['overflow', 'started'], ['overflow', 'failed'], ['failed', 'failed', true], ['failed', 'failed', false],
  ]) {
    await click()
    await answer(requests.length - 1, { checks: [], contextPressure: {
      at: new Date().toISOString(), contextWindow: 128000, reservedOutput: 4096, availableInput: 123904,
      projectedTokens: 19570, remainingTokens: null, ratio: null, capacity: 'insufficient',
      autoCompaction: 'enabled', compactCommand: true, warning,
      lastCompaction: { result, at: new Date().toISOString(), overflowRecovery },
    } })
    const alert = document.querySelector('[data-dsh-part="context-pressure"] [role="status"]').textContent
    if (warning === 'failed' && !overflowRecovery) {
      assert.match(alert, /执行 \/compact/, 'manual failure still permits an idle retry')
      continue
    }
    assert.match(alert, result === 'failed' ? /压缩失败.*拆分.*保存检查点/ : /超限.*等待.*压缩结果/)
    if (warning === 'overflow') assert.match(alert, /超限/)
    assert.doesNotMatch(alert, /执行 \/compact|估算剩余/)
  }
  console.log('Host Doctor client PASS: timeout, retry, stale response, expiry, session and owner changes')
} finally {
  await act(async () => root.unmount())
  dom.window.close()
}

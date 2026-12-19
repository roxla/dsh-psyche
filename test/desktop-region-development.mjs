import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { DesktopObservationPolicy, installDesktopControlGuard, sessionInventory } from '../dist/lib/host-doctor.js'

const agent = { session: {id: 'one'} }
const binding = {}
let live = binding
let guard
const policy = new DesktopObservationPolicy(() => live)
let definition = {name:'computer_digest'}
const tools = {
  getAll: () => [definition, {name:'watch_together'}],
  guard: check => { guard = check; return () => { guard = undefined } },
}
const stop = installDesktopControlGuard(tools, () => {}, policy)
const read = change => sessionInventory('one', {
  agent: () => agent, session: () => agent.session, desktopBinding: () => binding, tools, policy,
}, change)
let owner = new AbortController()
const toggle = (compareRegion, watchOnly = true) => read({
  revision: read().policy.revision, current: () => true, watchOnly, compareRegion, ownerSignal: owner.signal,
})
const begin = (changes = {}) => {
  const call = {name: 'computer_digest', agent, definition, token: Symbol(),
    arguments: {x:-5, y:22, w:90, h:61}, ...changes}
  assert.equal(guard(call), undefined)
  return call
}
const finish = (call, digest = '0123456789abcdef', changes = {}) => {
  policy.observe(call, {isError:false, value:{digest, x:-5, y:22, width:90, height:61, maxSide:320, ...changes}})
  return read().policy.region
}
assert.deepEqual(read().registered, ['Vision Control 观察','区域指纹','同步陪看'])
assert.equal(toggle(true), null)
assert.equal(toggle(false).policy.watchOnly, true)
const old = begin()
assert.equal(toggle(true).policy.region, 'waiting')
assert.equal(finish(old), 'waiting')
assert.equal(finish(begin()), 'initial')
assert.equal(finish(begin()), 'stable')
const firstSession = agent.session
const otherSession = { id: 'one' }
agent.session = otherSession
toggle(false)
agent.session = firstSession
toggle(true)
assert.equal(finish(begin()), 'initial')
const pendingInFirst = begin()
agent.session = otherSession
assert.equal(read().policy.region, undefined)
assert.equal(finish(pendingInFirst), undefined)
agent.session = firstSession
assert.equal(read().policy.region, undefined)
toggle(true)
assert.equal(finish(begin()), 'initial')
const late = begin()
assert.equal(finish(begin(), 'abcdef9876543210'), 'changed')
assert.equal(finish(late), 'changed')
assert.equal(finish(begin({agent:{session:{id:'one'}}})), 'changed')
assert.equal(finish(begin({definition:{}})), undefined)
toggle(true)
definition = {name:'computer_digest'}
assert.equal(read().policy.region, undefined)
toggle(true)
assert.equal(finish(begin(), undefined, {x:30}), 'unavailable')
assert.equal(finish(begin(), 'sensitive'), 'unavailable')
assert.equal(finish(begin()), 'initial')
assert.equal(finish(begin({arguments:{x:3,y:22,w:90,h:61}}), undefined, {x:3}), 'initial')
assert.equal(finish(begin(), undefined, {maxSide:64}), 'unavailable')
assert.equal(finish(begin()), 'initial')
assert.doesNotMatch(JSON.stringify(read()), /0123456789abcdef|sensitive|width|height/)
policy.observe(begin(), {isError:true})
assert.equal(read().policy.region, 'unavailable')
const pending = begin()
owner.abort()
assert.equal(finish(pending), undefined)
assert.equal(toggle(true), null)
owner = new AbortController()
toggle(true)
const switched = begin()
live = {}
assert.equal(finish(switched), undefined)
live = binding
toggle(true)
const stopped = begin()
toggle(false, false)
assert.equal(finish(stopped), undefined)
toggle(false)
const clock = mock.method(performance, 'now', () => 0)
try {
  toggle(true)
  const expired = begin()
  clock.mock.mockImplementation(() => 59_000)
  assert.equal(read().policy.remainingMs, 1000)
  clock.mock.mockImplementation(() => 60_001)
  assert.equal(finish(expired), undefined)
} finally {
  clock.mock.restore()
}
toggle(true)
const block = (blockObservation, watchOnly = true) => read({
  revision: read().policy.revision, current: () => true, watchOnly, blockObservation,
})
const last = begin()
assert.equal(block(true,false), null)
assert.equal(block(true).policy.blockObservation, true)
assert.equal(finish(last), undefined)
assert.equal(toggle(true), null)
for (const name of ['computer_screenshot','computer_windows','computer_digest','computer_watch','browser_state',
  'realtime_snapshot','mcp__wincu__windows_computer_use_ocr','mcp__wincu__windows_computer_use_screenshot']) {
  assert.match(guard({name, agent}), /已关闭/)
  assert.equal(guard({name, agent:{session:{}}}), undefined)
}
for (const name of ['computer_stop','realtime_stop','psyche_recall']) assert.equal(guard({name,agent}),undefined)
assert.equal(block(false).policy.watchOnly, true)
assert.equal(guard({name:'computer_screenshot',agent}), undefined)
assert.match(guard({name:'computer_click',agent}), /仅观看/)
toggle(true)
policy.release(agent)
assert.equal(read().policy.region, undefined)
const started = Promise.withResolvers()
const done = Promise.withResolvers()
const desktop = {agent,name:'computer_screenshot',signal:new AbortController().signal}
const original = desktop.signal
const capture = policy.dispatch(desktop, async () => {
  started.resolve()
  await done.promise
  return 'finished'
})
await started.promise
const video = {agent,name:'watch_together'}
const success = async () => 'ok'
await assert.rejects(policy.dispatch(video,success), /另一种画面来源/)
assert.equal(await policy.dispatch({...video,agent:{session:{}}}, success),'ok')
assert.equal(await policy.dispatch({agent,name:'computer_stop'}, success),'ok')
block(true)
assert.equal(desktop.signal.aborted,true)
assert.equal(original.aborted,false)
await assert.rejects(policy.dispatch(video,success), /另一种画面来源/)
done.resolve()
await assert.rejects(capture, /观察已结束/)
const cancelled = (call, run) => assert.rejects(policy.dispatch(call, run), /观察已结束/)
await cancelled({ ...video, signal: AbortSignal.abort() }, () => assert.fail('cancelled before dispatch'))
assert.equal(desktop.signal,original)
await assert.rejects(policy.dispatch(desktop,success), /关闭桌面观察/)
block(false)
await cancelled(video,async () => {
  await assert.rejects(policy.dispatch(desktop,success), /另一种画面来源/)
  block(true)
  assert.equal(video.signal.aborted,false)
  policy.endSession(agent.session)
  assert.equal(video.signal.aborted,true)
})
const stopBatch = stopRevision => read({revision:read().policy.revision, watchOnly:false,
  current:() => true, stopRevision})
let oldRevision
await policy.dispatch(video,async () => {
  const {activity} = read().policy
  assert.equal(activity.total,1)
  assert.equal(activity.source,'video')
  assert.equal(activity.stopping,0)
  oldRevision = activity.revision
})
await cancelled(desktop,async () => {
  assert.equal(stopBatch(oldRevision),null)
  assert.equal(desktop.signal.aborted,false)
  const {activity} = read().policy
  assert.equal(activity.source,'screen')
  assert.equal(stopBatch(activity.revision).policy.activity.stopping,1)
  assert.equal(desktop.signal.aborted,true)
  assert.equal(stopBatch(activity.revision),null)
})
assert.equal(read().policy.activity,undefined)
toggle(false)
toggle(true)
const observing = {...desktop,definition}
await cancelled(observing, async () => {
  policy.refreshSources(tools)
  assert.equal(observing.signal.aborted, false)
  assert.equal(read().policy.region, 'waiting')
  definition = {name:'computer_digest'}
  policy.refreshSources(tools)
  assert.equal(observing.signal.aborted, true)
  assert.equal(read().policy.region, undefined)
})
await cancelled(observing, async () => {
  agent.session = otherSession
  read()
  assert.equal(observing.signal.aborted, true)
  await policy.dispatch(video, async () => {
    policy.endSession(firstSession)
    assert.equal(video.signal.aborted, false)
  })
})
const broken = {...desktop,definition}
await cancelled(broken, async () => {
  policy.refreshSources({getAll(){throw Error('unloaded')}})
  assert.equal(broken.signal.aborted, true)
})
await assert.rejects(policy.dispatch(desktop, async () => {throw Error('fixture')}), /fixture/)
assert.equal(await policy.dispatch(video,success),'ok')
stop()
policy.dispose()
console.log('Desktop region: binding, expiry, dispatch, failed, stale, region, source and revocation passed')

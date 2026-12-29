import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate as flush } from 'node:timers/promises'
import vm from 'node:vm'

// Drive the packaged client with a transport that ignores AbortSignal.
const requests = []
const timers = new Map()
let now = 0
const page = vm.createContext({
  AbortController, URL, console, __ModuleLoader__: { load() {} },
  Date: class extends Date { static now() { return now } },
  setTimeout(fn, delay) { timers.set(fn, now + delay); return fn },
  clearTimeout(fn) { timers.delete(fn) },
  send(path, init) {
    assert.equal(init.cache, 'no-store')
    const turn = Number(new URL(path, 'http://localhost').searchParams.get('turn'))
    const gate = Promise.withResolvers()
    requests.push({ turn, signal: init.signal, answer(statement) {
      gate.resolve(Response.json({ ok: true, found: true, injection: { turn, items: [{ statement }] } }))
    } })
    return gate.promise
  },
})
vm.runInContext(readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8'), page)
const { watch, lock, unlock } = vm.runInContext(`
  ownerHttpFetch = send
  setPsycheOwnerKey({})
  ;({ watch: (turn, read) => observeReceipt('same', turn, ownerRevision, read),
      lock: () => setPsycheOwnerKey(null), unlock: () => setPsycheOwnerKey({}) })
`, page)
const seen = []
const read = result => seen.push(result.items?.[0].statement ?? result.state)
const observe = turn => watch(turn, result => read(result))
const first = [1, 2, 3, 4].map(observe)
observe(99) // Must not be dispatched on the same tick as its own deadline.
now = 1000
observe(5)
assert.equal(requests.length, 4)
now = 20000
for (const [fn, deadline] of [...timers]) {
  if (deadline <= now && timers.delete(fn)) fn()
  await flush()
}
assert.deepEqual(seen, Array(5).fill('expired'))
assert.ok(requests.slice(0, 4).every(r => r.signal.aborted))
assert.equal(requests.length, 5, 'never dispatch an expired queued read')
assert.equal(requests.at(-1).turn, 5, 'timeout must release capacity even if the transport never settles')
first.forEach(stop => stop())
const stop = observe(1)
const other = observe(1)
for (const turn of [2, 3, 4]) observe(turn)
assert.equal(requests.length, 8, 'same turn shares one read, fifth stays queued')
requests.slice(0, 4).forEach(r => r.answer('stale'))
await flush()
assert.equal(requests.length, 8, 'late completions cannot free a second slot')
assert.ok(!seen.includes('stale'))
stop()
assert.equal(requests[5].signal.aborted, false)
other()
await flush()
assert.equal(requests.length, 9)
assert.equal(requests[5].signal.aborted, true)
observe(6)
lock()
await flush()
assert.equal(requests.length, 9, 'lock cannot dispatch queued reads')
assert.ok(requests.every(r => r.signal.aborted))
unlock()
for (const turn of [1, 2, 3, 4, 5]) observe(turn)
assert.equal(requests.length, 13)
requests.slice(4, 9).forEach(r => r.answer('revoked'))
await flush()
assert.equal(requests.length, 13)
assert.ok(!seen.includes('revoked'))
requests[9].answer('fresh')
await flush()
assert.equal(seen.at(-1), 'fresh')
assert.equal(requests.length, 14)
lock()
assert.equal(timers.size, 0)
console.log('Receipt queue PASS: timeout, stalled fetch, shared collapse, late completion, lock and re-open')

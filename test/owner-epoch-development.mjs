import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { AdminTokenHolder } from '../dist/lib/qq-admin-auth.js'

const original = globalThis.performance
let now = 1_000
globalThis.performance = { now: () => now }
const keys = generateKeyPairSync('ed25519')
const pin = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
const auth = new OwnerHttpAuthority(new EcosystemOwner(pin), new AdminTokenHolder())
const code = readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8')
const panel = '/api/psyche/panel'
let sessions = 0
let reads = 0
auth.register({ kind: 'exact', path: panel, handler(_request, response) {
  reads++
  response.end('{}')
} })
const gateway = auth.gateway()
async function transport(url, init = {}) {
  if (url.endsWith('/admin/session')) sessions++
  const response = { statusCode: 200, end(json) { this.body = JSON.parse(json) } }
  await gateway.handler({ url, headers: { host: '127.0.0.1', ...init.headers },
    method: init.method ?? 'GET', body: init.body && JSON.parse(init.body) }, response)
  return Response.json(response.body, { status: response.statusCode })
}
// Each VM represents a separate page. No BroadcastChannel is available.
function page(clock = {}) {
  const context = vm.createContext({ URL, TextEncoder, atob, btoa, crypto,
    Date: class extends Date { static now() { return now } },
    window: { AbortController, AbortSignal, fetch: transport, setTimeout, clearTimeout, ...clock } })
  vm.runInContext(code, context)
  const call = vm.runInContext('ownerHttpFetch', context)
  const install = vm.runInContext('setPsycheOwnerKey', context)
  return {
    read: (signal, send = transport) => call(panel, { signal }, send),
    readPanel: () => call(panel),
    changeTransport: send => { context.window.fetch = send },
    readAction: () => call(panel, {}, context.window.fetch),
    lock: vm.runInContext('lockOwnerPanel', context),
    reason: () => vm.runInContext('ownerLockReason', context),
    cleared: () => vm.runInContext('psycheOwnerKey === null && !ownerSessions.size', context),
    async verify() {
      const key = await crypto.subtle.importKey('pkcs8', keys.privateKey.export({ type: 'pkcs8', format: 'der' }),
        'Ed25519', false, ['sign'])
      install(key)
    },
  }
}
try {
  const a = page()
  const b = page()
  assert.equal((await a.read()).status, 403)
  await a.verify()
  await b.verify()
  // One page can mount several panels simultaneously. A departing caller
  // must not cancel its peers' renewal or consume a protected request.
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  const blocked = async (url, options) => {
    if (url.endsWith('/admin/session')) {
      paused.resolve()
      await release.promise
    }
    return transport(url, options)
  }
  const controller = new AbortController()
  const gone = a.read(controller.signal, blocked)
  const others = Array.from({ length: 5 }, () => a.read(undefined, blocked))
  await paused.promise
  controller.abort()
  release.resolve()
  await assert.rejects(gone)
  assert.ok((await Promise.all(others)).every(reply => reply.status === 200))
  assert.deepEqual({ sessions, reads }, { sessions: 1, reads: 5 })
  assert.equal((await a.read()).status, 200)
  assert.equal((await b.read()).status, 200)
  // Even a transport that ignores abort and stalls after response headers
  // must not pin the next panel refresh to a dead shared renewal.
  const timers = new Map()
  const slowPage = page({
    setTimeout(fn, ms) { timers.set(fn, ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  })
  await slowPage.verify()
  const started = Promise.withResolvers()
  const delayed = Promise.withResolvers()
  let attempts = 0
  const slowSend = async (url, options) => {
    if (url.endsWith('/admin/session') && ++attempts === 1) {
      return { ok: true, status: 200, json() { started.resolve(options.signal); return delayed.promise } }
    }
    return transport(url, options)
  }
  const waiting = Promise.allSettled([slowPage.read(undefined, slowSend), slowPage.read(undefined, slowSend)])
  const pendingSignal = await started.promise
  assert.equal(timers.size, 1, 'one deadline for shared renewal')
  const [[expire, ms]] = timers
  assert.ok(ms > 0 && ms <= 15000)
  const priorReads = reads
  expire()
  for (const result of await waiting) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.message, 'E_OWNER_RENEWAL_TIMEOUT')
  }
  assert.ok(pendingSignal.aborted)
  assert.equal(reads, priorReads)
  assert.equal(timers.size, 0)
  assert.equal((await slowPage.read(undefined, slowSend)).status, 200)
  delayed.resolve({ token: 'obsolete', scope: 'owner', expiresInMs: 30000 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await slowPage.read(undefined, slowSend)).status, 200)
  assert.equal(attempts, 2, 'late result cannot displace the freshly renewed session')
  assert.equal(reads, priorReads + 2, 'only explicit new reads are delivered')
  assert.equal(timers.size, 0)
  const c = page()
  await c.verify()
  const hold = Promise.withResolvers()
  const ready = Promise.withResolvers()
  const late = c.read(undefined, async (url, options) => {
    const result = await transport(url, options)
    if (url.endsWith('/admin/session')) {
      ready.resolve()
      await hold.promise
    }
    return result
  })
  await ready.promise
  await c.verify()
  const replacement = await c.read()
  assert.equal(replacement.status, 200)
  const seen = { sessions, reads }
  hold.resolve()
  await assert.rejects(late, /E_OWNER_KEY_CHANGED/)
  assert.deepEqual({ sessions, reads }, seen)
  assert.equal((await c.read()).status, 200)
  assert.equal(sessions, seen.sessions)
  // Sidebar calls the default browser transport; message actions pass the
  // same window.fetch explicitly. Both must share only the renewal.
  const mixed = page()
  await mixed.verify()
  const beforeMixed = { sessions, reads }
  const results = await Promise.all([mixed.readPanel(), mixed.readAction(), mixed.readPanel(), mixed.readAction()])
  assert.ok(results.every(reply => reply.status === 200))
  assert.equal(sessions - beforeMixed.sessions, 1, 'one verified page should request one Owner session')
  assert.equal(reads - beforeMixed.reads, 4, 'each action is still signed and handled separately')
  const swap = page()
  await swap.verify()
  const replacementFetch = (url, options) => transport(url, options)
  swap.changeTransport(async (url, options) => {
    const result = await transport(url, options)
    if (url.endsWith('/owner/challenge')) swap.changeTransport(replacementFetch)
    return result
  })
  const swaps = { sessions, reads }
  await assert.rejects(swap.readPanel(), /E_OWNER_KEY_CHANGED/)
  assert.deepEqual({ sessions, reads }, swaps, 'a transport change during signing cannot redirect a request')
  assert.equal((await swap.readPanel()).status, 200)
  assert.equal(sessions, swaps.sessions + 1)
  const independent = page()
  await independent.verify()
  const sendA = (url, options) => transport(url, options)
  const sendB = (url, options) => transport(url, options)
  const count = sessions
  const interleaved = await Promise.all([sendA, sendB, sendA].map(send => independent.read(undefined, send)))
  assert.ok(interleaved.every(reply => reply.status === 200))
  assert.equal(sessions - count, 2, 'parallel transports do not displace each other or merge identities')
  // A different host transport must perform its own renewal even when the
  // panel already has a token. Signed business requests stay on that route.
  const isolated = page()
  await isolated.verify()
  const firstCount = sessions
  assert.equal((await isolated.read(undefined, sendA)).status, 200)
  assert.equal((await isolated.read(undefined, sendB)).status, 200)
  assert.equal((await isolated.read(undefined, sendA)).status, 200)
  assert.equal(sessions - firstCount, 2, 'sequential transports must not share a cached session')

  // A restarted host can retain the very same public key. Its new challenge
  // must retire all cached authorities before any business call is sent.
  const restarted = new OwnerHttpAuthority(new EcosystemOwner(pin), new AdminTokenHolder())
  const newGateway = restarted.gateway()
  let forwarded = 0
  const afterRestart = async (url, init) => {
    if (!url.endsWith('/owner/challenge')) forwarded++
    const response = { statusCode: 200, end(json) { this.body = JSON.parse(json) } }
    await newGateway.handler({ url, method: init.method, headers: { host: '127.0.0.1', ...init.headers },
      body: init.body && JSON.parse(init.body) }, response)
    return Response.json(response.body, { status: response.statusCode })
  }
  await assert.rejects(isolated.read(undefined, afterRestart), /E_OWNER_EPOCH_CHANGED/)
  assert.equal(forwarded, 0)
  assert.ok(isolated.cleared())
  restarted.close()

  assert.equal(isolated.reason(), 'changed')
  const otherPage = page()
  assert.equal((await otherPage.readAction()).status, 403)
  const old = auth.currentToken('owner')
  assert.ok(old)
  now += 600_001
  assert.equal(auth.currentToken('owner'), null)
  const renewals = sessions
  assert.ok((await Promise.all([b.read(), b.read(), b.read()])).every(reply => reply.status === 200))
  assert.equal(sessions - renewals, 1)
  assert.notEqual(auth.currentToken('owner'), old)
  assert.equal((await a.read()).status, 200)
  await a.lock()
  assert.ok(a.cleared())
  assert.equal(auth.currentToken('owner'), null)
  const before = { sessions, reads }
  await assert.rejects(b.read(), /E_OWNER_EPOCH_CHANGED/)
  assert.ok(b.cleared())
  assert.deepEqual({ sessions, reads }, before)
  assert.equal((await page().read()).status, 403)
  await b.verify()
  assert.equal((await b.read()).status, 200)
  auth.rotate()
  now += 600_001
  await assert.rejects(b.read(), /E_OWNER_EPOCH_CHANGED/)
  assert.ok(b.cleared())
  assert.equal(auth.currentToken('owner'), null)
  console.log('Owner epochs passed: coalesced renewal, cancelled waiter, strict refresh, two pages, TTL renewal, missed lock and rotation')
} finally {
  auth.close()
  globalThis.performance = original
}

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { authenticatedOwner, OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { AdminTokenHolder } from '../dist/lib/qq-admin-auth.js'
import { createOwnerHttpClient, ownerRequestProof } from '../tools/lib/owner-http-client.mjs'

const actualClock = globalThis.performance
let now = 1_000
globalThis.performance = { now: () => now }
try {
  const keys = generateKeyPairSync('ed25519')
  const owner = new EcosystemOwner(keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'))
  const auth = new OwnerHttpAuthority(owner, new AdminTokenHolder())
  let handled = 0
  const target = '/api/psyche/prefs'
  auth.register({ kind: 'exact', path: target, handler(_request, response) {
    handled++
    response.end('{}')
  } })
  const gateway = auth.gateway()
  const send = async (url, method, body, extra) => {
    const headers = new Map()
    const response = { statusCode: 200, setHeader(name, value) { headers.set(name.toLowerCase(), value) },
      end(value) { this.body = JSON.parse(value) } }
    await gateway.handler({ url, method, body, headers: { host: '127.0.0.1', ...extra } }, response)
    return { status: response.statusCode, body: response.body, headers }
  }
  const client = createOwnerHttpClient(keys.privateKey, send)
  const token = await client.session()
  const request = { method: 'POST', target, scope: 'owner:write', body: {} }
  const signed = (challenge = owner.challenge()) => ownerRequestProof(keys.privateKey, challenge, request)
  const call = proof => send(target, 'POST', {}, { 'content-type': 'application/json', 'x-psyche-owner-proof': proof, 'x-psyche-admin': token })
  const first = signed({ ...owner.challenge(), deadline: 3_000 })
  assert.equal((await call(first)).status, 200)
  for (let count = 0; count < 254; count++) assert.equal((await call(signed())).status, 200)
  const refused = signed()
  const busy = await call(refused)
  assert.equal(busy.status, 429)
  assert.equal(busy.body.error.code, 'E_OWNER_BUSY')
  assert.equal(busy.headers.get('retry-after'), '2')
  assert.equal(handled, 255)
  assert.equal((await call(first)).body.error.code, 'E_OWNER_PROOF_REJECTED')
  assert.equal(auth.currentToken('owner'), token)
  now = 3_001
  assert.equal((await call(refused)).status, 200)
  assert.equal((await call(refused)).body.error.code, 'E_OWNER_PROOF_REJECTED')
  assert.equal(handled, 256)

  let browserNow = 1_000
  let handshakes = 0
  let calls = 0
  const context = vm.createContext({
    URL, TextEncoder, btoa, crypto: globalThis.crypto,
    Date: class extends Date { static now() { return browserNow } },
  })
  vm.runInContext(readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8'), context)
  const fetch = vm.runInContext('ownerHttpFetch', context)
  const installKey = vm.runInContext('setPsycheOwnerKey', context)
  installKey(await crypto.subtle.importKey('pkcs8', keys.privateKey.export({ type: 'pkcs8', format: 'der' }), 'Ed25519', false, ['sign']))
  const browserSend = async (path, options) => {
    if (path.endsWith('/owner/challenge')) return Response.json(owner.challenge())
    if (path.endsWith('/admin/session')) {
      handshakes++
      return Response.json({ token, scope: 'owner', expiresInMs: 599_000 })
    }
    assert.equal(path, target)
    assert.equal(options.headers['x-psyche-admin'], token)
    calls++
    return calls === 1
      ? Response.json({ error: { code: 'E_OWNER_BUSY' } }, { status: 429, headers: { 'Retry-After': '45' } })
      : Response.json({ ok: true })
  }
  const write = () => fetch(target, { method: 'POST', body: '{}' }, browserSend)
  assert.equal((await write()).status, 429)
  await assert.rejects(write(), /E_OWNER_BUSY/)
  assert.equal(calls, 1)
  browserNow += 45_000
  assert.equal((await write()).status, 200)
  assert.equal(handshakes, 1)
  assert.equal(calls, 2)
  // A failed durable cancellation must not keep the previous browser
  // generation alive, skip other revocations, or publish a late result.
  now += 60_001
  const bootstrap = await client.session('bootstrap')
  assert.ok(bootstrap && await client.session() === token)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  auth.register({ kind: 'exact', path: '/api/psyche/panel', async handler(request, response) {
    entered.resolve(authenticatedOwner(request))
    await resume.promise
    response.end('{"late":true}')
  } })
  const pending = client.call('/api/psyche/panel', { token })
  const active = await entered.promise
  const oldProof = signed()
  const revoked = []
  const removeFailure = auth.onLogout(() => { throw new Error('durable cancellation unavailable') })
  auth.onLogout(id => revoked.push(id))
  const lock = current => client.call('/api/psyche/owner/logout', { method: 'POST', body: {}, token: current })
  const failed = await lock(token)
  resume.resolve()
  const late = await pending
  assert.equal(failed.status, 503)
  assert.equal(failed.body.error.code, 'E_OWNER_LOGOUT_UNAVAILABLE')
  assert.equal(late.status, 403, 'in-flight result must expire even on partial logout')
  assert.equal(late.body.error.code, 'E_OWNER_RESULT_EXPIRED')
  assert.ok(active.signal.aborted && !active.isCurrent())
  assert.deepEqual(revoked, [owner.principalId])
  assert.ok(auth.currentToken('owner') === null && auth.currentToken('bootstrap') === null)
  assert.equal((await call(signed())).status, 403)
  const fresh = await client.session()
  assert.ok(fresh !== token && (await client.session('bootstrap')) !== bootstrap)
  const stale = await send(target, 'POST', {}, { 'content-type': 'application/json',
    'x-psyche-owner-proof': oldProof, 'x-psyche-admin': fresh })
  assert.equal(stale.body.error.code, 'E_OWNER_PROOF_REJECTED')
  assert.equal(handled, 256)
  removeFailure()
  assert.equal((await lock(fresh)).status, 200)
  assert.deepEqual(revoked, [owner.principalId, owner.principalId])
  auth.close()
  console.log('Owner partial logout PASS: pending result, both sessions, proof rotation and authenticated retry')
  console.log('Owner capacity development PASS: authenticated backpressure, nonce expiry, replay guard and retained session')
} finally {
  globalThis.performance = actualClock
}

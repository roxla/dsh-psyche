import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ecosystemRoute } from '../dist/lib/ecosystem-http.js'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { AdminTokenHolder } from '../dist/lib/qq-admin-auth.js'
import { createOwnerHttpClient } from '../tools/lib/owner-http-client.mjs'

const keys = generateKeyPairSync('ed25519')
const owner = new EcosystemOwner(keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'))
const auth = new OwnerHttpAuthority(owner, new AdminTokenHolder())
const gateway = auth.gateway()
let peer
const client = createOwnerHttpClient(keys.privateKey, async (url, method, body, headers) => {
  const response = { statusCode: 200, end(value) { this.body = JSON.parse(value) } }
  await gateway.handler({ url, method, body, headers: { host: '127.0.0.1', ...headers } }, response, peer)
  return { status: response.statusCode, body: response.body }
})
const dir = mkdtempSync(join(tmpdir(), 'psyche-route-'))
const file = join(dir, 'state')
try {
  writeFileSync(file, 'before')
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let calls = 0
  const signals = []
  const route = ecosystemRoute({ runtime: {}, guard: () => true, current: () => true, owner,
    persona: {
      async reset(signal) {
        signals.push(signal)
        entered.resolve()
        await resume.promise
        if (signal.aborted) return false
        writeFileSync(file, 'after')
        calls++
        return true
      },
    },
  })
  let token = await client.session()
  const reset = () => client.call(route.path, { method: 'POST', body: { action: 'persona-reset' }, token })
  const dispose = auth.register(route)
  const pending = reset()
  await entered.promise
  dispose()
  const replace = auth.register(route)
  dispose()
  resume.resolve()
  assert.equal((await pending).body.error.code, 'E_OWNER_RESULT_EXPIRED')
  assert.equal(calls, 0)
  assert.equal(readFileSync(file, 'utf8'), 'before')
  assert.equal(signals[0].aborted, true)
  assert.equal((await reset()).status, 200)
  assert.equal((await reset()).status, 200)
  assert.equal(signals[1], signals[2])
  assert.equal(calls, 2)
  assert.equal(readFileSync(file, 'utf8'), 'after')
  auth.rotate()
  assert.equal(signals[1].aborted, true)
  token = await client.session()
  assert.equal((await reset()).status, 200)
  assert.equal(signals[3].aborted, false)
  const desktop = new AbortController()
  peer = { principal: { kind: 'owner' }, signal: desktop.signal }
  assert.equal((await reset()).status, 200)
  assert.equal((await reset()).status, 200)
  assert.equal(signals[4], signals[5])
  assert.notEqual(signals[3], signals[4])
  const other = new AbortController()
  peer = { principal: { kind: 'owner' }, signal: other.signal }
  assert.equal((await reset()).status, 200)
  assert.notEqual(signals[4], signals[6])
  desktop.abort()
  assert.equal(signals[4].aborted, true)
  assert.equal(signals[6].aborted, false)
  const removeRead = auth.register({ kind: 'exact', path: '/api/psyche/injection', handler() { assert.fail('unsigned read') } })
  const unsigned = { end(value) { this.body = JSON.parse(value) } }
  await gateway.handler({ url: '/api/psyche/injection', method: 'GET' }, unsigned, peer)
  assert.equal(unsigned.statusCode, 403)
  assert.equal(unsigned.body.error.code, 'E_OWNER_PROOF_REQUIRED')
  removeRead()
  other.abort()
  assert.equal(signals[6].aborted, true)
  await assert.rejects(reset(), /Owner challenge returned HTTP 403/)
  peer = undefined
  replace()
  assert.equal(signals[3].aborted, true)
  assert.equal((await reset()).body.error.code, 'E_OWNER_ROUTE')
  assert.equal(calls, 6)
  console.log('Owner gateway route lifetime PASS: detached, replaced, rotated and disposed')
} finally {
  auth.close()
  rmSync(dir, { recursive: true, force: true })
}

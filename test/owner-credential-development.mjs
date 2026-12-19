import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { sendJson } from '../dist/lib/bootstrap-http.js'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { AdminTokenHolder } from '../dist/lib/qq-admin-auth.js'

let expireLogout
const window = {
  AbortController, AbortSignal,
  setTimeout(fn, ms) { assert.equal(ms, 8000); expireLogout = fn },
  clearTimeout() {},
}
const context = vm.createContext({ URL, TextEncoder, atob, btoa, crypto, window })
vm.runInContext(readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8'), context)
const create = vm.runInContext('createEncryptedOwnerCredential', context)
const unlock = vm.runInContext('readPsycheOwnerKey', context)
const installKey = vm.runInContext('setPsycheOwnerKey', context)
const signedFetch = vm.runInContext('ownerHttpFetch', context)
const password = '长口令 · unique Owner words'
const sourceFile = bundle => new File([JSON.stringify(bundle)], 'fixture.psyche-owner')

await assert.rejects(create('weak'), /E_OWNER_PASSPHRASE/)
const [first, second] = await Promise.all([create(password), create(password)])
assert.equal(first.format, 'psyche-owner-key/v1')
assert.notEqual(first.publicKey, second.publicKey)
assert.notEqual(first.iv, second.iv)
assert.notEqual(first.salt, second.salt)
assert.equal(JSON.stringify(first).includes(password), false)
assert.equal(JSON.stringify(first).includes('PRIVATE KEY'), false)
const patch = vm.runInContext('ownerPublicPatch', context)(first.publicKey)
assert.equal(patch, '- id: dsh-psyche\n  config:\n    ownerPublicKey: "' + first.publicKey + '"\n')
assert.throws(() => vm.runInContext('ownerPublicPatch', context)(first.publicKey + '\n- id: other'))
const signer = await unlock(sourceFile(first), password)
assert.equal(signer.extractable, false)
await assert.rejects(crypto.subtle.exportKey('pkcs8', signer), { name: 'InvalidAccessError' })
await assert.rejects(unlock(sourceFile(first), password + '!'))
await assert.rejects(unlock(sourceFile({ ...first, format: 'psyche-owner-key/v2' }), password), /E_OWNER_KEY_FORMAT/)
await assert.rejects(unlock(sourceFile({ ...first, publicKey: second.publicKey }), password))
await assert.rejects(unlock(sourceFile({ ...first, ciphertext: second.ciphertext }), password))
await assert.rejects(unlock(new File([' '.repeat(2049)], 'oversized.psyche-owner'), password), /E_OWNER_KEY_FORMAT/)
const legacy = generateKeyPairSync('ed25519')
const legacyFile = new File([legacy.privateKey.export({ type: 'pkcs8', format: 'pem' })], 'prefix.pem')
assert.equal((await unlock(legacyFile, '')).extractable, false)

let active
const mount = publicKey => {
  active?.close()
  active = new OwnerHttpAuthority(new EcosystemOwner(publicKey), new AdminTokenHolder())
  active.register({ kind: 'exact', path: '/api/psyche/ecosystem', handler(_request, response) {
    sendJson(response, 200, { ok: true })
  } })
  active.register({ kind: 'exact', path: '/api/psyche/panel', handler(_request, response) {
    sendJson(response, 200, { ok: true })
  } })
}
const transport = async (path, options) => {
  const response = { statusCode: 200, end(value) { this.body = JSON.parse(value) } }
  await active.gateway().handler({ url: path, method: options.method ?? 'GET',
    body: typeof options.body === 'string' ? JSON.parse(options.body) : null,
    headers: { host: '127.0.0.1', ...options.headers } }, response)
  return Response.json(response.body, { status: response.statusCode })
}
try {
  const panel = () => signedFetch('/api/psyche/panel', {}, transport)
  mount('')
  assert.equal((await panel()).status, 403)
  installKey(signer)
  await assert.rejects(panel(), /E_OWNER_KEY_REQUIRED/)
  mount(first.publicKey)
  assert.equal((await panel()).status, 200)
  let cleared = 0
  const subscribers = vm.runInContext('memoryAccessSubscribers', context)
  const onChange = () => cleared++
  subscribers.add(onChange)
  const ecosystem = action => signedFetch('/api/psyche/ecosystem', {
    method: 'POST', body: JSON.stringify({ action }),
  }, transport)
  for (const action of ['recent-recall-use', 'memory-priorities', 'source-history']) {
    assert.equal((await ecosystem(action)).status, 200)
    assert.equal(cleared, 0)
  }
  for (const action of ['source-withdraw', 'share-memory', 'share-project', 'set-recall-use']) {
    const previous = cleared
    assert.equal((await ecosystem(action)).status, 200)
    assert.equal(cleared, previous + 1, action)
  }
  subscribers.delete(onChange)
  const oldSession = active.currentToken('owner')
  assert.equal(typeof oldSession, 'string')
  assert.equal((await signedFetch('/api/psyche/owner/logout', { method: 'POST', body: '{}' }, transport)).status, 200)
  assert.equal(active.currentToken('owner'), null)
  installKey(null)
  assert.equal((await panel()).status, 403)
  installKey(signer)
  mount(second.publicKey)
  await assert.rejects(panel(), /E_OWNER_PROOF_REJECTED/)
  installKey(await unlock(sourceFile(second), password))
  assert.equal((await panel()).status, 200)
  assert.notEqual(active.currentToken('owner'), oldSession)
  const lock = vm.runInContext('lockOwnerPanel', context)
  const lockState = () => vm.runInContext('ownerLockReason', context)
  window.fetch = async () => { throw new Error('offline') }
  await lock()
  assert.equal(lockState(), 'unconfirmed')
  assert.equal(vm.runInContext('psycheOwnerKey', context), null)
  installKey(await unlock(sourceFile(second), password))
  const slow = Promise.withResolvers()
  window.fetch = () => slow.promise
  const notices = []
  window.BroadcastChannel = class {
    postMessage(value) { notices.push(value) }
    close() {}
  }
  const disposeChannel = vm.runInContext('subscribeMemoryChanges()', context)
  const started = Promise.withResolvers()
  const caller = new AbortController()
  const stale = signedFetch('/api/psyche/panel', { signal: caller.signal }, async (path, options) => {
    if (path !== '/api/psyche/panel') return transport(path, options)
    started.resolve(options.signal)
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('retired'))))
  })
  const inFlight = await started.promise
  const pending = lock()
  assert.deepEqual(notices, ['lock'])
  assert.equal(inFlight.aborted, true)
  assert.equal(caller.signal.aborted, false)
  await assert.rejects(stale, /retired/)
  disposeChannel()
  assert.equal(lockState(), 'locking')
  await assert.rejects(panel(), /E_OWNER_KEY_CHANGED/)
  expireLogout()
  assert.equal(lockState(), 'unconfirmed')
  assert.equal(vm.runInContext('psycheOwnerKey', context), null)
  installKey(await unlock(sourceFile(second), password))
  slow.reject(new Error('late'))
  await pending
  assert.equal((await panel()).status, 200)
  const read = '/api/psyche/injection?session=a&turn=1'
  for (const stage of ['challenge', 'read', 'peer']) {
    installKey(await unlock(sourceFile(second), password))
    await panel()
    const expired = async (path, options) => {
      if (stage === 'challenge' || path === read) {
        return Response.json({ error: { code: 'E_OWNER_PEER_EXPIRED' } }, { status: stage === 'peer' ? 403 : 401 })
      }
      return transport(path, options)
    }
    await assert.rejects(signedFetch(read, {}, expired), /HTTP 401|E_OWNER_PEER_EXPIRED/)
    assert.equal(lockState(), 'host')
    assert.equal(vm.runInContext('psycheOwnerKey', context), null)
    assert.equal(vm.runInContext('ownerSessions.size', context), 0)
  }
} finally { active?.close() }
console.log('Owner credential development PASS: encrypted generation, tamper checks, private key import, pinning, logout and rotation')

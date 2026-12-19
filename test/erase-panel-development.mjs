import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { eraseProofDigest } from '../packages/core/dist/external-source-erase.js'

const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1/' })
const win = dom.window
globalThis.window = win
globalThis.document = win.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { default: React, act } = await import('react')
const { createRoot } = await import('react-dom/client')
let spec
win.__ModuleLoader__ = { load: loaded => { spec = loaded } }
const code = readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8')
new Function(code.replace('__seaTab: SeaTab', 'EraseProofCard, revoke: () => ownerRevision++'))()
const { EraseProofCard, revoke } = spec.factory(() => React)
const root = createRoot(document.querySelector('#root'))
const downloads = []
win.URL.createObjectURL = () => 'blob:fixture'
win.URL.revokeObjectURL = () => {}
win.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download) }
const proof = {sourceId:'src_fixture', at:'2026-12-10T01:00:00Z', ftsHits:0, ftsIntegrity:true,
  checkedVersions:2, verification:'source-and-linked-rows-v2', ftsSamples:3, placeholder:'[erased]',
  contentSha256:'a'.repeat(64), triggerDdlHash:'b'.repeat(64)}
const receipt = { sourceId: proof.sourceId, eraseEventId: 123, proofDigest:eraseProofDigest(proof), proof,
  at:'2026-12-10T01:00:01Z' }
let reply = { ok: true, status: 'erased', exportable: true, completedAt: receipt.at }
const calls = []
win.fetch = async (path, init) => {
  assert.equal(path, '/api/psyche/ops')
  assert.equal(init.method, 'POST')
  calls.push(JSON.parse(init.body))
  return { ok: true, json: async () => reply }
}
await act(async () => root.render(React.createElement(EraseProofCard)))
const input = document.querySelector('input')
await act(async () => {
  Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set.call(input, receipt.sourceId)
  input.dispatchEvent(new win.Event('input', { bubbles: true }))
})
const query = () => act(async () => document.querySelector('button[type=submit]').click())
const download = async () => {
  await act(async () => document.querySelector('button[type=button]').click())
  if (reply instanceof Promise) return
  for (let attempt = 0; attempt < 100 && input.disabled; attempt++) {
    await act(async () => new Promise(resolve => setTimeout(resolve, 2)))
  }
  assert.equal(input.disabled, false)
}
await query()
assert.match(document.body.textContent, /主库擦除已核验/)
reply = { ...reply, receipt }
await download()
await download()
assert.deepEqual(calls.map(c => c.action), ['erase-status', 'erase-proof', 'erase-proof'])
assert.deepEqual(downloads, ['erase-proof-123.json', 'erase-proof-123.json'])
for (const invalid of [
  {...receipt, proofDigest:'0'.repeat(64)}, {...receipt, proof:{...proof,sourceId:'other'}},
  {...receipt, proof:{...proof,checkedVersions:3}}, {...receipt, eraseEventId:-1},
]) {
  reply = {...reply, receipt:invalid}
  await download()
  assert.match(document.body.textContent, /不匹配/)
  assert.equal(downloads.length, 2)
  assert.equal(document.querySelector('button[type=button]'), null)
  await query()
}
reply = { status: 'needs_verification', exportable: false }
await download()
assert.match(document.body.textContent, /待核验/)
assert.equal(document.querySelector('button[type=button]'), null)
reply = { status: 'erased', exportable: true }
await query()
const originalTimer = win.setTimeout
let timeout
win.setTimeout = (callback, ms) => {
  assert.equal(ms, 15000)
  timeout = callback
  return 1
}
let finishLate
reply = new Promise(done => { finishLate = done })
await download()
await act(async () => timeout())
assert.match(document.body.textContent, /核对超时/)
assert.equal(input.disabled, false)
win.setTimeout = originalTimer
reply = {status: 'erased', exportable:true}
await query()
await act(async () => finishLate({...reply, completedAt:receipt.at, receipt}))
assert.equal(downloads.length, 2)
let resolve
reply = new Promise(done => { resolve = done })
await download()
revoke()
await act(async () => resolve({ status: 'erased', exportable: true, completedAt:receipt.at, receipt }))
assert.equal(downloads.length, 2)
await act(async () => root.unmount())
win.close()
console.log('Erasure panel PASS: verified, repeat download, invalidation, revoked response')

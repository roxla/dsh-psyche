// Use a disposable DSH profile. The probe toggles its sea preference and restores it.
import assert from 'node:assert/strict'
import { request } from 'node:http'

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:63721')
if (process.argv[3] !== '--isolated-profile' || base.protocol !== 'http:' || base.hostname !== '127.0.0.1') {
  throw new Error('Usage: node test/sea-probe.mjs http://127.0.0.1:<port> --isolated-profile')
}
const send = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? undefined : JSON.stringify(body)
  const req = request(new URL(path, base), {
    method, headers: { 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers },
  }, (res) => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }))
  })
  req.on('error', reject)
  req.setTimeout(5000, () => req.destroy(new Error('Host request timed out')))
  req.end(data)
})
const is = (name, actual, expected) => {
  assert.deepEqual(actual, expected, name)
  console.log('ok - ' + name)
}
const sea = '/api/psyche/sea'
const node = '/api/psyche/node?id=art_sea_restricted'
const prefs = '/api/psyche/prefs'
const posture = await send('/api/psyche/panel')
assert.equal(posture.status, 200)
assert.equal(typeof posture.body.prefs.sea, 'boolean')
const original = posture.body.prefs.sea
const session = await send('/api/psyche/qq/admin/session', {
  method: 'POST', headers: { origin: base.origin, 'x-psyche-admin-session': '1' }, body: {},
})
is('same-origin capability handshake', session.status, 200)
assert.ok(typeof session.body.token === 'string')
const headers = { origin: base.origin, 'x-psyche-admin': session.body.token }
try {
  is('turn on sea preference in isolated profile', (await send(prefs, { method: 'POST', body: { sea: true } })).status, 200)
  for (const path of [sea, node, sea + '?state=growth']) {
    for (const [name, extra, method, code] of [
      ['missing token', { 'x-psyche-admin': '' }, 'GET', 'token'],
      ['wrong token', { 'x-psyche-admin': 'invalid' }, 'GET', 'token'],
      ['wrong origin', { origin: 'http://127.0.0.1:1' }, 'GET', 'origin'],
      ['wrong host', { host: 'not-loopback.test' }, 'GET', 'host'],
      ['wrong method', {}, 'POST', 'method'],
    ]) {
      const reply = await send(path, { method, headers: { ...headers, ...extra } })
      is(name + ' ' + path.split('?')[0], [reply.status, reply.body.error.code, reply.headers['cache-control']], [403, 'E_ADMIN_' + code, 'no-store'])
    }
  }
  const visible = await send(sea, { headers })
  is('authorized scene and response cache header', [visible.status, visible.body.layout, visible.headers['cache-control']], [200, 3, 'no-store'])
  is('illegal calendar date', (await send(sea + '?from=2026-02-30T00%3A00%3A00Z', { headers })).status, 400)
  is('authorized mood HUD', (await send(sea + '?state=mood', { headers })).status, 200)
  is('node missing', (await send('/api/psyche/node?id=absent', { headers })).status, 404)
  if (visible.body.nodes.some((item) => item.id === 'art_sea_0')) {
    is('counts exclude restricted artifact and unproven event', [visible.body.stats.totalArtifacts, visible.body.stats.totalEvents], [460, 650])
    const denied = await send(node, { headers })
    const unknown = await send('/api/psyche/node?id=absent', { headers })
    is('known restricted node indistinguishable from unknown', [denied.status, denied.body], [unknown.status, unknown.body])
    const item = await send('/api/psyche/node?id=art_sea_0', { headers })
    is('authorized node binds to scene instance', [item.status, item.body.instanceKey], [200, visible.body.instanceKey])
    is('obsolete instance receives conflict', (await send('/api/psyche/node?id=art_sea_0&instance=obsolete', { headers })).status, 409)
    for (const marker of ['SEA_V3_RESTRICTED', 'SEA_V3_RAW_EVENT', 'SEA_V3_RAW_SOURCE', 'SEA_V3_HIDDEN_TOPIC', 'evt_sea_private']) {
      is('no disclosure of ' + marker, JSON.stringify([visible.body, item.body]).includes(marker), false)
    }
  }
  await send(prefs, { method: 'POST', body: { sea: false } })
  is('disabled view rejects authorized scene request', (await send(sea, { headers })).body.error.code, 'E_SEA_DISABLED')
} finally {
  await send(prefs, { method: 'POST', body: { sea: original } })
}

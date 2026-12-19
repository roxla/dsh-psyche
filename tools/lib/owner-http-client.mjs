import { randomUUID, sign } from 'node:crypto'

export function ownerRequestProof(key, { epoch, deadline }, request) {
  const nonce = randomUUID()
  const value = Buffer.from(JSON.stringify(['psyche-ecosystem-owner/v1', epoch, deadline, nonce, request]))
  const signature = sign(null, value, key).toString('base64url')
  return Buffer.from(JSON.stringify({ epoch, deadline, nonce, signature })).toString('base64url')
}

export function createOwnerHttpClient(key, send) {
  async function call(target, { method = 'GET', body = null, scope = 'owner', token, session = false } = {}) {
    const handshake = { 'content-type': 'application/json', 'x-psyche-admin-session': '1' }
    const challenge = await send('/api/psyche/owner/challenge', 'POST', {}, handshake)
    if (challenge.status !== 200 || challenge.body?.ok !== true) throw new Error(`Owner challenge returned HTTP ${challenge.status}`)
    const proof = ownerRequestProof(key, challenge.body, { method, target, scope: `${scope}:${session ? 'session' : method === 'GET' ? 'read' : 'write'}`, body })
    const headers = session ? handshake : { 'content-type': 'application/json', 'x-psyche-admin': token ?? '' }
    return send(target, method, body, { ...headers, 'x-psyche-owner-proof': proof })
  }
  async function session(scope = 'owner') {
    const path = scope === 'bootstrap' ? '/api/psyche/owner/bootstrap-session' : '/api/psyche/qq/admin/session'
    const response = await call(path, { method: 'POST', body: {}, scope, session: true })
    if (response.status !== 200 || response.body?.scope !== scope || typeof response.body?.token !== 'string') {
      throw new Error(`Owner session returned HTTP ${response.status}`)
    }
    return response.body.token
  }
  return { call, session }
}

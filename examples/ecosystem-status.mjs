import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'

const component = 'example.psyche-status'
const state = { apiVersion: 'state.psyche/v1alpha1', kind: 'State' }
const memory = { apiVersion: 'memory.psyche/v1alpha1', kind: 'Memory' }
const settings = { apiVersion: 'settings.psyche/v1alpha1', kind: 'SettingsContribution' }
const manifest = {
  $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
  manifestVersion: '0.15', id: component, name: 'Psyche Status Monitor', version: '1.0.0',
  facets: { host: { entry: 'ecosystem-status.mjs', apiVersion: 'v1alpha1' } },
  permissions: [{ name: 'capability.public', scope: 'public' }, { name: 'settings.write', scope: 'local-config' }],
  requires: { contracts: [state, { ...memory, optional: true }] },
  contributes: { 'x-psyche.capabilities': [{
    ...settings, id: `${component}.settings`, name: 'settings', spec: {
      operations: ['read', 'write'], fields: [{ key: 'show-status', label: '在终端显示状态更新', group: '终端', help: '关闭后仍可手动查询状态。', type: 'boolean', defaultValue: true, persistent: true }],
    },
  }] },
}

function print(frame) { process.stdout.write(`${JSON.stringify(frame)}\n`) }
function publicKey(key) { return createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64url') }
function proof(role, epoch, nonce, pairingId = null, manifestHash = null) {
  return Buffer.from(JSON.stringify(['psyche-ecosystem-ipc', 1, role, epoch, nonce, pairingId, manifestHash]))
}

function connect(key, pairing) {
  const isLocalPipe = /^\\\\\.\\pipe\\psyche-ecosystem-[a-f0-9-]+$/.test(pairing.endpoint)
  const isLocalSocket = typeof pairing.endpoint === 'string' && pairing.endpoint.startsWith('/') && pairing.endpoint.endsWith('/ecosystem.sock')
  if (pairing.component !== component || pairing.version !== 1 || !(isLocalPipe || isLocalSocket) ||
      !/^[A-Za-z0-9_-]{32}$/.test(pairing.pairingId) || !/^[A-Za-z0-9_-]{59}$/.test(pairing.hostPublicKey) ||
      !(Date.parse(pairing.expiresAt) > Date.now())) throw new Error('Invalid pairing descriptor')
  const hostKey = createPublicKey({ key: Buffer.from(pairing.hostPublicKey, 'base64url'), type: 'spki', format: 'der' })
  const manifestHash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
  const socket = createConnection({ path: pairing.endpoint })
  const incoming = createInterface({ input: socket, crlfDelay: Infinity })
  const terminal = createInterface({ input: process.stdin, terminal: false })
  let epoch
  let instanceId
  let sequence = 0
  let showStatus = true
  let registration
  const send = (frame) => socket.write(`${JSON.stringify({ ...frame, epoch })}\n`)
  const request = (type, fields = {}) => send({ type, sequence: ++sequence, instanceId, ...fields })
  const stateRequest = (type) => request(type, { protocol: state, operation: 'snapshot', input: null })
  const result = (requestId, output) => send({ type: 'task-result', requestId, ok: true, output })
  const handshake = setTimeout(() => socket.destroy(new Error('Pairing timed out')), 6_000)
  const quit = () => registration ? request('unregister') : socket.destroy()
  process.on('SIGINT', quit)
  socket.once('close', () => {
    clearTimeout(handshake)
    incoming.close()
    terminal.close()
    process.stdin.pause()
    process.off('SIGINT', quit)
  })
  socket.on('error', (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
  incoming.on('line', (line) => {
    try {
      if (Buffer.byteLength(line) > 96 * 1024) throw new Error('Oversized IPC frame')
      const frame = JSON.parse(line)
      if (frame.type === 'error') throw new Error(String(frame.error))
      if (!epoch) {
        if (frame.type !== 'challenge' || frame.version !== 1 || !verify(null,
          proof('host', frame.epoch, frame.nonce), hostKey, Buffer.from(frame.proof, 'base64url'))) throw new Error('Host identity rejected')
        epoch = frame.epoch
        send({ type: 'register', version: 1, pairingId: pairing.pairingId, manifest,
          proof: sign(null, proof('participant', epoch, frame.nonce, pairing.pairingId, manifestHash), key).toString('base64url') })
      } else if (frame.epoch !== epoch) throw new Error('Unexpected connection epoch')
      else if (frame.type === 'registered') {
        registration = frame.registrationId
        clearTimeout(handshake)
        print({ type: 'registered', registrationId: registration })
      } else if (frame.type === 'activate' && !instanceId) {
        instanceId = frame.instanceId
        showStatus = frame.initialSettings?.['show-status'] !== false
        result(frame.requestId, null)
      } else if (frame.type === 'active' && frame.instanceId === instanceId) {
        print({ type: 'active', instanceId })
        request('discover')
        stateRequest('request')
        stateRequest('subscribe')
      } else if (frame.type === 'invoke' && frame.instanceId === instanceId &&
          frame.protocol.apiVersion === settings.apiVersion && frame.protocol.kind === settings.kind) {
        if (frame.operation === 'read' && frame.input === null) result(frame.requestId, { 'show-status': showStatus })
        else if (frame.operation === 'write' && frame.input?.key === 'show-status' && typeof frame.input.value === 'boolean') {
          showStatus = frame.input.value
          result(frame.requestId, null)
        } else send({ type: 'task-result', requestId: frame.requestId, ok: false, error: 'ECOSYSTEM_IPC_INVALID_REQUEST' })
      } else if (frame.type === 'deactivate' && frame.instanceId === instanceId) {
        instanceId = undefined
        result(frame.requestId, null)
        print({ type: 'inactive' })
      } else if (frame.type === 'result' || frame.type === 'subscription-ended' || (frame.type === 'state' && showStatus)) {
        print(frame)
      }
    } catch (error) { socket.destroy(error) }
  })
  terminal.on('line', (line) => {
    if (!registration) return
    const command = line.trim()
    if (command === 'snapshot') stateRequest('request')
    if (command === 'quit') quit()
    if (command.startsWith('search ')) request('request', {
      protocol: memory, operation: 'search-shared', input: { query: command.slice(7).trim() },
    })
    if (command.startsWith('memory ')) request('request', {
      protocol: memory, operation: 'read-shared', input: { artifactId: command.slice(7).trim() },
    })
  })
}

const [mode, keyFile, pairingFile] = process.argv.slice(2)
try {
  if (mode === 'keygen' && keyFile) {
    const { privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' })
    print({ component, publicKey: publicKey(privateKey) })
  } else if (mode === 'connect' && keyFile && pairingFile) {
    const pairing = JSON.parse(readFileSync(pairingFile, 'utf8').replace(/^\uFEFF/u, ''))
    connect(createPrivateKey(readFileSync(keyFile)), pairing)
  } else throw new Error('Usage: node ecosystem-status.mjs keygen KEY | connect KEY PAIRING_JSON')
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
}

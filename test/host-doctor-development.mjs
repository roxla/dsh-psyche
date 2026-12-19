import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { HostDoctor, hostDoctorRoute, observationInventory, sessionInventory, installDesktopControlGuard, DesktopObservationPolicy } from '../dist/lib/host-doctor.js'
import { checkAdminRequest, AdminTokenHolder } from '../dist/lib/qq-admin-auth.js'
import { OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'

const registry = {getAll:()=>[{name:'video_storyboard'},{name:'video_storyboard'},
  {name:'mcp__wincu__windows_computer_use_click'},{name:'other-private'}]}
assert.deepEqual(observationInventory(registry,()=>({providerName:'private'})),
  {slot:'occupied',registered:['CUWin 操作','视频分镜'],overlap:false})
assert.deepEqual(observationInventory({getAll:()=>[]},()=>({providerName:undefined})),
  {slot:'vacant',registered:[],overlap:false})
assert.deepEqual(observationInventory({getAll(){throw Error()}},()=>{throw Error()}),
  {slot:'unknown',registered:null,overlap:false})
const official = ()=>({providerName:'dsh-cua'})
assert.equal(observationInventory(registry,official).overlap,true)
assert.deepEqual(observationInventory({getAll:()=>[{name:'mcp__wincu__windows_computer_use_screenshot'}]},official),
  {slot:'occupied',registered:['CUWin 窗口观察'],overlap:false})
const vision = {getAll:()=>[{name:'computer_windows'}, {name:'computer_click'}]}
assert.deepEqual(observationInventory(vision,official),
  {slot:'occupied',registered:['Vision Control 观察','Vision Control 操作'],overlap:true})
assert.equal(observationInventory({getAll:()=>[{name:'computer_screenshot'}]},official).overlap,false)
const session = {id:'active'}
const agent = {session}
const binding = {}
let probes = 0
const scope = {
  agent: () => agent, session: () => session, desktopBinding: () => binding,
  tools: { getAll(current) {
    probes++
    assert.equal(current, agent)
    return [...registry.getAll(), {name:'cua_run_code'}]
  } },
}
assert.equal(sessionInventory('absent', scope), null)
assert.equal(sessionInventory('active', {...scope, session: () => ({...session})}), null)
assert.equal(sessionInventory('active', {...scope, desktopBinding: () => null}), null)
assert.equal(probes, 0)
assert.deepEqual(sessionInventory('active', scope),
  {registered:['CUWin 操作','DSH 电脑控制','视频分镜'],overlap:true})
assert.equal(sessionInventory('active', {...scope, desktopBinding: () => ({})}), null)
assert.equal(sessionInventory('active', {...scope, agent: () => ({session})}), null)
assert.equal(sessionInventory('active', {...scope, tools: {getAll(){throw Error()}}}), null)
assert.equal(probes, 3)
let checkControl
let installed
let command = 'screenshot'
const controlHost = {
  guard(check) { checkControl = check; return () => { checkControl = undefined } },
  getAll(current) {
    if (current !== agent) return [{name:'cua'}]
    if (command === 'unloaded') throw Error()
    if (command === 'invalid') return [{name:'cua'},{}]
    if (command === 'empty') return [{name:' '}]
    if (command === 'sparse') return new Array(1)
    if (command === 'replaced') { agent.session = {...session}; return [{name:'cua'}] }
    return [{name:'cua_run_code'}, {name:'mcp__wincu__windows_computer_use_' + command}]
  },
}
const policy = new DesktopObservationPolicy()
const stopControl = installDesktopControlGuard(controlHost, value => { installed = value }, policy)
const view = change => sessionInventory('active', { ...scope, policy }, change)
const initial = view().policy
assert.equal(initial.watchOnly, false)
const change = { revision: initial.revision, watchOnly: true, current: () => true }
assert.equal(view({ ...change, current: () => false }), null)
assert.equal(policy.restricted(session), false)
const limited = view(change).policy
assert.equal(limited.watchOnly, true)
assert.equal(view({ ...change, watchOnly: false }), null)
const prefix = 'mcp__wincu__windows_computer_use_'
for (const name of ['cua', 'cua_run_code', prefix+'click', prefix+'batch', prefix+'tools', prefix+'future_action']) {
  assert.match(checkControl({name, agent}), /仅观看/)
  assert.equal(checkControl({name, agent:{session:{...session}}}), undefined)
}
for (const name of [prefix+'ocr', prefix+'screenshot', prefix+'health', 'psyche_recall']) {
  assert.equal(checkControl({name, agent}), undefined)
}
const visionWrites = [
  ['computer_click', {}], ['computer_actions', {}], ['app_launch', {}], ['browser_actions', {}],
  ['computer_clipboard', {op:'set'}], ['computer_clipboard', {op:'clear'}], ['computer_windows', {focus_hwnd:123}],
  ['realtime_run', {mode:'active'}], ['realtime_run', {mode:'ACTIVE'}], ['realtime_run', null],
]
for (const [name, args] of visionWrites) {
  assert.match(checkControl({name, arguments:args, agent}), /仅观看/)
}
for (const [name, args] of [
  ['computer_clipboard', {op:'get'}], ['computer_windows', {}], ['computer_watch', {}],
  ['computer_stop', {}], ['realtime_stop', {}], ['realtime_run', {mode:'shadow'}], ['realtime_run', {mode:'replay'}],
]) assert.equal(checkControl({name, arguments:args, agent}), undefined)
const replacement = {session}
const replacedScope = { ...scope, tools: registry, agent: () => replacement, policy }
const restore = { ...change, revision: limited.revision, watchOnly: false }
assert.equal(sessionInventory('active', replacedScope, restore), null)
assert.equal(policy.restricted(session), true)
assert.equal(view(restore), null)
assert.equal(view({ ...restore, revision: view().policy.revision }).policy.watchOnly, false)
assert.equal(installed, true)
assert.equal(checkControl({name:'cua', agent}), undefined)

// Simulate inherited tool registrations and agent-scoped filters.
const filtered = new Map()
let installs = 0
function scopedAgent() {
  const current = { session, ctx: { tools: { restrict({ deny }) {
    installs++
    filtered.set(current, deny)
    return () => filtered.delete(current)
  } } } }
  return current
}
const first = scopedAgent()
let live = first
const scoped = {
  ...scope, policy, agent: () => live,
  tools: { getAll(owner) {
    const hidden = filtered.get(owner) ?? []
    return ['cua', 'cua_run_code', prefix+'click', prefix+'batch', prefix+'screenshot', 'psyche_recall']
      .filter(name => !hidden.includes(name)).map(name => ({name}))
  } },
}
const readScope = update => sessionInventory('active', scoped, update)
const enable = () => readScope({...change, revision:readScope().policy.revision})
assert.equal(readScope().overlap, true)
assert.deepEqual(enable().registered, ['CUWin 窗口观察'])
policy.present(first)
assert.equal(readScope().overlap, false)
assert.equal(installs, 1)
assert.equal(filtered.get(first).includes('computer_click'), true)
assert.equal(filtered.get(first).includes('computer_windows'), false)
assert.match(checkControl({name:prefix+'click',agent:first}), /仅观看/)
assert.equal(scoped.tools.getAll(first).some(tool => tool.name === 'psyche_recall'), true)
live = scopedAgent()
policy.present(live)
assert.deepEqual(readScope().registered, ['CUWin 窗口观察'])
policy.release(first)
assert.deepEqual([...filtered.keys()], [live])
assert.equal(readScope({...restore, revision:readScope().policy.revision}).overlap, true)
assert.equal(filtered.size, 0)
enable()
policy.endSession(session)
assert.equal(filtered.size, 0)
assert.equal(readScope().policy.watchOnly, false)
const previous = live
const register = live.ctx.tools.restrict
live.ctx.tools.restrict = filter => {
  live = scopedAgent()
  return register(filter)
}
assert.equal(enable(), null)
assert.equal(policy.restricted(session), true)
policy.release(previous)
policy.present(live)
assert.equal(filtered.size, 1)
policy.dispose()
assert.equal(filtered.size, 0)
policy.endSession(session)
for (const [name,args] of visionWrites) assert.match(checkControl({name, arguments:args, agent}), /DSH/)
let standaloneGuard
const stopVision = installDesktopControlGuard({...vision, guard(check) {
  standaloneGuard = check
  return () => { standaloneGuard = undefined }
}}, () => {}, policy)
assert.equal(standaloneGuard({name:'computer_click', agent}), undefined)
stopVision()
for (command of ['click', 'launch_app', 'batch']) {
  assert.match(checkControl({name:'computer_click', agent}), /CUWin/)
  for (const name of ['cua', 'cua_run_code']) {
    assert.match(checkControl({name, agent}), /CUWin/)
    assert.equal(checkControl({name, agent:{session:{}}}), undefined)
  }
}
for (command of ['invalid', 'empty', 'sparse', 'replaced', 'unloaded']) {
  assert.match(checkControl({name:'cua', agent}), /无法读取/)
  agent.session = session
}
const closing = {get session(){throw Error('unloaded')}}
assert.match(checkControl({name:'cua_run_code',agent:closing}),/无法核对/)
assert.equal(checkControl({name:'psyche_recall',agent:closing}),undefined)
assert.equal(checkControl({name:'psyche_recall', agent}), undefined)
assert.equal(checkControl({name:'read', agent}), undefined)
stopControl()
assert.equal(installed, false)
assert.equal(checkControl, undefined)
const doctor = new HostDoctor(new URL('../dist/index.js', import.meta.url).href)
const status = { ready: true, guardAvailable: true, guardInstalled: false, connectedPeers: false, groupProofBound: false }
const facts = () => Object.fromEntries(doctor.status(status).checks.map(check => [check.id, check.status]))
assert.equal(facts().artifact, 'SUPPORTED')
assert.equal(facts().tools, 'UNVERIFIED')
assert.equal(facts().compaction, 'UNVERIFIED')
assert.equal(facts().selection, 'UNVERIFIED')
assert.match(doctor.status(status).artifactSha256, /^[0-9a-f]{64}$/u)
status.guardAvailable = false
assert.equal(facts().tools, 'UNSUPPORTED')
status.guardAvailable = true
status.guardInstalled = true
assert.equal(facts().tools, 'SUPPORTED')
doctor.agentCreated('session-a-private')
doctor.agentDisposed('session-b-private')
assert.equal(facts().agents, 'UNVERIFIED')
doctor.agentDisposed('session-a-private')
assert.equal(facts().agents, 'SUPPORTED')
doctor.observe('compaction')
assert.equal(facts().compaction, 'SUPPORTED')
status.connectedPeers = true
assert.equal(facts().ipc, 'SUPPORTED')
status.connectedPeers = false
assert.equal(facts().ipc, 'UNVERIFIED')

const keys = generateKeyPairSync('ed25519')
const fixture = mkdtempSync(join(tmpdir(), 'psyche-doctor-owner-'))
const keyFile = join(fixture, 'owner.pem')
writeFileSync(keyFile, keys.privateKey.export({ format: 'pem', type: 'pkcs8' }))
const admin = new AdminTokenHolder()
const authority = new OwnerHttpAuthority(new EcosystemOwner(keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')), admin)
const route = hostDoctorRoute({ status: () => doctor.status(status), guard(request, response) {
  if (checkAdminRequest(request, { token: admin.token }).ok) return true
  response.statusCode = 403
  response.end('{}')
  return false
} })
authority.register(route)
const gateway = authority.gateway()
let requirePeer = false
let httpStatus = 401
let attempts = 0
const server = createServer((request, response) => {
  attempts++
  if (requirePeer && (request.headers.cookie !== 'peer=private' || request.headers.origin !== 'http://' + request.headers.host)) {
    response.writeHead(httpStatus, { 'content-type': 'text/plain' })
    response.end('sensitive-denial-text')
    return
  }
  void gateway.handler(request, response)
})
await once(server.listen(0, '127.0.0.1'), 'listening')
try {
  const url = `http://127.0.0.1:${server.address().port}`
  const denied = await fetch(url + route.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(denied.status, 403)
  const cli = fileURLToPath(new URL('../tools/psyche-host-doctor.mjs', import.meta.url))
  const run = promisify(execFile)
  const env = { ...process.env, PSYCHE_HOST_DOCTOR_OWNER_KEY: keyFile }
  assert.ok((await run(process.execPath, [cli, '--help'], { env })).stdout.includes('psyche-host-doctor.mjs'))
  const { stdout } = await run(process.execPath, [cli, url], { env })
  const result = JSON.parse(stdout)
  assert.equal(result.checks.length, 13)
  assert.equal(result.checks.find(check => check.id === 'agents').status, 'SUPPORTED')
  assert.ok(!stdout.includes(admin.token) && !stdout.includes('session-a-private'))
  await assert.rejects(run(process.execPath, [cli, 'https://example.com:8443'], { env }), /回环/u)
  requirePeer = true
  for (const code of [401, 403, 404]) {
    httpStatus = code
    const before = attempts
    await assert.rejects(run(process.execPath, [cli, url], { env }), err => {
      assert.ok(err.stderr.includes('HTTP ' + code))
      assert.ok(!err.stderr.includes('sensitive-denial-text'))
      return true
    })
    assert.equal(attempts, before + 1)
  }
  const pipe = (origin, cookie) => {
    const pending = run(process.execPath, [cli, url, '--session-stdin'], { env })
    pending.child.stdin.end(JSON.stringify({ origin, cookie }))
    return pending
  }
  const before = attempts
  await assert.rejects(pipe('http://127.0.0.1:1', 'peer=private'), /目标地址不一致/u)
  await assert.rejects(pipe(url, 'peer=private\r\ninvalid'), /会话格式无效/u)
  assert.equal(attempts, before)
  const peerReport = (await pipe(url, 'peer=private')).stdout
  assert.equal(JSON.parse(peerReport).checks.find(check => check.id === 'ui').status, 'UNVERIFIED')
  assert.ok(!peerReport.includes('peer=private'))
  console.log('Host Doctor development PASS: observed facts, capability absence, local authenticated CLI and sanitized report')
} finally {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  rmSync(fixture, { recursive: true, force: true })
}

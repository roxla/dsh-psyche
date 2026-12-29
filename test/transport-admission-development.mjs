// Proposed host contract, real Core and separate writer, local HTTP receiver.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindMemoryTransport, transportAdmission } from '../dist/lib/transport-admission.js'
import { retireRecallSurfaceBlocks } from '../dist/lib/pre-step-recall.js'
import { localReadNotice, memoryToolHistory } from '../dist/lib/memory-tool-history.js'
import {
  Core, openDatabase, migrate, recordRecallResponse, InjectionManifestStore, PreStepInjector, RuntimeInputStore,
  createHostBindingCapability, validateFinalRequest, recordExternalSource, requestExternalSourceDeletion,
  claimErase, eraseSourceContent, completeErase, eraseStatusOf, eraseProofDigest,
} from 'dsh-psyche-core'

const received = []
const server = createServer(async (req, res) => {
  let body = ''
  for await (const data of req) body += data
  received.push(body)
  res.end('ok')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const dataDir = mkdtempSync(join(tmpdir(), 'psyche-admit-'))
const file = join(dataDir, 'memory.sqlite3')
const { db } = await openDatabase({ file })
migrate(db)
const { db: writer } = await openDatabase({ file })
const core = new Core({ db: writer, dataDir, config: {} })
const sessionId = 'contract'
const by = 'os:contract'
const inputs = new RuntimeInputStore()
inputs.bind(createHostBindingCapability({ sessionId, platform: 'dsh', adapterId: null }), {
  sessionId, platform: 'dsh', stableUserId: 'owner', trustedSource: 'host', contactId: null,
})
const manifests = new InjectionManifestStore()
const injector = new PreStepInjector({ db, runtimeInputs: inputs, manifests })
const route = { provider: 'loopback', model: 'contract-model' }
function freezeData(value) {
  if (value && typeof value === 'object' && !(value instanceof AbortSignal)) {
    for (const entry of Object.values(value)) freezeData(entry)
    Object.freeze(value)
  }
  return value
}
function project(request, changes = {}) {
  const { signal, ...input } = request
  const snapshot = structuredClone({ ...input, ...changes })
  return freezeData(snapshot)
}
const actions = ['forget', 'delete', 'erase', 'restrict', 'cancel', 'revoke']
async function send(body) {
  assert.equal(db.inTransaction, false)
  const response = await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST', body })
  assert.equal(await response.text(), 'ok')
}
try {
  assert.equal(transportAdmission({}), null)
  assert.equal(transportAdmission({ get transportAdmission() { throw Error('unloaded') } }), null)
  assert.equal(transportAdmission({ transportAdmission: { protocol: 'dsh.transport-admission/1', bind() {} } }), null)
  let captured
  // Both sides of a handoff must stay immutable, including nested content and tool schemas.
  const packet = () => ({ ...route, messages: [{ role: 'user', content: [{ type: 'text', text: 'bound' }] }],
    tools: [{ name: 'fixture', parameters: { type: 'object' } }] })
  const immutable = freezeData(packet())
  let handoffs = 0
  const contract = { protocol: 'dsh.transport-admission/2', bind(_, admit) { captured = admit; return () => {} } }
  const ticket = bindMemoryTransport(contract, db, immutable, () => true, () => {})
  const submit = (id, effective) => captured({ id, request: immutable, effective, accept() { handoffs++; return true } })
  const shallow = packet()
  Object.freeze(shallow.messages)
  Object.freeze(shallow)
  assert.throws(() => submit('shallow', shallow), { code: 'E_FINAL_CHECK' })
  const schemaPacket = packet()
  freezeData(schemaPacket.messages)
  Object.freeze(schemaPacket.tools[0])
  Object.freeze(schemaPacket.tools)
  assert.throws(() => submit('schema', Object.freeze(schemaPacket)), { code: 'E_FINAL_CHECK' })
  const dynamic = packet()
  let reads = 0
  Object.defineProperty(dynamic.messages[0].content[0], 'text', { enumerable: true, get() { reads++; return 'bound' } })
  Object.freeze(dynamic.messages[0].content[0])
  Object.freeze(dynamic.messages[0].content)
  Object.freeze(dynamic.messages[0])
  Object.freeze(dynamic.messages)
  freezeData(dynamic.tools)
  assert.throws(() => submit('getter', Object.freeze(dynamic)), { code: 'E_FINAL_CHECK' })
  assert.equal(reads, 0)
  assert.equal(handoffs, 0)
  submit('valid', project(immutable))
  assert.equal(handoffs, 1)
  ticket.close()
  assert.throws(() => bindMemoryTransport(contract, db, shallow, () => true, () => {}), { code: 'E_FINAL_CHECK' })
  assert.equal(Object.isFrozen(shallow.messages[0]), false)
  const early = Object.freeze({ ...route, messages: Object.freeze([]) })
  let earlyCount = 0
  const earlyAttempt = () => captured({ id: 'early', request: early, effective: project(early),
    accept() { earlyCount++; return true } })
  assert.throws(() => bindMemoryTransport({ protocol: 'dsh.transport-admission/2', bind(_, admit) {
    captured = admit
    assert.throws(earlyAttempt, { code: 'E_FINAL_CHECK' })
    throw new Error('registration failed')
  } }, db, early, () => true, () => {}), /registration failed/)
  assert.throws(earlyAttempt, { code: 'E_FINAL_CHECK' })
  assert.equal(earlyCount, 0)
  const results = []
  const interrupted = bindMemoryTransport({ protocol: 'dsh.transport-admission/2', bind(_, admit) {
    captured = admit
    return () => {}
  } }, db, early, () => true, () => {}, outcome => results.push(outcome))
  assert.throws(() => captured({ id: 'lost', request: early, effective: project(early),
    accept() { throw new Error('handoff result lost') } }), /handoff result lost/)
  assert.throws(() => captured({ id: 'lost', request: early, effective: project(early),
    accept() { assert.fail('a lost attempt cannot be replayed') } }), { code: 'E_FINAL_CHECK' })
  assert.equal(interrupted.accepted(), false)
  assert.equal(interrupted.attemptFor({}), null)
  assert.deepEqual(results, ['unknown', 'rejected'])
  // A new attempt ID is not evidence that the previous handoff failed.
  let redelivered = 0
  assert.throws(() => captured({ id: 'after-lost', request: early, effective: project(early),
    accept() { redelivered++; return true } }), { code: 'E_FINAL_CHECK' })
  assert.equal(redelivered, 0)
  assert.equal(interrupted.attemptFor({ type: 'finish' }), null)
  assert.deepEqual(results, ['unknown', 'rejected', 'rejected'])
  interrupted.close()
  // A failed commit after accept is also ambiguous. No new permit or
  // response attribution can be inferred from an interrupted transaction.
  const afterCommit = []
  const failedCommit = bindMemoryTransport(contract, { inTransaction: false,
    transaction(fn) { fn(); throw new Error('commit interrupted') },
  }, early, () => true, () => {}, state => afterCommit.push(state))
  const retry = id => captured({ id, request: early, effective: project(early),
    accept() { redelivered++; return true } })
  assert.throws(() => retry('commit-1'), /commit interrupted/)
  assert.throws(() => retry('commit-2'), { code: 'E_FINAL_CHECK' })
  assert.deepEqual(afterCommit, ['unknown', 'rejected'])
  assert.equal(redelivered, 1)
  assert.equal(failedCommit.attemptFor({ type: 'finish' }), null)
  failedCommit.close()
  for (const [turn, action] of actions.entries()) {
    const text = ['雪松远航', '胡桃登山', '藤萝满架', '金桔冬眠', '油桐盛放', '茉莉采茶'][turn]
    const statement = text + ' 仅限合成标记' + turn
    const { sourceId } = await core.capture({ origin: 'external', channel: 'web', sessionRef: action, text })
    recordExternalSource(writer, { sourceId, content: text, kind: 'web', provenance: 'test://contract',
      scope: 'personal', disclosure: 'public', createdBy: by })
    const { artifactId } = await core.remember({ sourceIds: [sourceId], kind: 'fact', statement, disclosure: 'public' })
    const question = [{ role: 'user', source: { kind: 'user' }, content: text }]
    const result = injector.inject({ id: sessionId }, question, { turn: turn + 1, step: 1 })
    assert.ok(result.injected && JSON.stringify(result.messages).includes(statement))
    const abort = new AbortController()
    const request = Object.freeze({ ...route, sessionId, messages: freezeData(result.messages), signal: abort.signal })
    const tickets = []
    let active = true
    let admit
    const gate = transportAdmission({ transportAdmission: {
      protocol: 'dsh.transport-admission/2',
      bind(bound, callback) {
        assert.equal(bound, request)
        admit = callback
        return () => { active = false }
      },
    } })
    const recheck = () => {
      const check = validateFinalRequest({ db, manifests, sessionId, messages: request.messages, runtimeInput: inputs.read(sessionId) })
      if (!check.ok || check.strippedBlocks || check.strippedMessages || check.verifiedRequestIds[0] !== result.requestId) {
        throw new Error('revoked')
      }
    }
    recheck()
    const binding = bindMemoryTransport(gate, db, request, () => active, recheck)
    const attempt = (id, options = request, effective = project(request)) => admit({ id, request: options, effective, accept() {
      assert.equal(db.inTransaction, true)
      tickets.push(JSON.stringify(effective.messages))
      return true
    } })
    // The transport projection can diverge while the original stays frozen.
    for (const [field, replacement] of Object.entries({
      provider: 'fallback', model: 'other', sessionId: 'other', system: 'changed', purpose: 'other',
      messages: [...question, { role: 'user', content: 'appended' }], tools: [{ name: 'unexpected' }], maxTokens: 9,
    })) {
      assert.throws(() => attempt('projected-' + field, request, project(request, { [field]: replacement })), { code: 'E_FINAL_CHECK' })
    }
    assert.throws(() => attempt('original', request, request), { code: 'E_FINAL_CHECK' })
    assert.throws(() => attempt('missing', request, null), { code: 'E_FINAL_CHECK' })
    assert.equal(tickets.length, 0)
    assert.equal(binding.accepted(), false)
    attempt('first')
    await send(tickets.shift())
    assert.ok(received.at(-1).includes(statement))
    assert.throws(() => attempt('first'))
    assert.throws(() => attempt('substitute', { ...request, sessionId: 'elsewhere' }))
    recheck()
    if (action === 'forget') await core.forget({ artifactId })
    if (action === 'restrict') await core.revise({ artifactId, statement, refs: [artifactId], sourceIds: [sourceId], disclosure: 'secret' })
    if (action === 'delete' || action === 'erase') {
      requestExternalSourceDeletion(writer, { sourceId, by, action: 'delete', reason: 'contract' })
      if (action === 'erase') {
        const attempt = claimErase(writer, { sourceId, by }).eraseEventId
        const proof = eraseSourceContent(writer, { sourceId, by, attempt })
        writer.exec('VACUUM')
        assert.equal(writer.get('PRAGMA wal_checkpoint(TRUNCATE)').busy, 0)
        completeErase(writer, { sourceId, by, attempt, proofDigest: eraseProofDigest(proof) })
        assert.equal(eraseStatusOf(db, sourceId), 'erased')
      }
    }
    if (action === 'cancel') abort.abort()
    else if (action === 'revoke') active = false
    else assert.throws(recheck, /revoked/)
    for (const id of ['queued', 'retry', 'fallback']) assert.throws(() => attempt(id))
    binding.close()
    assert.throws(() => attempt('late'))
    assert.equal(tickets.length, 0)
    await send(JSON.stringify(question))
    assert.ok(!received.at(-1).includes(statement))
    assert.equal(received.length, 2 * (turn + 1))
  }
  // Two legal facts are selected for one request. Retire just one after
  // preflight in another process, then rebuild from the original user turn.
  const build = (turn, question) => {
    const fresh = new PreStepInjector({ db, runtimeInputs: inputs, manifests,
      receipt: { dataDir, onError: (_, error) => { throw error } } })
    const result = fresh.inject({ id: sessionId }, question, { turn, step: 1 })
    assert.ok(result.injected && result.manifest.runId)
    const request = Object.freeze({ ...route, sessionId, messages: freezeData(result.messages) })
    const recheck = () => {
      const check = validateFinalRequest({ db, manifests, sessionId, messages: request.messages, runtimeInput: inputs.read(sessionId) })
      if (!check.ok || check.strippedBlocks || check.strippedMessages ||
          check.verifiedRequestIds[0] !== result.requestId) throw new Error('superseded')
    }
    recheck()
    let admit
    const binding = bindMemoryTransport({ protocol: 'dsh.transport-admission/2', bind(_, callback) {
      admit = callback
      return () => {}
    } }, db, request, () => true, recheck)
    const dispatch = id => {
      let body
      const effective = project(request)
      admit({ id, request, effective, accept() {
        assert.equal(db.inTransaction, true)
        body = JSON.stringify(effective.messages)
        return true
      } })
      assert.ok(body)
      return body
    }
    return { binding, dispatch, manifest: result.manifest }
  }
  const seed = async statement => {
    const { sourceId } = await core.capture({ origin: 'user', platform: 'desktop', channel: 'desktop',
      sessionRef: sessionId, text: statement })
    return core.remember({ sourceIds: [sourceId], kind: 'fact', statement, disclosure: 'public' })
  }
  const first = await seed('澄湖调研需要松针样本')
  const second = await seed('澄湖调研需要海藻样本')
  const user = { role: 'user', source: { kind: 'user' }, content: '澄湖调研' }
  const mixed = build(40, [user])
  assert.deepEqual(new Set(mixed.manifest.items.map(item => item.artifactId)), new Set([first.artifactId, second.artifactId]))
  const start = received.length
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { openDatabase, Core } from 'dsh-psyche-core'
    const [file, dataDir, artifactId] = process.argv.slice(1)
    const { db } = await openDatabase({ file })
    try { await new Core({ db, dataDir, config: {} }).forget({ artifactId }) }
    finally { db.close() }
  `, file, dataDir, first.artifactId], { timeout: 10000 })
  assert.throws(() => mixed.dispatch('queued'), /superseded/)
  assert.equal(mixed.binding.accepted(), false)
  mixed.binding.close()
  const rebuilt = build(40, [user])
  assert.equal(rebuilt.manifest.runId, mixed.manifest.runId)
  assert.deepEqual(rebuilt.manifest.items.map(item => item.artifactId), [second.artifactId])
  const latest = build(40, [user])
  assert.equal(latest.manifest.runId, rebuilt.manifest.runId)
  assert.notEqual(latest.manifest.requestId, rebuilt.manifest.requestId)
  assert.throws(() => rebuilt.dispatch('replaced'), /superseded/)
  assert.equal(rebuilt.binding.accepted(), false)
  rebuilt.binding.close()
  const encoded = latest.dispatch('new-attempt')
  assert.deepEqual(JSON.parse(encoded)[0], user)
  await send(encoded)
  recordRecallResponse(db, latest.manifest, latest.binding.accepted)
  latest.binding.close()
  assert.equal(received.length, start + 1)
  assert.ok(received.at(-1).includes('海藻样本') && !received.at(-1).includes('松针样本'))
  const rows = db.all('SELECT artifact_id,revision,kind FROM recall_use_events WHERE run_id=?', [latest.manifest.runId])
  assert.deepEqual(rows.map(row => [row.artifact_id, row.revision, row.kind]), [[second.artifactId, 1, 'response']])
  console.log('Cross-process withdrawal, mixed rebuild, same-turn supersession and response matched')
  const retire = memoryToolHistory()
  const tool = { role: 'tool', toolCallId: 'read', source: { kind: 'tool', callId: 'read' }, content: [] }
  assert.equal(retire(tool), null)
  retire({ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'read', name: 'psyche_fetch' }] })
  const clean = retire(tool)
  assert.equal(clean.content[0].text, localReadNotice)
  assert.equal(retire(clean), null)

  // A provider may recycle an ID in a later step. Only an original result
  // with a direct source link to that ordinary call may survive the scan.
  const assistant = (step, names) => ({ type: 'assistant/message', data: { turn: 1, step,
    message: Object.freeze({ id: 'assistant-' + step, role: 'assistant', source: { kind: 'model' },
      content: names.map(name => ({ type: 'tool-call', id: 'read', name })) }) } })
  const read = assistant(1, ['psyche_context'])
  const count = assistant(2, ['lb_fixture_count'])
  const original = Object.freeze({ ...tool, id: 'ordinary', content: [{ type: 'text', text: 'counted' }] })
  const callEvent = { type: 'tool/call', seq: 3, data: { turn: 1, step: 2, name: 'lb_fixture_count', callId: 'read' } }
  const resultEvent = { type: 'tool/result', seq: 4, surfaceOp: 'append', sourceEventSeqs: [3],
    data: { turn: 1, step: 2, message: original } }
  const testSurface = (model, call, result) => {
    const proofs = new WeakMap()
    const events = [read, { type: 'tool/result', data: { turn: 1, step: 1, message: clean } }, model, call, result]
    const changes = []
    const retired = retireRecallSurfaceBlocks({ surface: { nodes: [0, 1, 2, 4] },
      eventAt: i => events[i], append: (...args) => changes.push(args) }, assert.fail, proofs)
    assert.equal(changes.length, retired)
    return { retired, proofs }
  }
  const { retired, proofs } = testSurface(count, callEvent, resultEvent)
  assert.equal(retired, 0, 'a later ordinary result with its own call must survive')
  const history = [read.data.message, clean, count.data.message]
  const blocked = messages => messages.some(memoryToolHistory(proofs))
  assert.equal(blocked([...history, original]), false)
  assert.equal(blocked([...history, { ...original, content: tool.content }]), true)
  assert.equal(blocked([...history, original, original]), true)
  assert.equal(blocked([...history, original, read.data.message, tool]), true)
  assert.equal(blocked([...history, tool]), true)
  assert.equal(blocked([...history, assistant(3, ['psyche_fetch']).data.message, original]), true)
  assert.equal([...history, original].some(memoryToolHistory()), true, 'missing proof')
  for (const [model, call, result] of [
    [assistant(2, ['psyche_fetch', 'lb_fixture_count']), callEvent, resultEvent],
    [assistant(2, ['lb_fixture_count', 'psyche_fetch']), callEvent, resultEvent],
    [count, callEvent, { ...resultEvent, sourceEventSeqs: [0] }],
    [count, callEvent, { ...resultEvent, surfaceOp: { op: 'replace' } }],
    [count, { ...callEvent, data: { ...callEvent.data, name: 'psyche_fetch' } }, resultEvent],
    [count, { ...callEvent, data: { ...callEvent.data, step: 1 } }, resultEvent],
    [count, { ...callEvent, data: { ...callEvent.data, callId: 'different' } }, resultEvent],
  ]) assert.equal(testSurface(model, call, result).retired, 1)
  console.log('Transport contract passed, 6 admitted controls, 60 rejected projections, 18 withheld attempts, 6 clean requests')
} finally {
  writer.close()
  db.close()
  await new Promise(resolve => server.close(resolve))
  rmSync(dataDir, { recursive: true, force: true })
}

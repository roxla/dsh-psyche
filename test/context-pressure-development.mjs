import assert from 'node:assert/strict'
import { lateEvents } from './helpers/context-late.mjs'
import { createHash } from 'node:crypto'
import { HostContextMonitor } from '../dist/lib/context-pressure.js'
import { blockedInputMessage, observeChatStream } from '../dist/lib/context-recovery.js'

const warnings = []
const monitor = new HostContextMonitor(message => warnings.push(message))
const route = { provider: 'private-provider', model: 'private-model' }
let maxTokens = 256000
const session = {
  id: 'private-session',
  requestHeader: () => ({ config: { ...route, maxTokens } }),
  requestContext: () => ({ ...route, contextWindow: 1048576 }),
}
let projected = 793909
let automatic = false
let invocations = 0
const engine = { get config() { return { auto: automatic } }, compactIfNeeded() { invocations++ } }
const services = {
  agentPresets: { serviceFor: (agent, key) => agent === active && key === 'compaction' ? engine : undefined },
  compaction: { config: { auto: true } },
  commands: { find: () => undefined },
  tokenMeter: {
    contextPressure: () => ({ pressureTokens: 0 }),
    measure: () => ({ totalTokens: projected, nodes: [{ text: 'private-tool-result' }] }),
  },
}
const active = { session, ctx: { get: key => services[key] } }
const step = (selection = route) => monitor.step(active, selection)
const event = (type, data) => monitor.event(session, { type, data })
step()
assert.equal(monitor.latest.autoCompaction, 'disabled')
assert.equal(monitor.latest.compactionService, 'available')
assert.equal(monitor.latest.availableInput, 792576)
assert.equal(monitor.latest.projectedTokens, 793909)
assert.ok(monitor.latest.ratio > 1)
assert.equal(monitor.latest.compactCommand, false)
assert.equal(monitor.latest.warning, 'high')
step()
assert.equal(warnings.length, 1)
assert.doesNotMatch(warnings[0], /compact/)
event('turn/end', { reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'private-failure' } } })
assert.equal(monitor.latest.warning, 'overflow')
assert.equal(warnings.length, 2)
assert.doesNotMatch(JSON.stringify([monitor.latest, warnings]), /private-/)
step({ ...route, model: 'other' })
assert.equal(monitor.latest.availableInput, null)
assert.equal(monitor.latest.projectedTokens, null)
maxTokens = undefined
step()
assert.equal(monitor.latest.reservedOutput, null)
assert.equal(monitor.latest.ratio, null)
maxTokens = 1048576
step()
assert.equal(monitor.latest.availableInput, 0)
assert.equal(monitor.latest.warning, 'high')
maxTokens = 256000
projected = 14000
automatic = true
services.commands.find = (agent, key) => agent === active && key === 'compact' ? {} : undefined
step()
assert.equal(monitor.latest.autoCompaction, 'enabled')
assert.equal(monitor.latest.compactCommand, true)
assert.equal(monitor.latest.warning, null)
const warningsBeforeStart = warnings.length
event('compaction/start', { compactionId: 'private-id' })
assert.equal(monitor.latest.lastCompaction?.result, 'started')
assert.equal(monitor.latest.unmatchedCompactionStart, true)
assert.equal(monitor.latest.verifiedCompactionAt, null)
assert.equal(monitor.latest.warning, null)
assert.equal(warnings.length, warningsBeforeStart)
event('compaction/end', { compactionId: 'wrong' })
event('turn/end', {})
assert.equal(monitor.latest.unmatchedCompactionStart, true)
assert.equal(monitor.latest.warning, 'unfinished')
event('compaction/end', { compactionId: 'private-id', error: 'private-summary' })
assert.equal(monitor.latest.lastCompaction.result, 'failed')
assert.equal(monitor.latest.warning, 'failed')
assert.equal(monitor.latest.unmatchedCompactionStart, false)
assert.match(warnings.at(-1), /compact/)
event('compaction/start', { compactionId: 'next' })
event('compaction/end', { compactionId: 'next' })
assert.equal(monitor.latest.lastCompaction.result, 'ended')
assert.equal(monitor.latest.verifiedCompactionAt, null)
monitor.verified(session, { type: 'compaction/end', data: { compactionId: 'wrong' } })
assert.equal(monitor.latest.verifiedCompactionAt, null)
monitor.verified(session, { type: 'compaction/end', data: { compactionId: 'next' } })
assert.equal(monitor.latest.verifiedCompactionAt, monitor.latest.lastCompaction.at)
assert.equal(monitor.latest.warning, null)
assert.doesNotMatch(JSON.stringify([monitor.latest, warnings]), /private-/)
assert.equal(invocations, 0)
const previousProof = monitor.latest.verifiedCompactionAt
const numbered = (seq, type, compactionId) => monitor.event(session, { seq, type, data: { compactionId } })
numbered(102, 'compaction/start', 'private-102')
numbered(101, 'compaction/start', 'private-101')
numbered(101, 'compaction/end', 'private-102')
assert.equal(monitor.latest.lastCompaction.result, 'started')
numbered(103, 'compaction/end', 'private-102')
assert.equal(monitor.latest.lastCompaction.result, 'ended')
numbered(102, 'compaction/start', 'private-102')
assert.equal(monitor.latest.lastCompaction.result, 'ended')
assert.equal(monitor.latest.verifiedCompactionAt, previousProof)
assert.doesNotMatch(JSON.stringify([monitor.latest, warnings]), /private-/)
const nativePreset = services.agentPresets
services.agentPresets = { serviceFor: () => undefined }
services.commands = { find: () => undefined }
step()
assert.equal(monitor.latest.compactionService, 'absent')
assert.equal(monitor.latest.autoCompaction, 'unknown')
assert.equal(monitor.latest.warning, 'unavailable')
assert.doesNotMatch(warnings.at(-1), /compact/)
services.agentPresets = { serviceFor() { throw Error('unloaded') } }
step()
assert.equal(monitor.latest.compactionService, 'unknown')
assert.equal(monitor.latest.autoCompaction, 'unknown')
assert.equal(monitor.latest.warning, null)
services.agentPresets = nativePreset
step()
assert.equal(monitor.latest.compactionService, 'available')
const other = { session: { id: session.id }, ctx: { get() { throw Error('unloading') } } }
monitor.step(other)
assert.equal(monitor.latest.autoCompaction, 'unknown')
assert.equal(monitor.latest.compactCommand, null)
assert.equal(monitor.latest.ratio, null)
assert.equal(monitor.latest.lastCompaction, null)
assert.equal(monitor.forSession(session).autoCompaction, 'enabled')
monitor.release(session)
assert.equal(monitor.forSession(session), undefined)
monitor.release(other.session)
assert.equal(monitor.latest, null)
// The pre-step delta is absent from the host surface until the request is built.
const priced = { config: { auto: true, thresholdRatio: 0.8, headroomTokens: 65536,
  modelPolicies: [{ ...route, thresholdRatio: 0.65 }] } }
services.agentPresets = { serviceFor: () => priced }
services.tokenMeter.estimateMessage = value => value.price
services.tokenMeter.measure = () => ({ totalTokens: projected, baseline: { kind: 'estimated' } })
projected = 510000
monitor.step(active, route, [{ price: 90000 }])
assert.equal(monitor.latest.pendingTokens, 90000)
assert.equal(monitor.latest.projectedTokens, 600000)
assert.equal(monitor.latest.thresholdTokens, 681574)
assert.equal(monitor.latest.capacity, 'near')
projected = 680000
monitor.step(active, route, [{ price: 3000 }])
assert.equal(monitor.latest.capacity, 'compact')
projected = 680000
for (let i = 0; i < 300; i++) monitor.step(active, route, [{ price: 115000 }])
assert.equal(monitor.latest.capacity, 'insufficient')
assert.equal(monitor.latest.projectedTokens, 795000)
monitor.step(active, route, [{ price: 810000 }])
assert.match(warnings.at(-1), /拆分/)
projected = 2000
monitor.event(session, { type: 'tool/result' })
assert.equal(monitor.latest.projectedTokens, 2000)
assert.equal(monitor.latest.pendingTokens, 0)
const request = { ...route, maxTokens, messages: [{ role: 'user', content: 'private-prompt' }] }
// Include the priced surface once. Tool definitions and the attachment adjustment
// describe existing host costs, not extra input to charge.
services.tokenMeter.measure = () => ({ totalTokens: 2110, surfaceTokens: 2000,
  baseline: { kind: 'estimated' }, nodes: [
    { seq: 1, tokens: 1750, heuristicTokens: 1750 },
    { seq: 2, tokens: 250, heuristicTokens: 50 },
  ] })
const pricedStep = monitor.step(active, route, [{ price: 90 }])
assert.equal(pricedStep.projectedTokens, 2200)
assert.equal(pricedStep.measuredTokens, 2110)
assert.equal(pricedStep.basis, 'estimated')
assert.equal(pricedStep.toolSchemaTokens, 110)
assert.equal(pricedStep.attachmentDeltaTokens, 200)
assert.match(pricedStep.routeKey, /^[a-f0-9]{12}$/)
monitor.beforeRequest(session, { ...request, maxTokens: 300000 })
assert.equal(monitor.latest.reservedOutput, 300000)
assert.equal(monitor.latest.availableInput, 748576)
assert.equal(monitor.latest.projectedTokens, 2110)
assert.equal(monitor.latest.pendingTokens, 0)
assert.equal(monitor.latest.routeKey, pricedStep.routeKey)
services.tokenMeter.measure = () => ({ totalTokens: 4000, surfaceTokens: 2000,
  baseline: { kind: 'usage', usage: { text: 'private-baseline' } }, nodes: [{ tokens: 2000, heuristicTokens: 2100 }] })
step()
assert.equal(monitor.latest.basis, 'usage-delta')
assert.equal(monitor.latest.toolSchemaTokens, null)
assert.equal(monitor.latest.attachmentDeltaTokens, -100)
assert.equal(monitor.latest.projectedTokens, 4000)
assert.doesNotMatch(JSON.stringify(monitor.latest), /private-/)
step({ ...route, model: 'private-next' })
assert.equal(monitor.latest.measuredTokens, null)
assert.equal(monitor.latest.routeKey, null)
assert.equal(monitor.latest.basis, 'unknown')
services.tokenMeter.measure = () => { throw Error('private-failure') }
services.tokenMeter.contextPressure = () => ({ projectedTokens: 3000, pressureTokens: 150000 })
step()
assert.equal(monitor.latest.basis, 'projection')
assert.equal(monitor.latest.projectedTokens, 3000)
assert.equal(monitor.latest.attachmentDeltaTokens, null)
services.tokenMeter.contextPressure = () => ({ pressureTokens: 123 })
// A missing per-message estimate must not hide a large pending user request.
const largeText = { role: 'user', content: [{ type: 'text', text: '大'.repeat(300000) }] }
const approximate = monitor.step(active, route, [largeText])
assert.equal(approximate.warning, 'oversized')
assert.equal(approximate.projectedTokens, null, 'unmeasured history stays unknown')
assert.ok(approximate.pendingTextBytes >= 900000)
assert.equal(approximate.pendingTokens, approximate.pendingTextBytes)
assert.match(warnings.at(-1), /估算.*拆分/)
services.tokenMeter.measure = () => ({ totalTokens: 2000 })
const mixed = monitor.step(active, route, [{ price: 70 }, { role: 'user', content: 'private-新消息' }])
assert.ok(mixed.pendingTextBytes >= Buffer.byteLength('private-新消息'))
assert.equal(mixed.projectedTokens, 2070 + mixed.pendingTextBytes)
assert.doesNotMatch(JSON.stringify([mixed, warnings]), /private-/)
services.tokenMeter.estimateMessage = () => { throw Error('private-pricing') }
const image = { role: 'user', content: [{ type: 'image' }] }
assert.equal(monitor.step(active, route, [image]).pendingTokens, null)
const incomplete = monitor.step(active, route, [image, largeText])
assert.equal(incomplete.pendingTokens, null)
assert.equal(incomplete.projectedTokens, null)
assert.equal(incomplete.warning, 'oversized')
assert.equal(monitor.step(active, route, [image]).capacity, 'unknown')
monitor.beforeRequest(session, request)
assert.equal(monitor.latest.projectedTokens, 2000)
assert.equal(monitor.latest.pendingTextBytes, 0)
services.tokenMeter.measure = () => { throw Error('private-failure') }
const plain = { ...request, system: 'private-system', tools: [{ name: 'private-fn' }] }
monitor.beforeRequest(session, plain)
assert.equal(monitor.latest.basis, 'text-bytes')
assert.ok(monitor.latest.projectedTokens > Buffer.byteLength(plain.system + plain.messages[0].content))
assert.equal(monitor.latest.measuredTokens, null)
assert.equal(monitor.latest.toolSchemaTokens, null)
assert.doesNotMatch(JSON.stringify(monitor.latest), /private-/)
monitor.beforeRequest(session, { ...plain, messages: [{ role: 'user', content: [{ type: 'image' }] }] })
assert.equal(monitor.latest.basis, 'unknown')
assert.equal(monitor.latest.projectedTokens, null)
monitor.beforeRequest(session, { ...plain, messages: [{ role: 'user', content: [{ type: 'text', text: '大'.repeat(300000) }] }] })
assert.equal(monitor.latest.capacity, 'insufficient')
// Tool calls and unpriced attachments must not hide a large tool result.
const call = { role: 'assistant', content: [
  { type: 'tool-call', name: 'inspect', id: 'test', arguments: '{"path":"private-path"}' },
] }
const result = { ...largeText, role: 'tool', toolCallId: 'test' }
const huge = { ...plain, messages: [call, result] }
let saved = 0
const save = () => { saved++ }
monitor.beforeRequest(session, plain)
monitor.beforeRequest(session, huge, save)
assert.equal(monitor.latest.capacity, 'insufficient', 'tool arguments must not cancel text fallback')
assert.equal(monitor.latest.basis, 'text-bytes')
assert.equal(saved, 1)
monitor.beforeRequest(session, { ...huge, messages: [image, call, result] }, save)
assert.equal(monitor.latest.projectedTokens, null)
assert.equal(monitor.latest.remainingTokens, null)
assert.equal(monitor.latest.capacity, 'insufficient', 'unpriced earlier attachment')
assert.ok(monitor.latest.partialTokens >= 900000)
assert.equal(saved, 1)
const mixedTool = { ...result, content: [...image.content, ...result.content] }
monitor.beforeRequest(session, { ...plain, messages: [call, mixedTool] })
assert.equal(monitor.latest.capacity, 'insufficient', 'mixed tool result')
assert.equal(monitor.latest.projectedTokens, null)
assert.equal(monitor.step(active, route, [mixedTool]).warning, 'oversized')
assert.doesNotMatch(JSON.stringify([monitor.latest, warnings]), /private-/)
services.tokenMeter.measure = () => ({ totalTokens: 680000 })
const partial = monitor.step(active, route, [image, { role: 'tool', content: 'x'.repeat(115000) }])
assert.equal(partial.capacity, 'insufficient', 'measured surface and known pending text')
assert.equal(partial.projectedTokens, null)
assert.equal(partial.ratio, null)
assert.ok(partial.partialTokens >= 795000)
monitor.beforeRequest(session, huge)
assert.equal(monitor.latest.projectedTokens, 680000, 'meter already includes the result')
assert.equal(monitor.latest.partialTokens, null)
services.tokenMeter.measure = () => ({ totalTokens: projected })
const finish = code => ({ type: 'finish', reason: { kind: 'error', failure: { code } } })
for (const code of ['BAD_REQUEST', 'RATE_LIMIT', 'UNAUTHORIZED', 'TIMEOUT', 'ABORTED']) {
  const attempt = monitor.beforeRequest(session, request)
  assert.equal(attempt.blocked, false)
  attempt.observe(finish(code))
}
const overflow = finish('CONTEXT_WINDOW_EXCEEDED')
let checkpoints = 0
const onPressure = () => { checkpoints++ }
projected = 1200
step()
monitor.beforeRequest(session, request, onPressure).observe(finish('BAD_REQUEST'))
assert.equal(checkpoints, 0)
projected = 700000
monitor.beforeRequest(session, request, onPressure).observe(finish('TIMEOUT'))
assert.equal(checkpoints, 1, 'the committed header can be the first high reading')
monitor.beforeRequest(session, request, onPressure).observe(finish('TIMEOUT'))
assert.equal(checkpoints, 1, 'repeated high requests do not duplicate snapshots')
projected = 1200
step()
monitor.beforeRequest(session, request, onPressure).observe(overflow)
assert.equal(checkpoints, 2, 'save on an unexpected overflow before waiting for turn/end')
assert.equal(monitor.latest.remainingTokens, null)
assert.equal(monitor.latest.ratio, null)
assert.equal(monitor.latest.projectedTokens, 1200)
assert.equal(monitor.latest.warning, 'overflow')
// The final session event may report cancellation, wrapper failure, or
// no reason even though the chat stream already confirmed the overflow.
for (const reason of [undefined, { kind: 'cancelled' }, { kind: 'error', error: { code: 'TIMEOUT' } }]) {
  event('turn/end', { reason })
  assert.equal(monitor.latest.warning, 'overflow')
  assert.equal(monitor.latest.remainingTokens, null)
  assert.equal(monitor.latest.ratio, null)
}
const alternateHeader = session.requestHeader
const alternateContext = session.requestContext
session.requestHeader = () => ({ config: { ...route, provider: 'other', maxTokens } })
session.requestContext = () => ({ ...route, provider: 'other', contextWindow: 1048576 })
event('turn/end', {})
assert.equal(monitor.latest.warning, null, 'route switch cannot inherit a different provider refusal')
session.requestHeader = alternateHeader
session.requestContext = alternateContext
services.commands.find = (agent, key) => agent === active && key === 'compact' ? {} : undefined
assert.equal(monitor.beforeRequest(session, request).blocked, true)
assert.equal(monitor.latest.compactCommand, true)
const blockedReason = () => blockedInputMessage(monitor.forSession(session))
assert.match(blockedReason(), /未重复发送.*\/compact/)
event('compaction/start', { compactionId: 'interrupted' })
assert.match(blockedReason(), /尚未确认压缩结束/)
assert.doesNotMatch(blockedReason(), /\/compact/)
assert.equal(monitor.latest.remainingTokens, null)
const beforeFailure = warnings.length
event('compaction/end', { compactionId: 'interrupted', error: 'private-summary' })
assert.equal(monitor.latest.lastCompaction.result, 'failed')
assert.equal(monitor.latest.warning, 'overflow')
assert.equal(warnings.length, beforeFailure + 1, 'a failed recovery is new information even if pressure stays high')
assert.match(warnings.at(-1), /超限.*压缩失败.*拆分.*保存检查点/)
assert.doesNotMatch(warnings.at(-1), /private-|\/compact|估算输入/)
event('compaction/end', { compactionId: 'interrupted', error: 'private-summary' })
event('turn/end', {})
assert.equal(warnings.length, beforeFailure + 1)
assert.equal(monitor.latest.remainingTokens, null)
step()
assert.equal(monitor.latest.warning, 'failed')
assert.equal(monitor.beforeRequest(session, request).blocked, true)
assert.equal(monitor.latest.warning, 'overflow')
assert.equal(monitor.latest.remainingTokens, null)
assert.doesNotMatch(warnings.slice(beforeFailure).join(' '), /\/compact|private-/)
assert.equal(warnings.length, beforeFailure + 1, 'resampling and refusing the same request are not new failures')
assert.equal(monitor.latest.lastCompaction.overflowRecovery, true)
assert.match(blockedReason(), /未重复发送.*压缩失败.*拆分输入.*新会话/)
assert.doesNotMatch(blockedReason(), /private-|\/compact|请压缩/)
assert.doesNotMatch(blockedInputMessage(undefined), /compact|压缩/)
services.commands.find = () => undefined
event('compaction/start', { compactionId: 'restored' })
event('compaction/end', { compactionId: 'restored' })
assert.equal(monitor.latest.remainingTokens, null, 'unverified end cannot attest to recovery')
monitor.verified(session, { type: 'compaction/end', data: { compactionId: 'restored' } })
assert.equal(monitor.latest.remainingTokens, 792576 - projected)
assert.equal(monitor.beforeRequest(session, structuredClone(request)).blocked, true)
event('turn/end', { reason: { kind: 'error', error: { code: 'BAD_REQUEST' } } })
assert.equal(monitor.latest.warning, 'overflow', 'local retry refusal keeps the known overflow')
assert.match(blockedReason(), /未重复发送.*拆分输入/)
assert.doesNotMatch(blockedReason(), /compact|压缩失败/)
assert.equal(monitor.beforeRequest(session, { ...request, purpose: 'compaction' }), undefined)
assert.equal(monitor.beforeRequest(session, { ...request, purpose: 'session-title' }), undefined)
const failover = { ...request, provider: 'another' }
const secondRoute = monitor.beforeRequest(session, failover)
assert.equal(secondRoute.blocked, false)
secondRoute.observe(overflow)
assert.equal(monitor.beforeRequest(session, request).blocked, true)
assert.equal(monitor.beforeRequest(session, failover).blocked, true)
const shorter = monitor.beforeRequest(session, { ...request, messages: [{ role: 'user', content: 'short' }] })
assert.equal(shorter.blocked, false)
shorter.observe(finish('TIMEOUT'))
event('turn/end', { reason: { kind: 'error', error: { code: 'TIMEOUT' } } })
assert.equal(monitor.latest.warning, null, 'the shorter request has no confirmed overflow')
assert.equal(monitor.latest.remainingTokens, 792576 - projected)
assert.equal(monitor.beforeRequest(session, request).blocked, true)
const fresh = monitor.beforeRequest(session, { ...request, messages: [{ role: 'user', content: 'next turn' }] })
fresh.observe({ type: 'finish', reason: { kind: 'stop' } })
assert.equal(monitor.beforeRequest(session, request).blocked, false)
assert.equal(monitor.latest.remainingTokens, 792576 - projected)
assert.equal(monitor.beforeRequest(session, failover).blocked, false)
assert.equal(monitor.beforeRequest(session, { ...request, messages: [] }).blocked, false)
// Two registered streams can finish out of order in the same session.
const primary = monitor.beforeRequest(session, request)
const backup = monitor.beforeRequest(session, failover)
primary.observe(overflow)
assert.notEqual(monitor.latest.warning, 'overflow', 'old route must not replace the active snapshot')
backup.observe(finish('TIMEOUT'))
assert.equal(monitor.beforeRequest(session, request).blocked, true, 'an overlapping failure must not erase the first overflow')
const retry = monitor.beforeRequest(session, failover)
primary.observe({ type: 'finish', reason: { kind: 'stop' } })
assert.equal(monitor.beforeRequest(session, request).blocked, true, 'duplicate terminal events cannot clear other attempts')
retry.observe(overflow)
assert.equal(monitor.beforeRequest(session, failover).blocked, true)
const old = monitor.beforeRequest(session, { ...request, messages: [{ role: 'user', content: 'earlier' }] })
const later = monitor.beforeRequest(session, { ...request, messages: [] })
later.observe({ type: 'finish', reason: { kind: 'stop' } })
old.observe(overflow)
assert.equal(monitor.beforeRequest(session, { ...request, messages: [{ role: 'user', content: 'earlier' }] }).blocked, false)
assert.equal(monitor.beforeRequest(session, request).blocked, false)
const cancelled = new AbortController()
const cancelledStream = monitor.beforeRequest(session, { ...request, signal: cancelled.signal })
const current = monitor.beforeRequest(session, failover)
cancelled.abort()
current.observe(overflow)
cancelledStream.observe(overflow)
assert.equal(monitor.beforeRequest(session, request).blocked, false)
assert.equal(monitor.beforeRequest(session, failover).blocked, true)
function assembled(turn, revision = 1, contactId = 'owner') {
  const requestId = 'generated-' + turn
  const text = 'memory ' + requestId + ' turn ' + turn
  const message = { role: 'user', content: [{ type: 'text', text }],
    source: { kind: 'psyche-memory', psyche: { injection: 'memory-context', requestId } } }
  const manifest = { requestId, contactId, turn, items: [{ artifactId: 'same', revision, contentHash: 'private-hash' }],
    messageHash: createHash('sha256').update(text).digest('hex') }
  return { message, manifest }
}
const retryMemory = ({ message, manifest }, user = request.messages[0]) =>
  monitor.beforeRequest(session, { ...request, messages: [user, message] }, undefined, [manifest])
retryMemory(assembled(1)).observe(overflow)
assert.equal(retryMemory(assembled(2)).blocked, true)
assert.equal(retryMemory(assembled(2, 2)).blocked, false)
assert.equal(retryMemory(assembled(2, 1, 'other')).blocked, false)
assert.equal(retryMemory(assembled(2), { role: 'user', content: '用户更改了目标' }).blocked, false)
const copy = assembled(2)
copy.message.source = { kind: 'user' }
assert.equal(retryMemory(copy).blocked, false)
const changed = assembled(2)
changed.message.content[0].text += '附加内容'
assert.equal(retryMemory(changed).blocked, false)
assert.equal(retryMemory({ ...assembled(2), manifest: undefined }).blocked, false)
const stale = monitor.beforeRequest(session, { ...request, messages: [] })
monitor.release(session)
step()
stale.observe(overflow)
assert.equal(monitor.beforeRequest(session, request).blocked, false)
assert.equal(monitor.latest.warning, null)
assert.equal(invocations, 0)
assert.doesNotMatch(JSON.stringify(monitor.latest), /private-/)
const retryAfterAgentReplacement = monitor.beforeRequest(session, request)
retryAfterAgentReplacement.observe(overflow)
assert.equal(monitor.beforeRequest(session, request).blocked, true)
const differentPendingRequest = monitor.beforeRequest(session, { ...request, messages: [{ role: 'user', content: 'new input' }] })
const replacementAgent = { session, ctx: { get: key => services[key] } }
monitor.step(replacementAgent, route)
differentPendingRequest.observe(overflow)
assert.equal(monitor.beforeRequest(session, request).blocked, true, 'same-session Agent replacement preserves exact overflow guard')
assert.equal(monitor.beforeRequest(session, { ...request, messages: [{ role: 'user', content: 'new input' }] }).blocked, false,
  'different input remains eligible after Agent replacement and an old stream is fenced')
// A terminal rc.5 context refusal can close the iterator before a finish chunk.
{
  const watch = new HostContextMonitor(() => {})
  const fresh = () => { watch.release(session); watch.step(active, route) }
  const run = async (failure, chunks = [], signal) => {
    const result = watch.beforeRequest(session, { ...request, signal })
    assert.equal(result.blocked, false)
    const source = async function* () { yield* chunks; throw failure }
    const out = []
    await assert.rejects(async () => {
      for await (const chunk of observeChatStream(source, result)) out.push(chunk)
    }, e => e === failure)
    assert.deepEqual(out, chunks)
    return watch.beforeRequest(session, request).blocked
  }
  const refusal = Object.assign(new Error('private-refusal'), { code: 'CONTEXT_WINDOW_EXCEEDED' })
  fresh()
  assert.equal(await run(refusal, [{ type: 'text', text: 'private-response' }]), true)
  assert.doesNotMatch(JSON.stringify(watch.latest), /private-/)
  assert.equal(watch.beforeRequest(session, { ...request, model: 'another' }).blocked, false)
  for (const failure of [new Error('maximum context length'), { code: 'TIMEOUT' }, { code: 'RATE_LIMIT' },
      { get code() { throw new Error('untrusted') } }]) {
    fresh()
    assert.equal(await run(failure), false)
  }
  fresh()
  assert.equal(await run(refusal, [{ type: 'finish', reason: { kind: 'stop' } }]), false)
  fresh()
  const aborted = new AbortController()
  aborted.abort()
  const attempt = watch.beforeRequest(session, request)
  const cancel = async function* () { throw refusal }
  await assert.rejects(async () => {
    for await (const chunk of observeChatStream(cancel, attempt, aborted.signal)) assert.fail(String(chunk))
  }, e => e === refusal)
  assert.equal(watch.beforeRequest(session, request).blocked, false)
}
console.log('Context pressure PASS: preset, reserve, overflow, same-session Agent replacement, compaction pairing, isolation and redaction')

await lateEvents(HostContextMonitor, session)

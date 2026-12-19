import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { PSYCHE_API_METHODS, PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'
import { Core, openDatabase } from 'dsh-psyche-core'
import { createQqParticipant, QQ_PARTICIPANT_ID, readQqChannelActivation } from 'dsh-psyche-qq'
import qqPlugin from 'dsh-psyche-qq/plugin'
import { defineParticipant } from '../packages/sdk/dist/index.js'
import { createVideoParticipant } from 'dsh-psyche-video/plugin'
import { createWebParticipant } from 'dsh-psyche-web'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { importEcosystemSubtitles, importEcosystemWebPage } from '../dist/lib/ecosystem-web-intake.js'
import { bindDshPageReader } from '../dist/lib/ecosystem-dsh-tools.js'
import { oneBotFixture } from './helpers/proactive-onebot.mjs'

import { participant as settingsParticipant } from './helpers/settings-participant.mjs'

const web = PSYCHE_PROTOCOLS.intake
const state = PSYCHE_PROTOCOLS.state
function offer(id, supports, activate, requires = [], permissions = [{ name: 'capability.public', scope: 'public' }]) {
  return {
    manifest: {
      $schema: 'https://example.invalid/dsh-plugin-0.15.schema.json', manifestVersion: '0.15',
      id, name: id, version: '1.0.0', facets: { host: { entry: 'dist/host.js', apiVersion: 'v1alpha1' } },
      permissions, requires: { contracts: requires },
      contributes: { 'x-psyche.capabilities': supports.map(([protocol, operation], index) => ({
        ...protocol, id: `${id}.offer-${index}`, name: `offer-${index}`, spec: { operations: [operation] },
      })) },
    },
    activate,
  }
}

async function mediaDependencyTests() {
  const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true })
  const register = participant => runtime.register(participant).registrationId
  const item = id => runtime.list(true).find(row => row.id === id)
  let context
  const consumer = defineParticipant({ id: 'example.timeline', name: 'Timeline', entry: 'timeline.mjs', version: '1.0.0',
    requires: [{ domain: 'media', operations: ['video-coverage'] }], operations: { state: ['report'] },
    activate(ctx) {
      context = ctx
      return { state: { report: () => ctx.requestPublic(PSYCHE_PROTOCOLS.media, 'video-coverage', [{ fromMs: 30, toMs: 205 }]) } }
    },
  })
  try {
    const media = PSYCHE_PROTOCOLS.media
    const ownerOnly = register(offer('fixture.private-media', [[media, 'transcribe-preview']], () => ({ invoke: () => null })))
    await runtime.authorize(ownerOnly, 1)
    const capability = item(ownerOnly).capabilities[0]
    assert.deepEqual(capability.operations, ['transcribe-preview'])
    assert.deepEqual(capability.dependencyOperations, [])
    const legacy = register(offer('fixture.legacy-media', [[state, 'report']], ctx => ({
      invoke: () => ctx.discoverPublic(),
    }), [media]))
    await assert.rejects(runtime.authorize(legacy, 1), /DEPENDENCY_UNAVAILABLE/)
    const remote = runtime.register(offer('fixture.remote-media', [[state, 'report']], ctx => ({
      invoke: () => ctx.discoverPublic(),
    }), [media]), false, 'a'.repeat(64)).registrationId
    const local = runtime.register(offer('fixture.local-media', [[media, 'local-thumbnail']], () => ({ invoke: () => null })))
    await runtime.authorize(local.registrationId, 1)
    assert.deepEqual(item(remote).requires[0].allowedOperations, ['normalize-subtitles', 'video-coverage'])
    await assert.rejects(runtime.authorize(remote, 1), /DEPENDENCY_UNAVAILABLE/)
    const subtitles = register(createWebParticipant())
    await runtime.authorize(subtitles, 1)
    await runtime.authorize(remote, 1)
    assert.equal(item(remote).diagnostics.bindings[0].providerId, subtitles)
    await local.dispose()
    await runtime.authorize(legacy, 1)
    assert.equal(item(legacy).diagnostics.bindings[0].providerId, subtitles)
    const found = await runtime.invokePublic(legacy, item(legacy).instanceId, state, 'report', null)
    assert.deepEqual(found.output[0].operations, ['normalize-subtitles'])
    const id = register(consumer)
    await assert.rejects(runtime.authorize(id, 1), /DEPENDENCY_UNAVAILABLE/)
    const video = register(createVideoParticipant())
    await runtime.authorize(video, 1)
    await assert.rejects(runtime.authorize(id, 1, undefined, [{ ...PSYCHE_PROTOCOLS.media, providerId: subtitles,
      instanceId: item(subtitles).instanceId, revision: item(subtitles).revision }]), /PROVIDER_CONFLICT/)
    await runtime.authorize(id, 1)
    assert.equal(item(id).diagnostics.bindings[0].providerId, video)
    assert.deepEqual(context.discoverPublic()[0].operations, ['video-coverage'])
    await assert.rejects(context.requestPublic(PSYCHE_PROTOCOLS.media, 'normalize-subtitles', null), /NOT_DECLARED/)
    const result = await runtime.invokePublic(id, item(id).instanceId, state, 'report', null)
    assert.equal(result.output.durationMs, 175)
    await runtime.revoke(video, item(video).revision)
    await assert.rejects(runtime.invokePublic(id, item(id).instanceId, state, 'report', null), /ACTIVATION_EXPIRED/)
    assert.equal(item(subtitles).status, 'active')
  } finally {
    await runtime.dispose()
  }
}

async function retirementTests() {
  const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true, cleanupTimeoutMs: 20 })
  const current = id => runtime.list().find(item => item.id === id)
  const peer = runtime.register(createQqParticipant(), false, 'fixture-remote-identity')
  await runtime.authorize(peer.registrationId, current(peer.registrationId).revision)
  assert.equal(runtime.localChannel(QQ_PARTICIPANT_ID, false), null)
  await peer.dispose()
  const events = []
  let release
  let enter
  const entered = new Promise(resolve => { enter = resolve })
  const participant = offer('fixture.retire-pending', [[state, 'report']], context => {
    context.addCleanup(() => { events.push('cleanup') })
    return { invoke({ signal }) {
      signal.addEventListener('abort', () => events.push('abort'), { once: true })
      enter()
      return new Promise(resolve => { release = () => { events.push('task completed'); resolve('late') } })
    } }
  })
  const registration = runtime.register(participant)
  const id = registration.registrationId
  await runtime.authorize(id, current(id).revision)
  const late = assert.rejects(runtime.invokePublic(id, current(id).instanceId, state, 'report', null), /TASK_CANCELLED/u)
  await entered
  await Promise.all([registration.dispose(), delay(30)])
  await late
  assert.equal(current(id).status, 'quarantined')
  const isolated = runtime.list(true).find(item => item.id === id)
  assert.equal(isolated.diagnostics.inFlight, 1)
  assert.equal(isolated.diagnostics.cleanupPending, 1)
  assert.equal(isolated.readiness, 'inactive')
  assert.equal(current(id).reason, 'ECOSYSTEM_DRAIN_TIMEOUT')
  assert.deepEqual(events, ['abort'])
  assert.throws(() => runtime.register(participant), /PARTICIPANT_EXISTS/u)
  const retry = runtime.retryCleanup(id, current(id).revision)
  release()
  await retry
  assert.deepEqual(events, ['abort', 'task completed', 'cleanup'])
  assert.equal(current(id), undefined)

  const enteredDependency = Promise.withResolvers()
  const finishDependency = Promise.withResolvers()
  const source = runtime.register(offer('fixture.source', [[state, 'report']], () => ({
    invoke({ signal }) {
      enteredDependency.resolve(signal)
      return finishDependency.promise
    },
  })))
  await runtime.authorize(source.registrationId, 1)
  let requester
  const consumer = runtime.register(offer('fixture.requester', [[web, 'read']], context => {
    requester = context
    context.addCleanup(() => { events.push('consumer cleanup') })
    return { invoke: () => null }
  }, [state]))
  const consumerId = consumer.registrationId
  await runtime.authorize(consumerId, 1)
  const calls = Array.from({ length: 4 }, () =>
    assert.rejects(requester.requestPublic(state, 'report', null), /TASK_CANCELLED/))
  const signal = await enteredDependency.promise
  const diagnostics = id => runtime.list(true).find(item => item.id === id).diagnostics
  assert.equal(diagnostics(consumerId).outgoing, 4)
  assert.equal(diagnostics(source.registrationId).inFlight, 4)
  await assert.rejects(requester.requestPublic(state, 'report', null), /BUSY/)
  await Promise.all([consumer.dispose(), delay(30), ...calls])
  assert.ok(signal.aborted)
  assert.equal(current(consumerId).status, 'quarantined')
  assert.equal(diagnostics(consumerId).outgoing, 4)
  assert.ok(!events.includes('consumer cleanup'))
  assert.equal(current(source.registrationId).status, 'active')
  const retryConsumer = runtime.retryCleanup(consumerId, current(consumerId).revision)
  finishDependency.resolve('late')
  await retryConsumer
  assert.equal(current(consumerId), undefined)
  assert.equal(diagnostics(source.registrationId).inFlight, 0)
  assert.equal(events.filter(event => event === 'consumer cleanup').length, 1)
  await source.dispose()

  let attempts = 0
  const failing = runtime.register(offer('fixture.retire-retry', [[state, 'report']], context => {
    context.addCleanup(() => { events.push('earlier cleanup') })
    context.addCleanup(() => { if (++attempts === 1) throw new Error('transient'); events.push('retried cleanup') })
    context.addCleanup(() => { events.push('last cleanup') })
    return { invoke: () => null }
  }))
  const retained = failing.registrationId
  await runtime.authorize(retained, current(retained).revision)
  await runtime.revoke(retained, current(retained).revision)
  assert.equal(current(retained).reason, 'ECOSYSTEM_CLEANUP_FAILED')
  assert.equal(current(retained).status, 'quarantined')
  await assert.rejects(runtime.authorize(retained, current(retained).revision), /BUSY/u)
  await runtime.retryCleanup(retained, current(retained).revision)
  assert.deepEqual(events.slice(-3), ['last cleanup', 'retried cleanup', 'earlier cleanup'])
  assert.equal(current(retained).status, 'discovered')
  await runtime.dispose()
}

let ready = false
const runtime = new EcosystemRuntime({ ready: () => ready, permits: (component, permission, builtIn) =>
  permission !== 'channel.qq' || (component === QQ_PARTICIPANT_ID && !builtIn) })
const find = id => runtime.list().find(row => row.id === id)
const grant = async id => { await runtime.authorize(id, find(id).revision); return find(id) }
const removeGrant = async id => runtime.revoke(id, find(id).revision)
const dir = mkdtempSync(join(tmpdir(), 'psyche-ecosystem-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3') })
const core = new Core({ db, config: {}, dataDir: dir })
const host = new Context()
const manifest = offer('fixture.state-provider', [[state, 'report']], context => {
  context.addCleanup(() => { cleaned++ })
  return { invoke: () => ({ ready: true }) }
})
let cleaned = 0

try {
  await mediaDependencyTests()
  await retirementTests()
  assert.equal(PSYCHE_API_METHODS.length, 19)
  assert.deepEqual(Object.keys(runtime.service), ['register'])
  assert.throws(() => runtime.service.register(manifest), /ECOSYSTEM_NOT_READY/)
  ready = true
  for (const broken of [{ defaultValue: 'not-a-number' }, { visibleWhen: { key: 'missing', equals: true } }]) {
    const invalid = settingsParticipant()
    Object.assign(invalid.fields[3], broken)
    assert.throws(() => runtime.service.register(invalid), /INVALID_ECOSYSTEM/)
  }
  const extension = settingsParticipant()
  let toggleSettings
  const originalActivate = extension.activate
  extension.activate = context => {
    toggleSettings = available => context.setAvailable(PSYCHE_PROTOCOLS.settings, available)
    return originalActivate(context)
  }
  const registration = runtime.service.register(extension)
  const form = await grant(registration.registrationId)
  const read = () => runtime.settings(form.id, form.instanceId)
  const write = (key, value) => runtime.writeSetting(form.id, form.instanceId, find(form.id).revision, key, value)
  assert.equal((await read()).fields.some(field => field.key === 'size'), false)
  await assert.rejects(write('state', '改写'), /READ_ONLY/)
  await assert.rejects(write('size', 12), /REVISION_CONFLICT/)
  await write('details', true)
  assert.equal((await read()).fields.find(field => field.key === 'size').group, '显示')
  await write('size', 16)
  await assert.rejects(write('size', 25), /INVALID_ECOSYSTEM_VALUE/)
  await write('title', '新的标题')
  await assert.rejects(write('title', 'x'.repeat(13)), /INVALID_ECOSYSTEM_VALUE/)
  await write('selected', ['two', 'one'])
  await assert.rejects(write('selected', ['two', 'two']), /INVALID_ECOSYSTEM_VALUE/)
  await write('primary', 'two')
  await write('quiet', '20:00-06:30')
  await assert.rejects(write('quiet', '24:00-06:30'), /INVALID_ECOSYSTEM_VALUE/)
  await assert.rejects(write('quiet', '06:30-06:30'), /INVALID_ECOSYSTEM_VALUE/)
  assert.deepEqual(extension.values, { credential: '', resource: '', state: '本机运行', title: '新的标题', details: true, size: 16,
    primary: 'two', selected: ['one', 'two'], quiet: '20:00-06:30' })
  assert.equal(find(form.id).readiness, 'ready')
  toggleSettings(false)
  assert.equal(find(form.id).fields.length, 0)
  assert.equal(find(form.id).canWriteSettings, false)
  assert.equal(find(form.id).readiness, 'unavailable')
  await assert.rejects(read(), /ACTIVATION_EXPIRED/)
  toggleSettings(true)
  assert.equal(find(form.id).readiness, 'ready')
  assert.equal((await read()).fields.length > 0, true)
  const refs = extension.references
  const credential = refs.credential[0].value
  const resource = refs.resource[0].value
  await assert.rejects(write('credential', 'raw-value'), /INVALID_ECOSYSTEM_VALUE/)
  await assert.rejects(write('resource', 'C:/example.txt'), /INVALID_ECOSYSTEM_VALUE/)
  await assert.rejects(write('resource', credential), /REFERENCE_EXPIRED/)
  await write('credential', credential)
  await write('resource', resource)
  assert.equal((await read()).fields.find(field => field.key === 'resource').application, 'restart')
  refs.resource = []
  await assert.rejects(write('resource', resource), /REFERENCE_EXPIRED/)
  await write('resource', '')
  await write('credential', '')
  extension.values.details = false
  await assert.rejects(write('size', 15), /REVISION_CONFLICT/)
  assert.equal(extension.values.size, 16)
  await registration.dispose()
  const basic = runtime.service.register(manifest)
  assert.equal(find(basic.registrationId).status, 'discovered')
  await assert.rejects(runtime.invokePublic(basic.registrationId, 'unissued', state, 'report', null), /ACTIVATION_EXPIRED/)
  assert.throws(() => runtime.service.register(manifest), /PARTICIPANT_EXISTS/)

  let startedBeforeCancel = false
  const cancelled = runtime.service.register(offer('fixture.cancelled', [[state, 'report']], () => {
    startedBeforeCancel = true
    return { invoke: () => null }
  }))
  const cancelledGrant = assert.rejects(grant(cancelled.registrationId), /ACTIVATION_FAILED/)
  await removeGrant(cancelled.registrationId)
  await cancelledGrant
  assert.equal(startedBeforeCancel, false)

  const requiresState = runtime.service.register(offer('fixture.dependent', [[web, 'read']], context => ({
    invoke: () => context.requestPublic(state, 'report', null),
  }), [state]))
  await assert.rejects(grant(requiresState.registrationId), /DEPENDENCY_UNAVAILABLE/)
  const provider = await grant(basic.registrationId)
  const consumer = await grant(requiresState.registrationId)
  assert.deepEqual((await runtime.invokePublic(consumer.id, consumer.instanceId, web, 'read', null)).output, { ready: true })
  await removeGrant(provider.id)
  assert.equal(cleaned, 1)
  await assert.rejects(runtime.invokePublic(consumer.id, consumer.instanceId, web, 'read', null), /ACTIVATION_EXPIRED/)
  const renewed = await grant(provider.id)
  assert.notEqual(renewed.instanceId, provider.instanceId)
  await assert.rejects(runtime.invokePublic(provider.id, provider.instanceId, state, 'report', null), /ACTIVATION_EXPIRED/)

  const otherState = runtime.service.register(offer('fixture.other-state', [[state, 'report']], () => ({
    invoke(call) {
      if (call.input === 'fail') throw new Error('private-result-do-not-expose')
      return { ready: true, from: 'explicit' }
    },
  })))
  const alternative = await grant(otherState.registrationId)
  const dependent = requiresState.registrationId
  const route = selected => runtime.authorize(dependent, find(dependent).revision, undefined, selected)
  const binding = { ...state, providerId: alternative.id, instanceId: alternative.instanceId, revision: alternative.revision }
  await assert.rejects(grant(dependent), /AMBIGUOUS_PROVIDER/)
  await assert.rejects(route([]), /INVALID_SELECTION/)
  await assert.rejects(route([{ ...binding, revision: 0 }]), /PROVIDER_CONFLICT/)
  await assert.rejects(route([{ ...binding, instanceId: renewed.instanceId }]), /PROVIDER_CONFLICT/)
  await route([binding])
  const current = find(dependent)
  assert.deepEqual((await runtime.invokePublic(current.id, current.instanceId, web, 'read', null)).output, { ready: true, from: 'explicit' })
  const diagnostics = id => runtime.list(true).find(row => row.id === id).diagnostics
  assert.equal(diagnostics(dependent).bindings[0].providerId, alternative.id)
  assert.equal(find(dependent).diagnostics, null)
  await assert.rejects(runtime.invokePublic(alternative.id, alternative.instanceId, state, 'report', 'fail'), /private-result/)
  assert.equal(diagnostics(alternative.id).lastFailure.outcome, 'failed')
  assert.equal(JSON.stringify(runtime.list(true)).includes('private-result'), false)
  await runtime.invokePublic(alternative.id, alternative.instanceId, state, 'report', null)
  assert.equal(diagnostics(alternative.id).lastCall.outcome, 'returned')
  assert.equal(diagnostics(alternative.id).lastFailure.operation, 'report')
  assert.equal(diagnostics(alternative.id).inFlight, 0)
  await removeGrant(alternative.id)
  assert.equal(find(renewed.id).status, 'active')
  await assert.rejects(runtime.invokePublic(current.id, current.instanceId, web, 'read', null), /ACTIVATION_EXPIRED/)
  await assert.rejects(route([binding]), /PROVIDER_CONFLICT/)
  await otherState.dispose()

  const service = host.plugin({
    apply(ctx) { ctx.provide('psycheEcosystem', runtime.service) },
  })
  const external = host.plugin(qqPlugin, { enabled: false })
  for (let attempt = 0; attempt < 40 && !runtime.list().some(row => row.component === QQ_PARTICIPANT_ID); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  const discovered = runtime.list().find(row => row.component === QQ_PARTICIPANT_ID)
  assert.ok(discovered, 'QQ bundle waits for the actual Cordis service and registers its facet')
  const qq = await grant(discovered.id)
  assert.equal(runtime.channelLease(QQ_PARTICIPANT_ID, false), null)
  const settings = await runtime.settings(qq.id, qq.instanceId)
  assert.equal(settings.fields[0].value, false)
  await runtime.writeSetting(qq.id, qq.instanceId, settings.revision, 'enabled', true)
  assert.ok(runtime.channelLease(QQ_PARTICIPANT_ID, false))
  assert.equal(runtime.channelLease(QQ_PARTICIPANT_ID, true), null)
  await assert.rejects(runtime.writeSetting(qq.id, qq.instanceId, settings.revision, 'enabled', false), /REVISION_CONFLICT/)
  const localQq = runtime.localChannel(QQ_PARTICIPANT_ID, false)
  const channel = readQqChannelActivation(localQq.runtime)
  assert.ok(channel, 'the installed facet provides the actual bridge factory')
  const wire = await oneBotFixture('accepted', '39999', { standard: true })
  const qqConfig = { enabled: true, provider: 'fixture', model: 'fixture', connectionProvider: 'onebot11',
    expectedAccountId: '39999', wsUrl: wire.wsUrl, accessToken: wire.token, singleConnection: true, receiveMessages: false }
  const qqPorts = {
    host: { on: () => () => {} }, adapter: { announce() {}, forget() {}, size: () => 0 },
    logger: { info() {}, warn() {}, error() {} }, groupIntake: { policies: () => new Map(), partsText: () => '' },
    createReplyWorker() { assert.fail('there is no reply worker in the fixture') },
  }
  try {
    const bridge = channel.open(qqConfig, qqPorts)
    assert.throws(() => channel.open(qqConfig, qqPorts), /BRIDGE_BUSY/u)
    bridge.start()
    assert.ok(await bridge.transportWaitConnected(750))
    assert.deepEqual(channel.status(), { connected: true, accountVerified: true })
    const currentSetting = await runtime.settings(qq.id, qq.instanceId)
    await runtime.writeSetting(qq.id, qq.instanceId, currentSetting.revision, 'enabled', false)
    assert.equal(bridge.adminSnapshot().running, false)
    assert.equal(localQq.signal.aborted, true)
    assert.throws(() => channel.open(qqConfig, qqPorts), /PARTICIPANT_INACTIVE/u)
    const latestSetting = await runtime.settings(qq.id, qq.instanceId)
    await runtime.writeSetting(qq.id, qq.instanceId, latestSetting.revision, 'enabled', true)
    const renewed = channel.open(qqConfig, qqPorts)
    renewed.start()
    assert.ok(await renewed.transportWaitConnected(750))
    await external.dispose()
    assert.equal(renewed.adminSnapshot().running, false)
    assert.throws(() => channel.open(qqConfig, qqPorts), /PARTICIPANT_INACTIVE/u)
  } finally {
    await external.dispose()
    await wire.close()
  }
  assert.equal(runtime.channelLease(QQ_PARTICIPANT_ID, false), null)
  assert.equal(find(qq.id), undefined)
  await service.dispose()

  const result = { url: 'https://example.org/document', title: 'Test',
    text: 'Synthetic public document for the contract check.', extraction: 'text/plain', publishedAt: null }
  const normal = runtime.service.register(offer('fixture.web-provider', [[web, 'read-public-page']], () => ({
    invoke: () => result,
  })))
  const writer = await grant(normal.registrationId)
  const importOptions = { runtime, core, id: writer.id, instanceId: writer.instanceId, url: result.url,
    validateTarget: async value => value }
  const imported = await importEcosystemWebPage(importOptions)
  assert.ok(imported.imported)
  assert.equal((await importEcosystemWebPage(importOptions)).sourceId, imported.sourceId)
  assert.match(db.get('SELECT created_by FROM external_sources WHERE source_id=?', [imported.sourceId]).created_by, /^os:(?:S-1-|\d)/)
  assert.equal(db.get("SELECT json_extract(metadata,'$.provider') AS provider FROM sources WHERE source_id=?",
    [imported.sourceId]).provider, 'fixture.web-provider')

  let finish
  let called
  const invoking = new Promise(resolve => { called = resolve })
  const inFlight = runtime.service.register(offer('fixture.slow-provider', [[web, 'read-public-page']], () => ({
    invoke: () => { called(); return new Promise(resolve => { finish = resolve }) },
  })))
  const slow = await grant(inFlight.registrationId)
  const oldTask = importEcosystemWebPage({ ...importOptions, id: slow.id, instanceId: slow.instanceId })
  const rejected = assert.rejects(oldTask, /TASK_CANCELLED/)
  await invoking
  const stopping = removeGrant(slow.id)
  await rejected
  finish({ ...result, text: 'A revoked result must never be imported.' })
  await stopping
  assert.equal(db.get('SELECT COUNT(*) AS count FROM external_sources').count, 1)

  const redirect = runtime.service.register(offer('fixture.redirect-provider', [[web, 'read-public-page']], () => ({
    invoke: () => ({ ...result, url: 'https://example.org/another-document' }),
  })))
  const redirected = await grant(redirect.registrationId)
  await assert.rejects(importEcosystemWebPage({
    ...importOptions, id: redirected.id, instanceId: redirected.instanceId,
    validateTarget: async value => {
      if (value.endsWith('another-document')) await removeGrant(redirected.id)
      return value
    },
  }), /TASK_CANCELLED/)
  assert.equal(db.get('SELECT COUNT(*) AS count FROM external_sources').count, 1)

  let setAvailable
  let oldResponse
  let begin
  const began = new Promise(resolve => { begin = resolve })
  const unstable = runtime.service.register(offer('fixture.unstable-provider', [[web, 'read-public-page']], context => {
    setAvailable = context.setAvailable
    return {
      invoke() { begin(); return new Promise(resolve => { oldResponse = resolve }) },
    }
  }))
  const publication = await grant(unstable.registrationId)
  const oldPublication = importEcosystemWebPage({ ...importOptions, id: publication.id, instanceId: publication.instanceId })
  const stale = assert.rejects(oldPublication, /TASK_CANCELLED/)
  await began
  setAvailable(web, false)
  setAvailable(web, true)
  oldResponse({ ...result, text: 'The earlier capability lease is obsolete.' })
  await stale
  assert.equal(db.get('SELECT COUNT(*) AS count FROM external_sources').count, 1)

  const toolName = 'fixture_public_page'
  let tool = { name: toolName, parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    output: { schema: { type: 'object', properties: { url: {}, title: {}, text: {}, publishedAt: {}, extraction: {} } } } }
  let notifyToolChange
  const native = bindDshPageReader({
    runtime, toolName,
    tools: {
      executable: name => name === toolName ? tool : undefined,
      async execute({ calls, signal }) {
        assert.equal(signal.aborted, false)
        assert.deepEqual(JSON.parse(calls[0].arguments), { url: result.url })
        assert.equal(calls[0].name, toolName)
        return { results: [{ callId: calls[0].id, result: { isError: false, value: { ...result, text: 'Native DSH text.' } } }] }
      },
    },
    onChange(listener) { notifyToolChange = listener; return () => { notifyToolChange = null } },
    current: () => true,
    report: () => {},
  })
  const mapped = runtime.list().find(row => row.component === 'roxla.psyche-dsh-page-tool')
  const activeNative = await grant(mapped.id)
  const fromTool = await importEcosystemWebPage({ ...importOptions, id: activeNative.id, instanceId: activeNative.instanceId })
  assert.equal(fromTool.imported, true)
  tool = { ...tool }
  notifyToolChange()
  await assert.rejects(runtime.invokePublic(activeNative.id, activeNative.instanceId, web, 'read-public-page', { url: result.url }), /ACTIVATION_EXPIRED/)
  await native()
  assert.equal(notifyToolChange, null)
  const builtInWeb = runtime.register(createWebParticipant(), true)
  const captions = await grant(builtInWeb.registrationId)
  const subtitleOptions = { ...importOptions, id: captions.id, instanceId: captions.instanceId,
    subtitles: 'WEBVTT\n\n00:00.000 --> 00:02.000\n<em>Actual user-supplied subtitle</em>\n' }
  const video = await importEcosystemSubtitles(subtitleOptions)
  assert.equal(video.imported, true)
  assert.equal(video.cueCount, 1)
  assert.equal((await importEcosystemSubtitles(subtitleOptions)).sourceId, video.sourceId)
  const subtitleEvidence = JSON.parse(db.get('SELECT metadata FROM sources WHERE source_id=?', [video.sourceId]).metadata)
  assert.equal(subtitleEvidence.contentLevel, 'subtitles')
  assert.equal(subtitleEvidence.submittedSubtitleSha256, createHash('sha256').update(subtitleOptions.subtitles).digest('hex'))
  await assert.rejects(importEcosystemSubtitles({ ...subtitleOptions, subtitles: 'The video was watched.' }), /INVALID_SUBTITLES/)
  await removeGrant(captions.id)
  await assert.rejects(importEcosystemSubtitles(subtitleOptions), /ACTIVATION_EXPIRED/)
  console.log('[ecosystem-development] negotiation, real Cordis registration, settings fencing and authorized intake passed')
} finally {
  await runtime.dispose()
  await host.fiber.dispose()
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

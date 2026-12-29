import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { mkdir, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'
import { defaultMoodValues, MOOD_DIMENSIONS } from '../packages/core/dist/mood-schema.js'
import { openPetHistory } from '../dist/lib/pet-dialogue-history.js'
import { HostPersonaTurns } from '../dist/lib/persona-host-turns.js'
import { createCoreStateParticipant } from '../dist/lib/ecosystem-state.js'
import { VoicePreviewUpload } from '../dist/lib/voice-preview-upload.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { ecosystemRoute } from '../dist/lib/ecosystem-http.js'
import { OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { AdminTokenHolder, checkAdminRequest } from '../dist/lib/qq-admin-auth.js'
import { sendJson } from '../dist/lib/bootstrap-http.js'
import { createOwnerHttpClient } from '../tools/lib/owner-http-client.mjs'
import { createPetParticipant } from '../packages/pet/dist/plugin.js'
import { speechLevels } from '../packages/pet/dist/speech-levels.js'
import { personaPresence } from '../dist/lib/persona-presence.js'
import { WebActivityExecution } from '../dist/lib/web-activity.js'
import { openDesktopStickerLibrary } from '../dist/lib/desktop-sticker-library.js'
import { apply as applyVoice, createVoiceParticipant } from '../packages/voice/dist/plugin.js'
import { createWindowsVoiceProvider, inspectPcmWave } from '../packages/voice/dist/index.js'

let bound = true
let ready = true
let followup = Promise.withResolvers()
let disposals = 0
let cancellations = 0
let creations = 0
const listeners = new Set()
const persona = new HostPersonaTurns({
  current: () => ready,
  bind: async () => bound,
  listen: listener => { listeners.add(listener); return () => listeners.delete(listener) },
  async create(options) {
    creations++
    let restricted = false
    let guarded = false
    options.setup({ tools: { restrict(filter) { assert.deepEqual(filter.allow, []); restricted = true },
      guard(check) { assert.equal(check(), 'PERSONA_TOOLS_DISABLED'); guarded = true } } })
    assert.ok(restricted && guarded)
    const agent = { id: options.sessionId, session: { id: options.sessionId }, status: 'idle', inbox: { hasPending: false },
      cancel() { cancellations++ }, whenIdle: async () => {}, followup(message) { followup.resolve({ agent, message }) } }
    return { agent, async dispose() { disposals++ } }
  },
})
const metered = []
let heldSpeech
using stickerFiles = mkdtempDisposableSync(join(tmpdir(), 'psyche-sticker-'))
const stickerRoot = join(stickerFiles.path, 'library')
const stickerFile = join(stickerRoot, 'sticker.png')
const outsideFile = join(stickerFiles.path, 'outside.png')
const oversizedFile = join(stickerRoot, 'oversized.png')
const base64Sticker = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwab8HAAKMAZrgbdgiAAAAAElFTkSuQmCC'
const stickerBytes = Buffer.from(base64Sticker, 'base64')
const inflatedSize = Buffer.from(stickerBytes)
inflatedSize.writeUInt32BE(3000, 16)
await mkdir(stickerRoot)
await Promise.all([writeFile(stickerFile, stickerBytes), writeFile(outsideFile, stickerBytes), writeFile(oversizedFile, inflatedSize)])
const memeTool = { name: 'meme_list', parameters: { type: 'object', properties: {
  q: { type: 'string' }, tag: { type: 'string' }, packId: { type: 'string' }, limit: { type: 'number' },
} }, output: { schema: {} } }
let memeDefinition = memeTool
let stickerSearches = 0
let pendingSticker = null
const stickerTools = {
  executable: () => memeDefinition,
  async execute({ calls: [call], signal }) {
    signal.throwIfAborted()
    assert.equal(call.name, 'meme_list')
    assert.deepEqual(JSON.parse(call.arguments), { limit: 12 })
    stickerSearches++
    if (pendingSticker) {
      const held = pendingSticker
      held.started.resolve()
      await held.release.promise
    }
    return { results: [{ callId: call.id, result: { isError: false, value: { ok: true, rows: [
      { path: outsideFile, caption: '目录外' },
      { path: oversizedFile, caption: '超尺寸' },
      { path: stickerFile, caption: '小图' },
    ] } } }] }
  },
}
let moodReader = null
const activity = new WebActivityExecution()
const historyBinding = { dataDir: stickerFiles.path, identity: 'persona-a', owner: 'owner-a' }
const historyFile = join(stickerFiles.path, 'pet-history.bin')
{
  const sample = openPetHistory(() => historyBinding)
  for (let index = 0; index < 6; index++) sample.append('input-' + index, 'answer-' + index)
  assert.deepEqual(openPetHistory(() => historyBinding).view().map(row => row.input),
    ['input-1', 'input-2', 'input-3', 'input-4', 'input-5'])
  let reads = 0
  const stale = openPetHistory(() => ++reads === 3 ? null : historyBinding)
  assert.throws(() => stale.append('late', 'late'), /HISTORY_UNAVAILABLE/)
  assert.deepEqual(openPetHistory(() => historyBinding).view(), sample.view())
  const damaged = readFileSync(historyFile)
  damaged[13] ^= 1
  await writeFile(historyFile, damaged)
  assert.throws(() => openPetHistory(() => historyBinding))
  sample.clear()
}
let petVoiceProfile
const runtime = new EcosystemRuntime({ voiceProfiles: () => petVoiceProfile, openPetHistory: () => openPetHistory(() => historyBinding), ready: () => ready, permits: () => true, personaTurns: () => persona,
  personaPresence: () => personaPresence(moodReader, activity.requestId !== null),
  openPetStickerLibrary: () => openDesktopStickerLibrary(stickerTools, [stickerRoot]),
  activityBudget: async (action, signal, invoke) => {
    signal.throwIfAborted()
    if (action === 'voice-preview' && heldSpeech) {
      const held = heldSpeech
      held.entered.resolve()
      await held.release.promise
      signal.throwIfAborted()
    }
    metered.push(action)
    return invoke()
  } })
const state = runtime.register(createCoreStateParticipant(() => ({ initialized: true, writesFrozen: false }), undefined,
  () => persona.available()), true)
await runtime.authorize(state.registrationId, 1)
const activated = runtime.list().find(row => row.id === state.registrationId)
const permissions = await runtime.invokePublic(activated.id, activated.instanceId, PSYCHE_PROTOCOLS.persona, 'availability', null)
assert.deepEqual(permissions.output, { available: true, ownerManaged: true })
await assert.rejects(runtime.invokePublic(activated.id, activated.instanceId, PSYCHE_PROTOCOLS.persona, 'turn', null), /CAPABILITY_NOT_DECLARED/u)

const keys = generateKeyPairSync('ed25519')
const owner = new EcosystemOwner(keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'))
const holder = new AdminTokenHolder()
const authority = new OwnerHttpAuthority(owner, holder)
const route = ecosystemRoute({ runtime, voiceUpload: new VoicePreviewUpload(runtime), current: () => ready, owner, persona, guard(request, response) {
  if (checkAdminRequest(request, { token: holder.token }).ok) return true
  sendJson(response, 403, { ok: false })
  return false
} })
authority.register(route)
const gateway = authority.gateway()
let trackResponse
const dispatch = async (url, method, body, headers = {}) => {
  const response = { statusCode: 0, content: null, end(value) { this.content = JSON.parse(value) } }
  if (trackResponse) trackResponse(response)
  await gateway.handler({ url, method, body, headers: { host: '127.0.0.1', ...headers } }, response)
  return { status: response.statusCode, body: response.content }
}
const client = createOwnerHttpClient(keys.privateKey, dispatch)
const token = await client.session()
const call = (action, data = {}) => client.call(route.path, { method: 'POST', body: { action, ...data }, token })
const publish = (session, type, data) => { for (const listener of listeners) listener(session, { type, data }) }
const waitFor = async (turnId, state) => {
  for (let index = 0; index < 30; index++) {
    const actual = (await call('persona-view', { turnId })).body.turn
    if (actual?.state === state) return actual
    await delay(5)
  }
  throw new Error(`turn did not reach ${state}`)
}

try {
  assert.equal((await dispatch(route.path, 'POST', { action: 'persona-start', text: 'anonymous' })).status, 403)
  assert.equal((await call('persona-start', { text: '第一轮' })).status, 202)
  const { agent, message } = await followup.promise
  assert.equal(persona.ownsInput(agent.id, [message]), true)
  assert.equal(persona.ownsInput(agent.id, [message, { ...message, source: { kind: 'runtime-context' } }]), true)
  assert.equal(persona.ownsInput(agent.id, [message, { ...message, id: 'foreign-input' }]), false)
  assert.equal(persona.ownsInput(agent.id, [{ ...message, content: [{ type: 'text', text: 'changed' }] }]), false)
  assert.equal(persona.ownsInput(agent.id, [{ ...message, content: [...message.content, { type: 'image' }] }]), false)
  const first = (await call('persona-view')).body.turn
  assert.equal((await call('persona-start', { text: 'overlap' })).body.error, 'ECOSYSTEM_PERSONA_BUSY')
  publish(agent.session, 'turn/start', { turn: 1 })
  publish(agent.session, 'user/message', { id: 'foreign-input' })
  publish(agent.session, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', text: 'wrong input' } })
  publish(agent.session, 'user/message', message)
  publish({ id: agent.id }, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', text: 'foreign session' } })
  publish(agent.session, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'reasoning-delta', text: 'private reasoning' } })
  publish(agent.session, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', text: '你好' } })
  assert.equal((await call('persona-view', { turnId: first.id })).body.turn.text, '你好')
  let unload
  let earlier
  if (process.platform === 'win32') {
    applyVoice({ psycheEcosystem: runtime.service, effect(setup) { unload = setup() } })
    const selected = runtime.list().find(item => item.component === 'roxla.psyche-voice')
    await call('authorize', { id: selected.id, revision: selected.revision })
    const { voiceKey } = (await call('persona-view')).body
    const live = { turnId: first.id, voiceKey, frame: 0, index: 0, requestId: randomUUID() }
    assert.equal((await call('persona-voice-prepare', live)).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    const follow = { ...live, followPrefix: '' }
    assert.equal((await call('persona-voice-prepare', follow)).body.waiting, true)
    assert.deepEqual(metered, [])
    publish(agent.session, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', text: '，这是第一句话。后面尚未' } })
    const liveAudio = (await call('persona-voice-prepare', follow)).body
    assert.equal(liveAudio.following, true)
    assert.equal(liveAudio.count, 1)
    assert.ok(inspectPcmWave(Buffer.from(liveAudio.wave, 'base64')).durationMs > 0)
    assert.equal((await call('persona-view')).body.turn.state, 'running')
    earlier = { ...live, index: 1, requestId: randomUUID(), followPrefix: liveAudio.prefix }
    assert.equal((await call('persona-voice-prepare', earlier)).body.waiting, true)
    assert.deepEqual(metered, ['voice-preview'])
    metered.length = 0
  }
  const firstReply = `你好，我在。${'这是能够按段朗读的回复。'.repeat(17)}`
  publish(agent.session, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model' },
    content: [{ type: 'text', text: firstReply }] } })
  publish(agent.session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal((await waitFor(first.id, 'completed')).text, firstReply)
  assert.equal(persona.ownsInput(agent.id, [message]), false)

  if (process.platform === 'win32') {
    const { voiceKey, microphone: source } = (await call('persona-view')).body
    const selected = runtime.list().find(item => item.component === 'roxla.psyche-voice')
    assert.equal(source.id, selected.id)
    assert.equal(source.instanceId, selected.instanceId)
    assert.ok(voiceKey)
    assert.equal((await call('persona-voice-prepare', earlier)).body.error, 'ECOSYSTEM_OWNER_RESULT_EXPIRED')
    const playback = { turnId: first.id, voiceKey, index: 1, requestId: randomUUID() }
    assert.equal((await dispatch(route.path, 'POST', { action: 'persona-voice-prepare', ...playback })).status, 403)
    assert.equal((await call('persona-voice-prepare', { ...playback, turnId: randomUUID() })).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    assert.equal((await call('persona-voice-prepare', { ...playback, index: 2 })).body.error, 'ECOSYSTEM_VOICE_INVALID_REQUEST')
    const alreadyStopped = randomUUID()
    assert.equal((await call('persona-voice-cancel', { requestId: alreadyStopped })).status, 200)
    for (let i = 0; i < 32; i++) {
      assert.equal((await call('persona-voice-cancel', {requestId:randomUUID()})).status, 200)
    }
    assert.equal((await call('persona-voice-prepare', { ...playback, requestId: alreadyStopped })).body.error, 'ECOSYSTEM_TASK_CANCELLED')
    const reply = await call('persona-voice-prepare', playback)
    assert.equal(reply.status, 200, JSON.stringify(reply.body.error))
    assert.equal(reply.body.count, 2)
    assert.equal(reply.body.index, 1)
    assert.equal(reply.body.turnId, first.id)
    assert.ok(inspectPcmWave(Buffer.from(reply.body.wave, 'base64')).durationMs > 0)
    assert.equal(creations, 1, 'Reading a reply does not create another Agent')
    assert.deepEqual(metered, ['voice-preview'])
    assert.equal((await call('persona-voice-prepare',playback)).body.error,'ECOSYSTEM_TASK_CANCELLED')
    assert.equal((await call('persona-voice-prepare',{...playback,frame:0})).body.error,'ECOSYSTEM_TASK_CANCELLED')
    assert.deepEqual(metered,['voice-preview'])
    const stream = { ...playback, requestId: randomUUID(), frame: 0 }
    const fallback = await call('persona-voice-prepare', stream)
    assert.equal(fallback.status, 200)
    assert.equal(fallback.body.frame, 0)
    assert.equal(fallback.body.done, true)
    assert.ok(inspectPcmWave(Buffer.from(fallback.body.wave, 'base64')).durationMs > 0)
    assert.equal((await call('persona-voice-prepare',stream)).body.error,'ECOSYSTEM_TASK_CANCELLED')
    assert.deepEqual(metered,['voice-preview','voice-preview'])
    assert.equal((await call('persona-voice-prepare', { ...stream, frame: 1 })).body.error, 'ECOSYSTEM_VOICE_INVALID_REQUEST')

    for (const mode of [{}, {frame:0}]) {
      const connection = new EventTarget()
      let detached = false
      trackResponse = response => {
        response.once = (type, listener) => connection.addEventListener(type,listener,{once:true})
        response.off = (type, listener) => {
          connection.removeEventListener(type,listener)
          detached = true
        }
      }
      heldSpeech = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
      const disconnected = call('persona-voice-prepare',{...playback,...mode,requestId:randomUUID()})
      await heldSpeech.entered.promise
      connection.dispatchEvent(new Event('close'))
      heldSpeech.release.resolve()
      assert.equal((await disconnected).body.wave,undefined)
      assert.equal(detached,true)
      trackResponse = undefined
      heldSpeech = null
    }
    assert.deepEqual(metered,['voice-preview','voice-preview'])
    heldSpeech = { entered: Promise.withResolvers(), release: Promise.withResolvers() }
    const id = randomUUID()
    const pendingSpeech = call('persona-voice-prepare', { ...playback, requestId: id })
    await heldSpeech.entered.promise
    assert.equal((await call('persona-voice-cancel', { requestId: randomUUID() })).body.cancelled, false)
    assert.equal((await call('persona-voice-cancel', { requestId: id })).body.cancelled, true)
    assert.equal((await pendingSpeech).body.wave, undefined)
    heldSpeech.release.resolve()
    heldSpeech = null
    await unload()
    assert.equal((await call('persona-view')).body.voiceKey, null)
    assert.equal((await call('persona-view')).body.microphone, null)
    metered.length = 0
  }

  followup = Promise.withResolvers()
  const second = (await call('persona-start', { text: '延续会话' })).body.turn
  assert.equal((await followup.promise).agent, agent)
  assert.equal(creations, 1)
  assert.equal((await call('persona-cancel', { turnId: first.id })).body.cancelled, false)
  assert.equal((await call('persona-cancel', { turnId: second.id })).body.cancelled, true)
  assert.equal((await waitFor(second.id, 'cancelled')).text, '')
  assert.equal(disposals, 1)
  assert.equal(cancellations, 1)
  assert.equal(listeners.size, 0)

  bound = false
  const rejected = (await call('persona-start', { text: '缺可信绑定' })).body.turn
  assert.equal((await waitFor(rejected.id, 'failed')).text, '')
  assert.equal(disposals, 2)

  bound = true
  let petContext
  let desktopCommand
  let displayed
  let audio
  let played = Promise.withResolvers()
  let stops = 0
  const shownStickers = []
  let startedRecording = 0
  let microphone
  let speechSample
  const drafts = []
  let draftGrant
  let clearedDrafts = 0
  const drafted = Promise.withResolvers()
  let acknowledgePetAudio
  const renderer = createPetParticipant(options => {
    const windowStopped = Promise.withResolvers()
    desktopCommand = options.command
    acknowledgePetAudio = options.observedAudio
    return { ready: Promise.resolve(), stopped: windowStopped.promise, live: () => true, showState() {}, showCharacter() {}, setRoaming() {},
      showDialogue(view) { displayed = view }, playAudio(id, wave) { audio = id; played.resolve(wave) },
      stopAudio() { stops++; audio = null }, addDraft(text, grant) { draftGrant = grant; drafts.push(text); drafted.resolve(text) },
      clearVoiceDraft() { clearedDrafts++ },
      showSticker(sticker) { shownStickers.push(sticker) },
      async close() { windowStopped.resolve() } }
  }, signal => {
    startedRecording++
    const pendingAudio = Promise.withResolvers()
    const stopped = Promise.withResolvers()
    const worker = { signal, pendingAudio, stopped, delayExit:false }
    signal.addEventListener('abort', () => { if (!worker.delayExit) stopped.resolve() }, { once: true })
    microphone = worker
    return { ready: Promise.resolve(), recorded: pendingAudio.promise, stopped: stopped.promise,
      finish() { pendingAudio.resolve(Buffer.from(speechSample)); stopped.resolve(); return pendingAudio.promise } }
  })
  const registration = runtime.service.register({ ...renderer, activate(ctx) { petContext = ctx; return renderer.activate(ctx) } })
  const pet = () => runtime.list(true).find(row => row.id === registration.registrationId)
  assert.equal((await call('authorize', { id: pet().id, revision: pet().revision })).status, 200)
  assert.equal(petContext.personaDialogue(), null)
  if (process.platform === 'win32') {
    const visible = await call('write-setting', { id: pet().id, instanceId: pet().instanceId, revision: pet().revision,
      key: 'visible', value: true })
    assert.equal(visible.status, 200)
    assert.equal(displayed.mode, 'unavailable')
  }
  const grant = (enabled) => ({ id: pet().id, instanceId: pet().instanceId, revision: pet().revision, enabled })
  assert.equal((await dispatch(route.path, 'POST', { action: 'set-persona-access', ...grant(true) })).status, 403)
  assert.equal((await call('set-persona-access', { ...grant(true), instanceId: 'foreign' })).status, 409)
  assert.equal((await call('set-persona-access', grant(true))).status, 200)
  assert.equal(pet().personaAccess, true)
  assert.equal(pet().personaHistory, 'disabled')
  assert.equal(existsSync(historyFile), false)
  assert.equal((await call('set-persona-history', grant(true))).status, 200)
  assert.equal(pet().personaHistory, 'enabled')
  const port = petContext.personaDialogue()
  assert.deepEqual(port.view().presence, { mood: null, activity: 'idle' })
  moodReader = defaultMoodValues
  assert.deepEqual(port.view().presence, { mood: 'steady', activity: 'idle' })
  const brightDimension = MOOD_DIMENSIONS.find(item => item.projection === '轻快')
  moodReader = () => ({ ...defaultMoodValues(), [brightDimension.key]: 100 })
  assert.deepEqual(port.view().presence, { mood: 'bright', activity: 'idle' })
  moodReader = () => { throw new Error('test mood storage unavailable') }
  const activityHold = Promise.withResolvers()
  const webTask = activity.run(undefined, async () => activityHold.promise)
  assert.deepEqual(port.view().presence, { mood: null, activity: 'web-activity' })
  activityHold.resolve()
  await webTask
  assert.deepEqual(port.view().presence, { mood: null, activity: 'idle' })
  assert.equal(port.playbackAvailable(), false)
  assert.equal(port.stickerSignal(), null)
  await assert.rejects(port.previewSticker(new AbortController().signal), /STICKER_UNAVAILABLE/u)
  assert.equal((await dispatch(route.path, 'POST', { action: 'set-persona-stickers', ...grant(true) })).status, 403)
  assert.equal((await call('set-persona-stickers', grant(true))).status, 200)
  assert.equal(pet().personaStickers, true)
  assert.deepEqual(await port.previewSticker(new AbortController().signal), { base64: base64Sticker, caption: '小图' })
  assert.equal(stickerSearches, 1)
  if (desktopCommand) {
    desktopCommand({ action: 'sticker' })
    for (let index = 0; index < 30 && shownStickers.length === 0; index++) await delay(10)
    assert.deepEqual(shownStickers, [{ base64: base64Sticker, caption: '小图' }])
  }
  pendingSticker = { started: Promise.withResolvers(), release: Promise.withResolvers() }
  const lateSticker = port.previewSticker(new AbortController().signal)
  const rejectedSticker = assert.rejects(lateSticker, /TASK_CANCELLED/u)
  await pendingSticker.started.promise
  memeDefinition = { ...memeTool }
  runtime.refreshStickerGrants()
  assert.equal(pet().personaStickers, false)
  if (desktopCommand) assert.deepEqual(shownStickers, [{ base64: base64Sticker, caption: '小图' }, null])
  await rejectedSticker
  pendingSticker.release.resolve()
  pendingSticker = null
  if (desktopCommand) {
    const setting = await call('write-setting', { id: pet().id, instanceId: pet().instanceId, revision: pet().revision,
      key: 'reply-preview', value: true })
    assert.equal(setting.status, 200)
    assert.equal(displayed.preview, undefined)
  }
  assert.equal((await dispatch(route.path, 'POST', { action: 'set-persona-playback', ...grant(true) })).status, 403)
  assert.equal((await call('set-persona-playback', grant(true))).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
  // One activation, one uninterrupted media capability, two recognizer revisions.
  const { manifest } = createVoiceParticipant()
  manifest.permissions.push({ name: 'settings.write', scope: 'local-config' })
  manifest.contributes['x-psyche.capabilities'].push({
    ...PSYCHE_PROTOCOLS.settings, id: manifest.id + '.settings', name: 'settings',
    spec: { operations: ['read', 'write'], fields: [{ key: 'alternate', type: 'boolean', label: '备用引擎' }] },
  })
  const changing = Promise.withResolvers()
  const finishWrite = Promise.withResolvers()
  let alternate = false
  const replaceable = runtime.service.register({ manifest, activate() {
    return { async invoke({ operation, input }) {
      const engines = [{ name: alternate ? 'alternate' : 'original', culture: 'zh-CN' }]
      if (operation === 'voice-list') return { voices: engines }
      if (operation === 'voice-recognizers') return { recognizers: engines }
      if (operation === 'read') return { alternate }
      if (operation === 'write') {
        alternate = input.value
        changing.resolve()
        await finishWrite.promise
        return null
      }
      throw new Error('unexpected media operation')
    } }
  } })
  const provider = () => runtime.list().find(item => item.id === replaceable.registrationId)
  await runtime.authorize(provider().id, provider().revision)
  const grantMedia = async () => {
    assert.equal((await call('set-persona-playback', grant(true))).status, 200)
    assert.equal((await call('set-persona-recording', grant(true))).status, 200)
  }
  try {
    await grantMedia()
    assert.equal(pet().personaVoice, 'original')
    assert.equal(pet().personaRecognizer, 'original')
    const previous = port.recordingSignal()
    const expired = AbortSignal.abort()
    await assert.rejects(runtime.writeSetting(provider().id, provider().instanceId, provider().revision, 'alternate', true, expired),
      /ECOSYSTEM_OWNER_RESULT_EXPIRED/)
    assert.equal(previous.aborted, false)
    const update = runtime.writeSetting(provider().id, provider().instanceId, provider().revision, 'alternate', true)
    await Promise.race([changing.promise, update])
    const interrupted = previous.aborted && !port.playbackAvailable()
    await assert.rejects(runtime.setPersonaMedia(pet().id, pet().instanceId, 'recording', pet().revision, true,
      new AbortController().signal), /ECOSYSTEM_REVISION_CONFLICT/)
    finishWrite.resolve()
    await update
    assert.equal(interrupted, true, 'revoke before a provider can replace the engine')
    assert.equal(port.recordingSignal(), null)
    assert.equal(pet().personaVoice, null)
    assert.equal(pet().personaRecognizer, null)
    assert.equal(pet().personaAccess, true)
    await grantMedia()
    assert.equal(previous.aborted, true)
    assert.equal(pet().personaVoice, 'alternate')
    assert.equal(pet().personaRecognizer, 'alternate')
  } finally {
    finishWrite.resolve()
    await replaceable.dispose()
  }
  assert.equal(port.playbackAvailable(), false)
  assert.equal(port.recordingSignal(), null)
  followup = Promise.withResolvers()
  if (desktopCommand) desktopCommand({ action: 'send', text: '桌宠独立对话' })
  else port.start('桌宠独立对话')
  const desktop = port.view().turn
  const petInput = await followup.promise
  assert.equal((await call('persona-view', { turnId: desktop.id })).body.turn, null)
  assert.equal((await call('persona-reset')).body.reset, false)
  assert.equal(port.view(desktop.id).turn.state, 'running')
  if (desktopCommand) {
    assert.equal(displayed.presence.activity, 'responding')
    publish(petInput.agent.session, 'turn/start', { turn: 1 })
    publish(petInput.agent.session, 'user/message', petInput.message)
    publish(petInput.agent.session, 'assistant/chunk', { turn: 1, step: 1, chunk: { type: 'text-delta', text: '桌宠专属回复' } })
    for (let attempt = 0; attempt < 65 && displayed.history.at(-1)?.text !== '桌宠专属回复'; attempt++) await delay(20)
    assert.deepEqual(displayed.history.at(-1), { input: '桌宠独立对话', text: '桌宠专属回复' })
    let unloadVoice
    applyVoice({ psycheEcosystem: runtime.service, effect(setup) { unloadVoice = setup() } })
    const voice = runtime.list().find(item => item.component === 'roxla.psyche-voice')
    assert.equal((await call('authorize', { id: voice.id, revision: voice.revision })).status, 200)
    assert.equal(port.recordingSignal(), null)
    assert.equal((await dispatch(route.path, 'POST', { action: 'set-persona-recording', ...grant(true) })).status, 403)
    assert.equal((await call('set-persona-playback', grant(true))).status, 200)
    assert.ok(pet().personaVoice)
    assert.equal(port.playbackAvailable(), true)
    await assert.rejects(port.synthesizeReply(desktop.id, new AbortController().signal), /ECOSYSTEM_VOICE_UNAVAILABLE/)
    publish(petInput.agent.session, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model' },
      content: [{ type: 'text', text: '桌宠专属回复。' }] } })
    publish(petInput.agent.session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    for (let attempt = 0; attempt < 65 && displayed.playback !== 'ready'; attempt++) await delay(20)
    assert.equal(displayed.playback, 'ready')
    assert.equal(displayed.presence.activity, 'completed')
    assert.deepEqual(displayed.preview, { id: desktop.id, text: '桌宠专属回复。' })
    desktopCommand({ action: 'hide-preview' })
    assert.equal(displayed.preview, undefined)
    assert.equal(displayed.history.at(-1).text, '桌宠专属回复。')
    assert.equal(readFileSync(historyFile).includes(Buffer.from('桌宠专属回复')), false)
    assert.deepEqual(openPetHistory(() => historyBinding).view(), displayed.history)
    assert.throws(() => openPetHistory(() => ({ ...historyBinding, identity: 'persona-b' })))
    assert.throws(() => openPetHistory(() => ({ ...historyBinding, owner: 'owner-b' })))
    await assert.rejects(port.synthesizeReply(first.id, new AbortController().signal), /ECOSYSTEM_VOICE_UNAVAILABLE/)
    const streamed = []
    const generation = new AbortController()
    const providerFrames = new AbortController()
    const partial = Buffer.alloc(44 + 192 * 150)
    partial.writeUInt32LE(192000, 28)
    petVoiceProfile = { generation: generation.signal, daily: () => ({
      revision: 'daily-test',
      async synthesize(text, signal, emit) {
        for (let index = 0; index < 3; index++) {
          streamed.push(index)
          signal.throwIfAborted()
          await emit(partial, index, providerFrames.signal)
        }
        return { wave: 'whole', durationMs: 1 }
      },
    }) }
    await assert.rejects(port.synthesizeReply(desktop.id, AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(streamed.length, 0)
    desktopCommand({ action: 'speak' })
    await played.promise
    const firstFrame = audio
    assert.deepEqual(streamed, [0])
    acknowledgePetAudio(firstFrame, 'loaded')
    await delay(30)
    assert.deepEqual(streamed, [0, 1])
    assert.equal(audio, firstFrame, 'next frame prepared while the previous one plays')
    for (let i = 0; i < 40 && audio === firstFrame; i++) await delay(10)
    assert.notEqual(audio, firstFrame)
    acknowledgePetAudio(firstFrame, 'loaded')
    await delay(30)
    assert.deepEqual(streamed, [0, 1])
    const secondFrame = audio
    acknowledgePetAudio(secondFrame, 'loaded')
    await delay(20)
    assert.deepEqual(streamed, [0, 1, 2])
    assert.equal(audio, secondFrame)
    generation.abort()
    assert.equal(providerFrames.signal.aborted, false)
    assert.equal(audio, null)
    await delay(200)
    assert.equal(audio, null, 'prefetched audio discarded on profile change')
    assert.equal(stops, 1)
    stops = 0
    petVoiceProfile = undefined
    played = Promise.withResolvers()
    desktopCommand({ action: 'speak' })
    const wave = await Promise.race([played.promise, delay(6000, null, { ref: false })])
    assert.ok(wave)
    assert.ok(inspectPcmWave(Buffer.from(wave, 'base64')).durationMs > 0)
    assert.ok(speechLevels(Buffer.from(wave, 'base64')).some(level => level > 0))
    assert.ok(audio)
    assert.deepEqual(metered, ['voice-preview'])
    assert.equal((await call('set-persona-playback', grant(false))).status, 200)
    assert.equal(audio, null)
    assert.equal(stops, 1)
    assert.equal(port.playbackAvailable(), false)
    assert.equal(pet().personaAccess, true)
    assert.equal((await call('set-persona-playback', grant(true))).status, 200)
    played = Promise.withResolvers()
    desktopCommand({ action: 'speak' })
    assert.ok(await Promise.race([played.promise, delay(6000, null, { ref: false })]))
    desktopCommand({ action: 'record' })
    assert.equal(startedRecording, 0)
    assert.equal((await call('set-persona-recording', grant(true))).status, 200)
    assert.ok(pet().personaRecognizer)
    const local = createWindowsVoiceProvider()
    let expectedDraft
    try {
      const recognized = (await local.listRecognizers()).find(item => item.name === pet().personaRecognizer)
      const sampleVoice = (await local.list()).find(item => item.culture === recognized?.culture)
      assert.ok(sampleVoice)
      const chinese = /^zh-/i.test(sampleVoice.culture)
      expectedDraft = chinese ? /你好.*星期一/u : /good morning.*speech test/iu
      const clip = await local.synthesize({ text: chinese ? '你好。今天是星期一。' : 'Good morning. This is a short speech test.',
        voice: sampleVoice.name })
      speechSample = clip.wave
    } finally { await local.close() }
    desktopCommand({ action: 'record' })
    assert.equal(audio, null)
    assert.equal(startedRecording, 1)
    await delay(20)
    assert.equal(displayed.recording, 'recording')
    const agentCount = creations
    desktopCommand({ action: 'record' })
    assert.match(await Promise.race([drafted.promise, delay(10_000, '', { ref: false })]), expectedDraft)
    assert.equal(creations, agentCount)
    assert.equal(port.view().turn.id, desktop.id)
    assert.ok(metered.includes('voice-transcribe'))
    await delay(20)
    assert.ok((await microphone.pendingAudio.promise).every(byte=>byte===0))
    desktopCommand({ action: 'record' })
    assert.equal(startedRecording, 2)
    const lostFocus = microphone
    lostFocus.delayExit = true
    desktopCommand({ action: 'cancel-recording' })
    assert.equal(lostFocus.signal.aborted, true)
    desktopCommand({ action:'speak' })
    desktopCommand({ action:'record' })
    assert.equal(startedRecording,2)
    assert.equal(displayed.playback,'ready')
    lostFocus.stopped.resolve()
    await delay(20)
    desktopCommand({ action: 'record' })
    assert.equal(startedRecording, 3)
    const oldAudio = Buffer.from(speechSample)
    lostFocus.pendingAudio.resolve(oldAudio)
    await delay(20)
    assert.ok(oldAudio.every(byte=>byte===0))
    assert.equal(displayed.recording, 'recording')
    assert.equal(drafts.length, 1)
    assert.equal((await call('set-persona-recording', grant(false))).status, 200)
    assert.equal(microphone.signal.aborted, true)
    assert.equal(clearedDrafts, 1)
    assert.ok(draftGrant)
    desktopCommand({ action: 'send', text: drafts[0], draftGrant })
    assert.equal(port.view().turn.id, desktop.id)
    assert.equal(creations, agentCount)
    microphone.pendingAudio.resolve(speechSample)
    await delay(20)
    assert.equal(drafts.length, 1)
    assert.equal(pet().personaRecognizer, null)
    assert.equal(pet().personaAccess, true)
    await unloadVoice()
    assert.equal(audio, null)
    assert.equal(stops, 2)
    assert.equal(pet().personaVoice, null)
    const show = async value => {
      const result = await call('write-setting', { id: pet().id, instanceId: pet().instanceId, revision: pet().revision,
        key: 'visible', value })
      assert.equal(result.status, 200)
    }
    await show(false)
    assert.equal(port.view().turn, null)
    await show(true)
    assert.deepEqual(displayed.history, [{ input: '桌宠独立对话', text: '桌宠专属回复。' }])
    assert.equal(displayed.preview, undefined)
    assert.equal(displayed.playback, undefined)
    desktopCommand({ action: 'reset' })
    assert.equal(existsSync(historyFile), false)
    await show(false)
    await show(true)
    assert.deepEqual(displayed.history, [])
    await mkdir(historyFile)
    followup = Promise.withResolvers()
    desktopCommand({ action: 'send', text: '磁盘异常' })
    const interrupted = await followup.promise
    publish(interrupted.agent.session, 'turn/start', { turn: 1 })
    publish(interrupted.agent.session, 'user/message', interrupted.message)
    publish(interrupted.agent.session, 'assistant/message', { turn: 1, step: 1,
      message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '仍可显示' }] } })
    publish(interrupted.agent.session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    for (let attempt = 0; attempt < 65 && displayed.history.at(-1)?.text !== '仍可显示'; attempt++) await delay(20)
    assert.deepEqual(displayed.history.at(-1), { input: '磁盘异常', text: '仍可显示' })
    assert.equal(pet().personaHistory, 'failed')
    await rmdir(historyFile)
    assert.equal((await call('set-persona-history', grant(false))).status, 200)
    assert.equal(port.recentDialogue(), null)
    followup = Promise.withResolvers()
    desktopCommand({ action: 'send', text: '在途消息' })
    await followup.promise
    assert.equal((await call('set-persona-history', grant(true))).status, 409)
    assert.equal(pet().personaHistory, 'disabled')
    assert.equal(existsSync(historyFile), false)
  }
  assert.equal((await call('set-persona-access', grant(false))).status, 200)
  assert.equal(port.signal.aborted, true)
  assert.throws(() => port.view(desktop.id), /ECOSYSTEM_ACTIVATION_EXPIRED/u)
  assert.equal(pet().personaAccess, false)
  assert.equal(disposals, desktopCommand ? 4 : 3)
  if (desktopCommand) assert.deepEqual(displayed, { mode: 'unavailable', history: [], note: '' })
  console.log('Host Persona development PASS: signed streaming readback, session and input fencing, cancellation, and tool restrictions')
} finally {
  await persona.dispose()
  await runtime.dispose()
}

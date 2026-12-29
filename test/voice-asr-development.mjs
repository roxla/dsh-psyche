import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'
import { createWindowsVoiceProvider, inspectPcmWave } from '../packages/voice/dist/index.js'
import { createVoiceParticipant } from '../packages/voice/dist/plugin.js'
import { createOwnerHttpClient } from '../tools/lib/owner-http-client.mjs'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { ecosystemRoute } from '../dist/lib/ecosystem-http.js'
import { OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { AdminTokenHolder, checkAdminRequest } from '../dist/lib/qq-admin-auth.js'
import { sendJson } from '../dist/lib/bootstrap-http.js'
import { VoicePreviewUpload } from '../dist/lib/voice-preview-upload.js'
import { inspectMossConfiguration } from '../packages/voice/dist/moss.js'
import { createLocalVoiceOutput, localVoiceInput, VOICE_MODEL_BINDING } from '../dist/lib/ecosystem-voice.js'
import { VoiceProfiles } from '../dist/lib/voice-profile.js'

if (process.platform !== 'win32') {
  const unavailable = createWindowsVoiceProvider()
  await assert.rejects(unavailable.listRecognizers(), /VOICE_ENGINE_UNAVAILABLE/u)
  await unavailable.close()
  console.log('Voice ASR development PASS: unsupported platform reports unavailable')
} else {
  const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true })
  const staging = new VoicePreviewUpload(runtime)
  const local = createWindowsVoiceProvider()
  const directory = mkdtempSync(join(tmpdir(), 'psyche-voice-profile-'))
  const file = join(directory, 'voice-profile.json')
  const reference = join(directory, 'fixture.wav')
  let identity = 'test-persona'
  let principal = null
  const profiles = new VoiceProfiles(runtime, file, () => identity, async () => reference, () => principal)
  try {
    const native = await local.listRecognizers()
    const voices = await local.list()
    const recognizer = native.find(item => item.culture === 'zh-CN' && voices.some(voice => voice.culture === item.culture)) ??
      native.find(item => item.culture === 'en-US' && voices.some(voice => voice.culture === item.culture))
    assert.ok(recognizer, 'The Windows development fixture requires a matched Chinese or English voice and recognizer')
    const chinese = recognizer.culture === 'zh-CN'
    const clip = await local.synthesize({ text: chinese ? '你好。今天是星期一。' : 'Good morning. This is a short speech test.',
      voice: voices.find(voice => voice.culture === recognizer.culture).name })

    const keys = generateKeyPairSync('ed25519')
    const owner = new EcosystemOwner(keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'))
    const holder = new AdminTokenHolder()
    const authority = new OwnerHttpAuthority(owner, holder)
    const route = ecosystemRoute({ runtime, current: () => true, owner, voiceUpload: staging, voiceProfiles: profiles, guard(request, response) {
      if (checkAdminRequest(request, { token: holder.token }).ok) return true
      sendJson(response, 403, { ok: false })
      return false
    } })
    const unregister = authority.register(route)
    const gateway = authority.gateway()
    const dispatch = async (url, method, body, headers = {}) => {
      const response = { statusCode: 0, content: null, end(value) { this.content = JSON.parse(value) } }
      await gateway.handler({ url, method, body, headers: { host: '127.0.0.1', ...headers } }, response)
      return { status: response.statusCode, body: response.content }
    }
    const client = createOwnerHttpClient(keys.privateKey, dispatch)
    const token = await client.session()
    const call = body => client.call(route.path, { method: 'POST', body, token })
    const registration = runtime.service.register(createVoiceParticipant())
    await runtime.authorize(registration.registrationId, 1)
    const voice = runtime.list().find(item => item.id === registration.registrationId)
    const fields = { id: voice.id, instanceId: voice.instanceId }
    const list = await call({ action: 'voice-recognizers', ...fields })
    assert.equal(list.status, 200, JSON.stringify(list.body))
    assert.equal(list.body.voiceRevision, voice.revision)
    const expired = await call({ action: 'voice-recognizers', ...fields, voiceRevision: voice.revision - 1 })
    assert.equal(expired.body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    assert.ok(list.body.recognizers.some(item => item.name === recognizer.name))

    const cancelledFirst = randomUUID()
    assert.equal((await call({ action: 'voice-upload-cancel', uploadId: cancelledFirst })).body.cancelled, false)
    const uploadId = randomUUID()
    const begin = { action: 'voice-upload-begin', ...fields, uploadId, recognizer: recognizer.name, size: clip.wave.length }
    assert.equal((await call({ ...begin, uploadId: cancelledFirst })).body.error, 'ECOSYSTEM_TASK_CANCELLED')
    assert.equal((await dispatch(route.path, 'POST', begin)).status, 403)
    const staleFile = { ...begin, voiceRevision: voice.revision - 1, uploadId: randomUUID() }
    assert.equal((await call(staleFile)).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    const microphoneKey = localVoiceInput(runtime).key
    assert.equal((await call({ ...begin, microphoneKey: microphoneKey + '-stale' })).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    assert.deepEqual((await call({ ...begin, microphoneKey })).body, { ok: true, uploadId, received: 0 })
    assert.equal((await call(begin)).body.error, 'ECOSYSTEM_VOICE_BUSY')
    assert.equal((await call({ action: 'voice-upload-finish', uploadId })).status, 409)
    let offset = 0
    while (offset < clip.wave.length) {
      const chunk = clip.wave.subarray(offset, offset + 24_000)
      const body = { action: 'voice-upload-append', uploadId, offset, chunk: chunk.toString('base64') }
      const response = await call(body)
      assert.equal(response.status, 200, JSON.stringify(response.body))
      assert.equal(response.body.received, offset + chunk.length)
      if (offset === 0) assert.equal((await call(body)).body.received, chunk.length)
      offset += chunk.length
    }
    const recognized = await call({ action: 'voice-upload-finish', uploadId })
    assert.equal(recognized.status, 200)
    assert.match(recognized.body.text, chinese ? /你好.*星期一/u : /good morning.*speech test/iu)
    assert.ok(recognized.body.segments.length >= 2)
    assert.ok(recognized.body.segments.every(item => item.startMs + item.durationMs <= recognized.body.durationMs))
    assert.equal((await call({ action: 'voice-upload-finish', uploadId })).status, 409)

    // Hold the provider instance constant while its selection revision changes.
    let generation = voice.revision
    const reply = Promise.withResolvers()
    // Advertise reference preview in this isolated transport even on a machine without MOSS.
    const capabilities = voice.capabilities.map(item => item.kind === 'Media'
      ? { ...item, operations: [...item.operations, 'clone-voice-preview'] } : item)
    const changing = new VoicePreviewUpload({
      list: () => [{ ...voice, capabilities, revision: generation }],
      mediaLifetime: (id, instanceId, revision) => {
        assert.equal(revision, generation)
        return new AbortController().signal
      },
      invokePublic: () => reply.promise,
    })
    const recordingOwner = new AbortController().signal
    const recording = { ...begin, microphoneKey, uploadId: randomUUID(), size: 44 }
    const packetData = clip.wave.subarray(0, 44).toString('base64')
    // A file preview has an explicitly chosen provider, independent of the microphone.
    for (const purpose of ['transcribe', 'clone']) {
      const file = { ...begin, voiceRevision: generation, purpose, uploadId: randomUUID(), size: 44,
        text: '试听', referenceAuthorized: true }
      changing.begin(recordingOwner, file)
      assert.equal(changing.begin(recordingOwner, file).received, 0)
      generation++
      assert.throws(() => changing.begin(recordingOwner, { ...file, voiceRevision: undefined }), /VOICE_BUSY/)
      assert.throws(() => changing.append(recordingOwner, file.uploadId, 0, packetData), /UPLOAD_EXPIRED/)
      generation--
      assert.throws(() => changing.begin(recordingOwner, file), /TASK_CANCELLED/)
    }
    changing.begin(recordingOwner, recording)
    generation++
    assert.throws(() => changing.append(recordingOwner, recording.uploadId, 0, packetData), /UPLOAD_EXPIRED/)
    generation--
    assert.throws(() => changing.begin(recordingOwner, recording), /TASK_CANCELLED/)
    const inFlight = randomUUID()
    changing.begin(recordingOwner, { ...recording, uploadId: inFlight })
    changing.append(recordingOwner, inFlight, 0, packetData)
    const delayed = changing.finish(recordingOwner, inFlight)
    generation++
    reply.resolve({ authorize: () => recordingOwner.throwIfAborted(),
      output: { recognizer, segments: [], format: { durationMs: 500 } } })
    await assert.rejects(delayed, /TASK_CANCELLED/)
    generation--
    const nextId = randomUUID()
    changing.begin(recordingOwner, { ...recording, uploadId: nextId })
    assert.equal(changing.cancel(recordingOwner, nextId), true)
    await changing.dispose()

    const second = randomUUID()
    assert.equal((await call({ ...begin, uploadId: second })).status, 202)
    assert.equal((await call({ action: 'voice-upload-cancel', uploadId: second })).body.cancelled, true)
    assert.equal((await call({ action: 'voice-upload-finish', uploadId: second })).status, 409)
    let outsider
    const spy = runtime.service.register({ manifest: { manifestVersion: '0.15', $schema: 'https://example.com/plugin.json',
      id: 'fixture.voice-reader', name: 'Fixture', version: '0.1.0', facets: { host: { entry: 'dist/index.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }], requires: { contracts: [PSYCHE_PROTOCOLS.media] },
      contributes: { 'x-psyche.capabilities': [{ ...PSYCHE_PROTOCOLS.settings, id: 'fixture.voice-reader.settings', name: 'settings',
        spec: { operations: ['read'], fields: [{ key: 'ready', label: 'Ready', type: 'boolean' }] } }] } },
    activate(context) { outsider = context; return { invoke: () => null } } })
    // 2026-12-17 GPT 第 1/8 轮：15fe0e4 把 Owner-only 语音操作的拒绝提前到依赖协商；原断言
    // （authorize 成功后再 requestPublic 被 ECOSYSTEM_PERMISSION_DENIED 拒绝）已过期。
    // 仅存在 Owner-only voice provider 时，requires media 的不可信参与者不能绑定；失败不得激活/产生副作用。
    await assert.rejects(runtime.authorize(spy.registrationId, 1), /ECOSYSTEM_DEPENDENCY_UNAVAILABLE/u)
    assert.equal(outsider, undefined)
    // 独立断言：提供非 Owner 媒体操作后参与者可以绑定，但直接请求 Owner-only 语音操作仍必须被拒。
    const helper = runtime.service.register({ manifest: { manifestVersion: '0.15', $schema: 'https://example.com/plugin.json',
      id: 'fixture.media-helper', name: 'Helper', version: '0.1.0', facets: { host: { entry: 'dist/index.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }],
      contributes: { 'x-psyche.capabilities': [{ ...PSYCHE_PROTOCOLS.media, id: 'fixture.media-helper.media', name: 'media', spec: { operations: ['normalize-subtitles'] } }] } },
    activate() { return { invoke: () => null } } })
    await runtime.authorize(helper.registrationId, 1)
    await runtime.authorize(spy.registrationId, 1)
    await assert.rejects(outsider.requestPublic(PSYCHE_PROTOCOLS.media, 'transcribe-preview', null), /ECOSYSTEM_PERMISSION_DENIED/u)
    await assert.rejects(outsider.requestPublic(PSYCHE_PROTOCOLS.media, 'clone-voice-preview', null), /ECOSYSTEM_PERMISSION_DENIED/u)
    await assert.rejects(outsider.requestPublic(PSYCHE_PROTOCOLS.media, 'voice-reference-check', null), /ECOSYSTEM_PERMISSION_DENIED/u)
    await assert.rejects(outsider.requestPublic(PSYCHE_PROTOCOLS.media, 'voice-model-preload', null), /ECOSYSTEM_PERMISSION_DENIED/u)
    for (const operation of ['voice-model-state', 'voice-model-release']) {
      await assert.rejects(outsider.requestPublic(PSYCHE_PROTOCOLS.media, operation, null), /ECOSYSTEM_PERMISSION_DENIED/u)
    }
    const staleClone = await call({ action: 'voice-clone-status', ...fields, voiceRevision: voice.revision - 1 })
    assert.equal(staleClone.body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    const cloneStatus = await call({ action: 'voice-clone-status', ...fields })
    assert.equal(cloneStatus.status, 200)
    const hasMoss = Boolean(process.env.PSYCHE_MOSS_PYTHON && process.env.PSYCHE_MOSS_ENGINE && process.env.PSYCHE_MOSS_MODELS)
    assert.equal(cloneStatus.body.ready, hasMoss)
    assert.deepEqual(cloneStatus.body.issues, inspectMossConfiguration())
    const clone = { action: 'voice-upload-begin', ...fields, purpose: 'clone', uploadId: randomUUID(), size: clip.wave.length,
      text: chinese ? '你好，欢迎使用心灵。' : 'Hello, welcome to Psyche.' }
    assert.deepEqual((await call(clone)).body, { ok: false, error: 'ECOSYSTEM_VOICE_INVALID_REQUEST' })
    assert.equal((await dispatch(route.path, 'POST', { ...clone, referenceAuthorized: true })).status, 403)
    if (hasMoss) {
      const preload = { action: 'voice-model-preload', ...fields }
      assert.equal((await dispatch(route.path, 'POST', preload)).status, 403)
      const warmed = await call(preload)
      assert.equal(warmed.status, 200)
      assert.equal(warmed.body.diagnostics.loaded, true)
      assert.equal(warmed.body.diagnostics.generations, 0)
      assert.ok(warmed.body.diagnostics.preloadMs > 0)
      const approved = { ...clone, referenceAuthorized: true }
      assert.equal((await call(approved)).status, 202)
      assert.equal((await call({ ...approved, text: 'Unapproved replacement' })).status, 409)
      for (let position = 0; position < clip.wave.length; position += 24_000) {
        const chunk = clip.wave.subarray(position, position + 24_000)
        const response = await call({ action: 'voice-upload-append', uploadId: clone.uploadId, offset: position, chunk: chunk.toString('base64') })
        assert.equal(response.body.received, position + chunk.length)
      }
      const generated = await call({ action: 'voice-upload-finish', uploadId: clone.uploadId })
      assert.equal(generated.status, 200, JSON.stringify(generated.body).slice(0, 240))
      const format = inspectPcmWave(Buffer.from(generated.body.wave, 'base64'))
      assert.equal(generated.body.provider, 'moss-tts-nano-onnx-cpu')
      assert.equal(format.sampleRate, 48_000)
      assert.equal(format.durationMs, generated.body.durationMs)
      assert.ok(format.durationMs > 500)
      assert.equal((await call({ action: 'voice-upload-finish', uploadId: clone.uploadId })).status, 409)
      console.log(`Voice clone development PASS: real CPU ONNX output ${format.durationMs} ms, signed sample consent and single-use lease`)

      writeFileSync(reference, clip.wave)
      const profile = (operation, extra = {}) => call({ action: `voice-profile-${operation}`, ...fields, ...extra })
      assert.equal((await dispatch(route.path, 'POST', { action: 'voice-profile-pick', ...fields })).status, 403)
      assert.equal((await profile('view')).body.profile.state, 'empty')
      const choice = await profile('pick')
      assert.equal(choice.status, 202)
      const selectionToken = choice.body.token
      let selected
      for (let attempt = 0; attempt < 20; attempt++) {
        selected = await profile('poll', { token: selectionToken })
        if (selected.body.state !== 'pending') break
        await delay(20)
      }
      assert.equal(selected.body.state, 'selected', JSON.stringify(selected.body))
      assert.equal(selected.body.label, 'fixture.wav')
      assert.equal(selected.body.file, undefined)
      assert.equal((await profile('save', { token: selectionToken, revision: null })).body.error, 'ECOSYSTEM_VOICE_PROFILE_INVALID_REQUEST')
      const saved = await profile('save', { token: selectionToken, revision: null, referenceAuthorized: true })
      assert.equal(saved.status, 200, JSON.stringify(saved.body))
      const enabled = saved.body.profile
      assert.equal(enabled.state, 'enabled')
      assert.equal(enabled.sample, 'ready')
      assert.equal(enabled.file, undefined)
      assert.equal(readFileSync(file).includes(clip.wave.subarray(0, 64)), false)
      assert.equal((await profile('save', { token: selectionToken, revision: null, referenceAuthorized: true })).status, 409)
      const otherIdentity = identity
      identity = 'other-persona'
      assert.equal((await profile('view')).body.profile.state, 'unavailable')
      assert.equal((await profile('preview', { revision: enabled.revision, text: clone.text })).status, 400)
      identity = otherIdentity
      assert.equal((await profile('stop', { previewId:'cancel-first' })).body.stopped, false)
      const cancelled = await profile('preview', { revision: enabled.revision, text: clone.text, previewId:'cancel-first' })
      assert.equal(cancelled.body.error,'ECOSYSTEM_TASK_CANCELLED')
      const voiceProfileSample = await profile('preview', { revision: enabled.revision, text: clone.text })
      assert.equal(voiceProfileSample.status, 200, JSON.stringify(voiceProfileSample.body).slice(0, 120))
      assert.ok(inspectPcmWave(Buffer.from(voiceProfileSample.body.wave, 'base64')).durationMs > 500)
      assert.equal((await profile('change', { revision: enabled.revision, transition: 'use-daily' })).body.ok, false)
      principal = owner.principalId
      const daily = await profile('change', { revision: enabled.revision, transition: 'use-daily' })
      assert.equal(daily.body.profile.dailyCurrent, true)
      const local = createLocalVoiceOutput(runtime, profiles)
      const frames = []
      const started = performance.now()
      let first
      const full = await local.synthesize(local.instance(), clone.text, new AbortController().signal, async (wave, index, active) => {
        assert.equal(active.aborted, false)
        assert.equal(index, frames.length)
        assert.equal(inspectPcmWave(wave).sampleRate, 48000)
        first ??= performance.now() - started
        frames.push(Buffer.from(wave.subarray(44)))
        await delay(5)
      })
      assert.ok(frames.length > 1)
      assert.ok(Buffer.concat(frames).equals(Buffer.from(full, 'base64').subarray(44)))
      console.log('daily frames', frames.length, 'first', Math.round(first), 'total', Math.round(performance.now() - started))
      const status = (await call({ action: 'voice-clone-status', ...fields })).body
      assert.match(status.model, /^[a-f0-9]{64}$/)
      assert.equal(status.diagnostics.loaded, true)
      assert.equal(status.diagnostics.last.chunks, frames.length)
      assert.ok(status.diagnostics.last.consumerMs > 0)
      assert.ok(status.diagnostics.last.firstSignalMs >= status.diagnostics.last.firstPcmMs)
      assert.ok(status.diagnostics.last.firstSignalMs <= status.diagnostics.last.totalMs)
      assert.ok(status.diagnostics.last.cpuMs > 0)
      assert.ok(status.diagnostics.last.loadMs >= 0)
      if (process.platform === 'win32') assert.ok(status.diagnostics.last.rssBytes > 0)
      assert.ok(status.diagnostics.last.totalMs > status.diagnostics.last.firstPcmMs)
      assert.equal(JSON.stringify(status).includes(clone.text), false)
      const release = { action: 'voice-model-release', ...fields }
      assert.equal((await dispatch(route.path, 'POST', release)).status, 403)
      assert.equal((await call(release)).body.diagnostics.resident, false)
      const idle = (await call({ action: 'voice-model-state', ...fields })).body.diagnostics
      assert.equal(idle.loaded, false)
      assert.equal(idle.resident, false)
      assert.equal(idle.starts, status.diagnostics.starts)
      const disabled = (await profile('change', { revision: daily.body.profile.revision, transition: 'disable' })).body.profile
      assert.equal(disabled.state, 'disabled')
      assert.equal((await profile('preview', { revision: enabled.revision, text: clone.text })).status, 409)
      const changed = Buffer.from(clip.wave)
      changed[changed.length - 1] ^= 1
      writeFileSync(reference, changed)
      assert.equal((await profile('view')).body.profile.sample, 'changed')
      assert.equal((await profile('change', { revision: disabled.revision, transition: 'enable' })).body.error, 'ECOSYSTEM_VOICE_PROFILE_FILE_CHANGED')
      writeFileSync(reference, clip.wave)
      const reenabled = (await profile('change', { revision: disabled.revision, transition: 'enable' })).body.profile
      const pendingPreview = profile('preview', { revision: reenabled.revision, text: clone.text })
      await delay(100)
      assert.equal((await profile('stop', { instanceId: 'different-activation' })).body.stopped, false)
      const revoked = (await profile('change', { revision: reenabled.revision, transition: 'revoke' })).body.profile
      assert.equal(revoked.state, 'revoked')
      assert.equal((await pendingPreview).body.ok, false)
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).reference, null)
      const removed = await profile('change', { id: '', instanceId: '', revision: revoked.revision, transition: 'delete' })
      assert.equal(removed.body.profile.state, 'empty')
      assert.equal(removed.body.profile.providerAvailable, false)
      assert.equal(existsSync(file), false)
      assert.deepEqual(readFileSync(reference), clip.wave)
      console.log('Voice profile development PASS: signed native selection boundary, real output, scope, file drift, disable, revoke and delete')
    } else {
      assert.equal(cloneStatus.body.reason, 'not-configured')
      assert.deepEqual((await call({ ...clone, referenceAuthorized: true })).body, { ok: false, error: 'ECOSYSTEM_VOICE_UNAVAILABLE' })
    }
    const interrupted = randomUUID()
    assert.equal((await call({ ...begin, uploadId: interrupted })).status, 202)
    const packet = { action: 'voice-upload-append', uploadId: interrupted, offset: 0, chunk: clip.wave.subarray(0, 256).toString('base64') }
    assert.equal((await call(packet)).body.received, 256)
    const revision = () => runtime.list().find(item => item.id === voice.id).revision
    await runtime.revoke(voice.id, revision())
    assert.equal((await call(packet)).body.error, 'ECOSYSTEM_VOICE_UPLOAD_EXPIRED')
    await runtime.authorize(voice.id, revision())
    const replacement = runtime.list().find(item => item.id === voice.id)
    assert.notEqual(replacement.instanceId, voice.instanceId)
    const fresh = { ...begin, instanceId: replacement.instanceId, uploadId: randomUUID() }
    assert.equal((await call({ ...fresh, microphoneKey })).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    assert.equal((await call(fresh)).status, 202)
    assert.equal((await call({ action: 'voice-upload-cancel', uploadId: fresh.uploadId })).body.cancelled, true)
    // Exercise the signed route on a delayed, synthetic status response even without MOSS.
    unregister()
    const [provider, engine, model] = VOICE_MODEL_BINDING.split('/')
    let approvals = 0
    let probes = 0
    let changeDuringProbe = true
    const statusRuntime = {
      list: () => [{ ...voice, revision: generation }],
      mediaLifetime: () => new AbortController().signal,
      async invokePublic(id, instance, protocol, operation) {
        assert.equal(operation, 'voice-clone-status')
        probes++
        if (changeDuringProbe) generation++
        return { output: { provider, model, runtime: engine, ready: true, reason: null }, authorize() {} }
      },
    }
    authority.register(ecosystemRoute({ runtime: statusRuntime, current: () => true, owner,
      guard: request => checkAdminRequest(request, { token: holder.token }).ok,
      voiceProfiles: { change(auth, coordinate) {
        approvals++
        assert.equal(coordinate.voiceRevision, generation)
        return { dailyCurrent: true }
      } },
    }))
    const dailyRequest = { action: 'voice-profile-change', ...fields, transition: 'use-daily', revision: 'fixture' }
    assert.equal((await call({ ...dailyRequest, voiceRevision: generation - 1 })).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    assert.equal(probes, 0)
    assert.equal((await call(dailyRequest)).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
    assert.equal(approvals, 0)
    changeDuringProbe = false
    assert.equal((await call(dailyRequest)).body.profile.dailyCurrent, true)
    assert.equal(approvals, 1)
    console.log(`Voice ASR development PASS: ${recognizer.culture} native recognition, signed multi-chunk upload, cancellation and isolation`)
  } finally {
    await profiles.dispose()
    await staging.dispose()
    await runtime.dispose()
    await local.close()
    for (const path of [file, reference]) if (existsSync(path)) unlinkSync(path)
    rmdirSync(directory)
  }
}

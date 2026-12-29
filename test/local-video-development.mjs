import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { createOwnerHttpClient } from '../tools/lib/owner-http-client.mjs'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { EcosystemOwner } from '../dist/lib/ecosystem-owner.js'
import { ecosystemRoute } from '../dist/lib/ecosystem-http.js'
import { OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { AdminTokenHolder, checkAdminRequest } from '../dist/lib/qq-admin-auth.js'
import { sendJson } from '../dist/lib/bootstrap-http.js'
import { createLocalVideoEngine } from '../dist/lib/local-video-engine.js'
import { LocalVideoReview } from '../dist/lib/local-video-review.js'
import { createVideoDiscussion } from '../dist/lib/video-discussion.js'
import { UsageWriter, readSelfUsage } from '../dist/lib/self-usage.js'
import { createWindowsVoiceProvider, inspectPcmWave } from '../packages/voice/dist/index.js'
import { createVoiceParticipant } from '../packages/voice/dist/plugin.js'
import { Core, openDatabase, readActivityBudgetLimits, requestExternalSourceDeletion, runBudgetedActivity,
  setActivityBudgetPolicy } from 'dsh-psyche-core'

const engine = createLocalVideoEngine()
const temporary = mkdtempSync(join(tmpdir(), 'psyche-local-video-'))
const file = join(temporary, 'known-motion.mp4')
const shifted = join(temporary, 'time-origin.mp4')
const speechFile = join(temporary, 'speech-video.mp4')
const waveFile = join(temporary, 'synthetic-voice.wav')
const databaseFile = join(temporary, 'observations.sqlite3')
const { db } = await openDatabase({ file: databaseFile })
const activityBudget = (action, signal, invoke, controls) =>
  runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, invoke, controls)
const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true, activityBudget })
const core = new Core({ db, dataDir: temporary })
let selectedPath = file
const modelContext = new Context()
const modelRuntime = new LlmRuntime(modelContext)
const modelRoute = { provider: 'fixture', model: 'deepseek-flash' }
const requests = []
let pendingModel = null
let finishKind = 'stop'
let personaCurrent = true
let vision = false
let mismatched = false
const saved = []
const attachments = {
  async saveImage({ mediaType, data }) {
    saved.push(Buffer.from(data))
    return { attachmentId: 'fixture-' + saved.length, mediaType, bytes: data.length, width: 640, height: 360 }
  },
  async readImage(ref) { return { ref, data: mismatched ? Buffer.from('other') : saved.at(-1) } },
}
const unregister = modelRuntime.registerAdapter(['fixture'], new class extends LlmAdapter {
  async resolveModel(provider, id) {
    return { provider, id, name: 'fixture', inputModalities: vision ? ['text', 'image'] : ['text'] }
  }
  providerInfo(id) { return { id, name: 'Local review fixture' } }
  async *stream(options) {
    requests.push(options)
    if (pendingModel) await pendingModel
    yield { type: 'text-delta', index: 0, text: '根据已识别的语音片段回答。' }
    yield { type: 'usage', usage: { inputTokens: 0, cacheReadTokens: 44, outputTokens: 9, totalTokens: 53 } }
    yield { type: 'finish', reason: { kind: finishKind } }
  }
}())
const usageWriter = new UsageWriter(db, () => true, code => assert.fail(code))
const discussion = createVideoDiscussion({ attachments: () => attachments, route: () => modelRoute, llm: () => modelRuntime,
  persona: () => personaCurrent ? { status: 'ready', hash: 'fixture-identity', text: '使用简洁的中文。' } : { status: 'identity_drift' },
  budget: activityBudget, beginUsage: attempt => usageWriter.begin(attempt),
  usageRecorder: () => receipt => usageWriter.record(receipt), warnUsage: () => assert.fail('usage write failed') })
let interest = { intentionId: 'video-theme', revision: 1, decisionId: 3, statement: 'known motion' }
const idle = new AbortController()
let readIdentity = () => 'fixture-identity'
const service = new LocalVideoReview(runtime, engine, () => readIdentity(), async () => selectedPath,
  activityBudget, discussion, { interest: () => interest, idleSignal: () => idle.signal, candidates: async () => [shifted, file] })
try {
  const keys = generateKeyPairSync('ed25519')
  const owner = new EcosystemOwner(keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'))
  const holder = new AdminTokenHolder()
  const authority = new OwnerHttpAuthority(owner, holder)
  const route = ecosystemRoute({ runtime, current: () => true, owner, localVideo: service, localVideoCore: () => core, guard(request, response) {
    if (checkAdminRequest(request, { token: holder.token }).ok) return true
    sendJson(response, 403, { ok: false })
    return false
  } })
  authority.register(route)
  const gateway = authority.gateway()
  let nextConnection
  const dispatch = async (url, method, body, headers = {}) => {
    const response = { statusCode: 0, body: null, end(value) { this.body = JSON.parse(value) } }
    const connection = url === route.path ? nextConnection : undefined
    if (connection) {
      nextConnection = undefined
      response.once = (event,listener)=>connection.addEventListener(event,listener,{once:true})
      response.off = (event,listener)=>connection.removeEventListener(event,listener)
    }
    await gateway.handler({ url, method, body, headers: { host: '127.0.0.1', ...headers } }, response)
    return { status: response.statusCode, body: response.body }
  }
  const client = createOwnerHttpClient(keys.privateKey, dispatch)
  const token = await client.session()
  const call = (operation, fields = {}) => client.call(route.path, { method: 'POST', token, body: { action: `video-local-${operation}`, ...fields } })
  const openSelected = async (fields, operation = 'pick') => {
    const opened = await call(operation, fields)
    assert.equal(opened.status, 202)
    const selection = { token: opened.body.token }
    let selected
    for (let attempt = 0; attempt < 40; attempt++) {
      selected = (await call('poll', selection)).body
      if (selected.state !== 'selecting') break
      await delay(25)
    }
    assert.equal(selected.state, 'ready', JSON.stringify(selected))
    return { selection, selected }
  }
  assert.equal((await dispatch(route.path, 'POST', { action: 'video-local-pick' })).status, 403)
  assert.equal((await call('status')).body.available, engine !== null)
  if (!engine) {
    assert.equal((await call('pick')).body.error, 'ECOSYSTEM_VIDEO_ENGINE_UNAVAILABLE')
    console.log('Local video development PASS: optional engine reports unavailable')
  } else {
    const generate = (destination, origin, size = '320x180') => {
      const result = spawnSync(process.env.PSYCHE_FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=15:duration=3`,
        '-f', 'lavfi', '-i', 'sine=frequency=750:duration=3', '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest',
        '-output_ts_offset', String(origin), destination], { encoding: 'utf8', windowsHide: true })
      assert.equal(result.status, 0, result.stderr)
    }
    generate(file, 0, '960x540')
    generate(shifted, 3)
    const signal = new AbortController().signal
    const shiftedInfo = await engine.probe(shifted, signal)
    assert.ok(shiftedInfo.startTimeMs > 2_500)
    const cli = (...args) => spawnSync(process.execPath, ['packages/video/dist/cli.js', ...args], { encoding: 'utf8' })
    assert.deepEqual(JSON.parse(cli('probe', shifted).stdout), shiftedInfo)
    assert.ok(JSON.parse(cli('frame', shifted, '517').stdout).atMs >= 517)
    const invalid = cli('frame', shifted, '-1')
    assert.equal(invalid.status, 1)
    assert.match(invalid.stderr, /INVALID_REQUEST/)
    assert.ok(!invalid.stderr.includes(temporary))
    const measured = await engine.sample(shifted, 517, shiftedInfo.startTimeMs, signal)
    assert.ok(measured.atMs >= 517 && measured.atMs < 605, JSON.stringify({ atMs: measured.atMs, timeOrigin: shiftedInfo.startTimeMs }))
    const audio = await engine.speech(shifted, 517, 1817, shiftedInfo.startTimeMs, signal)
    assert.equal(audio.fromMs, 517)
    assert.ok(Math.abs(audio.durationMs - 1300) <= 1)
    assert.equal(inspectPcmWave(audio.wave).durationMs, audio.durationMs)
    const offsetClip = await engine.preview(shifted, 517, 1_517, shiftedInfo.startTimeMs, signal)
    assert.ok(offsetClip.fromMs >= 516 && offsetClip.fromMs < 620, JSON.stringify({ at: offsetClip.fromMs }))
    const playable = join(temporary, 'bounded-preview.webm')
    writeFileSync(playable, Buffer.from(offsetClip.video, 'base64'))
    try {
      const decoded = spawnSync(process.env.PSYCHE_FFPROBE, ['-v', 'error', '-count_frames',
        '-show_entries', 'stream=codec_name,codec_type,nb_read_frames', '-of', 'json', playable], { encoding: 'utf8', windowsHide: true })
      assert.equal(decoded.status, 0, decoded.stderr)
      const { streams } = JSON.parse(decoded.stdout)
      assert.equal(streams.length, 1)
      assert.equal(streams[0].codec_type, 'video')
      assert.equal(streams[0].codec_name, 'vp8')
      assert.ok(Number(streams[0].nb_read_frames) >= 12 && Number(streams[0].nb_read_frames) <= 16)
    } finally { unlinkSync(playable) }
    const topic = (await call('status')).body.interest
    assert.deepEqual(topic, interest)
    for (const override of [{ revision: 0 }, { decisionId: 2 }, { intentionId: 'another' }]) {
      assert.equal((await call('browse', { ...topic, ...override })).body.error, 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
    }
    const browse = await openSelected({ ...topic, statement: 'time origin', path: shifted }, 'browse')
    assert.equal(browse.selected.source.label, 'known-motion.mp4')
    assert.deepEqual(browse.selected.selection, { count: 2, matches: ['known', 'motion'] })
    assert.doesNotMatch(JSON.stringify(browse.selected), /time-origin|psyche-local-video-/)
    assert.equal(browse.selected.sample, undefined)
    interest = null
    assert.equal((await call('poll', browse.selection)).body.error, 'ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
    assert.equal((await call('browse', topic)).body.error, 'ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
    interest = topic
    assert.equal((await call('browse', { ...topic, minutes: 60 })).body.error, 'ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const limits = readActivityBudgetLimits(db)
    setActivityBudgetPolicy(db, { actions: 2, concurrency: limits.concurrency })
    const limited = await openSelected({ ...topic, sampleMidpoint: true }, 'browse')
    assert.equal(limited.selected.sampleError, 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET')
    assert.equal(limited.selected.sample, undefined)
    assert.equal(limited.selected.metadata.durationMs, 3000)
    assert.equal((await call('cancel', limited.selection)).status, 200)
    setActivityBudgetPolicy(db, limits)
    for (const changed of [()=>null,()=>{throw Error('fixture-read-failed')},()=> 'other-persona']) {
      const before = await openSelected()
      readIdentity = changed
      assert.notEqual((await call('poll',before.selection)).status,200)
      readIdentity = ()=>'fixture-identity'
      assert.equal((await call('poll',before.selection)).body.error,'ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
    }
    const started = Date.now()
    const sampled = await openSelected({ ...topic, minutes: 10, sampleMidpoint: true }, 'browse')
    const { sample, expiresAt } = sampled.selected
    assert.ok(expiresAt >= started + 600_000 && expiresAt <= Date.now() + 600_000)
    assert.equal(sample.requestedMs, 1500)
    assert.ok(sample.atMs >= 1500 && sample.atMs < 1600)
    assert.ok(sample.image.length > 100)
    const details = (await call('receipt', sampled.selection)).body.receipt
    assert.deepEqual(details.browsing, { candidates: 2, expiresAt, sampleAtMs: sample.atMs })
    assert.equal(details.observations[1].atMs, sample.atMs)
    assert.deepEqual(details.coverage, { frameTimesMs: [sample.atMs], transcribedAudio: { ranges: [], durationMs: 0 } })
    assert.doesNotMatch(JSON.stringify(details), /known motion|time-origin|video-theme/)
    assert.equal((await call('frame', { ...sampled.selection, atMs: 1500 })).body.frame.image, sample.image)
    const played = { ...sampled.selection, atMs:1500, playback:{fromMs:1000,untilMs:2000} }
    assert.equal((await call('frame',played)).body.frame.image,sample.image)
    for (const playback of [null,{}, {fromMs:1501,untilMs:2000},{fromMs:0,untilMs:1500},{fromMs:0,untilMs:3001}]) {
      assert.equal((await call('frame',{...played,playback})).body.error,'ECOSYSTEM_VIDEO_INVALID_REQUEST')
    }
    assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-frame'").n, 1)
    idle.abort()
    assert.equal((await call('poll', sampled.selection)).body.error, 'ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
    assert.equal((await call('browse', topic)).body.error, 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY')
    const { selection, selected } = await openSelected({ path: shifted })
    assert.equal(db.get("SELECT state FROM activity_budget_runs WHERE action='video-probe'").state, 'consumed')
    assert.equal(selected.source.label, 'known-motion.mp4')
    assert.equal(selected.source.path, undefined)
    assert.equal(selected.source.sha256, createHash('sha256').update(readFileSync(file)).digest('hex'))
    assert.equal(selected.metadata.durationMs, 3000)
    assert.equal(selected.metadata.audioCodec, 'aac')
    assert.equal(selected.metadata.averageFps, 15)
    assert.equal((await call('frame', { ...selection, atMs: 3000 })).body.error, 'ECOSYSTEM_VIDEO_INVALID_REQUEST')
    assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-frame'").n, 1)
    const retired = { ...selection, fromMs:517, toMs:1517, previewId:'early-stop' }
    assert.equal((await call('preview-stop', retired)).body.stopped, false)
    assert.notEqual((await call('preview', retired)).status, 200)
    assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-preview'").n, 0)
    assert.equal((await call('frame-stop', { ...selection, batchId:'only-frame' })).body.stopped, false)
    const previewRequest = {...selection,fromMs:517,toMs:1517}
    const [preview,sharedPreview] = await Promise.all([
      call('preview',{...previewRequest,previewId:'only-frame'}),
      call('preview',{...previewRequest,previewId:'same-interval'})
    ])
    assert.equal(sharedPreview.status,200)
    assert.deepEqual(sharedPreview.body.clip,preview.body.clip)
    assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-preview'").n,1)
    assert.equal(preview.status, 200, JSON.stringify(preview.body.error))
    assert.equal(preview.body.clip.format, 'video/webm')
    assert.ok(preview.body.clip.fromMs >= 516 && preview.body.clip.fromMs < 620)
    assert.equal(preview.body.clip.untilMs, 1_517)
    assert.equal(db.get("SELECT state FROM activity_budget_runs WHERE action='video-preview'").state, 'consumed')
    // Keep the same Owner selection while stopping one in-flight transcode.
    const stoppedBatch = { ...selection, batchId:'retired-frame', atMs:137 }
    assert.equal((await call('frame-stop', stoppedBatch)).body.stopped, false)
    assert.notEqual((await call('frame', stoppedBatch)).status, 200)
    const originalSample = engine.sample
    const startedSampling = Promise.withResolvers()
    engine.sample = async (_file, _from, _start, signal) => {
      startedSampling.resolve(signal)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once:true }))
    }
    try {
      const input = { ...selection, batchId:'active-batch', atMs:137 }
      const request = call('frame', input)
      const shared = call('frame', { ...input, batchId:'other-reader' })
      const signal = await Promise.race([startedSampling.promise, request.then(() => assert.fail('frame ended before cancellation'))])
      assert.equal((await call('frame-stop', stoppedBatch)).body.stopped, false)
      assert.equal(signal.aborted, false)
      assert.equal((await call('frame-stop', input)).body.stopped, true)
      assert.equal(signal.aborted, false)
      assert.equal((await Promise.race([request, delay(1000)])).body.error,'ECOSYSTEM_TASK_CANCELLED')
      assert.equal((await call('frame-stop', { ...input, batchId:'other-reader' })).body.stopped, true)
      assert.equal(signal.aborted, true)
      assert.notEqual((await shared).status, 200)
      assert.notEqual((await request).status, 200)
      assert.notEqual((await call('frame', input)).status, 200)
    } finally {
      engine.sample = originalSample
    }
    const originalPreview = engine.preview
    const running = Promise.withResolvers()
    engine.preview = async (_file, _from, _to, _start, signal) => {
      running.resolve(signal)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    try {
      const input = { ...selection, fromMs: 517, toMs: 1517, previewId: 'active-clip' }
      const connection = new EventTarget()
      nextConnection = connection
      const disconnected = call('preview',input)
      const request = call('preview', input)
      const second = {...input,previewId:'second-clip'}
      const alsoWaiting = call('preview',second)
      const runningSignal = await Promise.race([running.promise, request.then(result => assert.fail(JSON.stringify(result.body).slice(0, 100)))])
      connection.dispatchEvent(new Event('close'))
      assert.equal((await Promise.race([disconnected,delay(1000)])).body.error,'ECOSYSTEM_TASK_CANCELLED')
      assert.equal(runningSignal.aborted,false,'duplicate preview ID still has a connected reader')
      assert.equal((await call('preview-stop', { ...selection, previewId: 'older-clip' })).body.stopped, false)
      assert.equal(runningSignal.aborted, false)
      assert.equal((await call('preview-stop', input)).body.stopped, true)
      assert.equal(runningSignal.aborted,false)
      assert.equal((await Promise.race([request, delay(1000)])).body.error,'ECOSYSTEM_TASK_CANCELLED')
      assert.equal((await call('preview-stop',second)).body.stopped,true)
      assert.equal(runningSignal.aborted, true)
      assert.notEqual((await alsoWaiting).status,200)
      assert.notEqual((await request).status, 200)
      assert.equal((await call('preview-stop', input)).body.stopped, false)
    } finally {
      engine.preview = originalPreview
    }
    assert.equal((await call('preview', { ...selection, fromMs: -1, toMs: 1_517 })).body.error, 'ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const images = []
    for (const request of [0, 517, 2200]) {
      const result = await call('frame', { ...selection, atMs: request })
      assert.equal(result.status, 200, JSON.stringify(result.body).slice(0, 130))
      assert.ok(result.body.frame.atMs >= request && result.body.frame.atMs <= request + 67)
      const jpeg = Buffer.from(result.body.frame.image, 'base64')
      assert.equal(jpeg.readUInt16BE(0), 0xffd8)
      images.push(jpeg)
    }
    assert.equal(images[0].equals(images[1]), false)
    // Decode returns 533 ms for a 517 ms request. Even a cached result must fit the played range.
    const bounded = { ...selection, atMs:517, playback:{fromMs:500,untilMs:533} }
    assert.equal((await call('frame',bounded)).body.error,'ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
    bounded.playback.untilMs++
    assert.equal((await call('frame',bounded)).body.frame.atMs,533)
    const detailRequest = { ...selection, requestedMs: 517, atMs: 533 }
    assert.equal((await call('detail', { ...detailRequest, atMs: 517 })).body.error, 'ECOSYSTEM_VIDEO_IMAGE_UNAVAILABLE')
    const detailBefore = db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-frame'").n
    assert.notEqual((await call('detail', { ...detailRequest, batchId:'retired-frame' })).status, 200)
    assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-frame'").n, detailBefore)
    const [detail, repeatedDetail, differentQuality, differentSelection] = await Promise.all([
      call('detail',detailRequest), call('detail',detailRequest),call('frame',{...selection,atMs:517}),
      call('detail',{...detailRequest,token:'unrelated'}),
    ])
    assert.equal(detail.status, 200, detail.body.error)
    assert.equal(repeatedDetail.status,200,repeatedDetail.body.error)
    assert.equal(repeatedDetail.body.frame.image,detail.body.frame.image)
    assert.equal(differentQuality.body.error,'ECOSYSTEM_VIDEO_BUSY')
    assert.equal(differentSelection.body.error,'ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
    assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-frame'").n,detailBefore+1)
    assert.equal(detail.body.frame.atMs, 533)
    const imageSize = data => spawnSync(process.env.PSYCHE_FFPROBE, ['-v', 'error', '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0', '-i', 'pipe:0'], { input: data, encoding: 'utf8', windowsHide: true }).stdout.trim()
    assert.equal(imageSize(images[1]), '640,360')
    assert.equal(imageSize(Buffer.from(detail.body.frame.image, 'base64')), '960,540')
    const frameCount = () => db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-frame'").n
    const afterDetail = frameCount()
    assert.equal((await call('detail', detailRequest)).body.frame.image, detail.body.frame.image)
    assert.equal(frameCount(), afterDetail)
    const { receipt } = (await call('receipt', selection)).body
    assert.equal(receipt.sha256, selected.source.sha256)
    assert.deepEqual(receipt.observations.map(observation => observation.kind), ['metadata', 'frame', 'frame', 'frame'])
    assert.equal(receipt.observations[2].atMs, 533)
    assert.equal(JSON.stringify(receipt).includes(temporary), false)
    assert.equal(db.get("SELECT count(*) AS n FROM sources WHERE platform='local-video'").n, 0)
    assert.equal((await call('save', selection)).body.error, 'ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const firstSaved = (await call('save', { ...selection, saveObservations: true })).body
    assert.equal(firstSaved.imported, true)
    const duplicate = (await call('save', { ...selection, saveObservations: true })).body
    assert.deepEqual(duplicate, { ok: true, sourceId: firstSaved.sourceId, imported: false })
    assert.equal((await call('frame', { ...selection, atMs: 1300 })).status, 200)
    const frameRefs = receipt.observations.slice(1).map(({ requestedMs, atMs }) => ({ requestedMs, atMs }))
    const visible = (await call('save', { ...selection, frameRefs, saveObservations: true })).body
    assert.deepEqual(visible, duplicate)
    const oneFrame = (await call('receipt', { ...selection, frameRefs: [frameRefs[1]] })).body.receipt
    assert.deepEqual(oneFrame.coverage.frameTimesMs, [533])
    assert.deepEqual(oneFrame.observations, [receipt.observations[0], receipt.observations[2]])
    const empty = (await call('receipt', { ...selection, frameRefs: [] })).body.receipt
    assert.deepEqual(empty.coverage.frameTimesMs, [])
    for (const invalid of [[null], [frameRefs[0], frameRefs[0]], [{ requestedMs: 517, atMs: 517 }]]) {
      assert.equal((await call('save', { ...selection, frameRefs: invalid, saveObservations: true })).body.error,
        'ECOSYSTEM_VIDEO_IMAGE_UNAVAILABLE')
    }
    const updated = (await call('save', { ...selection, saveObservations: true })).body
    assert.equal(updated.imported, true)
    assert.notEqual(updated.sourceId, firstSaved.sourceId)
    const entry = db.get('SELECT provenance,scope FROM external_sources WHERE source_id=?', [firstSaved.sourceId])
    assert.equal(entry.provenance, `urn:psyche:video:${receipt.sha256}`)
    assert.equal(entry.scope, 'personal')
    const earlier = await core.importLocalVideoReview({ fileSha256: receipt.sha256, name: 'known-motion.mp4',
      reviewedAt: '2026-01-01T12:00:00.000Z', observations: JSON.stringify({ provider: receipt.provider, observations: [receipt.observations[0]] }),
      createdBy: 'os:fixture' }, () => {})
    const windows = db.all('SELECT activity_window_key AS id FROM sources WHERE source_id IN (?,?)', [firstSaved.sourceId, earlier.sourceId])
    assert.notEqual(windows[0].id, windows[1].id)
    const evidence = await core.remember({ kind: 'belief', statement: '本机样片中的两次检查均基于同一文件。',
      sourceIds: [firstSaved.sourceId, earlier.sourceId], disclosure: 'public' })
    assert.equal(evidence.artifactId, null)
    assert.equal(evidence.promotion?.have.independent, 1)
    requestExternalSourceDeletion(db, { sourceId: updated.sourceId, action: 'delete', by: 'os:fixture' })
    assert.equal((await call('save', { ...selection, saveObservations: true })).body.error, 'ECOSYSTEM_VIDEO_SOURCE_WITHDRAWN')
    assert.equal((await core.fetch(updated.sourceId)).items[0].type, 'missing')
    assert.equal((await core.fetch(firstSaved.sourceId)).items[0].type, 'source')
    const subtitleInput = { ...selection, text: 'WEBVTT\n\n00:00.050 --> 00:01.250\n<b>早上好</b><script>ignored</script>' }
    const firstPreview = (await call('subtitles', subtitleInput)).body.subtitles
    assert.equal(firstPreview.text, '[00:00.050 --> 00:01.250] 早上好')
    assert.equal((await call('subtitles', { ...selection, text: '00:00.000 --> 00:04.000\n长' })).body.error, 'ECOSYSTEM_VIDEO_SUBTITLE_RANGE')
    const originalImport = core.importLocalVideoReview.bind(core)
    const countBeforeSubtitle = db.get('SELECT count(*) n FROM sources').n
    core.importLocalVideoReview = async (input,authorize) => {
      assert.equal((await call('subtitles', { ...selection, text:'00:00.000 --> 00:00.500\n更新' })).status,200)
      return originalImport(input,authorize)
    }
    try {
      const stale = await call('save',{...selection,includeSubtitleId:firstPreview.subtitleId,saveObservations:true})
      assert.equal(stale.body.error,'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      assert.equal(db.get('SELECT count(*) n FROM sources').n,countBeforeSubtitle)
    } finally { core.importLocalVideoReview = originalImport }
    const multi = (await call('subtitles', { ...selection,
      text: '00:00.000 --> 00:00.500\n甲\n\n00:00.250 --> 00:01.000\n乙\n\n00:02.000 --> 00:02.300\n丙' })).body.subtitles
    const withSubtitles = { ...selection, includeSubtitleId: multi.subtitleId }
    const explicit = (await call('receipt', withSubtitles)).body.receipt
    assert.deepEqual(explicit.coverage.subtitles, {
      durationMs: 1300, ranges: [{ fromMs: 0, toMs: 1000 }, { fromMs: 2000, toMs: 2300 }],
    })
    assert.equal(explicit.observations.at(-1).kind, 'user-subtitles')
    assert.equal(explicit.observations.at(-1).text, multi.text)
    const overlapping = await call('discuss', {...selection, ...modelRoute, subtitleId:multi.subtitleId,
      shareSubtitles:true, question:'字幕覆盖了哪些片段？'})
    assert.equal(overlapping.body.answer.usage.coveredMs,1300)
    assert.deepEqual(overlapping.body.answer.usage.ranges,explicit.coverage.subtitles.ranges)
    assert.equal(requests.length,1)
    requests.shift()
    const subtitleSource = (await call('save', { ...withSubtitles, saveObservations: true })).body
    assert.equal(subtitleSource.imported, true)
    assert.equal(db.get('SELECT provenance FROM external_sources WHERE source_id=?', [subtitleSource.sourceId]).provenance, entry.provenance)
    const contents = db.get('SELECT text FROM sources WHERE source_id=?', [subtitleSource.sourceId])
    assert.deepEqual(JSON.parse(contents.text).observations, [explicit.observations.at(-1)])
    requestExternalSourceDeletion(db, { sourceId: subtitleSource.sourceId, action: 'delete', by: 'os:fixture' })
    assert.equal((await call('save', { ...withSubtitles, saveObservations: true })).body.error, 'ECOSYSTEM_VIDEO_SOURCE_WITHDRAWN')
    const previewText = (await call('subtitles', { ...selection, text: '1\n00:00:01,010 --> 00:00:02,900\n午后' })).body.subtitles
    assert.equal((await call('receipt', withSubtitles)).body.error, 'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
    assert.equal((await call('save', { ...withSubtitles, saveObservations: true })).body.error, 'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
    const subtitleQuestion = { ...selection, ...modelRoute, subtitleId: previewText.subtitleId, shareSubtitles: true, question: '时间？' }
    assert.equal((await call('discuss', { ...subtitleQuestion, subtitleId: firstPreview.subtitleId })).body.error,
      'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
    assert.equal((await call('discuss', { ...subtitleQuestion, shareSubtitles: false })).status, 400)
    assert.equal((await call('discuss', { ...subtitleQuestion, shareTranscript: true })).status, 400)
    assert.equal(requests.length, 0)
    const initialCalls = db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='model-call'").n
    const [subtitleAnswer, duplicateAnswer, unrelated] = await Promise.all([
      call('discuss', { ...subtitleQuestion, text: 'untrusted' }),
      call('discuss', { ...subtitleQuestion, question:' 时间？ ' }),
      call('discuss', { ...subtitleQuestion, question:'内容？' }),
    ])
    assert.equal(unrelated.body.error,'ECOSYSTEM_VIDEO_BUSY')
    assert.equal(duplicateAnswer.status,200)
    assert.deepEqual(duplicateAnswer.body.answer,subtitleAnswer.body.answer)
    assert.equal(requests.length,1)
    assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='model-call'").n,initialCalls+1)
    assert.equal(subtitleAnswer.body.answer.usage.coveredMs,1890)
    assert.equal(subtitleAnswer.body.answer.usage.tokens,53)
    assert.equal(subtitleAnswer.body.answer.fromMs, 1010)
    assert.equal(subtitleAnswer.body.answer.toMs, 2900)
    const sentSubtitle = requests.shift()
    assert.match(sentSubtitle.system, /用户提供的字幕/)
    assert.deepEqual(JSON.parse(sentSubtitle.messages[0].content[0].text), { question: '时间？',
      subtitles: { fromMs: 1010, toMs: 2900, text: previewText.text } })
    assert.equal(JSON.stringify((await call('receipt', selection)).body).includes('午后'), false)
    // The last source hash is asynchronous and can outlive the route that produced the answer.
    const ask = discussion.ask
    const previousModel = modelRoute.model
    try {
      discussion.ask = async input => {
        const answer = await ask(input)
        modelRoute.model = 'other'
        return answer
      }
      const stale = await Promise.all([call('discuss', subtitleQuestion), call('discuss', subtitleQuestion)])
      assert.equal(requests.length, 1)
      requests.shift()
      for (const result of stale) {
        assert.equal(result.body.error, 'ECOSYSTEM_VIDEO_DISCUSSION_UNAVAILABLE')
        assert.equal(result.body.answer, undefined)
      }
    } finally {
      discussion.ask = ask
      modelRoute.model = previousModel
    }
    const frameQuestion = { ...selection, ...modelRoute, shareFrame: true, persistFrame: true, requestedMs: 517, atMs: 533,
      question: '这一帧里有什么？', image: 'untrusted' }
    assert.equal((await call('discuss', { ...frameQuestion, persistFrame: false })).status, 400)
    assert.equal((await call('discuss', { ...frameQuestion, atMs: 517 })).status, 400)
    assert.equal((await call('discuss', frameQuestion)).body.error, 'ECOSYSTEM_VIDEO_IMAGE_UNAVAILABLE')
    assert.equal(saved.length, 0)
    vision = true
    const frameAnswer = await call('discuss', frameQuestion)
    assert.equal(frameAnswer.status, 200, JSON.stringify(frameAnswer.body))
    assert.equal(frameAnswer.body.answer.usage.coveredMs,null)
    assert.equal(frameAnswer.body.answer.fromMs, 533)
    assert.deepEqual(saved, [images[1]])
    const sentFrame = requests.shift()
    assert.deepEqual(JSON.parse(sentFrame.messages[0].content[0].text), { question: frameQuestion.question, frame: { atMs: 533 } })
    assert.equal(sentFrame.messages[0].content[1].attachment.attachmentId, 'fixture-1')
    const allowed = readActivityBudgetLimits(db)
    setActivityBudgetPolicy(db, { actions: 0, concurrency: allowed.concurrency })
    assert.equal((await call('discuss', frameQuestion)).body.error, 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET')
    assert.equal(saved.length, 1)
    setActivityBudgetPolicy(db, allowed)
    mismatched = true
    assert.equal((await call('discuss', frameQuestion)).body.error, 'ECOSYSTEM_VIDEO_IMAGE_UNAVAILABLE')
    assert.equal(requests.length, 0)
    vision = false
    assert.equal(db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='model-call' AND state='unknown'").n, 1)
    const unknownModelRuns = () => db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='model-call' AND state='unknown'").n
    const beforeFileChange = unknownModelRuns()
    vision = true
    mismatched = false
    const sourceBeforeRead = readFileSync(selectedPath)
    const readOriginal = attachments.readImage
    attachments.readImage = async ref => {
      const stored = await readOriginal(ref)
      appendFileSync(selectedPath, 'changed-during-read')
      return stored
    }
    try {
      const changed = await call('discuss', frameQuestion)
      assert.equal(changed.body.error, 'ECOSYSTEM_VIDEO_FILE_CHANGED')
      assert.equal(requests.length, 0, 'a changed video must be rejected before model dispatch')
      assert.equal(unknownModelRuns(), beforeFileChange + 1, 'retain the dispatched budget reservation after attachment I/O')
    } finally {
      vision = false
      attachments.readImage = readOriginal
      writeFileSync(selectedPath, sourceBeforeRead)
    }
    console.log('Subtitle and single-frame questions PASS: consent, actual timing, vision capability, budget and attachment integrity')
    appendFileSync(file, 'changed after review')
    assert.equal((await call('discuss', subtitleQuestion)).body.error, 'ECOSYSTEM_VIDEO_FILE_CHANGED')
    assert.equal((await call('detail', detailRequest)).body.error, 'ECOSYSTEM_VIDEO_FILE_CHANGED')
    assert.equal((await call('frame', { ...selection, atMs: 517 })).body.error, 'ECOSYSTEM_VIDEO_FILE_CHANGED')
    assert.equal((await call('receipt', selection)).body.error, 'ECOSYSTEM_VIDEO_FILE_CHANGED')
    assert.equal((await call('cancel', selection)).status, 200)
    assert.equal((await call('poll', selection)).status, 409)
    console.log('Local video development PASS: real frame timing, signed receipt, governed intake, evidence grouping and file drift')
    if (process.platform === 'win32') {
      const native = createWindowsVoiceProvider()
      let recognizer
      try {
        const languages = await native.listRecognizers()
        const speakers = await native.list()
        recognizer = languages.find(item => item.culture === 'zh-CN' && speakers.some(voice => voice.culture === item.culture))
          ?? languages.find(item => item.culture === 'en-US' && speakers.some(voice => voice.culture === item.culture))
        assert.ok(recognizer)
        const voice = speakers.find(voice => voice.culture === recognizer.culture)
        const clip = await native.synthesize({ text: recognizer.culture === 'zh-CN'
          ? '你好。今天是星期一。' : 'Good morning. This is a short speech test.', voice: voice.name })
        writeFileSync(waveFile, clip.wave)
      } finally { await native.close() }
      const muxed = spawnSync(process.env.PSYCHE_FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15:duration=9',
        '-i', waveFile, '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', speechFile], { encoding: 'utf8', windowsHide: true })
      assert.equal(muxed.status, 0, muxed.stderr)
      const registration = runtime.service.register(createVoiceParticipant())
      await runtime.authorize(registration.registrationId, 1)
      const provider = runtime.list().find(item => item.id === registration.registrationId)
      selectedPath = speechFile
      const reading = await openSelected()
      const request = { ...reading.selection, fromMs: 0, toMs: reading.selected.metadata.durationMs,
        id: provider.id, instanceId: provider.instanceId, recognizer: recognizer.name }
      const speechCount = () => db.get("SELECT count(*) n FROM activity_budget_runs WHERE action='video-audio'").n
      const initialRuns = speechCount()
      const stale = { ...request, voiceRevision: provider.revision - 1 }
      assert.equal((await call('transcribe', stale)).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
      assert.equal(speechCount(), initialRuns)
      const originalSpeech = engine.speech
      const extracting = Promise.withResolvers()
      engine.speech = async (_path, _from, _to, _offset, signal) => {
        extracting.resolve(signal)
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once:true }))
      }
      try {
        const first = call('transcribe', { ...request, batchId:'speech-a' })
        const second = call('transcribe', { ...request, batchId:'speech-b' })
        const signal = await Promise.race([extracting.promise, first.then(() => assert.fail('audio extraction did not start'))])
        assert.equal((await call('frame-stop', { ...request, batchId:'speech-a' })).body.stopped, false)
        assert.equal((await call('speech-stop', { ...request, batchId:'speech-a' })).body.stopped, true)
        assert.equal(signal.aborted, false)
        assert.equal((await call('speech-stop', { ...request, batchId:'speech-b' })).body.stopped, true)
        assert.equal(signal.aborted, true)
        assert.notEqual((await first).status, 200)
        assert.notEqual((await second).status, 200)
      } finally {
        engine.speech = originalSpeech
      }
      const speechBefore=speechCount()
      const revokedBatch = { ...request, batchId:'cancelled-speech' }
      assert.equal((await call('speech-stop', revokedBatch)).body.stopped, false)
      assert.notEqual((await call('transcribe', revokedBatch)).status, 200)
      assert.equal(speechCount(),speechBefore)
      const [response, repeated, unrelated] = await Promise.all([
        call('transcribe',request), call('transcribe',request), call('transcribe',{...request,toMs:request.toMs-1})
      ])
      assert.equal(response.status, 200, JSON.stringify(response.body))
      assert.equal(repeated.status,200,repeated.body.error)
      assert.deepEqual(repeated.body.transcript,response.body.transcript)
      assert.equal(unrelated.body.error,'ECOSYSTEM_VIDEO_BUSY')
      assert.equal(speechCount(),speechBefore+1)
      const transcript = response.body.transcript
      assert.match(transcript.text, recognizer.culture === 'zh-CN' ? /你好.*星期一/u : /good morning.*speech test/iu)
      assert.ok(transcript.segments.every(segment => segment.startMs >= transcript.fromMs && segment.startMs + segment.durationMs <= transcript.toMs))
      assert.deepEqual((await call('transcribe', request)).body.transcript, transcript)
      assert.deepEqual((await call('transcribe', { ...request, voiceRevision: provider.revision })).body.transcript, transcript)
      assert.equal((await call('transcribe', stale)).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
      assert.equal(speechCount(), speechBefore + 1)
      const captured = (await call('receipt', reading.selection)).body.receipt
      const { transcriptId, ...observation } = transcript
      assert.deepEqual(captured.observations[1], { kind: 'asr', ...observation })
      const receiptFor = transcriptIds => call('receipt', { ...reading.selection, transcriptIds })
      assert.deepEqual((await receiptFor([transcriptId])).body.receipt, captured)
      const silent = (await receiptFor([])).body.receipt
      assert.equal(silent.coverage.transcribedAudio.durationMs, 0)
      assert.equal(silent.observations.some(row => row.kind === 'asr'), false)
      for (const ids of [null, 'invalid', [transcriptId, transcriptId], ['unknown']]) {
        assert.notEqual((await receiptFor(ids)).status, 200)
      }
      assert.equal(captured.coverage.transcribedAudio.durationMs, transcript.toMs - transcript.fromMs)
      assert.deepEqual((await call('status')).body.discussion, modelRoute)
      const question = { ...reading.selection, ...modelRoute, transcriptId, question: '这段语音说了什么？', shareTranscript: true }
      assert.equal((await call('discuss', { ...question, shareTranscript: false })).body.error, 'ECOSYSTEM_VIDEO_INVALID_REQUEST')
      assert.equal((await call('discuss', { ...question, provider: 'other' })).body.error, 'ECOSYSTEM_VIDEO_INVALID_REQUEST')
      assert.equal((await call('discuss', { ...question, transcriptId: 'unrecognized' })).body.error, 'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      personaCurrent = false
      assert.equal((await call('discuss', question)).body.error, 'ECOSYSTEM_VIDEO_DISCUSSION_UNAVAILABLE')
      personaCurrent = true
      assert.equal(requests.length, 0)
      const countsBefore = db.get('SELECT count(*) n FROM sources').n
      const answered = await call('discuss', { ...question, text: 'Untrusted replacement transcript' })
      assert.equal(answered.status, 200, JSON.stringify(answered.body))
      const {usage:answerUsage,...answerContent} = answered.body.answer
      assert.equal(answerUsage.coveredMs,transcript.toMs-transcript.fromMs)
      assert.deepEqual(answerContent, { ...modelRoute, fromMs: transcript.fromMs, toMs: transcript.toMs, text: '根据已识别的语音片段回答。' })
      assert.equal(requests.length, 1)
      const [sent] = requests
      assert.equal(sent.sessionId, undefined)
      assert.equal(sent.tools, undefined)
      assert.equal(sent.maxTokens, 512)
      assert.match(sent.system, /使用简洁的中文/u)
      assert.deepEqual(JSON.parse(sent.messages[0].content[0].text), { question: question.question,
        transcript: { fromMs: transcript.fromMs, toMs: transcript.toMs, text: transcript.text } })
      assert.equal(db.get('SELECT count(*) n FROM sources').n, countsBefore)
      assert.equal(db.get("SELECT cache_hit FROM self_usage_calls WHERE purpose='video-discussion'").cache_hit, 44)
      const accounted = db.get("SELECT run_id,state,consumption FROM activity_budget_runs WHERE action='model-call' AND run_id=?", [answerUsage.runKey])
      assert.equal(answerUsage.runKey,accounted.run_id)
      assert.equal(answerUsage.tokens,53)
      assert.equal(answerUsage.estimatedMicroCny,JSON.parse(accounted.consumption).estimatedMicroCny)
      const linked = readSelfUsage(db, 0, Date.now(), { runKey: accounted.run_id })
      assert.equal(linked.samples.length, 1)
      assert.equal(linked.samples[0].purpose, 'video-discussion')
      assert.deepEqual(linked.choices.jobs, [])
      assert.equal(accounted.state, 'consumed')
      assert.equal(JSON.parse(accounted.consumption).modelTokens, 53)
      const priorBudget = readActivityBudgetLimits(db)
      setActivityBudgetPolicy(db, { actions: 0, concurrency: priorBudget.concurrency })
      assert.equal((await call('discuss', question)).body.error, 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET')
      assert.equal(requests.length, 1)
      setActivityBudgetPolicy(db, priorBudget)
      finishKind = 'max-tokens'
      assert.equal((await call('discuss', question)).body.error, 'ECOSYSTEM_VIDEO_DISCUSSION_INCOMPLETE')
      assert.equal(requests.length, 2)
      finishKind = 'stop'
      let releaseModel
      pendingModel = new Promise(resolve => { releaseModel = resolve })
      const earlyStop = {...question,batchId:'cancel-question'}
      assert.equal((await call('discuss-stop',earlyStop)).body.stopped,false)
      assert.equal((await call('discuss',earlyStop)).body.error,'ECOSYSTEM_TASK_CANCELLED')
      const inFlight = call('discuss', {...question,batchId:'reader-a'})
      const sharedQuestion = call('discuss', {...question,batchId:'reader-b'})
      try {
        for (let i = 0; requests.length < 3 && i < 80; i++) await delay(25)
        assert.equal(requests.length, 3)
        assert.equal((await call('discuss-stop',{...reading.selection,batchId:'reader-a'})).body.stopped,true)
        assert.equal(requests.at(-1).signal.aborted,false)
        assert.equal((await Promise.race([inFlight, delay(1000)])).body.error,'ECOSYSTEM_TASK_CANCELLED')
        await runtime.revoke(provider.id, runtime.list().find(item => item.id === provider.id).revision)
        assert.equal((await call('transcribe', request)).body.error, 'ECOSYSTEM_VOICE_UNAVAILABLE')
      } finally { releaseModel() }
      const late = await inFlight
      const sharedLate = await sharedQuestion
      assert.equal(sharedLate.body.error,late.body.error)
      assert.equal(sharedLate.body.answer,undefined)
      assert.equal(late.body.ok, false)
      assert.equal(late.body.answer, undefined)
      assert.equal(db.get('SELECT count(*) n FROM sources').n, countsBefore)
      assert.equal(unknownModelRuns(), beforeFileChange + 2, 'one additional unresolved run for the revoked response')
      assert.equal((await call('discuss', question)).body.error,'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      const expired = (await call('receipt', reading.selection)).body.receipt
      assert.equal(expired.coverage.transcribedAudio.durationMs,0)
      assert.equal(expired.observations.some(item=>item.kind==='asr'),false)
      assert.equal(requests.length,3)
      await runtime.authorize(provider.id, runtime.list().find(item => item.id === provider.id).revision)
      const fresh = runtime.list().find(item=>item.id===provider.id)
      assert.notEqual(fresh.instanceId,provider.instanceId)
      assert.equal((await call('discuss',question)).body.error,'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      const refreshed = (await call('transcribe',{...request,instanceId:fresh.instanceId})).body.transcript
      assert.notEqual(refreshed.transcriptId,transcriptId)
      const startMs=refreshed.segments[0].startMs
      const edit={...reading.selection,transcriptId:refreshed.transcriptId,startMs,text:'校正后的专名',confirm:true}
      assert.equal((await call('correct',{...edit,confirm:false})).body.error,'ECOSYSTEM_VIDEO_INVALID_REQUEST')
      assert.equal((await call('correct',{...edit,startMs:-1})).body.error,'ECOSYSTEM_VIDEO_INVALID_REQUEST')
      assert.equal((await call('correct',{...edit,text:'x'.repeat(401)})).body.error,'ECOSYSTEM_VIDEO_INVALID_REQUEST')
      const corrected=await call('correct',edit)
      assert.equal(corrected.status,200,JSON.stringify(corrected.body))
      const updated=corrected.body.transcript
      assert.notEqual(updated.transcriptId,refreshed.transcriptId)
      assert.equal((await receiptFor([refreshed.transcriptId])).body.error,'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      assert.deepEqual((await receiptFor([updated.transcriptId])).body.receipt.observations[1].corrections, updated.corrections)
      assert.deepEqual(updated.segments,refreshed.segments)
      assert.equal(updated.text,refreshed.text)
      assert.deepEqual(updated.corrections,[{startMs,text:edit.text}])
      assert.equal((await call('correct',edit)).body.error,'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      assert.equal((await call('discuss',{...question,transcriptId:edit.transcriptId})).body.error,'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      const {transcriptId: singleId,...multi} = question
      assert.equal(singleId,transcriptId)
      for (const ids of [[],null,[updated.transcriptId,updated.transcriptId]]) {
        assert.equal((await call('discuss',{...multi,transcriptIds:ids})).body.error,'ECOSYSTEM_VIDEO_INVALID_REQUEST')
      }
      assert.equal((await call('discuss',{...multi,transcriptIds:[updated.transcriptId,edit.transcriptId]})).body.error,
        'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      const reviewed=(await call('receipt',reading.selection)).body.receipt.observations.find(item=>item.kind==='asr')
      assert.deepEqual(reviewed.corrections,updated.corrections)
      assert.equal(reviewed.text,refreshed.text)
      const original=(await call('correct',{...edit,transcriptId:updated.transcriptId,text:null})).body.transcript
      assert.equal(original.corrections,undefined)
      const revision=(await call('correct',{...edit,transcriptId:original.transcriptId})).body.transcript
      pendingModel = new Promise(resolve=>{releaseModel=resolve})
      const cancelled = call('discuss',{...question,transcriptId:revision.transcriptId,batchId:'last-reader'})
      try {
        for (let i=0;requests.length<4 && i<80;i++) await delay(25)
        assert.equal(requests.length,4)
        const material=JSON.parse(requests[3].messages[0].content[0].text)
        assert.equal(material.correctedTranscript.text,[edit.text,...refreshed.segments.slice(1).map(s=>s.text)].join(' '))
        assert.equal(material.transcript,undefined)
        assert.match(requests[3].system,/用户校正/)
        assert.equal((await call('discuss-stop',{...reading.selection,batchId:'last-reader'})).body.stopped,true)
        assert.equal(requests[3].signal.aborted,true)
        assert.equal((await call('cancel', reading.selection)).status,200)
      } finally { releaseModel() }
      const cancelledResult = await cancelled
      assert.equal(cancelledResult.body.ok,false)
      assert.equal(cancelledResult.body.answer,undefined)
      assert.equal(db.get('SELECT count(*) n FROM sources').n,countsBefore)
      assert.equal(unknownModelRuns(),beforeFileChange+3,'one additional unresolved run for the cancelled response')
      const race = await openSelected()
      const another = await call('transcribe',{ ...request,...race.selection,instanceId:fresh.instanceId })
      assert.equal(another.status,200)
      assert.equal((await call('correct',{...edit,...race.selection,transcriptId:another.body.transcript.transcriptId,
        startMs:another.body.transcript.segments[0].startMs})).status,200)
      const clipTwo = await call('transcribe',{...request,...race.selection,instanceId:fresh.instanceId,fromMs:1})
      assert.equal(clipTwo.status,200,JSON.stringify(clipTwo.body))
      const observations = (await call('receipt',race.selection)).body.receipt
      const fullId = (await call('transcribe',{...request,...race.selection,instanceId:fresh.instanceId})).body.transcript.transcriptId
      const selected = [clipTwo.body.transcript.transcriptId,fullId]
      const previousCalls = requests.length
      const pair = await Promise.all([selected,[...selected].reverse()].map((ids,index)=>
        call('discuss',{...multi,...race.selection,batchId:'speech-pair-'+index,transcriptIds:ids})))
      for (const result of pair) {
        assert.equal(result.status,200,JSON.stringify(result.body))
        assert.equal(result.body.answer.usage.coveredMs,observations.coverage.transcribedAudio.durationMs)
      }
      assert.equal(requests.length,previousCalls+1)
      const materials = JSON.parse(requests.at(-1).messages[0].content[0].text).transcripts
      assert.equal(materials.length,2)
      assert.match(materials[0].text,/校正后的专名/)
      assert.equal(materials[1].text,clipTwo.body.transcript.text)
      const save = core.importLocalVideoReview.bind(core)
      let attempted = false
      core.importLocalVideoReview = async (input, authorize) => {
        attempted = true
        assert.match(input.observations,/"kind":"asr"/)
        assert.match(input.observations,/校正后的专名/)
        await runtime.revoke(provider.id,runtime.list().find(item=>item.id===provider.id).revision)
        return save(input,authorize)
      }
      try {
        const rejected = await call('save',{...race.selection,saveObservations:true})
        assert.equal(attempted,true)
        assert.equal(rejected.body.error,'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
        assert.equal(db.get('SELECT count(*) n FROM sources').n,countsBefore)
      } finally { core.importLocalVideoReview = save }
      const stillVisible = (await call('receipt',race.selection)).body.receipt
      assert.deepEqual(stillVisible.observations,[{kind:'metadata'}])
      assert.equal((await call('cancel',race.selection)).status,200)
      console.log('Local video speech PASS: actual FFmpeg audio interval, Windows ASR, absolute segments, signed provenance and revoked provider')
      console.log('Local video discussion PASS: signed actual transcript through DSH LlmRuntime, shared budget, usage, and cancelled late result')
    }
  }
} finally {
  unregister()
  await service.dispose()
  await runtime.dispose()
  usageWriter.close()
  db.close()
  for (const path of [file, shifted, waveFile, speechFile, databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]) {
    if (existsSync(path)) unlinkSync(path)
  }
  rmdirSync(temporary)
}

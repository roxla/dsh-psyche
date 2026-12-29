import { parseSubtitleCues } from 'dsh-psyche-web'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { basename } from 'node:path'
import { videoPackageAvailable, intervalCoverage, localVideoFile, fileLimit, LOCAL_SPEECH_LIMIT_MS, LOCAL_VIDEO_PREVIEW_LIMIT_MS, type LocalVideoEngine, type LocalVideoFrame,
  type LocalVideoInfo } from './local-video-engine.js'
import { selectVideoCandidate, type VideoInterest } from './video-interest.js'
import { pickLocalMedia, pickVideoCandidates } from './voice-reference-picker.js'
import { localVoiceOperation, transcribeEcosystemVoice, VOICE_TRANSCRIBE_OPERATION } from './ecosystem-voice.js'
import type { EcosystemRuntime } from './ecosystem-runtime.js'
import type { RunBudgetedActivity } from 'dsh-psyche-core'
import { VIDEO_QUESTION_LIMIT, type createVideoDiscussion } from './video-discussion.js'

const frameLimit = 12
const speechLimit = 6
type Owner = { id: string; signal: AbortSignal }
type Source = { path: string; sha256: string; label: string; size: number }
type RecognizedSpeech = Awaited<ReturnType<typeof transcribeEcosystemVoice>>
type Transcript = Omit<RecognizedSpeech, 'durationMs'> & {
  corrections?: Array<{ startMs: number; text: string }>
  transcriptId: string; requestedFromMs: number; requestedToMs: number; fromMs: number; toMs: number
}
function speechEvidence(transcript:Transcript) {
  if (!transcript.text.trim()) throw new Error('ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
  const { fromMs, toMs, corrections } = transcript
  if (!corrections?.length) return {kind:'transcript' as const, fromMs, toMs, text:transcript.text}
  const corrected = new Map(corrections.map(c => [c.startMs, c.text]))
  return {kind:'correctedTranscript' as const, fromMs, toMs,
    text:transcript.segments.map(segment => corrected.get(segment.startMs) ?? segment.text).join(' ')}
}

function validateTranscriptIds(ids:unknown):asserts ids is string[] {
  if (!Array.isArray(ids) || ids.length > speechLimit ||
      ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) {
    throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
  }
}

// Each connection owns a reader. A batch stop can retire multiple readers.
type Readers = Map<() => void, string | undefined>

function readShared<T>(work:Promise<T>, readers:Readers, stop:AbortController, batchId?:string, connection?:AbortSignal):Promise<T> {
  return new Promise<T>((resolve,reject)=>{
    const detach = () => {
      connection?.removeEventListener('abort',cancel)
      readers.delete(cancel)
    }
    const cancel = () => {
      detach()
      if (readers.size) reject(new Error('ECOSYSTEM_TASK_CANCELLED'))
      // The last reader waits for cancellation accounting and resource release.
      else stop.abort()
    }
    readers.set(cancel,batchId)
    connection?.addEventListener('abort',cancel,{once:true})
    work.then(value => {
      if (stop.signal.aborted) reject(new Error('ECOSYSTEM_TASK_CANCELLED'))
      else resolve(value)
    },reject).finally(detach)
    if (connection?.aborted) cancel()
  })
}

type Browsing = {
  interest(): VideoInterest | null
  idleSignal(): AbortSignal
  candidates?: typeof pickVideoCandidates
}
type PlaybackWindow = { fromMs:number; untilMs:number }

type Review = {
  token: string; owner: Owner; identity: string; state: 'selecting' | 'ready' | 'cancelled' | 'failed'
  interest?: VideoInterest
  expiresAt: number
  selection?: { matches: string[]; count: number }
  detail?: LocalVideoFrame
  sample?: LocalVideoFrame
  sampleError?: string
  source: Source | null; metadata: LocalVideoInfo | null; error?: string; frames: Map<number, LocalVideoFrame>
  subtitles?: { subtitleId: string; fromMs: number; toMs: number; text: string; format: 'vtt' | 'srt'; coverage: ReturnType<typeof intervalCoverage> }
  stoppedBatches: Set<string>; transcripts: Map<string, Transcript>; controller: AbortController; inspectedAt: string | null; detach(): void
}

async function identifySource(path: string, signal: AbortSignal): Promise<Source> {
  signal.throwIfAborted()
  const { absolute, stat } = localVideoFile(path)
  const sha = createHash('sha256')
  const stream = createReadStream(absolute, { signal, end: stat.size - 1 })
  let size = 0
  for await (const chunk of stream) { sha.update(chunk); size += chunk.length }
  const final = statSync(absolute)
  if (size !== stat.size || final.size !== size || final.ino !== stat.ino || final.mtimeMs !== stat.mtimeMs) {
    throw new Error('ECOSYSTEM_VIDEO_FILE_CHANGED')
  }
  return { path: absolute, label: basename(absolute), sha256: sha.digest('hex'), size }
}

async function checkSource(source: Source, signal: AbortSignal): Promise<void> {
  const current = await identifySource(source.path, signal)
  if (current.sha256 !== source.sha256 || current.path !== source.path) throw new Error('ECOSYSTEM_VIDEO_FILE_CHANGED')
}

/** Holds the local file choice inside the current Owner session. */
export class LocalVideoReview {
  readonly #engine: LocalVideoEngine | null
  readonly #runtime: EcosystemRuntime
  readonly #identity: () => string | null
  readonly #pick: (signal: AbortSignal) => Promise<string | null>
  readonly #budget: RunBudgetedActivity
  readonly #discussion?: ReturnType<typeof createVideoDiscussion>
  readonly #browsing?: Browsing
  // Keep capability bindings out of the serialized observation and transcript.
  readonly #permits = new WeakMap<Transcript, { id: string; instanceId: string; revision: number; signal: AbortSignal }>()
  readonly #receipts = new WeakMap<object, { token:string; transcripts:Transcript[]; subtitleId?:string }>()
  #review: Review | null = null
  #work: Promise<unknown> | null = null
  #pending: { review: Review, key: string, readers: Readers, stop: AbortController } & (
    { kind: 'frame', work: Promise<LocalVideoFrame> } |
    { kind: 'preview', work: ReturnType<LocalVideoEngine['preview']> } |
    { kind: 'speech', work: Promise<Transcript>, lifetime: AbortSignal } |
    { kind: 'discuss', work: ReturnType<ReturnType<typeof createVideoDiscussion>['ask']>, signal:AbortSignal }
  ) | null = null
  #closed = false

  constructor(runtime: EcosystemRuntime, engine: LocalVideoEngine | null, identity: () => string | null,
    pick = (signal: AbortSignal) => pickLocalMedia('video', signal),
    budget: RunBudgetedActivity = (_action, _signal, invoke) => Promise.resolve(invoke()),
    discussion?: ReturnType<typeof createVideoDiscussion>,
    browsing?: Browsing) {
    this.#browsing = browsing
    this.#engine = engine
    this.#runtime = runtime
    this.#identity = identity
    this.#pick = pick
    this.#budget = budget
    this.#discussion = discussion
  }

  status(owner: Owner) {
    const identity = this.#current(owner)
    const reason = this.#engine ? null : !videoPackageAvailable ? 'package-unavailable'
      : process.platform !== 'win32' ? 'picker-unavailable' : 'tools-unavailable'
    return { available: this.#engine !== null, reason, provider: this.#engine ? 'local-ffmpeg' : null, maximumFileBytes: fileLimit,
      interest: this.#engine ? this.#browsing?.interest() ?? null : null,
      discussion: this.#engine ? this.#discussion?.routeFor(identity) ?? null : null }
  }

  start(owner: Owner, selection?: Record<string, unknown>) {
    const idle = selection && this.#browsing?.idleSignal()
    if (idle?.aborted) throw new Error('ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY')
    const minutes = selection?.minutes ?? 5
    if (minutes !== 5 && minutes !== 10) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const interest = selection && this.#browsing?.interest()
    if (selection && (!interest || interest.intentionId !== selection.intentionId ||
        interest.revision !== selection.revision || interest.decisionId !== selection.decisionId)) {
      throw new Error('ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
    }
    const identity = this.#current(owner)
    if (!this.#engine) throw new Error('ECOSYSTEM_VIDEO_ENGINE_UNAVAILABLE')
    if (this.#review || this.#work) throw new Error('ECOSYSTEM_VIDEO_BUSY')
    const controller = new AbortController()
    const stop = () => this.#clear()
    const lifetime = (selection ? minutes : 20) * 60_000
    const timeout = setTimeout(stop, lifetime)
    timeout.unref()
    const review: Review = { token: randomUUID(), interest: interest ?? undefined, owner, identity, state: 'selecting', source: null, metadata: null,
      expiresAt: Date.now() + lifetime, stoppedBatches: new Set(), frames: new Map(), transcripts: new Map(), controller, inspectedAt: null, detach: () => {
        clearTimeout(timeout)
        idle?.removeEventListener('abort', stop)
        owner.signal.removeEventListener('abort', stop)
      } }
    idle?.addEventListener('abort', stop, { once: true })
    owner.signal.addEventListener('abort', stop, { once: true })
    this.#review = review
    this.#track(this.#select(review, this.#engine, selection?.sampleMidpoint === true))
    return { token: review.token, expiresAt: review.expiresAt }
  }

  poll(owner: Owner, token: unknown) {
    const review = this.#owned(owner, token)
    const { state, source, metadata, error } = review
    if (state === 'cancelled' || state === 'failed') this.#clear()
    return { state, error: error ?? null, metadata, selection: review.selection, expiresAt: review.expiresAt,
      sample: review.sample, sampleError: review.sampleError,
      source: source ? { label: source.label, sha256: source.sha256, size: source.size } : null }
  }

  cancel(owner: Owner, token: unknown) {
    this.#owned(owner, token)
    this.#clear()
  }

  authorize(owner: Owner, token: unknown): void { this.#owned(owner, token) }

  #requireTranscript(review: Review, transcriptId: unknown) {
    const transcript = [...review.transcripts.values()].find(t => t.transcriptId === transcriptId)
    const permit = transcript && this.#permits.get(transcript)
    if (!transcript || !permit || permit.signal.aborted ||
        localVoiceOperation(this.#runtime, permit.id, permit.instanceId, VOICE_TRANSCRIBE_OPERATION)?.revision !== permit.revision) {
      throw new Error('ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
    }
    return { transcript, signal: permit.signal }
  }

  authorizeTranscript(owner: Owner, token: unknown, transcriptId: unknown) {
    this.#requireTranscript(this.#owned(owner, token), transcriptId)
  }

  authorizeSubtitle(owner: Owner, token: unknown, subtitleId: unknown) {
    const review = this.#owned(owner, token)
    if (!review.subtitles || review.subtitles.subtitleId !== subtitleId) {
      throw new Error('ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
    }
  }

  authorizeReceipt(owner: Owner, token: unknown, receipt: object) {
    const review = this.#owned(owner, token)
    const binding = this.#receipts.get(receipt)
    if (!binding || binding.token !== review.token) throw new Error('ECOSYSTEM_VIDEO_INVALID_OBSERVATION')
    if (binding.subtitleId !== undefined) this.authorizeSubtitle(owner, token, binding.subtitleId)
    for (const item of binding.transcripts) this.#requireTranscript(review, item.transcriptId)
  }

  #retire(review: Review, operation: 'preview' | 'frame' | 'speech' | 'discuss', id: unknown) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    // The signed stop can arrive before the request to start decoding.
    review.stoppedBatches.add(operation + '/' + id)
    if (review.stoppedBatches.size > 128) {
      this.#clear()
      throw new Error('ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
    }
    return id
  }

  stopSampling(owner: Owner, token: unknown, batch: unknown, kind: 'frame' | 'speech' | 'discuss' | 'preview' = 'frame') {
    const review = this.#owned(owner, token)
    const batchId = this.#retire(review, kind, batch)
    const pending = this.#pending
    if (pending?.kind !== kind || pending.review !== review) return false
    let stopped = false
    for (const [cancel, id] of pending.readers) {
      if (id !== batchId) continue
      cancel()
      stopped = true
    }
    return stopped
  }

  async frame(owner: Owner, token: unknown, requestedMs: unknown, batchId?: unknown, window?: unknown, connection?: AbortSignal) {
    const review = this.#owned(owner, token)
    if (typeof requestedMs !== 'number' || !Number.isSafeInteger(requestedMs)) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    let playback: PlaybackWindow | undefined
    if (window !== undefined) {
      if (!window || typeof window !== 'object' || !('fromMs' in window) || !('untilMs' in window)) {
        throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
      }
      const {fromMs, untilMs} = window
      if (typeof fromMs !== 'number' || typeof untilMs !== 'number' || !Number.isSafeInteger(fromMs) ||
          !Number.isSafeInteger(untilMs) || fromMs < 0 || fromMs > requestedMs ||
          requestedMs >= untilMs || untilMs > (review.metadata?.durationMs ?? 0)) {
        throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
      }
      playback = {fromMs, untilMs}
    }
    return this.#readFrame(review, requestedMs, undefined, batchId, playback, connection)
  }

  async #readFrame(review: Review, requestedMs: number, selected: LocalVideoFrame | undefined, batchId: unknown, playback?: PlaybackWindow, connection?: AbortSignal) {
    if (batchId !== undefined && (typeof batchId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(batchId))) {
      throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    }
    if (batchId === undefined) return this.#frameFor(review, requestedMs, selected, undefined, playback, connection)
    const key = 'frame/' + batchId
    if (review.stoppedBatches.has(key)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
    const frame = await this.#frameFor(review, requestedMs, selected, batchId, playback, connection)
    if (review.stoppedBatches.has(key)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
    return frame
  }

  async detail(owner: Owner, token: unknown, requestedMs: unknown, atMs: unknown, batchId?: unknown, connection?: AbortSignal) {
    const review = this.#owned(owner, token)
    const selected = typeof requestedMs === 'number' ? review.frames.get(requestedMs) : undefined
    if (!selected || selected.atMs !== atMs) throw new Error('ECOSYSTEM_VIDEO_IMAGE_UNAVAILABLE')
    return this.#readFrame(review, selected.requestedMs, selected, batchId, undefined, connection)
  }

  #frameFor(review: Review, requestedMs: number, selected?: LocalVideoFrame, batchId?: string, playback?: PlaybackWindow, connection?: AbortSignal) {
    const key = JSON.stringify([requestedMs, selected?.atMs, playback?.fromMs, playback?.untilMs])
    const pending = this.#pending
    if (pending?.kind === 'frame' && pending.review === review && pending.key === key && !pending.stop.signal.aborted) {
      return readShared(pending.work,pending.readers,pending.stop,batchId,connection)
    }
    if (this.#work) throw new Error('ECOSYSTEM_VIDEO_BUSY')
    const stop = new AbortController()
    const work = this.#sample(review, requestedMs, selected, stop.signal, playback)
    const readers:Readers = new Map()
    this.#pending = { kind: 'frame', review, key, work, readers, stop }
    return readShared(this.#track(work),readers,stop,batchId,connection)
  }

  async #sample(review: Review, requestedMs: unknown, selected?: LocalVideoFrame, stop?: AbortSignal, playback?: PlaybackWindow) {
    const { owner, token, metadata, source } = review
    if (!source || !metadata || typeof requestedMs !== 'number' || !Number.isSafeInteger(requestedMs) || requestedMs < 0 ||
        requestedMs >= metadata.durationMs || !this.#engine) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const engine = this.#engine
    const startTimeMs = metadata.startTimeMs
    if (startTimeMs === null) throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
    const existing = selected ? (review.detail?.requestedMs === requestedMs ? review.detail : undefined)
      : review.frames.get(requestedMs)
    if (!selected && !existing && review.frames.size >= frameLimit) throw new Error('ECOSYSTEM_VIDEO_SAMPLE_LIMIT')
    const signal = AbortSignal.any([review.controller.signal, AbortSignal.timeout(20_000), ...(stop ? [stop] : [])])
    await checkSource(source, signal)
    this.#owned(owner, token)
    signal.throwIfAborted()
    const frame = existing ?? await this.#budget('video-frame', signal, () => engine.sample(source.path, requestedMs, startTimeMs, signal, !!selected))
    if (!existing) await checkSource(source, signal)
    this.#owned(owner, token)
    signal.throwIfAborted()
    if (!Number.isSafeInteger(frame.atMs) || frame.atMs < 0 || frame.atMs >= metadata.durationMs ||
        Math.abs(frame.atMs - requestedMs) > 2_000 ||
        (playback && (frame.atMs < playback.fromMs || frame.atMs >= playback.untilMs))) {
      throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
    }
    if (selected) {
      if (selected.atMs !== frame.atMs) throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
      // A local detail view must never change the attachment selected for discussion.
      review.detail = frame
    } else {
      review.frames.set(requestedMs, frame)
    }
    return frame
  }

  async transcribe(owner: Owner, token: unknown, body: Record<string, unknown>, connection?: AbortSignal): Promise<Transcript> {
    const review = this.#owned(owner, token)
    const { batchId } = body
    if (batchId === undefined) return this.#transcribe(review, body, undefined, connection)
    if (typeof batchId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(batchId)) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const key = 'speech/' + batchId
    if (review.stoppedBatches.has(key)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
    const result = await this.#transcribe(review, body, batchId, connection)
    if (review.stoppedBatches.has(key)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
    return result
  }

  async #transcribe(review: Review, body: Record<string, unknown>, batchId?: string, connection?:AbortSignal) {
    const { owner, token, metadata, source } = review
    const { fromMs, toMs, id, instanceId, recognizer } = body
    if (!source || !metadata?.audioCodec || !this.#engine || typeof fromMs !== 'number' || typeof toMs !== 'number' ||
        !Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs > metadata.durationMs ||
        toMs - fromMs < 250 || toMs - fromMs > LOCAL_SPEECH_LIMIT_MS || typeof id !== 'string' || typeof instanceId !== 'string' ||
        typeof recognizer !== 'string' || !recognizer.trim() || recognizer.length > 200 || recognizer.includes('\0')) {
      throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    }
    const revision = localVoiceOperation(this.#runtime, id, instanceId, VOICE_TRANSCRIBE_OPERATION)?.revision
    if (revision === undefined || (body.voiceRevision !== undefined && body.voiceRevision !== revision)) {
      throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
    }
    const engine = this.#engine
    const startTimeMs = metadata.startTimeMs
    if (startTimeMs === null) throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
    const key = JSON.stringify([fromMs, toMs, id, instanceId, revision, recognizer])
    const pending = this.#pending
    if (pending?.kind === 'speech' && pending.review === review && pending.key === key &&
        !pending.lifetime.aborted && !pending.stop.signal.aborted) {
      return readShared(pending.work,pending.readers,pending.stop,batchId,connection)
    }
    if (this.#work) throw new Error('ECOSYSTEM_VIDEO_BUSY')
    const existing = review.transcripts.get(key)
    if (!existing && review.transcripts.size >= speechLimit) throw new Error('ECOSYSTEM_VIDEO_TRANSCRIPT_LIMIT')
    const lifetime = this.#runtime.mediaLifetime(id, instanceId, revision)
    const stop = new AbortController()
    const signal = AbortSignal.any([review.controller.signal, lifetime, stop.signal, AbortSignal.timeout(45_000)])
    const work = (async () => {
      await checkSource(source, signal)
      this.#owned(owner, token)
      signal.throwIfAborted()
      if (existing) {
        this.#requireTranscript(review, existing.transcriptId)
        return existing
      }
      const audio = await this.#budget('video-audio', signal, () => engine.speech(source.path, fromMs, toMs, startTimeMs, signal))
      try {
        signal.throwIfAborted()
        if (audio.fromMs < fromMs - 1 || audio.fromMs + audio.durationMs > toMs + 2) throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
        const recognized = await transcribeEcosystemVoice(this.#runtime, id, instanceId, audio.wave, recognizer, signal)
        if (recognized.durationMs !== audio.durationMs) throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
        await checkSource(source, signal)
        this.#owned(owner, token)
        if (localVoiceOperation(this.#runtime, id, instanceId, VOICE_TRANSCRIBE_OPERATION)?.revision !== revision) {
          throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
        }
        const { text, recognizer: engineName, segments } = recognized
        const transcript = { transcriptId: randomUUID(), text, recognizer: engineName,
          requestedFromMs: fromMs, requestedToMs: toMs, fromMs: audio.fromMs,
          toMs: audio.fromMs + audio.durationMs, segments: segments.map(segment => ({ ...segment, startMs: segment.startMs + audio.fromMs })) }
        signal.throwIfAborted()
        this.#permits.set(transcript, { id, instanceId, revision, signal: lifetime })
        lifetime.addEventListener('abort', () => {
          const current = review.transcripts.get(key)
          if (current && this.#permits.get(current)?.signal === lifetime) review.transcripts.delete(key)
        }, { once: true, signal: review.controller.signal })
        review.transcripts.set(key, transcript)
        return transcript
      } finally { audio.wave.fill(0) }
    })()
    const readers:Readers = new Map()
    this.#pending = { kind: 'speech', review, key, work, lifetime, stop, readers }
    return readShared(this.#track(work),readers,stop,batchId,connection)
  }

  async correct(owner: Owner, token: unknown, body: Record<string, unknown>) {
    const review = this.#owned(owner, token)
    const { source } = review
    const { transcript, signal } = this.#requireTranscript(review, body.transcriptId)
    const { startMs, text } = body
    const segment = transcript.segments.find(item => item.startMs === startMs)
    if (!source || !segment || body.confirm !== true || (text !== null && (typeof text !== 'string' ||
        text.length > 400 || !text.trim() || /[\u0000-\u001f\u007f]/u.test(text)))) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    if (this.#work) throw new Error('ECOSYSTEM_VIDEO_BUSY')
    return this.#track((async () => {
      await checkSource(source, AbortSignal.any([review.controller.signal, signal, AbortSignal.timeout(15_000)]))
      this.authorizeTranscript(owner, token, transcript.transcriptId)
      const key = [...review.transcripts].find(([,item]) => item === transcript)?.[0]
      if (!key) throw new Error('ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      const corrections = (transcript.corrections ?? []).filter(item => item.startMs !== segment.startMs)
      if (text !== null && text.trim() !== segment.text) corrections.push({ startMs: segment.startMs, text: text.trim() })
      corrections.sort((a,b) => a.startMs - b.startMs)
      // Retain original text, timestamps and recognizer confidence. Rotate the
      // handle so a stale dialog cannot silently submit another revision.
      const updated: Transcript = { ...transcript, transcriptId: randomUUID() }
      if (corrections.length) updated.corrections = corrections
      else delete updated.corrections
      this.#permits.set(updated, this.#permits.get(transcript)!)
      review.transcripts.set(key, updated)
      return updated
    })())
  }

  async previewSubtitles(owner: Owner, token: unknown, text: unknown) {
    const review = this.#owned(owner, token)
    const { source, metadata } = review
    if (!source || !metadata || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16_384) {
      throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    }
    if (this.#work) throw new Error('ECOSYSTEM_VIDEO_BUSY')
    const signal = review.controller.signal
    return this.#track((async () => {
      await checkSource(source, signal)
      this.authorize(owner, token)
      const { cues, format } = await this.#budget('normalize-subtitles', signal, () => {
        try { return parseSubtitleCues(text) } catch { throw new Error('ECOSYSTEM_INVALID_SUBTITLES') }
      })
      const fromMs = cues[0].fromMs
      const toMs = Math.max(...cues.map(cue => cue.toMs))
      const normalized = cues.map(cue => cue.line).join('\n')
      if (toMs > metadata.durationMs || toMs - fromMs > 120_000 || Buffer.byteLength(normalized) > 4096) {
        throw new Error('ECOSYSTEM_VIDEO_SUBTITLE_RANGE')
      }
      this.authorize(owner, token)
      review.subtitles = { subtitleId: randomUUID(), fromMs, toMs, format, text: normalized, coverage: intervalCoverage(cues) }
      return { ...review.subtitles }
    })())
  }

  async discuss(owner: Owner, token: unknown, body: Record<string, unknown>, connection?: AbortSignal) {
    const review = this.#owned(owner, token)
    const { batchId } = body
    if (batchId === undefined) return this.#discuss(review, body, undefined, connection)
    if (typeof batchId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(batchId)) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const key = 'discuss/' + batchId
    if (review.stoppedBatches.has(key)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
    const result = await this.#discuss(review, body, batchId, connection)
    if (review.stoppedBatches.has(key)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
    return result
  }

  async #discuss(review: Review, body: Record<string, unknown>, batchId?:string, connection?:AbortSignal) {
    const { owner, token } = review
    const source = review.source
    const discussion = this.#discussion
    const route = discussion?.routeFor(review.identity)
    if (!source || !discussion || !route) throw new Error('ECOSYSTEM_VIDEO_DISCUSSION_UNAVAILABLE')
    const subtitle = body.shareSubtitles === true
    const image = body.shareFrame === true
    if ([subtitle, image, body.shareTranscript === true].filter(Boolean).length !== 1 || body.provider !== route.provider || body.model !== route.model ||
        typeof body.question !== 'string' || body.question.length > VIDEO_QUESTION_LIMIT || !body.question.trim() ||
        (image && (body.persistFrame !== true || !Number.isSafeInteger(body.requestedMs))) ||
        (!image && body.requestedMs !== undefined) ||
        (subtitle ? typeof body.subtitleId !== 'string' : body.subtitleId !== undefined) ||
        (body.shareTranscript === true
          ? (body.transcriptId === undefined) === (body.transcriptIds === undefined)
          : body.transcriptId !== undefined || body.transcriptIds !== undefined)) {
      throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    }
    const ids = body.transcriptIds ?? (body.transcriptId === undefined ? [] : [body.transcriptId])
    validateTranscriptIds(ids)
    if (body.shareTranscript === true && !ids.length) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const audio = ids.map(id => this.#requireTranscript(review,id))
      .sort((a,b)=>a.transcript.fromMs-b.transcript.fromMs || a.transcript.toMs-b.transcript.toMs ||
        a.transcript.transcriptId.localeCompare(b.transcript.transcriptId))
    const selectEvidence = () => {
      if (image) {
        const frame = review.frames.get(body.requestedMs as number)
        if (!frame || frame.atMs !== body.atMs) throw new Error('ECOSYSTEM_VIDEO_IMAGE_UNAVAILABLE')
        return { kind: 'frame' as const, image: frame, fromMs: frame.atMs, toMs: frame.atMs }
      }
      if (subtitle) {
        const track = review.subtitles
        if (!track?.text.trim() || track.subtitleId !== body.subtitleId) throw new Error('ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
        return {kind:'subtitles' as const,fromMs:track.fromMs,toMs:track.toMs,text:track.text}
      }
      const clips = audio.map(item=>speechEvidence(item.transcript))
      if (clips.length === 1) return clips[0]
      return {kind:'transcripts' as const,fromMs:clips[0].fromMs,toMs:Math.max(...clips.map(item=>item.toMs)),clips}
    }
    const evidence = selectEvidence()
    const question = body.question.trim()
    const key = JSON.stringify([route.provider, route.model, question, evidence.kind,
      body.subtitleId, audio.map(item=>item.transcript.transcriptId), image ? body.requestedMs : null, image ? body.atMs : null])
    const authorize = () => {
      this.#owned(owner, token)
      const current = discussion.routeFor(review.identity)
      if (current?.provider !== route.provider || current.model !== route.model) {
        throw new Error('ECOSYSTEM_VIDEO_DISCUSSION_UNAVAILABLE')
      }
      for (const item of audio) this.#requireTranscript(review,item.transcript.transcriptId)
      if (subtitle) this.authorizeSubtitle(owner,token,body.subtitleId)
    }
    const pending = this.#pending
    if (pending?.kind === 'discuss' && pending.review === review && pending.key === key && !pending.signal.aborted) {
      const answer = await readShared(pending.work,pending.readers,pending.stop,batchId,connection)
      pending.signal.throwIfAborted()
      authorize()
      return { ...answer }
    }
    if (this.#work) throw new Error('ECOSYSTEM_VIDEO_BUSY')
    const stop = new AbortController()
    const signal = AbortSignal.any([review.controller.signal, stop.signal, AbortSignal.timeout(50_000), ...audio.map(item=>item.signal)])
    const work = (async () => {
      await checkSource(source, signal)
      authorize()
      const coverage = image ? null : subtitle ? review.subtitles!.coverage : intervalCoverage(audio.map(item=>item.transcript))
      const answer = await discussion.ask({
        route, identity: review.identity, evidence, question, signal, authorize,
        coveredMs: coverage?.durationMs ?? null,
        verifySource: () => checkSource(source, signal),
      })
      await checkSource(source, signal)
      authorize()
      if (coverage && coverage.ranges.length > 1) {
        return {...answer,usage:{...answer.usage,ranges:structuredClone(coverage.ranges)}}
      }
      return answer
    })().catch(error=>{
      if (signal.aborted) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      throw error
    })
    const readers:Readers = new Map()
    this.#pending = { kind:'discuss', review, key, signal, work, stop, readers }
    const answer = await readShared(this.#track(work),readers,stop,batchId,connection)
    signal.throwIfAborted()
    authorize()
    return answer
  }

  stopPreview(owner: Owner, token: unknown, id: unknown): boolean {
    return this.stopSampling(owner,token,id,'preview')
  }

  async preview(owner: Owner, token: unknown, body: Record<string, unknown>, connection?: AbortSignal) {
    const review = this.#owned(owner, token)
    const { metadata, source } = review
    const { fromMs, toMs } = body
    if (!source || !metadata || !this.#engine || typeof fromMs !== 'number' || typeof toMs !== 'number' ||
        !Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 || toMs > metadata.durationMs ||
        toMs - fromMs < 250 || toMs - fromMs > LOCAL_VIDEO_PREVIEW_LIMIT_MS) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    if (metadata.startTimeMs === null) throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
    const id = body.previewId === undefined ? randomUUID() : body.previewId
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const authorize = () => {
      this.#owned(owner, token)
      if (review.stoppedBatches.has('preview/' + id)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
    }
    authorize()
    const key = JSON.stringify([fromMs,toMs])
    const pending = this.#pending
    if (pending?.kind === 'preview' && pending.review === review && pending.key === key && !pending.stop.signal.aborted) {
      const clip = await readShared(pending.work,pending.readers,pending.stop,id,connection)
      authorize()
      return clip
    }
    if (this.#work) throw new Error('ECOSYSTEM_VIDEO_BUSY')
    const engine = this.#engine
    const startTimeMs = metadata.startTimeMs
    const stop = new AbortController()
    const signal = AbortSignal.any([review.controller.signal, stop.signal, AbortSignal.timeout(20_000)])
    const work = (async () => {
      await checkSource(source, signal)
      this.#owned(owner, token)
      signal.throwIfAborted()
      const clip = await this.#budget('video-preview', signal, () => engine.preview(source.path, fromMs, toMs, startTimeMs, signal))
      await checkSource(source, signal)
      this.#owned(owner, token)
      signal.throwIfAborted()
      return clip
    })()
    const readers:Readers = new Map()
    this.#pending = {kind:'preview',review,key,stop,work,readers}
    const clip = await readShared(this.#track(work),readers,stop,id,connection)
    authorize()
    return clip
  }

  async receipt(owner: Owner, token: unknown, includeSubtitleId?: unknown, transcriptIds?: unknown, frameRefs?: unknown) {
    if (transcriptIds !== undefined) validateTranscriptIds(transcriptIds)
    const review = this.#owned(owner, token)
    const { source, metadata, frames } = review
    if (!source || !metadata) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    // Legacy requests include all frames. A panel names only the samples it actually received.
    const selectedFrames: LocalVideoFrame[] = []
    if (frameRefs === undefined) selectedFrames.push(...frames.values())
    else {
      if (!Array.isArray(frameRefs) || frameRefs.length > frameLimit) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
      for (const ref of frameRefs) {
        const frame = frames.get(ref?.requestedMs)
        if (!frame || frame.atMs !== ref.atMs || selectedFrames.includes(frame)) {
          throw new Error('ECOSYSTEM_VIDEO_IMAGE_UNAVAILABLE')
        }
        selectedFrames.push(frame)
      }
    }
    selectedFrames.sort((a, b) => a.atMs - b.atMs || a.requestedMs - b.requestedMs)
    if (this.#work) throw new Error('ECOSYSTEM_VIDEO_BUSY')
    const work = (async () => {
      await checkSource(source, AbortSignal.any([review.controller.signal, AbortSignal.timeout(15_000)]))
      this.#owned(owner, token)
      const subtitles = includeSubtitleId === undefined ? undefined : review.subtitles
      if (includeSubtitleId !== undefined && (!subtitles || subtitles.subtitleId !== includeSubtitleId)) {
        throw new Error('ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      }
      // Older callers request the entire review. An explicit empty selection omits ASR.
      const selection = transcriptIds ?? [...review.transcripts.values()].map(item => item.transcriptId)
      const transcripts: Transcript[] = selection.map((id: string) => this.#requireTranscript(review, id).transcript)
      const coverage = {
        frameTimesMs: [...new Set(selectedFrames.map(frame => frame.atMs))],
        transcribedAudio: intervalCoverage(transcripts),
        subtitles: subtitles?.coverage,
      }
      const receipt = { provider: 'local-ffmpeg', coverage, sha256: source.sha256, label: source.label, metadata, sourceBytes: source.size,
        inspectedAt: review.inspectedAt,
        browsing: review.selection ? { candidates: review.selection.count, expiresAt: review.expiresAt,
          sampleAtMs: review.sample && selectedFrames.includes(review.sample) ? review.sample.atMs : undefined, sampleError: review.sampleError } : undefined,
        observations: [{ kind: 'metadata' as const }, ...selectedFrames
          .map(frame => ({ kind: 'frame' as const, requestedMs: frame.requestedMs, atMs: frame.atMs })),
        ...transcripts.sort((a, b) => a.fromMs - b.fromMs)
          .map(({ transcriptId: _transcriptId, ...item }) => ({ kind: 'asr' as const, ...item })),
        ...(subtitles ? [{ kind: 'user-subtitles' as const, format: subtitles.format, fromMs: subtitles.fromMs,
          toMs: subtitles.toMs, text: subtitles.text }] : [])] }
      this.#receipts.set(receipt, { token:review.token, transcripts, subtitleId:subtitles?.subtitleId })
      return receipt
    })()
    return this.#track(work)
  }

  async dispose() {
    this.#closed = true
    this.#clear()
    await this.#work?.catch(() => {})
  }

  #track<T>(work: Promise<T>): Promise<T> {
    this.#work = work
    const clear = () => {
      if (this.#work === work) this.#work = null
      if (this.#pending?.work === work) this.#pending = null
    }
    void work.then(clear, clear)
    return work
  }

  async #select(review: Review, engine: LocalVideoEngine, sampleMidpoint: boolean) {
    const abort = review.controller.signal
    try {
      const pickSignal = AbortSignal.any([abort, AbortSignal.timeout(120_000)])
      let path: string | null
      if (review.interest) {
        const paths = await (this.#browsing?.candidates ?? pickVideoCandidates)(pickSignal)
        this.#owned(review.owner, review.token)
        if (!paths.length) { review.state = 'cancelled'; return }
        const selection = selectVideoCandidate(paths, review.interest)
        path = selection.path
        review.selection = { matches: selection.matches, count: selection.count }
      } else path = await this.#pick(pickSignal)
      if (abort.aborted) return
      if (!path) { review.state = 'cancelled'; return }
      const signal = AbortSignal.any([abort, AbortSignal.timeout(35_000)])
      const source = await identifySource(path, signal)
      this.#owned(review.owner, review.token)
      const metadata = await this.#budget('video-probe', signal, () => engine.probe(source.path, signal))
      await checkSource(source, signal)
      this.#owned(review.owner, review.token)
      review.source = source
      review.metadata = metadata
      review.inspectedAt = new Date().toISOString()
      if (review.interest && sampleMidpoint) {
        try {
          review.sample = await this.#sample(review, Math.floor(metadata.durationMs / 2))
        } catch (error) {
          const code = error instanceof Error ? error.message : ''
          if (code !== 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET' && code !== 'ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN') throw error
          review.sampleError = code
        }
        this.#owned(review.owner, review.token)
      }
      review.state = 'ready'
    } catch (error) {
      if (abort.aborted) return
      const code = error instanceof Error ? error.message : ''
      review.state = 'failed'
      review.error = code === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET' || /^ECOSYSTEM_VIDEO_[A-Z_]+$/u.test(code)
        ? code : 'ECOSYSTEM_VIDEO_FILE_UNAVAILABLE'
    }
  }

  #current(owner: Owner): string {
    if (this.#closed || owner.signal.aborted) throw new Error('ECOSYSTEM_VIDEO_UNAVAILABLE')
    let identity: string | null = null
    try { identity = this.#identity() } catch { /* The identity reader owns diagnostics. */ }
    if (this.#review && this.#review.identity !== identity) this.#clear()
    if (!identity) throw new Error('ECOSYSTEM_VIDEO_UNAVAILABLE')
    return identity
  }

  #owned(owner: Owner, token: unknown): Review {
    const identity = this.#current(owner)
    const review = this.#review
    if (!review || review.token !== token || review.identity !== identity || review.owner.signal !== owner.signal ||
        review.owner.id !== owner.id || review.controller.signal.aborted) throw new Error('ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
    if (Date.now() >= review.expiresAt) {
      this.#clear()
      throw new Error('ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
    }
    if (review.interest) {
      const current = this.#browsing?.interest()
      if (!current || current.intentionId !== review.interest.intentionId ||
          current.revision !== review.interest.revision || current.decisionId !== review.interest.decisionId) {
        this.#clear()
        throw new Error('ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
      }
    }
    return review
  }

  #clear() {
    const active = this.#review
    this.#review = null
    active?.detach()
    active?.controller.abort()
    active?.frames.clear()
    if (active) {
      active.detail = undefined
      active.subtitles = undefined
    }
    active?.transcripts.clear()
  }
}

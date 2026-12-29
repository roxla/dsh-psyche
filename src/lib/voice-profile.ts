import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { EcosystemRuntime } from './ecosystem-runtime.js'
import { localVoiceLease, localVoiceOperation, checkEcosystemVoiceReference, cloneEcosystemVoice, VOICE_CLONE_OPERATION,
  VOICE_REFERENCE_OPERATION, VOICE_MODEL_BINDING, VOICE_UPLOAD_LIMIT } from './ecosystem-voice.js'
import { VoiceCancellations } from './voice-cancellation.js'
import { pickVoiceReference } from './voice-reference-picker.js'

export interface VoiceProfileOwner { id: string; signal: AbortSignal }
type Coordinate = { id: string; instanceId: string; voiceRevision?: unknown }
type Reference = { file: string; label: string; digest: string; durationMs: number }
type StoredProfile = {
  daily?: boolean
  dailyProvider?: string
  modelBinding?: string
  revision: string; ownerId: string; identity: string; state: 'enabled' | 'disabled' | 'revoked'; reference: Reference | null
}
type PickStatus = { state: 'pending' | 'cancelled' } | { state: 'selected'; reference: Reference } |
  { state: 'failed'; reason: string }
type Selection = { token: string; owner: VoiceProfileOwner; identity: string; coordinate: Coordinate;
  service: ReturnType<typeof localVoiceLease>; stop: AbortController; status: PickStatus; detach(): void }

function sha256(bytes: Buffer) { return createHash('sha256').update(bytes).digest('hex') }

function localWavePath(file: string): boolean {
  return isAbsolute(file) && !file.includes('\0') && /\.wav$/iu.test(file) &&
    (process.platform !== 'win32' || /^[A-Z]:\\[^:]+$/iu.test(file))
}

function readSample(file: string): { file: string; bytes: Buffer } {
  try {
    if (!localWavePath(file)) throw new Error()
    const resolved = realpathSync.native(file)
    if (!localWavePath(resolved)) throw new Error()
    const fd = openSync(resolved, 'r')
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size < 44 || stat.size > VOICE_UPLOAD_LIMIT) throw new Error()
      const bytes = Buffer.alloc(stat.size)
      if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error()
      if (fstatSync(fd).size !== bytes.length) throw new Error()
      return { file: resolved, bytes }
    } finally { closeSync(fd) }
  } catch { throw new Error('ECOSYSTEM_VOICE_PROFILE_FILE_UNAVAILABLE') }
}

function verifiedSample(reference: Reference): Buffer {
  const { file, bytes } = readSample(reference.file)
  if (file === reference.file && sha256(bytes) === reference.digest) return bytes
  bytes.fill(0)
  throw new Error('ECOSYSTEM_VOICE_PROFILE_FILE_CHANGED')
}

function readProfile(file: string): StoredProfile | null {
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 16_384) throw new Error()
    const profile = JSON.parse(readFileSync(file, 'utf8')) as StoredProfile
    if (profile.daily !== undefined && typeof profile.daily !== 'boolean') throw new Error()
    if (typeof profile.revision !== 'string' || typeof profile.ownerId !== 'string' || typeof profile.identity !== 'string' ||
        !['enabled', 'disabled', 'revoked'].includes(profile.state)) throw new Error()
    const ref = profile.reference
    if (profile.state === 'revoked' ? ref !== null : !ref || typeof ref.file !== 'string' || !localWavePath(ref.file) ||
        typeof ref.label !== 'string' || !/^[0-9a-f]{64}$/u.test(ref.digest) || !Number.isSafeInteger(ref.durationMs)) throw new Error()
    return profile
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw new Error('ECOSYSTEM_VOICE_PROFILE_STORE_UNAVAILABLE')
  }
}

export class VoiceProfiles {
  readonly #runtime: EcosystemRuntime
  readonly #file: string
  readonly #identity: () => string | null
  readonly #pick: typeof pickVoiceReference
  #selection: Selection | null = null
  #pickWork: Promise<void> | null = null
  readonly #stopped = new VoiceCancellations()
  #preview: { owner: VoiceProfileOwner; coordinate: Coordinate; key?: string; stop: AbortController; work: Promise<unknown> } | null = null
  #closed = false
  #generation = new AbortController()
  readonly #principal: () => string | null

  constructor(runtime: EcosystemRuntime, file: string, identity: () => string | null, pick = pickVoiceReference,
    principal: () => string | null = () => null) {
    this.#principal = principal
    this.#runtime = runtime
    this.#file = file
    this.#identity = identity
    this.#pick = pick
  }

  #cloneAvailable({ id, instanceId, voiceRevision }: Coordinate) {
    const current = localVoiceOperation(this.#runtime, id, instanceId, VOICE_CLONE_OPERATION)
    return !!current && (voiceRevision === undefined || current.revision === voiceRevision)
  }

  view(owner: VoiceProfileOwner, coordinate: Coordinate) {
    const identity = this.#current(owner)
    const profile = readProfile(this.#file)
    const providerAvailable = this.#cloneAvailable(coordinate)
    if (!profile) return { revision: null, state: 'empty', providerAvailable }
    if (identity !== profile.identity || owner.id !== profile.ownerId) return { revision: profile.revision, state: 'unavailable', providerAvailable }
    let sample: 'ready' | 'missing' | 'changed' | null = null
    if (profile.reference) {
      try { verifiedSample(profile.reference).fill(0); sample = 'ready' }
      catch (error) { sample = error instanceof Error && error.message.endsWith('_CHANGED') ? 'changed' : 'missing' }
    }
    return { revision: profile.revision, state: profile.state, sample, providerAvailable, daily: profile.daily === true,
      modelChanged: profile.daily === true && profile.modelBinding !== VOICE_MODEL_BINDING,
      dailyCurrent: profile.daily === true && owner.id === this.#principal() && profile.modelBinding === VOICE_MODEL_BINDING && profile.dailyProvider === coordinate.instanceId && sample === 'ready' && providerAvailable,
      label: profile.reference?.label ?? null, durationMs: profile.reference?.durationMs ?? null }
  }

  get generation(): AbortSignal { return this.#generation.signal }

  // Existing profiles allow preview only. A daily grant never exposes the reference to a consumer.
  daily(coordinate: Coordinate): {
    revision: string
    signal: AbortSignal
    synthesize(text: string, stop: AbortSignal, emit?: import('./ecosystem-voice.js').VoiceFrameSink): ReturnType<typeof cloneEcosystemVoice>
  } | null {
    const profile = readProfile(this.#file)
    if (!profile?.daily || profile.state !== 'enabled') return null
    const reference = profile.reference
    if (this.#closed || !reference || profile.modelBinding !== VOICE_MODEL_BINDING || profile.dailyProvider !== coordinate.instanceId || profile.identity !== this.#identity() || profile.ownerId !== this.#principal() ||
        !this.#cloneAvailable(coordinate)) {
      throw new Error('ECOSYSTEM_VOICE_PROFILE_UNAVAILABLE')
    }
    const service = localVoiceLease(this.#runtime, coordinate.id, coordinate.instanceId, VOICE_CLONE_OPERATION, coordinate.voiceRevision)
    const generation = AbortSignal.any([this.#generation.signal, service.signal])
    const synthesize = async (text: string, stop: AbortSignal, emit?: import('./ecosystem-voice.js').VoiceFrameSink) => {
      const signal = AbortSignal.any([generation, stop])
      const check = () => {
        if (signal.aborted || this.#identity() !== profile.identity || this.#principal() !== profile.ownerId ||
            readProfile(this.#file)?.revision !== profile.revision) throw new Error('ECOSYSTEM_TASK_CANCELLED')
        service.check()
      }
      check()
      const bytes = verifiedSample(reference)
      try {
        const output = await cloneEcosystemVoice(this.#runtime, coordinate.id, coordinate.instanceId, bytes, text, signal,
          emit && (async (wave, index, active) => {
            check()
            verifiedSample(reference).fill(0)
            const frameSignal = AbortSignal.any([active, signal])
            frameSignal.throwIfAborted()
            await emit(wave, index, frameSignal)
            frameSignal.throwIfAborted()
            check()
          }))
        check()
        verifiedSample(reference).fill(0)
        return output
      } finally { bytes.fill(0) }
    }
    return { revision: profile.revision, signal: generation, synthesize }
  }

  #invalidate() {
    this.#generation.abort()
    this.#generation = new AbortController()
    this.#preview?.stop.abort()
    this.#cancelSelection()
  }

  start(owner: VoiceProfileOwner, coordinate: Coordinate) {
    const identity = this.#current(owner)
    if (this.#selection || this.#pickWork) throw new Error('ECOSYSTEM_VOICE_PROFILE_BUSY')
    const service = localVoiceLease(this.#runtime, coordinate.id, coordinate.instanceId, VOICE_REFERENCE_OPERATION, coordinate.voiceRevision)
    const stop = new AbortController()
    const revoke = () => this.#cancelSelection()
    const timeout = setTimeout(revoke, 120_000)
    timeout.unref()
    const selection: Selection = { owner, identity, coordinate: { ...coordinate }, service, stop, token: randomUUID(), status: { state: 'pending' }, detach() {
      owner.signal.removeEventListener('abort', revoke)
      service.signal.removeEventListener('abort', revoke)
      clearTimeout(timeout)
    } }
    owner.signal.addEventListener('abort', revoke, { once: true })
    service.signal.addEventListener('abort', revoke, { once: true })
    this.#selection = selection
    const work = this.#select(selection)
    this.#pickWork = work
    void work.finally(() => { if (this.#pickWork === work) this.#pickWork = null })
    return { token: selection.token }
  }

  poll(owner: VoiceProfileOwner, token: unknown, coordinate?: Coordinate) {
    const selection = this.#owned(owner, token, coordinate)
    const status = selection.status
    if (status.state === 'selected') return { state: status.state, label: status.reference.label, durationMs: status.reference.durationMs }
    if (status.state !== 'pending') this.#cancelSelection()
    return status
  }

  cancel(owner: VoiceProfileOwner, token: unknown) {
    this.#owned(owner, token)
    this.#cancelSelection()
  }

  save(owner: VoiceProfileOwner, coordinate: Coordinate, body: Record<string, unknown>) {
    const identity = this.#current(owner)
    const selection = this.#owned(owner, body.token, coordinate)
    if (selection.status.state !== 'selected' || body.referenceAuthorized !== true || !this.#cloneAvailable(coordinate)) {
      throw new Error('ECOSYSTEM_VOICE_PROFILE_INVALID_REQUEST')
    }
    this.#expect(body.revision)
    const reference = selection.status.reference
    verifiedSample(reference).fill(0)
    this.#write({ revision: randomUUID(), ownerId: owner.id, identity, state: 'enabled', reference })
    this.#invalidate()
    return this.view(owner, coordinate)
  }

  change(owner: VoiceProfileOwner, coordinate: Coordinate, revision: unknown, action: unknown) {
    const identity = this.#current(owner)
    const profile = this.#expect(revision)
    if (!profile || (action !== 'delete' && (identity !== profile.identity || owner.id !== profile.ownerId))) {
      throw new Error('ECOSYSTEM_VOICE_PROFILE_UNAVAILABLE')
    }
    if (action === 'delete') {
      try { unlinkSync(this.#file) } catch { throw new Error('ECOSYSTEM_VOICE_PROFILE_STORE_UNAVAILABLE') }
    } else if (action === 'use-daily' || action === 'preview-only') {
      if (action === 'use-daily') {
        localVoiceLease(this.#runtime, coordinate.id, coordinate.instanceId, VOICE_CLONE_OPERATION, coordinate.voiceRevision)
        if (profile.state !== 'enabled' || !profile.reference || owner.id !== this.#principal()) {
          throw new Error('ECOSYSTEM_VOICE_PROFILE_UNAVAILABLE')
        }
        verifiedSample(profile.reference).fill(0)
      }
      this.#write({ ...profile, revision: randomUUID(), daily: action === 'use-daily',
        modelBinding: action === 'use-daily' ? VOICE_MODEL_BINDING : undefined,
        dailyProvider: action === 'use-daily' ? coordinate.instanceId : undefined })
    } else {
      const state = action === 'disable' && profile.state === 'enabled' ? 'disabled'
        : action === 'enable' && profile.state === 'disabled' ? 'enabled'
          : action === 'revoke' && profile.state !== 'revoked' ? 'revoked' : null
      if (!state) throw new Error('ECOSYSTEM_VOICE_PROFILE_CONFLICT')
      if (state === 'enabled' && profile.reference) verifiedSample(profile.reference).fill(0)
      this.#write({ ...profile, revision: randomUUID(), state, daily: false, dailyProvider: undefined, modelBinding: undefined, reference: state === 'revoked' ? null : profile.reference })
    }
    this.#invalidate()
    return this.view(owner, coordinate)
  }

  #previewKey(owner: VoiceProfileOwner, coordinate: Coordinate, previewId: unknown) {
    if (previewId === undefined) return
    if (typeof previewId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(previewId)) {
      throw new Error('ECOSYSTEM_VOICE_PROFILE_INVALID_REQUEST')
    }
    return createHash('sha256').update(JSON.stringify([owner.id, coordinate.id, coordinate.instanceId, previewId])).digest('hex')
  }

  async preview(owner: VoiceProfileOwner, coordinate: Coordinate, revision: unknown, text: unknown, previewId?: unknown) {
    const identity = this.#current(owner)
    const profile = this.#expect(revision)
    if (!profile?.reference || profile.state !== 'enabled' || identity !== profile.identity || owner.id !== profile.ownerId ||
        typeof text !== 'string' || !text.trim() || [...text.trim()].length > 72 || text.includes('\0')) {
      throw new Error('ECOSYSTEM_VOICE_PROFILE_INVALID_REQUEST')
    }
    const key = this.#previewKey(owner, coordinate, previewId)
    if (key) this.#stopped.check(owner.signal, key)
    if (this.#preview) throw new Error('ECOSYSTEM_VOICE_PROFILE_BUSY')
    const service = localVoiceLease(this.#runtime, coordinate.id, coordinate.instanceId, VOICE_CLONE_OPERATION, coordinate.voiceRevision)
    const bytes = verifiedSample(profile.reference)
    const stop = new AbortController()
    const signal = AbortSignal.any([owner.signal, stop.signal, service.signal, this.#generation.signal])
    const work = cloneEcosystemVoice(this.#runtime, coordinate.id, coordinate.instanceId, bytes, text, signal)
    this.#preview = { owner, coordinate, key, stop, work }
    try {
      const output = await work
      if (signal.aborted || this.#current(owner) !== identity) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      this.#expect(profile.revision)
      service.check()
      verifiedSample(profile.reference).fill(0)
      return output
    } finally {
      bytes.fill(0)
      this.#preview = null
    }
  }

  stop(owner: VoiceProfileOwner, coordinate: Coordinate, previewId?: unknown): boolean {
    this.#current(owner)
    const key = this.#previewKey(owner, coordinate, previewId)
    if (key) this.#stopped.stop(owner.signal, key)
    if (!this.#preview || this.#preview.key !== key || this.#preview.owner.id !== owner.id ||
        this.#preview.owner.signal !== owner.signal || this.#preview.coordinate.id !== coordinate.id ||
        this.#preview.coordinate.instanceId !== coordinate.instanceId) return false
    this.#preview.stop.abort()
    return true
  }

  async dispose() {
    this.#closed = true
    this.#generation.abort()
    this.#cancelSelection()
    this.#preview?.stop.abort()
    await Promise.allSettled([this.#pickWork, this.#preview?.work])
  }

  async #select(selection: Selection) {
    try {
      const file = await this.#pick(selection.stop.signal)
      if (selection.stop.signal.aborted) return
      this.#owned(selection.owner, selection.token)
      if (!file) { selection.status = { state: 'cancelled' }; return }
      const sample = readSample(file)
      try {
        const { id, instanceId } = selection.coordinate
        const durationMs = await checkEcosystemVoiceReference(this.#runtime, id, instanceId, sample.bytes, selection.stop.signal)
        if (selection.stop.signal.aborted) return
        this.#owned(selection.owner, selection.token)
        selection.status = { state: 'selected', reference: { file: sample.file, label: basename(sample.file),
          digest: sha256(sample.bytes), durationMs } }
      } finally { sample.bytes.fill(0) }
    } catch (error) {
      if (selection.stop.signal.aborted) return
      const code = error instanceof Error ? error.message : ''
      selection.status = { state: 'failed', reason: /^ECOSYSTEM_VOICE_[A-Z_]+$/u.test(code) ? code : 'ECOSYSTEM_VOICE_PICKER_UNAVAILABLE' }
    }
  }

  #current(owner: VoiceProfileOwner): string {
    const identity = this.#identity()
    if (this.#closed || owner.signal.aborted || !identity) throw new Error('ECOSYSTEM_VOICE_PROFILE_UNAVAILABLE')
    return identity
  }

  #owned(owner: VoiceProfileOwner, token: unknown, coordinate?: Coordinate) {
    const identity = this.#current(owner)
    const selection = this.#selection
    if (!selection || selection.identity !== identity || selection.owner.signal !== owner.signal ||
        selection.owner.id !== owner.id || selection.token !== token ||
        (coordinate && (selection.coordinate.id !== coordinate.id || selection.coordinate.instanceId !== coordinate.instanceId ||
          (coordinate.voiceRevision !== undefined && coordinate.voiceRevision !== selection.service.revision)))) {
      throw new Error('ECOSYSTEM_VOICE_PROFILE_SELECTION_EXPIRED')
    }
    try { selection.service.check() } catch {
      this.#cancelSelection()
      throw new Error('ECOSYSTEM_VOICE_PROFILE_SELECTION_EXPIRED')
    }
    return selection
  }

  #cancelSelection() {
    const prior = this.#selection
    this.#selection = null
    prior?.detach()
    prior?.stop.abort()
  }

  #expect(revision: unknown): StoredProfile | null {
    const profile = readProfile(this.#file)
    if ((profile?.revision ?? null) !== revision) throw new Error('ECOSYSTEM_VOICE_PROFILE_CONFLICT')
    return profile
  }

  #write(profile: StoredProfile) {
    const temporary = `${this.#file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(profile) + '\n', { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temporary, this.#file)
    } catch {
      try { unlinkSync(temporary) } catch {}
      throw new Error('ECOSYSTEM_VOICE_PROFILE_STORE_UNAVAILABLE')
    }
  }
}

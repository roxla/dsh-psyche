import { VoiceCancellations } from './voice-cancellation.js'
import type { EcosystemRuntime } from './ecosystem-runtime.js'
import { localVoiceOperation, localVoiceInput, cloneEcosystemVoice, transcribeEcosystemVoice, VOICE_CLONE_OPERATION,
  VOICE_TRANSCRIBE_OPERATION, VOICE_UPLOAD_CHUNK, VOICE_UPLOAD_LIMIT } from './ecosystem-voice.js'

interface Upload {
  id: string
  participant: string
  instanceId: string
  revision: number
  microphoneKey?: string
  purpose: 'transcribe' | 'clone'
  input: string
  owner: AbortSignal
  bytes: Buffer
  received: number
  stop: AbortController
  detach(): void
  processing: boolean
}

/** Keeps one explicitly supplied preview clip in memory until processing, cancellation or owner revocation. */
export class VoicePreviewUpload {
  readonly #runtime: EcosystemRuntime
  #upload: Upload | null = null
  #work: Promise<unknown> | null = null
  #closed = false
  readonly #retired = new VoiceCancellations()

  constructor(runtime: EcosystemRuntime) { this.#runtime = runtime }

  begin(owner: AbortSignal, body: Record<string, unknown>) {
    const { uploadId, id, instanceId, recognizer, size, text, referenceAuthorized, microphoneKey } = body
    const purpose = body.purpose ?? 'transcribe'
    if (this.#closed || owner.aborted) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
    if ((purpose !== 'transcribe' && purpose !== 'clone') || typeof uploadId !== 'string' || !/^[a-f0-9-]{36}$/u.test(uploadId) ||
        typeof id !== 'string' || typeof instanceId !== 'string' ||
        typeof size !== 'number' || !Number.isSafeInteger(size) || size < 44 || size > VOICE_UPLOAD_LIMIT) {
      throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
    }
    this.#retired.check(owner, uploadId)
    const input = purpose === 'clone' ? text : recognizer
    if (typeof input !== 'string' || !input.trim() || input.includes('\0') || (purpose === 'clone'
      ? referenceAuthorized !== true || [...input.trim()].length > 72
      : input.length > 200)) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
    const operation = purpose === 'clone' ? VOICE_CLONE_OPERATION : VOICE_TRANSCRIBE_OPERATION
    const revision = localVoiceOperation(this.#runtime, id, instanceId, operation)?.revision
    if (revision === undefined || (body.voiceRevision !== undefined && body.voiceRevision !== revision)) {
      throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
    }
    // A live recording belongs to the recognizer selected before capture.
    // File previews use the explicit participant and its media lifetime.
    if (microphoneKey !== undefined && (purpose !== 'transcribe' || typeof microphoneKey !== 'string' ||
        !this.#sameInput(id, instanceId, microphoneKey))) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
    if (this.#upload || this.#work) {
      const existing = this.#upload
      if (existing && !existing.processing && existing.owner === owner && existing.id === uploadId && existing.participant === id &&
          existing.instanceId === instanceId && existing.revision === revision && existing.microphoneKey === microphoneKey &&
          existing.purpose === purpose && existing.input === input && existing.bytes.length === size) {
        return { uploadId, received: existing.received }
      }
      throw new Error('ECOSYSTEM_VOICE_BUSY')
    }
    const lifetime = this.#runtime.mediaLifetime(id, instanceId, revision)
    const upload: Upload = { id: uploadId, participant: id, instanceId, revision, microphoneKey, purpose, input, owner, bytes: Buffer.alloc(size),
      received: 0, stop: new AbortController(), processing: false, detach: () => {
        owner.removeEventListener('abort', revoke)
        lifetime.removeEventListener('abort', revoke)
        clearTimeout(timeout)
      } }
    const revoke = () => this.#abort(upload)
    const timeout = setTimeout(revoke, 120_000)
    timeout.unref()
    owner.addEventListener('abort', revoke, { once: true })
    lifetime.addEventListener('abort', revoke, { once: true })
    this.#upload = upload
    return { uploadId, received: 0 }
  }

  append(owner: AbortSignal, uploadId: unknown, offset: unknown, chunk: unknown): { received: number } {
    const upload = this.#owned(owner, uploadId)
    if (upload.processing || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
        typeof chunk !== 'string' || !chunk || chunk.length > VOICE_UPLOAD_CHUNK * 4 / 3 || chunk.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/u.test(chunk)) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
    const bytes = Buffer.from(chunk, 'base64')
    try {
      if (!bytes.length || bytes.length > VOICE_UPLOAD_CHUNK || bytes.toString('base64') !== chunk || offset + bytes.length > upload.bytes.length) {
        throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
      }
      if (offset !== upload.received) {
        if (offset + bytes.length <= upload.received && upload.bytes.subarray(offset, offset + bytes.length).equals(bytes)) {
          return { received: upload.received }
        }
        throw new Error('ECOSYSTEM_VOICE_UPLOAD_CONFLICT')
      }
      bytes.copy(upload.bytes, offset)
      upload.received += bytes.length
      return { received: upload.received }
    } finally {
      bytes.fill(0)
    }
  }

  async finish(owner: AbortSignal, id: unknown) {
    const upload = this.#owned(owner, id)
    if (upload.processing || upload.received !== upload.bytes.length) throw new Error('ECOSYSTEM_VOICE_UPLOAD_CONFLICT')
    upload.processing = true
    const process = upload.purpose === 'clone' ? cloneEcosystemVoice : transcribeEcosystemVoice
    const work = process(this.#runtime, upload.participant, upload.instanceId, upload.bytes, upload.input, upload.stop.signal)
    this.#work = work
    try {
      const result = await work
      if (upload.stop.signal.aborted || !this.#current(upload)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      return result
    } finally {
      this.#clear(upload)
      this.#work = null
    }
  }

  cancel(owner: AbortSignal, id: unknown): boolean {
    if (owner.aborted || typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) return false
    this.#retired.stop(owner, id)
    if (!this.#upload || this.#upload.owner !== owner || this.#upload.id !== id) return false
    this.#abort(this.#upload)
    return true
  }

  async dispose(): Promise<void> {
    this.#closed = true
    if (this.#upload) this.#abort(this.#upload)
    await this.#work?.catch(() => undefined)
  }

  #sameInput(id: string, instanceId: string, key: string): boolean {
    const selected = localVoiceInput(this.#runtime)
    return selected?.id === id && selected.instanceId === instanceId && selected.key === key
  }

  #current(upload: Upload): boolean {
    const operation = upload.purpose === 'clone' ? VOICE_CLONE_OPERATION : VOICE_TRANSCRIBE_OPERATION
    return localVoiceOperation(this.#runtime, upload.participant, upload.instanceId, operation)?.revision === upload.revision &&
      (upload.microphoneKey === undefined || this.#sameInput(upload.participant, upload.instanceId, upload.microphoneKey))
  }

  #owned(owner: AbortSignal, id: unknown): Upload {
    const upload = this.#upload
    if (!upload || owner.aborted || upload.owner !== owner || upload.id !== id || upload.stop.signal.aborted) {
      throw new Error('ECOSYSTEM_VOICE_UPLOAD_EXPIRED')
    }
    if (!this.#current(upload)) {
      this.#abort(upload)
      throw new Error('ECOSYSTEM_VOICE_UPLOAD_EXPIRED')
    }
    return upload
  }

  #abort(upload: Upload): void {
    upload.stop.abort()
    if (!upload.processing) this.#clear(upload)
  }

  #clear(upload: Upload): void {
    this.#retired.stop(upload.owner, upload.id)
    upload.detach()
    upload.bytes.fill(0)
    if (this.#upload === upload) this.#upload = null
  }
}

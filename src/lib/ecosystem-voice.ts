import { createHash } from 'node:crypto'
import { PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'
import { dataRecord } from './ecosystem-manifest.js'
import type { EcosystemRuntime } from './ecosystem-runtime.js'

export const VOICE_COMPONENT = 'roxla.psyche-voice'
export const VOICE_LIST_OPERATION = 'voice-list'
export const VOICE_PREVIEW_OPERATION = 'synthesize-preview'
export const VOICE_RECOGNIZERS_OPERATION = 'voice-recognizers'
export const VOICE_TRANSCRIBE_OPERATION = 'transcribe-preview'
export const VOICE_PRELOAD_OPERATION = 'voice-model-preload'
export const VOICE_CLONE_STATUS_OPERATION = 'voice-clone-status'
export const VOICE_CLONE_OPERATION = 'clone-voice-preview'
export const VOICE_REFERENCE_OPERATION = 'voice-reference-check'
const VOICE_CLONE_PROVIDER = 'moss-tts-nano-onnx-cpu'
const model = '94ea629dcc16ad277491625c2b80f55b770c070770e16fe022b7ffd1081012f5'
const engine = '99477efaff28c12c0c8e16a6b4aab4e880a70851693fa303d932415ba180cbd5'
export const VOICE_MODEL_BINDING = [VOICE_CLONE_PROVIDER, engine, model].join('/')
export const VOICE_OUTPUT_LIMIT = 2_671_000
export const VOICE_TRANSCRIBE_INPUT_LIMIT = 1_350_000
export const VOICE_TRANSCRIBE_OUTPUT_LIMIT = 64_000
export const VOICE_UPLOAD_LIMIT = 1_000_000
export const VOICE_UPLOAD_CHUNK = 24_000

/** Only caller-supplied text or inline audio can cross the participant boundary. */
export function validateVoicePayload(operation: 'voice-synthesize' | 'voice-transcribe', value: unknown,
  direction: 'input' | 'output'): void {
  const row = dataRecord(value)
  const synthesizing = operation === 'voice-synthesize'
  const input = direction === 'input'
  if (Object.keys(row).length !== 1) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
  if (synthesizing === input) {
    if (typeof row.text !== 'string' || !row.text.trim() || row.text.length > (input ? 320 : 6400)) {
      throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
    }
    return
  }
  if (typeof row.wave !== 'string' || !row.wave || row.wave.length > (input ? VOICE_TRANSCRIBE_INPUT_LIMIT : VOICE_OUTPUT_LIMIT)) {
    throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
  }
  const wave = Buffer.from(row.wave, 'base64')
  if (wave.toString('base64') !== row.wave || wave.length < 44 || wave.toString('ascii', 0, 4) !== 'RIFF' ||
      wave.readUInt32LE(4) + 8 !== wave.length || wave.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
  }
}

function voiceInfo(value: unknown) {
  const { name, culture } = dataRecord(value)
  if (typeof name !== 'string' || !name || name.length > 200 || typeof culture !== 'string' || culture.length > 30) {
    throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  }
  return { name, culture }
}

export function availableLocalVoiceOperation(runtime: EcosystemRuntime, id: string, instanceId: string, operation: string): boolean {
  return localVoiceOperation(runtime, id, instanceId, operation) !== undefined
}

export function localVoiceOperation(runtime: EcosystemRuntime, id: string, instanceId: string,
  operation: string): { revision: number } | undefined {
  return runtime.list().find(item => item.id === id && item.instanceId === instanceId && item.component === VOICE_COMPONENT &&
    item.peerFingerprint === null && item.status === 'active' && item.capabilities.some(capability => capability.available &&
      capability.kind === PSYCHE_PROTOCOLS.media.kind && capability.apiVersion === PSYCHE_PROTOCOLS.media.apiVersion &&
      capability.operations.includes(operation)))
}

// A participant can replace a model or recognizer without changing its instance.
export function localVoiceLease(runtime: EcosystemRuntime, id: string, instanceId: string,
  operation: string, expected?: unknown) {
  const revision = localVoiceOperation(runtime, id, instanceId, operation)?.revision
  if (revision === undefined || (expected !== undefined && expected !== revision)) {
    throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  }
  const signal = runtime.mediaLifetime(id, instanceId, revision)
  function check() {
    if (signal.aborted || localVoiceOperation(runtime, id, instanceId, operation)?.revision !== revision) {
      throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
    }
  }
  if (signal.aborted) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  return { revision, signal, check }
}

function voiceMetrics(value: unknown) {
  if (value == null) return null
  const data = dataRecord(value)
  const count = (n: unknown) => {
    if (typeof n !== 'number' || n < 0 || !Number.isFinite(n) || n > Number.MAX_SAFE_INTEGER) {
      throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
    }
    return Math.round(n)
  }
  const last = data.last ? dataRecord(data.last) : null
  const failure = data.failure === 'cancelled' || data.failure === 'timeout' || data.failure === 'unavailable' ? data.failure : null
  return {
    starts: count(data.starts), generations: count(data.generations), loaded: data.loaded === true,
    preloadMs: data.preloadMs == null ? null : count(data.preloadMs),
    resident: data.resident === true, busy: data.busy === true, failure,
    last: last ? { warm: last.warm === true, firstPcmMs: count(last.firstPcmMs), totalMs: count(last.totalMs),
      firstSignalMs: last.firstSignalMs == null ? null : count(last.firstSignalMs),
      cpuMs: last.cpuMs == null ? null : count(last.cpuMs), loadMs: last.loadMs == null ? null : count(last.loadMs),
      rssBytes: last.rssBytes == null ? null : count(last.rssBytes),
      peakRssBytes: last.peakRssBytes == null ? null : count(last.peakRssBytes),
      durationMs: count(last.durationMs), consumerMs: count(last.consumerMs), chunks: count(last.chunks) } : null,
  }
}

export async function voiceWorkerState(runtime: EcosystemRuntime, id: string, instanceId: string,
  operation: 'voice-model-state' | 'voice-model-release', signal: AbortSignal) {
  if (!availableLocalVoiceOperation(runtime, id, instanceId, operation)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const result = await runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.media, operation, null, signal)
  const diagnostics = voiceMetrics(dataRecord(result.output).diagnostics)
  if (!diagnostics || (operation === 'voice-model-release' && diagnostics.resident)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  result.authorize()
  return diagnostics
}

export async function readVoiceCloneStatus(runtime: EcosystemRuntime, id: string, instanceId: string, signal?: AbortSignal, preload = false) {
  const operation = preload ? VOICE_PRELOAD_OPERATION : VOICE_CLONE_STATUS_OPERATION
  if (!availableLocalVoiceOperation(runtime, id, instanceId, operation)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const result = await runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.media, operation, null, signal)
  const status = dataRecord(result.output)
  const { provider, ready, reason } = status
  if (ready && (status.model !== model || status.runtime !== engine)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  if (provider !== VOICE_CLONE_PROVIDER || (ready !== true && ready !== false) ||
      (ready ? reason !== null : reason !== 'not-configured' && reason !== 'runtime-unavailable')) {
    throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  }
  const issues = status.issues === undefined ? [] : status.issues
  const settings = ['PSYCHE_MOSS_PYTHON', 'PSYCHE_MOSS_ENGINE', 'PSYCHE_MOSS_MODELS']
  if (!Array.isArray(issues) || issues.length > settings.length || (issues.length && reason !== 'not-configured') ||
      issues.some(issue => typeof issue !== 'string' || !settings.includes(issue)) || new Set(issues).size !== issues.length) {
    throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  }
  const diagnostics = voiceMetrics(status.diagnostics)
  if (preload && (!ready || !diagnostics?.loaded)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  result.authorize()
  return { provider, ready, reason, issues, diagnostics, model: ready ? model : null, runtime: ready ? engine : null }
}

export async function readEcosystemRecognizers(runtime: EcosystemRuntime, id: string, instanceId: string, signal?: AbortSignal) {
  if (!availableLocalVoiceOperation(runtime, id, instanceId, VOICE_RECOGNIZERS_OPERATION)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const result = await runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.media, VOICE_RECOGNIZERS_OPERATION, null, signal)
  const { recognizers } = dataRecord(result.output)
  if (!Array.isArray(recognizers) || recognizers.length > 64) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const available = recognizers.map(voiceInfo)
  result.authorize()
  return available
}

export async function transcribeEcosystemVoice(runtime: EcosystemRuntime, id: string, instanceId: string,
  wave: Buffer, recognizer: string, signal: AbortSignal) {
  if (!availableLocalVoiceOperation(runtime, id, instanceId, VOICE_TRANSCRIBE_OPERATION)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const result = await runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.media,
    VOICE_TRANSCRIBE_OPERATION, { wave: wave.toString('base64'), recognizer }, signal)
  const { segments, recognizer: chosen, format } = dataRecord(result.output)
  const selected = voiceInfo(chosen)
  const { durationMs } = dataRecord(format)
  if (selected.name !== recognizer || !Array.isArray(segments) || segments.length > 16 ||
      typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > 30_000) {
    throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  }
  let lastStart = -1
  const validated = segments.map((item) => {
    const { text, confidence, startMs, durationMs: length } = dataRecord(item)
    if (typeof text !== 'string' || !text.trim() || text.length > 400 || typeof confidence !== 'number' || confidence < 0 || confidence > 1 ||
        typeof startMs !== 'number' || !Number.isSafeInteger(startMs) || startMs <= lastStart || startMs < 0 ||
        typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || startMs + length > durationMs) {
      throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
    }
    lastStart = startMs
    return { text: text.trim(), confidence, startMs, durationMs: length }
  })
  result.authorize()
  return { recognizer: selected, durationMs, text: validated.map(segment => segment.text).join(' '), segments: validated }
}

export function localVoiceInput(runtime: EcosystemRuntime) {
  return selectLocalVoiceProvider(runtime, [VOICE_RECOGNIZERS_OPERATION, VOICE_TRANSCRIBE_OPERATION])
}

function selectLocalVoiceProvider(runtime: EcosystemRuntime, operations: readonly string[]) {
    const providers = runtime.list().filter(item => item.component === VOICE_COMPONENT && item.peerFingerprint === null && item.status === 'active' &&
      item.instanceId && item.capabilities.some(capability => capability.available && capability.kind === PSYCHE_PROTOCOLS.media.kind &&
        capability.apiVersion === PSYCHE_PROTOCOLS.media.apiVersion && operations.every(operation => capability.operations.includes(operation))))
    const item = providers.length === 1 ? providers[0] : null
    if (!item?.instanceId) return null
    return { id: item.id, instanceId: item.instanceId, key: `${item.id}/${item.instanceId}/${item.revision}` }
}

export function createQqVoiceInput(runtime: EcosystemRuntime) {
  const selected = () => localVoiceInput(runtime)
  return {
    instance: () => selected()?.key ?? null,
    async transcribe(key: string, wave: Buffer, signal: AbortSignal) {
      const item = selected()
      if (!item || item.key !== key) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
      const engines = await readEcosystemRecognizers(runtime, item.id, item.instanceId, signal)
      if (signal.aborted || selected()?.key !== key) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      const engine = engines.find(engine => /^zh(?:-|$)/iu.test(engine.culture)) ?? engines[0]
      if (!engine) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
      const result = await transcribeEcosystemVoice(runtime, item.id, item.instanceId, wave, engine.name, signal)
      if (signal.aborted || selected()?.key !== key) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      return result.text
    },
  }
}

// Leave headroom for the pinned 112-frame decoder and the stereo PCM output limit.
export const DAILY_SPEECH_LIMIT = 24

const technicalChar = /[a-z0-9_./+-]/iu

/** Keep a version number or identifier together when it fits in the next segment. */
function speechBoundary(chars: string[], start: number, end: number): number {
  if (end >= chars.length || !technicalChar.test(chars[end])) return end
  let cut = end
  while (cut > start && technicalChar.test(chars[cut - 1])) cut--
  return cut > start ? cut : end
}

export function speechSegments(text: string, limit: number): string[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
  const chars = [...text.replace(/\s+/gu, ' ').trim()]
  const segments: string[] = []
  for (let start = 0; start < chars.length;) {
    let end = Math.min(chars.length, start + limit)
    if (end < chars.length) {
      for (let cut = end; cut > start + limit / 2; cut--) {
        if (chars[cut - 1] === '.' && technicalChar.test(chars[cut])) continue
        if (/[。！？；，、.!?;,\s]/u.test(chars[cut - 1])) { end = cut; break }
      }
    }
    end = speechBoundary(chars, start, end)
    const segment = chars.slice(start, end).join('').trim()
    if (segment) segments.push(segment)
    start = end
  }
  return segments
}

/** Emit only stable boundaries. Appending text must never repartition an earlier utterance. */
export function incrementalSpeechSegments(text: string, limit: number, complete: boolean): string[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
  const chars = [...text.replace(/\s+/gu, ' ').trim()]
  const segments: string[] = []
  let start = 0
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]
    if (i === start && char === ' ') { start++; continue }
    const length = i - start + 1
    const sentence = /[。！？!?；;]/u.test(char) || (char === '.' && chars[i + 1] === ' ')
    const pause = length >= limit / 2 && /[，、, ]/u.test(char)
    if (length < limit && !pause && !(sentence && length >= Math.min(8, limit))) continue
    // A trailing ASCII token needs one more character to settle its boundary.
    if (!complete && i === chars.length - 1 && (technicalChar.test(char) || /[\uD800-\uDBFF]/u.test(char))) break
    const end = length === limit ? speechBoundary(chars, start, i + 1) : i + 1
    const segment = chars.slice(start, end).join('').trim()
    if (segment) segments.push(segment)
    start = end
    i = end - 1
  }
  if (complete && start < chars.length) segments.push(chars.slice(start).join(''))
  return segments
}

export function speechPrefix(segments: string[], count: number): string {
  return count === 0 ? '' : createHash('sha256').update(JSON.stringify(segments.slice(0, count))).digest('hex')
}

export type VoiceFrameSink = (wave: Buffer, index: number, signal: AbortSignal) => Promise<void>

// Only coarse playback controls cross the component boundary.
export function speechExpression(text: string, presence?: import('dsh-psyche-contract').PsychePersonaPresence | null) {
  const mood = presence?.mood
  if (!mood || mood === 'steady') return undefined
  const technical = /[{}`]|https?:\/\/|\b(?:api|sql|http|npm|git|json|error|v?\d+\.\d+)\b|代码|命令|函数|参数|接口|报错|编译|日志/iu.test(text)
  if (technical) return undefined
  if (mood === 'quiet') return { rate: -1, volume: 88 }
  if (mood === 'bright') return { rate: 1, volume: 100 }
  return { rate: 0, volume: 96 }
}

export function createLocalVoiceOutput(runtime: EcosystemRuntime, profiles?: import('./voice-profile.js').VoiceProfiles) {
  const selected = () => {
    const item = selectLocalVoiceProvider(runtime, [VOICE_LIST_OPERATION, VOICE_PREVIEW_OPERATION])
    if (!item) return null
    try {
      const daily = profiles?.daily(item)
      return { ...item, daily, key: daily ? item.key + '/' + daily.revision : item.key }
    } catch { return null }
  }
  return {
    instance: () => selected()?.key ?? null,
    limit: () => selected()?.daily ? DAILY_SPEECH_LIMIT : 200,
    segments: (text: string) => speechSegments(text, selected()?.daily ? DAILY_SPEECH_LIMIT : 200),
    async synthesize(key: string, text: string, signal: AbortSignal, emit?: VoiceFrameSink) {
      const item = selected()
      if (!item || item.key !== key) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
      if (profiles) signal = AbortSignal.any([signal, profiles.generation])
      if (item.daily) {
        if ([...text].length > 72) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
        const output = await item.daily.synthesize(text, signal, emit && (async (wave, index, active) => {
          if (signal.aborted || selected()?.key !== key) throw new Error('ECOSYSTEM_TASK_CANCELLED')
          await emit(wave, index, active)
        }))
        if (signal.aborted || selected()?.key !== key) throw new Error('ECOSYSTEM_TASK_CANCELLED')
        return output.wave
      }
      const { voices } = await readEcosystemVoices(runtime, item.id, item.instanceId, signal)
      if (signal.aborted || selected()?.key !== key) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      const voice = voices.find(candidate => /^zh(?:-|$)/iu.test(candidate.culture)) ?? voices[0]
      if (!voice) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
      const result = await synthesizeEcosystemVoice(runtime, item.id, item.instanceId, text, voice.name, signal, runtime.dailySpeechExpression?.(text))
      if (signal.aborted || selected()?.key !== key) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      return result.wave
    },
  }
}

export async function cloneEcosystemVoice(runtime: EcosystemRuntime, id: string, instanceId: string, reference: Buffer,
  text: string, signal: AbortSignal, emit?: VoiceFrameSink) {
  if (!availableLocalVoiceOperation(runtime, id, instanceId, VOICE_CLONE_OPERATION)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const result = await runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.media, VOICE_CLONE_OPERATION,
    { wave: reference.toString('base64'), text, referenceAuthorized: true, model, runtime: engine }, signal, undefined, emit)
  const output = dataRecord(result.output)
  if (output.model !== model || output.runtime !== engine) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const { wave, provider, format } = output
  if (provider !== VOICE_CLONE_PROVIDER) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const preview = voicePreviewOutput(wave, format)
  result.authorize()
  return { ...preview, provider }
}

export async function checkEcosystemVoiceReference(runtime: EcosystemRuntime, id: string, instanceId: string,
  reference: Buffer, signal: AbortSignal): Promise<number> {
  if (!availableLocalVoiceOperation(runtime, id, instanceId, VOICE_REFERENCE_OPERATION)) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const result = await runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.media, VOICE_REFERENCE_OPERATION,
    { wave: reference.toString('base64') }, signal)
  const { durationMs, bitsPerSample, channels, sampleRate } = dataRecord(result.output)
  if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 1_000 || durationMs > 12_000 ||
      bitsPerSample !== 16 || (channels !== 1 && channels !== 2) || typeof sampleRate !== 'number' ||
      !Number.isSafeInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 48_000) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  result.authorize()
  return durationMs
}

export async function readEcosystemVoices(runtime: EcosystemRuntime, id: string, instanceId: string, signal?: AbortSignal) {
  if (!runtime.list().some(item => item.id === id && item.instanceId === instanceId && item.component === VOICE_COMPONENT)) {
    throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  }
  const result = await runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.media, VOICE_LIST_OPERATION, null, signal)
  const { voices } = dataRecord(result.output)
  if (!Array.isArray(voices) || voices.length > 64) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const available = voices.map(voiceInfo)
  result.authorize()
  return { voices: available }
}

export async function synthesizeEcosystemVoice(runtime: EcosystemRuntime, id: string, instanceId: string, text: unknown, voice: unknown,
  signal?: AbortSignal, expression?: { rate: number; volume: number }) {
  if (!runtime.list().some(item => item.id === id && item.instanceId === instanceId && item.component === VOICE_COMPONENT)) {
    throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  }
  if (typeof text !== 'string' || !text.trim() || [...text].length > 320 || text.includes('\0') ||
      typeof voice !== 'string' || !voice || voice.length > 200) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
  const result = await runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.media, VOICE_PREVIEW_OPERATION, { text, voice, ...expression }, signal)
  const { wave, voice: chosen, format } = dataRecord(result.output)
  const selected = voiceInfo(chosen)
  if (selected.name !== voice) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const preview = voicePreviewOutput(wave, format)
  result.authorize()
  return { ...preview, voice: selected }
}

function voicePreviewOutput(wave: unknown, format: unknown) {
  const { durationMs } = dataRecord(format)
  if (typeof wave !== 'string' || wave.length > VOICE_OUTPUT_LIMIT || wave.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(wave) || typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) ||
      durationMs < 1 || durationMs > 45_000) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  const header = Buffer.from(wave.slice(0, 16), 'base64')
  if (header.length !== 12 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
  }
  return { wave, durationMs }
}

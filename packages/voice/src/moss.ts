import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectPcmWave, prepareSpeechWave, MAX_WAVE_BYTES } from './wave.js'

export const MOSS_PROVIDER = 'moss-tts-nano-onnx-cpu'
export const MOSS_MODEL = '94ea629dcc16ad277491625c2b80f55b770c070770e16fe022b7ffd1081012f5'
export const MOSS_RUNTIME = '99477efaff28c12c0c8e16a6b4aab4e880a70851693fa303d932415ba180cbd5'
export const MAX_MOSS_TEXT = 72
export const MAX_MOSS_REFERENCE_BYTES = 1_000_000
const script = fileURLToPath(new URL('../moss-onnx.py', import.meta.url))

export function inspectMossReference(wave: Buffer) {
  if (wave.length > MAX_MOSS_REFERENCE_BYTES) throw new Error('VOICE_INVALID_PCM_WAVE')
  const reference = inspectPcmWave(wave)
  if (reference.bitsPerSample !== 16 || reference.durationMs < 1_000 || reference.durationMs > 12_000) {
    throw new Error('VOICE_INVALID_PCM_WAVE')
  }
  return reference
}

function hasFile(path: string) {
  try { return statSync(path).isFile() } catch { return false }
}

export function inspectMossConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const python = env.PSYCHE_MOSS_PYTHON ?? ''
  const runtime = env.PSYCHE_MOSS_ENGINE ?? ''
  const models = env.PSYCHE_MOSS_MODELS ?? ''
  const issues: string[] = []
  if (!isAbsolute(python) || !hasFile(python)) issues.push('PSYCHE_MOSS_PYTHON')
  if (!isAbsolute(runtime) || !hasFile(runtime)) issues.push('PSYCHE_MOSS_ENGINE')
  if (!isAbsolute(models) || !hasFile(join(models, 'MOSS-TTS-Nano-100M-ONNX', 'browser_poc_manifest.json')) ||
      !hasFile(join(models, 'MOSS-Audio-Tokenizer-Nano-ONNX', 'codec_browser_onnx_meta.json'))) {
    issues.push('PSYCHE_MOSS_MODELS')
  }
  return issues
}

export function createMossVoiceProvider(env: NodeJS.ProcessEnv = process.env) {
  if (inspectMossConfiguration(env).length) return null
  const command = { python: env.PSYCHE_MOSS_PYTHON!, runtime: env.PSYCHE_MOSS_ENGINE!, models: env.PSYCHE_MOSS_MODELS! }
  const lifetime = new AbortController()
  let busy = false
  let idle: NodeJS.Timeout | undefined
  let worker: ReturnType<typeof launch> | undefined
  let starts = 0
  let generations = 0
  const preload = JSON.stringify({ preload: true, model: MOSS_MODEL, runtime: MOSS_RUNTIME })
  let failure: 'timeout' | 'cancelled' | 'unavailable' | null = null
  type Resources = { cpuMs?: number; loadMs?: number; rssBytes?: number; peakRssBytes?: number }
  let last: Resources & { consumerMs: number; firstPcmMs: number; firstSignalMs: number; totalMs: number; durationMs: number; chunks: number; warm: boolean } | null = null

  function launch() {
    const child = spawn(command.python, ['-I', '-B', script, 'worker', command.runtime, command.models], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    starts++
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const stream = lines[Symbol.asyncIterator]()
    const exited = new Promise<void>(resolve => child.once('close', () => {
      lines.close()
      if (worker?.child === child) worker = undefined
      resolve()
    }))
    child.on('error', () => lines.close())
    child.stdin.on('error', () => child.kill())
    return { child, stream, exited, loaded: false, preloadMs: null as number | null }
  }

  async function release() {
    if (busy) throw new Error('VOICE_BUSY')
    const current = worker
    if (!current) return
    busy = true
    clearTimeout(idle)
    try {
      current.child.kill()
      await current.exited
    } finally {
      busy = false
    }
  }

  async function run(payload: string, caller?: AbortSignal, emit?: (chunk: Buffer, index: number) => Promise<void>) {
    if (busy) throw new Error('VOICE_BUSY')
    if (lifetime.signal.aborted || caller?.aborted) throw new Error('VOICE_CANCELLED')
    clearTimeout(idle)
    const instance = worker ??= launch()
    busy = true
    const { child, stream, exited } = instance
    const started = performance.now()
    const timeout = AbortSignal.timeout(payload === 'probe' ? 8000 : 75000)
    const signal = AbortSignal.any([lifetime.signal, timeout, ...(caller ? [caller] : [])])
    const terminate = () => child.kill()
    signal.addEventListener('abort', terminate, { once: true })
    const chunks: Buffer[] = []
    let firstSignalMs: number | undefined
    let firstPcmMs = 0
    let consumerMs = 0
    const resources: Resources = {}
    let length = 44
    try {
      child.stdin.write(payload + '\n')
      for (;;) {
        const line = await stream.next()
        if (line.done || signal.aborted || line.value.length > MAX_WAVE_BYTES) throw new Error('VOICE_UNAVAILABLE')
        const message = JSON.parse(line.value)
        if (payload === 'probe' && message.ready === true && message.model === MOSS_MODEL && message.runtime === MOSS_RUNTIME) return Buffer.alloc(0)
        if (payload === preload && message.loaded === true && message.model === MOSS_MODEL && message.runtime === MOSS_RUNTIME &&
            Number.isFinite(message.loadMs) && message.loadMs >= 0) {
          if (!instance.loaded) instance.preloadMs = Math.round(message.loadMs)
          instance.loaded = true
          failure = null
          return Buffer.alloc(0)
        }
        if (message.done === chunks.length && chunks.length) {
          for (const key of ['cpuMs', 'loadMs', 'rssBytes', 'peakRssBytes'] as const) {
            const value = message[key]
            if (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) resources[key] = Math.round(value)
          }
          break
        }
        if (message.index !== chunks.length || chunks.length >= 112 || typeof message.wave !== 'string') {
          throw new Error('VOICE_INVALID_PCM_WAVE')
        }
        const chunk = Buffer.from(message.wave, 'base64')
        const { silent } = prepareSpeechWave(chunk, true)
        length += chunk.length - 44
        if (length > MAX_WAVE_BYTES || chunk.toString('ascii', 36, 40) !== 'data' ||
            (chunks.length && !chunks[0].subarray(12, 36).equals(chunk.subarray(12, 36)))) {
          throw new Error('VOICE_INVALID_PCM_WAVE')
        }
        const elapsed = performance.now() - started
        if (!chunks.length) firstPcmMs = elapsed
        if (!silent && firstSignalMs === undefined) firstSignalMs = elapsed
        chunks.push(chunk)
        if (emit) {
          const before = performance.now()
          await Promise.race([emit(Buffer.from(chunk), message.index), exited])
          consumerMs += performance.now() - before
        }
        if (signal.aborted || worker !== instance) throw new Error('VOICE_CANCELLED')
        child.stdin.write('next\n')
      }
      if (firstSignalMs === undefined) throw new Error('VOICE_SILENT_OUTPUT')
      const wave = Buffer.concat([chunks[0].subarray(0, 44), ...chunks.map(chunk => chunk.subarray(44))], length)
      wave.writeUInt32LE(length - 8, 4)
      wave.writeUInt32LE(length - 44, 40)
      const { durationMs } = inspectPcmWave(wave)
      failure = null
      last = { ...resources, consumerMs, firstPcmMs, firstSignalMs, totalMs: performance.now() - started, durationMs, chunks: chunks.length, warm: instance.loaded }
      instance.loaded = true
      generations++
      return wave
    } catch (error) {
      failure = timeout.aborted ? 'timeout' : signal.aborted ? 'cancelled' : 'unavailable'
      terminate()
      await exited
      if (signal.aborted) throw new Error(timeout.aborted ? 'VOICE_TIMEOUT' : 'VOICE_CANCELLED')
      throw error
    } finally {
      signal.removeEventListener('abort', terminate)
      busy = false
      if (worker === instance) {
        idle = setTimeout(() => {
          if (worker === instance && !busy) void release().catch(() => { failure = 'unavailable' })
        }, 30_000)
        idle.unref()
      }
    }
  }

  return {
    async probe(signal?: AbortSignal) {
      await run('probe', signal)
      return true
    },
    release,
    async preload(signal?: AbortSignal) {
      await run(preload, signal)
    },
    diagnostics() {
      return { starts, generations, busy, preloadMs: worker?.preloadMs ?? null, resident: !!worker, loaded: !!worker?.loaded, failure, last: last && { ...last } }
    },
    async clone(input: { wave: Buffer; text: string }, signal?: AbortSignal,
      emit?: (wave: Buffer, index: number) => Promise<void>) {
      const text = input.text.trim()
      if (!text || [...text].length > MAX_MOSS_TEXT || text.includes('\0')) throw new Error('VOICE_INVALID_INPUT')
      inspectMossReference(input.wave)
      const wave = await run(JSON.stringify({ text, model: MOSS_MODEL, runtime: MOSS_RUNTIME, wave: input.wave.toString('base64') }), signal, emit)
      return { wave, format: inspectPcmWave(wave), provider: MOSS_PROVIDER }
    },
    async close() {
      lifetime.abort()
      clearTimeout(idle)
      worker?.child.kill()
      await worker?.exited
    },
  }
}

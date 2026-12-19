import type { PsycheEcosystemService, PsycheParticipant, PsycheWireValue } from 'dsh-psyche-contract'
import { createWindowsVoiceProvider } from './index.js'
import { createMossVoiceProvider, inspectMossConfiguration, inspectMossReference, MOSS_PROVIDER, MOSS_MODEL, MOSS_RUNTIME } from './moss.js'

const protocol = { apiVersion: 'media.psyche/v1alpha1', kind: 'Media' } as const
const component = 'roxla.psyche-voice'

export function createVoiceParticipant(): PsycheParticipant {
  const env = {
    PSYCHE_MOSS_PYTHON: process.env.PSYCHE_MOSS_PYTHON,
    PSYCHE_MOSS_ENGINE: process.env.PSYCHE_MOSS_ENGINE,
    PSYCHE_MOSS_MODELS: process.env.PSYCHE_MOSS_MODELS,
  }
  const configured = inspectMossConfiguration(env).length === 0
  return {
    manifest: {
      $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
      manifestVersion: '0.15', id: component, name: '心灵本机语音', version: '0.1.4',
      facets: { host: { entry: 'dist/plugin.js', apiVersion: 'v1alpha1' } },
      permissions: [
        { name: 'capability.public', scope: 'public' },
        { name: 'voice-synthesize.provide', scope: 'own-media' },
        { name: 'voice-transcribe.provide', scope: 'own-media' },
      ],
      contributes: { 'x-psyche.capabilities': [
        { ...protocol, id: `${component}.media`, name: 'media', spec: {
          operations: ['voice-synthesize', 'voice-transcribe', 'voice-list', 'synthesize-preview', 'voice-recognizers', 'transcribe-preview',
            'voice-clone-status', ...(configured ? ['clone-voice-preview', 'voice-reference-check', 'voice-model-preload', 'voice-model-state', 'voice-model-release'] : [])],
        } },
      ] },
    },
    async activate(context) {
      const provider = createWindowsVoiceProvider()
      const moss = configured ? createMossVoiceProvider(env) : null
      const issues = moss ? [] : inspectMossConfiguration(env)
      context.addCleanup(() => provider.close())
      if (moss) context.addCleanup(() => moss.close())
      const voices = await provider.list(context.signal).catch(() => [])
      const recognizers = await provider.listRecognizers(context.signal).catch(() => [])
      const voicesAvailable = voices.length > 0
      const recognitionAvailable = recognizers.length > 0
      const voice = voices.find(item => /^zh(?:-|$)/iu.test(item.culture)) ?? voices[0]
      const recognizer = recognizers.find(item => /^zh(?:-|$)/iu.test(item.culture)) ?? recognizers[0]
      const available = voicesAvailable || recognitionAvailable || moss !== null
      context.signal.throwIfAborted()
      context.setAvailable(protocol, available)
      return {
        async invoke(call): Promise<PsycheWireValue> {
          call.signal.throwIfAborted()
          if (!available || call.protocol.apiVersion !== protocol.apiVersion || call.protocol.kind !== protocol.kind) {
            throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
          }
          try {
            // Business calls process caller data only. Local voice names and reference files stay private.
            if (call.operation === 'voice-synthesize' || call.operation === 'voice-transcribe') {
              const value = call.input as Record<string, unknown>
              if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1) {
                throw new Error('VOICE_INVALID_INPUT')
              }
              if (call.operation === 'voice-synthesize' && typeof value.text === 'string' && voice) {
                const result = await provider.synthesize({ text: value.text, voice: voice.name }, call.signal)
                return { wave: result.wave.toString('base64') }
              }
              if (call.operation === 'voice-transcribe' && typeof value.wave === 'string' && recognizer) {
                const wave = Buffer.from(value.wave, 'base64')
                try {
                  const result = await provider.transcribe({ wave, recognizer: recognizer.name }, call.signal)
                  return { text: result.text }
                } finally { wave.fill(0) }
              }
              throw new Error('VOICE_INVALID_INPUT')
            }
            if (call.operation === 'voice-list' && call.input === null) {
              const voices = await provider.list(call.signal)
              return { voices: voices.map(voice => ({ ...voice })) }
            }
            if (call.operation === 'voice-recognizers' && call.input === null) {
              const recognizers = await provider.listRecognizers(call.signal)
              return { recognizers: recognizers.map(recognizer => ({ ...recognizer })) }
            }
            if (moss && (call.operation === 'voice-model-state' || call.operation === 'voice-model-release') && call.input === null) {
              if (call.operation === 'voice-model-release') {
                if (moss.diagnostics().busy) throw new Error('ECOSYSTEM_VOICE_BUSY')
                await moss.release()
              }
              return { diagnostics: moss.diagnostics() }
            }
            if (moss && call.operation === 'voice-model-preload' && call.input === null) {
              await moss.preload(call.signal)
              return { provider: MOSS_PROVIDER, ready: true, diagnostics: moss.diagnostics(), model: MOSS_MODEL, runtime: MOSS_RUNTIME, reason: null }
            }
            if (call.operation === 'voice-clone-status' && call.input === null) {
              const ready = moss ? await moss.probe(call.signal).catch(error => {
                call.signal.throwIfAborted()
                if (error instanceof Error && error.message === 'VOICE_BUSY') throw error
                return false
              }) : false
              return {
                provider: MOSS_PROVIDER, ready, diagnostics: moss?.diagnostics() ?? null,
                ...(ready ? { model: MOSS_MODEL, runtime: MOSS_RUNTIME } : {}),
                reason: ready ? null : moss ? 'runtime-unavailable' : 'not-configured',
                issues,
              }
            }
            const input = call.input
            if (call.operation === 'transcribe-preview' && input && typeof input === 'object' && !Array.isArray(input)) {
              const { wave, recognizer } = input as Record<string, unknown>
              if (typeof wave === 'string' && wave.length <= 1_333_336 && wave.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/u.test(wave) &&
                  typeof recognizer === 'string') {
                const result = await provider.transcribe({ wave: Buffer.from(wave, 'base64'), recognizer }, call.signal)
                return { recognizer: { ...result.recognizer }, text: result.text, segments: result.segments.map(segment => ({ ...segment })),
                  format: { ...result.format } }
              }
            }
            if (moss && (call.operation === 'clone-voice-preview' || call.operation === 'voice-reference-check') &&
                input && typeof input === 'object' && !Array.isArray(input)) {
              const { wave, text, referenceAuthorized, model, runtime } = input as Record<string, unknown>
              if (typeof wave === 'string' && wave.length <= 1_333_336 && wave.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/u.test(wave)) {
                const reference = Buffer.from(wave, 'base64')
                try {
                  if (call.operation === 'voice-reference-check') return { ...inspectMossReference(reference) }
                  if (referenceAuthorized === true && typeof text === 'string') {
                    if (model !== MOSS_MODEL || runtime !== MOSS_RUNTIME) throw new Error('VOICE_MODEL_MISMATCH')
                    const result = await moss.clone({ text, wave: reference }, call.signal, call.emitVoiceFrame)
                    return { provider: result.provider, model: MOSS_MODEL, runtime: MOSS_RUNTIME, wave: result.wave.toString('base64'), format: { ...result.format } }
                  }
                } finally { reference.fill(0) }
              }
            }
            if (call.operation === 'synthesize-preview' && input && typeof input === 'object' && !Array.isArray(input)) {
              const { text, voice, rate, volume } = input as Record<string, unknown>
              if (typeof text === 'string' && (voice === undefined || typeof voice === 'string') &&
                  (rate === undefined || typeof rate === 'number') && (volume === undefined || typeof volume === 'number')) {
                const result = await provider.synthesize({ text, voice, rate, volume }, call.signal)
                return { voice: { ...result.voice }, wave: result.wave.toString('base64'), format: { ...result.format } }
              }
            }
          } catch (error) {
            const code = error instanceof Error ? error.message : ''
            if (code === 'VOICE_BUSY') throw new Error('ECOSYSTEM_VOICE_BUSY')
            if (code === 'VOICE_CANCELLED') throw new Error('ECOSYSTEM_TASK_CANCELLED')
            if (code === 'VOICE_INVALID_PCM_WAVE' || code === 'VOICE_INVALID_INPUT') throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
            if (code === 'VOICE_TIMEOUT') throw new Error('ECOSYSTEM_VOICE_TIMEOUT')
            throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
          }
          throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
        },
      }
    },
  }
}

export const name = 'psyche-voice'
export const inject = ['psycheEcosystem'] as const

export function apply(ctx: { psycheEcosystem: PsycheEcosystemService; effect(setup: () => () => Promise<void>, label?: string): unknown }): void {
  ctx.effect(() => {
    const registration = ctx.psycheEcosystem.register(createVoiceParticipant())
    return () => registration.dispose()
  }, 'psyche-voice.participant')
}

export default { name, inject, apply }

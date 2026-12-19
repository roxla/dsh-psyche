#!/usr/bin/env node
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { createWindowsVoiceProvider } from './index.js'
import { createMossVoiceProvider, inspectMossConfiguration, MAX_MOSS_REFERENCE_BYTES } from './moss.js'
import { MAX_WAVE_BYTES } from './wave.js'

const [action, source, target, voice, permission] = process.argv.slice(2)
const provider = createWindowsVoiceProvider()
const moss = createMossVoiceProvider()
try {
  if (action === 'list') {
    console.log(JSON.stringify(await provider.list()))
  } else if (action === 'recognizers') {
    console.log(JSON.stringify(await provider.listRecognizers()))
  } else if (action === 'transcribe' && source && target) {
    const file = statSync(source)
    if (!file.isFile() || file.size > MAX_WAVE_BYTES) throw new Error('VOICE_INVALID_INPUT')
    console.log(JSON.stringify(await provider.transcribe({ wave: readFileSync(source), recognizer: target })))
  } else if (action === 'clone-status') {
    const ready = (await moss?.probe().catch(() => false)) ?? false
    console.log(JSON.stringify({ ready, issues: inspectMossConfiguration(),
      reason: ready ? null : moss ? 'runtime-unavailable' : 'not-configured' }))
    if (moss && !ready) process.exitCode = 1
  } else if (action === 'clone' && source && target && voice && permission === '--authorized-reference') {
    if (!moss) throw new Error('VOICE_UNAVAILABLE')
    const reference = statSync(target)
    const textFile = statSync(source)
    if (!reference.isFile() || reference.size > MAX_MOSS_REFERENCE_BYTES || !textFile.isFile() || textFile.size > 4096) {
      throw new Error('VOICE_INVALID_INPUT')
    }
    const text = readFileSync(source, 'utf8').replace(/^\uFEFF/u, '')
    const result = await moss.clone({ text, wave: readFileSync(target) })
    writeFileSync(voice, result.wave, { flag: 'wx', mode: 0o600 })
    console.log(JSON.stringify({ provider: result.provider, format: result.format, size: result.wave.length }))
  } else if (action === 'synthesize' && source && target) {
    const file = statSync(source)
    if (!file.isFile() || file.size > 4096) throw new Error('VOICE_INVALID_INPUT')
    const text = readFileSync(source, 'utf8').replace(/^\uFEFF/u, '')
    const result = await provider.synthesize({ text, voice })
    writeFileSync(target, result.wave, { flag: 'wx', mode: 0o600 })
    console.log(JSON.stringify({ voice: result.voice, format: result.format, size: result.wave.length }))
  } else {
    console.log('psyche-voice list\npsyche-voice synthesize <text-file> <new-wave-file> [voice-name]\n' +
      'psyche-voice recognizers\npsyche-voice transcribe <wave-file> <recognizer-name>\n' +
      'psyche-voice clone-status\npsyche-voice clone <text-file> <reference-wave> <new-wave-file> --authorized-reference')
    if (action !== '--help') process.exitCode = 1
  }
} catch (error) {
  const message = error instanceof Error && /^VOICE_[A-Z_]+$/u.test(error.message) ? error.message : 'VOICE_IO_FAILED'
  console.error(message)
  process.exitCode = 1
} finally { await Promise.all([provider.close(), moss?.close()]) }

#!/usr/bin/env node
import { resolve } from 'node:path'
import { createLocalVideoEngine } from './engine.js'

const [, , operation, path, time] = process.argv
if (operation === '--help') {
  console.log('psyche-video probe <file>\npsyche-video frame <file> <milliseconds>')
} else {
  const stop = new AbortController()
  const cancel = () => stop.abort()
  process.once('SIGINT', cancel)
  try {
    const sample = operation === 'frame'
    if (!path || (!sample && operation !== 'probe') || process.argv.length !== (sample ? 5 : 4) ||
        (sample && !/^\d{1,7}$/u.test(time))) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
    const engine = createLocalVideoEngine()
    if (!engine) throw new Error('ECOSYSTEM_VIDEO_ENGINE_UNAVAILABLE')
    const file = resolve(path)
    const metadata = await engine.probe(file, stop.signal)
    if (sample) {
      if (metadata.startTimeMs === null || Number(time) >= metadata.durationMs) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
      console.log(JSON.stringify(await engine.sample(file, Number(time), metadata.startTimeMs, stop.signal)))
    } else {
      console.log(JSON.stringify(metadata))
    }
  } catch (error) {
    console.error(error instanceof Error && /^ECOSYSTEM_[A-Z_]+$/u.test(error.message)
      ? error.message : 'ECOSYSTEM_VIDEO_FILE_UNAVAILABLE')
    process.exitCode = 1
  } finally {
    process.off('SIGINT', cancel)
  }
}

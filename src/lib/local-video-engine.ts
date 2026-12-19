import { createRequire } from 'node:module'
export type { LocalVideoEngine, LocalVideoFrame, LocalVideoInfo } from 'dsh-psyche-video'

type VideoPackage = typeof import('dsh-psyche-video')

function loadVideoPackage(): VideoPackage | null {
  try {
    const video: VideoPackage = createRequire(import.meta.url)('dsh-psyche-video')
    if (typeof video.createLocalVideoEngine !== 'function' || typeof video.localVideoFile !== 'function' ||
        typeof video.intervalCoverage !== 'function' || !Number.isSafeInteger(video.fileLimit) ||
        !Number.isSafeInteger(video.LOCAL_SPEECH_LIMIT_MS) || !Number.isSafeInteger(video.LOCAL_VIDEO_PREVIEW_LIMIT_MS)) return null
    return video
  } catch {
    return null
  }
}

const video = loadVideoPackage()
export const videoPackageAvailable = video !== null
export const fileLimit = video?.fileLimit ?? 0
export const LOCAL_SPEECH_LIMIT_MS = video?.LOCAL_SPEECH_LIMIT_MS ?? 0
export const LOCAL_VIDEO_PREVIEW_LIMIT_MS = video?.LOCAL_VIDEO_PREVIEW_LIMIT_MS ?? 0

function unavailable(): never {
  throw new Error('ECOSYSTEM_VIDEO_ENGINE_UNAVAILABLE')
}

export const localVideoFile: VideoPackage['localVideoFile'] = video?.localVideoFile ?? unavailable
export const intervalCoverage: VideoPackage['intervalCoverage'] = video?.intervalCoverage ?? unavailable

export function createLocalVideoEngine(env: NodeJS.ProcessEnv = process.env) {
  return video?.createLocalVideoEngine(env) ?? null
}

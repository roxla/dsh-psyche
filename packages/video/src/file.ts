import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export const fileLimit = 256 * 1024 * 1024

function localVideoPath(path: string): boolean {
  return isAbsolute(path) && !path.includes('\0') && /\.(mp4|mov|mkv|webm)$/iu.test(path) &&
    (process.platform !== 'win32' || /^[A-Z]:\\[^:]+$/iu.test(path))
}

export function localVideoFile(path: string) {
  if (typeof path !== 'string' || !localVideoPath(path)) throw new Error('ECOSYSTEM_VIDEO_FILE_UNAVAILABLE')
  try {
    const absolute = realpathSync.native(path)
    if (!localVideoPath(absolute)) throw new Error()
    const stat = statSync(absolute)
    if (!stat.isFile() || stat.size < 32 || stat.size > fileLimit) throw new Error()
    return { absolute, stat }
  } catch {
    throw new Error('ECOSYSTEM_VIDEO_FILE_UNAVAILABLE')
  }
}

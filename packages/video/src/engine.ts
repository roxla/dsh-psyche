import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { localVideoFile } from './file.js'

function dataRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ECOSYSTEM_VIDEO_UNSUPPORTED')
  return value as Record<string, unknown>
}

const run = promisify(execFile)
const containerFlags = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,matroska,webm',
  '-probesize', '5000000', '-analyzeduration', '2000000']
const maximumDuration = 7_200_000
const JPEG_LIMIT = 192_000

export type LocalVideoInfo = {
  durationMs: number; startTimeMs: number | null; container: string; width: number; height: number; videoCodec: string;
  audioCodec: string | null; averageFps: number | null
}
export type LocalVideoFrame = { atMs: number; requestedMs: number; format: 'image/jpeg'; image: string }
export type LocalVideoSpeech = { fromMs: number; durationMs: number; wave: Buffer }
export type LocalVideoPreview = { fromMs: number; untilMs: number; format: 'video/webm'; video: string }
export const LOCAL_SPEECH_LIMIT_MS = 15_000
export const LOCAL_VIDEO_PREVIEW_LIMIT_MS = 10_000

function binary(value: string | undefined, name: string): string | null {
  if (!value || !isAbsolute(value) || basename(value).toLowerCase() !== (process.platform === 'win32' ? `${name}.exe` : name)) return null
  try { return statSync(value).isFile() ? value : null } catch { return null }
}

function integer(value: unknown, limit: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= limit ? value : 0
}

function codec(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z0-9_]{1,25}$/u.test(value) ? value : null
}

function averageFps(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{1,9}\/\d{1,9}$/u.test(value)) return null
  const [numerator = 0, denominator = 0] = value.split('/').map(Number)
  const result = numerator / denominator
  return result > 0 && result <= 480 ? Math.round(result * 1000) / 1000 : null
}

function probeOutput(value: unknown): LocalVideoInfo {
  const { format, streams } = dataRecord(value)
  const { duration, start_time: startTime, format_name: formatName } = dataRecord(format)
  const durationMs = typeof duration === 'string' && /^\d+(\.\d+)?$/u.test(duration) ? Math.round(Number(duration) * 1000) : 0
  const origin = typeof startTime === 'string' && /^-?\d+(\.\d+)?$/u.test(startTime) ? Math.round(Number(startTime) * 1000) : NaN
  const startTimeMs = Number.isSafeInteger(origin) ? origin : null
  if (!integer(durationMs, maximumDuration) || typeof formatName !== 'string' || !Array.isArray(streams) || streams.length > 40) {
    throw new Error('ECOSYSTEM_VIDEO_UNSUPPORTED')
  }
  const container = formatName.startsWith('mov,mp4,') ? 'mp4/mov' : formatName === 'matroska,webm' ? 'mkv/webm' : null
  const tracks = streams.map(dataRecord)
  const video = tracks.find(item => item.codec_type === 'video' && item.disposition && dataRecord(item.disposition).attached_pic === 0)
  const audio = tracks.find(item => item.codec_type === 'audio')
  const width = integer(video?.width, 8_192)
  const height = integer(video?.height, 8_192)
  const videoCodec = codec(video?.codec_name)
  if (!container || !width || !height || !videoCodec) throw new Error('ECOSYSTEM_VIDEO_UNSUPPORTED')
  return { durationMs, startTimeMs, container, width, height, videoCodec, audioCodec: codec(audio?.codec_name),
    averageFps: averageFps(video?.avg_frame_rate) }
}

function audioWave(pcm: Buffer): Buffer {
  const wave = Buffer.alloc(pcm.length + 44)
  wave.write('RIFF', 0, 'ascii')
  wave.writeUInt32LE(wave.length - 8, 4)
  wave.write('WAVEfmt ', 8, 'ascii')
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20)
  wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(16_000, 24)
  wave.writeUInt32LE(32_000, 28)
  wave.writeUInt16LE(2, 32)
  wave.writeUInt16LE(16, 34)
  wave.write('data', 36, 'ascii')
  wave.writeUInt32LE(pcm.length, 40)
  pcm.copy(wave, 44)
  return wave
}

function decodedSpeech(pcm: Buffer, log: string, startTimeMs: number): LocalVideoSpeech {
  const frames = log.matchAll(/\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+\s+fmt:s16\s+channels:1\s+chlayout:mono\s+rate:16000\s+nb_samples:(\d+)/gu)
  let first: number | null = null
  let samples = 0
  let index = 0
  for (const frame of frames) {
    const pts = Number(frame[2])
    const length = Number(frame[3])
    first ??= pts
    if (!Number.isSafeInteger(pts) || !integer(length, 16_000) || Number(frame[1]) !== index++ ||
        Math.abs(pts - (first + samples)) > 1) throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
    samples += length
  }
  if (first === null || samples * 2 !== pcm.length || samples < 4_000 || samples > LOCAL_SPEECH_LIMIT_MS * 16) {
    throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
  }
  return { fromMs: Math.round(first / 16) - startTimeMs, durationMs: Math.round(samples / 16), wave: audioWave(pcm) }
}

export interface LocalVideoEngine {
  probe(path: string, signal: AbortSignal): Promise<LocalVideoInfo>
  sample(path: string, atMs: number, startTimeMs: number, signal: AbortSignal, detail?: boolean): Promise<LocalVideoFrame>
  speech(path: string, fromMs: number, toMs: number, startTimeMs: number, signal: AbortSignal): Promise<LocalVideoSpeech>
  preview(path: string, fromMs: number, toMs: number, startTimeMs: number, signal: AbortSignal): Promise<LocalVideoPreview>
}

export function createLocalVideoEngine(env: NodeJS.ProcessEnv = process.env): LocalVideoEngine | null {
  const ffprobe = binary(env.PSYCHE_FFPROBE, 'ffprobe')
  const ffmpeg = binary(env.PSYCHE_FFMPEG, 'ffmpeg')
  if (!ffprobe || !ffmpeg) return null
  const options = { encoding: 'buffer', windowsHide: true, timeout: 12_000, maxBuffer: 512_000 } as const
  const engineFailure = (signal: AbortSignal): never => {
    if (signal.aborted) throw new Error('ECOSYSTEM_TASK_CANCELLED')
    throw new Error('ECOSYSTEM_VIDEO_PROCESS_UNAVAILABLE')
  }
  return {
    async probe(path, signal) {
      try {
        const result = await run(ffprobe, ['-v', 'error', ...containerFlags, '-show_entries',
          'format=duration,start_time,format_name:stream=codec_type,codec_name,width,height,avg_frame_rate:stream_disposition=attached_pic',
          '-of', 'json', '-i', localVideoFile(path).absolute], { ...options, signal })
        signal.throwIfAborted()
        return probeOutput(JSON.parse(result.stdout.toString('utf8')))
      } catch (error) {
        if (error instanceof Error && error.message === 'ECOSYSTEM_VIDEO_UNSUPPORTED') throw error
        return engineFailure(signal)
      }
    },
    async sample(path, requestedMs, startTimeMs, signal, detail = false) {
      if (!Number.isSafeInteger(requestedMs) || requestedMs < 0 || requestedMs >= maximumDuration ||
          !Number.isSafeInteger(startTimeMs)) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
      const size = detail ? "min(1600\\,iw):min(900\\,ih)" : '640:360'
      const limit = detail ? 768_000 : JPEG_LIMIT
      try {
        const result = await run(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'info', '-max_alloc', '134217728', '-threads', '2',
          '-filter_threads', '1', '-ss', (requestedMs / 1000).toFixed(3), '-copyts', ...containerFlags, '-i', localVideoFile(path).absolute, '-map', '0:V:0',
          '-frames:v', '1', '-vf', `scale=${size}:force_original_aspect_ratio=decrease:force_divisible_by=2,showinfo`,
          '-c:v', 'mjpeg', '-q:v', detail ? '3' : '6', '-f', 'image2pipe', 'pipe:1'], { ...options, maxBuffer: Math.max(options.maxBuffer, limit), signal })
        signal.throwIfAborted()
        const timestamp = /n:\s*0\s+pts:\s*-?\d+\s+pts_time:(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(?:\s|$)/iu.exec(result.stderr.toString('utf8'))
        const atMs = timestamp ? Math.round(Number(timestamp[1]) * 1000) - startTimeMs : -1
        const image = result.stdout
        if (!Number.isSafeInteger(atMs) || atMs < 0 || image.length < 16 || image.length > limit ||
            image.readUInt16BE(0) !== 0xffd8 || image.readUInt16BE(image.length - 2) !== 0xffd9) {
          throw new Error('ECOSYSTEM_VIDEO_PROCESS_UNAVAILABLE')
        }
        return { atMs, requestedMs, format: 'image/jpeg', image: image.toString('base64') }
      } catch { return engineFailure(signal) }
    },
    async preview(path, fromMs, toMs, startTimeMs, signal) {
      if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 ||
          !Number.isSafeInteger(startTimeMs) || toMs > maximumDuration ||
          toMs - fromMs < 250 || toMs - fromMs > LOCAL_VIDEO_PREVIEW_LIMIT_MS) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
      const lower = ((fromMs + startTimeMs) / 1000).toFixed(3)
      const upper = ((toMs + startTimeMs) / 1000).toFixed(3)
      try {
        const result = await run(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'info', '-max_alloc', '134217728', '-threads', '2',
          '-filter_threads', '1', '-ss', (fromMs / 1000).toFixed(3), '-copyts', ...containerFlags, '-i', localVideoFile(path).absolute, '-map', '0:V:0',
          '-t', ((toMs - fromMs) / 1000).toFixed(3), '-vf',
          `trim=start=${lower}:end=${upper},scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,showinfo,setpts=PTS-STARTPTS`,
          '-an', '-fps_mode', 'passthrough', '-c:v', 'libvpx', '-b:v', '550k', '-deadline', 'realtime', '-cpu-used', '5', '-f', 'webm', 'pipe:1'],
        { ...options, maxBuffer: 2 * 1024 * 1024, signal })
        signal.throwIfAborted()
        const timestamp = /n:\s*0\s+pts:\s*-?\d+\s+pts_time:(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(?:\s|$)/iu.exec(result.stderr.toString('utf8'))
        const verifiedStart = timestamp ? Math.round(Number(timestamp[1]) * 1000) - startTimeMs : -1
        if (!Number.isSafeInteger(verifiedStart) || verifiedStart < fromMs - 1 || verifiedStart >= toMs ||
            verifiedStart - fromMs > 1_000 || result.stdout.length < 32 || result.stdout.readUInt32BE(0) !== 0x1a45dfa3) {
          throw new Error('ECOSYSTEM_VIDEO_PROCESS_UNAVAILABLE')
        }
        return { fromMs: verifiedStart, untilMs: toMs, format: 'video/webm', video: result.stdout.toString('base64') }
      } catch { return engineFailure(signal) }
    },
    async speech(path, fromMs, toMs, startTimeMs, signal) {
      if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || fromMs < 0 ||
          !Number.isSafeInteger(startTimeMs) || toMs > maximumDuration ||
          toMs - fromMs < 250 || toMs - fromMs > LOCAL_SPEECH_LIMIT_MS) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
      const lower = ((fromMs + startTimeMs) / 1000).toFixed(3)
      const upper = ((toMs + startTimeMs) / 1000).toFixed(3)
      try {
        const result = await run(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'info', '-max_alloc', '134217728', '-threads', '2',
          '-filter_threads', '1', '-ss', (fromMs / 1000).toFixed(3), '-copyts', ...containerFlags, '-i', localVideoFile(path).absolute, '-map', '0:a:0',
          '-af', `atrim=start=${lower}:end=${upper},aresample=16000,aformat=sample_fmts=s16:channel_layouts=mono,ashowinfo`,
          '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'], { ...options, signal })
        try {
          signal.throwIfAborted()
          return decodedSpeech(result.stdout, result.stderr.toString('utf8'), startTimeMs)
        } finally { result.stdout.fill(0) }
      } catch (error) {
        if (error instanceof Error && error.message === 'ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN') throw error
        return engineFailure(signal)
      }
    },
  }
}

export const MAX_WAVE_BYTES = 2_000_000
const MAX_DURATION_MS = 45_000

export interface WaveFormat {
  channels: number
  sampleRate: number
  bitsPerSample: number
  durationMs: number
}

function parsePcmWave(input: Uint8Array) {
  const wave = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  const invalid = () => new Error('VOICE_INVALID_PCM_WAVE')
  if (wave.length < 44 || wave.length > MAX_WAVE_BYTES || wave.toString('ascii', 0, 4) !== 'RIFF' ||
      wave.toString('ascii', 8, 12) !== 'WAVE' || wave.readUInt32LE(4) + 8 !== wave.length) throw invalid()

  let format: Omit<WaveFormat, 'durationMs'> | undefined
  let audioOffset = 0
  let audioSize: number | undefined
  let offset = 12
  while (offset + 8 <= wave.length) {
    const type = wave.toString('ascii', offset, offset + 4)
    const length = wave.readUInt32LE(offset + 4)
    const body = offset + 8
    const next = body + length + (length % 2)
    if (next > wave.length) throw invalid()
    if (type === 'fmt ') {
      if (format || length < 16 || wave.readUInt16LE(body) !== 1) throw invalid()
      const channels = wave.readUInt16LE(body + 2)
      const sampleRate = wave.readUInt32LE(body + 4)
      const bitsPerSample = wave.readUInt16LE(body + 14)
      const blockSize = channels * bitsPerSample / 8
      if (channels < 1 || channels > 2 || sampleRate < 8000 || sampleRate > 48_000 || ![8, 16, 24, 32].includes(bitsPerSample) ||
          wave.readUInt16LE(body + 12) !== blockSize || wave.readUInt32LE(body + 8) !== sampleRate * blockSize) throw invalid()
      format = { channels, sampleRate, bitsPerSample }
    } else if (type === 'data') {
      if (audioSize !== undefined || length === 0) throw invalid()
      audioOffset = body
      audioSize = length
    }
    offset = next
  }
  if (offset !== wave.length || !format || audioSize === undefined) throw invalid()
  const blockSize = format.channels * format.bitsPerSample / 8
  const durationMs = audioSize * 1000 / (blockSize * format.sampleRate)
  if (audioSize % blockSize !== 0 || durationMs > MAX_DURATION_MS) throw invalid()
  return { format: { ...format, durationMs: Math.round(durationMs) }, audioOffset, audioSize }
}

export function inspectPcmWave(input: Uint8Array): WaveFormat {
  return parsePcmWave(input).format
}

// Only synthesized buffers are mutable. The same soft knee is applied to every
// sample so chunk boundaries cannot change the gain or create a volume step.
export function prepareSpeechWave(wave: Buffer, allowSilentFrame = false) {
  const { format, audioOffset, audioSize } = parsePcmWave(wave)
  const bytes = format.bitsPerSample / 8
  const scale = 2 ** (format.bitsPerSample - 1)
  const knee = 0.8 * scale
  let peak = 0
  for (let i = audioOffset; i < audioOffset + audioSize; i += bytes) {
    const sample = bytes === 1 ? wave[i] - 128 : wave.readIntLE(i, bytes)
    const magnitude = Math.abs(sample)
    peak = Math.max(peak, magnitude)
    if (magnitude <= knee) continue
    const excess = magnitude - knee
    const limited = Math.round(knee + excess / (1 + excess / (scale * 0.2))) * Math.sign(sample)
    if (bytes === 1) wave[i] = limited + 128
    else wave.writeIntLE(limited, i, bytes)
  }
  const silent = peak <= scale / 1024
  if (silent && !allowSilentFrame) throw new Error('VOICE_SILENT_OUTPUT')
  return { format, silent }
}

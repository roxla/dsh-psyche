/** Decode a bounded PCM WAV into mouth opening levels sampled every 40 ms. */
export function speechLevels(wave: Buffer): Uint8Array {
  if (wave.length < 44 || wave.toString('ascii', 0, 4) !== 'RIFF' || wave.toString('ascii', 8, 12) !== 'WAVE') return new Uint8Array()
  const boundary = wave.readUInt32LE(4) + 8
  if (boundary > wave.length || boundary < 44) return new Uint8Array()
  let frameBytes = 0
  let sampleRate = 0
  let firstSample = 0
  let dataBytes = 0
  for (let offset = 12; offset + 8 <= boundary;) {
    const kind = wave.toString('ascii', offset, offset + 4)
    const length = wave.readUInt32LE(offset + 4)
    const body = offset + 8
    if (body + length > boundary) return new Uint8Array()
    if (kind === 'fmt ' && length >= 16) {
      const channels = wave.readUInt16LE(body + 2)
      const format = wave.readUInt16LE(body)
      sampleRate = wave.readUInt32LE(body + 4)
      frameBytes = wave.readUInt16LE(body + 12)
      if (format !== 1 || (channels !== 1 && channels !== 2) || sampleRate < 8000 || sampleRate > 48000 ||
          frameBytes !== channels * 2 || wave.readUInt16LE(body + 14) !== 16) return new Uint8Array()
    } else if (kind === 'data' && !firstSample) {
      firstSample = body
      dataBytes = length
    }
    offset = body + length + (length % 2)
  }
  if (!firstSample || !frameBytes || dataBytes % frameBytes !== 0 || dataBytes > frameBytes * sampleRate * 45) return new Uint8Array()

  const stepFrames = Math.floor(sampleRate * 0.04)
  const frameCount = dataBytes / frameBytes
  const levels = new Uint8Array(Math.ceil(frameCount / stepFrames))
  for (let slot = 0; slot < levels.length; slot++) {
    const first = slot * stepFrames * frameBytes
    const last = Math.min(dataBytes, first + stepFrames * frameBytes)
    let energy = 0
    for (let sample = first; sample < last; sample += 2) {
      const amplitude = wave.readInt16LE(firstSample + sample) / 32768
      energy += amplitude * amplitude
    }
    const rms = Math.sqrt(energy / ((last - first) / 2))
    levels[slot] = Math.round(100 * Math.min(1, Math.max(0, (rms - 0.012) * 4)))
  }
  return levels
}

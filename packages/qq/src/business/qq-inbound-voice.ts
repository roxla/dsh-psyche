import { sendOneBotAction, oneBotAccountId, type OneBotReply, type OneBotSocket } from '../onebot11.js'

const MAX_WAV_BASE64 = 873_816

/** Select one opaque record reference. Local paths, URLs and inline media never enter an RPC. */
export function privateOneBotRecord(message: unknown): { file: string } | { file_id: string } | null {
  if (!Array.isArray(message)) return null
  const records = message.filter((segment): segment is { type: 'record'; data?: Record<string, unknown> } => segment?.type === 'record')
  if (records.length !== 1) return null
  const data = records[0].data
  const safe = (value: unknown): value is string => typeof value === 'string' &&
    /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,191}$/u.test(value) && !value.includes('..')
  if (safe(data?.file_id)) return { file_id: data.file_id }
  return safe(data?.file) ? { file: data.file } : null
}

export function qqWaveBytes(base64: unknown): Buffer | null {
  if (typeof base64 !== 'string' || base64.length > MAX_WAV_BASE64 || base64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(base64)) return null
  const wave = Buffer.from(base64, 'base64')
  if (wave.length < 44 || wave.toString('ascii', 0, 4) !== 'RIFF' || wave.toString('ascii', 8, 12) !== 'WAVE') return null
  return wave
}

export interface QqVoiceOutput {
  instance(): string | null
  segments?(text: string): string[]
  synthesize(instance: string, text: string, signal: AbortSignal): Promise<string>
}

/** Prepare a single OneBot record. Only the local clone engine's canonical PCM
 * layout may be concatenated. Never dispatch a partial reply. */
export async function prepareQqRecord(voice: QqVoiceOutput, instance: string, text: string,
  signal: AbortSignal, current: () => boolean): Promise<string | undefined> {
  const segments = voice.segments?.(text) ?? [text]
  if (!segments.length || segments.join('').replace(/\s/gu, '') !== text.replace(/\s/gu, '')) return
  let length = 44
  const chunks: Buffer[] = []
  for (const segment of segments) {
    if (!segment.trim() || signal.aborted || !current()) return
    const encoded = await voice.synthesize(instance, segment, signal)
    if (signal.aborted || !current()) return
    const wave = qqWaveBytes(encoded)
    if (!wave) return
    if (segments.length === 1) return encoded
    const channels = wave.readUInt16LE(22)
    const rate = wave.readUInt32LE(24)
    if (wave.readUInt32LE(4) !== wave.length - 8 || wave.toString('ascii', 12, 16) !== 'fmt ' ||
        wave.readUInt32LE(16) !== 16 || wave.readUInt16LE(20) !== 1 || channels < 1 || channels > 2 ||
        rate < 8000 || rate > 48000 || wave.readUInt32LE(28) !== rate * channels * 2 ||
        wave.readUInt16LE(32) !== channels * 2 || wave.readUInt16LE(34) !== 16 ||
        wave.toString('ascii', 36, 40) !== 'data' || wave.readUInt32LE(40) !== wave.length - 44 ||
        wave.length === 44 || (wave.length - 44) % (channels * 2) !== 0) return
    if (!chunks.length) chunks.push(wave.subarray(0, 44))
    else if (!chunks[0].subarray(12, 36).equals(wave.subarray(12, 36))) return
    length += wave.length - 44
    if (Math.ceil(length / 3) * 4 > MAX_WAV_BASE64) return
    chunks.push(wave.subarray(44))
  }
  const record = Buffer.concat(chunks, length)
  record.writeUInt32LE(length - 8, 4)
  record.writeUInt32LE(length - 44, 40)
  return record.toString('base64')
}

/** Media RPCs have their own echo namespace and never participate in send acknowledgement. */
export class QqVoiceRpc {
  #pending: { echo: string; account: string; action: string; settle(data: Record<string, unknown> | null): void } | null = null

  async read(socket: OneBotSocket, echo: string, account: string, record: NonNullable<ReturnType<typeof privateOneBotRecord>>, signal: AbortSignal) {
    const data = await this.#request(socket, echo, account, 'get_record', { ...record, out_format: 'wav' }, signal)
    return qqWaveBytes(data?.base64)
  }

  async canSend(socket: OneBotSocket, echo: string, account: string, signal: AbortSignal): Promise<boolean | null> {
    const data = await this.#request(socket, echo, account, 'can_send_record', {}, signal)
    return typeof data?.yes === 'boolean' ? data.yes : null
  }

  #request(socket: OneBotSocket, echo: string, account: string, action: string, params: Record<string, unknown>, signal: AbortSignal) {
    if (this.#pending || signal.aborted) return Promise.resolve(null)
    return new Promise<Record<string, unknown> | null>(resolve => {
      const settle = (data: Record<string, unknown> | null) => {
        if (this.#pending?.echo !== echo) return
        this.#pending = null
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        resolve(data)
      }
      const cancel = () => settle(null)
      const timer = setTimeout(cancel, 6000)
      timer.unref()
      this.#pending = { echo, account, action, settle }
      signal.addEventListener('abort', cancel, { once: true })
      try { sendOneBotAction(socket, action, params, echo) }
      catch { cancel() }
    })
  }

  accept(echo: string | null, reply: OneBotReply, onSendAccountMismatch?: () => void): boolean {
    if (!echo?.startsWith('qq-media-')) return false
    const pending = this.#pending
    if (pending && pending.echo === echo) {
      const accountMatches = !('self_id' in reply) || oneBotAccountId(reply.self_id) === pending.account
      if (!accountMatches && pending.action === 'can_send_record') {
        pending.settle(null)
        onSendAccountMismatch?.()
        return true
      }
      const { status, retcode, data } = reply
      pending.settle(accountMatches && status === 'ok' && retcode === 0 && data && typeof data === 'object' && !Array.isArray(data)
        ? data as Record<string, unknown> : null)
    }
    return true
  }

  cancel(): void { this.#pending?.settle(null) }
}

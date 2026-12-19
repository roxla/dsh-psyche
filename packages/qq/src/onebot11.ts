export interface OneBotSocket {
  readyState?: number
  send(data: string): void
  close(): void
  addEventListener?(type: string, listener: (...args: any[]) => void): void
  removeEventListener?(type: string, listener: (...args: any[]) => void): void
  on?(type: string, listener: (...args: any[]) => void): void
  off?(type: string, listener: (...args: any[]) => void): void
}

export interface OneBotEndpoint {
  wsUrl: string
  token: string
}

export interface OneBotReply {
  retcode?: unknown
  status?: unknown
  data?: unknown
  echo?: unknown
  self_id?: unknown
}

export function openOneBotSocket(
  create: new (url: string) => unknown, endpoint: OneBotEndpoint,
): OneBotSocket {
  const { wsUrl, token } = endpoint
  // Query authentication keeps compatibility with servers used through the host's native WebSocket.
  const url = token === '' ? wsUrl : `${wsUrl}${wsUrl.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`
  return new create(url) as OneBotSocket
}

export function subscribeOneBotSocket(socket: OneBotSocket, handlers: Record<string, (...args: any[]) => void>): () => void {
  const dom = typeof socket.addEventListener === 'function'
  const listeners: [string, (...args: any[]) => void][] = []
  const unsubscribe = (): void => {
    for (const [type, listener] of listeners.splice(0)) {
      try {
        if (dom) socket.removeEventListener?.(type, listener)
        else socket.off?.(type, listener)
      } catch { /* release the remaining listeners even if the transport has already closed */ }
    }
  }
  try {
    for (const [type, listener] of Object.entries(handlers)) {
      listeners.push([type, listener])
      if (dom) socket.addEventListener!(type, listener)
      else socket.on?.(type, listener)
    }
    return unsubscribe
  } catch (error) {
    unsubscribe()
    throw error
  }
}

export function oneBotEndpointLabel(wsUrl: string): string {
  try {
    const parsed = new URL(wsUrl)
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:' ? `${parsed.protocol}//${parsed.host}` : ''
  } catch {
    return ''
  }
}

/** The generic profile uses an explicitly configured endpoint and a separate token. */
export function hasValidOneBotEndpoint(endpoint: OneBotEndpoint): boolean {
  try {
    const url = new URL(endpoint.wsUrl)
    const local = /^127(?:\.\d{1,3}){3}$/.test(url.hostname) || url.hostname === '[::1]' || url.hostname === 'localhost'
    return (url.protocol === 'wss:' || (url.protocol === 'ws:' && local)) && endpoint.token.trim() !== '' &&
      !url.username && !url.password && !url.hash && !url.searchParams.has('access_token')
  } catch {
    return false
  }
}

const MAX_ONEBOT_FRAME = 1024 * 1024

export function decodeOneBotFrame(payload: unknown): Record<string, unknown> | null {
  const data = payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload
  let text: string
  if (typeof data === 'string' && data.length <= MAX_ONEBOT_FRAME) text = data
  else if ((data instanceof ArrayBuffer || ArrayBuffer.isView(data)) && data.byteLength <= MAX_ONEBOT_FRAME) {
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return null }
  } else return null
  try {
    const frame: unknown = JSON.parse(text)
    return frame !== null && typeof frame === 'object' && !Array.isArray(frame)
      ? frame as Record<string, unknown> : null
  } catch {
    return null
  }
}

export function sendOneBotAction(socket: OneBotSocket, action: string, params: Record<string, unknown>, echo: string): void {
  socket.send(JSON.stringify({ action, params, echo }))
}

export function oneBotAccountId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value)
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) ? value : null
}

export function readOneBotLogin(reply: OneBotReply): string | null {
  if (reply.status !== 'ok' || reply.retcode !== 0 || !reply.data || typeof reply.data !== 'object') return null
  return oneBotAccountId((reply.data as Record<string, unknown>).user_id)
}

export function readOneBotSendAcknowledgement(reply: OneBotReply, strict: boolean): { ok: boolean; messageId?: string; error?: string } | null {
  const { retcode, status } = reply
  const retcodeOnly = !strict && status === undefined
  if (typeof retcode !== 'number' || !Number.isSafeInteger(retcode) || (!retcodeOnly && status !== 'ok' && status !== 'failed')) return null
  const ok = retcode === 0 && (status === 'ok' || retcodeOnly)
  const id = reply.data && typeof reply.data === 'object' ? (reply.data as Record<string, unknown>).message_id : undefined
  const messageId = typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id)) ? String(id) : undefined
  return {
    ok,
    messageId,
    ...(ok ? {} : { error: retcode !== 0 && (status === 'failed' || retcodeOnly) ? `retcode:${retcode}` : 'protocol-result-unknown' }),
  }
}

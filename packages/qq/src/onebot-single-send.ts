import {
  decodeOneBotFrame, oneBotAccountId, openOneBotSocket, readOneBotSendAcknowledgement, sendOneBotAction,
  subscribeOneBotSocket, type OneBotEndpoint, type OneBotSocket,
} from './onebot11.js'

interface SingleSendOptions {
  endpoint: OneBotEndpoint
  socket: new (url: string) => unknown
  accountId: string
  action: 'send_private_msg' | 'send_group_msg'
  params: Record<string, unknown>
  echo: string
  strict: boolean
  allowMissingEcho?: boolean
  signal: AbortSignal
  timeoutMs: number
  authorize(): boolean
}

export type OneBotSingleSendResult = { ok: boolean; messageId?: string; error?: string; echoMatched?: true }

/** A fresh, single-use wire domain for backends that might omit echo. No business listener is attached. */
export function sendOneBotOnce(options: SingleSendOptions): Promise<OneBotSingleSendResult> {
  if (options.signal.aborted) return Promise.resolve({ ok: false, error: 'inactive-before-send' })
  let socket: OneBotSocket
  try { socket = openOneBotSocket(options.socket, options.endpoint) }
  catch { return Promise.resolve({ ok: false, error: 'not-connected' }) }
  return new Promise((resolve) => {
    let done = false
    let sent = false
    let open = false
    let release: (() => void) | undefined
    const finish = (result: OneBotSingleSendResult): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      options.signal.removeEventListener('abort', abort)
      release?.()
      try { socket.close() } catch { /* The outcome was already decided. */ }
      resolve(result)
    }
    const abort = () => finish({ ok: false, error: sent ? 'disconnected' : 'inactive-before-send' })
    const close = () => finish({ ok: false, error: sent ? 'disconnected' : 'not-connected' })
    const timer = setTimeout(() => finish({ ok: false, error: sent ? 'timeout' : 'not-connected' }), options.timeoutMs)
    const handlers = {
      open() { open = true },
      message(data: unknown) {
        if (!open || done) return
        const frame = decodeOneBotFrame(data)
        if (frame === null) return
        if (frame.post_type === undefined) {
          if (!sent || ('echo' in frame && frame.echo !== options.echo)) return
          if (!('echo' in frame) && options.allowMissingEcho !== true) return
          if ('self_id' in frame && oneBotAccountId(frame.self_id) !== options.accountId) {
            finish({ ok: false, error: 'protocol-result-unknown' })
            return
          }
          const ack = readOneBotSendAcknowledgement(frame, options.strict)
          if (ack) finish('echo' in frame ? { ...ack, echoMatched: true } : ack)
          return
        }
        const heartbeat = frame.post_type === 'meta_event' && frame.meta_event_type === 'heartbeat'
        const notice = frame.post_type === 'notice' && frame.notice_type === 'bot_status'
        if (oneBotAccountId(frame.self_id) !== options.accountId) {
          finish({ ok: false, error: sent ? 'protocol-result-unknown' : 'access-superseded' })
          return
        }
        if (!heartbeat && !notice) return
        const status = frame.status !== null && typeof frame.status === 'object' ? frame.status as { online?: unknown } : null
        if ((notice && frame.sub_type === 'offline') || (heartbeat && status?.online === false)) { close(); return }
        if ((notice && frame.sub_type !== 'online') || (heartbeat && status?.online !== true)) return
        if (sent) return
        try {
          if (!options.authorize()) { abort(); return }
        } catch { abort(); return }
        // Authorization can synchronously revoke access or close this socket.
        if (done || options.signal.aborted) { abort(); return }
        sent = true
        try { sendOneBotAction(socket, options.action, options.params, options.echo) }
        catch { finish({ ok: false, error: 'protocol-result-unknown' }) }
      },
      close,
      error: close,
    }
    options.signal.addEventListener('abort', abort, { once: true })
    if (options.signal.aborted) { abort(); return }
    try {
      release = subscribeOneBotSocket(socket, handlers)
      if (done) release()
    } catch { close() }
  })
}

import type { ContextPressure } from './context-pressure.js'

// Some adapters reject next() or throw during iteration before sending a
// finish chunk. Use only the typed host code. The monitor owns settlement,
// route identity, journal scope and fencing against late or aborted streams.
export async function* observeChatStream(
  open: () => AsyncIterable<unknown>,
  monitor?: { observe(chunk: unknown): void },
  signal?: AbortSignal,
) {
  let readingHost = true
  try {
    for await (const chunk of open()) {
      readingHost = false
      monitor?.observe(chunk)
      yield chunk
      readingHost = true
    }
  } catch (error) {
    try {
      if (readingHost && !signal?.aborted && (error as { code?: unknown } | null)?.code === 'CONTEXT_WINDOW_EXCEEDED') {
        monitor?.observe({ type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } })
      }
    } catch { /* Never replace the original host error with a diagnostic failure. */ }
    throw error
  }
}

// Only the rejected session can tell us whether a manual command is usable.
// Do not include the rejected request, the host exception or provider details.
export function blockedInputMessage(snapshot?: ContextPressure): string {
  const reason = '上次相同输入已超限，本次未重复发送。'
  const fallback = '请拆分输入，或保存进度后在新会话继续。'
  if (snapshot?.unmatchedCompactionStart) return reason + '尚未确认压缩结束，请先核对会话进度。'
  if (snapshot?.lastCompaction?.result === 'failed') return reason + '最近一次压缩失败。' + fallback
  if (snapshot?.compactCommand === true) return reason + '空闲后可用 /compact，或拆分输入后继续。'
  return reason + fallback
}

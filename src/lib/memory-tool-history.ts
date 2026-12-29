import { randomUUID } from 'node:crypto'

const reads = new Set(['psyche_recall', 'psyche_fetch', 'psyche_stances', 'psyche_context', 'psyche_growth_candidates'])
export const localReadNotice = '宿主缺少工具回执的逐次发送准入，请在本地记忆面板查看。'

export function readsMemoryBody(name: unknown): boolean {
  return typeof name === 'string' && reads.has(name)
}

interface ToolEvent {
  type?: string
  surfaceOp?: unknown
  sourceEventSeqs?: number[]
  data?: { turn?: number; step?: number; callId?: string; name?: string; message?: unknown }
}

// A replacement can itself reference an old result. Only the host's original
// append points directly at a tool/call between this assistant and its result.
function originalResult(eventAt: (seq: number) => unknown, assistantSeq: number, resultSeq: number,
  id: string, name: string, assistant: object, result: object): boolean {
  try {
    const event = eventAt(resultSeq) as ToolEvent
    const sources = event.sourceEventSeqs
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append' || event.data?.message !== result ||
        !Array.isArray(sources) || sources.length !== 1 || !Number.isSafeInteger(sources[0]) ||
        sources[0] <= assistantSeq || sources[0] >= resultSeq) return false
    const model = eventAt(assistantSeq) as ToolEvent
    const call = eventAt(sources[0]) as ToolEvent
    const { turn, step } = event.data
    return Number.isSafeInteger(turn) && Number.isSafeInteger(step) &&
      model.type === 'assistant/message' && model.data?.message === assistant &&
      model.data.turn === turn && model.data.step === step && call.type === 'tool/call' &&
      call.data?.callId === id && call.data.name === name && call.data.turn === turn && call.data.step === step
  } catch { return false }
}

// The Surface scan issues proofs for a single pre-step. The stream scan can
// only consume the same immutable message pair, never a copy with a reused ID.
export function memoryToolHistory(proofs?: WeakMap<object, object>, eventAt?: (seq: number) => unknown) {
  const readsSeen = new Set<string>()
  const ordinary = new Map<string, string>()
  let assistant: object | undefined
  let assistantSeq = -1
  return (raw: unknown, seq = -1) => {
    const message = raw as { role?: string; source?: { kind?: string; callId?: string }
      content?: { type?: string; name?: string; id?: string; text?: string }[]; toolCallId?: string } | null
    if (message?.role === 'assistant' && message.source?.kind === 'model' && Array.isArray(message.content)) {
      assistant = message
      assistantSeq = seq
      ordinary.clear()
      for (const block of message.content) {
        if (block?.type !== 'tool-call' || !block.id) continue
        if (readsMemoryBody(block.name)) readsSeen.add(block.id)
        // Ambiguous IDs within the same batch cannot establish ownership.
        ordinary.set(block.id, ordinary.has(block.id) ? '' : block.name ?? '')
      }
    }
    if (message?.role !== 'tool') return null
    const id = message.toolCallId
    const source = message.source?.callId
    if (!(id && readsSeen.has(id)) && !(source && readsSeen.has(source))) return null
    const name = id && ordinary.get(id)
    if (id) ordinary.delete(id)
    if (message.content?.length === 1 && message.content[0]?.type === 'text' &&
        message.content[0].text === localReadNotice) return null
    if (proofs && assistant && id && source === id && message.source?.kind === 'tool' &&
        name && !readsMemoryBody(name) && Object.isFrozen(assistant) && Object.isFrozen(message)) {
      if (eventAt) {
        if (originalResult(eventAt, assistantSeq, seq, id, name, assistant, message)) {
          proofs.set(message, assistant)
          return null
        }
      } else if (proofs.get(message) === assistant) return null
    }
    return { ...message, id: 'msg_psyche_retired_' + randomUUID(), content: [{ type: 'text', text: localReadNotice }] }
  }
}

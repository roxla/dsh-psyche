// 可信桥接输入；只供宿主集成，不注册模型工具或 HTTP。
export type { GroupCaptureMode, GroupMessageInput } from 'dsh-psyche-contract'

const mediaTypes = new Set([
  'image', 'mface', 'face', 'record', 'video', 'file', 'forward', 'json', 'xml', 'dice', 'rps', 'shake', 'poke', 'at', 'reply',
])

/** 会话、群采集和独立私聊共用的来源元数据，只保留受限的类型和计数。 */
export function capturedMediaMetadata(value: unknown): { media?: Array<{ type: string; count: number }> } {
  if (!Array.isArray(value)) return {}
  const media: Array<{ type: string; count: number }> = []
  for (const item of value.slice(0, 8)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const { type, count } = item
    if (!mediaTypes.has(type) || !Number.isInteger(count) || count < 1 || count > 99) continue
    const found = media.find(entry => entry.type === type)
    if (found) found.count = Math.min(99, found.count + count)
    else media.push({ type, count })
  }
  return media.length ? { media } : {}
}

export function isQqGroupTransportId(value: unknown): value is string {
  return typeof value === 'string' && /^qq-onebot(?::(?:snowluma|onebot11|napcat|waylay):[a-f0-9]{12})?$/.test(value)
}
export interface GroupMessageResult {
  roomId: string
  roomSeq: number
  sourceId: string | null
  eventId: string | null
  retained: boolean
  replayed: boolean
}

import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'

const boundary = /^(\d{2,}:)?([0-5]\d):([0-5]\d)[.,](\d{3})$/

function cueTime(value: string): number | null {
  const match = boundary.exec(value)
  if (match === null) return null
  const hours = match[1] ? Number(match[1].slice(0, -1)) : 0
  if (hours > 999) return null
  return ((hours * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[4])
}

function cueText(raw: string): string {
  const nodes: DefaultTreeAdapterTypes.Node[] = [parseFragment(raw)]
  const pieces: string[] = []
  while (nodes.length > 0) {
    const node = nodes.pop()!
    if (node.nodeName === 'script' || node.nodeName === 'style' || node.nodeName === 'template') continue
    if (node.nodeName === '#text' && 'value' in node) pieces.push(node.value)
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index -= 1) nodes.push(node.childNodes[index]!)
    }
  }
  return pieces.join('').replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim()
}

/** Normalize user-supplied SRT or WebVTT as inert, cited text. */
export function parseSubtitleCues(raw: string) {
  if (Buffer.byteLength(raw, 'utf8') > 512 * 1024) throw new Error('字幕文件超过限制')
  const blocks = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n[\t ]*\n/)
  const format: 'srt' | 'vtt' = /^WEBVTT(?:[\s-]|$)/.test(blocks[0] ?? '') ? 'vtt' : 'srt'
  if (format === 'vtt') blocks.shift()
  const output: { fromMs: number; toMs: number; text: string; line: string }[] = []
  let lastStart = -1
  let size = 0
  for (const block of blocks) {
    if (format === 'vtt' && /^(?:NOTE(?:\s|$)|STYLE(?:\n|$)|REGION(?:\n|$))/.test(block)) continue
    const lines = block.split('\n')
    if (lines[0] && !lines[0].includes(' --> ')) lines.shift()
    const timing = /^(\S+)\s+-->\s+(\S+)(?:\s.*)?$/.exec(lines.shift()?.trim() ?? '')
    const start = timing ? cueTime(timing[1]!) : null
    const end = timing ? cueTime(timing[2]!) : null
    if (!timing || start === null || end === null || end <= start || start < lastStart) throw new Error('字幕时间轴格式或顺序非法')
    lastStart = start
    const text = cueText(lines.join(' '))
    if (text === '') continue
    const entry = `[${timing[1]!.replace(',', '.')} --> ${timing[2]!.replace(',', '.')}] ${text}`
    size += entry.length + 1
    if (size > 18_000 || output.length >= 500) throw new Error('字幕片段总量超过限制')
    output.push({ fromMs: start, toMs: end, text, line: entry })
  }
  if (output.length === 0) throw new Error('未提取到可用的字幕片段')
  return { cues: output, format } as const
}

export function normalizeSubtitles(raw: string): { text: string; cueCount: number; format: 'srt' | 'vtt' } {
  const { cues, format } = parseSubtitleCues(raw)
  return { text: cues.map(cue => cue.line).join('\n'), cueCount: cues.length, format }
}

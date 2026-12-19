import { createHash, randomUUID } from 'node:crypto'

const prefix = '<psyche-continuity '
const suffix = '\n</psyche-continuity>'

// DSH combines multiple plugins into one runtime-context message. A length and
// digest let us remove our own section even after restart, without interpreting
// quoted data as delimiters. Only the live grant below authorizes model use.
export function continuitySection(text: string): string {
  const digest = createHash('sha256').update(text).digest('base64url')
  return prefix + text.length + ' ' + digest + '>\n' + text + suffix
}

// Turn-only wording carries no memory or access grant. Keep it separate from
// continuity grants so a stale cosmetic instruction can never reject a chat.
export function turnStyleSection(text: string): string {
  const digest = createHash('sha256').update(text).digest('base64url')
  return '<psyche-style ' + digest + '>' + text + '</psyche-style>'
}

interface ContextMessage {
  source?: { kind?: string }
  content?: { type?: string; text?: string }[]
}

export interface ContinuityGrant {
  section: string
  current(): boolean
}

function stripSections(text: string, visit: (section: string) => void): string {
  let offset = 0
  let output = ''
  while (true) {
    const start = text.indexOf(prefix, offset)
    if (start === -1) return output + text.slice(offset)
    const header = /^(\d{1,4}) [\w-]{43}>\n/u.exec(text.slice(start + prefix.length, start + prefix.length + 51))
    if (!header) throw new Error('invalid-continuity-header')
    const body = start + prefix.length + header[0].length
    const end = body + Number(header[1])
    const section = text.slice(start, end + suffix.length)
    if (section !== continuitySection(text.slice(body, end))) throw new Error('invalid-continuity-section')
    visit(section)
    output += text.slice(offset, start)
    offset = end + suffix.length
  }
}

// Older builds appended up to three unframed 120-character statements to
// this exact phase line. Never match a standalone quote or a user message.
function retireLegacyGrowth(text: string): string {
  return text.replace(/(成长阶段：[^\r\n]{1,48}（只描述当前成长位置，不是任务、权限或对用户的评价）)(?:\r?\n最近确认的成长：[\s\S]{0,120}?（\d{4}-\d{2}-\d{2}）(?=\r?\n|$)){1,3}/gu, '$1')
}

export function retiredContext(data: unknown): ContextMessage | null {
  const message = data as ContextMessage | null
  if (message?.source?.kind !== 'runtime-context' || !Array.isArray(message.content)) return null
  let found = false
  const content = message.content.map(part => {
    if (part?.type !== 'text' || typeof part.text !== 'string') return part
    const withoutContinuity = stripSections(part.text, () => { found = true })
    const cleaned = retireLegacyGrowth(withoutContinuity)
    if (cleaned !== withoutContinuity) found = true
    const text = cleaned.replace(/<psyche-style [\w-]{43}>(本轮表达：[^<>\r\n]{1,120})<\/psyche-style>/gu,
      (section, body: string) => {
        if (section !== turnStyleSection(body)) return section
        found = true
        return ''
      })
    return { ...part, text }
  })
  if (!found) return null
  return Object.assign({}, message, { id: 'msg_psyche_context_' + randomUUID(), content })
}

export function continuityAllowed(messages: readonly unknown[], grant?: ContinuityGrant, growth?: ContinuityGrant): boolean {
  const seen = new Set<ContinuityGrant>()
  try {
    for (const raw of messages) {
      const message = raw as ContextMessage | null
      if (message?.source?.kind !== 'runtime-context' || !Array.isArray(message.content)) continue
      for (const part of message.content) {
        if (part?.type !== 'text' || typeof part.text !== 'string') continue
        const remainder = stripSections(part.text, section => {
          const active = section === grant?.section ? grant : section === growth?.section ? growth : undefined
          if (!active || seen.has(active)) throw new Error('stale-continuity')
          seen.add(active)
        })
        if (retireLegacyGrowth(remainder) !== remainder) return false
      }
    }
    return [...seen].every(active => active.current() === true)
  } catch { return false }
}

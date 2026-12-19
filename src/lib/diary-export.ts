import { deriveGrowthNow, readConfirmedGrowthChanges, type Db, type readDiaryReview } from 'dsh-psyche-core'
import { readPersonaProjection } from './persona-runtime.js'

type Review = NonNullable<ReturnType<typeof readDiaryReview>>

// Indented code blocks keep external text literal in Markdown readers.
function literal(text: string): string {
  return text.replace(/\r\n?/gu, '\n').split('\n').map(line => '    ' + line).join('\n')
}

export function personaBrief(db: Db, dataDir: string) {
  const identity = readPersonaProjection({ dataDir, maxChars: 100_000, maxTokens: 120_000 })
  if (identity.status !== 'ready' || !identity.text || !identity.hash) throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
  const { derived } = deriveGrowthNow(db)
  const confirmed = readConfirmedGrowthChanges(db, { limit: 10, requirePersonalEvidence: true })
  const excerpt = Array.from(identity.text).slice(0, 600).join('')
  const sections = ['# 人格简报', `当前阶段 · ${derived.stageLabel}`, `锁定版本 · ${identity.hash.slice(0, 12)}`,
    identity.chars > 600 ? '## 初始人格节选' : '## 初始人格', literal(excerpt), '## 最近确认的成长']
  if (!confirmed.length) sections.push('暂无可读的已确认成长记录。')
  for (const item of confirmed) sections.push(literal(item.decidedAt + ' · ' + item.statement))
  return { filename: 'persona-brief.md', content: sections.join('\n\n') + '\n' }
}

export function dailyJournal(review: Review) {
  if (review.period !== 'day') throw new Error('ECOSYSTEM_DIARY_INVALID_RANGE')
  const day = review.days[0]
  const sections: string[] = []
  if (day) {
    sections.push(`# ${day.date} 日记`, `时区 · ${review.timezone}`)
    if (day.saved) sections.push(`## 已保存日记（版本 ${day.saved.revision}）`, literal(day.saved.body))
    for (const [label, entries] of [['经历', day.experiences], ['决定', day.decisions], ['待解决', day.pending]] as const) {
      if (entries.length) sections.push('## ' + label, ...entries.map(entry => literal(entry.text)))
    }
    if (day.activities?.length) {
      sections.push('## 网页读取记录')
      for (const item of day.activities) {
        const { domain, title, result } = item.evidence
        sections.push(literal([new Date(item.startedAt).toISOString(), domain, title, result, item.id].filter(Boolean).join(' · ')))
      }
    }
  }
  return { filename: 'daily-journal.md', content: sections.length ? sections.join('\n\n') + '\n' : '' }
}

import { basename, extname } from 'node:path'
import { bigramText, listIntentions, type Core } from 'dsh-psyche-core'
import { readPersonalIntention } from './intention-context.js'
import { recurringThemes } from './intention-providers.js'

export interface VideoInterest {
  intentionId: string
  revision: number
  decisionId: number
  statement: string
}

export function currentVideoInterest(core: Core): VideoInterest | null {
  if (core.writesFrozen) return null
  return core.db.transaction(() => {
    const now = Date.now()
    const active = listIntentions(core.db, { personaId: 'main', statuses: ['internal'] })
      .filter(row => row.type === 'recurring-theme' && row.scope === 'personal')
    if (!active.length) return null
    const topics = recurringThemes(core.db, 'main', new Date(now).toISOString()).filter(row => row.followed)
    for (const row of active) {
      const topic = topics.find(item => row.evidenceIds.includes(item.evidenceIds[0]!))
      if (!topic?.statement?.trim()) continue
      if (readPersonalIntention(core.db, { now, personaId: 'main', target: row })) {
        return { intentionId: row.intentionId, revision: row.revision, decisionId: topic.decisionId, statement: topic.statement }
      }
    }
    return null
  }, { deferred: true })
}

/** Rank only the basenames returned by the native dialog. Ties require manual selection. */
export function selectVideoCandidate(paths: readonly string[], interest: VideoInterest) {
  if (paths.length > 8) throw new Error('ECOSYSTEM_VIDEO_PICKER_UNAVAILABLE')
  const tokens = new Set(bigramText(interest.statement).split(' ').filter(word => Array.from(word).length >= 2 && /\p{L}/u.test(word)))
  const candidates = [...new Set(paths)].map(path => {
    const words = new Set(bigramText(basename(path, extname(path))).split(' '))
    const matched = [...tokens].filter(word => words.has(word))
    return { path, matched }
  }).sort((a, b) => b.matched.length - a.matched.length)
  const winner = candidates[0]
  if (!winner?.matched.length || candidates[1]?.matched.length === winner.matched.length) {
    throw new Error('ECOSYSTEM_VIDEO_NO_MATCH')
  }
  return { path: winner.path, matches: winner.matched.slice(0, 5), count: candidates.length }
}

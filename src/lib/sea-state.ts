import type { Db } from './adapter.js'
import type { Core } from './store.js'
import { readConfirmedGrowthChanges } from './store.js'
import { buildMoodPanel } from './mood-panel.js'
import { readPersonalIntention } from './intention-context.js'
import { queryContacts } from './panel.js'

export const SEA_STATE_SECTIONS = ['mood', 'relations', 'growth', 'intention'] as const
export type SeaStateSection = typeof SEA_STATE_SECTIONS[number]

export async function readSeaState(db: Db, core: Core | null, section: SeaStateSection) {
  if (section === 'mood') {
    const mood = buildMoodPanel(db, { limit: 1 })
    return { ok: mood.ok, groups: mood.groups }
  }
  if (section === 'relations') {
    const contacts = queryContacts(db, { personalOnly: true }).map(({ displayName, bandLabel }) => ({ displayName, bandLabel }))
    return { ok: true, contacts }
  }
  if (section === 'growth') {
    const result = await core?.getGrowth({ audit: false })
    const confirmed = readConfirmedGrowthChanges(db, { limit: 3, requirePersonalEvidence: true })
      .map(({ statement, decidedAt }) => ({ statement, decidedAt }))
    return { ok: true, growth: result ? { stage: result.stage, stageLabel: result.stageLabel, confirmed } : null }
  }
  const text = readPersonalIntention(db, { personaId: 'main', now: Date.now() })
  return { ok: true, intention: text === null ? null : { text } }
}

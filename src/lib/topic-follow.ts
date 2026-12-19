import { abandonIntention, deferIntention, listIntentions, type Db } from 'dsh-psyche-core'
import { readPersonalIntention } from './intention-context.js'
import { recurringThemes } from './intention-providers.js'

export function decidePersonalIntention(db: Db, input: Record<string, unknown>, authorize: () => void) {
  const { intentionId, revision, decision } = input
  if (typeof intentionId !== 'string' || typeof revision !== 'number' ||
      (decision !== 'defer' && decision !== 'abandon')) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  db.transaction(() => {
    authorize()
    const time = Date.now()
    const now = new Date(time).toISOString()
    if (!readPersonalIntention(db, { now: time, personaId: 'main', target: { intentionId, revision } })) {
      throw new Error('ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
    }
    const changed = decision === 'abandon'
      ? abandonIntention(db, { intentionId, now, reason: 'owner-abandoned' })
      : deferIntention(db, { intentionId, now, reason: 'owner-deferred',
        revisitAt: new Date(time + 3600000).toISOString(), condition: '一小时后按当前证据重新评估' })
    if (!changed) throw new Error('ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
    authorize()
  })
}

/** A follow keeps the original evidence window eligible. Only the existing tick creates an intention. */
export function setTopicFollow(db: Db, input: Record<string, unknown>, ownerId: string, authorize: () => void) {
  return db.transaction(() => {
    authorize()
    const now = new Date()
    const topic = recurringThemes(db, 'main', now.toISOString()).find(row => row.key === input.key &&
      row.revision === input.revision && row.decisionId === input.decisionId)
    if (!topic || typeof input.following !== 'boolean' || input.following === topic.followed) {
      throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
    }
    db.run(`INSERT INTO topic_follow_events(artifact_id,revision,owner_id,following,recorded_at)
      VALUES (?,?,?,?,?)`, [topic.key, topic.revision, ownerId, Number(input.following), now.getTime()])
    if (!input.following) {
      for (const intention of listIntentions(db, { personaId: 'main' })) {
        if (intention.type === 'recurring-theme' && intention.evidenceIds.includes(topic.evidenceIds[0]!)) {
          abandonIntention(db, { intentionId: intention.intentionId, now: now.toISOString(), reason: 'topic-stopped' })
        }
      }
    }
    authorize()
    return { following: input.following }
  })
}

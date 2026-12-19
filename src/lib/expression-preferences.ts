import { decideGrowthCandidate, desktopExpressionCandidates, expressionDirections, type Db } from 'dsh-psyche-core'
import { createEcosystemSettingsStore } from './ecosystem-settings-store.js'
import { localOwnerIdentity } from './proactive-owner-runtime.js'

const field = { key: 'enabled', label: '长期表达偏好', type: 'boolean', persistent: true } as const

// Keep the original boolean for profiles without pauses. A single atomic
// setting preserves the exclusions when the global switch changes.
const withPauses = { ...field, type: 'text', maxLength: 48 } as const

export function createExpressionPreferences(dataDir: () => string, identity: () => string | undefined,
  available: () => boolean) {
  const store = createEcosystemSettingsStore(dataDir)
  let owner: string | undefined
  const actor = () => owner ??= localOwnerIdentity().id.replace(/^local-owner:(?:uid:)?/, 'os:')
  const namespace = () => {
    const persona = identity()
    if (!persona) throw new Error('ECOSYSTEM_NOT_READY')
    return JSON.stringify(['desktop-expression', persona, actor()])
  }
  const read = (key: string) => {
    const value = store.readScalar(key, field.key)
    if (value === undefined || typeof value === 'boolean') return { enabled: value === true, paused: new Set<string>() }
    if (typeof value !== 'string') throw new Error('ECOSYSTEM_INVALID_FIELD')
    const [mode, ...directions] = value.split('-')
    if (!['on', 'off'].includes(mode) || !directions.length ||
        directions.some(direction => !Object.hasOwn(expressionDirections, direction))) {
      throw new Error('ECOSYSTEM_INVALID_FIELD')
    }
    return { enabled: mode === 'on', paused: new Set(directions) }
  }
  const view = (db: Db) => {
    const { enabled, paused } = read(namespace())
    const items = desktopExpressionCandidates(db, false, actor()).map(item => ({
      ...item, paused: paused.has(item.direction),
    }))
    return { enabled, available: available(), items }
  }
  return {
    select(db: Db) {
      if (!available() || !db.get("SELECT 1 FROM growth_candidates WHERE predicate='desktop-expression' AND status='confirmed' LIMIT 1")) return []
      const { enabled, paused } = read(namespace())
      if (!enabled) return []
      const seen = new Set(paused)
      return desktopExpressionCandidates(db, true, actor()).filter(item => {
        if (seen.has(item.direction)) return false
        seen.add(item.direction)
        return true
      }).slice(0, 2).map(item => ({
        candidateId: item.candidateId, statement: '已确认的桌面表达偏好：' + item.hint, decidedAt: item.updatedAt,
      }))
    },
    manage(db: Db, body: Record<string, unknown>, current: () => boolean) {
      const check = () => { if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED') }
      check()
      if (body.action === 'expression-mode' || body.action === 'expression-pause') {
        const key = namespace()
        const settings = read(key)
        if (body.action === 'expression-mode') {
          if (typeof body.enabled !== 'boolean' || body.enabled === settings.enabled || (body.enabled && !available())) {
            throw new Error('ECOSYSTEM_REVISION_CONFLICT')
          }
          settings.enabled = body.enabled
        } else {
          const item = desktopExpressionCandidates(db, true, actor()).find(row => row.candidateId === body.candidateId)
          if (!item || item.hash !== body.hash || typeof body.paused !== 'boolean' ||
              settings.paused.has(item.direction) === body.paused || (!body.paused && !available())) {
            throw new Error('ECOSYSTEM_REVISION_CONFLICT')
          }
          if (body.paused) settings.paused.add(item.direction)
          else settings.paused.delete(item.direction)
        }
        check()
        if (settings.paused.size) {
          const value = [settings.enabled ? 'on' : 'off', ...Array.from(settings.paused).sort()].join('-')
          store.write(key, withPauses, value)
        } else store.write(key, field, settings.enabled)
      } else if (body.action === 'expression-decision') {
        const decision = body.decision
        if (decision !== 'confirm' && decision !== 'withdraw' && decision !== 'reject') throw new Error('ECOSYSTEM_INVALID_FIELD')
        db.transaction(() => {
          const item = desktopExpressionCandidates(db, false, actor()).find(candidate => candidate.candidateId === body.candidateId)
          if (!item || body.hash !== item.hash || (item.status === 'confirmed') !== (decision === 'withdraw')) {
            throw new Error('ECOSYSTEM_REVISION_CONFLICT')
          }
          check()
          decideGrowthCandidate(db, { candidateId: item.candidateId, decision, expectedHash: item.hash, decidedBy: actor() })
          check()
        }, { important: true })
      } else if (body.action !== 'expression-list') throw new Error('ECOSYSTEM_INVALID_FIELD')
      const result = view(db)
      check()
      return result
    },
  }
}

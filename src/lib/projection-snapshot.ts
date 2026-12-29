import type { ContactAffectValues, Db } from 'dsh-psyche-core'
import type { ActiveProjectBinding } from './project-brief.js'
import type { ProjectionBudget } from './projection-composer.js'
import type { MemoryAccess } from './qq-memory-access.js'
import type { PendingActivityState } from './web-activity-schedule.js'

export interface ProjectionProject {
  readonly wakeStamp?: string
  readonly text: string
  readonly checkpointId: string | null
  readonly revision: number | null
  readonly binding: ActiveProjectBinding
}

interface ProjectionCapability {
  readonly kind: string
  readonly apiVersion: string
  readonly operations: readonly string[]
}

interface ProjectionRecall {
  readonly sourceIds: readonly string[]
  readonly sessionRef: string | null
  readonly skipped: string | null
}

interface ProjectionActivity {
  readonly active: boolean
  readonly used: number
  readonly limit: number
  readonly scheduled: PendingActivityState | null
}

/** Host facts captured for a single invocation of the existing Composer. */
export interface ProjectionSnapshot {
  readonly at: number
  readonly turnId: string | null
  readonly personaRevision: string
  readonly personaText: string
  readonly memory: MemoryAccess | null
  readonly recall: ProjectionRecall | null
  readonly turnStyle?: string
  readonly wakeCard?: string
  readonly project: ProjectionProject | null
  readonly growth: { readonly text: string; readonly confirmedCount: number | null } | null
  readonly intention: string | null
  readonly mood: Readonly<Record<string, number>> | null
  readonly affect: Readonly<ContactAffectValues> | null
  readonly capabilities: readonly ProjectionCapability[] | null
  readonly activity: ProjectionActivity | null
  readonly budget: Readonly<ProjectionBudget>
  isCurrent(): boolean
}

/** Read the Composer sources from one SQLite view, fencing writes by other connections before use. */
export function captureProjectionSnapshot(db: Db, read: () => ProjectionSnapshot): ProjectionSnapshot {
  // data_version covers other connections. The host can also revoke evidence on this connection.
  const localWrites = () => db.get<{ n: number }>('SELECT total_changes() AS n')!.n
  const writes = localWrites()
  const version = db.pragma('data_version')
  const facts = db.transaction(read, { deferred: true })
  return Object.freeze({
    ...facts,
    isCurrent: () => {
      try { return facts.isCurrent() && localWrites() === writes && db.pragma('data_version') === version } catch { return false }
    },
  })
}

export interface ProjectionSnapshotView {
  readonly scope: 'personal' | 'private' | 'group' | 'none'
  readonly personaRevision: string
  readonly moodAvailable: boolean
  readonly affectAvailable: boolean
  readonly contactBound: boolean
  readonly projectBound: boolean
  readonly confirmedGrowthCount: number | null
  readonly intentionAvailable: boolean
  readonly capabilities: number | null
  readonly activity: ProjectionActivity | null
  readonly budget: ProjectionBudget
}

export function projectionSnapshotView(snapshot: ProjectionSnapshot): ProjectionSnapshotView {
  const personal = snapshot.memory?.kind === 'personal'
  return {
    scope: personal ? 'personal' : snapshot.memory?.scope.surface === 'group' ? 'group' : snapshot.memory ? 'private' : 'none',
    personaRevision: snapshot.personaRevision.slice(0, 12),
    moodAvailable: snapshot.mood !== null,
    affectAvailable: snapshot.affect !== null,
    contactBound: Boolean(snapshot.memory?.scope.contactId),
    projectBound: personal && snapshot.project !== null,
    confirmedGrowthCount: personal ? snapshot.growth?.confirmedCount ?? null : null,
    intentionAvailable: personal && snapshot.intention !== null,
    capabilities: personal ? snapshot.capabilities?.length ?? null : null,
    activity: personal && snapshot.activity !== null ? { ...snapshot.activity } : null,
    budget: { ...snapshot.budget },
  }
}

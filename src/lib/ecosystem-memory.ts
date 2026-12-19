import { readSharedPersonalMemory, type Db } from 'dsh-psyche-core'
import { PSYCHE_PROTOCOLS, type PsycheParticipant, type PsycheWireValue } from 'dsh-psyche-contract'
import { dataRecord, protocolKey } from './ecosystem-manifest.js'
import { PROJECT_CONTEXT_OPERATION, PROJECT_SUBMISSION_OPERATION, type ProjectMemoryAccess } from './ecosystem-project.js'

export const MEMORY_COMPONENT = 'roxla.psyche-core-memory'
export const SEARCH_SHARED = 'search-shared'

// Keep the final permission check local to the host across wire snapshots and IPC delivery.
const guards = new WeakMap<object, () => boolean>()

export function sharedResultCurrent(value: unknown): boolean {
  if (value === null) return true
  try { return typeof value === 'object' && guards.get(value)?.() === true }
  catch { return false }
}

export function guardSharedSnapshot(original: PsycheWireValue, snapshot: PsycheWireValue): void {
  if (original === null && snapshot === null) return
  const guard = original && typeof original === 'object' && guards.get(original)
  if (!guard || !snapshot || typeof snapshot !== 'object' || !sharedResultCurrent(original)) {
    throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
  }
  guards.set(snapshot, guard)
}

function sharedRevision(db: Db, value: unknown) {
  const { artifactId, revision } = dataRecord(value)
  if (typeof artifactId !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision)) {
    throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
  }
  return readSharedPersonalMemory(db, artifactId, revision)
}

export function createCoreMemoryParticipant(database: () => Db, projects?: ProjectMemoryAccess): PsycheParticipant {
  const protocol = PSYCHE_PROTOCOLS.memory
  return {
    manifest: {
      $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
      manifestVersion: '0.15', id: MEMORY_COMPONENT, name: '授权共享的记忆', version: '0.0.1',
      facets: { host: { entry: 'dist/lib/ecosystem-memory.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }],
      contributes: { 'x-psyche.capabilities': [
        { ...protocol, id: `${MEMORY_COMPONENT}.memory`, name: 'memory',
          spec: { operations: ['read-shared', SEARCH_SHARED, ...(projects ? [PROJECT_CONTEXT_OPERATION] : []),
            ...(projects?.submit ? [PROJECT_SUBMISSION_OPERATION] : [])] } },
      ] },
    },
    activate: () => ({
      invoke({ protocol: coordinate, operation, input, signal }) {
        signal.throwIfAborted()
        if (protocolKey(coordinate) !== protocolKey(protocol)) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
        if (operation === PROJECT_CONTEXT_OPERATION && projects) return projects.read(input)
        const db = database()
        if (operation === 'read-shared') {
          const result = sharedRevision(db, input)
          if (result) guards.set(result, () => !signal.aborted && database() === db && sharedRevision(db, result) !== null)
          return result
        }
        const { query, grants } = dataRecord(input)
        if (operation !== SEARCH_SHARED || typeof query !== 'string' || !query.trim() || query.length > 128 ||
            !Array.isArray(grants) || !grants.length || grants.length > 12) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
        const term = query.trim().normalize('NFKC').toLowerCase()
        // Only search the same bounded text the caller can already read.
        const hits = grants.flatMap(grant => {
          const memory = sharedRevision(db, grant)
          return memory?.statement.normalize('NFKC').toLowerCase().includes(term)
            ? [{ artifactId: memory.artifactId, revision: memory.revision, state: memory.state }] : []
        })
        guards.set(hits, () => !signal.aborted && database() === db && hits.every(hit => sharedRevision(db, hit) !== null))
        return hits
      },
    }),
  }
}

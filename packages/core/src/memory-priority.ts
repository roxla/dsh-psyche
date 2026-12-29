import type { Db } from './adapter.js'
import { derivedArtifactVisible } from './derived-access.js'
import type { FtsHit } from './fts.js'

const categories = ['requirement', 'decision', 'constraint', 'withdraw'] as const
type Category = typeof categories[number]

interface PriorityRow {
  artifactId: string
  revision: number
  statement: string
  category: Category | null
  eventId: number
  disputed: number
}

const personal = derivedArtifactVisible('a.artifact_id', 'r.revision', { surface: 'personal', platform: 'desktop' })

// Search and direct priority lookup must admit the same live revision and
// the same chain of sources. A matching raw source is never a search hit.
const currentPersonal = `r.revision=(SELECT max(h.revision) FROM artifact_revisions h WHERE h.artifact_id=a.artifact_id)
      AND r.state='active' AND (${personal.sql})`

export function searchPersonalMemories(db: Db, query: unknown) {
  if (typeof query !== 'string' || !query.trim() || query.length > 80 || /[\u0000-\u001f\u007f]/u.test(query)) {
    throw new Error('ECOSYSTEM_INVALID_MEMORY_QUERY')
  }
  return db.all<Pick<PriorityRow, 'artifactId' | 'revision' | 'statement'>>(`
    SELECT a.artifact_id AS artifactId, r.revision, r.statement
    FROM artifacts a JOIN artifact_revisions r ON r.artifact_id=a.artifact_id
    WHERE instr(lower(r.statement),lower(?))>0 AND ${currentPersonal}
    ORDER BY r.updated_at DESC, a.artifact_id ASC LIMIT 20`, [query.trim(), ...personal.params])
}

// The event is a preference on this exact revision. It never grants access or supplies model text.
function visibleRows(db: Db, artifactId?: string): PriorityRow[] {
  return db.all<PriorityRow>(`
    SELECT a.artifact_id AS artifactId, r.revision, r.statement, e.category, coalesce(e.id,0) AS eventId,
      EXISTS (SELECT 1 FROM artifact_relations x WHERE x.relation IN ('contradicts','tensionWith')
        AND ((x.artifact_id=a.artifact_id AND x.revision=r.revision) OR
          (x.target_artifact_id=a.artifact_id AND (x.target_revision IS NULL OR x.target_revision=r.revision)))) AS disputed
    FROM artifacts a JOIN artifact_revisions r ON r.artifact_id=a.artifact_id
    LEFT JOIN memory_priority_events e ON e.id=(SELECT id FROM memory_priority_events m
      WHERE m.artifact_id=r.artifact_id AND m.revision=r.revision ORDER BY id DESC LIMIT 1)
    WHERE ${artifactId === undefined ? "e.category <> 'withdraw'" : 'a.artifact_id=?'}
      AND ${currentPersonal}
    ORDER BY e.id DESC LIMIT 20`, [...(artifactId === undefined ? [] : [artifactId]), ...personal.params])
}

function validateId(value: unknown): string {
  if (typeof value !== 'string' || !/^art_[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new Error('ECOSYSTEM_INVALID_ARTIFACT')
  return value
}

function fitsPrioritySlot(statement: string, maxChars = 800): boolean {
  return statement.trim().length + 3 <= Math.min(240, Math.floor(maxChars / 3))
}

export function memoryPriorities(db: Db, id?: unknown) {
  const rows = visibleRows(db, id === undefined ? undefined : validateId(id))
  return rows.map(({ disputed, ...row }) => ({ ...row, eligible: !disputed && fitsPrioritySlot(row.statement) }))
}

export function setMemoryPriority(db: Db, command: Record<string, unknown>, ownerId: string, current: () => boolean) {
  const id = validateId(command.artifactId)
  const category = categories.find(item => item === command.category)
  if (!category || !/^host:owner:[a-f0-9]{64}$/.test(ownerId)) throw new Error('ECOSYSTEM_INVALID_PRIORITY')
  return db.transaction(() => {
    if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    const row = visibleRows(db, id)[0]
    if (!row || row.revision !== command.revision || row.eventId !== command.eventId ||
        ((row.disputed || !fitsPrioritySlot(row.statement)) && category !== 'withdraw')) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    if (row.category !== category && (category !== 'withdraw' || row.category !== null)) {
      db.run(`INSERT INTO memory_priority_events(artifact_id,revision,category,owner_id,recorded_at)
              VALUES (?,?,?,?,?)`, [id, row.revision, category, ownerId, new Date().toISOString()])
    }
    if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    return memoryPriorities(db, id)
  })
}

/** At most one admitted, short, uncontested personal hit moves ahead of the ordinary ranking. */
export function prioritizePersonalHit(db: Db, hits: FtsHit[], maxChars: number): FtsHit[] {
  if (hits.length < 2) return hits
  for (const [index, hit] of hits.entries()) {
    if (hit.state !== 'active' || !fitsPrioritySlot(hit.statement, maxChars)) continue
    const latest = db.get<{ category: string }>(`SELECT category FROM memory_priority_events
      WHERE artifact_id=? AND revision=? ORDER BY id DESC LIMIT 1`, [hit.artifactId, hit.revision])
    if (!latest || latest.category === 'withdraw') continue
    const row = visibleRows(db, hit.artifactId)[0]
    if (!row || row.disputed || row.revision !== hit.revision || row.category !== latest.category ||
        row.statement !== hit.statement) continue
    return index === 0 ? hits : [hit, ...hits.slice(0, index), ...hits.slice(index + 1)]
  }
  return hits
}

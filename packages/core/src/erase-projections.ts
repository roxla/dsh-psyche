import type { Db } from './adapter.js'
import { bigramText, upsertFtsRow } from './fts.js'
import { derivedSourceVisible } from './derived-access.js'

interface Target {
  artifact_id: string
  revision: number
  kind: string
  statement: string
}

// The source/evidence graph remains intact. Re-running this traversal after a crash
// therefore finds the same records, including historical revisions and quotations.
function affectedBy(roots: string): string {
  return `WITH RECURSIVE affected_sources(id) AS (
  ${roots} UNION SELECT s.source_id FROM sources s, json_each(s.quoted_source_refs) j
    JOIN affected_sources a ON a.id=j.value
), affected_events(id) AS (
  SELECT event_id FROM event_sources WHERE source_id IN affected_sources
), affected_revisions(id,rev) AS (
  SELECT artifact_id,revision FROM artifact_evidence WHERE source_id IN affected_sources
  UNION SELECT artifact_id,revision FROM artifact_trigger_events WHERE event_id IN affected_events
  UNION SELECT l.artifact_id,l.revision FROM artifact_lineage l JOIN affected_revisions a
    ON a.id=l.from_artifact_id AND (l.from_revision IS NULL OR l.from_revision=a.rev)
), affected_tensions(id,rev) AS (
  SELECT tension_id,version FROM tension_versions
    WHERE (left_artifact_id,left_revision) IN affected_revisions
       OR (right_artifact_id,right_revision) IN affected_revisions OR event_id IN affected_events
), affected_digests(id) AS (
  SELECT digest_id FROM session_digests d WHERE EXISTS (
    SELECT 1 FROM json_each(d.source_ids_json) WHERE value IN affected_sources)
    OR job_id IN (SELECT job_id FROM digest_job_inputs WHERE source_id IN affected_sources)
  UNION SELECT r.origin_digest_id FROM checkpoint_revisions r
    JOIN checkpoint_references ref USING(checkpoint_id,revision)
    WHERE r.origin_digest_id IS NOT NULL AND ref.source_id IN affected_sources
  UNION SELECT r.origin_digest_id FROM affected_digests a
    JOIN checkpoint_references ref ON ref.digest_id=a.id
    JOIN checkpoint_revisions r USING(checkpoint_id,revision)
    WHERE r.origin_digest_id IS NOT NULL
  -- Legacy closeout inherited the previous revision's next steps implicitly.
  -- A scrubbed digest keeps the edge discoverable on proof and retry.
  UNION SELECT r.origin_digest_id FROM affected_digests a
    JOIN checkpoint_revisions prev ON prev.origin_digest_id=a.id
    JOIN checkpoint_revisions r ON r.checkpoint_id=prev.checkpoint_id AND r.revision=prev.revision+1
    JOIN session_digests d ON d.digest_id=r.origin_digest_id
    JOIN digest_jobs j ON j.job_id=d.job_id
    WHERE j.algorithm_version='dev-closeout-v1' AND (r.next_steps_json<>'[]' OR d.body_json='{}')
)`

}

const affected = affectedBy('SELECT ?')
const withdrawn = affectedBy('SELECT source_id FROM external_source_deletion_events')

export function referencesWithdrawnSource(
  db: { get(sql: string, params: string[]): unknown }, sourceIds: readonly string[], digestIds: readonly string[] = [],
  jobId?: string,
): boolean {
  if (!sourceIds.length && !digestIds.length && !jobId) return false
  if (!db.get('SELECT 1 FROM external_source_deletion_events LIMIT 1', [])) return false
  return !!db.get(`${withdrawn} SELECT 1 WHERE EXISTS (
    SELECT 1 FROM json_each(?) WHERE value IN affected_sources
  ) OR EXISTS (
    SELECT 1 FROM json_each(?) WHERE value IN affected_digests
  ) OR EXISTS (
    SELECT 1 FROM digest_job_inputs WHERE job_id=? AND source_id IN affected_sources
  ) OR EXISTS (
    SELECT 1 FROM session_digests WHERE job_id=? AND digest_id IN affected_digests
  )`, [JSON.stringify(sourceIds), JSON.stringify(digestIds), jobId ?? '', jobId ?? ''])
}

function targets(db: Db, sourceId: string): Target[] {
  return db.all<Target>(`${affected}
    SELECT r.artifact_id,r.revision,a.kind,r.statement FROM artifact_revisions r JOIN artifacts a USING(artifact_id)
    WHERE (r.artifact_id,r.revision) IN affected_revisions`, [sourceId])
}

// Only a current public personal fact may be reconstructed. Use intact source
// statements already present in the fact, never send withdrawn text to a model.
function independentFact(db: Db, sourceId: string, row: Target): string | null {
  if (row.kind !== 'fact' || !row.statement) return null
  const access = derivedSourceVisible('e.source_id', { surface: 'personal', platform: 'desktop' })
  const basis = db.all<{ source_id: string; text: string; independence_key: string }>(`${affected}
    SELECT e.source_id,s.text,e.independence_key FROM artifact_evidence e
    JOIN sources s USING(source_id)
    JOIN artifact_revisions r USING(artifact_id, revision)
    JOIN artifacts a USING(artifact_id)
    WHERE e.artifact_id=? AND e.revision=? AND a.persona_id='main'
      AND r.state='active' AND r.disclosure='public' AND r.disclosure_source<>'grant'
      AND r.subject_refs='[]' AND e.relation='supports'
      AND e.source_id NOT IN affected_sources AND length(trim(s.text))>=2 AND instr(r.statement,s.text)>0
      AND NOT EXISTS (SELECT 1 FROM artifact_evidence other WHERE other.artifact_id=e.artifact_id
        AND other.revision=e.revision AND other.relation<>'supports')
      AND ${access.sql} ORDER BY instr(r.statement,s.text),e.source_id`,
    [sourceId, row.artifact_id, row.revision, ...access.params])
  if (!basis.length) return null
  const statement = [...new Set(basis.map(item => item.text))].join('；')
  if (statement.length > 2000) return null
  const at = new Date().toISOString()
  db.run(`INSERT INTO artifact_revisions(artifact_id,revision,state,statement,confidence,basis_count,
    independent_evidence_count,salience,direct_extraction,disclosure,disclosure_source,created_at,updated_at,schema_version)
    SELECT artifact_id,revision+1,state,?,'low',?,?,salience,1,disclosure,disclosure_source,?,?,schema_version
    FROM artifact_revisions WHERE artifact_id=? AND revision=?`,
  [statement, basis.length, new Set(basis.map(item => item.independence_key)).size, at, at, row.artifact_id, row.revision])
  for (const item of basis) {
    db.run(`INSERT INTO artifact_evidence(artifact_id,revision,source_id,relation,confidence,independence_key,created_at)
      VALUES (?,?,?,'supports','low',?,?)`, [row.artifact_id, row.revision + 1, item.source_id, item.independence_key, at])
  }
  db.run('UPDATE artifacts SET updated_at=? WHERE artifact_id=?', [at, row.artifact_id])
  return statement
}

const affectedDiary = `EXISTS (
  SELECT 1 FROM json_each(v.source_refs) j WHERE CASE json_extract(j.value,'$.refType')
    WHEN 'source' THEN json_extract(j.value,'$.refId') IN affected_sources
    WHEN 'event' THEN json_extract(j.value,'$.refId') IN affected_events
    WHEN 'artifact' THEN EXISTS (SELECT 1 FROM affected_revisions a
      WHERE id=json_extract(j.value,'$.refId') AND rev=coalesce(json_extract(j.value,'$.refRevision'),rev))
    WHEN 'tension' THEN json_extract(j.value,'$.refId') IN (SELECT id FROM affected_tensions)
    END) OR EXISTS (SELECT 1 FROM json_each(v.tension_refs) WHERE value IN (SELECT id FROM affected_tensions))`

const diaries = `${affected}
  SELECT diary_id,version FROM diary_versions v WHERE ${affectedDiary}`

export function diaryReferencesWithdrawn(db: Db, refs: readonly unknown[], tensions: readonly string[]): boolean {
  if (!refs.length && !tensions.length) return false
  return !!db.get(`${withdrawn} SELECT 1 FROM (SELECT ? source_refs, ? tension_refs) v WHERE ${affectedDiary}`,
    [JSON.stringify(refs), JSON.stringify(tensions)])
}

function rewriteHead(db: Db, kind: string, id: string, text: string): void {
  upsertFtsRow(db, { artifactId: id, kind, statement: text })
  const rows = db.all<{ raw_text: string; bigram_text: string }>(
    'SELECT raw_text,bigram_text FROM fts_index WHERE kind=? AND ref_id=?', [kind, id])
  if (rows.length !== 1 || rows[0]?.raw_text !== text.slice(0, 2000) || rows[0].bigram_text !== bigramText(text)) {
    throw new Error('E_FTS_RESIDUE')
  }
}

// Cleanup and proof verification must cover the same columns, including older revisions.
const growth = 'SELECT candidate_id FROM growth_candidate_sources WHERE source_id IN affected_sources'
const projectionRules: Array<[table: string, where: string, values: Record<string, string | null>]> = [
  ['events', 'event_id IN affected_events', { text: '', subject_refs: '[]' }],
  ['artifact_evidence', 'source_id IN affected_sources', { quote: null }],
  ['artifact_revisions', '(artifact_id,revision) IN affected_revisions',
    { statement: '', payload: '{}', subject_refs: '[]', temporal: '{}' }],
  ['diary_versions AS v', affectedDiary, { body: '' }],
  ['tension_versions', '(left_artifact_id,left_revision) IN affected_revisions', { left_statement: '', left_subjects: '[]' }],
  ['tension_versions', '(right_artifact_id,right_revision) IN affected_revisions', { right_statement: '', right_subjects: '[]' }],
  ['tension_versions', '(tension_id,version) IN affected_tensions', { basis: '{}', note: null }],
  ['growth_candidates', `candidate_id IN (${growth})`, { statement: '', subject_refs: '[]', predicate: '' }],
  ['growth_confirmations', `candidate_id IN (${growth})`, { statement: '' }],
  ['session_digests', 'digest_id IN affected_digests', { body_json: '{}' }],
  ['checkpoint_revisions', `origin_digest_id IN affected_digests OR
    (checkpoint_id,revision) IN (SELECT checkpoint_id,revision FROM checkpoint_references
      WHERE source_id IN affected_sources OR digest_id IN affected_digests)`,
    { current_goal: null, completed_json: '[]', blockers_json: '[]',
      next_steps_json: '[]', dependencies_json: '[]', decisions_json: '[]' }],
]

const residueQuery = projectionRules.map(([table, where, values]) => {
  const changed = Object.keys(values).map(key => key + ' IS NOT ?').join(' OR ')
  return `SELECT 1 FROM ${table} WHERE (${where}) AND (${changed})`
}).join(' UNION ALL ')
const expectedValues = projectionRules.flatMap(([, , values]) => Object.values(values))

// Read-only audit connections cannot run the FTS5 integrity-check write command.
// Compare each related index row and mapping with its current (possibly rebuilt) head.
export function eraseProjectionsClean(db: Db, sourceId: string, checkedVersions: number): boolean {
  if (db.get(`${affected} ${residueQuery} LIMIT 1`, [sourceId, ...expectedValues])) return false
  const count = db.get<{ n: number }>(`${affected} SELECT
    (SELECT count(*) FROM affected_revisions) + (SELECT count(*) FROM diary_versions v WHERE ${affectedDiary}) AS n`, [sourceId])
  if (count?.n !== checkedVersions) return false
  const rows = db.all<{ statement: string; raw_text: string; bigram_text: string; mapped: number; copies: number }>(
    `${affected}, heads(id,kind,statement) AS (
      SELECT a.artifact_id,a.kind,r.statement FROM artifacts a JOIN artifact_revisions r USING(artifact_id)
        WHERE a.artifact_id IN (SELECT id FROM affected_revisions)
          AND r.revision=(SELECT max(revision) FROM artifact_revisions WHERE artifact_id=a.artifact_id)
      UNION ALL SELECT d.diary_id,'diary',h.body FROM diaries d JOIN diary_versions h
        ON h.diary_id=d.diary_id AND h.version=d.head_version
        WHERE d.diary_id IN (SELECT v.diary_id FROM diary_versions v WHERE ${affectedDiary})
    ) SELECT h.statement,f.raw_text,f.bigram_text,m.row_id IS NOT NULL AS mapped,
        count(f.rowid) OVER (PARTITION BY h.kind,h.id) AS copies
      FROM heads h LEFT JOIN fts_index f ON f.ref_id=h.id AND f.kind=h.kind
      LEFT JOIN fts_rowids m ON m.kind=h.kind AND m.ref_id=h.id AND m.row_id=f.rowid`, [sourceId])
  return rows.every(row => row.copies === 1 && row.mapped === 1 &&
    row.raw_text === row.statement.slice(0, 2000) && row.bigram_text === bigramText(row.statement))
}

export function cleanEraseProjections(db: Db, sourceId: string): number {
  const revisions = targets(db, sourceId)
  const changes = db.all<{ diary_id: string; version: number }>(diaries, [sourceId])
  const triggers = db.all<{ name: string; sql: string }>(`SELECT name,sql FROM sqlite_master WHERE type='trigger'
    AND name IN ('trg_events_no_update','trg_artifact_revisions_no_update','trg_artifact_evidence_no_update',
      'trg_checkpoint_revisions_no_update') ORDER BY name`)
  if (triggers.length !== 4) throw new Error('E_TRIGGER_MISSING')
  for (const trigger of triggers) db.exec('DROP TRIGGER ' + JSON.stringify(trigger.name))

  for (const row of revisions) {
    const head = db.get<{ revision: number }>('SELECT max(revision) revision FROM artifact_revisions WHERE artifact_id=?', [row.artifact_id])
    if (head?.revision === row.revision) {
      const statement = independentFact(db, sourceId, row)
      rewriteHead(db, row.kind, row.artifact_id, statement ?? '')
    }
  }
  for (const row of changes) {
    if (db.get('SELECT 1 FROM diaries WHERE diary_id=? AND head_version=?', [row.diary_id, row.version])) {
      rewriteHead(db, 'diary', row.diary_id, '')
    }
  }
  for (const [table, where, values] of projectionRules) {
    const assignments = Object.keys(values).map(key => key + '=?').join(',')
    db.run(`${affected} UPDATE ${table} SET ${assignments} WHERE ${where}`, [sourceId, ...Object.values(values)])
  }

  for (const trigger of triggers) {
    db.exec(trigger.sql)
    const restored = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", [trigger.name])
    if (restored?.sql !== trigger.sql) throw new Error('E_TRIGGER_RESTORE_MISMATCH')
  }
  return revisions.length + changes.length
}

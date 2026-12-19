import { type Core, type Db, andMemoryActive, requestExternalSourceDeletion, sha256OfExternalContent } from './store.js'
import { seaSourceVisible } from './sea-visibility.js'
import { verifiedWebImport } from './web-import-source.js'
import { localOwnerIdentity } from './proactive-owner-runtime.js'

const pageSize = 10

function webSources(db: Db, page: unknown) {
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
    throw new Error('ECOSYSTEM_INVALID_PAGE_REQUEST')
  }
  const rows = db.all<{ sourceId: string; at: string }>(
    `SELECT s.source_id AS sourceId, s.captured_at AS at FROM sources s
      JOIN external_sources x ON x.source_id=s.source_id AND x.kind='web'
      WHERE s.platform='web' AND s.kind='web' AND s.origin='external'
        AND s.session_ref='psyche:web-import' AND ${seaSourceVisible('s')}
      ORDER BY s.captured_at DESC, s.source_id LIMIT ? OFFSET ?`, [pageSize + 1, (page - 1) * pageSize])
  const items = rows.slice(0, pageSize).flatMap(row => {
    const preview = verifiedWebImport(db, row.sourceId)
    if (!preview) return []
    return [{ ...row, title: preview.title, url: preview.url, digest: preview.digest }]
  })
  return { items, page, more: rows.length > pageSize }
}

function learningId(sourceId: string, digest: string, statement: string) {
  return 'web-learning-' + sha256OfExternalContent(JSON.stringify([sourceId, digest, statement]))
}

function learnedExcerpts(db: Db, sourceId: string, digest: string) {
  // A later revision may have other evidence and requires the regular memory workflow.
  const rows = db.all<{ artifactId: string; statement: string; opId: string }>(
    `SELECT a.artifact_id AS artifactId, a.op_id AS opId, r.statement
       FROM artifact_evidence e JOIN artifacts a ON a.artifact_id=e.artifact_id
       JOIN artifact_revisions r ON r.artifact_id=a.artifact_id AND r.revision=e.revision
      WHERE e.source_id=? AND a.persona_id='main' AND a.kind='fact' AND r.revision=1
        AND r.state='active' AND a.op_id LIKE 'web-learning-%' AND r.op_id=a.op_id
        AND NOT EXISTS (SELECT 1 FROM artifact_revisions later WHERE later.artifact_id=a.artifact_id AND later.revision>1)
        AND NOT EXISTS (SELECT 1 FROM artifact_evidence other WHERE other.artifact_id=a.artifact_id AND other.source_id<>?)
        ${andMemoryActive('a')} ORDER BY a.created_at DESC, a.artifact_id`, [sourceId, sourceId])
  return rows.filter(row => row.opId === learningId(sourceId, digest, row.statement))
    .map(({ artifactId, statement }) => ({ artifactId, statement }))
}

export async function webLearning(core: Core, body: Record<string, unknown>, current: () => boolean) {
  const db = core.db
  const authorize = () => {
    if (!current() || core.writesFrozen) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
  }
  authorize()
  if (body.operation === 'list') return db.transaction(() => webSources(db, body.page), { deferred: true })
  const { sourceId, digest, operation, artifactId, statement } = body
  if (typeof sourceId !== 'string' || sourceId.length > 180 || typeof digest !== 'string') throw new Error('ECOSYSTEM_INVALID_PAGE_REQUEST')
  const read = () => {
    authorize()
    const source = verifiedWebImport(db, sourceId)
    if (!source || source.kind !== 'web' || source.digest !== digest) throw new Error('ECOSYSTEM_WEB_SOURCE_EXPIRED')
    return source
  }
  if (operation === 'delete' && body.confirmed === true) {
    return db.transaction(() => {
      read()
      const by = localOwnerIdentity().id.replace(/^local-owner:(?:uid:)?/, 'os:')
      return requestExternalSourceDeletion(db, { sourceId, by, reason: 'web-learning' })
    }, { important: true })
  }
  const accepted = () => learnedExcerpts(db, sourceId, digest)
  if (operation === 'learn' && body.confirmed === true && typeof statement === 'string' &&
      statement.trim() === statement && statement.length > 0 && statement.length <= 500) {
    const opId = learningId(sourceId, digest, statement)
    await core.remember({ opId, sourceIds: [sourceId], kind: 'fact', statement, disclosure: 'restricted',
      directExtraction: true, sessionRef: 'psyche:web-learning' }, () => {
      if (!read().text.includes(statement)) throw new Error('ECOSYSTEM_WEB_EXCERPT_INVALID')
    })
    if (!accepted().some(row => row.statement === statement)) throw new Error('ECOSYSTEM_WEB_SOURCE_CONFLICT')
  } else if (operation === 'withdraw' && body.confirmed === true && typeof artifactId === 'string') {
    await core.forget({ artifactId }, () => {
      read()
      if (!accepted().some(row => row.artifactId === artifactId)) throw new Error('ECOSYSTEM_WEB_SOURCE_CONFLICT')
    })
  } else if (operation !== 'preview') throw new Error('ECOSYSTEM_INVALID_PAGE_REQUEST')
  return db.transaction(() => {
    const { title, url, text } = read()
    return { sourceId, digest, title, url, text, accepted: accepted() }
  }, { deferred: true })
}

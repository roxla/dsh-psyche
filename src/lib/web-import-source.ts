import type { Db } from './adapter.js'
import { sha256OfExternalContent } from './store.js'
import { seaSourceVisible } from './sea-visibility.js'

/** A skill can reference a published document by content, never supply a local source ID. */
export function verifiedSkillPage(db: Db, page: { url: string; sha256: string }) {
  const key = 'web:' + sha256OfExternalContent(page.url) + ':' + page.sha256
  const source = db.get<{ id: string }>(`SELECT source_id AS id FROM sources
    WHERE platform='web' AND session_ref='psyche:web-import' AND capture_key=?`, [key])
  const imported = source && verifiedWebImport(db, source.id)
  if (imported?.kind !== 'web' || imported.meta.url !== page.url || imported.digest !== page.sha256) return null
  return { title: imported.title, url: imported.url, digest: imported.digest }
}

export function verifiedWebImport(db: Db, sourceId: string) {
  const source = db.get<{ kind: string; metadata: string; text: string; provenance: string; digest: string; captureKey: string }>(
    `SELECT s.kind, s.metadata, s.text, s.capture_key AS captureKey, x.provenance, x.content_sha256 AS digest
       FROM sources s JOIN external_sources x ON x.source_id = s.source_id
      WHERE s.source_id = ? AND s.origin = 'external' AND s.platform = 'web' AND s.channel = 'web'
        AND s.session_ref = 'psyche:web-import' AND s.quoted_source_refs = '[]'
        AND length(s.text) BETWEEN 1 AND 18000 AND length(s.metadata) <= 8192
        AND ((s.kind = 'web' AND x.kind = 'web') OR (s.kind = 'video' AND x.kind = 'file'))
        AND ${seaSourceVisible('s')}`, [sourceId],
  )
  if (!source) return
  try {
    const meta = JSON.parse(source.metadata) as Record<string, unknown>
    const url = new URL(source.provenance)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
        url.href !== meta.url || url.href.length > 2048 || meta.contentSha256 !== source.digest ||
        source.digest !== sha256OfExternalContent(source.text) ||
        source.captureKey !== `${source.kind}:${sha256OfExternalContent(url.href)}:${source.digest}`) return
    // Render only an inert locator and bounded source preview. Never forward the metadata object.
    url.search = ''
    const title = typeof meta.title === 'string' && !meta.title.includes('://') ? meta.title.trim().slice(0, 120) : ''
    return { title, url: url.href, meta, kind: source.kind, digest: source.digest, text: source.text }
  } catch { return }
}

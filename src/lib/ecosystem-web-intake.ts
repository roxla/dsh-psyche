import { createHash } from 'node:crypto'
import { PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'
import type { Core, WebActivityRun } from 'dsh-psyche-core'
import { validatePublicPageTarget } from 'dsh-psyche-web'
import { dataRecord } from './ecosystem-manifest.js'
import type { EcosystemRuntime } from './ecosystem-runtime.js'
import { localOwnerIdentity } from './proactive-owner-runtime.js'

export async function importEcosystemWebPage(options: {
  runtime: EcosystemRuntime
  core: Core
  id: string
  instanceId: string
  url: unknown
  current?: () => boolean
  validateTarget?: typeof validatePublicPageTarget
  activity?: { signal: AbortSignal; dispatch(url: string): WebActivityRun; authorize(): void }
}): Promise<{ sourceId: string; imported: boolean }> {
  if (typeof options.url !== 'string' || options.url.length > 2048) throw new Error('ECOSYSTEM_INVALID_PAGE_REQUEST')
  const timeout = AbortSignal.timeout(25_000)
  const signal = options.activity ? AbortSignal.any([timeout, options.activity.signal]) : timeout
  const owner = localOwnerIdentity().id.replace(/^local-owner:(?:uid:)?/, 'os:')
  const validateTarget = options.validateTarget ?? validatePublicPageTarget
  const url = await validateTarget(options.url, signal)
  signal.throwIfAborted()
  if (options.current?.() === false) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
  let activity: WebActivityRun | undefined
  const result = await options.runtime.invokePublic(options.id, options.instanceId, PSYCHE_PROTOCOLS.intake, 'read-public-page', { url }, signal,
    () => {
      if (options.current?.() === false) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
      activity = options.activity?.dispatch(url)
    })
  const page = dataRecord(result.output)
  if (typeof page.url !== 'string' || typeof page.title !== 'string' || page.title.length > 200 || typeof page.text !== 'string' ||
      page.text.length === 0 || page.text.length > 18_000 || !['text/plain', 'text/html'].includes(String(page.extraction)) ||
      (page.publishedAt !== null && (typeof page.publishedAt !== 'string' || !Number.isFinite(Date.parse(page.publishedAt))))) {
    throw new Error('ECOSYSTEM_INVALID_PAGE_RESULT')
  }
  const sourceUrl = page.url === url ? url : await validateTarget(page.url, signal)
  if (new URL(url).protocol === 'https:' && new URL(sourceUrl).protocol !== 'https:') {
    throw new Error('ECOSYSTEM_INVALID_PAGE_RESULT')
  }
  const saved = await options.core.importWebSource({
    url: sourceUrl, title: page.title, text: page.text, fetchedAt: new Date().toISOString(), publishedAt: page.publishedAt,
    extraction: page.extraction === 'text/html' ? 'text/html' : 'text/plain', createdBy: owner, provider: result.component,
  }, () => {
    if (options.current?.() === false) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
    result.authorize()
    options.activity?.authorize()
  }, activity)
  return { sourceId: saved.sourceId, imported: saved.imported }
}

export async function importEcosystemSubtitles(options: {
  runtime: EcosystemRuntime
  core: Core
  id: string
  instanceId: string
  url: unknown
  subtitles: unknown
  current?: () => boolean
  validateTarget?: typeof validatePublicPageTarget
}): Promise<{ sourceId: string; imported: boolean; cueCount: number }> {
  if (typeof options.url !== 'string' || options.url.length > 2048 || typeof options.subtitles !== 'string' ||
      options.subtitles.trim() === '' || Buffer.byteLength(options.subtitles, 'utf8') > 12 * 1024) {
    throw new Error('ECOSYSTEM_INVALID_SUBTITLES')
  }
  // The source stores a normalized projection of the exact user-supplied captions.
  const participant = options.runtime.list().find(item => item.id === options.id)
  if (!participant?.builtIn || participant.component !== 'roxla.psyche-web') throw new Error('ECOSYSTEM_PERMISSION_DENIED')
  const signal = AbortSignal.timeout(15_000)
  const validateTarget = options.validateTarget ?? validatePublicPageTarget
  const url = await validateTarget(options.url, signal)
  if (options.current?.() === false) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
  const normalized = await options.runtime.invokePublic(options.id, options.instanceId, PSYCHE_PROTOCOLS.media,
    'normalize-subtitles', { text: options.subtitles }, signal)
  const result = dataRecord(normalized.output)
  const { format, text, cueCount } = result
  if ((format !== 'srt' && format !== 'vtt') || typeof text !== 'string' || !text || text.length > 18_000 ||
      typeof cueCount !== 'number' || !Number.isSafeInteger(cueCount) || cueCount < 1 || cueCount > 500) {
    throw new Error('ECOSYSTEM_INVALID_SUBTITLES')
  }
  const owner = localOwnerIdentity().id.replace(/^local-owner:(?:uid:)?/, 'os:')
  const submittedSubtitleSha256 = createHash('sha256').update(options.subtitles).digest('hex')
  const saved = await options.core.importVideoSubtitles({ url, title: '手动导入字幕', text, format, cueCount,
    fetchedAt: new Date().toISOString(), createdBy: owner, provider: normalized.component, submittedSubtitleSha256 }, () => {
    if (options.current?.() === false) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
    normalized.authorize()
  })
  return { sourceId: saved.sourceId, imported: saved.imported, cueCount }
}

/**
 * dsh-psyche-web —— 浏览能力包（P2/P4 落地）。
 *
 * 边界：只读浏览（网页、视频字幕、页面正文），结果作为 Source 交给 Core；
 * 不自动刷、不点赞不三连、不代发内容。
 * 独立入口见 ./plugin，库使用方可直接创建读取器。
 */
import type { PsycheCore } from 'dsh-psyche-contract'
import { createPublicPageReader, type PublicPage } from './public-page.js'
export { createPublicPageReader, validatePublicPageTarget, type PublicPage } from './public-page.js'
export { createWebParticipant } from './participant.js'
export { normalizeSubtitles, parseSubtitleCues } from './subtitles.js'

export const name = 'roxla-dsh-psyche-web'

export interface WebOptions {
  enabled?: boolean
}

export interface WebCapability {
  read(url: string): Promise<PublicPage>
  close(): Promise<void>
}

export function createWebCapability(_core: PsycheCore, options: WebOptions = {}): WebCapability {
  if (options.enabled === true) return createPublicPageReader()
  return {
    async read(): Promise<PublicPage> { throw new Error('网页导入未启用') },
    async close(): Promise<void> {},
  }
}

export default { name, create: createWebCapability }

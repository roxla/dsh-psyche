import { PSYCHE_PROTOCOLS, type PsycheParticipant } from 'dsh-psyche-contract'
import { createPublicPageReader } from './public-page.js'
import { normalizeSubtitles } from './subtitles.js'

export function createWebParticipant(): PsycheParticipant {
  const protocol = PSYCHE_PROTOCOLS.intake
  const media = PSYCHE_PROTOCOLS.media
  return {
    manifest: {
      $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
      manifestVersion: '0.15',
      id: 'roxla.psyche-web',
      name: '公开网页与字幕',
      version: '0.0.2',
      facets: { host: { entry: 'dist/plugin.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }],
      contributes: { 'x-psyche.capabilities': [
        { ...protocol, id: 'roxla.psyche-web.intake', name: 'intake', spec: { operations: ['read-public-page'] } },
        { ...media, id: 'roxla.psyche-web.media', name: 'media', spec: { operations: ['normalize-subtitles'] } },
      ] },
    },
    activate(context) {
      const web = createPublicPageReader()
      context.addCleanup(() => web.close())
      return {
        async invoke(call) {
          if (call.protocol.apiVersion === media.apiVersion && call.protocol.kind === media.kind &&
              call.operation === 'normalize-subtitles') {
            call.signal.throwIfAborted()
            if (!call.input || typeof call.input !== 'object' || !('text' in call.input) || typeof call.input.text !== 'string') {
              throw new Error('ECOSYSTEM_INVALID_SUBTITLES')
            }
            try { return normalizeSubtitles(call.input.text) } catch { throw new Error('ECOSYSTEM_INVALID_SUBTITLES') }
          }
          if (call.protocol.apiVersion !== protocol.apiVersion || call.protocol.kind !== protocol.kind ||
              call.operation !== 'read-public-page' || !call.input || typeof call.input !== 'object' ||
              !('url' in call.input) || typeof call.input.url !== 'string') throw new Error('ECOSYSTEM_INVALID_PAGE_REQUEST')
          return { ...await web.read(call.input.url, call.signal) }
        },
      }
    },
  }
}

import { PSYCHE_PROTOCOLS, type PsycheEcosystemService, type PsycheParticipant } from 'dsh-psyche-contract'
import { intervalCoverage } from './index.js'

export const name = 'psyche-video'
export const inject = ['psycheEcosystem'] as const

export function createVideoParticipant(): PsycheParticipant {
  const media = PSYCHE_PROTOCOLS.media
  return {
    manifest: {
      $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
      manifestVersion: '0.15',
      id: 'roxla.psyche-video',
      name: '视频时间范围统计',
      version: '0.1.1',
      facets: { host: { entry: 'dist/plugin.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }],
      contributes: { 'x-psyche.capabilities': [
        { ...media, id: 'roxla.psyche-video.media', name: 'media', spec: { operations: ['video-coverage'] } },
      ] },
    },
    activate() {
      return {
        invoke({ signal, protocol, operation, input }) {
          signal.throwIfAborted()
          if (protocol.apiVersion !== media.apiVersion || protocol.kind !== media.kind ||
              operation !== 'video-coverage' || !Array.isArray(input) || input.length > 128) {
            throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
          }
          return intervalCoverage(input)
        },
      }
    },
  }
}

export function apply(ctx: {
  psycheEcosystem: PsycheEcosystemService
  effect(setup: () => () => Promise<void>, label: string): unknown
}): void {
  ctx.effect(() => {
    const registration = ctx.psycheEcosystem.register(createVideoParticipant())
    return () => registration.dispose()
  }, 'psyche-video.participant')
}

export default { name, inject, apply }

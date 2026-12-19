import type { PsycheParticipant, PsycheProtocol } from 'dsh-psyche-contract'
import { QQ_LOCAL_CHANNEL, QqChannelActivation } from './channel-activation.js'

export const QQ_PARTICIPANT_ID = 'roxla.psyche-qq'
export const QQ_CHANNEL = { apiVersion: 'channel.psyche/v1alpha1', kind: 'Channel' } as const
const QQ_SETTINGS = { apiVersion: 'settings.psyche/v1alpha1', kind: 'SettingsContribution' } as const

function sameProtocol(left: PsycheProtocol, right: PsycheProtocol): boolean {
  return left.apiVersion === right.apiVersion && left.kind === right.kind
}

export function createQqParticipant(options: { enabled?: boolean } = {}): PsycheParticipant {
  return {
    manifest: {
      $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
      manifestVersion: '0.15',
      id: QQ_PARTICIPANT_ID,
      name: '心灵 QQ',
      version: '0.0.15',
      facets: { host: { entry: 'dist/plugin.js', apiVersion: 'v1alpha1' } },
      permissions: [
        { name: 'channel.qq', scope: 'qq-runtime' },
        { name: 'settings.write', scope: 'local-config' },
      ],
      contributes: { 'x-psyche.capabilities': [
        { ...QQ_CHANNEL, id: `${QQ_PARTICIPANT_ID}.channel`, name: 'channel', spec: { operations: ['status'] } },
        { ...QQ_SETTINGS, id: `${QQ_PARTICIPANT_ID}.settings`, name: 'settings',
          spec: { operations: ['read', 'write'], fields: [{ key: 'enabled', label: '允许 QQ 连接', type: 'boolean' }] } },
      ] },
    },
    activate(context) {
      let enabled = options.enabled !== false
      const channel = new QqChannelActivation(() => enabled && !context.signal.aborted && context.isActive?.() !== false)
      context.addCleanup(() => channel.release())
      context.setAvailable(QQ_CHANNEL, enabled)
      return {
        [QQ_LOCAL_CHANNEL]: channel,
        async invoke({ operation, protocol, input, signal }) {
          if (signal.aborted) throw new Error('QQ_PARTICIPANT_INACTIVE')
          if (sameProtocol(protocol, QQ_CHANNEL) && operation === 'status') return { enabled, ...channel.status() }
          if (sameProtocol(protocol, QQ_SETTINGS)) {
            if (operation === 'read') return { enabled }
            if (operation === 'write' && input && typeof input === 'object' &&
                'key' in input && input.key === 'enabled' && 'value' in input && typeof input.value === 'boolean') {
              enabled = input.value
              context.setAvailable(QQ_CHANNEL, enabled)
              if (!enabled) await channel.release()
              return { enabled }
            }
          }
          throw new Error('QQ_UNSUPPORTED_OPERATION')
        },
      }
    },
  }
}

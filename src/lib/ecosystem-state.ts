import { PSYCHE_OWNER_ACTIVITY_OPERATIONS, PSYCHE_PROTOCOLS, type PsycheParticipant, type PsycheWireValue } from 'dsh-psyche-contract'
import { protocolKey } from './ecosystem-manifest.js'
import type { webActivityAvailability } from './web-activity.js'

export const CORE_STATE_COMPONENT = 'roxla.psyche-core-state'

export function createCoreStateParticipant(snapshot: () => { initialized: true; writesFrozen: boolean },
  activities?: () => ReturnType<typeof webActivityAvailability>, personaAvailable?: () => boolean): PsycheParticipant {
  const protocol = PSYCHE_PROTOCOLS.state
  const activity = PSYCHE_PROTOCOLS.activity
  const persona = PSYCHE_PROTOCOLS.persona
  return {
    manifest: {
      $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
      manifestVersion: '0.15',
      id: CORE_STATE_COMPONENT,
      name: '心灵运行状态',
      version: activities ? '0.0.4' : personaAvailable ? '0.0.3' : '0.0.1',
      facets: { host: { entry: 'dist/lib/ecosystem-state.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }],
      contributes: { 'x-psyche.capabilities': [
        { ...protocol, id: 'roxla.psyche-core-state.state', name: 'state', spec: { operations: ['snapshot'] } },
        ...(activities ? [{ ...activity, id: 'roxla.psyche-core-state.activity', name: 'activity', spec: { operations: ['availability'] } }] : []),
        ...(personaAvailable ? [{ ...persona, id: 'roxla.psyche-core-state.persona', name: 'persona', spec: { operations: ['availability'] } }] : []),
      ] },
    },
    activate: () => ({
      invoke(call): PsycheWireValue {
        call.signal.throwIfAborted()
        if (activities && protocolKey(call.protocol) === protocolKey(activity) && call.operation === 'availability' && call.input === null) {
          return { ...activities(), ownerManagement: { path: '/api/psyche/ecosystem', operations: PSYCHE_OWNER_ACTIVITY_OPERATIONS } }
        }
        if (personaAvailable && protocolKey(call.protocol) === protocolKey(persona) && call.operation === 'availability' && call.input === null) {
          return { available: personaAvailable(), ownerManaged: true }
        }
        if (protocolKey(call.protocol) !== protocolKey(protocol) || call.operation !== 'snapshot' || call.input !== null) {
          throw new Error('ECOSYSTEM_INVALID_STATE_REQUEST')
        }
        return snapshot()
      },
    }),
  }
}

// Compatibility entry for the host and existing callers. Core owns the storage and worker.
import { groupPartsText, groupRoomPolicies, QqReplyWorker } from 'dsh-psyche-core'
import { QqBridge as ChannelBridge, type QqBridgeConfig, type QqBridgeDeps as ChannelDeps } from 'dsh-psyche-qq'

export * from 'dsh-psyche-qq/business/qq-bridge'

export type QqBridgeDeps = Omit<ChannelDeps, 'groupIntake' | 'createReplyWorker'>

export function provideQqBridgePorts(deps: QqBridgeDeps): ChannelDeps {
  return { ...deps, groupIntake: { policies: groupRoomPolicies, partsText: groupPartsText },
    createReplyWorker: options => new QqReplyWorker(options) }
}

export class QqBridge extends ChannelBridge {
  constructor(config: QqBridgeConfig, deps: QqBridgeDeps) {
    super(config, provideQqBridgePorts(deps))
  }
}

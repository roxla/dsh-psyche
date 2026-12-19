import { QqBridge, type QqBridgeConfig, type QqBridgeDeps } from './business/qq-bridge.js'
export { createQqParticipant, QQ_PARTICIPANT_ID } from './participant.js'
export { QqBridge }
export type { QqBridgeConfig, QqBridgeDeps }
export { readQqChannelActivation, type QqChannelActivation } from './channel-activation.js'

export const name = 'dsh-psyche-qq'

/** The caller supplies the same host and Core ports used by the production participant. */
export function createQqChannel(config: QqBridgeConfig, deps: QqBridgeDeps): QqBridge {
  return new QqBridge(config, deps)
}

export { toIdentityClaim, hasTextBody } from './event.js'
export type { SnowLumaMessageEvent } from './event.js'
export { createQqAdapter } from './adapter.js'
export type { QqAdapter, QqAdapterOptions } from './adapter.js'
export {
  decodeOneBotFrame, hasValidOneBotEndpoint, oneBotAccountId, oneBotEndpointLabel, openOneBotSocket,
  readOneBotLogin, readOneBotSendAcknowledgement, sendOneBotAction, subscribeOneBotSocket,
} from './onebot11.js'
export type { OneBotEndpoint, OneBotReply, OneBotSocket } from './onebot11.js'
export { discoverSnowLumaWs } from './snowluma.js'
export { createQqProvider, resolveQqConnectionProvider, QQ_CONNECTION_PROVIDERS } from './provider.js'
export type { QqConnectionProvider, QqProvider, QqProviderOptions } from './provider.js'
export { sendOneBotOnce } from './onebot-single-send.js'
export { QqOneBotConnection } from './connection.js'
export { QqProviderSwitch, type QqConnectionChoice } from './provider-switch.js'
export { maskQqId } from './account-label.js'

export default { name, create: createQqChannel }

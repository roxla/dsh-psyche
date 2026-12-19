import type { ChatTransportCapabilities } from 'dsh-psyche-contract'

export const QQ_CAPABILITIES = [
  'loginQuery', 'accountBinding', 'onlineStatus', 'receiveHealth', 'rpcHealth',
  'text', 'privateSend', 'groupSend', 'privateIntake', 'groupIntake', 'temporaryPrivateIntake',
  'image', 'voice', 'emoji', 'file', 'mention', 'replyQuote', 'inboundQuote',
  'inboundImage', 'inboundVoice', 'inboundEmoji', 'inboundFile', 'inboundMention',
  'friendList', 'groupList', 'groupMembers', 'sessionHistory',
  'proactive', 'correlatedReceipt', 'nativeReceipt', 'reconnect', 'providerSwitch', 'singleAccount', 'multiAccount',
] as const
export type QqCapability = typeof QQ_CAPABILITIES[number]

export type QqCapabilityEvidence = 'login-rpc' | 'status-rpc' | 'onebot-event' | 'host-intake' | 'send-ack' | 'host-history' | 'voice-transcription' | 'voice-denied'

export interface QqCapabilityObservation {
  readonly at: string
  readonly evidence: QqCapabilityEvidence
  readonly intake?: 'private-session' | 'private-capture' | 'group-capture'
}

export interface QqCapabilityState {
  declared: 'supported' | 'unsupported' | 'unknown'
  effective: 'available' | 'unavailable' | 'unknown'
  observed: boolean
  observation?: QqCapabilityObservation
  verification: 'verified' | 'not-verified' | 'failed'
  reason: 'unsupported' | 'identity-unverified' | 'connection-offline' | 'disabled' | 'group-account-migration' |
    'backend-unverified' | 'voice-denied' | 'policy-blocked' | 'metadata-only' | 'host-unavailable' | 'health-unavailable' | 'access-paused' | null
}

export type QqCapabilities = Record<QqCapability, QqCapabilityState>

export function qqCapabilities(input: {
  identified: boolean
  accessPaused?: boolean
  online: boolean | null
  healthy: boolean | null
  strictLogin: boolean
  correlatedReceipts: boolean
  nativeMessageReceipt: boolean
  automaticReconnect: boolean
  managedProvider: boolean
  historyAvailable: boolean
  legacyQuoting: boolean
  stableInboundQuote: boolean
  groupStorageReady: boolean
  privateIntake: boolean
  voiceInput?: boolean
  privateVoiceOutput?: boolean
  groupIntake: boolean
  observed: ReadonlyMap<QqCapability, QqCapabilityObservation>
}): QqCapabilities {
  const hasIntake = input.privateIntake || (input.groupStorageReady && input.groupIntake)
  const project = (id: QqCapability, declared: QqCapabilityState['declared'],
    disabled: QqCapabilityState['reason'] = null, local = false): QqCapabilityState => {
    const observation = input.observed.get(id)
    const state = { declared, observed: observation !== undefined, ...(observation ? { observation } : {}), verification: 'not-verified' } as const
    if (input.accessPaused && !local && !['loginQuery', 'accountBinding', 'onlineStatus', 'receiveHealth', 'rpcHealth'].includes(id) &&
        declared !== 'unsupported' && (!disabled || disabled === 'disabled')) {
      return { ...state, effective: 'unavailable', reason: 'access-paused' }
    }
    if (disabled) return { ...state, effective: 'unavailable', reason: disabled }
    if (declared === 'unsupported') return { ...state, effective: 'unavailable', reason: 'unsupported' }
    if (!local && input.online === false) return { ...state, effective: 'unavailable', reason: 'connection-offline' }
    if (!local && !input.identified) return { ...state, effective: 'unknown', reason: 'identity-unverified' }
    if (declared === 'unknown' && !state.observed) return { ...state, effective: 'unknown', reason: 'backend-unverified' }
    return { ...state, effective: 'available', reason: null }
  }
  return {
    loginQuery: project('loginQuery', input.strictLogin ? 'supported' : 'unsupported'),
    accountBinding: project('accountBinding', 'supported'),
    onlineStatus: project('onlineStatus', input.online === null ? 'unknown' : 'supported'),
    receiveHealth: project('receiveHealth', input.healthy === null ? 'unknown' : 'supported',
      input.healthy === false ? 'health-unavailable' : null),
    rpcHealth: project('rpcHealth', 'unknown'),
    text: project('text', 'supported'),
    privateSend: project('privateSend', 'supported'),
    groupSend: project('groupSend', 'supported'),
    temporaryPrivateIntake: project('temporaryPrivateIntake', 'unsupported', 'policy-blocked'),
    image: project('image', 'unsupported'),
    voice: project('voice', input.privateVoiceOutput ? 'unknown' : 'unsupported',
      input.observed.get('voice')?.evidence === 'voice-denied' ? 'voice-denied' : null),
    emoji: project('emoji', 'unsupported'),
    file: project('file', 'unsupported'),
    mention: project('mention', 'unsupported'),
    inboundImage: project('inboundImage', 'unsupported', 'metadata-only'),
    inboundVoice: input.voiceInput && input.observed.get('inboundVoice')?.evidence === 'voice-transcription'
      ? project('inboundVoice', 'unknown')
      : project('inboundVoice', input.voiceInput ? 'unknown' : 'unsupported', 'metadata-only'),
    inboundEmoji: project('inboundEmoji', 'unsupported', 'metadata-only'),
    inboundFile: project('inboundFile', 'unsupported', 'metadata-only'),
    inboundMention: project('inboundMention', 'supported', hasIntake ? null : 'disabled'),
    replyQuote: project('replyQuote', input.legacyQuoting ? 'supported' : 'unknown'),
    inboundQuote: project('inboundQuote', input.stableInboundQuote ? 'supported' : 'unknown',
      hasIntake ? null : 'disabled'),
    proactive: project('proactive', 'supported'),
    friendList: project('friendList', 'unsupported'),
    groupList: project('groupList', 'unsupported'),
    groupMembers: project('groupMembers', 'unsupported'),
    sessionHistory: project('sessionHistory', 'supported', input.historyAvailable ? null : 'host-unavailable'),
    correlatedReceipt: project('correlatedReceipt', input.correlatedReceipts ? 'supported' : 'unknown'),
    nativeReceipt: project('nativeReceipt', input.nativeMessageReceipt ? 'unknown' : 'unsupported'),
    reconnect: project('reconnect', 'supported', input.automaticReconnect ? null : 'disabled', true),
    providerSwitch: project('providerSwitch', 'supported', input.managedProvider ? null : 'disabled', true),
    singleAccount: project('singleAccount', 'supported', null, true),
    multiAccount: project('multiAccount', 'unsupported'),
    privateIntake: project('privateIntake', 'supported', input.privateIntake ? null : 'disabled'),
    groupIntake: project('groupIntake', 'supported', !input.groupStorageReady ? 'group-account-migration' : input.groupIntake ? null : 'disabled'),
  }
}

export function transportCapabilities(matrix: QqCapabilities): ChatTransportCapabilities {
  return {
    text: matrix.text.effective === 'available',
    image: matrix.image.effective === 'available',
    replyQuote: matrix.replyQuote.effective === 'available',
    proactive: matrix.proactive.effective === 'available',
  }
}

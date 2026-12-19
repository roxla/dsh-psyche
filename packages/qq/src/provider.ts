import { hasValidOneBotEndpoint, oneBotAccountId, type OneBotEndpoint } from './onebot11.js'
import { discoverSnowLumaWs } from './snowluma.js'

export const QQ_CONNECTION_PROVIDERS = ['snowluma', 'onebot11', 'napcat', 'waylay'] as const
export type QqConnectionProvider = typeof QQ_CONNECTION_PROVIDERS[number]

export function resolveQqConnectionProvider(setting?: string): QqConnectionProvider | null {
  const id = setting?.trim() || 'snowluma'
  return QQ_CONNECTION_PROVIDERS.find((provider) => id === provider) ?? null
}

export interface QqProviderOptions extends OneBotEndpoint {
  id: QqConnectionProvider
  expectedAccountId?: string
  snowlumaHome?: string
}

export interface QqProvider {
  id: QqConnectionProvider
  expectedAccountId: string | null
  requiresLoginRpc: boolean
  verifySourceIdentity(versionInfo: Readonly<Record<string, unknown>>): boolean
  nativeMessageReceipt: boolean
  readMessageId(event: Readonly<Record<string, unknown>>): string | null
  readQuotedMessageId(data: Readonly<Record<string, unknown>>): string | null
  resolveEndpoint(): OneBotEndpoint | null
}

function readStableWaylayId(value: unknown): string | null {
  return typeof value === 'string' && /^[1-9][0-9]{0,25}$/.test(value) ? value : null
}

function readOneBotMessageId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_:-]{1,100}$/.test(value) ? value
    : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null
}

/** All profiles use the same OneBot wire protocol. The SnowLuma profile owns discovery. */
export function createQqProvider(
  options: QqProviderOptions,
  discover: typeof discoverSnowLumaWs = discoverSnowLumaWs,
): QqProvider {
  const expected = options.expectedAccountId?.trim() ?? ''
  const expectedAccountId = oneBotAccountId(expected)
  const requiresLoginRpc = options.id !== 'snowluma'
  return {
    id: options.id,
    expectedAccountId,
    requiresLoginRpc,
    nativeMessageReceipt: options.id !== 'waylay',
    verifySourceIdentity(data) {
      const backend = typeof data.app_name === 'string' ? data.app_name.toLowerCase() : ''
      if (options.id === 'waylay') {
        return backend === 'waylay' && data.app_version === '0.5.1' && data.psyche_source_id_version === 2
      }
      // These detected products require source guarantees beyond the vanilla profile.
      return backend !== '' && backend !== 'arklink' && backend !== 'waylay'
    },
    readMessageId(event) {
      if (options.id === 'waylay') {
        // Upstream's local short ID can be reused after restart. Use the original kernel ID only.
        return readStableWaylayId(event.psyche_source_id)
      }
      return readOneBotMessageId(event.message_id)
    },
    readQuotedMessageId(data) {
      return options.id === 'waylay' ? readStableWaylayId(data.psyche_source_id) : readOneBotMessageId(data.id)
    },
    resolveEndpoint() {
      if (!(QQ_CONNECTION_PROVIDERS as readonly string[]).includes(options.id)) return null
      if ((requiresLoginRpc || expected !== '') && expectedAccountId === null) return null
      let { wsUrl, token } = options
      if (options.id === 'snowluma' && options.snowlumaHome && (wsUrl === '' || token === '')) {
        const local = discover(options.snowlumaHome, expectedAccountId, wsUrl)
        if (local && (!wsUrl || (URL.canParse(wsUrl) && URL.canParse(local.wsUrl) &&
            new URL(wsUrl).href === new URL(local.wsUrl).href))) {
          wsUrl ||= local.wsUrl
          token ||= local.token
        }
      }
      const endpoint = { wsUrl, token }
      if (requiresLoginRpc) return hasValidOneBotEndpoint(endpoint) ? endpoint : null
      return wsUrl === '' ? null : endpoint
    },
  }
}

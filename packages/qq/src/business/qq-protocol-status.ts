import type { QqCapabilities } from './qq-capabilities.js'

export interface QqProtocolStatus {
  profile: 'snowluma-compat' | 'onebot11' | 'napcat' | 'waylay'
  accountVerification: 'legacy' | 'waiting' | 'checking' | 'verified' | 'failed'
  failure: 'endpoint-invalid' | 'login-timeout' | 'login-request-failed' | 'login-account-mismatch' |
    'account-offline' | 'status-unavailable' | 'source-identity-unavailable' | null
  backend?: { name: string | null; version: string | null }
  receiptMode: 'echo-required' | 'legacy-single' | 'legacy-isolated'
  pendingSends: number
  access?: { state: 'ready' | 'read-failed' | 'commit-failed' | 'pending'; pending: number }
  capabilities?: QqCapabilities
  scope?: { activation: string; account: string | null; connectionGeneration: number; accountGeneration: number }
}

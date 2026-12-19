import { CODE, PsycheError, type AgentLike, type Core, type RecallScope, type RuntimeInput } from 'dsh-psyche-core'
import type { QqBridge, QqBridgeTarget } from './qq-bridge.js'
import { isQqSessionId } from './qq-tool-scope.js'
import { selectAuthorizedRememberEvidence } from './qq-remember-evidence.js'

export type MemoryAccess = {
  readonly scope: RecallScope
  readonly isCurrent: () => boolean
} & ({ readonly kind: 'personal' } | {
  readonly kind: 'qq'
  readonly accountId: string
  readonly messageId: string | null
})

export interface GroupMemoryTurn {
  readonly identity: object
  readonly accountId: string
}

export function memoryAccessDenied(): PsycheError {
  return new PsycheError(CODE.validation, '当前会话没有可用的记忆访问授权')
}

export function createMemoryAccessResolver(options: {
  read(agent: AgentLike): RuntimeInput | null
  bridge(): Pick<QqBridge, 'memoryTurn'> | null
  active?(): boolean
  enabled(): boolean
  groupTurn?(agent: AgentLike, target: Extract<QqBridgeTarget, { kind: 'group' }>): GroupMemoryTurn | null
}): (exec: unknown) => MemoryAccess | null {
  return (exec) => {
    const { agent, signal } = (exec ?? {}) as { agent?: AgentLike; signal?: AbortSignal }
    if (!agent || signal?.aborted || options.active?.() === false || (agent.id && agent.session?.id && agent.id !== agent.session.id)) return null
    const input = options.read(agent)
    if (input === null || input.sessionId !== (agent.id || agent.session?.id)) return null
    const current = () => !signal?.aborted && options.active?.() !== false && options.read(agent) === input
    const platform = input.platform.toLowerCase()
    if (platform === 'desktop' || platform === 'web' || platform === 'system' || platform === 'dsh') {
      if (isQqSessionId(input.sessionId)) return null
      return { kind: 'personal', isCurrent: current, scope: { surface: 'personal', platform, channel: platform, contactId: input.contactId } }
    }
    if (platform !== 'qq' || input.trustedSource !== 'channel-adapter' || !options.enabled()) return null
    const bridge = options.bridge()
    if (bridge === null) return null
    const common = { platform, channel: platform, sessionRef: input.sessionId }
    if (input.groupId) {
      const target = { kind: 'group' as const, groupId: input.groupId }
      const turn = options.groupTurn?.(agent, target)
      if (turn == null) return null
      return {
        kind: 'qq', accountId: turn.accountId, messageId: null,
        scope: { ...common, qqAccountId: turn.accountId, surface: 'group', groupId: input.groupId },
        isCurrent: () => current() && options.enabled() && options.bridge() === bridge &&
          options.groupTurn?.(agent, target)?.identity === turn.identity,
      }
    }
    if (!input.stableUserId || !input.contactId) return null
    const target = { kind: 'private' as const, userId: input.stableUserId }
    const turn = bridge.memoryTurn(input.sessionId, target)
    if (turn === null) return null
    return {
      kind: 'qq', accountId: turn.admission.access.accountId, messageId: turn.messageId,
      scope: { ...common, qqAccountId: turn.admission.access.accountId, surface: 'private', contactId: input.contactId },
      isCurrent: () => current() && options.enabled() && options.bridge() === bridge &&
        bridge.memoryTurn(input.sessionId, target)?.admission === turn.admission,
    }
  }
}

export function createQqRememberEvidence(readCore: () => Core | null) {
  return (access: Extract<MemoryAccess, { kind: 'qq' }>, explicit: readonly string[]) => {
    const core = readCore()
    if (core === null || !access.isCurrent()) return null
    return selectAuthorizedRememberEvidence(core.db, access.scope, access.messageId, explicit)
  }
}

export function createMemoryToolCore(readCore: () => Core | null): Pick<Core, 'recall' | 'fetch' | 'remember'> {
  const ready = () => {
    const core = readCore()
    if (core === null) throw new PsycheError(CODE.state, '心灵记忆库还没准备好')
    return core
  }
  return {
    recall: (args, scope) => ready().recall(args, scope),
    fetch: (ids, budget, scope) => ready().fetch(ids, budget, scope),
    remember: (args, authorize) => ready().remember(args, authorize),
  }
}

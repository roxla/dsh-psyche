import type { PsycheEcosystemService } from 'dsh-psyche-contract'
import { createQqParticipant } from './participant.js'

export const name = 'psyche-qq'
export const inject = ['psycheEcosystem'] as const

interface QqPluginContext {
  psycheEcosystem: PsycheEcosystemService
  effect(setup: () => () => Promise<void>, label?: string): unknown
  logger?: { warn?(message: string): void }
}

export function apply(ctx: QqPluginContext, config: { enabled?: boolean } = {}): void {
  ctx.effect(() => {
    const registration = ctx.psycheEcosystem.register(createQqParticipant({ enabled: config.enabled }))
    return () => registration.dispose()
  }, 'psyche-qq.participant')
}

export default { name, inject, apply }

import type { PsycheEcosystemService } from 'dsh-psyche-contract'
import { createWebParticipant } from './participant.js'

export const name = 'psyche-web'
export const inject = ['psycheEcosystem'] as const

interface WebPluginContext {
  psycheEcosystem: PsycheEcosystemService
  effect(setup: () => () => Promise<void>, label?: string): unknown
}

export function apply(ctx: WebPluginContext): void {
  ctx.effect(() => {
    const registration = ctx.psycheEcosystem.register(createWebParticipant())
    return () => registration.dispose()
  }, 'psyche-web.participant')
}

export default { name, inject, apply }

import { defineParticipant, PSYCHE_PROTOCOLS } from 'dsh-psyche-sdk'

export const name = 'example.psyche-channel'
export const inject = ['psycheEcosystem']

export function participant() {
  return defineParticipant({
    id: name, name: '本地公告栏', version: '1.0.0', entry: 'channel.mjs',
    channelPreview: true,
    operations: { channel: ['status', 'recent'], settings: ['read', 'write'] },
    fields: [{ key: 'enabled', label: '显示公告', type: 'boolean', persistent: true, defaultValue: false }],
    activate(context) {
      let enabled = context.initialSettings?.enabled === true
      let revision = 0
      const messages = []
      const identity = () => ({ account: 'local-board', generation: context.instanceId + '.' + revision })
      context.setAvailable(PSYCHE_PROTOCOLS.channel, enabled)
      return {
        channel: {
          status: () => ({ online: enabled, ...identity() }),
          recent({ input }) {
            const { account, generation } = identity()
            if (!enabled || input?.account !== account || input.generation !== generation || input.limit !== 5) {
              throw new Error('CHANNEL_CHANGED')
            }
            return { account, generation, messages: [...messages] }
          },
        },
        settings: {
          read: () => ({ enabled }),
          write(call) {
            if (call.input?.key !== 'enabled' || typeof call.input.value !== 'boolean') throw new Error('INVALID_FIELD')
            call.signal.throwIfAborted()
            call.saveSetting?.()
            if (enabled !== call.input.value) {
              revision++
              messages.length = 0
              enabled = call.input.value
              if (enabled) messages.push({ ...identity(), id: 'enabled', sender: 'board', at: Date.now(), text: '公告栏已启用' })
            }
            context.setAvailable(PSYCHE_PROTOCOLS.channel, enabled)
            return null
          },
        },
      }
    },
  })
}

export function apply(ctx) {
  ctx.effect(() => {
    const registration = ctx.psycheEcosystem.register(participant())
    return () => registration.dispose()
  }, name)
}

export default { name, inject, apply }

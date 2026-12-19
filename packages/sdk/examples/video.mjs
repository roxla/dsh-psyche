import { defineParticipant } from 'dsh-psyche-sdk'

export function videoParticipant(readDuration) {
  return defineParticipant({
    id: 'example.video', name: '媒体时长', version: '1.0.0', entry: 'video.mjs',
    operations: { media: ['duration'] },
    activate(context) {
      return { media: {
        async duration({ input, signal }) {
          if (typeof input?.id !== 'string' || !/^[a-z0-9-]{1,48}$/.test(input.id)) throw new Error('INVALID_ID')
          const durationMs = await readDuration(input.id, signal, context.instanceId)
          signal.throwIfAborted()
          if (!Number.isSafeInteger(durationMs) || durationMs < 0) throw new Error('INVALID_DURATION')
          return { durationMs }
        },
      } }
    },
  })
}

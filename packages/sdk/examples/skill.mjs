import { defineParticipant } from 'dsh-psyche-sdk'

export const name = 'example.psyche-unique-lines'
export const inject = ['psycheEcosystem']

export function participant() {
  return defineParticipant({
    id: name, name: '去除重复条目', version: '1.0.0', entry: 'skill.mjs',
    operations: { skill: ['run'] },
    skill: {
      purpose: '按原顺序去除重复条目，支持逗号和换行分隔。',
      risk: '空条目和首尾空格会被移除，含逗号的内容会被拆开。',
      evidence: 'SDK examples/skill.mjs 与 check.mjs 中的顺序和去重样例',
      sample: '梨,苹果,梨', expected: '梨、苹果',
    },
    activate() {
      return {
        skill: {
          run({ input, signal }) {
            signal.throwIfAborted()
            if (typeof input !== 'string') throw new TypeError('INVALID_INPUT')
            const items = input.split(/[,，\r\n]/u).map(item => item.trim()).filter(Boolean)
            return [...new Set(items)].join('、')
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

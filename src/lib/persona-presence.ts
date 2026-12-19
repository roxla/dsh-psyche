import type { PsychePersonaPresence } from 'dsh-psyche-contract'
import { projectMoodTone } from 'dsh-psyche-core'

export function personaPresence(readMood: (() => Record<string, number> | null) | null, webRequestRunning: boolean): PsychePersonaPresence {
  let mood: PsychePersonaPresence['mood'] = null
  try {
    const values = readMood?.()
    if (values) {
      const projection = projectMoodTone(values)
      if (projection.neutral) mood = 'steady'
      else if (['轻快', '雀跃', '兴奋', '好奇', '得意'].includes(projection.tone)) mood = 'bright'
      else if (['沉默', '低缓', '低沉', '省电', '平淡', '懒散'].includes(projection.tone)) mood = 'quiet'
      else mood = 'expressive'
    }
  } catch { /* A failed Mood read leaves the indicator unset. */ }
  return { mood, activity: webRequestRunning ? 'web-activity' : 'idle' }
}

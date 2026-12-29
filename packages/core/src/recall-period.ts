import type { Db } from './adapter.js'
import { searchConstrainedFts, type FtsHit, type FtsSearchOptions } from './fts.js'

// Only fixed-length day/week intervals. Calendar dates, retention durations
// and multiple operations per interval cannot be inferred from one another.
const INTERVAL = /按双周|每(?:隔)?([1-9]\d?|[一二三四五六七八九两]|[一二三四五六七八九]?十[一二三四五六七八九]?)?(日|天|周|个?星期)/u
const DIGITS = '零一二三四五六七八九'

function count(value = '一'): number {
  if (/^\d+$/u.test(value)) return Number(value)
  if (value === '两') return 2
  if (!value.includes('十')) return DIGITS.indexOf(value)
  const [tens, ones] = value.split('十')
  return DIGITS.indexOf(tens || '一') * 10 + DIGITS.indexOf(ones || '零')
}

// A plan must account for the entire clause. Do not drop an entity prefix,
// a condition, a second frequency, a negation or a completion assertion.
function backupPlan(text: string) {
  if (text.length > 100 || text.includes('#')) return
  const interval = INTERVAL.exec(text)
  if (!interval) return
  const plan = text.replace(interval[0], '#')
  // Parse the two orders of a verb and its object as well as nominal plans.
  // Keep the entire object name so a prefix cannot turn a test DB into a live one.
  const match = /^#给(.+?)(?:做|制作|生成)(?:[一1][次份])?备份$/u.exec(plan)
    ?? /^#备份(?:[一1]次)?(.+?)$/u.exec(plan)
    ?? /^(.+?)#(?:进行(?:[一1]次)?)?备份(?:[一1]次)?$/u.exec(plan)
    ?? /^(.+?)(?:备份|副本)#(?:生成|制作|保存|保留|留存)?(?:[一1](?:份|次))?$/u.exec(plan)
    ?? /^#(?:保留|留存|留|生成|制作|保存|做)?(?:[一1](?:份|次))?(.+?)(?:备份|副本)$/u.exec(plan)
  if (!match) return
  const target = match[1]
  if (!/^[\p{Script=Han}A-Za-z0-9_-]{2,32}$/u.test(target) ||
      /不|禁止|取消|清理|每|仅|只|删除|保留|[一二三四五六七八九十两\d][次份]/u.test(target)) return
  const subject = target === '库底' && text.includes('库底副本') ? '数据库' : target
  const unit = interval[2] === '日' || interval[2] === '天' ? 1 : 7
  const days = interval[0] === '按双周' ? 14 : count(interval[1]) * unit
  return { subject, days }
}

export function periodicBackupHits(db: Db, query: string, options: FtsSearchOptions & { limit: number }): FtsHit[] | undefined {
  if (query.length > 100 || !/(?:备份|副本)/u.test(query)) return
  const topic = query.replace(/(?:,?这?(?:和|跟|与)(?:之前|原来|原|先前)的?(?:安排|计划|约定)(?:一致|相同|一样))?吗?[?。]$/u, '')
  const asked = backupPlan(topic)
  if (!asked) return
  const matches: FtsHit[] = []
  const anchors = [asked.subject + ' 备份', asked.subject + ' 副本']
  if (asked.subject === '数据库') anchors.push('库底 副本')
  for (const terms of anchors) {
    const hits = searchConstrainedFts(db, terms, options, raw => {
      const plan = backupPlan(raw.normalize('NFKC').trim().replace(/。$/u, ''))
      return plan?.days === asked.days && plan.subject === asked.subject
    })
    for (const hit of hits) {
      matches.push(hit)
      if (matches.length >= options.limit) return matches
    }
  }
  return matches
}

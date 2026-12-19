import type { Db } from './adapter.js'

// A long-term rule must be an entire, unquoted request, not a substring of a
// task, a conditional preference, or a quote. Only a fixed direction is rendered.
export const expressionDirections = {
  address: '减少重复称呼，保留原有身份和关系。',
  natural: '自然回应，少套话、机械复述和例行追问，保留独立判断。',
  ending: '可以自然结束，必要的澄清和授权仍要问。',
  structure: '闲聊时用自然短句，减少机械分点。技术任务保留必要步骤和条件。',
  apology: '减少例行道歉，有错时直接说明并纠正。',
} as const

export type ExpressionDirection = keyof typeof expressionDirections

export function stableExpression(statement: string): ExpressionDirection | null {
  if (statement.length > 80) return null
  const match = /^(?:以后|今后|往后|从现在起|平时)[，, ]?(?:请你|请|你)?([^，,。！？!?；;\r\n]+)[。！!]?$/u.exec(statement.trim())
  if (!match) return null
  return expressionRequest(match[1])
}

export function expressionRequest(request: string): ExpressionDirection | null {
  if (/^(?:别|不要|不用)(?:老是|总是|每次都|动不动就|一直)(?:道歉|说对不起|说抱歉)(?:了)?$/u.test(request)) return 'apology'
  if (/^(?:别|不要|不用)(?:老是|总是|每次都|动不动就|一直)(?:分点|列清单|列提纲|分条|分点回答|分条回答|套用三段式)(?:了)?$/u.test(request)) return 'structure'
  if (/^(?:别|不要|不用)(?:老是|总是|每次都|一直)?(?:复述|重复)(?:我的问题|我说的话|我的话)(?:了)?$/u.test(request)) return 'natural'
  if (/^(?:(?:别|不要|不用)(?:老是|总是|每句(?:话)?都|每次都|一直)|少)(?:叫我|喊我|叫|喊)(?:主人|我的名字|我的昵称|名字|昵称)(?:了)?$/u.test(request)) return 'address'
  if (/^(?:别|不要|不用)(?:说话)?(?:这么|那么|太|老是|总是)?(?:像客服|官方|模板化|说套话|重复我说的话)(?:了|一样)?$/u.test(request)) return 'natural'
  if (/^(?:别|不要|不用)(?:老是|总是|每句(?:话)?都|每次都|每条都|结尾都)?(?:追问|反问|问要不要继续|问我还需要什么)(?:了)?$/u.test(request)) return 'ending'
  return null
}

// Require the actual host event and original statement for every source,
// in addition to the normal live evidence / disclosure checks.
export function desktopExpressionSources(db: Db, ids: string[], statement: string): boolean {
  if (!ids.length || ids.length > 32) return false
  return ids.every(id => {
    const row = db.get<{ metadata: string; capture_key: string; session_ref: string }>(
      `SELECT metadata, capture_key, session_ref FROM sources WHERE source_id=? AND persona_id='main'
         AND origin='user' AND platform='dsh-session' AND channel='desktop' AND kind='message'
         AND room_id IS NULL AND text=? AND quoted_source_refs='[]'
         AND NOT EXISTS (SELECT 1 FROM external_sources e WHERE e.source_id=sources.source_id)`, [id, statement])
    if (!row?.session_ref || !row.capture_key || /^qq-(?:private|group)-/u.test(row.session_ref)) return false
    try {
      const dsh = JSON.parse(row.metadata)?.dsh
      return dsh?.role === 'user' && dsh.sessionId === row.session_ref && Number.isSafeInteger(dsh.seq) &&
        dsh.seq > 0 && String(dsh.seq) === row.capture_key
    } catch { return false }
  })
}

// QQ 会话里「记一下」时，替结论挑一条当前通道的入站来源。
//
// 为什么需要它：模型在 QQ 私聊/群里说「记一下」时并不知道来源 id，写出来的结论只挂自身陈述，
// `visibilityConditions`（packages/core/src/fts.ts）按**证据来源**判可见域——
// desktop/web/system → personal、private → contact:<sender>、group → room:<room>。
// 于是结论落在 personal/unknown，事后同一个私聊的 `psyche_recall` 一律 abstain
// （真机 transcript tool/result #274/#280/#288，三次都是「没有找到可用的记忆」）。
//
// 这里的挑选规则只有一条底线：**只认当前会话自己的来源**。
// - 私聊：`session_ref = 当前会话` 且 `channel='private'` 且 `sender_contact_id = 当前联系人`；
// - 群聊：`session_ref = 当前会话` 且 `channel='group'` 且房间的 `external_room_id = 当前群`。
// `session_ref` 本身带账号（`qq-group-<账号>-<群号>` / `qq-private-<账号>-<联系人>`），
// 所以「同一台机器上两个登录账号进了同一个群」不会互相取到对方的来源——
// 少了这个条件，「取最近一条」就会跨账号串证据。
//
// 取不到（没有入站来源、没有绑定、群/联系人对不上）一律返回 null：宁可不补，也不猜。

import { sourceSessionCondition, type Db, type FtsScope, type SqlParam } from 'dsh-psyche-core'

/** 这是一次来源挑选要用到的可信作用域；全部来自 RuntimeInputStore 的绑定，模型参数进不来。 */
export interface RememberEvidenceScope {
  /** 当前 Agent 的会话 id，就是 QQ 会话的 `session_ref`（`qq-private-*` / `qq-group-*`）。 */
  sessionId: string
  /** 群聊时的群号（外部群号，不是内部 room_id 明文）。 */
  groupId?: string | null
  /** 私聊时的联系人（解析后的 contact_id）。 */
  contactId?: string | null
}

/** 挑中的来源：`sourceIds` 交给 `core.remember`，群的 `roomId` 一并带上。 */
export interface RememberEvidence {
  sourceIds: string[]
  roomId?: string | null
}

interface SourceRow {
  source_id: string
  room_id: string | null
}

/** 只读结构：adapter 的 db 与测试用的同一套 `get`，避免把整个 Db 类型拖进来。 */
interface Queryable {
  get<T>(sql: string, params?: readonly (string | number | null)[]): T | undefined
}

/** Caller holds a current turn proof. Explicit ids must all match the same audience. */
export function selectAuthorizedRememberEvidence(
  db: Pick<Db, 'get'>,
  scope: FtsScope,
  messageId: string | null,
  explicit: readonly string[],
): RememberEvidence | null {
  const group = scope.surface === 'group'
  const objectId = group ? scope.groupId : scope.contactId
  if (!objectId || !scope.qqAccountId || explicit.length > 32) return null
  if (explicit.length === 0 && (!messageId || group)) return null
  const { sql, params } = sourceSessionCondition('s', scope)
  const audience = group
    ? `r.platform = 'qq' AND r.channel = 'group' AND r.external_room_id = ?`
    : 's.sender_contact_id = ?'
  const select = (predicate: string, values: SqlParam[]): SourceRow | undefined => db.get<SourceRow>(
    `SELECT s.source_id, s.room_id
       FROM sources s LEFT JOIN rooms r ON r.room_id = s.room_id
      WHERE s.persona_id = 'main' AND s.channel = ? AND s.origin = 'user' AND s.kind = 'message'
        AND ${audience} AND ${sql} AND ${predicate}
        AND NOT EXISTS (
          SELECT 1 FROM artifact_evidence e JOIN artifact_revisions head ON head.artifact_id = e.artifact_id
           WHERE e.source_id = s.source_id AND head.disclosure <> 'public'
             AND head.revision = (SELECT MAX(x.revision) FROM artifact_revisions x WHERE x.artifact_id = e.artifact_id)
        )`,
    [group ? 'group' : 'private', objectId, ...params, ...values],
  )
  const rows = explicit.length === 0
    ? [select('s.message_id = ? AND s.session_ref = ?', [messageId, scope.sessionRef ?? null])]
    : explicit.map((id) => select('s.source_id = ?', [id]))
  const sources = rows.filter((row) => row !== undefined)
  if (sources.length !== rows.length) return null
  return { sourceIds: sources.map((row) => row.source_id), roomId: sources[0]?.room_id ?? null }
}

/**
 * 挑一条当前通道的入站来源。
 *
 * @param db 只读查询口（真实实现是 adapter 的 `db`）
 * @param scope 来自 RuntimeInputStore 绑定的可信作用域
 * @returns 命中则 `{sourceIds, roomId}`；scope 不完整、对不上或查询失败一律 `null`
 */
export function selectRememberEvidenceSource(db: Queryable, scope: RememberEvidenceScope): RememberEvidence | null {
  const sessionId = typeof scope.sessionId === 'string' ? scope.sessionId.trim() : ''
  if (sessionId.length === 0) return null
  try {
    const groupId = typeof scope.groupId === 'string' ? scope.groupId.trim() : ''
    if (groupId.length > 0) {
      const row = db.get<SourceRow>(
        `SELECT s.source_id AS source_id, s.room_id AS room_id
           FROM sources s
           JOIN rooms r ON r.room_id = s.room_id
          WHERE s.session_ref = ? AND s.channel = 'group'
            AND r.platform = 'qq' AND r.channel = 'group' AND r.external_room_id = ?
          ORDER BY s.rowid DESC
          LIMIT 1`,
        [sessionId, groupId],
      )
      if (row === undefined) return null
      return { sourceIds: [row.source_id], roomId: row.room_id }
    }
    const contactId = typeof scope.contactId === 'string' ? scope.contactId.trim() : ''
    if (contactId.length === 0) return null
    const row = db.get<SourceRow>(
      `SELECT s.source_id AS source_id, s.room_id AS room_id
         FROM sources s
        WHERE s.session_ref = ? AND s.channel = 'private' AND s.sender_contact_id = ?
        ORDER BY s.rowid DESC
        LIMIT 1`,
      [sessionId, contactId],
    )
    if (row === undefined) return null
    return { sourceIds: [row.source_id], roomId: null }
  } catch {
    return null
  }
}

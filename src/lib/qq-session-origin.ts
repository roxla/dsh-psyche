/**
 * QQ-UI-2e BL-04 / BL-07-C（GPT 第 128/129/137/138/139 轮）：QQ 群模拟会话来历登记表。
 *
 * 背景：群证明能力会用宿主会话为群成员开会话并写消息，这些内容落在宿主会话日志里。
 * GHOST 补采与 Recovery Scanner 扫的是 DSH 会话，一旦某个部署把 QQ 群会话放进
 * capture.allowSessions，黑名单对象在群证明路径里产生的消息就会绕过 QQ 入站的两道闸门。
 *
 * 裁定要求：**必须先登记、后创建会话；登记失败直接拒绝创建，不接受降级放行**。
 * 归属由「谁创建谁登记」保证，不按 sessionRef 前缀或工作区名推测。
 *
 * 第 139 轮（GPT）：**不得根据会话 id 前缀建立可信身份**。聊天类型与所属群号
 * 必须由创建方（GroupHostTurns，查 rooms.external_room_id）传进来；前缀只在补挂
 * 侧做一致性校验，不能当成身份来源。旧格式行因此没有 kind/groupId（读出来是
 * null），保留 QQ 来源排除资格但**不具备群权限核验资格**——宁可拒绝补挂也不猜。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const QQ_GROUP_SESSIONS_FILE = 'qq-group-sessions.txt'

/** QQ 群会话 id 的固定前缀。只用于一致性校验与分类，不用来证明归属。 */
export const QQ_GROUP_SESSION_PREFIX = 'qq-group-'

export function qqGroupSessionsPath(stateDir: string): string {
  return join(stateDir, QQ_GROUP_SESSIONS_FILE)
}

/** 聊天类型。登记表将来若也要记私聊会话，字段不用再改结构。 */
export type QqSessionKind = 'group' | 'private'

/**
 * 创建方必须交出的**实际身份**。`groupId` 来自 `rooms.external_room_id`，
 * 不是会话 id 去掉前缀的结果——两者相同只是巧合，不是证据。
 */
export interface QqSessionIdentity {
  kind: QqSessionKind
  userId: string
  groupId: string | null
}

/** 由会话 id 推聊天类型。仅供调用方做一致性校验或分类，不得当成登记依据。 */
export function qqSessionKind(sessionId: string): QqSessionKind {
  return sessionId.startsWith(QQ_GROUP_SESSION_PREFIX) ? 'group' : 'private'
}

/** 由会话 id 取所属群号；私聊会话返回 null。同样只用于一致性校验。 */
export function qqSessionGroupId(sessionId: string): string | null {
  if (!sessionId.startsWith(QQ_GROUP_SESSION_PREFIX)) return null
  const groupId = sessionId.slice(QQ_GROUP_SESSION_PREFIX.length)
  return groupId === '' ? null : groupId
}

/**
 * 一行登记。第 138 轮约束：`sessionId`、`kind`（聊天类型）、`userId`（稳定对象 ID）、
 * `groupId`（群成员会话必填）、`at`（登记时间）五项都要在。三项身份字段允许为
 * null，但那只表示「旧格式、未知」，调用方必须按失败关闭处理。
 */
export interface QqGroupSessionEntry {
  sessionId: string
  kind: QqSessionKind | null
  /** 成员稳定 QQ 号。旧格式（纯 id 行）没有这一位，读出来是 `null` 而不是空串。 */
  userId: string | null
  /** 所属群号。只认登记时写入的值；旧格式行为 null，不按前缀补。 */
  groupId: string | null
  at: string
}

/**
 * 读登记表的**结果**。GPT 第 129/130 轮要求 fail-closed：读不出来时不能当空表放行，
 * 否则「无法证明归属安全」的会话会被当成普通桌面会话扫描。
 * ok=false 时调用方必须停止补采扫描，而不是带着空排除表继续跑。
 */
export interface QqGroupSessionsRead {
  ok: boolean
  ids: string[]
  entries: QqGroupSessionEntry[]
}

/** 旧格式行只能是「像会话 id 的纯文本」；带别的字符就当坏行丢弃，不要造出假会话。 */
const LEGACY_ID = /^[A-Za-z0-9_.:-]+$/

/** 只认登记时写入的合法值；非法或缺失一律 null（不从前缀或会话名推断）。 */
const kindOf = (value: unknown): QqSessionKind | null =>
  value === 'group' || value === 'private' ? value : null

/** 解析一行：新格式是 JSON，旧格式是纯会话 id（身份字段全未知）。坏行返回 null。 */
function parseLine(line: string): QqGroupSessionEntry | null {
  if (!line.startsWith('{')) {
    if (!LEGACY_ID.test(line)) return null
    // 旧格式仍保留在 ids 里参与 QQ 来源排除（第 138 轮：不得丢失原有排除资格）；
    // 但 kind/groupId 一律未知——第 139 轮：前缀不能补出群权限核验资格。
    return { sessionId: line, kind: null, userId: null, groupId: null, at: '' }
  }
  try {
    const parsed = JSON.parse(line) as Partial<QqGroupSessionEntry>
    if (typeof parsed.sessionId !== 'string' || parsed.sessionId.length === 0) return null
    const userId = typeof parsed.userId === 'string' && parsed.userId.length > 0 ? parsed.userId : null
    const groupId = typeof parsed.groupId === 'string' && parsed.groupId.length > 0 ? parsed.groupId : null
    return {
      sessionId: parsed.sessionId,
      kind: kindOf(parsed.kind),
      userId,
      groupId,
      at: typeof parsed.at === 'string' ? parsed.at : '',
    }
  } catch {
    return null
  }
}

export function readQqGroupSessions(stateDir: string | null): QqGroupSessionsRead {
  // 没有状态目录 = 无法定位登记表 = 无法证明归属，按不可读处理。
  if (!stateDir) return { ok: false, ids: [], entries: [] }
  // 状态目录本身不是目录（被文件占位等）也算不可读：此时 file 的 existsSync 会
  // 返回 false，若按空表放行就正好绕过了 fail-closed。
  try {
    if (!statSync(stateDir).isDirectory()) return { ok: false, ids: [], entries: [] }
  } catch {
    // 目录不存在：这是「还没登记过任何会话」的正常状态，不是不可读。
  }
  const file = qqGroupSessionsPath(stateDir)
  if (!existsSync(file)) return { ok: true, ids: [], entries: [] }
  try {
    const lines = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    // 按会话去重，保留第一次出现的登记：同一会话重复登记时以最早的归属为准，
    // 避免后写的一行把旧归属悄悄改掉。
    const entries: QqGroupSessionEntry[] = []
    const seen = new Set<string>()
    for (const line of lines) {
      const entry = parseLine(line)
      if (entry === null || seen.has(entry.sessionId)) continue
      seen.add(entry.sessionId)
      entries.push(entry)
    }
    return { ok: true, ids: entries.map((entry) => entry.sessionId), entries }
  } catch {
    return { ok: false, ids: [], entries: [] }
  }
}

/**
 * 创建会话**之前**登记。返回 false 表示登记失败，调用方必须拒绝创建
 * （不允许「先创建再补登记」——那样会留下一个未登记的写入窗口）。
 *
 * 身份由创建方传入（第 139 轮）：成员号为空、群会话缺群号、私聊却带群号，
 * 一律拒绝登记。只做追加不重写整表：格式迁移若失败最多多出一行，不会覆盖既有
 * 登记（第 138 轮「迁移必须原子写入、失败不得覆盖旧文件」）。
 */
export function rememberQqGroupSession(
  stateDir: string | null,
  sessionId: string,
  identity: QqSessionIdentity,
): boolean {
  if (!stateDir || sessionId.length === 0) return false
  const { kind, userId, groupId } = identity
  if (userId.length === 0) return false
  if (kind === 'group' && (groupId === null || groupId.length === 0)) return false
  if (kind === 'private' && groupId !== null) return false
  const entry: QqGroupSessionEntry = { sessionId, kind, userId, groupId, at: new Date().toISOString() }
  const file = qqGroupSessionsPath(stateDir)
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

export function isQqGroupSession(stateDir: string | null, sessionId: string): boolean {
  // 读不出来时回答 false 只对「是不是群会话」这个判断本身有意义；补采侧一律先看
  // readQqGroupSessions().ok 再决定要不要扫描，不能靠这个布尔去放行。
  return readQqGroupSessions(stateDir).ids.includes(sessionId)
}

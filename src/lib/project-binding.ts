/** 项目绑定的唯一查询入口（P0-C / C1）。
 *
 * 修的问题是：运行时的摘要入队原先只用 session_ref 查一次
 * `ORDER BY bound_at DESC LIMIT 1`——不带 persona、不带 platform、不看 unbound_at、
 * 不看项目是否 active，多条命中时还会「挑最新的一条」蒙过去。于是：
 *
 * - 解绑后重新绑到 B 项目，A 的迟到事件仍会触发 B 的摘要任务；
 * - 同会话在不同通道/人格下的绑定会互相串；
 * - 项目暂停了还会继续排队。
 *
 * 这里的判据是「必须能证明这条事件属于这条绑定」，证明不了就不消费：
 * 1. session_ref + persona_id + platform 三者齐全，缺一个就是 missing-scope；
 * 2. 绑定未解绑、项目仍 active；
 * 3. 事件时间必须晚于（含等于）绑定时间——早于绑定的事件不可能属于它，
 *    这正是「A 的迟到事件不得触发 B 的摘要」的落点；
 * 4. 命中多于一条时不猜，一律 ambiguous 交给上层失败关闭。
 */

import { normalizePlatform, parseIsoInstant } from 'dsh-psyche-core'

export interface ProjectBindingDb {
  all<T = unknown>(sql: string, params?: readonly unknown[]): T[]
}

export interface ActiveProjectBinding {
  readonly bindingId: string
  readonly projectId: string
  readonly personaId: string
  readonly platform: string
  readonly sessionRef: string
  readonly committedToSeq: number
  readonly boundAt: string
}

export type ProjectBindingMiss =
  /** 三个作用域字段缺任意一个：调用方没给出可核对的归属。 */
  | 'missing-scope'
  /** 没有事件时间：无法判断事件是否属于这条绑定。 */
  | 'event-time-unknown'
  /** 事件时间不是合法 ISO 时间：宁可拒绝，也不拿它去比 bound_at。 */
  | 'invalid-event-time'
  /** 没有任何一条满足条件的有效绑定。 */
  | 'no-binding'
  /** 命中多条：不推断「最近的一条」，失败关闭。 */
  | 'ambiguous'

export type FindActiveProjectBindingResult =
  | { readonly ok: true; readonly binding: ActiveProjectBinding }
  | { readonly ok: false; readonly reason: ProjectBindingMiss }

export interface FindActiveProjectBindingInput {
  readonly sessionRef: string
  readonly personaId: string
  readonly platform: string
  /** 事件发生时间（ISO）。没有就不能证明归属。 */
  readonly eventAt?: string | null
}

/**
 * 采集入口到摘要规划的整条判定（生产入口，`src/index.ts` 的 capture sink 用它）。
 *
 * 传进来的必须是**采集记录自己的** persona / platform / 事件时间——不允许在这里
 * 按 session 前缀推测平台，也不允许拿「当前人格」顶替（第 65/8 轮第 1 条）。
 * 任一项缺失或时间非法都失败关闭：不建任务，返回跳过原因供日志留痕。
 */
export type PlanFromCaptureResult =
  | { readonly planned: true; readonly bindingId: string }
  | { readonly planned: false; readonly reason: ProjectBindingMiss | 'no-db' | 'scope-from-capture-missing' }

export interface PlanFromCaptureInput {
  readonly sessionRef: unknown
  readonly personaId: unknown
  readonly platform: unknown
  readonly eventAt: unknown
}

export function planDigestScopeFromCapture(
  db: ProjectBindingDb | null | undefined,
  input: PlanFromCaptureInput,
): PlanFromCaptureResult {
  if (db === null || db === undefined) return { planned: false, reason: 'no-db' }
  const sessionRef = typeof input.sessionRef === 'string' ? input.sessionRef.trim() : ''
  const personaId = typeof input.personaId === 'string' ? input.personaId.trim() : ''
  const platform = typeof input.platform === 'string' ? input.platform.trim() : ''
  if (personaId === '' || platform === '') {
    return { planned: false, reason: 'scope-from-capture-missing' }
  }
  const eventAt = typeof input.eventAt === 'string' ? input.eventAt.trim() : ''
  const found = findActiveProjectBinding(db, { sessionRef, personaId, platform, eventAt })
  if (!found.ok) return { planned: false, reason: found.reason }
  return { planned: true, bindingId: found.binding.bindingId }
}

const SQL = `SELECT b.binding_id AS bindingId,
                    b.project_id AS projectId,
                    b.persona_id AS personaId,
                    b.platform AS platform,
                    b.session_ref AS sessionRef,
                    b.committed_to_seq AS committedToSeq,
                    b.bound_at AS boundAt
               FROM project_session_bindings b
               JOIN projects p ON p.project_id = b.project_id
              WHERE b.session_ref = ?
                AND b.persona_id = ?
                AND b.unbound_at IS NULL
                AND p.status = 'active'
                -- 项目必须属于同一个人格：跨人格的 project 关联一律不认（C1 第 2 条）。
                AND b.persona_id = p.persona_id
                AND b.bound_at <= ?
              ORDER BY b.bound_at`

/**
 * 严格解析「带时区的时间瞬间」——实现已上移到 core 的 `iso-instant.ts`，
 * 这里只做转出，保证 C1 与摘要计数用同一份解析契约（第 72/8 轮第 1 条）。
 */
export { parseIsoInstant } from 'dsh-psyche-core'

export function findActiveProjectBinding(
  db: ProjectBindingDb,
  input: FindActiveProjectBindingInput,
): FindActiveProjectBindingResult {
  const sessionRef = typeof input.sessionRef === 'string' ? input.sessionRef.trim() : ''
  const personaId = typeof input.personaId === 'string' ? input.personaId.trim() : ''
  const platform = typeof input.platform === 'string' ? input.platform.trim().toLowerCase() : ''
  if (sessionRef === '' || personaId === '' || platform === '') {
    return { ok: false, reason: 'missing-scope' }
  }
  const eventAt = typeof input.eventAt === 'string' ? input.eventAt.trim() : ''
  if (eventAt === '') return { ok: false, reason: 'event-time-unknown' }
  // 只认带时区的完整 ISO，并按 UTC 归一后再和 `bound_at`（toISOString 写的）比较。
  const eventMs = parseIsoInstant(eventAt)
  if (eventMs === null) return { ok: false, reason: 'invalid-event-time' }
  const eventAtUtc = new Date(eventMs).toISOString()

  // 第 72/8 轮第 2 条：平台别名必须贯穿整条链路——生产采集写 `dsh-session`、
  // 绑定行写 `desktop`，两者指同一件事。SQL 里不再直接比较字面量，改在归一后比较。
  const wanted = normalizePlatform(platform)
  const matched = db
    .all<ActiveProjectBinding>(SQL, [sessionRef, personaId, eventAtUtc])
    .filter((row) => normalizePlatform(row.platform) === wanted)
  if (matched.length === 0) return { ok: false, reason: 'no-binding' }
  if (matched.length > 1) return { ok: false, reason: 'ambiguous' }
  const row = matched[0] as ActiveProjectBinding
  return {
    ok: true,
    binding: {
      bindingId: String(row.bindingId),
      projectId: String(row.projectId),
      personaId: String(row.personaId),
      platform: String(row.platform),
      sessionRef: String(row.sessionRef),
      committedToSeq: Number(row.committedToSeq ?? 0),
      boundAt: String(row.boundAt),
    },
  }
}

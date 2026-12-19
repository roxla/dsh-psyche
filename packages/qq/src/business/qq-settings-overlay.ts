/**
 * Q1：QQ 访问控制与默认模型的「插件覆盖层」。
 *
 * 为什么不直接改宿主插件配置：`qq.allowFrom` / `qq.provider` 属于宿主的
 * `cordis.patch.yml`，宿主对它有 zod 校验与热更新语义，插件回写自己的配置段
 * 容易连带影响同一文件里的其它键。这里改成「插件自己的覆盖文件 + 宿主配置兜底」：
 * - 某一组没有覆盖记录 → 该组整组继承宿主配置；
 * - 某一组有覆盖记录 → 该组整组使用覆盖值，界面标明「来自插件覆盖」；
 * - 恢复宿主配置 = 删掉该组的覆盖记录，不是把宿主值抄一份进来。
 *
 * 边界：
 * - 只写本机私有目录里的一个 JSON 文件；不碰宿主配置、不碰 SnowLuma、不碰记忆库。
 * - 读到损坏文件时**不写回**（保留原文件给用户排查），写操作一律拒绝。
 * - 两组互相独立：保存其中一组时原样保留另一组的内容。
 * - 所有写入串行执行并在同一把锁里完成「读 → 校验 revision → 合并 → 原子替换」，
 *   避免两个控制中心标签页同时保存时互相覆盖。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'

/** 与 `qq-bridge.ts` 的 `QQ_ADMISSION_ID` 保持同一条：正整数、最长 20 位。 */
const QQ_ID = /^[1-9][0-9]{0,19}$/

export interface QqAccessValue {
  owner: string
  extra: string[]
  /** 额外允许的群号。和私聊分开存：群聊的对象是「哪个群」，私聊是「哪个人」。 */
  groups: string[]
}

export interface QqModelValue {
  provider: string
  model: string
  /** 空串或缺失表示「用模型默认」；无档位模型保存时必须为空。 */
  reasoningEffort?: string
}

export type QqOverlaySource = 'overlay' | 'host'

/**
 * 第二批：目标级允许回复时段。
 *
 * 键是 `private:<QQ号>` / `group:<群号>`，同号不同类分别存——一个群号和一个 QQ 号
 * 即使数字相同，也是两个对象。规则本身不授予任何权限：它只在既有名单与身份检查
 * 通过之后，决定「现在这个时刻允许回复吗」。
 */
export interface QqReplyWindowRule {
  /** ISO 星期：1=周一 … 7=周日；保存时去重并升序。 */
  days: number[]
  /** 当地分钟数 0–1439。 */
  startMinute: number
  /** 当地分钟数 0–1439；小于 startMinute 表示跨夜到次日。 */
  endMinute: number
}

export type QqReplyRule =
  | { mode: 'paused' }
  | { mode: 'windows'; timeZone: string; windows: QqReplyWindowRule[] }

export type QqReplySchedules = Record<string, QqReplyRule>

/**
 * 黑名单（QQ-UI-2e）。
 *
 * 与白名单分开存，不共享数组：白名单是「只允许这些」，黑名单是「这些不许」，
 * 合成一份就无法表达「同时出现」这种冲突状态。判定顺序在桥接里写死：
 * 黑名单先判 → 白名单为空仍全拒 → 白名单命中才允许。
 */
export interface QqBlockedValue {
  private: string[]
  groups: string[]
}

export interface QqEffective<T> {
  value: T
  source: QqOverlaySource
  /** 覆盖文件当前修订号；没有覆盖记录时为宿主值加 0。 */
  revision: number
}

export interface QqOverlaySnapshot {
  revision: number
  hasAccessOverride: boolean
  hasModelOverride: boolean
  access: QqAccessValue
  modelSelection: QqModelValue
  accessSource: QqOverlaySource
  modelSource: QqOverlaySource
  /** 非空表示这些对象不继承「随时可回复」，而是按各自规则判定。 */
  replySchedules: QqReplySchedules
  /** 黑名单：命中即拒绝，与白名单独立存储。 */
  blocked: QqBlockedValue
  /** 曾因黑名单被撤权、尚未被显式重新授权的对象（BL-08）。 */
  revoked: QqBlockedValue
  /**
   * 每对象的采集时间下界（键 `private:<QQ号>` / `group:<群号>`，值 ISO 时间）。
   * 只在下界之后发生的事件才可能在重新授权后被补采。空对象表示没有下界。
   */
  captureNotBefore: Record<string, string>
  /** 每对象的每小时回复上限；缺省键 = 继承宿主配置里的 `qq.contacts.maxPerHour`。 */
  contactLimits: Record<string, number>
  /** 每对象的分钟/每日额度覆盖（第 213 轮）；缺省键 = 继承 `quotaDefaults`。 */
  quotaLimits: Record<string, QqQuotaOverride>
  /** 全局默认的分钟/每日额度；缺项 = 该周期默认不限。 */
  quotaDefaults: QqQuotaDefaults
}

/** 覆盖文件读不出来 / 结构不对。写操作遇到它必须拒绝，不能「覆盖掉再重建」。 */
export class QqOverlayCorruptError extends Error {
  readonly code = 'E_OVERLAY_CORRUPT'
  readonly detail: string
  constructor(detail: string) {
    super(`QQ 覆盖文件不可用：${detail}`)
    this.name = 'QqOverlayCorruptError'
    this.detail = detail
  }
}

/** 表单里的修订号已经过期（别的标签页先保存了）。 */
export class QqOverlayConflictError extends Error {
  readonly code = 'E_REVISION_CONFLICT'
  readonly expected: number
  readonly actual: number
  constructor(expected: number, actual: number) {
    super(`配置已被其他窗口更新（期望修订 ${expected}，当前 ${actual}）`)
    this.name = 'QqOverlayConflictError'
    this.expected = expected
    this.actual = actual
  }
}

/** 表单内容不合法。 */
export class QqOverlayValidationError extends Error {
  readonly code = 'E_VALIDATION'
  constructor(message: string) {
    super(message)
    this.name = 'QqOverlayValidationError'
  }
}

interface RawOverlay {
  revision: number
  access?: QqAccessValue
  modelSelection?: QqModelValue
  replySchedules?: QqReplySchedules
  blocked?: QqBlockedValue
  revoked?: QqBlockedValue
  /**
   * 每对象的「采集时间下界」（ISO 时间戳，键形如 `private:695115698`）。
   * 重新授权时写入；早于或等于该下界的事件视为拒绝期间的消息，补采一律跳过。
   */
  captureNotBefore?: Record<string, string>
  /**
   * 每对象的「每小时回复上限」（键形如 `private:10001` / `group:10002`）。
   *
   * 只覆盖既有 `qq.contacts.maxPerHour` 的「按对象」这一层：缺省 = 继承配置里的值，
   * 显式写入的数 = 该对象的独立上限。分钟/每日额度不在这个键里（留 UI-4）。
   */
  contactLimits?: Record<string, number>
  /**
   * 每对象的分钟/每日额度覆盖（键形如 `private:10001` / `group:10002`，第 213 轮）。
   * 与 `contactLimits` 同一套对象键；小时上限仍只写在 `contactLimits` 里。
   */
  quotaLimits?: Record<string, QqQuotaOverride>
  /** 全局默认的分钟/每日额度；与按对象的覆盖分开保存。 */
  quotaDefaults?: QqQuotaDefaults
}

export interface QqSettingsOverlayOptions {
  /** 覆盖文件绝对路径；父目录不存在时会创建。 */
  file: string
  logger?: { warn?: (message: string) => void }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 规范化一份 owner + extra。
 *
 * 纪律与 `parseQqAllowFrom` 一致但方向相反：那边是「有一条坏就整份失效、一律拒绝」，
 * 这里是「有一条坏就拒绝整次保存」，让用户看到具体是哪一条，而不是静默放行/静默丢弃。
 * QQ 号全程保持字符串，不转数字——避免 20 位号被 JSON 数字精度截断。
 */
export function normalizeQqAccess(input: unknown): QqAccessValue {
  const source = isPlainObject(input) ? input : {}
  const owner = readString(source.owner)
  if (owner !== '' && !QQ_ID.test(owner)) {
    throw new QqOverlayValidationError(`主人 QQ 号不合法：${owner}`)
  }
  const rawExtra = Array.isArray(source.extra) ? source.extra : []
  const seen = new Set<string>()
  const extra: string[] = []
  for (const item of rawExtra) {
    const id = readString(item)
    if (id === '') continue
    if (!QQ_ID.test(id)) {
      throw new QqOverlayValidationError(`额外允许的 QQ 号不合法：${id}`)
    }
    if (id === owner) continue
    if (seen.has(id)) continue
    seen.add(id)
    extra.push(id)
  }
  // 群号与私聊号同一套校验规则（都是正整数、最长 20 位），但存两个数组：
  // 一个人可以在白名单里、却不在任何一个白名单群里，反过来也一样。
  const rawGroups = Array.isArray(source.groups) ? source.groups : []
  const seenGroups = new Set<string>()
  const groups: string[] = []
  for (const item of rawGroups) {
    const id = readString(item)
    if (id === '') continue
    if (!QQ_ID.test(id)) {
      throw new QqOverlayValidationError(`白名单群号不合法：${id}`)
    }
    if (seenGroups.has(id)) continue
    seenGroups.add(id)
    groups.push(id)
  }
  return { owner, extra, groups }
}

/** 把新拉黑的对象并入「待重新授权」集合；已经在里面的保持不动。 */
function accumulateRevoked(current: QqBlockedValue | undefined, blocked: QqBlockedValue): QqBlockedValue {
  const base = current ?? { private: [], groups: [] }
  const merge = (a: string[], b: string[]): string[] => {
    const out = [...a]
    for (const id of b) if (!out.includes(id)) out.push(id)
    return out
  }
  return { private: merge(base.private, blocked.private), groups: merge(base.groups, blocked.groups) }
}

/**
 * 显式重新授权：访问组里出现某个「待重新授权」对象时，才把它移出该集合。
 *
 * 注意这是唯一出口——解除黑名单、清空黑名单都不会调它。管理员把对象重新写进
 * 白名单这个动作本身，才是「我确认重新授权」的表达。
 */
function releasedRevoked(current: QqBlockedValue | undefined, access: { owner?: string; extra?: string[]; groups?: string[] }): QqBlockedValue {
  if (current === undefined) return { private: [], groups: [] }
  const allowedPrivate = new Set<string>(access.extra ?? [])
  if (access.owner !== undefined && access.owner !== '') allowedPrivate.add(access.owner)
  const allowedGroups = new Set<string>(access.groups ?? [])
  return {
    private: current.private.filter((id) => !allowedPrivate.has(id)),
    groups: current.groups.filter((id) => !allowedGroups.has(id)),
  }
}

/**
 * 规范化黑名单。
 *
 * 校验方向与白名单一致：有一条坏就拒绝整次保存，不静默丢弃——否则用户以为拉黑成功、
 * 实际那条被吞掉，是最坏的情况。同一数组内重复去重；私聊与群分开（同号不同类）。
 */
export function normalizeQqBlocked(input: unknown): QqBlockedValue {
  const source = isPlainObject(input) ? input : {}
  const pick = (raw: unknown, label: string): string[] => {
    const list = Array.isArray(raw) ? raw : []
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of list) {
      const id = readString(item)
      if (id === '') continue
      if (!QQ_ID.test(id)) throw new QqOverlayValidationError(`${label}不合法：${id}`)
      if (seen.has(id)) continue
      seen.add(id)
      result.push(id)
    }
    return result
  }
  return {
    private: pick(source.private, '黑名单 QQ 号'),
    groups: pick(source.groups, '黑名单群号'),
  }
}

/** 规范化模型选择。provider / model 都必填，effort 可空（= 用模型默认）。 */export function normalizeQqModelSelection(input: unknown): QqModelValue {
  const source = isPlainObject(input) ? input : {}
  const provider = readString(source.provider)
  const model = readString(source.model)
  if (provider === '') throw new QqOverlayValidationError('提供方不能为空')
  if (model === '') throw new QqOverlayValidationError('模型不能为空')
  const effortRaw = source.reasoningEffort
  const reasoningEffort = effortRaw === undefined || effortRaw === null ? '' : readString(effortRaw)
  return reasoningEffort === '' ? { provider, model } : { provider, model, reasoningEffort }
}

/**
 * 第二批：允许回复时段的对象键。
 *
 * 只接受 `private:<QQ号>` / `group:<群号>` 两种形状：键写错就没法在界面上找到该对象，
 * 也没法在发送路径上按对象查规则，所以这里宁可整次拒绝，不做「猜一个」的修补。
 */
export interface QqReplyTarget {
  kind: 'private' | 'group'
  id: string
}

const REPLY_KEY = /^(private|group):([1-9][0-9]{0,19})$/

export function replyTargetKey(target: QqReplyTarget): string {
  return `${target.kind}:${target.id}`
}

export function normalizeReplyTarget(input: unknown): QqReplyTarget {
  const source = isPlainObject(input) ? input : {}
  const kind = readString(source['kind'])
  const id = readString(source['id'])
  if (kind !== 'private' && kind !== 'group') {
    throw new QqOverlayValidationError(`允许回复时段的对象类型不合法：${kind || '空'}`)
  }
  if (!QQ_ID.test(id)) {
    throw new QqOverlayValidationError(`${kind === 'group' ? '群' : 'QQ'}号不合法：${id || '空'}`)
  }
  return { kind, id }
}

/** 每对象小时上限的键：与回复时段共用同一套对象键，避免两处各写一套。 */
export const CONTACT_LIMIT_MIN = 1
export const CONTACT_LIMIT_MAX = 1000

export function normalizeContactLimits(input: unknown): Record<string, number> {
  if (!isPlainObject(input)) throw new QqOverlayValidationError('小时上限组必须是对象')
  const out: Record<string, number> = {}
  for (const [key, raw] of Object.entries(input)) {
    if (!REPLY_KEY.test(key)) throw new QqOverlayValidationError(`小时上限的对象键不合法：${key}`)
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < CONTACT_LIMIT_MIN || raw > CONTACT_LIMIT_MAX) {
      throw new QqOverlayValidationError(`小时上限必须是 ${CONTACT_LIMIT_MIN}–${CONTACT_LIMIT_MAX} 的整数：${key}`)
    }
    out[key] = raw
  }
  return out
}

/** 分钟/每日额度的取值范围；与小时上限同一区间，避免三档各写一套。 */
export const QUOTA_LIMIT_MIN = 1
export const QUOTA_LIMIT_MAX = 1000

/**
 * 一个对象的分钟/每日额度覆盖（第 213 轮口径）。
 *
 * - `{ mode: 'limited', maxPerMinute?, maxPerDay? }`：只覆盖写出来的周期，省略的周期继承默认值。
 * - `{ mode: 'unlimited' }`：该对象三个周期都不限；准入、撤权、回复时段与 P4-B 继续生效。
 *
 * 小时上限**不在**这里：它继续由 `contactLimits[k]` 单独保存，是唯一写入位置。
 */
export type QqQuotaOverride =
  | { mode: 'limited'; maxPerMinute?: number; maxPerDay?: number }
  | { mode: 'unlimited' }

/** 全局默认的分钟/每日额度；缺项 = 该周期默认不限。 */
export interface QqQuotaDefaults {
  maxPerMinute?: number
  maxPerDay?: number
  /** 自然日按哪个时区算（IANA 名，第 216 轮 C2）。缺省 = 桥的默认时区。 */
  timeZone?: string
}

/** IANA 时区名校验：交给 `Intl` 判定，非法名一律拒绝（第 216 轮 C2）。 */
export function validTimeZone(raw: string): string {
  const zone = raw.trim()
  if (zone === '') throw new Error('自然日时区不能为空')
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
  } catch {
    throw new Error(`不是有效的 IANA 时区：${zone}`)
  }
  return zone
}

function quotaLimitValue(label: string, raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < QUOTA_LIMIT_MIN || raw > QUOTA_LIMIT_MAX) {
    throw new QqOverlayValidationError(`${label}必须是 ${QUOTA_LIMIT_MIN}–${QUOTA_LIMIT_MAX} 的整数`)
  }
  return raw
}

export function normalizeQuotaOverride(input: unknown): QqQuotaOverride {
  if (!isPlainObject(input)) throw new QqOverlayValidationError('额度覆盖必须是对象')
  const mode = readString(input['mode'])
  if (mode === 'unlimited') {
    for (const key of Object.keys(input)) {
      if (key !== 'mode') throw new QqOverlayValidationError(`不限模式下不接受字段：${key}`)
    }
    return { mode: 'unlimited' }
  }
  if (mode !== 'limited') throw new QqOverlayValidationError(`额度覆盖的 mode 不合法：${mode || '空'}`)
  const out: { mode: 'limited'; maxPerMinute?: number; maxPerDay?: number } = { mode: 'limited' }
  let hasPeriod = false
  const minute = input['maxPerMinute']
  if (minute !== undefined && minute !== null) {
    out.maxPerMinute = quotaLimitValue('每分钟上限 ', minute)
    hasPeriod = true
  }
  const day = input['maxPerDay']
  if (day !== undefined && day !== null) {
    out.maxPerDay = quotaLimitValue('每日上限 ', day)
    hasPeriod = true
  }
  // 「limited 但一个周期都没写」等价于全继承；直接拒绝，免得页面上留一条空覆盖。
  if (!hasPeriod) throw new QqOverlayValidationError('limited 模式至少要写 maxPerMinute 或 maxPerDay')
  return out
}

export function normalizeQuotaLimits(input: unknown): Record<string, QqQuotaOverride> {
  if (!isPlainObject(input)) throw new QqOverlayValidationError('额度覆盖组必须是对象')
  const out: Record<string, QqQuotaOverride> = {}
  for (const [key, raw] of Object.entries(input)) {
    if (!REPLY_KEY.test(key)) throw new QqOverlayValidationError(`额度覆盖的对象键不合法：${key}`)
    out[key] = normalizeQuotaOverride(raw)
  }
  return out
}

export function normalizeQuotaDefaults(input: unknown): QqQuotaDefaults {
  if (input === undefined || input === null) return {}
  if (!isPlainObject(input)) throw new QqOverlayValidationError('默认额度必须是对象')
  const out: QqQuotaDefaults = {}
  const minute = input['maxPerMinute']
  if (minute !== undefined && minute !== null) out.maxPerMinute = quotaLimitValue('默认每分钟上限 ', minute)
  const day = input['maxPerDay']
  if (day !== undefined && day !== null) out.maxPerDay = quotaLimitValue('默认每日上限 ', day)
  const zone = input['timeZone']
  if (zone !== undefined && zone !== null) {
    if (typeof zone !== 'string') throw new Error('自然日时区必须是字符串')
    out.timeZone = validTimeZone(zone)
  }
  return out
}

/** 时区必须被运行时接受；只做「构造一次 Intl」这一种校验，不维护自己的时区表。 */function assertTimeZone(timeZone: string): void {
  if (timeZone === '') throw new QqOverlayValidationError('时区不能为空')
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone })
  } catch {
    throw new QqOverlayValidationError(`时区不合法：${timeZone}`)
  }
}

/**
 * 规范化一条允许回复时段规则。
 *
 * 拒绝：未知 mode、空时区/非法时区、空星期、非 1–7 的星期、非整数或越界分钟、
 * 起止相同（含 00:00–00:00「全天」）、`windows` 一段都没有。
 */
export function normalizeReplyRule(input: unknown): QqReplyRule {
  if (!isPlainObject(input)) throw new QqOverlayValidationError('规则必须是对象')
  const mode = readString(input['mode'])
  if (mode === 'paused') return { mode: 'paused' }
  if (mode !== 'windows') throw new QqOverlayValidationError(`未知的规则类型：${mode || '空'}`)
  const timeZone = readString(input['timeZone'])
  assertTimeZone(timeZone)
  const rawWindows = Array.isArray(input['windows']) ? input['windows'] : []
  if (rawWindows.length === 0) throw new QqOverlayValidationError('自定义时段至少需要一段')
  const windows: QqReplyWindowRule[] = []
  for (const raw of rawWindows) {
    const window = isPlainObject(raw) ? raw : {}
    const rawDays = Array.isArray(window['days']) ? window['days'] : []
    const days: number[] = []
    for (const day of rawDays) {
      if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 7) {
        throw new QqOverlayValidationError(`星期必须是 1–7 的整数：${String(day)}`)
      }
      if (days.indexOf(day) < 0) days.push(day)
    }
    if (days.length === 0) throw new QqOverlayValidationError('时段的星期不能为空')
    days.sort((a, b) => a - b)
    const startMinute = readMinute(window['startMinute'], '开始时间')
    const endMinute = readMinute(window['endMinute'], '结束时间')
    if (startMinute === endMinute) {
      throw new QqOverlayValidationError('开始与结束时间不能相同（不提供 00:00–00:00 表示全天）')
    }
    windows.push({ days, startMinute, endMinute })
  }
  return { mode: 'windows', timeZone, windows }
}

function readMinute(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1439) {
    throw new QqOverlayValidationError(`${label}必须是 0–1439 的整数分钟：${String(value)}`)
  }
  return value
}

/** 读覆盖文件里的整组规则：任何一条坏就整份算损坏（与 access 组同一纪律）。 */
export function normalizeReplySchedules(input: unknown): QqReplySchedules {
  if (!isPlainObject(input)) throw new QqOverlayValidationError('replySchedules 必须是对象')
  const result: QqReplySchedules = {}
  for (const [key, value] of Object.entries(input)) {
    if (!REPLY_KEY.test(key)) throw new QqOverlayValidationError(`对象键不合法：${key}`)
    result[key] = normalizeReplyRule(value)
  }
  return result
}

export class QqSettingsOverlay {
  readonly #writeAuthority = new AsyncLocalStorage<() => boolean>()

  withWriteAuthority<T>(isCurrent: () => boolean, operation: () => T): T {
    return this.#writeAuthority.run(isCurrent, operation)
  }
  readonly #file: string
  readonly #logger: { warn?: (message: string) => void } | undefined
  /** 所有写入串成一条链；读不受影响（读的是已落盘状态，天然一致）。 */
  #queue: Promise<unknown> = Promise.resolve()

  constructor(options: QqSettingsOverlayOptions) {
    this.#file = options.file
    this.#logger = options.logger
  }

  get file(): string {
    return this.#file
  }

  /** 读原始覆盖文件。不存在等同于「两组都没有覆盖」。 */
  read(): RawOverlay {
    if (!existsSync(this.#file)) return { revision: 0 }
    let text: string
    try {
      text = readFileSync(this.#file, 'utf8')
    } catch (error) {
      throw new QqOverlayCorruptError(errorText(error))
    }
    if (text.trim() === '') return { revision: 0 }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new QqOverlayCorruptError(`JSON 解析失败：${errorText(error)}`)
    }
    if (!isPlainObject(parsed)) throw new QqOverlayCorruptError('顶层不是对象')
    const revisionRaw = parsed['revision']
    const revision = typeof revisionRaw === 'number' && Number.isSafeInteger(revisionRaw) && revisionRaw >= 0 ? revisionRaw : 0
    const result: RawOverlay = { revision }
    if (parsed['access'] !== undefined) {
      try {
        result.access = normalizeQqAccess(parsed['access'])
      } catch (error) {
        throw new QqOverlayCorruptError(`access 组不合法：${errorText(error)}`)
      }
    }
    if (parsed['modelSelection'] !== undefined) {
      try {
        result.modelSelection = normalizeQqModelSelection(parsed['modelSelection'])
      } catch (error) {
        throw new QqOverlayCorruptError(`modelSelection 组不合法：${errorText(error)}`)
      }
    }
    if (parsed['replySchedules'] !== undefined) {
      try {
        result.replySchedules = normalizeReplySchedules(parsed['replySchedules'])
      } catch (error) {
        throw new QqOverlayCorruptError(`replySchedules 组不合法：${errorText(error)}`)
      }
    }
    if (parsed['blocked'] !== undefined) {
      try {
        result.blocked = normalizeQqBlocked(parsed['blocked'])
      } catch (error) {
        throw new QqOverlayCorruptError(`blocked 组不合法：${errorText(error)}`)
      }
    }
    if (parsed['revoked'] !== undefined) {
      try {
        result.revoked = normalizeQqBlocked(parsed['revoked'])
      } catch (error) {
        throw new QqOverlayCorruptError(`revoked 组不合法：${errorText(error)}`)
      }
    }
    if (parsed['contactLimits'] !== undefined) {
      try {
        result.contactLimits = normalizeContactLimits(parsed['contactLimits'])
      } catch (error) {
        throw new QqOverlayCorruptError(`contactLimits 组不合法：${errorText(error)}`)
      }
    }
    if (parsed['quotaLimits'] !== undefined) {
      try {
        result.quotaLimits = normalizeQuotaLimits(parsed['quotaLimits'])
      } catch (error) {
        throw new QqOverlayCorruptError(`quotaLimits 组不合法：${errorText(error)}`)
      }
    }
    if (parsed['quotaDefaults'] !== undefined) {
      try {
        result.quotaDefaults = normalizeQuotaDefaults(parsed['quotaDefaults'])
      } catch (error) {
        throw new QqOverlayCorruptError(`quotaDefaults 组不合法：${errorText(error)}`)
      }
    }
    // 第 165 轮：这个键在 read() 里原本没有分支，导致重新授权写的采集下界永远读不回来。
    if (parsed['captureNotBefore'] !== undefined) {
      const raw = parsed['captureNotBefore']
      if (!isPlainObject(raw)) throw new QqOverlayCorruptError('captureNotBefore 组不合法：不是对象')
      const floors: Record<string, string> = {}
      for (const [key, value] of Object.entries(raw)) {
        if (!REPLY_KEY.test(key)) throw new QqOverlayCorruptError(`captureNotBefore 键不合法：${key}`)
        if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
          throw new QqOverlayCorruptError(`captureNotBefore 时间不合法：${key}`)
        }
        floors[key] = value
      }
      result.captureNotBefore = floors
    }
    return result
  }

  /**
   * 计算两组当前的有效值。
   *
   * @param hostAccess 宿主配置里的 allowFrom（覆盖缺失时的兜底）
   * @param hostModel 宿主配置里的 provider / model / reasoningEffort
   */
  effective(
    hostAccess: { owner?: string; extra?: string[]; groups?: string[] } | undefined,
    hostModel: { provider?: string; model?: string; reasoningEffort?: string } | undefined,
  ): QqOverlaySnapshot {
    const raw = this.read()
    const hostAccessValue: QqAccessValue = {
      owner: readString(hostAccess?.owner),
      extra: Array.isArray(hostAccess?.extra) ? hostAccess.extra.map((id) => readString(id)).filter((id) => id !== '') : [],
      groups: Array.isArray(hostAccess?.groups) ? hostAccess.groups.map((id) => readString(id)).filter((id) => id !== '') : [],
    }
    const hostEffort = readString(hostModel?.reasoningEffort)
    const hostModelValue: QqModelValue = {
      provider: readString(hostModel?.provider),
      model: readString(hostModel?.model),
      ...(hostEffort === '' ? {} : { reasoningEffort: hostEffort }),
    }
    const hasAccessOverride = raw.access !== undefined
    const hasModelOverride = raw.modelSelection !== undefined
    return {
      revision: raw.revision,
      hasAccessOverride,
      hasModelOverride,
      access: hasAccessOverride ? raw.access! : hostAccessValue,
      modelSelection: hasModelOverride ? raw.modelSelection! : hostModelValue,
      accessSource: hasAccessOverride ? 'overlay' : 'host',
      modelSource: hasModelOverride ? 'overlay' : 'host',
      replySchedules: raw.replySchedules === undefined ? {} : raw.replySchedules,
      blocked: raw.blocked === undefined ? { private: [], groups: [] } : raw.blocked,
      // 第 120/8 轮 BL-08：解除黑名单 **不等于** 恢复授权。
      // 被撤过权的对象留在这里，直到管理员显式重新授权（把它重新写进白名单）才移除。
      revoked: raw.revoked === undefined ? { private: [], groups: [] } : raw.revoked,
      // GPT 第 125/8 轮：每对象采集时间下界。拒绝期间的消息在解除后仍留在宿主持久化
      // 日志里，回扫时只判「当前允许」会把它们补采进来，所以下界必须随快照一起生效。
      captureNotBefore: raw.captureNotBefore ?? {},
      // 每对象小时上限：空对象 = 全部继承宿主配置里的 `qq.contacts.maxPerHour`。
      contactLimits: raw.contactLimits ?? {},
      quotaLimits: raw.quotaLimits ?? {},
      quotaDefaults: raw.quotaDefaults ?? {},
    }
  }

  /**
   * 保存访问控制组；`expectedRevision` 与服务端不一致时抛冲突。返回新修订号。
   *
   * **不动 `revoked`**（第 121/8 轮）：普通保存、同值保存、改其他对象都可能顺手提交
   * 一份包含被撤权对象的名单，那不是「明确重新授权」。清撤销记录只有一个入口
   * `releaseRevoked()`，由页面上的「重新授权」按钮调用。
   */
  saveAccess(input: unknown, expectedRevision: number, beforeWrite?: () => void): Promise<number> {
    const value = normalizeQqAccess(input)
    return this.#mutate(expectedRevision, (raw) => ({ ...raw, access: value }), 'access/save', beforeWrite)
  }

  /**
   * 显式重新授权：把这些对象从「待重新授权」集合里移除。
   *
   * 只清撤销记录，不改白名单（对象是否在白名单里由 access 组自己决定）；调用方
   * 负责拒绝「对象仍在黑名单里」的重新授权。返回新修订号。
   */
  releaseRevoked(targets: ReadonlyArray<{ kind: 'private' | 'group'; id: string }>, expectedRevision: number, now: Date = new Date()): Promise<number> {
    const dropPrivate = new Set(targets.filter((t) => t.kind === 'private').map((t) => t.id))
    const dropGroups = new Set(targets.filter((t) => t.kind === 'group').map((t) => t.id))
    const stamp = now.toISOString()
    return this.#mutate(
      expectedRevision,
      (raw) => {
        const current = raw.revoked ?? { private: [], groups: [] }
        // GPT 第 125/8 轮：解除黑名单后若只判「当前是否允许」，历史回扫会把拒绝期间
        // 的消息重新采进来。这里给被重新授权的对象记一个采集时间下界（captureNotBefore），
        // 补采遇到不晚于下界的事件就拒。记录的是下界而不是区间列表，避免无限增长。
        const floors: Record<string, string> = { ...(raw.captureNotBefore ?? {}) }
        for (const target of targets) {
          if (target.kind === 'private' && !dropPrivate.has(target.id)) continue
          if (target.kind === 'group' && !dropGroups.has(target.id)) continue
          floors[`${target.kind}:${target.id}`] = stamp
        }
        const next: RawOverlay = {
          ...raw,
          revoked: {
            private: current.private.filter((id) => !dropPrivate.has(id)),
            groups: current.groups.filter((id) => !dropGroups.has(id)),
          },
          captureNotBefore: Object.keys(floors).length > 0 ? floors : undefined,
        }
        return next
      },
      'access/regrant',
    )
  }

  /** 保存黑名单组（整组替换）。返回新修订号。 */
  saveBlocked(input: unknown, expectedRevision: number): Promise<number> {
    const value = normalizeQqBlocked(input)
    return this.#mutate(
      expectedRevision,
      (raw) => ({ ...raw, blocked: value, revoked: accumulateRevoked(raw.revoked, value) }),
      'blocked/save',
    )
  }

  /**
   * 原子移入黑名单：同一次 revision 里既改名单又改黑名单。
   *
   * 契约要求（第 118/8 轮）：「从白名单移除 + 加入黑名单」必须一次完成，
   * 不能靠两次独立保存造成中间态。所以这里不接受「只改一组」，两组一起写。
   */
  saveBlockedWithAccess(blockedInput: unknown, accessInput: unknown, expectedRevision: number): Promise<number> {
    const blocked = normalizeQqBlocked(blockedInput)
    const access = normalizeQqAccess(accessInput)
    return this.#mutate(
      expectedRevision,
      // 原子移入同样要记撤销：这是「撤权」最正式的一条路径，漏了它
      // 就会出现「管理员按了拉黑并移出白名单，结果解除后自动恢复」。
      (raw) => ({ ...raw, blocked, access, revoked: accumulateRevoked(raw.revoked, blocked) }),
      'blocked/withdraw-from-allow',
    )
  }

  /** 保存默认模型组。返回新修订号。 */
  saveModelSelection(input: unknown, expectedRevision: number): Promise<number> {
    const value = normalizeQqModelSelection(input)
    return this.#mutate(expectedRevision, (raw) => ({ ...raw, modelSelection: value }), 'model/save')
  }

  /** 恢复宿主配置：只删本组覆盖，另一组原样保留。返回新修订号。 */
  clearAccess(expectedRevision: number, beforeWrite?: () => void): Promise<number> {
    return this.#mutate(expectedRevision, (raw) => ({ ...raw, access: undefined }), 'access/clear', beforeWrite)
  }

  clearModelSelection(expectedRevision: number): Promise<number> {
    return this.#mutate(expectedRevision, (raw) => ({ ...raw, modelSelection: undefined }), 'model/clear')
  }

  /** 清空黑名单整组（恢复「没有拉黑任何人」）。 */
  clearBlocked(expectedRevision: number): Promise<number> {
    return this.#mutate(expectedRevision, (raw) => ({ ...raw, blocked: undefined }), 'blocked/clear')
  }

  /**
   * 保存某个对象的允许回复时段；`rule === null` 表示删除该对象的规则（恢复继承）。
   *
   * 只动一个键：其它对象的规则、访问名单与模型组原样保留；该对象最后一条被删掉时
   * 整组 `replySchedules` 也一并移除，避免文件里留下空对象。
   */
  saveReplyRule(target: QqReplyTarget, rule: QqReplyRule | null, expectedRevision: number): Promise<number> {
    const key = replyTargetKey(normalizeReplyTarget(target))
    const value = rule === null ? null : normalizeReplyRule(rule)
    return this.#mutate(
      expectedRevision,
      (raw) => {
        const schedules: QqReplySchedules = { ...(raw.replySchedules ?? {}) }
        if (value === null) delete schedules[key]
        else schedules[key] = value
        const next: RawOverlay = {
          revision: raw.revision,
          ...(raw.access === undefined ? {} : { access: raw.access }),
          ...(raw.modelSelection === undefined ? {} : { modelSelection: raw.modelSelection }),
          ...(Object.keys(schedules).length === 0 ? {} : { replySchedules: schedules }),
        }
        return next
      },
      value === null ? 'reply-schedule/clear' : 'reply-schedule/save',
    )
  }

  /**
   * 保存某个对象的每小时上限；`maxPerHour === null` 表示删掉这一条（回到继承）。
   *
   * 与 `saveReplyRule` 同一形态：只动一个键、走同一把 CAS 锁，其它对象与其它组原样保留。
   */
  saveContactLimit(target: QqReplyTarget, maxPerHour: number | null, expectedRevision: number): Promise<number> {
    const key = replyTargetKey(normalizeReplyTarget(target))
    const value =
      maxPerHour === null
        ? null
        : (() => {
            if (!Number.isSafeInteger(maxPerHour) || maxPerHour < CONTACT_LIMIT_MIN || maxPerHour > CONTACT_LIMIT_MAX) {
              throw new QqOverlayValidationError(`小时上限必须是 ${CONTACT_LIMIT_MIN}–${CONTACT_LIMIT_MAX} 的整数`)
            }
            return maxPerHour
          })()
    return this.#mutate(
      expectedRevision,
      (raw) => {
        const limits: Record<string, number> = { ...(raw.contactLimits ?? {}) }
        if (value === null) delete limits[key]
        else limits[key] = value
        const next: RawOverlay = { ...raw, ...(Object.keys(limits).length === 0 ? { contactLimits: undefined } : { contactLimits: limits }) }
        return next
      },
      value === null ? 'contact-limit/clear' : 'contact-limit/save',
    )
  }

  /**
   * 统一保存一个对象的三档额度（第 213 轮）。
   *
   * 一次调用、一次 CAS、一份快照：小时写 `contactLimits[k]`，分钟/每日写 `quotaLimits[k]`，
   * 所以页面提交的就是桥接下一次读到的。三个字段的语义一致：
   * - `undefined`：不动这一档；
   * - `null`：删掉这一档，回到继承（小时回到宿主配置，分钟/每日回到默认值）；
   * - 数字：写入独立值。
   *
   * 若调用后三档都为空，就把这个对象的键整条删掉，不留下空覆盖。
   */
  saveQuota(
    target: QqReplyTarget,
    patch: { maxPerHour?: number | null; maxPerMinute?: number | null; maxPerDay?: number | null; unlimited?: boolean },
    expectedRevision: number,
  ): Promise<number> {
    const key = replyTargetKey(normalizeReplyTarget(target))
    const hourValue = patch.maxPerHour === undefined
      ? undefined
      : patch.maxPerHour === null
        ? null
        : (() => {
            const raw = patch.maxPerHour as number
            if (!Number.isSafeInteger(raw) || raw < CONTACT_LIMIT_MIN || raw > CONTACT_LIMIT_MAX) {
              throw new QqOverlayValidationError(`小时上限必须是 ${CONTACT_LIMIT_MIN}–${CONTACT_LIMIT_MAX} 的整数`)
            }
            return raw
          })()
    const minuteValue = patch.maxPerMinute === undefined
      ? undefined
      : patch.maxPerMinute === null
        ? null
        : quotaLimitValue('每分钟上限 ', patch.maxPerMinute)
    const dayValue = patch.maxPerDay === undefined
      ? undefined
      : patch.maxPerDay === null
        ? null
        : quotaLimitValue('每日上限 ', patch.maxPerDay)
    if (patch.unlimited === true && (minuteValue !== undefined || dayValue !== undefined)) {
      throw new QqOverlayValidationError('不限模式不能同时给出分钟/每日上限')
    }
    return this.#mutate(
      expectedRevision,
      (raw) => {
        const hours: Record<string, number> = { ...(raw.contactLimits ?? {}) }
        if (hourValue === null) delete hours[key]
        else if (hourValue !== undefined) hours[key] = hourValue

        const overrides: Record<string, QqQuotaOverride> = { ...(raw.quotaLimits ?? {}) }
        const current = overrides[key]
        const currentMinute = current !== undefined && current.mode === 'limited' ? current.maxPerMinute : undefined
        const currentDay = current !== undefined && current.mode === 'limited' ? current.maxPerDay : undefined
        const nextMinute = minuteValue === undefined ? currentMinute : minuteValue === null ? undefined : minuteValue
        const nextDay = dayValue === undefined ? currentDay : dayValue === null ? undefined : dayValue

        if (patch.unlimited === true) {
          overrides[key] = { mode: 'unlimited' }
        } else if (patch.unlimited === false) {
          if (nextMinute === undefined && nextDay === undefined) delete overrides[key]
          else overrides[key] = { mode: 'limited', ...(nextMinute === undefined ? {} : { maxPerMinute: nextMinute }), ...(nextDay === undefined ? {} : { maxPerDay: nextDay }) }
        } else if (
          minuteValue !== undefined ||
          dayValue !== undefined
        ) {
          if (nextMinute === undefined && nextDay === undefined) delete overrides[key]
          else overrides[key] = { mode: 'limited', ...(nextMinute === undefined ? {} : { maxPerMinute: nextMinute }), ...(nextDay === undefined ? {} : { maxPerDay: nextDay }) }
        }

        const next: RawOverlay = { ...raw }
        if (Object.keys(hours).length === 0) delete next.contactLimits
        else next.contactLimits = hours
        if (Object.keys(overrides).length === 0) delete next.quotaLimits
        else next.quotaLimits = overrides
        return next
      },
      'quota/save',
    )
  }

  /** 保存全局默认的分钟/每日额度；`undefined` 不动、`null` 清掉、数字写入。 */
  saveQuotaDefaults(
    patch: { maxPerMinute?: number | null; maxPerDay?: number | null; timeZone?: string | null },
    expectedRevision: number,
  ): Promise<number> {
    const zoneValue = patch.timeZone === undefined ? undefined : patch.timeZone === null ? null : validTimeZone(patch.timeZone)
    const minuteValue = patch.maxPerMinute === undefined
      ? undefined
      : patch.maxPerMinute === null
        ? null
        : quotaLimitValue('默认每分钟上限 ', patch.maxPerMinute)
    const dayValue = patch.maxPerDay === undefined
      ? undefined
      : patch.maxPerDay === null
        ? null
        : quotaLimitValue('默认每日上限 ', patch.maxPerDay)
    return this.#mutate(
      expectedRevision,
      (raw) => {
        const current = raw.quotaDefaults ?? {}
        const nextMinute = minuteValue === undefined ? current.maxPerMinute : minuteValue === null ? undefined : minuteValue
        const nextZone = zoneValue === undefined ? current.timeZone : zoneValue === null ? undefined : zoneValue
        const nextDay = dayValue === undefined ? current.maxPerDay : dayValue === null ? undefined : dayValue
        const next: RawOverlay = { ...raw }
        if (nextMinute === undefined && nextDay === undefined && nextZone === undefined) delete next.quotaDefaults
        else {
          next.quotaDefaults = {
            ...(nextMinute === undefined ? {} : { maxPerMinute: nextMinute }),
            ...(nextDay === undefined ? {} : { maxPerDay: nextDay }),
            ...(nextZone === undefined ? {} : { timeZone: nextZone }),
          }
        }
        return next
      },
      'quota-defaults/save',
    )
  }

  /**
   * 串行执行「读 → 校验修订 → 合并 → 原子替换」。
   *
   * 整段放进队列的意义：两个标签页同时保存时，第二个必然读到第一个写完的 revision，
   * 从而拿到冲突而不是把对方覆盖掉。
   */
  #mutate(
    expectedRevision: number,
    build: (raw: RawOverlay) => RawOverlay,
    action: string,
    beforeWrite?: () => void,
  ): Promise<number> {
    const authorized = this.#writeAuthority.getStore()
    const run = async (): Promise<number> => {
      if (authorized?.() === false) throw new Error('E_OWNER_RESULT_EXPIRED')
      const raw = this.read()
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== raw.revision) {
        throw new QqOverlayConflictError(expectedRevision, raw.revision)
      }
      const merged = build(raw)
      const next: RawOverlay = { ...merged, revision: raw.revision + 1 }
      beforeWrite?.()
      this.#write(next)
      this.#logger?.warn?.(`[psyche][qq-overlay] ${action} 已写入，revision=${next.revision}`)
      return next.revision
    }
    const chained = this.#queue.then(run, run)
    // 队列本身不能被一次失败卡死：接住错误只为了让后续写入继续排队。
    this.#queue = chained.then(
      () => undefined,
      () => undefined,
    )
    return chained
  }

  /**
   * 原子替换：先写同目录临时文件再 rename。
   *
   * Windows 上 rename 覆盖已存在文件是允许的（Node 用 MoveFileEx 语义），
   * 所以不需要先删目标——先删会在断电窗口里丢配置。
   */
  #write(next: RawOverlay): void {
    const dir = dirname(this.#file)
    mkdirSync(dir, { recursive: true })
    const temp = `${this.#file}.tmp`
    writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8' })
    renameSync(temp, this.#file)
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

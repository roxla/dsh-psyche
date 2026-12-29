// P4-A-3：QQ 只读管理页的数据层。
//
// 这一层只做三件事：把桥的只读快照变成可脱敏的面板载荷、把日志放进一个有界的
// 内存环形缓冲、在**写入缓冲之前**完成脱敏。它不发送、不写库、不改桥的准入或
// 限频逻辑；桥仍然只负责通道与协议。
//
// 设计冻结：`docs/design/p4-a-3-admin-page.md`。

import { redactSecrets } from './secret-redact.js'
import type { QqProtocolStatus } from 'dsh-psyche-qq/business/qq-protocol-status'
export type { QqProtocolStatus } from 'dsh-psyche-qq/business/qq-protocol-status'
import { maskQqId } from 'dsh-psyche-qq'

export { maskQqId }

export type QqAdminLevel = 'info' | 'warn' | 'error'

export type QqAdminConnection = 'connected' | 'degraded' | 'disconnected' | 'unknown'

/** 只留最近 200 条；FIFO 覆盖，`seq` 单调递增。 */
export const QQ_LOG_LIMIT = 200

export interface QqLogEntry {
  seq: number
  at: string
  level: QqAdminLevel
  message: string
  /**
   * 结构化原因码（第 177 轮 / 3d）。只在调用方**确实带了** `reason` 时才有值；
   * 没有就是 undefined，界面显示「未记录」，绝不从 message 里反推。
   */
  reason?: string
  /** 结构化对象（脱敏后的联系人/群标识）；同样只认调用方传来的值。 */
  object?: string
}

/** 结构化附注：两者都会过 `redactQqLog`，空串/非字符串一律丢弃。 */
export interface QqLogExtra {
  reason?: string
  object?: string
}

/** 从日志 detail 里取结构化字段：只认明确的键，不做猜测。 */
export function logExtraFromDetail(detail: Record<string, unknown> | undefined): QqLogExtra {
  const extra: QqLogExtra = {}
  if (detail === undefined || detail === null) return extra
  const reason = detail.reason
  if (typeof reason === 'string' && reason !== '') extra.reason = reason
  for (const key of ['contactRef', 'object', 'target'] as const) {
    const value = detail[key]
    if (typeof value === 'string' && value !== '') {
      extra.object = value
      break
    }
  }
  return extra
}

/** 桥侧只读快照；仍含未脱敏的内部值，只在服务端使用。 */
export interface QqBridgeAdminSnapshot {
  running: boolean
  connection: QqAdminConnection
  protocol?: QqProtocolStatus
  accountOnline: boolean | null
  accountView?: string
  selfId: string | null
  nickname: string | null
  allowFromValid: boolean
  allowFromOwner: string | null
  allowFromExtra: string[]
  /** 当前生效的群白名单；空数组表示一个群都不采集。 */
  allowFromGroups: string[]
  counts: {
    received: number
    delivered: number
    sendErrors: number
    rejected: number
    rejectReplies: number
    rateLimitedDrops: number
    rejectSendErrors: number
    outOfScopeDrops: number
    contactSuppressed: number
  }
  lastHeartbeatAt: string | null
  lastMessageAt: string | null
  lastSentAt: string | null
  reconnect: {
    attempts: number
    mode: 'idle' | 'fast' | 'slow'
    lastAttemptAt: string | null
    nextAttemptAt: string | null
  }
}

export interface QqAdminPayload {
  ok: true
  enabled: boolean
  blockedReason?: string | null
  configuredProvider?: import('dsh-psyche-qq').QqConnectionProvider | 'invalid'
  /** 桥接启动失败的原因；`enabled: false` 且这里非空，说明是故障不是没开。 */
  startError?: string | null
  /** 启动失败累计次数。 */
  failedEpoch?: number
  connection: QqAdminConnection
  protocol?: QqProtocolStatus
  account: { uinMasked: string | null; nickname: string | null; online: boolean | null; view?: string }
  allowFrom: {
    ownerConfigured: boolean
    ownerMasked: string | null
    extraCount: number
    extraMasked: string[]
    /** 群白名单条数；和私聊放在同一张对象列表里展示。 */
    groupsCount: number
    groupsMasked: string[]
  }
  counts: QqBridgeAdminSnapshot['counts']
  activity: {
    lastHeartbeatAt: string | null
    lastMessageAt: string | null
    lastSentAt: string | null
  }
  /**
   * 重连状态。用户问「SnowLuma 到底在不在跑」时，看这里：
   * `attempts > 0 && lastAttemptAt !== null` 就说明插件正在敲门，没连上，
   * 也就是网关没监听——不是插件坏了、也不是白名单拒了。
   */
  reconnect: {
    attempts: number
    mode: 'idle' | 'fast' | 'slow'
    lastAttemptAt: string | null
    nextAttemptAt: string | null
  }
  logs: QqLogEntry[]
}

const LONG_NUMBER = /\b[1-9]\d{4,11}\b/g

/**
 * 日志脱敏。发生在进入环形缓冲之前，而不是 UI 渲染时；因此缓冲里也不留原文。
 * 正常文本保持原样（不做宽泛的「看起来像密钥」猜测）。
 */
export function redactQqLog(message: string): string {
  // 凭证类规则统一走 secret-redact（装配回执的 warnings 用的是同一份）；
  // 这里只多一步 QQ 特有的「长数字当号打码」。
  let text = redactSecrets(String(message))
  text = text.replace(LONG_NUMBER, (digits) => maskQqId(digits) ?? digits)
  return text
}

/** 有界日志缓冲；清屏由客户端完成，服务端不提供删除接口。 */
export class QqLogBuffer {
  readonly #limit: number
  #seq = 0
  // undefined 只用于宿主公共事件；桥未能证明归属时传 null，任何视图都不可读。
  #entries: { entry: QqLogEntry; view: string | null | undefined }[] = []

  constructor(limit: number = QQ_LOG_LIMIT) {
    this.#limit = Math.max(1, Math.floor(limit))
  }

  get size(): number {
    return this.#entries.length
  }

  push(level: QqAdminLevel, message: string, at: Date = new Date(), extra: QqLogExtra = {}, view?: string | null): QqLogEntry {
    const entry: QqLogEntry = {
      seq: ++this.#seq,
      at: at.toISOString(),
      level,
      message: redactQqLog(message),
    }
    // 结构化字段同样脱敏；空值不写键，避免界面上出现「原因码：」这种空行。
    if (typeof extra.reason === 'string' && extra.reason !== '') entry.reason = redactQqLog(extra.reason)
    if (typeof extra.object === 'string' && extra.object !== '') entry.object = redactQqLog(extra.object)
    this.#entries.push({ entry, view })
    if (this.#entries.length > this.#limit) this.#entries.splice(0, this.#entries.length - this.#limit)
    return entry
  }

  /** 返回副本；调用方不能借此改内部缓冲。 */
  snapshot(accountView?: string): QqLogEntry[] {
    return this.#entries
      .filter(({ view }) => view === undefined || (!!accountView && view === accountView))
      .map(({ entry }) => ({ ...entry }))
  }
}

export type QqConfigEventKind = 'applied' | 'recovered' | 'failed' | 'pending'

/**
 * 配置生命周期事件写进运行日志（第 116/8 轮，第 117/8 轮补 pending / recovered）。
 *
 * 单独抽出来是为了能用测试证明「轮询不会重复生成事件」：去重键是
 * `kind:revision:reason`，同一个键再来到直接丢弃；只有真的又走了一遍
 * （revision 变了，或结果从成功翻成失败）才追加一行。
 *
 * 四种事件对应页面四态：
 * - `applied`   保存成功且运行时已生效
 * - `recovered` 上一次应用失败，这次保存把它救回来了（成功的子集，但要分开记）
 * - `failed`    磁盘已写、运行时没接上
 * - `pending`   磁盘已写、运行时还没轮到（典型是桥未连接）
 *
 * 返回新签名，调用方把它存回自己的状态里。
 */
export function recordConfigEvent(
  buffer: QqLogBuffer,
  previousSignature: string,
  kind: QqConfigEventKind,
  revision: number,
  reason: string | null,
  at: Date = new Date(),
): string {
  const signature = `${kind}:${revision}:${reason ?? ''}`
  if (signature === previousSignature) return previousSignature
  const text = kind === 'applied'
    ? `[psyche][qq] 配置已应用 revision=${revision}`
    : kind === 'recovered'
      ? `[psyche][qq] 配置已恢复应用 revision=${revision}（${reason ?? '此前应用失败'}）`
      : kind === 'pending'
        ? `[psyche][qq] 配置已保存、尚未应用 revision=${revision}：${reason ?? '等待运行时'}` 
        : `[psyche][qq] 配置应用失败 revision=${revision}：${reason ?? '未知原因'}`
  const level = kind === 'failed' ? 'error' : kind === 'pending' ? 'warn' : 'info'
  // 原因码同时以结构化字段下发给界面（3d：行内详情要能直接显示，不解析正文）。
  buffer.push(level, text, at, reason === null ? {} : { reason })
  return signature
}

/** 服务端把 logger 的一次调用折成一行，再进缓冲。 */
export function formatQqLogLine(message: string, detail?: Record<string, unknown>): string {
  if (detail === undefined || detail === null) return String(message)
  try {
    return `${message} ${JSON.stringify(detail)}`
  } catch {
    return String(message)
  }
}

export function buildQqAdminPayload(input: {
  enabled: boolean
  blockedReason?: string | null
  configuredProvider?: QqAdminPayload['configuredProvider']
  /**
   * 桥接最近一次的启动错误。
   *
   * `enabled: false` 有两种原因——配置没开（正常）和构造函数抛错（故障）。
   * 区分它们只需要这一个字段，但过去面板只有 `enabled`，
   * 于是「启动失败」被显示成「QQ 通道没有启用」，用户按「没开」去查配置，
   * 永远查不到真正的报错。
   */
  startError?: string | null
  /** 启动失败累计次数，用来判断是不是反复失败。 */
  failedEpoch?: number
  snapshot: QqBridgeAdminSnapshot | null
  logs: QqLogEntry[]
}): QqAdminPayload {
  const snapshot = input.snapshot
  if (!input.enabled || snapshot === null) {
    return {
      ok: true,
      enabled: false,
      ...(input.configuredProvider ? { configuredProvider: input.configuredProvider } : {}),
      ...(input.blockedReason ? { blockedReason: input.blockedReason } : {}),
      startError: input.startError ?? null,
      failedEpoch: input.failedEpoch ?? 0,
      connection: 'unknown',
      account: { uinMasked: null, nickname: null, online: null },
      allowFrom: { ownerConfigured: false, ownerMasked: null, extraCount: 0, extraMasked: [], groupsCount: 0, groupsMasked: [] },
      counts: {
        received: 0,
        delivered: 0,
        sendErrors: 0,
        rejected: 0,
        rejectReplies: 0,
        rateLimitedDrops: 0,
        rejectSendErrors: 0,
        outOfScopeDrops: 0,
        contactSuppressed: 0,
      },
      activity: { lastHeartbeatAt: null, lastMessageAt: null, lastSentAt: null },
      reconnect: { attempts: 0, mode: 'idle', lastAttemptAt: null, nextAttemptAt: null },
      logs: input.logs.slice(),
    }
  }
  return {
    ok: true,
    enabled: true,
    ...(input.configuredProvider ? { configuredProvider: input.configuredProvider } : {}),
    connection: snapshot.connection,
    ...(snapshot.protocol === undefined ? {} : { protocol: snapshot.protocol }),
    account: {
      uinMasked: maskQqId(snapshot.selfId),
      nickname: snapshot.nickname,
      online: snapshot.accountOnline,
      ...(snapshot.accountView === undefined ? {} : { view: snapshot.accountView }),
    },
    allowFrom: {
      ownerConfigured: snapshot.allowFromOwner !== null && snapshot.allowFromOwner.trim() !== '',
      ownerMasked: maskQqId(snapshot.allowFromOwner),
      extraCount: snapshot.allowFromExtra.length,
      extraMasked: snapshot.allowFromExtra.map((id) => maskQqId(id) ?? '***'),
      groupsCount: snapshot.allowFromGroups.length,
      groupsMasked: snapshot.allowFromGroups.map((id) => maskQqId(id) ?? '***'),
    },
    counts: { ...snapshot.counts },
    activity: {
      lastHeartbeatAt: snapshot.lastHeartbeatAt,
      lastMessageAt: snapshot.lastMessageAt,
      lastSentAt: snapshot.lastSentAt,
    },
    reconnect: snapshot.reconnect,
    logs: input.logs.slice(),
  }
}

export type QqQuotaScope = 'private' | 'group'
export type QqQuotaPeriod = 'minute' | 'hour' | 'day'

/** 额度对象键：登录账号 + 私聊/群聊 + 对象稳定 ID（群取群号，同群共用）。 */
export interface QqQuotaTarget {
  accountId: string
  scope: QqQuotaScope
  objectId: string
}

/** 三周期上限；`null` = 该周期不限。 */
export interface QqQuotaLimits {
  maxPerMinute: number | null
  maxPerHour: number | null
  maxPerDay: number | null
}

/**
 * 预占的结果。`reused` 表示同投递键已有行（幂等命中），没有新扣一次。
 *
 * `claimToken` 是这一轮预占的领取凭据（Schema v48）：派发与放弃都必须带上它。
 * 幂等命中且原行仍在 `reserved` 时返回 `null`——凭据已被上一次领取拿走，
 * 同一个 key 的重复 `reserve` 不能把别人的凭据再递出来。
 */
export type QqQuotaReserveResult =
  | { ok: true; reservationId: string; reused: boolean; state: string; claimToken: string | null }
  | { ok: false; reason: 'quota-exceeded'; period: QqQuotaPeriod }

/**
 * 派发许可的结果。只有 `granted: true` 才允许外发一次。
 *
 * `quota-exceeded` 是第 187 轮要求分开的那一类：派发时重核三窗发现已满，
 * 它与「回复时段关闭」不是一回事，诊断要能分辨。
 */
export type QqQuotaDispatchResult =
  | { granted: true; reservationId: string }
  | { granted: false; reason: 'not-reserved' | 'expired' | 'window-closed' | 'revoked' | 'quota-exceeded' | 'stale-executor' | 'stale-claim'; period?: QqQuotaPeriod }

export type QqQuotaSettleOutcome = 'sent' | 'released' | 'unknown'

/**
 * 普通回复的投递键（第 188 轮第 1 条）。
 *
 * 由「登录账号 + 私聊/群聊 + 对象稳定 ID + 已验证的入站 message_id + 用途 + 段号」组成：
 * 同一条入站消息的回复被重试时键不变，账本据此只授予一次派发许可。
 * 段号留给将来的长文本/图片拆分（首条拆分路径接入时逐段递增）。
 */
export function qqReplyDeliveryKey(input: {
  accountId: string
  kind: 'private' | 'group'
  peerId: string
  inReplyTo: string
  purpose?: string
  segment?: number
}): string {
  const purpose = input.purpose ?? 'reply'
  const segment = input.segment ?? 0
  return `${input.accountId}|${input.kind}|${input.peerId}|in${input.inReplyTo}|${purpose}|s${segment}`
}

/**
 * 把「既有小时上限 + 新增分钟/每日」合成三周期。
 *
 * 配置优先级见契约 §6.2：`unlimited` 覆盖既有小时值；缺项按缺省（继承）处理。
 */
export function resolveQqQuotaLimits(input: {
  maxPerHour?: number | null
  quota?: { mode: 'limited' | 'unlimited'; maxPerMinute?: number; maxPerDay?: number } | null
}): QqQuotaLimits {
  if (input.quota?.mode === 'unlimited') {
    return { maxPerMinute: null, maxPerHour: null, maxPerDay: null }
  }
  return {
    maxPerMinute: input.quota?.maxPerMinute ?? null,
    maxPerHour: input.maxPerHour ?? null,
    maxPerDay: input.quota?.maxPerDay ?? null,
  }
}

/** Narrow host port. The bridge never opens or owns the quota database. */
export interface QqQuotaPort {
  setTimeZone(timeZone: string): void
  nextDeliveryId(): string
  used(target: QqQuotaTarget, period: QqQuotaPeriod): number
  nextAvailableAt(target: QqQuotaTarget, period: QqQuotaPeriod, limit?: number | null): number
  reserve(input: { target: QqQuotaTarget; deliveryKey: string; limits: QqQuotaLimits;
    reservationId?: string; purpose?: 'reply' | 'reminder' }): QqQuotaReserveResult
  dispatch(reservationId: string, options: { limits: QqQuotaLimits; claimToken: string;
    beforeDispatch?: () => 'ok' | 'revoked' | 'window-closed' }): QqQuotaDispatchResult
  settle(reservationId: string, outcome: QqQuotaSettleOutcome, reason: string): boolean
  abandon(reservationId: string, reason: string, claimToken: string): boolean
}

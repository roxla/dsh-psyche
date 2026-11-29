/**
 * QQ-UI-2e BL-04：采集入口的统一闸门。
 *
 * 问题：黑名单最初只加在「桥接入站」那一处，GHOST 补采与 Recovery Scanner
 * 是另外两条独立的写入口，它们直接调 `core.capture()`。名单改了，这两条路
 * 仍然会把被拉黑对象的新消息写进库——权限只在一个入口生效，等于没生效。
 *
 * 这里只做一件事：给定一条待写事件与「当前是否允许」，判断是否应当跳过。
 * 判定收在一个纯函数里，避免三条入口各写一遍、日后又漂移。
 */
export interface QqCaptureCandidate {
  /** QQ 号（稳定用户身份）；非 QQ 平台或匿名事件为 null。 */
  stableUserId: string | null
  /** 事件自身发生时间（ISO）；缺失或不可解析视为「无法证明属于新授权周期」。 */
  capturedAt?: string | null
}

export type QqCaptureSkipReason = 'access-revoked' | 'before-regrant'

/**
 * 返回 null 表示放行；返回跳过原因表示这条事件不得落库。
 *
 * `isAllowed` 在调用时必须取自运行时生效快照（白名单 ∧ ¬黑名单 ∧ ¬已撤权），
 * 不能拿磁盘配置推断——磁盘可能已写、运行时还没应用（见 6a 的 appliedRevision）。
 *
 * `captureNotBefore` 是该对象的采集时间下界：解除黑名单并显式重新授权时写入。
 * 只判「当前允许」是不够的——拒绝期间的消息仍在宿主持久化日志里，回扫时状态已
 * 变成允许，会把它们补采进来。早于或等于下界的一律拒；时间戳缺失也无法证明
 * 属于新授权周期，同样拒（宁可漏采，不可错采）。
 */
export function skipCaptureForBlocked(
  candidate: QqCaptureCandidate,
  isAllowed: ((stableUserId: string) => boolean) | null,
  captureNotBefore?: string | null,
): QqCaptureSkipReason | null {
  const userId = candidate.stableUserId
  if (!userId || !isAllowed) return null
  if (!isAllowed(userId)) return 'access-revoked'
  if (captureNotBefore) {
    const floor = Date.parse(captureNotBefore)
    if (Number.isFinite(floor)) {
      const at = candidate.capturedAt ? Date.parse(candidate.capturedAt) : Number.NaN
      if (!Number.isFinite(at) || at <= floor) return 'before-regrant'
    }
  }
  return null
}

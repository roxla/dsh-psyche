/**
 * 严格时间解析（P0-C）。
 *
 * `Date.parse()` 不返回 NaN **不代表**输入合法且无歧义：它会接受 `2026-02-30`、接受只有日期的
 * `2026-11-26`、还会把无时区的时间按本地时区解释。摘要归属需要的是「这一行的时间能证明是哪一刻」，
 * 所以这里只认一种形状：**完整日期时间 + 显式时区**，并做字段范围与日历回环校验。
 *
 * 允许的输入：`2026-11-26T05:30:00Z`、`2026-11-26T13:30:00+08:00`、`2026-11-26T05:30:00.123Z`。
 * 返回 UTC 毫秒；不合法返回 `null`。
 */
export function parseIsoInstant(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const matched =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (matched === null) return null
  const year = Number(matched[1])
  const month = Number(matched[2])
  const day = Number(matched[3])
  const hour = Number(matched[4])
  const minute = Number(matched[5])
  const second = Number(matched[6])
  const fraction = matched[7]
  const zone = matched[8] ?? ''
  if (month < 1 || month > 12) return null
  if (day < 1 || day > 31) return null
  if (hour > 23 || minute > 59 || second > 59) return null

  const millis = fraction === undefined ? 0 : Number(fraction.padEnd(3, '0'))
  let offsetMinutes = 0
  if (zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3))
    const offsetMinute = Number(zone.slice(4, 6))
    if (offsetHour > 23 || offsetMinute > 59) return null
    const sign = zone.startsWith('-') ? -1 : 1
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute)
  }

  const wall = Date.UTC(year, month - 1, day, hour, minute, second, millis)
  const check = new Date(wall)
  // 回环校验：2 月 30 日会被 Date 滚到 3 月 2 日，这里拦下来。
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null
  }
  return wall - offsetMinutes * 60_000
}

/**
 * 平台词表的规范形（P0-C / C2-1a）。
 *
 * 生产采集把 DSH 桌面会话写成 `dsh-session`（`DSH_PLATFORM`），绑定行写的是 `desktop`。
 * 两者指同一件事，所以规范化时压成同一个值；QQ 的两个平台保持原样（必须与桌面隔离）。
 */
export function normalizePlatform(value: unknown): string {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'dsh-session') return 'desktop'
  return text
}

/** ISO 毫秒的 UTC 形状（采集侧统一写 `new Date(ms).toISOString()`）。 */
export function toIsoInstant(millis: number): string {
  return new Date(millis).toISOString()
}

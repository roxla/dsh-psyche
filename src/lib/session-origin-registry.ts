/**
 * 会话归属分类（GPT 第 132/8 轮冻结口径）。
 *
 * 三态，不允许把「未登记」当成 Desktop：
 * - `qq-group`：插件登记的 QQ 群模拟会话 → 强制排除
 * - `desktop` ：可证明属于桌面端的会话 → 允许按桌面规则补采
 * - `unknown` ：其余一切 → 禁止自动补采（fail-closed）
 *
 * 禁止用 QQ 会话 ID 前缀、工作区名称、「不在 QQ 登记表里」或「出现在
 * capture.allowSessions 里」当作 Desktop 证据。
 */
export type SessionOrigin = 'qq-group' | 'desktop' | 'unknown'

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const DESKTOP_SESSIONS_FILE = 'desktop-sessions.txt'

export interface DesktopSessionsRead {
  ok: boolean
  ids: string[]
}

/**
 * 读 Desktop 归属登记表。与 QQ 登记表同一条 fail-closed 口径：
 * 读不出来 / 状态目录不是目录 → ok=false，调用方必须停掉补采扫描，
 * 而不是把「读不到」当成「一个 Desktop 会话都没有」继续按配置放行。
 */
export function readDesktopSessions(stateDir: string | null): DesktopSessionsRead {
  if (!stateDir) return { ok: false, ids: [] }
  try {
    if (!statSync(stateDir).isDirectory()) return { ok: false, ids: [] }
  } catch {
    // 目录还不存在：等价于「尚未登记任何 Desktop 会话」，是可读的空表。
  }
  const file = join(stateDir, DESKTOP_SESSIONS_FILE)
  if (!existsSync(file)) return { ok: true, ids: [] }
  try {
    const ids = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    return { ok: true, ids: Array.from(new Set(ids)) }
  } catch {
    return { ok: false, ids: [] }
  }
}

export interface BackfillAllowlist {
  /** 允许补采的会话；空数组表示「一个都不采」 */
  allow: string[]
  /** 为 true 时调用方必须整体停用该扫描器（空 allowSessions 在旧语义里是「全部」） */
  disabled: boolean
  /** 因为归属不可证而被排除的会话（用于日志/诊断，不含 QQ 登记表内容） */
  unknown: string[]
}

export function classifySessionOrigin(
  qqGroupIds: readonly string[],
  desktopIds: readonly string[],
  sessionId: string,
): SessionOrigin {
  if (qqGroupIds.includes(sessionId)) return 'qq-group'
  if (desktopIds.includes(sessionId)) return 'desktop'
  return 'unknown'
}

/**
 * 把「配置里想采的会话」收敛成「归属可证、且不是 QQ」的允许表。
 * - 配置为空：只采已登记为 desktop 的会话（旧语义「空=全部」在归属不明时不能沿用）
 * - 配置非空：取配置与 desktop 登记的交集
 * 结果为空时返回 disabled=true，避免调用方把空表当「全部」。
 *
 * 注意：这里不修改用户配置，只在运行时收敛扫描范围。
 */
export function resolveBackfillAllowlist(
  configured: readonly string[],
  qqGroupIds: readonly string[],
  desktopIds: readonly string[],
): BackfillAllowlist {
  const wanted = configured.length > 0 ? configured : desktopIds
  const allow: string[] = []
  const unknown: string[] = []
  for (const sessionId of wanted) {
    if (allow.includes(sessionId)) continue
    const origin = classifySessionOrigin(qqGroupIds, desktopIds, sessionId)
    if (origin === 'desktop') allow.push(sessionId)
    else if (origin === 'unknown') unknown.push(sessionId)
    // qq-group：既不进 allow，也不需要对调用方解释（登记表本身即证据）
  }
  return { allow, disabled: allow.length === 0, unknown }
}

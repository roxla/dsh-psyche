/**
 * 撤权后「待复查会话」记账（BL-07-C）。
 *
 * 为什么是记账而不是清理：宿主 `workspaceController` 只有 unarchiveSession，
 * 没有 removeSession / archiveSession（第 135/8 轮已确认），插件无法把会话从
 * 工作区摘掉或归档。硬造一套删除逻辑会变成第二个事实来源，所以这里只登记
 * 「哪些对象在撤权时可能留下需要人工复查的会话」，由桌面端提示用户处理。
 *
 * 三件事必须成立（GPT 第 137 轮方案 A 的配套条件）：
 * 1. **幂等去重**：同一个对象重复撤权只留一条待复查，不刷屏；
 * 2. **重启保留**：状态全在文件里，进程重启后 read 仍看得到；
 * 3. **写失败可见**：`onError` 把失败交给调用方打日志——只 return false 等于静默丢账。
 * 需要撤销时追加一条「已结清」标记而不是改写整表：追加不会和并发的登记行互相覆盖。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const QQ_SESSION_CLEANUP_FILE = 'qq-session-cleanup.txt'

export interface QqSessionCleanupEntry {
  /** 被撤权的稳定 QQ 号（私聊）或群号；群会话也可能记会话 id（归属未知时）。 */
  target: string
  kind: 'private' | 'group'
  reason: string
  at: string
}

/** 结清标记：`pending` 是默认值，`cleared` 表示该对象已重新授权、不再提示。 */
type CleanupState = 'pending' | 'cleared'

interface CleanupLine extends QqSessionCleanupEntry {
  state: CleanupState
}

export type QqSessionCleanupError = (message: string) => void

export function qqSessionCleanupPath(stateDir: string): string {
  return join(stateDir, QQ_SESSION_CLEANUP_FILE)
}

const lineKey = (entry: { target: string; kind: 'private' | 'group' }): string =>
  `${entry.kind}\u0000${entry.target}`

function appendLine(stateDir: string, line: CleanupLine): boolean {
  mkdirSync(stateDir, { recursive: true })
  appendFileSync(qqSessionCleanupPath(stateDir), `${JSON.stringify(line)}\n`, 'utf8')
  return true
}

/** 读原始行并按「登记 / 结清」折叠成当前仍然待复查的对象。 */
function readPending(stateDir: string | null): { ok: boolean; entries: QqSessionCleanupEntry[] } {
  if (!stateDir) return { ok: true, entries: [] }
  const file = qqSessionCleanupPath(stateDir)
  if (!existsSync(file)) return { ok: true, entries: [] }
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return { ok: false, entries: [] }
  }
  const pending = new Map<string, QqSessionCleanupEntry>()
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let parsed: Partial<CleanupLine>
    try {
      parsed = JSON.parse(trimmed) as Partial<CleanupLine>
    } catch {
      continue
    }
    if (typeof parsed.target !== 'string' || parsed.target.length === 0) continue
    if (parsed.kind !== 'private' && parsed.kind !== 'group') continue
    const entry: QqSessionCleanupEntry = {
      target: parsed.target,
      kind: parsed.kind,
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'access-revoked',
      at: typeof parsed.at === 'string' ? parsed.at : '',
    }
    if (parsed.state === 'cleared') {
      pending.delete(lineKey(entry))
      continue
    }
    // 同一对象只保留最早那条：等待人工复查的「从什么时候开始」不该被后来的重复撤权刷新。
    if (!pending.has(lineKey(entry))) pending.set(lineKey(entry), entry)
  }
  return { ok: true, entries: [...pending.values()] }
}

/**
 * 登记一条待复查。返回 false 表示没写成；`onError` 已经拿到可展示的原因，
 * 调用方应当把它打进日志/诊断，而不是只留一个布尔。
 */
export function queueSessionCleanup(
  stateDir: string | null,
  entry: QqSessionCleanupEntry,
  onError?: QqSessionCleanupError,
): boolean {
  if (!stateDir) {
    onError?.('待复查记账失败：没有状态目录，无法落盘')
    return false
  }
  const current = readPending(stateDir)
  if (!current.ok) {
    // 读不出旧表时宁可多写一行也不能丢这次撤权——去重退化成尽力而为。
    onError?.('待复查记账：旧表不可读，已按新增一行记录')
  } else if (current.entries.some((item) => lineKey(item) === lineKey(entry))) {
    return true
  }
  try {
    appendLine(stateDir, { ...entry, state: 'pending' })
    return true
  } catch (error) {
    onError?.(`待复查记账失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/**
 * 结清待复查（对象重新授权、补挂成功之后）。不存在也返回 true——「没有待办」本身就是
 * 期望状态，重复调用是安全的。
 */
export function clearSessionCleanup(
  stateDir: string | null,
  target: { target: string; kind: 'private' | 'group' } | Array<{ target: string; kind: 'private' | 'group' }>,
  onError?: QqSessionCleanupError,
): boolean {
  if (!stateDir) {
    onError?.('待复查结清失败：没有状态目录，无法落盘')
    return false
  }
  const list = Array.isArray(target) ? target : [target]
  const at = new Date().toISOString()
  const current = readPending(stateDir)
  let all = true
  for (const item of list) {
    // 没有待办就不写墓碑：补挂成功是常态，每次都追加会让记账文件只增不减。
    if (current.ok && !current.entries.some((entry) => lineKey(entry) === lineKey(item))) continue
    try {
      appendLine(stateDir, { ...item, reason: 're-authorized', at, state: 'cleared' })
    } catch (error) {
      all = false
      onError?.(`待复查结清失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return all
}

/**
 * 供诊断页读的当前待复查清单（已结清的不再出现）。
 * 读不到的条目直接丢弃：记账损坏不应阻断诊断页。
 */
export function readSessionCleanup(stateDir: string | null): QqSessionCleanupEntry[] {
  return readPending(stateDir).entries
}

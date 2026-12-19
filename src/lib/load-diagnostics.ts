import { CODE, type OpLogger } from 'dsh-psyche-core'
import type { PersonaProjection } from './persona-runtime.js'

const knownCodes = new Set<string>([
  ...Object.values(CODE), 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EIO', 'ENOSPC',
  'ERR_SQLITE_ERROR', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_CORRUPT', 'SQLITE_READONLY',
])

// Only emit known reason codes. A thrown message may contain a raw query, file path or identity.
function errorCode(error: unknown): string {
  try {
    const code = (error as { code?: unknown } | null)?.code
    if (typeof code === 'string' && knownCodes.has(code)) return code
    if (error instanceof SyntaxError) return 'invalid-format'
  } catch { /* An opaque error still gets a stage and outcome. */ }
  return 'read-failed'
}

type Sink = { warn?(message: string): void; error?(message: string): void }
type Stage = '初始化' | '备份恢复' | '人格校验' | '人格加载' | '人格同步' | '运行时' |
  '记忆库' | '记忆索引' | '记忆回执' | '结构化召回' | '原话召回' | '历史清理' | '记忆复核' | '上下文组装'

const startupStages = new Set<Stage>(['初始化', '备份恢复', '人格校验', '人格同步', '记忆库', '运行时'])

// The setup page is Owner-only. Only these fixed-format startup events belong there.
export function startupDiagnostics(log: OpLogger) {
  return log.entries({ level: 'error' })
    .filter(entry => startupStages.has(entry.scope as Stage) && entry.message.endsWith(' · 暂停运行'))
    .slice(-4).reverse()
}

export function createLoadDiagnostics(log: OpLogger, host?: Sink) {
  const recent = new Map<Stage, Map<string, number>>()
  function reset(stage?: Stage) {
    if (stage) recent.delete(stage)
    else recent.clear()
  }
  function report(stage: Stage, reason: string, outcome: string, error?: unknown) {
    const level = outcome === '阻止发送' || outcome === '暂停运行' ? 'error' : 'warn'
    const code = error === undefined ? '' : ' · ' + errorCode(error)
    const message = reason + code + ' · ' + outcome
    const messages = recent.get(stage) ?? new Map<string, number>()
    const previous = messages.get(message)
    const now = Date.now()
    if (previous !== undefined && now >= previous && now - previous < 30_000) return
    messages.delete(message)
    if (messages.size >= 32) messages.delete(messages.keys().next().value!)
    messages.set(message, now)
    recent.set(stage, messages)
    log.push(level, stage, message)
    try { host?.[level]?.('[psyche][' + stage + '] ' + message) } catch { /* Keep the local entry. */ }
  }
  function persona(result: PersonaProjection) {
    if (result.status === 'ready' || result.status === 'disabled') {
      recent.delete('人格加载')
      return
    }
    report('人格加载', result.status + ' · ' + (result.reason ?? 'unknown'), '跳过人格注入')
  }
  return { report, persona, reset }
}

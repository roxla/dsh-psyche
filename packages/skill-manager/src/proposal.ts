import { createHash } from 'node:crypto'
import { approved, type Deployment } from './deployment.js'
import { digestManifest } from './bundle.js'
import type { createFeedback } from './feedback.js'

type Suggestion = ReturnType<ReturnType<typeof createFeedback>['candidates']>[number]

const refinements = {
  trigger: ['先确认用户明确要求执行这项任务。仅讨论操作方法时，给出说明即可。', '用户询问操作方法，尚未请求执行。'],
  precondition: ['先核对本步所需的输入、范围和授权。缺少必要条件时暂停并说明缺项。', '参数齐全，但授权只覆盖另一个对象。'],
  order: ['核对前置步骤的完成证据后再继续。前置步骤仍在执行时等待其结果。', '上一项已提交，完成回执尚未返回。'],
  recovery: ['中断后先核对实际结果。结果未知时保留待核对状态，避免重复执行。', '请求超时，服务端可能已经完成操作。'],
  acceptance: ['用可读回的实际结果核对目标。缺少证据时标记待验证。', '命令成功退出，但目标产物缺失。'],
} as const

// A patch targets a single plain instruction line in the active signed version.
// Feedback carries only the line digest. User text never becomes an instruction.
export function propose(deployment: Deployment, suggestion: Suggestion) {
  const { name, version, sha256, step, aspect } = suggestion
  const active = approved(deployment).find(item => item.name === name &&
    item.metadata.version === version && item.metadata.sha256 === sha256)
  if (!active) return
  const [insert, counterexample] = refinements[aspect]
  const lines = active.content.split('\n')
  if (active.content.includes(insert) || lines.some(line => /^\s*(?:```|~~~)/.test(line))) return
  const matches = lines.flatMap((line, index) =>
    line.trim() && createHash('sha256').update(line.trim()).digest('hex') === step ? [index] : [])
  if (matches.length !== 1) return
  const index = matches[0]
  const target = lines[index]
  if (/^(?:\s|[#>|<]|---)/.test(target) || target.length > 512) return
  const record = deployment.versions.find(item => item.name === name && item.sha256 === sha256)!
  const bytes = Buffer.from(record.document, 'base64url')
  const source = bytes.toString('utf8').split('\n')
  const line = index + 4
  const ending = source[line].endsWith('\r') || source[line - 1].endsWith('\r') ? '\r' : ''
  source.splice(line, 0, insert + ending)
  const document = Buffer.from(source.join('\n'))
  if (document.length > 65536) return
  const candidate = digestManifest(new Map([['SKILL.md', document]]), new Set()).sha256
  if (deployment.revoked.includes(candidate) || deployment.versions.some(item => item.sha256 === candidate)) return
  return { name, current:sha256, candidate, version, aspect, step, beforeLine:line + 1, insert, counterexample,
    state:'review-only' as const, document:document.toString('base64url') }
}

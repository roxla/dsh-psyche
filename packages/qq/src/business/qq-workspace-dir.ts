/**
 * QQ 聊天工作区目录的持久化覆盖值（QQ-UI-6c 第 1 项）。
 *
 * 工作区目录实际来自宿主配置 `qq.cwd`，插件改不动宿主配置；6b 退役控制中心时把
 * 「工作区位置设置」一起删了，页面上只剩只读展示。这里按 SnowLuma 目录的同一套做法
 * 补一个覆盖文件：管理页写入 → 启动时优先读它。
 *
 * 边界（页面上也要写清）：
 * - 只影响**此后新建**的 QQ 会话；已在旧目录的会话按会话 header 的 cwd 归属，不搬家。
 * - 改完要重启宿主才生效——目录在启动时解析一次，桥接与工作区卡用的是同一个值。
 * - 空串表示「没有覆盖」，回落到 `qq.cwd`，再回落到「磁盘上已有 QQ 会话的目录」。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const QQ_WORKSPACE_DIR_FILE = 'workspace-dir.txt'

/** 读不到或空文件都回空串（「没有覆盖」），不抛错——启动路径不该被一个提示文件带崩。 */
export function readQqWorkspaceDirFile(stateDir: string): string {
  const file = join(stateDir, QQ_WORKSPACE_DIR_FILE)
  if (!existsSync(file)) return ''
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

/** 写入即落盘；空串表示清除（写空文件，不留只有换行的假路径）。 */
export function writeQqWorkspaceDirFile(stateDir: string, dir: string): void {
  mkdirSync(stateDir, { recursive: true })
  const value = dir.trim()
  writeFileSync(join(stateDir, QQ_WORKSPACE_DIR_FILE), value === '' ? '' : `${value}\n`, { encoding: 'utf8' })
}

/**
 * 校验用户输入的目录：空串＝清除覆盖；必须全限定（宿主 `workspace/create` 会先
 * realpath，相对路径直接报 `Workspace path is not fully qualified`）；长度设上限。
 */
export function normalizeQqWorkspaceDir(raw: string): { ok: true; dir: string } | { ok: false; error: string } {
  const value = raw.trim()
  if (value === '') return { ok: true, dir: '' }
  if (!isAbsolute(value)) return { ok: false, error: 'workspace-dir-not-absolute' }
  if (value.length > 512) return { ok: false, error: 'workspace-dir-too-long' }
  return { ok: true, dir: value }
}

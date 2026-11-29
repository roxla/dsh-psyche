/**
 * SnowLuma 安装目录的**唯一持久化位置**（QQ-UI-2c 收尾）。
 *
 * 为什么单独抽出来：目录原先有两个写入者——控制中心写 `stateDir/snowluma-dir.txt`，
 * 宿主只把值放在内存变量里。两边读是同一个 `inspectSnowlumaDir`，所以「读路径统一」成立，
 * 但「写所有权」不成立：宿主重启丢覆盖值、控制中心重启读回旧文件，就会出现
 * 页面显示 A 目录、桥接实际用 B 目录。第 116/8 轮要求把写入也统一，故收敛到这一个文件。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SNOWLUMA_DIR_FILE = 'snowluma-dir.txt'

/** 读不到或空文件都回空串（「未配置」），不抛错——启动路径不该因为一个提示文件失败。 */
export function readSnowlumaDirFile(stateDir: string): string {
  const file = join(stateDir, SNOWLUMA_DIR_FILE)
  if (!existsSync(file)) return ''
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

/** 写入即落盘；空串表示清除（写空文件，不留下一个只有换行的假路径）。 */
export function writeSnowlumaDirFile(stateDir: string, dir: string): void {
  mkdirSync(stateDir, { recursive: true })
  const value = dir.trim()
  writeFileSync(join(stateDir, SNOWLUMA_DIR_FILE), value === '' ? '' : `${value}\n`, { encoding: 'utf8' })
}

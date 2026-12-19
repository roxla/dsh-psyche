/**
 * UI-6c 第 ③ 项：用 Windows 原生文件夹选择器挑一个目录（SnowLuma 目录）。
 *
 * 为什么走「临时文件 + 轮询」而不是同步等待：原生对话框是模态的，插件不能在 HTTP 请求里
 * 阻塞几十秒等用户点完；所以「开始」只负责起一个后台进程并立刻返回句柄，页面拿句柄轮询。
 *
 * 三条纪律（第 206 轮批准）：
 * 1. 每次请求独立：一个句柄对应一个临时目录，完成 / 取消 / 超时都清理，互不干扰；
 * 2. 只回填不提交：这里只把路径交回页面，保存仍走既有 `snowlumaSetDir`；
 * 3. 失败不静默：取消、超时、脚本报错各有明确状态，页面据此保留原值。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type QqPickState = 'pending' | 'done' | 'cancelled' | 'timeout' | 'failed'

export interface QqPickResult {
  state: QqPickState
  dir?: string
  error?: string
}

/** 原生选择器最多等这么久；超时按「取消」处理并清理，不留后台进程。 */
export const QQ_PICK_TIMEOUT_MS = 120_000

type SpawnLike = (
  command: string,
  args: string[],
  options?: { detached?: boolean; stdio?: 'ignore' },
) => { unref?: () => void; kill?: () => void; once?: (event: string, listener: () => void) => void }

interface Tracked {
  dir: string
  startedAt: number
  pid: unknown
  /** 子进程退出时刻；退出后仍没有结果，说明它根本没把对话框打开。 */
  exitedAt?: number
}

/**
 * 宿主是 GUI 进程，PATH 与终端里不同：`powershell.exe` 可能解析不到（spawn 异步失败，
 * 对话框永远不出现）。所以先用绝对路径试 Windows PowerShell，再退回 PATH 上的名字。
 */
export function resolvePowerShellPath(
  options: { systemRoot?: string; exists?: (path: string) => boolean } = {},
): string {
  const systemRoot = options.systemRoot ?? process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const exists = options.exists ?? existsSync
  const absolute = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return exists(absolute) ? absolute : 'powershell.exe'
}

const PICK_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'try {',
  '  Add-Type -AssemblyName System.Windows.Forms | Out-Null',
  '  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
  '  $dialog.Description = "选择 QQ 聊天工作区目录"',
  '  $dialog.ShowNewFolderButton = $true',
  '  # 宿主是无窗口进程拉起这个脚本的：不给 owner 时对话框可能落在其它窗口后面，',
  '  # 看起来就像「点了没反应」。用一个最小化的置顶窗体当 owner，把对话框带到前台。',
  '  $owner = New-Object System.Windows.Forms.Form',
  '  $owner.TopMost = $true',
  '  $owner.ShowInTaskbar = $false',
  '  $owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized',
  '  $owner.Show()',
  '  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {',
  '    [IO.File]::WriteAllText($args[0], $dialog.SelectedPath)',
  '  } else {',
  '    [IO.File]::WriteAllText($args[0], "")',
  '  }',
  '} catch {',
  '  # 失败要能看见：宿主把 stderr 丢了，所以把错误写进第二个参数指向的文件。',
  '  [IO.File]::WriteAllText($args[1], $_.Exception.Message)',
  '}',
].join('\n')

export class QqDirPicker {
  readonly #baseDir: string
  readonly #spawn: SpawnLike
  readonly #now: () => number
  readonly #command: string
  readonly #tracked = new Map<string, Tracked>()
  #seq = 0

  constructor(options: { spawn: SpawnLike; now?: () => number; baseDir?: string; command?: string }) {
    this.#spawn = options.spawn
    this.#now = options.now ?? (() => Date.now())
    this.#baseDir = options.baseDir ?? tmpdir()
    this.#command = options.command ?? resolvePowerShellPath()
  }

  /**
   * 起一个选择器。返回句柄；调用方拿它轮询。
   * 脚本写 `out.txt`：有内容＝选中，空串＝取消，文件不存在＝仍在等或失败。
   */
  start(): { id: string } {
    const dir = mkdtempSync(join(this.#baseDir, 'qq-pick-'))
    const outFile = join(dir, 'out.txt')
    const errFile = join(dir, 'err.txt')
    const scriptFile = join(dir, 'pick.ps1')
    // 必须带 BOM：Windows PowerShell 5.1 读 `-File` 脚本时没有 BOM 就按系统 ANSI(GBK) 解码，
    // 脚本里的中文会把字符串引号吃掉，整段解析失败、连 catch 都进不去（表现就是「点了没反应」）。
    writeFileSync(scriptFile, `\uFEFF${PICK_SCRIPT}`, 'utf8')
    const child = this.#spawn(
      this.#command,
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, outFile, errFile],
      // 不能用 detached：实测 Windows 上 detached + stdio:'ignore' 起 powershell.exe 会立刻退，
      // 脚本一个字都没跑（没有对话框、没有 out.txt）。普通分离 + unref 就够，宿主不会等它。
      { stdio: 'ignore' },
    )
    child.unref?.()
    this.#seq += 1
    const id = `pick-${this.#now()}-${this.#seq}`
    const entry: Tracked = { dir, startedAt: this.#now(), pid: child }
    // 进程直接退出却没写结果 = 对话框没打开（脚本没跑起来或 PowerShell 不可用）。
    // 记下退出时刻，轮询据此立刻给出失败，而不是干等到 120 秒。
    child.once?.('exit', () => {
      entry.exitedAt = this.#now()
    })
    this.#tracked.set(id, entry)
    // 顺手清掉过期的句柄，避免临时目录堆积。
    this.#sweep()
    return { id }
  }

  /** 轮询一次。终结态会立刻清理临时目录（返回值已经读出来了）。 */
  poll(id: string): QqPickResult {
    const entry = this.#tracked.get(String(id ?? ''))
    if (entry === undefined) return { state: 'failed', error: 'pick-not-found' }
    const outFile = join(entry.dir, 'out.txt')
    let text: string | null = null
    try {
      text = readFileSync(outFile, 'utf8')
    } catch {
      text = null
    }
    if (text !== null) {
      this.#finish(id)
      const picked = text.trim()
      if (picked === '') return { state: 'cancelled' }
      return { state: 'done', dir: picked }
    }
    // 脚本报错时宿主看不到 stderr：它把原因写进 err.txt，这里原样回给页面。
    let failure: string | null = null
    try {
      failure = readFileSync(join(entry.dir, 'err.txt'), 'utf8').trim()
    } catch {
      failure = null
    }
    if (failure !== null && failure !== '') {
      this.#finish(id)
      return { state: 'failed', error: failure }
    }
    if (entry.exitedAt !== undefined) {
      // 退出时两个文件都没写：进程根本没跑到对话框（多半是 PowerShell 起不来）。
      this.#finish(id)
      return { state: 'failed', error: 'picker-exited-without-result' }
    }
    if (this.#now() - entry.startedAt > QQ_PICK_TIMEOUT_MS) {
      this.#finish(id, true)
      return { state: 'timeout', error: 'pick-timeout' }
    }
    return { state: 'pending' }
  }

  /** 测试与「页面关了」时显式收尾。 */
  cancel(id: string): void {
    this.#finish(id, true)
  }

  #finish(id: string, kill = false): void {
    const entry = this.#tracked.get(id)
    if (entry === undefined) return
    this.#tracked.delete(id)
    if (kill) {
      try {
        (entry.pid as { kill?: () => void }).kill?.()
      } catch {
        // 进程可能早就退出了，杀不掉不算错误。
      }
    }
    try {
      rmSync(entry.dir, { recursive: true, force: true })
    } catch {
      // Windows 上偶发占用：下次 #sweep 再清，不影响这次结果。
    }
  }

  #sweep(): void {
    for (const [id, entry] of this.#tracked) {
      if (this.#now() - entry.startedAt > QQ_PICK_TIMEOUT_MS) this.#finish(id, true)
    }
  }
}

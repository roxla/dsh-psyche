/**
 * UI-6c 第 ③ 项：原生目录选择器的服务端逻辑（不起真进程）。
 *
 * 这几条断言要锁住的是「临时文件 + 轮询」的契约本身：
 * 每次请求独立、选中只回路径、取消/超时/找不到句柄各有明确状态、终结态会清理临时目录。
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { QqDirPicker, QQ_PICK_TIMEOUT_MS, resolvePowerShellPath } from '../dist/lib/qq-dir-picker.js'

let passed = 0
let failed = 0

function check(name: string, ok: boolean): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  console.error(`✗ ${name}`)
}

const base = join(tmpdir(), 'psyche-pick-test-' + process.pid)
mkdirSync(base, { recursive: true })

// 假 spawn：把「脚本会写哪两个文件」记下来，由用例决定写什么，模拟用户点选/取消/脚本报错。
const spawned: { command: string; args: string[]; outFile: string; errFile: string; options: any; exit: () => void }[] = []
const spawnFake = (command: string, args: string[], options?: any): { unref: () => void; kill: () => void; once: (event: string, listener: () => void) => void } => {
  let onExit: (() => void) | null = null
  spawned.push({
    command,
    args,
    options,
    outFile: args[args.length - 2] ?? '',
    errFile: args[args.length - 1] ?? '',
    exit: () => onExit?.(),
  })
  return {
    unref: () => {},
    kill: () => {},
    once: (event: string, listener: () => void) => {
      if (event === 'exit') onExit = listener
    },
  }
}

let clock = 1_700_000_000_000
const picker = new QqDirPicker({ spawn: spawnFake, baseDir: base, now: () => clock, command: 'powershell.exe' })

// P-01 起一次：回句柄、真去拉 powershell、参数里带 -STA 与脚本文件
const started = picker.start()
check('P-01 返回句柄', /^pick-\d+-\d+$/.test(started.id))
check('P-02 用 powershell -STA 起进程', spawned.length === 1 && spawned[0]?.command === 'powershell.exe' && spawned[0]?.args.includes('-STA'))
check('P-03 把输出与错误文件作为最后两个参数传进去', (spawned[0]?.outFile ?? '') !== '' && (spawned[0]?.errFile ?? '') !== '' && spawned[0]!.outFile !== spawned[0]!.errFile)

// P-04 还没写结果 → pending
check('P-04 没出结果时是 pending', picker.poll(started.id).state === 'pending')

// P-05 写了路径 → done 且带上路径
writeFileSync(spawned[0]!.outFile, 'D:\\SnowLuma', 'utf8')
const done = picker.poll(started.id)
check('P-05 选中后回 done', done.state === 'done')
check('P-06 带回选中的路径', done.dir === 'D:\\SnowLuma')
check('P-07 终结后自动清理临时目录', existsSync(dirname(spawned[0]!.outFile)) === false)
check('P-08 同一句柄再轮询报 pick-not-found', picker.poll(started.id).state === 'failed')

// P-09 取消：脚本写空串
const cancelled = picker.start()
writeFileSync(spawned[1]!.outFile, '', 'utf8')
check('P-09 空串代表取消', picker.poll(cancelled.id).state === 'cancelled')

// P-10 两个句柄互不影响（每次请求独立）
const a = picker.start()
const b = picker.start()
writeFileSync(spawned[3]!.outFile, 'E:\\b', 'utf8')
check('P-10 后起的那个先完成，先起的仍是 pending', picker.poll(b.id).state === 'done' && picker.poll(a.id).state === 'pending')
check('P-11 两个句柄的输出文件不是同一个', spawned[2]!.outFile !== spawned[3]!.outFile)
rmSync(join(base, 'x'), { recursive: true, force: true })

// P-12 超时：时钟跳过 TTL，仍没写结果
clock += QQ_PICK_TIMEOUT_MS + 1000
check('P-12 超时回 timeout', picker.poll(a.id).state === 'timeout')

// P-13 不存在的句柄
check('P-13 不存在的句柄回 failed', picker.poll('pick-1-99').state === 'failed')
check('P-14 空句柄回 failed', picker.poll('').state === 'failed')

// P-15 显式取消会清理
const c = picker.start()
picker.cancel(c.id)
check('P-15 显式取消后句柄失效', picker.poll(c.id).state === 'failed')

// P-16 脚本报错：宿主丢了 stderr，脚本把原因写进 err.txt，页面要能看到
const broken = picker.start()
writeFileSync(spawned[spawned.length - 1]!.errFile, 'Cannot find type [System.Windows.Forms.Form]', 'utf8')
const brokenResult = picker.poll(broken.id)
check('P-16 脚本报错回 failed 并带上原因', brokenResult.state === 'failed' && (brokenResult.error ?? '').includes('System.Windows.Forms'))
check('P-17 报错后同样清理临时目录', existsSync(dirname(spawned[spawned.length - 1]!.errFile)) === false)

// P-18 进程直接退出、两个文件都没写：立刻失败，不要干等 120 秒
const dead = picker.start()
spawned[spawned.length - 1]!.exit()
const deadResult = picker.poll(dead.id)
check('P-18 子进程无结果退出回 failed', deadResult.state === 'failed' && deadResult.error === 'picker-exited-without-result')

// P-19 绝对路径优先：System32 下有 Windows PowerShell 就用它
check(
  'P-19 优先解析出 Windows PowerShell 绝对路径',
  resolvePowerShellPath({ systemRoot: 'C:\\Windows', exists: () => true }).endsWith('System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
)
check('P-20 找不到绝对路径时退回名字', resolvePowerShellPath({ systemRoot: 'C:\\Windows', exists: () => false }) === 'powershell.exe')
check('P-21 不启用 detached（Windows 上会立刻退出、不弹窗）', spawned[0]?.options?.detached !== true)
// P-22 脚本必须以 BOM 开头：PS 5.1 没有 BOM 会按 GBK 解析，中文把那一段打成乱码直接 parse error
const bomProbe = picker.start()
const firstScript = readFileSync(join(dirname(spawned[spawned.length - 1]!.outFile), 'pick.ps1'), 'utf8')
check('P-22 生成的 pick.ps1 带 UTF-8 BOM', firstScript.charCodeAt(0) === 0xfeff)
picker.cancel(bomProbe.id)

rmSync(base, { recursive: true, force: true })

console.log(`[qq-dir-picker] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

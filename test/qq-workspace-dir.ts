/**
 * QQ-UI-6c 第 1 项：工作区目录覆盖文件的读写与校验。
 *
 * 只测纯函数与文件读写，不碰宿主；「保存后下次启动生效、旧会话不搬家」的
 * 行为边界写在报告里，由页面文案承担，这里不假装能验。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeQqWorkspaceDir,
  QQ_WORKSPACE_DIR_FILE,
  readQqWorkspaceDirFile,
  writeQqWorkspaceDirFile,
} from '../dist/lib/qq-workspace-dir.js'

let passed = 0
let failed = 0
const ok = (label: string, condition: boolean): void => {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'qq-ws-dir-'))
try {
  ok('U1 没写过时读回空串（＝没有覆盖）', readQqWorkspaceDirFile(dir) === '')

  writeQqWorkspaceDirFile(dir, 'D:\\project\\psyche\\QQ 聊天')
  ok('U2 写入后能原样读回', readQqWorkspaceDirFile(dir) === 'D:\\project\\psyche\\QQ 聊天')
  ok(
    'U3 落盘文件带一个结尾换行',
    readFileSync(join(dir, QQ_WORKSPACE_DIR_FILE), 'utf8').endsWith('\n'),
  )

  writeQqWorkspaceDirFile(dir, '   ')
  ok('U4 写空白等于清除（读回空串）', readQqWorkspaceDirFile(dir) === '')
  ok('U5 清除后文件存在但为空', readFileSync(join(dir, QQ_WORKSPACE_DIR_FILE), 'utf8') === '')

  ok('U6 空串合法，表示清除覆盖', JSON.stringify(normalizeQqWorkspaceDir('  ')) === JSON.stringify({ ok: true, dir: '' }))
  ok(
    'U7 全限定路径通过并去掉首尾空白',
    JSON.stringify(normalizeQqWorkspaceDir('  D:\\a  ')) === JSON.stringify({ ok: true, dir: 'D:\\a' }),
  )
  ok(
    'U8 相对路径被拒（宿主会报 Workspace path is not fully qualified）',
    (() => {
      const r = normalizeQqWorkspaceDir('QQ 聊天')
      return r.ok === false && r.error === 'workspace-dir-not-absolute'
    })(),
  )
  ok(
    'U9 超长路径被拒',
    (() => {
      const r = normalizeQqWorkspaceDir('D:\\' + 'a'.repeat(600))
      return r.ok === false && r.error === 'workspace-dir-too-long'
    })(),
  )
} finally {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows 上句柄没释放时删不掉，留个临时目录不影响结果。
  }
}

console.log(`\n[qq-workspace-dir] ${passed} 通过 / ${failed} 失败`)
process.exitCode = failed === 0 ? 0 : 1

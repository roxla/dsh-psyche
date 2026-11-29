/**
 * BL-07-C：撤权后「待复查会话」记账。
 *
 * 宿主 workspaceController 没有 removeSession / archiveSession（第 135/8 轮确认），
 * 插件摘不掉会话，所以这里只验记账本身：写进去能读回、坏行丢弃、无目录不抛、
 * 重复撤权幂等、重新授权能结清、写失败有可见诊断（第 137 轮方案 A 的三条配套）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearSessionCleanup,
  qqSessionCleanupPath,
  queueSessionCleanup,
  readSessionCleanup,
} from '../dist/lib/qq-session-cleanup.js'

let passed = 0
let failed = 0
function ok(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    return
  }
  failed += 1
  console.error(`FAIL ${name}`, detail ?? '')
}

const root = mkdtempSync(join(tmpdir(), 'psyche-qq-cleanup-'))

// ① 记账后可读回，字段完整
{
  const dir = mkdtempSync(join(root, 'a-'))
  const wrote = queueSessionCleanup(dir, {
    target: '10002',
    kind: 'private',
    reason: 'access-revoked',
    at: '2026-01-01T00:00:00.000Z',
  })
  const rows = readSessionCleanup(dir)
  ok('写入并读回一条', wrote && rows.length === 1, { wrote, rows })
  ok('字段完整', rows[0]?.target === '10002' && rows[0]?.kind === 'private', rows[0])
}

// ② 多条累积（诊断按行数计数）
{
  const dir = mkdtempSync(join(root, 'b-'))
  queueSessionCleanup(dir, { target: '10002', kind: 'private', reason: 'access-revoked', at: '2026-01-01T00:00:00.000Z' })
  queueSessionCleanup(dir, { target: '80001', kind: 'group', reason: 'access-revoked', at: '2026-01-01T00:01:00.000Z' })
  const rows = readSessionCleanup(dir)
  ok('累计两条', rows.length === 2, rows.length)
}

// ③ 坏行被丢弃，不影响其余条目
{
  const dir = mkdtempSync(join(root, 'c-'))
  writeFileSync(
    qqSessionCleanupPath(dir),
    '{"target":"10002","kind":"private","reason":"access-revoked","at":""}\nnot-json\n{"kind":"private"}\n',
    'utf8',
  )
  const rows = readSessionCleanup(dir)
  ok('坏行丢弃后只剩一条', rows.length === 1 && rows[0]?.target === '10002', rows)
}

// ④ 无目录 / null 时不抛，返回空
{
  const dir = mkdtempSync(join(root, 'd-'))
  assert.doesNotThrow(() => readSessionCleanup(null))
  ok('null 目录返回空', readSessionCleanup(null).length === 0)
  const missing = join(dir, 'no-such-dir-xyz')
  ok('目录不存在返回空', readSessionCleanup(missing).length === 0)
}

// ⑤ 幂等：同一个对象重复撤权只留一条（不刷屏），重启（重新读文件）后仍在
{
  const dir = mkdtempSync(join(root, 'e-'))
  const entry = { target: '10003', kind: 'private' as const, reason: 'access-revoked' }
  queueSessionCleanup(dir, { ...entry, at: '2026-01-01T00:00:00.000Z' })
  queueSessionCleanup(dir, { ...entry, at: '2026-01-02T00:00:00.000Z' })
  const rows = readSessionCleanup(dir)
  ok('重复撤权仍然只有一条', rows.length === 1, rows)
  ok('保留最早那条的时间（复查起点不被刷新）', rows[0]?.at === '2026-01-01T00:00:00.000Z', rows[0])
  ok('重新读文件（模拟重启）仍看得到', readSessionCleanup(dir).length === 1)
}

// ⑥ 重新授权成功后结清：结清后不再出现；再撤权可以重新记上
{
  const dir = mkdtempSync(join(root, 'f-'))
  const entry = { target: '80002', kind: 'group' as const, reason: 'access-revoked', at: '2026-01-01T00:00:00.000Z' }
  queueSessionCleanup(dir, entry)
  const cleared = clearSessionCleanup(dir, { target: '80002', kind: 'group' })
  ok('结清调用成功', cleared, cleared)
  ok('结清后不再提示', readSessionCleanup(dir).length === 0, readSessionCleanup(dir))
  const before = readFileSync(qqSessionCleanupPath(dir), 'utf8').length
  ok('结清不存在的对象也算成功（幂等）', clearSessionCleanup(dir, { target: '80002', kind: 'group' }) === true)
  const after = readFileSync(qqSessionCleanupPath(dir), 'utf8').length
  ok('没有待办时不写墓碑（补挂成功是常态，记账文件不会只增不减）', before === after, { before, after })
  queueSessionCleanup(dir, { ...entry, at: '2026-01-03T00:00:00.000Z' })
  const again = readSessionCleanup(dir)
  ok('再次撤权重新记上', again.length === 1 && again[0]?.at === '2026-01-03T00:00:00.000Z', again)
}

// ⑦ 写失败必须给出可见诊断（只 return false 等于静默丢账）
{
  const filesOnly = mkdtempSync(join(root, 'g-'))
  const badDir = join(filesOnly, 'f.txt')
  writeFileSync(badDir, 'x')
  const messages: string[] = []
  const wrote = queueSessionCleanup(
    badDir,
    { target: '10004', kind: 'private', reason: 'access-revoked', at: '' },
    (message) => messages.push(message),
  )
  ok('写入失败返回 false', wrote === false)
  ok('失败原因交给调用方（可打进日志）', messages.length === 1 && messages[0]!.includes('待复查记账失败'), messages)
  const nullMessages: string[] = []
  ok('没有状态目录也算失败并给出原因', queueSessionCleanup(null, { target: '1', kind: 'private', reason: '', at: '' }, (m) => nullMessages.push(m)) === false && nullMessages.length === 1)
}

// ⑧ 第 139 轮评审：结清只清指定的那条，不顺手清掉同一群里仍待复查的成员账
{
  const dir = mkdtempSync(join(root, 'h-'))
  queueSessionCleanup(dir, { target: '70001', kind: 'group', reason: 'group-revoked', at: '2026-01-01T00:00:00.000Z' })
  queueSessionCleanup(dir, { target: '20001', kind: 'group', reason: 'access-revoked', at: '2026-01-02T00:00:00.000Z' })
  clearSessionCleanup(dir, { target: '70001', kind: 'group' })
  const left = readSessionCleanup(dir)
  ok('群恢复只结清群号那条', left.length === 1 && left[0]?.target === '20001', left)
  ok('成员那条仍待复查（群恢复不等于成员也恢复）', left[0]?.reason === 'access-revoked', left[0]?.reason)
  clearSessionCleanup(dir, { target: 'session-70001', kind: 'group' })
  ok('清一个不相干的会话号不会误伤待办', readSessionCleanup(dir).length === 1, readSessionCleanup(dir))
}

rmSync(root, { recursive: true, force: true })
console.log(`[qq-session-cleanup] ${passed} 通过 ${failed} 失败`)
if (failed > 0) process.exitCode = 1

import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isQqGroupSession,
  qqGroupSessionsPath,
  readQqGroupSessions,
  rememberQqGroupSession,
} from '../dist/lib/qq-session-origin.js'

let passed = 0

const dir = mkdtempSync(join(tmpdir(), 'qq-origin-'))
const privateId = (userId: string) => ({ kind: 'private' as const, userId, groupId: null })
const groupId = (userId: string, group: string) => ({ kind: 'group' as const, userId, groupId: group })

await test('BL-04 登记表：先登记后可见，且按会话去重读回', () => {
  assert.equal(rememberQqGroupSession(dir, 'sess-a', privateId('10001')), true)
  assert.equal(rememberQqGroupSession(dir, 'sess-b', privateId('10002')), true)
  assert.equal(rememberQqGroupSession(dir, 'sess-a', privateId('10001')), true)
  const read = readQqGroupSessions(dir)
  assert.equal(read.ok, true)
  assert.deepEqual(read.ids, ['sess-a', 'sess-b'])
  assert.equal(isQqGroupSession(dir, 'sess-a'), true)
  assert.equal(isQqGroupSession(dir, 'sess-z'), false)
  passed++
})

await test('BL-07-C 登记表：每一行带上开会话成员的稳定号（撤权后要靠它复核）', () => {
  const raw = readFileSync(qqGroupSessionsPath(dir), 'utf8')
  const lines = raw.split('\n').filter((line) => line.length > 0)
  const parsed = lines.map((line) => JSON.parse(line) as { sessionId: string; userId: string; at: string })
  assert.equal(parsed.length, 3)
  assert.deepEqual(
    parsed.map((item) => `${item.sessionId}:${item.userId}`),
    ['sess-a:10001', 'sess-b:10002', 'sess-a:10001'],
  )
  // 去重后保留最早那条的归属，不允许后写的一行悄悄改掉旧归属。
  const read = readQqGroupSessions(dir)
  assert.deepEqual(
    read.entries.map((entry) => `${entry.sessionId}:${entry.userId}`),
    ['sess-a:10001', 'sess-b:10002'],
  )
  assert.match(parsed[0]!.at, /^\d{4}-\d{2}-\d{2}T/)
  passed++
})

await test('BL-07-C 登记表：旧格式（纯 id 行）按身份未知容错，不整表丢弃也不按前缀补身份', () => {
  const legacy = mkdtempSync(join(tmpdir(), 'qq-origin-legacy-'))
  writeFileSync(qqGroupSessionsPath(legacy), 'old-a\nold-b\nqq-group-70009\n', { encoding: 'utf8', flag: 'w' })
  const read = readQqGroupSessions(legacy)
  assert.equal(read.ok, true)
  assert.deepEqual(read.ids, ['old-a', 'old-b', 'qq-group-70009'])
  assert.deepEqual(read.entries.map((entry) => entry.userId), [null, null, null])
  // 第 139 轮：旧行即使名字像群会话，也不许用前缀补出 kind / 群号——
  // 那会把「名字看起来属于谁」当成「属于谁」，等于重新造出可信身份。
  assert.deepEqual(
    read.entries.map((entry) => `${String(entry.kind)}:${String(entry.groupId)}`),
    ['null:null', 'null:null', 'null:null'],
  )
  // 新旧混排：旧行照读，新行带号，坏行只丢自己。
  const mixed = mkdtempSync(join(tmpdir(), 'qq-origin-mixed-'))
  writeFileSync(
    qqGroupSessionsPath(mixed),
    `${JSON.stringify({ sessionId: 'new-a', kind: 'private', userId: '10003', groupId: null, at: '2026-01-01T00:00:00.000Z' })}\nlegacy-b\nnot-json{\n{"userId":"10004"}\n`,
    { encoding: 'utf8', flag: 'w' },
  )
  const mixedRead = readQqGroupSessions(mixed)
  assert.equal(mixedRead.ok, true)
  assert.deepEqual(mixedRead.ids, ['new-a', 'legacy-b'])
  assert.deepEqual(mixedRead.entries.map((entry) => entry.userId), ['10003', null])
  passed++
})

await test('BL-04 登记表：没有状态目录、空 id、空成员号一律登记失败（不允许“创建了但没登记”）', () => {
  assert.equal(rememberQqGroupSession(null, 'sess-x', privateId('10001')), false)
  assert.equal(rememberQqGroupSession(dir, '', privateId('10001')), false)
  // 成员号为空 = 撤权时无法复核 = 等同于没登记，必须拒绝。
  assert.equal(rememberQqGroupSession(dir, 'sess-x', privateId('')), false)
  assert.equal(isQqGroupSession(dir, 'sess-x'), false)
  // 第 130 轮：没有状态目录 = 无法证明归属安全 = 不可读，不能当空表放行。
  const noDir = readQqGroupSessions(null)
  assert.equal(noDir.ok, false)
  assert.deepEqual(noDir.ids, [])
  assert.deepEqual(noDir.entries, [])
  passed++
})

await test('BL-04 登记表：目录不可写时返回 false（调用方据此拒绝创建），读回 fail-closed', () => {
  const filesOnly = mkdtempSync(join(tmpdir(), 'qq-origin-file-'))
  // 用一个已存在的普通文件冒充目录路径，写入必然失败
  const badDir = join(filesOnly, 'f.txt')
  writeFileSync(badDir, 'x')
  assert.equal(rememberQqGroupSession(badDir, 'sess-y', privateId('10005')), false)
  const read = readQqGroupSessions(badDir)
  assert.equal(read.ok, false)
  assert.deepEqual(read.ids, [])
  passed++
})

await test('第 139 轮：聊天类型与群号必须由创建方传入，缺群号 / 私聊带群号一律拒绝登记', () => {
  const gdir = mkdtempSync(join(tmpdir(), 'qq-origin-group-'))
  assert.equal(rememberQqGroupSession(gdir, 'qq-group-70001', groupId('20001', '70001')), true)
  assert.equal(rememberQqGroupSession(gdir, 'qq-private-30001', privateId('30001')), true)
  // 群会话没有群号 = 判不了群权限 = 等同于没登记。
  assert.equal(rememberQqGroupSession(gdir, 'qq-group-70002', groupId('20001', '')), false)
  // 私聊却带群号 = 身份自相矛盾，同样拒绝。
  assert.equal(rememberQqGroupSession(gdir, 'qq-private-30002', { kind: 'private', userId: '30002', groupId: '70001' }), false)
  const read = readQqGroupSessions(gdir)
  assert.deepEqual(
    read.entries.map((entry) => `${entry.kind}:${entry.groupId}:${entry.userId}`),
    ['group:70001:20001', 'private:null:30001'],
  )
  const first = JSON.parse(readFileSync(qqGroupSessionsPath(gdir), 'utf8').split('\n')[0]!) as {
    kind: string
    groupId: string
    at: string
  }
  assert.equal(first.kind, 'group')
  assert.equal(first.groupId, '70001')
  assert.match(first.at, /^\d{4}-\d{2}-\d{2}T/)
  passed++
})

console.log(`[qq-session-origin] ${passed} 通过 / 0 失败`)

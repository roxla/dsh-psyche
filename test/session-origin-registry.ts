import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  classifySessionOrigin,
  readDesktopSessions,
  resolveBackfillAllowlist,
} from '../dist/lib/session-origin-registry.js'

let passed = 0

await test('三态归属：登记为 QQ 的一律 qq-group，登记为 desktop 的才是 desktop，其余 unknown', () => {
  assert.equal(classifySessionOrigin(['g1'], ['d1'], 'g1'), 'qq-group')
  assert.equal(classifySessionOrigin(['g1'], ['d1'], 'd1'), 'desktop')
  assert.equal(classifySessionOrigin(['g1'], ['d1'], 'x9'), 'unknown')
  passed++
})

await test('三态归属：未登记的会话即使出现在配置允许表里，也不算 Desktop（禁止开放边界）', () => {
  const scope = resolveBackfillAllowlist(['legacy-session'], ['g1'], ['d1'])
  assert.deepEqual(scope.allow, [])
  assert.deepEqual(scope.unknown, ['legacy-session'])
  assert.equal(scope.disabled, true)
  passed++
})

await test('三态归属：配置为空时只采已登记 desktop，不再沿用「空=全部」', () => {
  const scope = resolveBackfillAllowlist([], ['g1'], ['d1', 'd2'])
  assert.deepEqual(scope.allow, ['d1', 'd2'])
  assert.equal(scope.disabled, false)
  passed++
})

await test('三态归属：配置里混了 QQ 会话时被剔除，且不计入 unknown', () => {
  const scope = resolveBackfillAllowlist(['d1', 'g1', 'x9'], ['g1'], ['d1'])
  assert.deepEqual(scope.allow, ['d1'])
  assert.deepEqual(scope.unknown, ['x9'])
  assert.equal(scope.disabled, false)
  passed++
})

await test('Desktop 登记表：目录不存在按可读空表；目录被文件占位则 fail-closed', () => {
  const empty = readDesktopSessions(join(mkdtempSync(join(tmpdir(), 'sor-')), 'nope'))
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.ids, [])

  const holder = mkdtempSync(join(tmpdir(), 'sor-file-'))
  const asFile = join(holder, 'f.txt')
  writeFileSync(asFile, 'x')
  const broken = readDesktopSessions(asFile)
  assert.equal(broken.ok, false)
  assert.deepEqual(broken.ids, [])

  assert.equal(readDesktopSessions(null).ok, false)
  passed++
})

console.log(`[session-origin-registry] ${passed} 通过 / 0 失败`)

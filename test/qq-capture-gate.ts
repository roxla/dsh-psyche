import { test } from 'node:test'
import { strict as assert } from 'node:assert'

import { skipCaptureForBlocked } from '../dist/lib/qq-capture-gate.js'

let passed = 0

await test('BL-04 闸门：被拉黑对象的补采被跳过，原因是 access-revoked', () => {
  const allowed = (id: string) => id !== '10002'
  assert.equal(skipCaptureForBlocked({ stableUserId: '10002' }, allowed), 'access-revoked')
  assert.equal(skipCaptureForBlocked({ stableUserId: '10001' }, allowed), null)
  passed++
})

await test('BL-04 闸门：没有稳定身份或不判权限时放行（不假装能判定）', () => {
  const allowed = () => false
  assert.equal(skipCaptureForBlocked({ stableUserId: null }, allowed), null)
  assert.equal(skipCaptureForBlocked({ stableUserId: '10002' }, null), null)
  passed++
})

await test('BL-11 时序：重新授权前的消息不得被回扫补采', () => {
  const allowed = () => true
  const floor = '2026-11-28T05:00:00.000Z'
  // 拒绝期间（早于或等于下界）→ 拒
  assert.equal(skipCaptureForBlocked({ stableUserId: '10002', capturedAt: '2026-11-28T04:59:59.000Z' }, allowed, floor), 'before-regrant')
  assert.equal(skipCaptureForBlocked({ stableUserId: '10002', capturedAt: floor }, allowed, floor), 'before-regrant')
  // 新授权周期内 → 放行
  assert.equal(skipCaptureForBlocked({ stableUserId: '10002', capturedAt: '2026-11-28T05:00:01.000Z' }, allowed, floor), null)
  // 时间戳缺失 → 无法证明，拒
  assert.equal(skipCaptureForBlocked({ stableUserId: '10002', capturedAt: null }, allowed, floor), 'before-regrant')
  assert.equal(skipCaptureForBlocked({ stableUserId: '10002' }, allowed, floor), 'before-regrant')
  passed++
})

await test('BL-11 时序：没有下界时回到只看当前权限（老数据不受影响）', () => {
  const allowed = () => true
  assert.equal(skipCaptureForBlocked({ stableUserId: '10002', capturedAt: '2020-01-01T00:00:00.000Z' }, allowed, null), null)
  passed++
})

console.log(`[qq-capture-gate] ${passed} 通过 / 0 失败`)

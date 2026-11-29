/**
 * QQ 覆盖配置热重载判定（QQ-CONFIG-RELOAD）的行为锁。
 *
 * 纯函数部分：签名 + 判定顺序 + 水位记账。生产链路（桥接、控制中心、重启）
 * 的行为锁在 test/qq-config-trust.ts 与 test/qq-access-epoch.ts 里另行锁定。
 *
 * 对应用户要求的四条（第 59/8 轮）：
 * - 相同 revision 不同内容 → 冲突，不得直接 apply；
 * - 相同内容更高 revision → record-revision（只抬水位）；
 * - 低 revision 检查先于签名去重与可信恢复；
 * - 损坏不清空水位：revision 4 → 损坏 → 恢复 revision 3 必须被判回滚。
 */

import assert from 'node:assert/strict'

import {
  EMPTY_OVERLAY_STATE,
  decideOverlayApply,
  overlayFileSignature,
  overlaySignature,
  rememberApplied,
} from '../dist/lib/qq-overlay-reload.js'
import type { QqOverlaySnapshot } from '../dist/lib/qq-settings-overlay.js'

let passed = 0
let failed = 0

function it(name: string, run: () => void): void {
  try {
    run()
    passed += 1
    console.log(`  ok ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function eq(actual: unknown, expected: unknown, label: string): void {
  assert.deepEqual(actual, expected, label)
}

const OWNER = '695115698'

function snapshot(patch: Partial<QqOverlaySnapshot> = {}): QqOverlaySnapshot {
  return {
    revision: 4,
    hasAccessOverride: true,
    hasModelOverride: true,
    access: { owner: OWNER, extra: ['3320171744'], groups: [] },
    modelSelection: { provider: 'deepseek', model: 'deepseek-chat' },
    accessSource: 'overlay',
    modelSource: 'overlay',
    replySchedules: {},
    ...patch,
  }
}

const TRUSTED = { trusted: true }

console.log('QQ 覆盖配置热重载判定')

it('A1 没有历史时先应用一次', () => {
  eq(decideOverlayApply(EMPTY_OVERLAY_STATE, snapshot(), TRUSTED), 'apply', '首次应用')
})

it('A2 内容没变但修订号更高：只记水位，不重新应用', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot({ revision: 3 }))
  eq(decideOverlayApply(applied, snapshot({ revision: 4 }), TRUSTED), 'record-revision', '抬水位')
})

it('A3 内容与修订号都没变：跳过', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot())
  eq(decideOverlayApply(applied, snapshot(), TRUSTED), 'skip-unchanged', '跳过')
})

it('A4 修订号相同但生效内容不同：版本冲突，不得应用', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot())
  const changed = snapshot({ access: { owner: OWNER, extra: ['3320171744', '123456789'], groups: [] } })
  eq(decideOverlayApply(applied, changed, TRUSTED), 'conflict-revision', '同版本冲突')
})

it('A5 修订号更低：旧配置回滚，即使内容看起来「一样」也拒绝', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot({ revision: 5 }))
  eq(decideOverlayApply(applied, snapshot({ revision: 3 }), TRUSTED), 'stale-revision', '回滚拒绝')
})

it('A6 回滚判断先于可信恢复：不可信 + 低修订号仍是回滚', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot({ revision: 5 }))
  eq(
    decideOverlayApply(applied, snapshot({ revision: 3 }), { trusted: false }),
    'stale-revision',
    '回滚优先于可信恢复',
  )
})

it('A7 不可信 + 内容相同但修订号更高：必须重新走完整校验', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot({ revision: 3 }))
  eq(decideOverlayApply(applied, snapshot({ revision: 4 }), { trusted: false }), 'apply', '重新校验')
})

it('A8 不可信 + 同修订号不同内容：冲突优先于可信恢复', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot())
  const changed = snapshot({ modelSelection: { provider: 'other', model: 'x' } })
  eq(decideOverlayApply(applied, changed, { trusted: false }), 'conflict-revision', '冲突优先')
})

it('A9 不可信 + 内容变了修订号更高：正常应用', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot({ revision: 3 }))
  const changed = snapshot({ revision: 5, modelSelection: { provider: 'other', model: 'x' } })
  eq(decideOverlayApply(applied, changed, { trusted: false }), 'apply', '正常应用')
})

it('A10 损坏反例：revision 4 生效 → 损坏 → 恢复成 revision 3 必须判回滚', () => {
  // 损坏期间 catch 不清水位，所以这里 applied 仍是 revision 4 的那份。
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot({ revision: 4 }))
  const restoredOld = snapshot({ revision: 3 })
  eq(decideOverlayApply(applied, restoredOld, { trusted: false }), 'stale-revision', '损坏后回滚被拦')
})

it('A11 损坏正例：恢复成同 revision 同内容，必须重新校验（不是 skip）', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot({ revision: 4 }))
  eq(decideOverlayApply(applied, snapshot({ revision: 4 }), { trusted: false }), 'apply', '重新校验')
})

it('A12 覆盖被清空后，宿主名单变化仍会被跟随（不被旧签名挡住）', () => {
  // 清掉覆盖后，最终生效值等于当时的宿主名单；宿主此后新增一个允许号，
  // 签名必须变，否则「清空覆盖」就等于把宿主名单冻在了清空那一刻。
  const clearedAtHostA = snapshot({
    hasAccessOverride: false,
    accessSource: 'host',
    access: { owner: OWNER, extra: [], groups: [] },
  })
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, clearedAtHostA)
  const hostChanged = snapshot({
    hasAccessOverride: false,
    accessSource: 'host',
    access: { owner: OWNER, extra: ['3320171744'], groups: [] },
  })
  assert.notEqual(overlaySignature(clearedAtHostA), overlaySignature(hostChanged), '签名跟着宿主变')
  eq(decideOverlayApply(applied, hostChanged, TRUSTED), 'apply', '跟随宿主重新应用')
})

it('B1 名单顺序不影响签名', () => {
  const a = snapshot({ access: { owner: OWNER, extra: ['a', 'b'], groups: ['g1', 'g2'] } })
  const b = snapshot({ access: { owner: OWNER, extra: ['b', 'a'], groups: ['g2', 'g1'] } })
  eq(overlaySignature(a), overlaySignature(b), '顺序无关')
})

it('B2 名单内容变化会改签名', () => {
  const a = snapshot()
  const b = snapshot({ access: { owner: OWNER, extra: [], groups: [] } })
  assert.notEqual(overlaySignature(a), overlaySignature(b))
})

it('B3 回复时段变化会改签名', () => {
  const a = snapshot()
  const b = snapshot({
    replySchedules: { [`private:${OWNER}`]: { mode: 'paused' } },
  })
  assert.notEqual(overlaySignature(a), overlaySignature(b))
})

it('B4 revision 与来源标签不进签名', () => {
  const a = snapshot({ revision: 4 })
  const b = snapshot({ revision: 9, accessSource: 'host', modelSource: 'host' })
  eq(overlaySignature(a), overlaySignature(b), '只认生效内容')
})

it('B5 覆盖状态进签名：「无覆盖」与「覆盖值恰好等于宿主值」签名不同', () => {
  // 第 60/8 轮第 1 条：两者此刻生效值一样，但宿主名单一变就分道扬镳。
  // 若签名相同就会跳过 applyAccess(null)，旧覆盖继续生效。
  const hostOnly = snapshot({ hasAccessOverride: false, accessSource: 'host' })
  const sameValues = snapshot({ hasAccessOverride: true, accessSource: 'overlay' })
  assert.notEqual(overlaySignature(hostOnly), overlaySignature(sameValues), '覆盖状态必须可区分')
})

it('B7 模型覆盖状态同样进签名', () => {
  const inherited = snapshot({ hasModelOverride: false, modelSource: 'host' })
  const overridden = snapshot({ hasModelOverride: true, modelSource: 'overlay' })
  assert.notEqual(overlaySignature(inherited), overlaySignature(overridden))
})

it('B6 模型选择变化会改签名', () => {
  const a = snapshot()
  const b = snapshot({ modelSelection: { provider: 'deepseek', model: 'deepseek-reasoner' } })
  assert.notEqual(overlaySignature(a), overlaySignature(b))
})

it('C1 记账抬水位并记住两份签名', () => {
  const target = snapshot({ revision: 7 })
  const next = rememberApplied(EMPTY_OVERLAY_STATE, target)
  eq(next.revision, 7, '记住 revision')
  eq(next.fileSignature, overlayFileSignature(target), '记住文件签名')
  eq(next.effectiveSignature, overlaySignature(target), '记住生效签名')
})

it('C2 记账只抬不降', () => {
  const applied = rememberApplied(EMPTY_OVERLAY_STATE, snapshot({ revision: 7 }))
  const next = rememberApplied(applied, snapshot({ revision: 3 }))
  eq(next.revision, 7, '低修订号不降水位')
})

console.log(`\n${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

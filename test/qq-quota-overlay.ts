// QQ-UI-4 C1：覆盖层的分钟/每日额度（第 213 轮口径）。
//
// 验的是「保存语义」：按对象覆盖、省略周期继承默认、空输入恢复继承、
// 不限模式、以及三档同一次 CAS（小时与分钟/每日不会分两次写）。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QqSettingsOverlay } from '../dist/lib/qq-settings-overlay.js'

let passed = 0
let failed = 0
function ok(label: string, value: unknown, extra?: unknown): void {
  if (value) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label} ${JSON.stringify(extra)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-quota-overlay-'))
const file = join(dir, 'overlay.json')
const overlay = new QqSettingsOverlay({ file })
const empty = overlay.effective(undefined, undefined)

// ① 初版：没有任何额度
ok('初版没有对象覆盖', Object.keys(empty.quotaLimits).length === 0, empty.quotaLimits)
ok('初版没有默认额度', empty.quotaDefaults.maxPerMinute === undefined, empty.quotaDefaults)

// ② 只设分钟上限（对象没有小时上限）
let revision = await overlay.saveQuota(
  { kind: 'private', id: '30001' },
  { maxPerMinute: 1 },
  empty.revision,
)
let snapshot = overlay.effective(undefined, undefined)
ok('分钟上限已落盘', snapshot.quotaLimits['private:30001']?.mode === 'limited', snapshot.quotaLimits)
ok(
  '分钟上限的数值正确',
  snapshot.quotaLimits['private:30001']?.mode === 'limited' &&
    (snapshot.quotaLimits['private:30001'] as { maxPerMinute?: number }).maxPerMinute === 1,
  snapshot.quotaLimits['private:30001'],
)
ok('没有顺手写小时上限', snapshot.contactLimits['private:30001'] === undefined, snapshot.contactLimits)

// ③ 同一次调用再加每日上限：仍然是同一份覆盖
revision = await overlay.saveQuota({ kind: 'private', id: '30001' }, { maxPerDay: 3 }, revision)
snapshot = overlay.effective(undefined, undefined)
ok(
  '分钟与每日同时保留',
  snapshot.quotaLimits['private:30001']?.mode === 'limited' &&
    (snapshot.quotaLimits['private:30001'] as { maxPerMinute?: number }).maxPerMinute === 1 &&
    (snapshot.quotaLimits['private:30001'] as { maxPerDay?: number }).maxPerDay === 3,
  snapshot.quotaLimits['private:30001'],
)

// ④ 清掉其中一档 = 恢复该档继承，另一档保留
revision = await overlay.saveQuota({ kind: 'private', id: '30001' }, { maxPerMinute: null }, revision)
snapshot = overlay.effective(undefined, undefined)
ok(
  '清掉分钟只留下每日',
  snapshot.quotaLimits['private:30001']?.mode === 'limited' &&
    (snapshot.quotaLimits['private:30001'] as { maxPerMinute?: number }).maxPerMinute === undefined &&
    (snapshot.quotaLimits['private:30001'] as { maxPerDay?: number }).maxPerDay === 3,
  snapshot.quotaLimits['private:30001'],
)

// ⑤ 两档都清 = 整条键消失（不留空覆盖）
revision = await overlay.saveQuota({ kind: 'private', id: '30001' }, { maxPerDay: null }, revision)
snapshot = overlay.effective(undefined, undefined)
ok('两档都清后对象覆盖被删掉', snapshot.quotaLimits['private:30001'] === undefined, snapshot.quotaLimits)

// ⑥ 不限模式
revision = await overlay.saveQuota({ kind: 'group', id: '30002' }, { unlimited: true }, revision)
snapshot = overlay.effective(undefined, undefined)
ok('不限模式已落盘', snapshot.quotaLimits['group:30002']?.mode === 'unlimited', snapshot.quotaLimits['group:30002'])

// ⑦ 一次保存同时写小时与分钟（第 213 轮要求「一次 CAS 三档」）
revision = await overlay.saveQuota(
  { kind: 'private', id: '30003' },
  { maxPerHour: 5, maxPerMinute: 2 },
  revision,
)
snapshot = overlay.effective(undefined, undefined)
ok('小时与分钟在同一次保存里都写进去了', snapshot.contactLimits['private:30003'] === 5, snapshot.contactLimits)
ok(
  '同一对象的分钟上限也在',
  (snapshot.quotaLimits['private:30003'] as { maxPerMinute?: number } | undefined)?.maxPerMinute === 2,
  snapshot.quotaLimits['private:30003'],
)

// ⑧ 默认值与按对象覆盖分开保存
revision = await overlay.saveQuotaDefaults({ maxPerMinute: 4, maxPerDay: 40 }, revision)
snapshot = overlay.effective(undefined, undefined)
ok('默认分钟已落盘', snapshot.quotaDefaults.maxPerMinute === 4, snapshot.quotaDefaults)
ok('默认每日已落盘', snapshot.quotaDefaults.maxPerDay === 40, snapshot.quotaDefaults)
ok('默认值没有变成对象覆盖', snapshot.quotaLimits['private:30001'] === undefined, snapshot.quotaLimits)

// ⑨ 非法值一律拒绝，且不改变库里的内容
for (const bad of [
  { maxPerMinute: 0 },
  { maxPerDay: -1 },
  { maxPerMinute: 1.5 },
  { maxPerMinute: 5000 },
]) {
  let rejected = false
  try {
    await overlay.saveQuota({ kind: 'private', id: '30004' }, bad, revision)
  } catch {
    rejected = true
  }
  ok(`非法额度被拒绝：${JSON.stringify(bad)}`, rejected)
}
const finalSnapshot = overlay.effective(undefined, undefined)
ok('被拒的写没有留下记录', finalSnapshot.quotaLimits['private:30004'] === undefined, finalSnapshot.quotaLimits)

console.log(`[qq-quota-overlay] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)

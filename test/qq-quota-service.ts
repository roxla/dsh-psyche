// QQ-UI-4 C1：管理入口保存分钟/每日额度 → 应用 → 回读核验（第 213 轮）。
//
// 这一层要证的不是「文件写进去了」，而是**页面看到的值与桥里生效的值是同一份**：
// 保存成功但桥没跟上时，视图必须报未生效，而不是照样显示「已保存」。
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QqAdminService } from '../dist/lib/qq-admin-service.js'
import { QqSettingsOverlay } from '../dist/lib/qq-settings-overlay.js'
import { createOverlayApplier } from '../dist/lib/qq-overlay-applier.js'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { QqQuotaLedger } from '../dist/lib/qq-quota.js'

let passed = 0
let failed = 0
/** 视图里的每档都是 { value, source, own } 三元组。 */
function cell(row: unknown, field: string): { value?: unknown; source?: string } | undefined {
  if (typeof row !== 'object' || row === null) return undefined
  const found = (row as Record<string, unknown>)[field]
  return typeof found === 'object' && found !== null ? (found as { value?: unknown; source?: string }) : undefined
}

function ok(label: string, value: unknown, extra?: unknown): void {
  if (value) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label} ${JSON.stringify(extra)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-quota-service-'))
const file = join(dir, 'overlay.json')
writeFileSync(file, JSON.stringify({ revision: 0 }), 'utf8')
const logger = { warn() {} }
const makeOverlay = (): QqSettingsOverlay => new QqSettingsOverlay({ file, logger })

type Effect = Record<string, { maxPerHour?: number; maxPerMinute?: number; maxPerDay?: number }>
const effect: Effect = {}
let implementQuota = true

const runtime = {
  hostContactLimits: () => ({ 'private:10001': 3 }),
  bridge: {
    connect() {},
    disconnect() {},
    reconnect() {},
    snapshot: () => ({}),
    actions: {},
    configTrust: () => ({ trusted: true, reason: null }),
    applyAccess: () => {},
    applyModelSelection: () => {},
    applyReplySchedules: () => {},
    applyBlocked: () => {},
    applyRevoked: () => {},
    applyContactLimits: () => {},
    markConfigTrusted: () => {},
    markConfigUntrusted: () => {},
    accessEpochPersistFailed: () => false,
    // 桥的行为：把覆盖与默认值合并成「此刻生效的额度」。`implementQuota=false` 时模拟
    // 「桥是旧版本，没有这个方法」——应用器必须拒绝，而不是默默跳过。
    applyQuotaLimits: (overrides: Record<string, { mode: string; maxPerMinute?: number; maxPerDay?: number }>, defaults: { maxPerMinute?: number; maxPerDay?: number }) => {
      if (!implementQuota) return
      for (const key of Object.keys(effect)) delete effect[key]
      // 宿主的继承小时上限也要出现在「此刻生效」里——真实桥的 quotaLimitsInEffect()
      // 返回的是三档合并后的结果，只报分钟/每日会被判成「桥落后」。
      const hostHours: Record<string, number> = { 'private:10001': 3 }
      for (const [key, value] of Object.entries(overrides)) {
        if (value.mode === 'unlimited') continue
        effect[key] = {
          ...(hostHours[key] === undefined ? {} : { maxPerHour: hostHours[key] }),
          ...(value.maxPerMinute === undefined
            ? defaults.maxPerMinute === undefined ? {} : { maxPerMinute: defaults.maxPerMinute }
            : { maxPerMinute: value.maxPerMinute }),
          ...(value.maxPerDay === undefined
            ? defaults.maxPerDay === undefined ? {} : { maxPerDay: defaults.maxPerDay }
            : { maxPerDay: value.maxPerDay }),
        }
      }
    },
    applyQuotaTimeZone: (zone: string) => { appliedZone = zone },
    quotaLimitsInEffect: () => ({ ...effect }),
  },
} as never

let appliedZone: string | null = null
const settings = {
  overlay: makeOverlay(),
  hostAccess: () => ({ owner: '', extra: [] }),
  hostModel: () => ({ provider: '', model: '' }),
  apply: (snapshot: never) => createOverlayApplier({ bridge: () => (runtime as never as { bridge: never }).bridge, logger }).apply(snapshot),
}
const service = new QqAdminService(settings as never, logger, runtime)

// ① 保存一个没有小时上限的对象的分钟额度
const save1 = await service.saveQuota({
  revision: 0,
  target: { kind: 'private', id: '10001' },
  maxPerMinute: 1,
})
const view1 = save1.body as Record<string, unknown>
ok('保存成功', save1.status === 200 && view1.ok === true, view1)
const items1 = (view1.items ?? []) as Array<Record<string, unknown>>
const row1 = items1.find((item) => item.key === 'private:10001')
ok('分钟上限是 1', cell(row1, 'maxPerMinute')?.value === 1, row1)
ok('分钟来源是对象覆盖', cell(row1, 'maxPerMinute')?.source === 'overlay', row1?.maxPerMinute)
ok('每日仍是继承（不限）', cell(row1, 'maxPerDay')?.value === null && cell(row1, 'maxPerDay')?.source === 'none', row1?.maxPerDay)
ok('小时仍走宿主继承 3', cell(row1, 'maxPerHour')?.value === 3 && cell(row1, 'maxPerHour')?.source === 'host', row1?.maxPerHour)
ok('桥已跟进 → applied.maxPerMinute 为真', (row1?.applied as Record<string, unknown> | null)?.maxPerMinute === true, row1?.applied)

// ①b 第 214/8 轮：四种状态必须能被页面区分开。
ok('已生效时 appliedReason 是 applied', row1?.appliedReason === 'applied', row1?.appliedReason)

// ② 桥「没跟上」：保存后视图必须报未生效
implementQuota = false
const save2 = await service.saveQuota({
  revision: view1.revision as number,
  target: { kind: 'private', id: '10001' },
  maxPerMinute: 2,
})
const view2 = save2.body as Record<string, unknown>
const row2 = ((view2.items ?? []) as Array<Record<string, unknown>>).find((item) => item.key === 'private:10001')
ok('保存仍写入文件', cell(row2, 'maxPerMinute')?.value === 2, row2)
ok('但运行时核验报未生效', (row2?.applied as Record<string, unknown> | null)?.maxPerMinute === false, row2?.applied)
implementQuota = true

ok('桥没跟上时 appliedReason 是 bridge-behind', row2?.appliedReason === 'bridge-behind', row2?.appliedReason)

// ③ 保存全局默认值：默认值与按对象覆盖分开存
const save3 = await service.saveQuota({ revision: view2.revision as number, defaults: { maxPerMinute: 5 } })
const view3 = save3.body as Record<string, unknown>
const defaults3 = (view3.defaults ?? {}) as Record<string, unknown>
ok('默认分钟值是 5', cell(defaults3, 'maxPerMinute')?.value === 5, defaults3)
const row3 = ((view3.items ?? []) as Array<Record<string, unknown>>).find((item) => item.key === 'private:10001')
ok('对象自己的分钟上限没被默认值顶掉', cell(row3, 'maxPerMinute')?.value === 2 && cell(row3, 'maxPerMinute')?.source === 'overlay', row3?.maxPerMinute)

// ③b 桥缺 applyQuotaLimits：必须报「不支持应用」，不能推断成版本问题
{
  const bareRuntime = {
    hostContactLimits: () => ({ 'private:10001': 3 }),
    bridge: {
      connect() {}, disconnect() {}, reconnect() {}, snapshot: () => ({}), actions: {},
      quotaLimitsInEffect: () => ({}),
    },
  } as never
  const bareService = new QqAdminService(settings as never, logger, bareRuntime)
  const bareView = bareService.quotaView().body as Record<string, unknown>
  const bareRow = ((bareView.items ?? []) as Array<Record<string, unknown>>).find((item) => item.key === 'private:10001')
  ok('桥缺应用方法时 appliedReason 是 bridge-unsupported', bareRow?.appliedReason === 'bridge-unsupported', bareRow?.appliedReason)
}

// ③c 桥能应用但缺读回：报「运行时未核验」
{
  const noReadback = {
    hostContactLimits: () => ({ 'private:10001': 3 }),
    bridge: {
      connect() {}, disconnect() {}, reconnect() {}, snapshot: () => ({}), actions: {},
      applyQuotaLimits: () => {},
    },
  } as never
  const view = new QqAdminService(settings as never, logger, noReadback).quotaView().body as Record<string, unknown>
  const item = ((view.items ?? []) as Array<Record<string, unknown>>).find((entry) => entry.key === 'private:10001')
  ok('缺读回时 appliedReason 是 readback-missing', item?.appliedReason === 'readback-missing', item?.appliedReason)
  ok('缺读回时 verified 为假', view.verified === false, view.verified)
}

// ④ 另一对象：只有默认值可用 → 来源是 default
const save4 = await service.saveQuota({
  revision: view3.revision as number,
  target: { kind: 'group', id: '30002' },
  maxPerDay: 7,
})
const view4 = save4.body as Record<string, unknown>
const row4 = ((view4.items ?? []) as Array<Record<string, unknown>>).find((item) => item.key === 'group:30002')
ok('群对象每日上限是 7', cell(row4, 'maxPerDay')?.value === 7 && cell(row4, 'maxPerDay')?.source === 'overlay', row4?.maxPerDay)
ok('群对象的分钟走默认值 5', cell(row4, 'maxPerMinute')?.value === 5 && cell(row4, 'maxPerMinute')?.source === 'default', row4?.maxPerMinute)

// ⑤ 不限模式：三档都报空，来源仍是覆盖
const save5 = await service.saveQuota({
  revision: view4.revision as number,
  target: { kind: 'group', id: '30002' },
  unlimited: true,
})
const view5 = save5.body as Record<string, unknown>
const row5 = ((view5.items ?? []) as Array<Record<string, unknown>>).find((item) => item.key === 'group:30002')
ok('不限对象三档都为 null', cell(row5, 'maxPerHour')?.value === null && cell(row5, 'maxPerMinute')?.value === null && cell(row5, 'maxPerDay')?.value === null, row5)
ok('不限对象的来源标成对象覆盖', cell(row5, 'maxPerHour')?.source === 'overlay' && cell(row5, 'maxPerMinute')?.source === 'overlay', row5?.maxPerHour)

// ⑥ revision 冲突：409，且文件不被改
const stamp = makeOverlay().read().revision
const conflict = await service.saveQuota({ revision: stamp - 1, target: { kind: 'private', id: '10001' }, maxPerMinute: 9 })
ok('旧 revision 返回 409', conflict.status === 409, conflict.body)
ok('冲突后文件里的分钟上限没被改', makeOverlay().read().quotaLimits?.['private:10001']?.mode === 'limited', makeOverlay().read().quotaLimits)

// ⑥a 第 218 轮：清空时区必须是「真的回到默认」——盘上删键、桥收到 null，
// 不能只是不发消息（那样账本还在用上一份自定义时区）。
{
  const zoneCalls: Array<string | null> = []
  const runtimeAny = runtime as any
  const originalZoneRecorder = runtimeAny.bridge.applyQuotaTimeZone
  runtimeAny.bridge.applyQuotaTimeZone = (zone: string | null) => { zoneCalls.push(zone); originalZoneRecorder(zone) }
  const before = makeOverlay().read().revision
  await service.saveQuota({ revision: before, defaults: { timeZone: 'America/New_York' } })
  const mid = makeOverlay().read()
  ok('盘上写入纽约时区', mid.quotaDefaults?.timeZone === 'America/New_York', mid.quotaDefaults)
  ok('桥收到纽约时区', zoneCalls[zoneCalls.length - 1] === 'America/New_York', zoneCalls)
  const viewNY = await service.quotaView()
  ok('视图把时区标成覆盖', (viewNY.body as any).timeZone?.value === 'America/New_York' && (viewNY.body as any).timeZone?.source === 'overlay', (viewNY.body as any).timeZone)

  const rev2 = mid.revision
  await service.saveQuota({ revision: rev2, defaults: { timeZone: '' } })
  const cleared = makeOverlay().read()
  ok('清空后盘上不再有 timeZone 键', cleared.quotaDefaults?.timeZone === undefined, cleared.quotaDefaults)
  ok('清空后桥收到 null（回到默认时区）', zoneCalls[zoneCalls.length - 1] === null, zoneCalls)
  const viewDefault = await service.quotaView()
  const zoneCell = (viewDefault.body as any).timeZone
  ok('清空后视图写「跟随默认」', zoneCell?.value === null && zoneCell?.source === 'default', zoneCell)
  runtimeAny.bridge.applyQuotaTimeZone = originalZoneRecorder
}

// ⑥b 第 216/8 轮：真实覆盖文件 + 应用抛错 —— 失败响应里的 saved/revision 必须和盘上一致，
// 否则页面「已保存、应用失败」这句话就是假的。
{
  const before = makeOverlay().read().revision
  const original = (runtime as any).bridge.applyQuotaLimits
  ;(runtime as any).bridge.applyQuotaLimits = () => { throw new Error('boom') }
  const failed = await service.saveQuota({ revision: before, target: { kind: 'private', id: '10007' }, maxPerMinute: 2 })
  const disk = makeOverlay().read()
  ok('应用抛错时返回 apply-failed', failed.status === 500 && (failed.body as any).error === 'apply-failed', failed.body)
  ok('失败响应标出 saved:true', (failed.body as any).saved === true, failed.body)
  ok('失败响应的 revision 等于盘上新 revision', (failed.body as any).revision === disk.revision && disk.revision === before + 1, { body: failed.body, disk: disk.revision })
  ok('目标额度确实落盘了', JSON.stringify(disk.quotaLimits?.['private:10007']) === JSON.stringify({ mode: 'limited', maxPerMinute: 2 }), disk.quotaLimits?.['private:10007'])
  ;(runtime as any).bridge.applyQuotaLimits = original
}

// ⑥c 第 216 轮 C2：自然日时区与默认额度同一次保存，视图要回读「生效值与来源」。
{
  const before = makeOverlay().read().revision
  const saved = await service.saveQuota({ revision: before, defaults: { maxPerDay: 7, timeZone: 'America/New_York' } })
  ok('时区与默认额度一次保存成功', saved.status === 200 && saved.body.ok === true, saved.body)
  ok('桥拿到的是新时区', appliedZone === 'America/New_York', appliedZone)
  const view = saved.body as Record<string, any>
  ok('视图回读生效时区', view.timeZone?.value === 'America/New_York' && view.timeZone?.source === 'overlay', view.timeZone)
  ok('盘上也写了时区', makeOverlay().read().quotaDefaults?.timeZone === 'America/New_York', makeOverlay().read().quotaDefaults)
  const bad = await service.saveQuota({ revision: makeOverlay().read().revision, defaults: { timeZone: 'Beijing/Nowhere' } })
  ok('非法时区被拒绝（400）', bad.status === 400, bad.body)
  ok('被拒的写没有改动盘上时区', makeOverlay().read().quotaDefaults?.timeZone === 'America/New_York')
}

// ⑦ 非法值：400，零写入
for (const bad of [{ maxPerMinute: 0 }, { maxPerDay: 1.5 }, { maxPerHour: -3 }]) {
  const result = await service.saveQuota({ revision: stamp, target: { kind: 'private', id: '10005' }, ...bad })
  ok(`非法值被拒绝：${JSON.stringify(bad)}`, result.status === 400, result.body)
}
ok('被拒的写没有留下记录', makeOverlay().read().quotaLimits?.['private:10005'] === undefined)

// ⑧ 第 219 轮：清空时区后，**同一个运行中账本**要真的回到默认时区（不只是页面上写「跟随默认」）。
{
  const tzDir = mkdtempSync(join(tmpdir(), 'psyche-quota-service-tz-'))
  const opened = await openDatabase({ file: join(tzDir, 'quota.sqlite3'), driverPreference: 'auto', logger })
  migrate(opened.db, logger)
  const tzdb = opened.db as never
  const tzTarget = { accountId: '10001', scope: 'private' as const, objectId: '20002' }
  tzdb.run(
    `INSERT INTO qq_quota_reservations
       (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch, claim_token, purpose)
     VALUES (?, ?, 'private', ?, ?, 'sent', ?, 0, 'tk', 'reply')`,
    ['svc-tz-1', tzTarget.accountId, tzTarget.objectId, 'k-svc-tz-1', Date.parse('2026-12-01T15:59:50Z')],
  )
  const tzLedger = new QqQuotaLedger({
    db: tzdb,
    timeZone: 'Asia/Shanghai',
    executorId: 'svc-tz',
    now: () => Date.parse('2026-12-01T16:00:10Z'),
  })
  ;(runtime as any).bridge.applyQuotaTimeZone = (zone: string | null) => { tzLedger.setTimeZone(zone ?? 'Asia/Shanghai') }
  ok('上海视角先确认这条记录不算今日（0）', tzLedger.used(tzTarget, 'day') === 0, tzLedger.used(tzTarget, 'day'))
  await service.saveQuota({ revision: makeOverlay().read().revision, defaults: { timeZone: 'America/New_York' } })
  ok('保存纽约后同一账本读到 1', tzLedger.used(tzTarget, 'day') === 1, tzLedger.used(tzTarget, 'day'))
  await service.saveQuota({ revision: makeOverlay().read().revision, defaults: { timeZone: '' } })
  ok('清空时区后同一账本读到 0（真回默认）', tzLedger.used(tzTarget, 'day') === 0, tzLedger.used(tzTarget, 'day'))
}

console.log(`[qq-quota-service] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)

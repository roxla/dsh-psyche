// 第 164/8 轮：每对象小时上限的落库与下发链路。
//
// 这里证明三件事（不重测已有的限流算法）：
// ① 覆盖层能按对象写上限，CAS 冲突与非法值都零写入；
// ② 快照把上限一起带出，应用器把它下发给桥（真的 createOverlayApplier，不是假应用器）；
// ③ 原生路由确实注册在 guardAdmin 之后（读源码断言，与 assemblies 路由的写法一致）。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QqAdminService } from '../dist/lib/qq-admin-service.js'
import { createOverlayApplier } from '../dist/lib/qq-overlay-applier.js'
import { ContactRateLimiter, contactLimitsInEffect, decideQqContact, mergeContactLimits, parseQqContactPolicies, sameContactLimits, sameEffectiveContactLimits } from '../dist/lib/qq-contact-policy.js'
import { QqOverlayConflictError, QqOverlayValidationError, QqSettingsOverlay } from '../dist/lib/qq-settings-overlay.js'

let passed = 0
let failed = 0
function ok(label: string, value: unknown, extra?: unknown): void {
  if (value) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label} ${JSON.stringify({ extra })}`)
  }
}
function eq(label: string, actual: unknown, expected: unknown): void {
  ok(label, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

const logger = { info() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'lb-contact-limits-'))
const file = join(dir, 'qq-overrides.json')

function makeOverlay(): QqSettingsOverlay {
  return new QqSettingsOverlay({ file, logger })
}

async function main(): Promise<void> {
  // ① 写入 / 读回 / 继承语义
  const overlay = makeOverlay()
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, JSON.stringify({ revision: 0 }), 'utf8')
  const rev1 = await overlay.saveContactLimit({ kind: 'private', id: '10002' }, 7, 0)
  eq('保存后 revision 递增', rev1, 1)
  eq('覆盖层读回该对象的上限', overlay.read().contactLimits, { 'private:10002': 7 })
  const snapshot = overlay.effective({ owner: '', extra: [] }, { provider: '', model: '' })
  eq('快照带出上限（判定路径读的就是它）', snapshot.contactLimits, { 'private:10002': 7 })

  // 删掉 = 回到继承：键消失，而不是写成 0
  const rev2 = await overlay.saveContactLimit({ kind: 'private', id: '10002' }, null, rev1)
  eq('删除后 revision 继续递增', rev2, 2)
  eq('删除后不再有覆盖（= 继承宿主值）', overlay.read().contactLimits ?? {}, {})

  // CAS：旧 revision 必须冲突，且不落盘
  let conflict: unknown = null
  try {
    await overlay.saveContactLimit({ kind: 'private', id: '10002' }, 9, rev1)
  } catch (error) {
    conflict = error
  }
  ok('旧 revision 抛冲突而不是覆盖', conflict instanceof QqOverlayConflictError, conflict)
  eq('冲突后文件里没有写入新值', overlay.read().contactLimits ?? {}, {})

  // 非法值：零写入
  let invalid: unknown = null
  try {
    await overlay.saveContactLimit({ kind: 'private', id: '10002' }, 0, rev2)
  } catch (error) {
    invalid = error
  }
  ok('上限 0 被拒绝', invalid instanceof QqOverlayValidationError, invalid)
  eq('拒绝后 revision 不变', overlay.read().revision, rev2)

  // ② 应用器把上限一起下发（真的 createOverlayApplier + 结构等价的桥）
  const applied: Array<Record<string, number>> = []
  const bridge = {
    configTrust: () => ({ trusted: true, reason: null }),
    applyAccess: () => {},
    applyModelSelection: () => {},
    applyReplySchedules: () => {},
    applyBlocked: () => {},
    applyRevoked: () => {},
    applyContactLimits: (limits: Record<string, number>) => {
      applied.push(limits)
    },
    markConfigTrusted: () => {},
    markConfigUntrusted: () => {},
    accessEpochPersistFailed: () => false,
  }
  const applier = createOverlayApplier({ bridge: () => bridge, logger })
  writeFileSync(file, JSON.stringify({ revision: 0, contactLimits: { 'private:20001': 3 } }), 'utf8')
  applier.apply(overlay.effective({ owner: '', extra: [] }, { provider: '', model: '' }))
  eq('应用器把上限下发给桥', applied.at(-1), { 'private:20001': 3 })

  // ②b 第 165 轮：同桥双对象的边界用例——热更新生效、已有计数保留、对象隔离。
  // A 初始 3 → 10（管理写入口改），B 保持 5；两条都先各发 1 条，计数不能被重置。
  const limiter = new ContactRateLimiter()
  const started = parseQqContactPolicies([
    { stableUserId: '10001', maxPerHour: 3 },
    { stableUserId: '10002', maxPerHour: 5 },
  ])
  const t0 = Date.UTC(2026, 0, 5, 2, 0, 0)
  eq('A 初始上限 3：第 1 条放行', decideQqContact(started, '10001', t0, limiter), { action: 'allow' })
  eq('B 初始上限 5：第 1 条放行', decideQqContact(started, '10002', t0, limiter), { action: 'allow' })
  const merged = mergeContactLimits(started, { 'private:10001': 10 })
  const aDecisions: string[] = []
  for (let i = 2; i <= 11; i += 1) {
    aDecisions.push(decideQqContact(merged, '10001', t0 + i * 1000, limiter).action)
  }
  eq('A 改到 10 后：第 2–10 条放行', aDecisions.slice(0, 9), Array(9).fill('allow'))
  eq('A 第 11 条被限频（热更新即时生效、旧计数保留）', aDecisions[9], 'deny')
  eq(
    'A 第 11 条的原因是限频而不是别的',
    decideQqContact(merged, '10001', t0 + 12000, limiter),
    { action: 'deny', reason: 'CONTACT_RATE_LIMIT' },
  )
  const bDecisions: string[] = []
  for (let i = 2; i <= 6; i += 1) {
    bDecisions.push(decideQqContact(merged, '10002', t0 + i * 1000, limiter).action)
  }
  eq('B 不受 A 的热更新影响：第 2–5 条放行', bDecisions.slice(0, 4), Array(4).fill('allow'))
  eq('B 第 6 条按自己的 5 条上限被限频（对象隔离）', bDecisions[4], 'deny')

  // ②e 第 168 轮：走管理入口 + 同一个桥实例的回归（不看发送边界，只看 applied 三态）。
  // 桥自己维护「判定索引里此刻生效的上限」；`frozen` 用来模拟「桥没跟上」。
  const bridgeLimits: Record<string, number> = { 'private:10001': 3, 'private:10002': 5 }
  let frozen = false
  const runtime = {
    hostContactLimits: () => ({ 'private:10001': 3, 'private:10002': 5 }),
    bridge: {
      connect() {}, disconnect() {}, reconnect() {}, snapshot: () => ({}), actions: {},
      applyContactLimits: (limits: Record<string, number>) => {
        if (frozen) return
        for (const [key, value] of Object.entries(limits)) bridgeLimits[key] = value
      },
      contactLimitsInEffect: () => ({ ...bridgeLimits }),
    },
  } as never
  const adminService = new QqAdminService(
    {
      overlay: makeOverlay(),
      hostAccess: () => ({ owner: '', extra: [] }),
      hostModel: () => ({ provider: '', model: '' }),
      apply: (snapshot: { contactLimits?: Record<string, number> }) => {
        runtime.bridge.applyContactLimits(snapshot.contactLimits ?? {})
      },
    } as never,
    { warn() {} },
    runtime,
  )
  writeFileSync(file, JSON.stringify({ revision: 0 }), 'utf8')
  const first = await adminService.saveContactLimit({ target: { kind: 'private', id: '10001' }, maxPerHour: 10, revision: 0 })
  const firstView = first.body as Record<string, unknown>
  ok('A 从继承 3 改为独立 10：桥已跟进 → applied=true', firstView.applied === true, firstView.applied)
  const firstItems = (firstView.items ?? []) as Array<Record<string, unknown>>
  eq('B 始终保持继承 5', firstItems.find((item) => item.key === 'private:10002')?.inherited, 5)
  // 冻结桥：让它「没跟上」。恢复继承后覆盖层里没有 A 了，但桥里还留着 10。
  frozen = true
  const restore = await adminService.saveContactLimit({ target: { kind: 'private', id: '10001' }, maxPerHour: null, revision: firstView.revision as number })
  const restoreView = restore.body as Record<string, unknown>
  ok('A 恢复继承、桥仍为 10 → applied=false / bridge-behind', restoreView.applied === false && restoreView.appliedReason === 'bridge-behind', restoreView.appliedReason)
  frozen = false
  bridgeLimits['private:10001'] = 3
  const reread = adminService.contactLimitsView().body as Record<string, unknown>
  ok('桥回到 3 后 → applied=true', reread.applied === true, reread.applied)

  // ②c 第 165 轮顺手修的键：重新授权写的采集下界必须真的落盘（此前 #mutate 白名单漏了它）。
  const rev3 = await overlay.saveContactLimit({ kind: 'private', id: '10002' }, 4, overlay.read().revision)
  const rev4 = await overlay.releaseRevoked([{ kind: 'private', id: '10002' }], rev3, new Date('2026-11-29T01:00:00.000Z'))
  ok('重新授权写入的采集下界真的落盘了', overlay.read().captureNotBefore?.['private:10002'] === '2026-11-29T01:00:00.000Z', overlay.read().captureNotBefore)
  eq('写采集下界不会丢掉同时存在的上限', overlay.read().contactLimits?.['private:10002'], 4)
  ok('再次读取仍保有下界（不是只在内存里）', makeOverlay().read().captureNotBefore?.['private:10002'] === '2026-11-29T01:00:00.000Z')

  // ②d 第 167 轮：`applied` 必须按「预期有效值」核对，并且能抓到「恢复继承后桥里还留着旧值」。
  const hostLimits = { 'private:10001': 3, 'private:10002': 5 }
  ok('A 独立 10 + B 继承 5，桥正确 → 已生效', sameEffectiveContactLimits({ 'private:10001': 10 }, hostLimits, { 'private:10001': 10, 'private:10002': 5 }))
  ok('桥少了继承的 B → 未核验不算通过', sameEffectiveContactLimits({ 'private:10001': 10 }, hostLimits, { 'private:10001': 10 }) === false)
  ok('A 恢复继承、桥仍是 10 → 判未生效', sameEffectiveContactLimits({}, hostLimits, { 'private:10001': 10, 'private:10002': 5 }) === false)
  ok('A 恢复继承且桥回到 3 → 已生效', sameEffectiveContactLimits({}, hostLimits, hostLimits))
  ok('旧实现（只比覆盖层现存的键）会漏掉残留旧值', sameContactLimits({}, { 'private:10001': 10, 'private:10002': 5 }) === false)
  eq('桥判定索引里 A 已是新值 10、B 仍是 5', contactLimitsInEffect(merged), { 'private:10001': 10, 'private:10002': 5 })
  eq('未应用时索引还是旧值（3 / 5）', contactLimitsInEffect(started), { 'private:10001': 3, 'private:10002': 5 })
  const service = readFileSync('packages/qq/src/business/qq-admin-service.ts', 'utf8')
  ok('接口按预期有效值核对（sameEffectiveContactLimits）', service.includes('sameEffectiveContactLimits('))
  ok('缺宿主读回判「未核验」而不是当成空表', service.includes('host-readback-missing') && service.includes('contactLimitsInEffect?.') === false)
  ok('接口不再只看「桥有没有这个能力」', service.includes('hasContactLimits') === false)
  const bridgeSource = readFileSync('packages/qq/src/business/qq-bridge.ts', 'utf8')
  ok('桥交出判定索引里的实际值', bridgeSource.includes('contactLimitsInEffect(): Record<string, number>'))
  const client = readFileSync('src/client/tabs/qq.ts', 'utf8')
  ok('界面写「已保存，运行时未核验」', client.includes('（已保存，运行时未核验）'))
  ok('读取失败不写成「未设上限」', client.includes('上限读取失败'))

  // ③ 路由接线：必须挂在 guardAdmin 之后，且 GET/POST 都走同一服务
  const index = readFileSync('src/index.ts', 'utf8')
  const routes = readFileSync('packages/qq/src/business/qq-admin-routes.ts', 'utf8')
  const at = routes.indexOf("route('contact-limits',")
  ok('原生路由已注册', at >= 0 && index.includes('...createQqAdminRoutes<HttpRequest, HttpResponse>'))
  const head = routes.slice(at, routes.indexOf('\n    route(', at + 1))
  ok('路由在 guardAdmin 之后闸门', index.includes('if (!guardAdmin(request, response, { method })) return null') &&
    routes.includes('const owner = options.owner(request, response, method)') && head.includes('withService'))
  ok('GET 走 contactLimitsView、POST 走 saveContactLimit', /contactLimitsView\(\)/.test(head) && /saveContactLimit\(body\)/.test(head))

  console.log(`[qq-contact-limits] ${passed} 通过 / ${failed} 失败`)
  if (failed > 0) process.exitCode = 1
}

await main()

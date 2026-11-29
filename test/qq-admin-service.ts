// QQ-UI-2a：共享管理服务的行为锁。
//
// 这个服务存在的唯一理由是「单一配置写入口」：控制中心与 QQ Tab 原生编辑必须走同一份
// 保存/校验/热更新逻辑。所以这里测的不是 HTTP 状态码，而是**服务契约**：
//   ① 没覆盖时继承宿主值，来源标 host；
//   ② 保存后来源变 overlay，且 apply 恰好收到一次新快照（热更新路径唯一）；
//   ③ 旧 revision / 非法值 → 零写入（磁盘内容一个字节都不变），并给出可分辨的错误码；
//   ④ 保存私聊名单不会顺手清空群白名单（groups 缺省继承当前生效值）；
//   ⑤ prepareAccess 在写文件之前执行；它失败则整次变更作废（迁移 37 的两阶段顺序）；
//   ⑥ 目录不可用时模型保存一律拒绝（不拿上次保存值假装可用）；
//   ⑦ 空档位不落盘（「跟随默认」不该变成一条看似有效、实则无效的 effort）。
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QqAdminService, type QqAdminSettings } from '../dist/lib/qq-admin-service.js'
import { QqSettingsOverlay, type QqOverlaySnapshot } from '../dist/lib/qq-settings-overlay.js'
import type { QqModelCatalog, QqModelSelectionInput } from '../dist/lib/qq-model-catalog.js'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const HOST_ACCESS = { owner: '695115698', extra: ['10001'], groups: ['70001'] }
const HOST_MODEL = { provider: 'deepseek-account', model: 'deepseek-flash' }

function stubCatalog(overrides: Partial<QqModelCatalog> = {}): QqModelCatalog {
  return {
    view: async () => ({
      available: true,
      providers: [{ id: 'deepseek-account', name: 'DeepSeek' }],
      models: [{ id: 'deepseek-flash', name: 'Flash', provider: 'deepseek-account' }],
      efforts: [
        { id: 'low', name: '低' },
        { id: 'high', name: '高' },
      ],
    }),
    efforts: async () => ({ available: true, notOffered: false, efforts: [{ id: 'low', name: '低' }] }),
    validate: async () => null,
    ...overrides,
  }
}

interface Harness {
  dir: string
  file: string
  snapshots: QqOverlaySnapshot[]
  prepared: Array<{ owner: string; extra: string[] } | null>
  service: QqAdminService
  raw: () => string | null
  done: () => void
}

function harness(patch: Partial<QqAdminSettings> = {}, catalog = stubCatalog()): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-admin-'))
  const file = join(dir, 'qq-overrides.json')
  const overlay = new QqSettingsOverlay({ file })
  const snapshots: QqOverlaySnapshot[] = []
  const prepared: Array<{ owner: string; extra: string[] } | null> = []
  const settings: QqAdminSettings = {
    overlay,
    hostAccess: () => HOST_ACCESS,
    hostModel: () => HOST_MODEL,
    apply: (snapshot) => snapshots.push(snapshot),
    prepareAccess: (access) => prepared.push(access),
    catalog,
    ...patch,
  }
  return {
    dir,
    file,
    snapshots,
    prepared,
    service: new QqAdminService(settings),
    raw: () => {
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return null
      }
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** 路径①：没有覆盖文件时整组继承宿主值。 */
await test('没有覆盖时继承宿主值，来源是 host', () => {
  const h = harness()
  try {
    const view = h.service.accessView()
    assert.equal(view.status, 200)
    assert.equal(view.body.available, true)
    assert.equal(view.body.corrupt, false)
    assert.equal(view.body.hasOverride, false)
    assert.equal(view.body.source, 'host')
    assert.equal(view.body.owner, HOST_ACCESS.owner)
    assert.deepEqual(view.body.extra, HOST_ACCESS.extra)
    assert.equal(h.raw(), null, '只读视图不得创建覆盖文件')
  } finally {
    h.done()
  }
})

/** 路径②：保存成功 → 来源 overlay，apply 收到且只收到一次新快照。 */
await test('保存后来源变 overlay，apply 恰好一次', async () => {
  const h = harness()
  try {
    const result = await h.service.saveAccess({ revision: 0, owner: '70000', extra: ['10002'] })
    assert.equal(result.status, 200)
    assert.equal(result.body.ok, true)
    assert.equal(result.body.hasOverride, true)
    assert.equal(result.body.source, 'overlay')
    assert.equal(result.body.owner, '70000')
    assert.deepEqual(result.body.extra, ['10002'])
    assert.equal(h.snapshots.length, 1)
    assert.equal(h.snapshots[0].access.owner, '70000')
    // prepareAccess 先记后写：记下的内容必须等于这次提交的意图。
    assert.equal(h.prepared.length, 1)
    assert.deepEqual(h.prepared[0], { owner: '70000', extra: ['10002'], groups: HOST_ACCESS.groups })
  } finally {
    h.done()
  }
})

/** 路径③：旧 revision → 409 且磁盘不变。 */
await test('旧 revision 被拒且零写入', async () => {
  const h = harness()
  try {
    const first = await h.service.saveAccess({ revision: 0, owner: '70000', extra: [] })
    assert.equal(first.status, 200)
    const before = h.raw()
    const second = await h.service.saveAccess({ revision: 0, owner: '70001', extra: [] })
    assert.equal(second.status, 409)
    assert.equal(second.body.error, 'revision-conflict')
    assert.equal(typeof second.body.revision, 'number')
    assert.equal(h.raw(), before, '冲突时磁盘内容必须一字不变')
    assert.equal(h.snapshots.length, 1, '冲突不该再 apply 一次')
  } finally {
    h.done()
  }
})

/** 路径③（续）：非法值 → 400 且磁盘不变。 */
await test('非法 QQ 号被拒且零写入', async () => {
  const h = harness()
  try {
    const result = await h.service.saveAccess({ revision: 0, owner: 'not-a-qq', extra: [] })
    assert.equal(result.status, 400)
    assert.equal(result.body.error, 'invalid-input')
    assert.equal(h.raw(), null)
  } finally {
    h.done()
  }
})

/** 路径④：只改私聊名单不得清空群白名单。 */
await test('保存私聊名单保留群白名单', async () => {
  const h = harness()
  try {
    const result = await h.service.saveAccess({ revision: 0, owner: HOST_ACCESS.owner, extra: ['10009'] })
    assert.equal(result.status, 200)
    const written = JSON.parse(h.raw() ?? '{}')
    assert.deepEqual(written.access.groups, HOST_ACCESS.groups)
  } finally {
    h.done()
  }
})

/** 路径⑤：prepareAccess 失败 = 整次变更作废。 */
await test('prepareAccess 抛错时零写入', async () => {
  const h = harness({
    prepareAccess: () => {
      throw new Error('准备阶段失败')
    },
  })
  try {
    const result = await h.service.saveAccess({ revision: 0, owner: '70003', extra: [] })
    assert.equal(result.status, 500)
    assert.equal(result.body.error, 'write-failed')
    assert.equal(h.raw(), null, '准备阶段失败后不允许留下半份配置')
    assert.equal(h.snapshots.length, 0)
  } finally {
    h.done()
  }
})

/** 路径⑤（续）：恢复宿主默认 = 删除覆盖，回到 host 来源。 */
await test('clearAccess 回到宿主值', async () => {
  const h = harness()
  try {
    await h.service.saveAccess({ revision: 0, owner: '70000', extra: [] })
    const cleared = await h.service.clearAccess({ revision: 1 })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.hasOverride, false)
    assert.equal(cleared.body.source, 'host')
    assert.equal(cleared.body.owner, HOST_ACCESS.owner)
  } finally {
    h.done()
  }
})

/** 路径⑥：没有 settings（宿主未接线）时只读可用、写入拒绝。 */
await test('settings 缺省时只读可用、写入拒绝', async () => {
  const service = new QqAdminService(undefined)
  assert.equal(service.available, false)
  const view = service.accessView()
  assert.equal(view.status, 200)
  assert.equal(view.body.available, false)
  const write = await service.saveAccess({ revision: 0, owner: '70000', extra: [] })
  assert.equal(write.status, 409)
  assert.equal(write.body.error, 'settings-unavailable')
})

/** 路径⑦：模型——目录不可用一律拒绝保存。 */
await test('目录不可用时不保存模型', async () => {
  const h = harness({}, stubCatalog({ view: async () => ({ available: false, error: '没有 llm 服务', providers: [], models: [], efforts: [] }) }))
  try {
    const result = await h.service.saveModel({ revision: 0, provider: 'p', model: 'm' })
    assert.equal(result.status, 503)
    assert.equal(result.body.error, 'catalog-unavailable')
    assert.equal(h.raw(), null)
  } finally {
    h.done()
  }
})

/** 路径⑦（续）：validate 给理由 → 400，理由原样透出。 */
await test('validate 拒绝时零写入并透出理由', async () => {
  const h = harness({}, stubCatalog({ validate: async (selection: QqModelSelectionInput) => (selection.model === 'x' ? '未知模型 x' : null) }))
  try {
    const result = await h.service.saveModel({ revision: 0, provider: 'deepseek-account', model: 'x' })
    assert.equal(result.status, 400)
    assert.equal(result.body.error, 'invalid-selection')
    assert.match(String(result.body.message), /未知模型 x/)
    assert.equal(h.raw(), null)
  } finally {
    h.done()
  }
})

/** 路径⑦（续）：保存成功 → model 组 overlay，空档位不落盘。 */
await test('保存模型：来源 overlay，空档位不落盘', async () => {
  const h = harness()
  try {
    const result = await h.service.saveModel({
      revision: 0,
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      reasoningEffort: '',
    })
    assert.equal(result.status, 200)
    assert.equal(result.body.hasOverride, true)
    assert.equal(result.body.source, 'overlay')
    assert.equal(result.body.saved.provider, 'deepseek-account')
    assert.equal(result.body.saved.model, 'deepseek-flash')
    assert.equal('reasoningEffort' in result.body.saved, false, '空档位不该出现在保存值里')
    const written = JSON.parse(h.raw() ?? '{}')
    assert.equal(written.modelSelection.reasoningEffort, undefined)
    assert.equal(h.snapshots.length, 1)
  } finally {
    h.done()
  }
})

/** 路径⑦（续）：clearModel 回到宿主值。 */
await test('clearModel 回到宿主默认模型', async () => {
  const h = harness()
  try {
    await h.service.saveModel({ revision: 0, provider: 'deepseek-account', model: 'deepseek-flash' })
    const cleared = await h.service.clearModel({ revision: 1 })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.hasOverride, false)
    assert.equal(cleared.body.source, 'host')
    assert.equal(cleared.body.saved.provider, HOST_MODEL.provider)
  } finally {
    h.done()
  }
})

/** 路径⑦（续）：efforts 走目录，不缓存首模型结果。 */
await test('efforts 委托给目录', async () => {
  const h = harness()
  try {
    const result = await h.service.efforts('deepseek-account', 'deepseek-flash')
    assert.equal(result.status, 200)
    assert.equal(result.body.available, true)
    assert.deepEqual(result.body.efforts.map((entry: any) => entry.id), ['low'])
  } finally {
    h.done()
  }
})

/**
 * 路径⑧（补证 2B-06，GPT 第 111/8 轮要求）：**不同配置组**交错写入。
 *
 * 上一轮只证明了两个读者在同一组（replySchedules）里不互相覆盖；这一条补的是
 * 「A 写 replySchedules、B 拿旧 revision 写 access」——B 必须被 409 挡住且零写入，
 * 重读之后写入成功，磁盘里两个配置组都在。旧实现若把整份快照写回，这里会丢组。
 */
await test('不同配置组交错写入：旧 revision 被拒、重读后两组共存', async () => {
  const h = harness()
  try {
    const dir = mkdtempSync(join(tmpdir(), 'psyche-admin-b-'))
    const file = join(dir, 'qq-overrides.json')
    // 两个独立读者：A = 宿主原生路由用的服务，B = 控制中心用的服务。
    const overlayA = new QqSettingsOverlay({ file })
    const overlayB = new QqSettingsOverlay({ file })
    const appliedA: QqOverlaySnapshot[] = []
    const appliedB: QqOverlaySnapshot[] = []
    const makeSettings = (overlay: QqSettingsOverlay, applied: QqOverlaySnapshot[]): QqAdminSettings => ({
      overlay,
      hostAccess: () => HOST_ACCESS,
      hostModel: () => HOST_MODEL,
      apply: (snapshot) => applied.push(snapshot),
      catalog: stubCatalog(),
    })
    const serviceA = new QqAdminService(makeSettings(overlayA, appliedA))
    const serviceB = new QqAdminService(makeSettings(overlayB, appliedB))
    // 两个入口打开时都读到 revision=0。
    assert.equal(serviceA.replySchedulesView().body.revision, 0)
    assert.equal(serviceB.accessView().body.revision, 0)
    // A 先写 replySchedules。
    const wrote = await serviceA.saveReplyRule({
      revision: 0,
      target: { kind: 'private', id: '10001' },
      rule: { mode: 'paused' },
    })
    assert.equal(wrote.status, 200)
    const afterABytes = readFileSync(file, 'utf8')
    const afterA = JSON.parse(afterABytes)
    assert.equal(afterA.revision, 1)
    // B 拿旧 revision 写 access（不同配置组）→ 必须 409，且磁盘不变。
    const stale = await serviceB.saveAccess({ revision: 0, owner: '695115698', extra: ['20002'] })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error, 'revision-conflict')
    assert.equal(readFileSync(file, 'utf8'), afterABytes, '被拒的写入不得改动磁盘')
    assert.equal(appliedB.length, 0, '被拒的写入不得触发 B 的热更新')
    // B 重读后写 access → 成功，两组都在。
    const fresh = Number(serviceB.accessView().body.revision)
    const retried = await serviceB.saveAccess({ revision: fresh, owner: '695115698', extra: ['20002'] })
    assert.equal(retried.status, 200)
    const final = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(final.revision, 2)
    assert.equal(final.replySchedules['private:10001'].mode, 'paused', 'A 写的时段必须还在')
    assert.deepEqual(final.access.extra, ['20002'], 'B 写的名单必须落地')
    assert.equal(appliedB.length, 1, '成功的写入恰好触发一次热更新')
    rmSync(dir, { recursive: true, force: true })
  } finally {
    h.done()
  }
})

// 第 113/8 轮第 ①条：保存成功但应用失败，必须与「保存失败」区分开。
// 现场是磁盘已写成新配置、运行时还没接上：如果回成普通 500，页面会说「没保存」，
// 用户再保存时拿旧 revision 得 409，看起来像配置永久坏了。
await test('保存成功但应用失败：回 saved=true + revision，磁盘已写、运行时未接上', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-admin-apply-'))
  try {
    const file = join(dir, 'qq-overrides.json')
    const overlay = new QqSettingsOverlay({ file })
    let fail = true
    const service = new QqAdminService({
      overlay,
      hostAccess: () => HOST_ACCESS,
      hostModel: () => HOST_MODEL,
      apply: () => {
        if (fail) throw new Error('桥接已停止')
      },
      catalog: stubCatalog(),
    })
    const result = await service.saveAccess({ revision: 0, owner: '695115698', extra: ['10002'] })
    assert.equal(result.status, 500)
    assert.equal(result.body.error, 'apply-failed')
    assert.equal(result.body.saved, true, '必须明说「已保存」')
    assert.equal(result.body.revision, 1, '要回报落盘的修订号，页面才能拿它重试')
    assert.match(String(result.body.message), /桥接已停止/)
    // 磁盘确实是新配置：这里不能假装整次失败、也不能悄悄回滚。
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(disk.access.extra, ['10002'])
    assert.equal(disk.revision, 1)
    // 恢复之后带新 revision 再保存一次 → 成功（revison 2）。
    fail = false
    const retried = await service.saveAccess({ revision: 1, owner: '695115698', extra: ['10002'] })
    assert.equal(retried.status, 200)
    assert.equal(retried.body.revision, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 第 113/8 轮第 ③条：同值保存不能被「无变更优化」跳过 apply，否则应用失败后救不回来。
// 判定函数本身是纯函数，这里直接按契约验：不可信 → 一律 apply。
await test('同值保存：运行时不可信时仍然重放 apply（不跳过）', async () => {
  const { decideOverlayApply, overlayFileSignature, overlaySignature } = await import('../dist/lib/qq-overlay-reload.js')
  const h = harness()
  try {
    const first = await h.service.saveAccess({ revision: 0, owner: '695115698', extra: ['10001'] })
    assert.equal(first.status, 200)
    const snapshot = h.snapshots[h.snapshots.length - 1]
    // 同内容、更高修订号、且运行时「可信」：优化生效，只抬水位。
    const trustedDecision = decideOverlayApply(
      { revision: snapshot.revision, fileSignature: overlayFileSignature(snapshot), effectiveSignature: overlaySignature(snapshot) },
      { ...snapshot, revision: snapshot.revision + 1 },
      { trusted: true },
    )
    assert.equal(trustedDecision, 'record-revision')
    // 同样输入，但运行时不可信（上次应用失败）：必须重放。
    const untrustedDecision = decideOverlayApply(
      { revision: snapshot.revision, fileSignature: overlayFileSignature(snapshot), effectiveSignature: overlaySignature(snapshot) },
      { ...snapshot, revision: snapshot.revision + 1 },
      { trusted: false },
    )
    assert.equal(untrustedDecision, 'apply')
  } finally {
    h.done()
  }
})

// ── QQ-UI-2d：群白名单（2D-01 … 2D-08）────────────────────────────────────
await test('2D-01 群白名单可增删，视图如实回显', async () => {
  const h = harness()
  try {
    const added = await h.service.saveAccess({ revision: 0, groups: ['70001', '70002'] })
    assert.equal(added.status, 200)
    assert.deepEqual(added.body.groups, ['70001', '70002'])
    const removed = await h.service.saveAccess({ revision: added.body.revision, groups: ['70002'] })
    assert.equal(removed.status, 200)
    assert.deepEqual(removed.body.groups, ['70002'], '删除后只剩一个群')
  } finally {
    h.done()
  }
})

await test('2D-02/03 改群名单不动私聊名单、Owner、模型与时段的键', async () => {
  const h = harness()
  try {
    const base = await h.service.saveAccess({ revision: 0, owner: '695115698', extra: ['10001'] })
    assert.equal(base.status, 200)
    const saved = await h.service.saveModel({ revision: base.body.revision, provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.equal(saved.status, 200)
    const grouped = await h.service.saveAccess({ revision: saved.body.revision, groups: ['70001'] })
    assert.equal(grouped.status, 200)
    assert.deepEqual(grouped.body.extra, ['10001'], '私聊名单没被群名单覆盖')
    assert.equal(grouped.body.owner, '695115698', 'Owner 没被覆盖')
    const model = await h.service.modelView()
    assert.equal(model.body.saved.provider, 'deepseek-account')
    assert.equal(model.body.saved.model, 'deepseek-flash')
  } finally {
    h.done()
  }
})

await test('2D-04 陈旧 revision 写群名单被拒且磁盘不变', async () => {
  const h = harness()
  try {
    const first = await h.service.saveAccess({ revision: 0, groups: ['70001'] })
    assert.equal(first.status, 200)
    const before = h.raw()
    const stale = await h.service.saveAccess({ revision: 0, groups: ['70009'] })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error, 'revision-conflict')
    assert.equal(h.raw(), before, '被拒的写入不能落到磁盘')
  } finally {
    h.done()
  }
})

await test('2D-06 应用失败后再局部改群名单，不覆盖其他配置', async () => {
  // 第 117/118 轮要求的那条反证：磁盘已保存、运行时没接上时，
  // 用户只会改一处（群名单）；这次保存不得顺手把 Owner / 私聊名单 / 模型 / 时段抹掉。
  let failNext = false
  const applied: QqOverlaySnapshot[] = []
  const h = harness({
    apply: (snapshot) => {
      if (failNext) {
        failNext = false
        throw new Error('桥接未连接')
      }
      applied.push(snapshot)
    },
  })
  try {
    // 先落一组「其他配置」，证明它们真的在磁盘上
    const seed = await h.service.saveModel({ revision: 0, provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.equal(seed.status, 200, JSON.stringify(seed.body))

    // 第一次改群名单：磁盘写了，但应用失败
    failNext = true
    const failed = await h.service.saveAccess({ revision: 1, groups: ['70002'] })
    assert.equal(failed.status, 500)
    assert.equal(failed.body.error, 'apply-failed')
    assert.equal(failed.body.saved, true)
    const afterFailure = JSON.parse(h.raw())
    assert.deepEqual(afterFailure.access.groups, ['70002'])

    // 第二次只改群名单（带上失败后拿到的新 revision）
    const retry = await h.service.saveAccess({ revision: Number(failed.body.revision), groups: ['70003'] })
    assert.equal(retry.status, 200, JSON.stringify(retry.body))
    const disk = JSON.parse(h.raw())
    assert.deepEqual(disk.access.groups, ['70003'])
    assert.equal(disk.access.owner, HOST_ACCESS.owner, 'Owner 不能被这次局部保存覆盖掉')
    assert.deepEqual(disk.access.extra, HOST_ACCESS.extra, '私聊名单不能被这次局部保存覆盖掉')
    assert.deepEqual(disk.modelSelection, { provider: 'deepseek-account', model: 'deepseek-flash' })
  } finally {
    h.done()
  }
})

await test('2D-07 群白名单重开后仍在（持久化，不是内存）', async () => {
  const h = harness()
  try {
    const saved = await h.service.saveAccess({ revision: 0, groups: ['70001'] })
    assert.equal(saved.status, 200)
    const reopened = new QqAdminService({
      overlay: new QqSettingsOverlay({ file: h.file }),
      hostAccess: () => HOST_ACCESS,
      hostModel: () => HOST_MODEL,
      apply: () => undefined,
      catalog: stubCatalog(),
    })
    const view = reopened.accessView()
    assert.deepEqual(view.body.groups, ['70001'])
  } finally {
    h.done()
  }
})

await test('2D-08 没有管理服务时写群名单被拒且不产生文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-admin-nosettings-'))
  try {
    const service = new QqAdminService(undefined)
    const refused = await service.saveAccess({ revision: 0, groups: ['70001'] })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.error, 'settings-unavailable')
    assert.equal(existsSync(join(dir, 'qq-overrides.json')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('3C-01 模型页分开报「宿主当前配置」与「新建 Agent 的模型配置」，有覆盖时标明适用范围', async () => {
  const h = harness()
  try {
    // 没有覆盖：两者相同，来源是宿主。
    const inherit = await h.service.modelView()
    assert.deepEqual(inherit.body.host, { provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.deepEqual(inherit.body.nextSession, { provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.equal(inherit.body.hasOverride, false)
    assert.equal(inherit.body.appliesTo, 'new-sessions')
    // 保存覆盖：宿主配置不动，新建 Agent 的值变。
    const saved = await h.service.saveModel({
      revision: inherit.body.revision,
      provider: 'deepseek-account',
      model: 'deepseek-flash-mini',
    })
    assert.equal(saved.status, 200)
    const override = await h.service.modelView()
    assert.deepEqual(override.body.host, { provider: 'deepseek-account', model: 'deepseek-flash' }, '宿主配置值不能被覆盖值顶替')
    assert.deepEqual(override.body.nextSession, { provider: 'deepseek-account', model: 'deepseek-flash-mini' })
    assert.equal(override.body.hasOverride, true)
    assert.equal(override.body.saved.model, 'deepseek-flash-mini')
  } finally {
    h.done()
  }
})

await test('3C-02 第 175 轮回归：宿主配置改了，host 行跟着变，nextSession 仍是覆盖值', async () => {
  let hostModelValue = { provider: 'deepseek-account', model: 'deepseek-flash' }
  const h = harness({ hostModel: () => hostModelValue })
  try {
    const inherit = await h.service.modelView()
    const saved = await h.service.saveModel({
      revision: inherit.body.revision,
      provider: 'deepseek-account',
      model: 'deepseek-flash-mini',
    })
    assert.equal(saved.status, 200)
    const before = await h.service.modelView()
    assert.deepEqual(before.body.host, { provider: 'deepseek-account', model: 'deepseek-flash' })
    assert.deepEqual(before.body.nextSession, { provider: 'deepseek-account', model: 'deepseek-flash-mini' })
    // 宿主配置在别处被改：本页重读后宿主行必须跟着变，覆盖值不能被宿主值顶替。
    hostModelValue = { provider: 'deepseek-account', model: 'deepseek-flash-v2' }
    const after = await h.service.modelView()
    assert.deepEqual(after.body.host, { provider: 'deepseek-account', model: 'deepseek-flash-v2' }, '宿主配置变了，宿主行要跟着变')
    assert.deepEqual(after.body.nextSession, { provider: 'deepseek-account', model: 'deepseek-flash-mini' }, '有覆盖时仍用覆盖值，不能被新的宿主值顶替')
    assert.equal(after.body.hasOverride, true)
  } finally {
    h.done()
  }
})

console.log(`[qq-admin-service] ${passed} 通过 / 0 失败`)
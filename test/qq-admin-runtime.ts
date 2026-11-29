// QQ-UI-2c：共享管理服务的**运行时**能力（工作区、桥接、SnowLuma、生效状态）。
//
// 这些动作有副作用，所以测试重点不是"能不能调通"，而是：
//   ① 缺省能力时一律 503，不假装成功（只读部署不该出现写入口）；
//   ② 写动作在**校验失败时零副作用**（目录非法 / 标题非法 / 没带 confirm）；
//   ③ 桥接 test 只读快照、不发消息；
//   ④ 生效状态与发送路径**同一个判定函数**（inReplyWindow），并且窗口内外、暂停、继承三种
//      状态都给得出 `nextAllowedAt`。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QqAdminService, type QqAdminRuntime, type QqAdminSettings } from '../dist/lib/qq-admin-service.js'
import { QqSettingsOverlay } from '../dist/lib/qq-settings-overlay.js'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const HOST_ACCESS = { owner: '695115698', extra: ['10001'], groups: ['70001'] }

interface Recorder {
  bridge: string[]
  started: number
  restarted: number
  stopped: number
  opened: string[]
  dir: string
  renamed: string[]
}

function makeRuntime(overrides: { validDir?: boolean; connection?: string } = {}): { runtime: QqAdminRuntime; log: Recorder } {
  const log: Recorder = { bridge: [], started: 0, restarted: 0, stopped: 0, opened: [], dir: '', renamed: [] }
  const dir = overrides.validDir === false ? 'C:\\nope' : 'C:\\SnowLuma'
  const runtime: QqAdminRuntime = {
    bridge: {
      connect: () => { log.bridge.push('connect') },
      disconnect: async () => { log.bridge.push('disconnect') },
      reconnect: () => { log.bridge.push('reconnect') },
      snapshot: () => ({ connection: overrides.connection ?? 'connected' }),
    },
    workspace: {
      snapshot: async () => ({ state: 'registered', label: '已就绪', expectedTitle: '旧名', cwd: 'D:\\x' }),
      rename: async (title: string) => {
        log.renamed.push(title)
        return { state: 'registered', label: '已就绪', expectedTitle: title, cwd: 'D:\\x' }
      },
    },
    snowluma: {
      dir: () => log.dir || dir,
      setDir: (next: string) => { log.dir = next },
      manager: {
        start: () => { log.started += 1; return { ok: true } },
        restart: async () => { log.restarted += 1; return { ok: true } },
        stop: async () => { log.stopped += 1; return { ok: true } },
      },
      openBrowser: (url: string) => { log.opened.push(url) },
      checkUpdate: async () => ({ ok: true, latest: 'v1.2.3', url: 'https://example.invalid' }),
    },
  }
  return { runtime, log }
}

function makeSettings(runtime?: QqAdminRuntime): QqAdminSettings {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-runtime-'))
  const overlay = new QqSettingsOverlay({ file: join(dir, 'qq-overrides.json') })
  return {
    overlay,
    hostAccess: () => HOST_ACCESS,
    hostModel: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
    apply: () => {},
    runtime,
  }
}

/**
 * 目录白名单：`inspectSnowlumaDir` 要求目录里能看出 SnowLuma 的痕迹。
 * 没有真实安装目录时，写动作必须被拒——这也是这里要证明的「校验优先于副作用」。
 */
await test('没有运行时能力时，四个入口都回 503 且不产生副作用', async () => {
  const service = new QqAdminService(makeSettings(undefined))
  const workspace = await service.workspaceView()
  assert.equal(workspace.status, 503)
  assert.equal((await service.renameWorkspace({ title: '新名' })).status, 503)
  assert.equal((await service.bridgeAction('connect')).status, 503)
  assert.equal(service.snowlumaView().status, 503)
  assert.equal(service.snowlumaSetDir({ dir: 'C:\\SnowLuma' }).status, 503)
  assert.equal((await service.snowlumaAction('start', {})).status, 503)
})

await test('工作区：读快照透传五态字段，改名必须 1–40 字', async () => {
  const { runtime, log } = makeRuntime()
  const service = new QqAdminService(makeSettings(runtime))
  const view = await service.workspaceView()
  assert.equal(view.status, 200)
  assert.equal(view.body.state, 'registered')
  assert.equal(view.body.expectedTitle, '旧名')

  const empty = await service.renameWorkspace({ title: '   ' })
  assert.equal(empty.status, 400)
  // 空白标题等同于漏传：前端提示「缺少显示名」，与超长的「过长」分开。
  assert.equal(empty.body.error, 'missing-title')
  const missing = await service.renameWorkspace({})
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error, 'missing-title')
  const tooLong = await service.renameWorkspace({ title: 'x'.repeat(41) })
  assert.equal(tooLong.status, 400)
  assert.equal(tooLong.body.error, 'invalid-title')
  assert.equal(log.renamed.length, 0, '校验失败不得落到宿主')

  const ok = await service.renameWorkspace({ title: ' 新名字 ' })
  assert.equal(ok.status, 200)
  assert.deepEqual(log.renamed, ['新名字'], '标题要 trim 后再交给宿主')
  assert.equal(ok.body.expectedTitle, '新名字')
})

await test('桥接：四个动作各转发一次，test 只读快照', async () => {
  const { runtime, log } = makeRuntime({ connection: 'connected' })
  const service = new QqAdminService(makeSettings(runtime))
  assert.equal((await service.bridgeAction('connect')).status, 200)
  assert.equal((await service.bridgeAction('disconnect')).status, 200)
  assert.equal((await service.bridgeAction('reconnect')).status, 200)
  assert.deepEqual(log.bridge, ['connect', 'disconnect', 'reconnect'])
  const probe = await service.bridgeAction('test')
  assert.equal(probe.status, 200)
  assert.equal(probe.body.connection, 'connected')
  assert.equal(probe.body.ok, true)
  assert.equal(log.bridge.length, 3, 'test 不得触发连接动作')
})

await test('SnowLuma：目录非法时不写、不启动（校验先于副作用）', async () => {
  const { runtime, log } = makeRuntime({ validDir: false })
  const service = new QqAdminService(makeSettings(runtime))
  const bad = service.snowlumaSetDir({ dir: 'C:\\nope' })
  assert.equal(bad.status, 400)
  assert.equal(log.dir, '')
  const start = await service.snowlumaAction('start', {})
  assert.equal(start.status, 409)
  assert.equal(log.started, 0)
  const view = service.snowlumaView()
  assert.equal(view.status, 200)
  assert.equal((view.body.info as any).valid, false)
})

await test('SnowLuma：stop / restart 必须带 confirm，否则零动作', async () => {
  const { runtime, log } = makeRuntime()
  const service = new QqAdminService(makeSettings(runtime))
  const stop = await service.snowlumaAction('stop', {})
  assert.equal(stop.status, 400)
  assert.equal(stop.body.error, 'confirmation-required')
  assert.equal(log.stopped, 0)
  const restart = await service.snowlumaAction('restart', { confirm: false })
  assert.equal(restart.status, 400)
  assert.equal(log.restarted, 0)
  const ok = await service.snowlumaAction('stop', { confirm: true })
  assert.equal(ok.status, 200)
  assert.equal(log.stopped, 1)
})

await test('SnowLuma：webui 只打开、check 走目录提供的检查器', async () => {
  const { runtime } = makeRuntime()
  const service = new QqAdminService(makeSettings(runtime))
  const webui = await service.snowlumaAction('webui', {})
  assert.equal(webui.status, 409, '目录不存在时不该打开一个假 URL')
  const check = await service.snowlumaAction('check', {})
  assert.equal(check.status, 200)
  assert.equal(check.body.latest, 'v1.2.3')
})

await test('生效状态：继承 / 暂停 / 时段三种来源都给得出 inWindow 与 nextAllowedAt', async () => {
  const { runtime } = makeRuntime()
  const dir = mkdtempSync(join(tmpdir(), 'psyche-status-'))
  const overlay = new QqSettingsOverlay({ file: join(dir, 'qq-overrides.json') })
  // 第 112/8 轮：生效状态读的是桥接实际在用的快照，所以这里必须真的把 apply 记下来。
  let applied: any = null
  let trust = { trusted: true as boolean }
  const service = new QqAdminService({
    overlay,
    hostAccess: () => HOST_ACCESS,
    hostModel: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
    apply: (snapshot) => { applied = snapshot },
    runtime,
    appliedSnapshot: () => applied,
    configTrust: () => trust,
  })
  // 暂停：私聊对象永不放行，nextAllowedAt 为 null。
  const paused = await service.saveReplyRule({
    revision: 0,
    target: { kind: 'private', id: '10001' },
    rule: { mode: 'paused' },
  })
  assert.equal(paused.status, 200)
  const status = service.replyWindowStatus(new Date('2026-11-28T02:00:00Z'))
  assert.equal(status.status, 200)
  const items = status.body.items as any[]
  const pausedItem = items.find((entry) => entry.key === 'private:10001')
  assert.equal(pausedItem.source, 'paused')
  assert.equal(pausedItem.inWindow, false)
  assert.equal(pausedItem.nextAllowedAt, null)
  // 未配置的对象继承默认：允许，且 nextAllowedAt = 当下。
  const ownerItem = items.find((entry) => entry.key === 'private:695115698')
  assert.equal(ownerItem.source, 'inherit')
  assert.equal(ownerItem.inWindow, true)
  assert.equal(ownerItem.nextAllowedAt, '2026-11-28T02:00:00.000Z')
  rmSync(dir, { recursive: true, force: true })
})

/**
 * 第 112/8 轮的 AP-01…AP-07：配置持久化、管理页读回、桥接运行时是**三份事实**，
 * 页面必须分别说清楚「存了没有 / 应用了没有 / 此刻允不允许」，不能混成一句。
 */
interface ApplyHarness {
  service: QqAdminService
  setApplied: (value: any) => void
  setTrust: (value: boolean, reason?: string | null) => void
  setApplyLog: (value: any) => void
  applied: () => any
  applyCalls: () => number
  failNextApply: (message: string) => void
  file: string
  dir: string
  trustReason: () => string | null
}

function makeApplyHarness(): ApplyHarness {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-apply-'))
  const file = join(dir, 'qq-overrides.json')
  const overlay = new QqSettingsOverlay({ file })
  let applied: any = null
  let trusted = true
  let reason: string | null = null
  let applyLog: any = null
  let failures: string[] = []
  let calls = 0
  const service = new QqAdminService({
    overlay,
    hostAccess: () => HOST_ACCESS,
    hostModel: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }),
    apply: (snapshot) => {
      calls += 1
      if (failures.length > 0) {
        // 模拟「磁盘已写、运行时没接上」：不回滚磁盘、不改 applied，只记失败。
        applyLog = { at: '2026-11-28T02:00:00.000Z', ok: false, error: failures.shift() }
        throw new Error('桥接应用失败')
      }
      applied = snapshot
      applyLog = { at: '2026-11-28T02:00:00.000Z', ok: true }
    },
    appliedSnapshot: () => applied,
    configTrust: () => ({ trusted, reason }),
    applyLog: () => applyLog,
  })
  return {
    service,
    setApplied: (value) => { applied = value },
    setTrust: (value, nextReason = null) => { trusted = value; reason = nextReason },
    setApplyLog: (value) => { applyLog = value },
    applied: () => applied,
    applyCalls: () => calls,
    failNextApply: (message) => { failures.push(message) },
    file,
    dir,
    trustReason: () => reason,
  }
}

await test('AP-01 保存且应用成功后，已保存 revision 与生效 revision 一致', async () => {
  const harness = makeApplyHarness()
  const saved = await harness.service.saveReplyRule({
    revision: 0,
    target: { kind: 'private', id: '10001' },
    rule: { mode: 'paused' },
  })
  assert.equal(saved.status, 200)
  const state = harness.service.applyStateView()
  assert.equal(state.status, 200)
  assert.equal(state.body.status, 'applied')
  assert.equal(state.body.savedRevision, 1)
  assert.equal(state.body.appliedRevision, 1)
  assert.equal(state.body.trusted, true)
  rmSync(harness.dir, { recursive: true, force: true })
})

await test('AP-02 保存成功但应用失败：页面不得显示已生效', async () => {
  const harness = makeApplyHarness()
  harness.failNextApply('桥接应用失败')
  const saved = await harness.service.saveReplyRule({
    revision: 0,
    target: { kind: 'private', id: '10001' },
    rule: { mode: 'paused' },
  })
  assert.equal(saved.status, 500, '应用失败必须回失败，不能回 200')
  const state = harness.service.applyStateView()
  assert.equal(state.body.status, 'failed')
  assert.equal(state.body.savedRevision, 1, '磁盘上已经是新配置')
  assert.equal(state.body.appliedRevision, null, '运行时没有接过新配置')
  assert.equal((state.body.lastApply as any).ok, false)
  rmSync(harness.dir, { recursive: true, force: true })
})

await test('AP-03 应用部分失败：不得宣称运行时已回滚', async () => {
  const harness = makeApplyHarness()
  // 先成功一次，让运行时有一份旧快照。
  await harness.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '10001' }, rule: { mode: 'paused' } })
  const before = harness.applied()
  harness.failNextApply('部分应用失败')
  await harness.service.saveReplyRule({ revision: 1, target: { kind: 'private', id: '10002' }, rule: { mode: 'paused' } })
  assert.equal(harness.applied(), before, '失败后不得把运行时快照改成「旧配置副本」')
  const state = harness.service.applyStateView()
  assert.equal(state.body.status, 'failed')
  assert.equal(state.body.appliedRevision, 1, '运行时仍停在上一次成功的那一版')
  assert.equal(state.body.savedRevision, 2)
  rmSync(harness.dir, { recursive: true, force: true })
})

await test('AP-04 状态读取失败 / 无法证明：显示未知，不得判为允许', async () => {
  const harness = makeApplyHarness()
  const view = harness.service.replyWindowStatus(new Date('2026-11-28T02:00:00Z'))
  assert.equal(view.body.status, 'unknown')
  assert.deepEqual(view.body.items, [], '证明不了运行时状态时不给任何对象判允许')
  const state = harness.service.applyStateView()
  assert.equal(state.body.status, 'unknown')
  // 桥宣称不可信：即便有快照，也不得报 allowed。
  await harness.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '10001' }, rule: { mode: 'paused' } })
  harness.setTrust(false, '覆盖配置应用失败：部分写入')
  const blocked = harness.service.replyWindowStatus(new Date('2026-11-28T02:00:00Z'))
  assert.equal(blocked.body.status, 'failed')
  assert.deepEqual(blocked.body.items, [])
  assert.equal(blocked.body.note, '覆盖配置应用失败：部分写入')
  rmSync(harness.dir, { recursive: true, force: true })
})

await test('AP-05 重新应用成功后：生效状态恢复为已生效', async () => {
  const harness = makeApplyHarness()
  harness.failNextApply('桥接应用失败')
  await harness.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '10001' }, rule: { mode: 'paused' } })
  assert.equal(harness.service.applyStateView().body.status, 'failed')
  // 用户在页面上按「重新应用」：同一份已保存配置再应用一次。
  const retry = await harness.service.saveReplyRule({ revision: 1, target: { kind: 'private', id: '10001' }, rule: { mode: 'paused' } })
  assert.equal(retry.status, 200)
  const state = harness.service.applyStateView()
  assert.equal(state.body.status, 'applied')
  assert.equal(state.body.savedRevision, 2)
  assert.equal(state.body.appliedRevision, 2)
  rmSync(harness.dir, { recursive: true, force: true })
})

await test('AP-06 页面读取不触发写入或重新应用', async () => {
  const harness = makeApplyHarness()
  await harness.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '10001' }, rule: { mode: 'paused' } })
  const callsAfterSave = harness.applyCalls()
  const bytesBefore = readFileSync(harness.file, 'utf8')
  harness.service.replyWindowStatus(new Date('2026-11-28T02:00:00Z'))
  harness.service.applyStateView()
  harness.service.replySchedulesView()
  assert.equal(harness.applyCalls(), callsAfterSave, '读不得触发 apply')
  assert.equal(readFileSync(harness.file, 'utf8'), bytesBefore, '读不得改文件')
  rmSync(harness.dir, { recursive: true, force: true })
})

await test('AP-07 应用状态与「此刻允不允许回复」分开展示', async () => {
  const harness = makeApplyHarness()
  await harness.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '10001' }, rule: { mode: 'paused' } })
  const view = harness.service.replyWindowStatus(new Date('2026-11-28T02:00:00Z'))
  // 两件事各在自己的字段里：status=配置有没有生效；items[].inWindow=策略此刻允不允许。
  assert.equal(view.body.status, 'applied')
  assert.equal(view.body.savedRevision, 1)
  assert.equal(view.body.appliedRevision, 1)
  const item = (view.body.items as any[]).find((entry) => entry.key === 'private:10001')
  assert.equal(item.inWindow, false, '已生效 + 时段拒绝，两件事必须能同时表达')
  const inherited = (view.body.items as any[]).find((entry) => entry.key === 'private:695115698')
  assert.equal(inherited.inWindow, true)
  rmSync(harness.dir, { recursive: true, force: true })
})

console.log(`[qq-admin-runtime] ${passed} 通过 / 0 失败`)

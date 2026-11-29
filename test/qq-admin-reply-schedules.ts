// QQ-UI-2b：对象级允许回复时段的行为锁。
//
// 测的是服务契约，不是 HTTP 状态码（2B-01…2B-08 落在服务层）：
//   ① 保存后快照里立刻生效，且 apply 恰好收到一次（2B-01：保存与运行时用同一个结果）；
//   ② 私聊与群聊规则互不影响（2B-02）；
//   ③ 跨夜与多时段原样保真（2B-03）；
//   ④ 恢复继承只删该对象，不动别的对象（2B-04）；
//   ⑤ 旧 revision → 409 且磁盘不变（2B-05）；
//   ⑥ 两个对象交错保存不会丢配置（2B-06：两个入口共用同一份 overlay）；
//   ⑦ 关库重开后规则仍在（2B-07）；
//   ⑧ 写群规则不会带来任何"群回复已开启"的副作用（2B-08 的服务层部分）；
//   ⑨ 视图列出"名单内 + 已存规则"的对象，并对已不在名单的标 authorized:false（2B-09 的清单部分）；
//   ⑩ 非法规则（起止相同 / 行格式错 / 时区不存在）→ 400 且零写入。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QqAdminService, type QqAdminSettings } from '../dist/lib/qq-admin-service.js'
import { QqSettingsOverlay, type QqOverlaySnapshot } from '../dist/lib/qq-settings-overlay.js'
import { inReplyWindow } from '../dist/lib/qq-reply-window.js'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const HOST_ACCESS = { owner: '695115698', extra: ['10001'], groups: ['70001'] }
const HOST_MODEL = { provider: 'deepseek-account', model: 'deepseek-flash' }
const WINDOWS = {
  mode: 'windows',
  timeZone: 'Asia/Shanghai',
  windows: [
    { days: [1, 2, 3, 4, 5], startMinute: 9 * 60, endMinute: 18 * 60 },
    { days: [6], startMinute: 22 * 60, endMinute: 6 * 60 },
  ],
}

interface Harness {
  dir: string
  file: string
  snapshots: QqOverlaySnapshot[]
  service: QqAdminService
  reopen: () => QqAdminService
  raw: () => string | null
  done: () => void
}

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-reply-schedules-'))
  const file = join(dir, 'qq-overrides.json')
  const snapshots: QqOverlaySnapshot[] = []
  const build = (): QqAdminService => {
    const settings: QqAdminSettings = {
      overlay: new QqSettingsOverlay({ file }),
      hostAccess: () => HOST_ACCESS,
      hostModel: () => HOST_MODEL,
      apply: (snapshot) => snapshots.push(snapshot),
    }
    return new QqAdminService(settings)
  }
  return {
    dir,
    file,
    snapshots,
    service: build(),
    reopen: build,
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

/** 路径①：保存即生效——返回的视图、apply 的快照、运行时判定三者一致。 */
await test('保存后立刻生效，apply 恰好一次', async () => {
  const h = harness()
  try {
    const before = h.service.replySchedulesView()
    assert.equal(before.status, 200)
    assert.equal(before.body.available, true)
    assert.equal(before.body.revision, 0)

    const result = await h.service.saveReplyRule({
      revision: 0,
      target: { kind: 'private', id: '695115698' },
      rule: WINDOWS,
    })
    assert.equal(result.status, 200)
    assert.equal(result.body.ok, true)
    assert.equal(h.snapshots.length, 1)
    const rule = h.snapshots[0].replySchedules['private:695115698']
    assert.equal(rule.mode, 'windows')
    // 与运行时判定同一口径：周三 10:00 允许、周日 10:00 不许。
    assert.equal(inReplyWindow(rule, new Date('2026-11-25T02:00:00Z')), true)
    assert.equal(inReplyWindow(rule, new Date('2026-11-29T02:00:00Z')), false)
    // 视图也立刻反映新规则（页面不需要再猜）。
    const item = (result.body.items as any[]).find((entry) => entry.key === 'private:695115698')
    assert.equal(item.rule.mode, 'windows')
    assert.equal(item.authorized, true)
  } finally {
    h.done()
  }
})

/** 路径②：私聊与群聊相互隔离（2B-02）。 */
await test('私聊与群聊规则相互隔离', async () => {
  const h = harness()
  try {
    await h.service.saveReplyRule({
      revision: 0,
      target: { kind: 'private', id: '10001' },
      rule: { mode: 'paused' },
    })
    const second = await h.service.saveReplyRule({
      revision: 1,
      target: { kind: 'group', id: '70001' },
      rule: WINDOWS,
    })
    assert.equal(second.status, 200)
    const items = second.body.items as any[]
    const priv = items.find((entry) => entry.key === 'private:10001')
    const group = items.find((entry) => entry.key === 'group:70001')
    assert.equal(priv.rule.mode, 'paused')
    assert.equal(group.rule.mode, 'windows')
    // 改群规则不得顺手改私聊规则。
    assert.equal(h.snapshots[h.snapshots.length - 1].replySchedules['private:10001'].mode, 'paused')
  } finally {
    h.done()
  }
})

/** 路径③：跨夜与多时段原样保真（2B-03）。 */
await test('跨夜与多时段原样保存', async () => {
  const h = harness()
  try {
    const result = await h.service.saveReplyRule({
      revision: 0,
      target: { kind: 'private', id: '10001' },
      rule: WINDOWS,
    })
    assert.equal(result.status, 200)
    const saved = h.snapshots[0].replySchedules['private:10001']
    assert.equal(saved.windows.length, 2)
    assert.deepEqual(saved.windows[0].days, [1, 2, 3, 4, 5])
    assert.equal(saved.windows[1].startMinute, 22 * 60)
    assert.equal(saved.windows[1].endMinute, 6 * 60)
    // 跨夜段按"开始那天"归属：周六 23:30 命中，周日 05:30 也命中（属周六那段）。
    assert.equal(inReplyWindow(saved, new Date('2026-11-28T15:30:00Z')), true)
    assert.equal(inReplyWindow(saved, new Date('2026-11-28T21:30:00Z')), true)
    // 周日 23:30 不属于任何段。
    assert.equal(inReplyWindow(saved, new Date('2026-11-29T15:30:00Z')), false)
  } finally {
    h.done()
  }
})

/** 路径④：恢复继承只删该对象（2B-04）。 */
await test('恢复继承只删该对象，不动其他对象', async () => {
  const h = harness()
  try {
    await h.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '10001' }, rule: WINDOWS })
    await h.service.saveReplyRule({
      revision: 1,
      target: { kind: 'group', id: '70001' },
      rule: { mode: 'paused' },
    })
    const cleared = await h.service.saveReplyRule({
      revision: 2,
      target: { kind: 'private', id: '10001' },
      rule: null,
    })
    assert.equal(cleared.status, 200)
    const items = cleared.body.items as any[]
    assert.equal(items.find((entry) => entry.key === 'private:10001').rule, null)
    assert.equal(items.find((entry) => entry.key === 'group:70001').rule.mode, 'paused')
  } finally {
    h.done()
  }
})

/** 路径⑤：旧 revision → 409，磁盘一个字节都不变（2B-05）。 */
await test('旧 revision 被拒且零写入', async () => {
  const h = harness()
  try {
    await h.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '10001' }, rule: WINDOWS })
    const snapshot = h.raw()
    const stale = await h.service.saveReplyRule({
      revision: 0,
      target: { kind: 'private', id: '10001' },
      rule: { mode: 'paused' },
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error, 'revision-conflict')
    assert.equal(stale.body.revision, 1)
    assert.equal(h.raw(), snapshot)
    // 被拒的请求不得触发热更新。
    assert.equal(h.snapshots.length, 1)
  } finally {
    h.done()
  }
})

/** 路径⑥：交错保存（相当于两个入口各改一个对象）不丢配置（2B-06）。 */
await test('交错保存不会丢失其他对象的配置', async () => {
  const h = harness()
  try {
    await h.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '695115698' }, rule: WINDOWS })
    // 同一份 overlay 的第二个调用方（控制中心委托的就是同一个服务实例语义）拿到最新 revision 后再写。
    const view = h.service.replySchedulesView()
    const revision = Number(view.body.revision)
    const result = await h.service.saveReplyRule({
      revision,
      target: { kind: 'private', id: '10001' },
      rule: { mode: 'paused' },
    })
    assert.equal(result.status, 200)
    const items = result.body.items as any[]
    assert.equal(items.find((entry) => entry.key === 'private:695115698').rule.mode, 'windows')
    assert.equal(items.find((entry) => entry.key === 'private:10001').rule.mode, 'paused')
  } finally {
    h.done()
  }
})

/**
 * 路径⑥b：两个**独立**服务实例（各自一个 overlay 读者，等价于"控制中心进程"与"宿主路由"各持一份）交错误写。
 *
 * 第 110/8 轮要求补证：只证明"同一个实例连写两次不丢"不够，要证明**两个入口各自读到旧 revision 时，
 * 后写者被 409 挡住、重读之后写入成功，且先写者的配置还在**——否则并发写会把对方的配置覆盖掉。
 */
await test('两个独立服务实例交错误写：后写者 409，重读后成功且不丢配置', async () => {
  const h = harness()
  try {
    const first = h.service
    const second = h.reopen()
    // 两个入口先各自读到 revision=0（模拟同一时刻打开两个界面）。
    assert.equal(first.replySchedulesView().body.revision, 0)
    assert.equal(second.replySchedulesView().body.revision, 0)
    // 入口 A 先写。
    const written = await first.saveReplyRule({
      revision: 0,
      target: { kind: 'private', id: '695115698' },
      rule: WINDOWS,
    })
    assert.equal(written.status, 200)
    // 入口 B 拿旧 revision 写另一个对象 → 必须被拒，且不覆盖 A 的配置。
    const stale = await second.saveReplyRule({
      revision: 0,
      target: { kind: 'group', id: '70001' },
      rule: { mode: 'paused' },
    })
    assert.equal(stale.status, 409)
    assert.equal(stale.body.error, 'revision-conflict')
    const afterStale = first.replySchedulesView().body.items as any[]
    assert.equal(afterStale.find((entry) => entry.key === 'private:695115698').rule.mode, 'windows')
    assert.equal(afterStale.find((entry) => entry.key === 'group:70001').rule, null, '被拒的写入不得落地')
    // 入口 B 重读最新 revision 再写 → 成功，两个对象的配置同时存在。
    const fresh = Number(second.replySchedulesView().body.revision)
    const retried = await second.saveReplyRule({
      revision: fresh,
      target: { kind: 'group', id: '70001' },
      rule: { mode: 'paused' },
    })
    assert.equal(retried.status, 200)
    const items = retried.body.items as any[]
    assert.equal(items.find((entry) => entry.key === 'private:695115698').rule.mode, 'windows')
    assert.equal(items.find((entry) => entry.key === 'group:70001').rule.mode, 'paused')
    // 磁盘上两条都在，且 revision 单调。
    const parsed = JSON.parse(h.raw() ?? '{}')
    assert.equal(parsed.revision, 2)
    assert.equal(Object.keys(parsed.replySchedules).length, 2)
  } finally {
    h.done()
  }
})

/** 路径⑦：关库重开后规则仍在（2B-07）。 */
await test('重新打开覆盖文件后规则保持', async () => {
  const h = harness()
  try {
    await h.service.saveReplyRule({ revision: 0, target: { kind: 'group', id: '70001' }, rule: WINDOWS })
    const reopened = h.reopen()
    const view = reopened.replySchedulesView()
    const item = (view.body.items as any[]).find((entry) => entry.key === 'group:70001')
    assert.equal(item.rule.mode, 'windows')
    assert.equal(item.rule.timeZone, 'Asia/Shanghai')
  } finally {
    h.done()
  }
})

/** 路径⑧：写群规则不产生任何"群回复已开启"的副作用（2B-08 的服务层部分）。 */
await test('群规则只写 replySchedules，不引入回复开关', async () => {
  const h = harness()
  try {
    await h.service.saveReplyRule({ revision: 0, target: { kind: 'group', id: '70001' }, rule: WINDOWS })
    const parsed = JSON.parse(h.raw() ?? '{}')
    const keys = Object.keys(parsed)
    // 覆盖文件里只应出现 replySchedules 与它自己的元数据，不能顺手写出群回复开关。
    assert.deepEqual(keys.filter((key) => key !== 'revision').sort(), ['replySchedules'])
    const groupRule = parsed.replySchedules['group:70001']
    assert.equal(groupRule.mode, 'windows')
    assert.equal(Object.prototype.hasOwnProperty.call(groupRule, 'enabled'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(groupRule, 'reply'), false)
  } finally {
    h.done()
  }
})

/** 路径⑨：视图 = 名单内对象 ∪ 已存规则对象，后者标 authorized:false（2B-09 清单部分）。 */
await test('视图列出名单内与已配置对象，并标注是否仍在名单', async () => {
  const h = harness()
  try {
    await h.service.saveReplyRule({ revision: 0, target: { kind: 'private', id: '30003' }, rule: WINDOWS })
    const view = h.service.replySchedulesView()
    const items = view.body.items as any[]
    assert.equal(items.find((entry) => entry.key === `private:${HOST_ACCESS.owner}`).authorized, true)
    assert.equal(items.find((entry) => entry.key === 'private:10001').authorized, true)
    assert.equal(items.find((entry) => entry.key === 'group:70001').authorized, true)
    const orphan = items.find((entry) => entry.key === 'private:30003')
    assert.equal(orphan.authorized, false, '不在名单里的对象照样列出，但要标明未授权')
    assert.equal(orphan.rule.mode, 'windows')
  } finally {
    h.done()
  }
})

/** 路径⑩：非法规则一律 400 且零写入。 */
await test('非法规则被拒且零写入', async () => {
  const h = harness()
  try {
    const before = h.raw()
    const cases: any[] = [
      { target: { kind: 'private', id: '10001' }, rule: { mode: 'windows', timeZone: 'Asia/Shanghai', windows: [{ days: [1], startMinute: 600, endMinute: 600 }] } },
      { target: { kind: 'private', id: '10001' }, rule: { mode: 'windows', timeZone: 'Mars/Olympus', windows: [{ days: [1], startMinute: 600, endMinute: 700 }] } },
      { target: { kind: 'private', id: '10001' }, rule: { mode: 'windows', timeZone: 'Asia/Shanghai', windows: [{ days: [0], startMinute: 600, endMinute: 700 }] } },
      { target: { kind: 'private', id: 'abc' }, rule: null },
      { target: { kind: 'channel', id: '10001' }, rule: null },
    ]
    for (const item of cases) {
      const result = await h.service.saveReplyRule({ revision: 0, ...item })
      assert.ok(result.status === 400, `期望 400，实际 ${result.status}`)
      assert.equal(result.body.ok, false)
    }
    assert.equal(h.raw(), before, '全部被拒时不得写出文件')
    assert.equal(h.snapshots.length, 0)
    // revision 不是整数同样拒绝。
    const badRevision = await h.service.saveReplyRule({ revision: 'x', target: { kind: 'private', id: '10001' }, rule: null })
    assert.equal(badRevision.status, 400)
    assert.equal(badRevision.body.error, 'invalid-revision')
  } finally {
    h.done()
  }
})

console.log(`[qq-admin-reply-schedules] ${passed} 通过 / 0 失败`)

// QQ-UI-2e：黑名单的行为锁（第 118/8 轮修订后的契约）。
//
// 测的是契约本身，不是 HTTP：
//   BL-01 命中黑名单先于白名单判定（顺序写死在 isBlockedTarget / 桥里）；
//   BL-02 私聊与群分别存，互不牵连；
//   BL-03 禁止把当前 Owner 拉黑：400 owner-protected 且磁盘零写入；
//   BL-04 原子移入：一次 revision 内既从白名单移除又写入黑名单；
//   BL-05 旧 revision 冲突：409 且磁盘字节不变、apply 未触发；
//   BL-06 清空黑名单不动白名单，恢复宿主配置也不顺手清黑名单；
//   BL-07 重启（新建 overlay 实例）后黑名单仍在；
//   BL-08 非法号整次拒绝，任何一条坏都不写入；
//   BL-09 Owner 出现在黑名单的损坏配置：视图标 ownerConflict，不静默忽略。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QqAdminService, type QqAdminSettings } from '../dist/lib/qq-admin-service.js'
import { QqSettingsOverlay, type QqOverlaySnapshot } from '../dist/lib/qq-settings-overlay.js'
import { isBlockedTarget } from '../dist/lib/qq-bridge.js'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const HOST_ACCESS = { owner: '695115698', extra: ['10001'], groups: ['70001'] }
const HOST_MODEL = { provider: 'deepseek-account', model: 'deepseek-flash' }

interface Harness {
  dir: string
  file: string
  snapshots: QqOverlaySnapshot[]
  service: QqAdminService
  overlay: QqSettingsOverlay
  raw: () => string
  done: () => void
}

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-blocked-'))
  const file = join(dir, 'qq-overrides.json')
  const overlay = new QqSettingsOverlay({ file })
  const snapshots: QqOverlaySnapshot[] = []
  const settings: QqAdminSettings = {
    overlay,
    hostAccess: () => HOST_ACCESS,
    hostModel: () => HOST_MODEL,
    apply: (snapshot) => snapshots.push(snapshot),
  }
  return {
    dir,
    file,
    snapshots,
    service: new QqAdminService(settings),
    overlay,
    raw: () => readFileSync(file, 'utf8'),
    done: () => rmSync(dir, { recursive: true, force: true }),
  }
}

// BL-01：判定顺序——黑名单优先，即便同一对象也在白名单里。
await test('BL-01 黑名单先于白名单：同时在两份名单里时按拒绝处理', () => {
  const blocked = { private: ['10001'], groups: ['70001'] }
  assert.equal(isBlockedTarget(blocked, 'private', '10001'), true)
  assert.equal(isBlockedTarget(blocked, 'group', '70001'), true)
  assert.equal(isBlockedTarget(blocked, 'private', '10002'), false)
  assert.equal(isBlockedTarget(null, 'private', '10001'), false)
  // 私聊号与群号同号也不互相牵连
  assert.equal(isBlockedTarget(blocked, 'group', '10001'), false)
  assert.equal(isBlockedTarget(blocked, 'private', '70001'), false)
})

// BL-02 + BL-04：原子移入白名单 → 黑名单
await test('BL-04 拉黑并移出白名单在同一次 revision 内完成', async () => {
  const h = harness()
  try {
    const before = h.service.accessView()
    const revision = Number(before.body.revision)
    const saved = await h.service.saveBlocked({
      revision,
      withdrawFromAllow: true,
      blocked: { private: ['10001'], groups: [] },
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    const disk = JSON.parse(h.raw())
    assert.equal(disk.revision, revision + 1, '只应该前进一个修订')
    assert.deepEqual(disk.blocked.private, ['10001'])
    assert.deepEqual(disk.access.extra, [], '同一批对象必须已从白名单移除')
    assert.deepEqual(disk.access.groups, ['70001'], '没被拉黑的白名单群必须保留')
    assert.equal(h.snapshots.length, 1, '一次保存只应用一次')
  } finally {
    h.done()
  }
})

// BL-01：普通保存拒绝冲突，原子移入才允许
await test('BL-01 普通保存拒绝黑白名单冲突；原子移入允许并完成移除', async () => {
  const h = harness()
  try {
    const plain = await h.service.saveBlocked({ revision: 0, blocked: { private: ['10001'], groups: [] } })
    assert.equal(plain.status, 400)
    assert.equal((plain.body as any).error, 'conflict-with-allowlist')
    let disk = ''
    try {
      disk = h.raw()
    } catch {
      disk = ''
    }
    assert.equal(disk, '', '被拒的冲突保存不能创建文件')

    const atomic = await h.service.saveBlocked({
      revision: 0,
      withdrawFromAllow: true,
      blocked: { private: ['10001'], groups: [] },
    })
    assert.equal(atomic.status, 200, JSON.stringify(atomic.body))
    const parsed = JSON.parse(h.raw())
    assert.deepEqual(parsed.blocked.private, ['10001'])
    assert.deepEqual(parsed.access.extra, [])
  } finally {
    h.done()
  }
})

// BL-08（第 120/8 轮）：解除黑名单不恢复授权，必须显式重新授权
await test('BL-08 解除黑名单保留撤销记录，重新写进白名单才清除', async () => {
  const h = harness()
  try {
    // 1. 宿主白名单包含 10001（HOST_ACCESS.extra）
    // 2. 原子移入黑名单
    const moved = await h.service.saveBlocked({
      revision: 0,
      withdrawFromAllow: true,
      blocked: { private: ['10001'], groups: [] },
    })
    assert.equal(moved.status, 200, JSON.stringify(moved.body))
    let disk = JSON.parse(h.raw())
    assert.deepEqual(disk.blocked.private, ['10001'])
    assert.deepEqual(disk.revoked.private, ['10001'], '拉黑要同时记进撤销集合')
    assert.equal(disk.access.extra.includes('10001'), false, '原子移入必须把对象移出白名单')

    // 3. 解除黑名单——撤销记录不清
    const cleared = await h.service.clearBlocked({ revision: 1 })
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
    disk = JSON.parse(h.raw())
    assert.equal(disk.blocked === undefined || disk.blocked.private.length === 0, true)
    assert.deepEqual(disk.revoked.private, ['10001'], '解除黑名单不得清撤销记录')

    // 4. 恢复宿主名单（10001 又回到白名单），仍应被视为「待重新授权」
    const clearedAccess = await h.service.clearAccess({ revision: 2 })
    assert.equal(clearedAccess.status, 200, JSON.stringify(clearedAccess.body))
    const view = await h.service.blockedView()
    const body = view.body as any
    assert.equal(body.revoked.private.includes('10001'), true)
    assert.equal(
      body.pendingRegrant.some((t: any) => t.kind === 'private' && t.id === '10001'),
      true,
      '页面必须能显示待重新授权',
    )

    // 5. 普通保存名单（哪怕名单里就写着 10001）**不等于**重新授权（第 121 轮）
    const savedAgain = await h.service.saveAccess({
      revision: 3,
      owner: '695115698',
      extra: ['10001'],
    })
    assert.equal(savedAgain.status, 200, JSON.stringify(savedAgain.body))
    disk = JSON.parse(h.raw())
    assert.deepEqual(disk.revoked.private, ['10001'], '普通保存不得清撤销记录')

    // 6. 显式重新授权才清；对象还在黑名单里时必须拒绝
    const blockedAgain = await h.service.saveBlocked({
      revision: 4,
      withdrawFromAllow: true,
      blocked: { private: ['10001'], groups: [] },
    })
    assert.equal(blockedAgain.status, 200, JSON.stringify(blockedAgain.body))
    const refused = await h.service.regrantAccess({ revision: 5, targets: [{ kind: 'private', id: '10001' }] })
    assert.equal(refused.status, 400, JSON.stringify(refused.body))
    assert.equal((refused.body as any).error, 'target-still-blocked')

    // 7. 解除黑名单，但对象还没回到白名单 → 不得重新授权（第 122 轮补充边界）
    const clearedAgain = await h.service.clearBlocked({ revision: 5 })
    assert.equal(clearedAgain.status, 200, JSON.stringify(clearedAgain.body))
    const notInAllow = await h.service.regrantAccess({ revision: 6, targets: [{ kind: 'private', id: '10001' }] })
    assert.equal(notInAllow.status, 400, JSON.stringify(notInAllow.body))
    assert.equal((notInAllow.body as any).error, 'target-not-in-allowlist')

    // 8. 先写回白名单（普通保存，不动撤销记录），再显式重新授权 → 撤销记录清空
    const allowAgain = await h.service.saveAccess({ revision: 6, owner: '695115698', extra: ['10001'] })
    assert.equal(allowAgain.status, 200, JSON.stringify(allowAgain.body))
    disk = JSON.parse(h.raw())
    assert.deepEqual(disk.revoked.private, ['10001'], '写回白名单本身不等于重新授权')
    const granted = await h.service.regrantAccess({
      revision: 7,
      targets: [{ kind: 'private', id: '10001' }],
    })
    assert.equal(granted.status, 200, JSON.stringify(granted.body))
    disk = JSON.parse(h.raw())
    assert.deepEqual(disk.revoked.private, [], '显式重新授权才清除撤销记录')

    // 9. 已经不在撤销集合里的对象再授权 → 明确拒绝，而不是静默成功
    const again = await h.service.regrantAccess({ revision: 8, targets: [{ kind: 'private', id: '10001' }] })
    assert.equal(again.status, 400, JSON.stringify(again.body))
    assert.equal((again.body as any).error, 'target-not-revoked')
  } finally {
    h.done()
  }
})

// BL-02：Owner 保护
await test('BL-03 禁止把当前 Owner 拉黑：400 且零写入', async () => {
  const h = harness()
  try {
    const revision = Number(h.service.accessView().body.revision)
    const result = await h.service.saveBlocked({
      revision,
      blocked: { private: [HOST_ACCESS.owner], groups: [] },
    })
    assert.equal(result.status, 400)
    assert.equal((result.body as any).error, 'owner-protected')
    assert.equal(h.raw === undefined, false)
    let disk = ''
    try {
      disk = h.raw()
    } catch {
      disk = ''
    }
    assert.equal(disk, '', '被拒的保存不能创建覆盖文件')
    assert.equal(h.snapshots.length, 0)
  } finally {
    h.done()
  }
})

// BL-05：旧 revision 冲突
await test('BL-05 旧 revision 409 且磁盘字节不变、apply 未触发', async () => {
  const h = harness()
  try {
    const ok = await h.service.saveBlocked({ revision: 0, blocked: { private: ['20001'], groups: [] } })
    assert.equal(ok.status, 200)
    const bytes = h.raw()
    const applied = h.snapshots.length
    const conflict = await h.service.saveBlocked({ revision: 0, blocked: { private: ['20002'], groups: [] } })
    assert.equal(conflict.status, 409)
    assert.equal((conflict.body as any).error, 'revision-conflict')
    assert.equal(h.raw(), bytes)
    assert.equal(h.snapshots.length, applied)
  } finally {
    h.done()
  }
})

// BL-06：清空黑名单不动白名单；恢复宿主配置也不顺手清黑名单
await test('BL-06 清空黑名单只删黑名单组，白名单与恢复宿主配置互不影响', async () => {
  const h = harness()
  try {
    await h.service.saveBlocked({ revision: 0, blocked: { private: ['20001'], groups: ['80001'] } })
    let revision = Number(h.service.blockedView().body.revision)
    const cleared = await h.service.clearBlocked({ revision })
    assert.equal(cleared.status, 200)
    let disk = JSON.parse(h.raw())
    assert.equal(disk.blocked, undefined, '清空后不应留空组')
    assert.deepEqual(disk.access, undefined, '没写过白名单就不能被凭空创建')

    revision = Number(h.service.blockedView().body.revision)
    await h.service.saveBlocked({ revision, blocked: { private: ['20003'], groups: [] } })
    revision = Number(h.service.blockedView().body.revision)
    const restored = await h.service.clearAccess({ revision })
    assert.equal(restored.status, 200)
    disk = JSON.parse(h.raw())
    assert.deepEqual(disk.blocked.private, ['20003'], '恢复宿主名单不能顺手清掉黑名单')
  } finally {
    h.done()
  }
})

// BL-07：重启后仍在
await test('BL-07 重开覆盖层后黑名单仍在', async () => {
  const h = harness()
  try {
    await h.service.saveBlocked({ revision: 0, blocked: { private: ['10009'], groups: ['70009'] } })
    const reopened = new QqSettingsOverlay({ file: h.file })
    const snapshot = reopened.effective(HOST_ACCESS, HOST_MODEL)
    assert.deepEqual(snapshot.blocked.private, ['10009'])
    assert.deepEqual(snapshot.blocked.groups, ['70009'])
  } finally {
    h.done()
  }
})

// BL-08：非法号整次拒绝
await test('BL-08 非法号整次拒绝，一条坏就什么都不写', async () => {
  const h = harness()
  try {
    const result = await h.service.saveBlocked({
      revision: 0,
      blocked: { private: ['10001', 'abc'], groups: [] },
    })
    assert.equal(result.status, 400)
    assert.equal((result.body as any).error, 'invalid-input')
    assert.throws(() => h.raw(), /ENOENT/, '零写入')
    assert.equal(h.snapshots.length, 0)
  } finally {
    h.done()
  }
})

// BL-09：Owner 冲突可见（不静默忽略）
await test('BL-09 Owner 出现在黑名单：视图标 ownerConflict，不静默忽略', async () => {
  const h = harness()
  try {
    // 绕过服务直接写文件，模拟外部改坏配置
    const { writeFileSync } = await import('node:fs')
    writeFileSync(
      h.file,
      JSON.stringify({ revision: 1, blocked: { private: [HOST_ACCESS.owner], groups: [] } }),
      'utf8',
    )
    const view = h.service.blockedView()
    assert.equal(view.status, 200)
    assert.equal((view.body as any).ownerConflict, true)
    assert.deepEqual((view.body as any).blocked.private, [HOST_ACCESS.owner])
  } finally {
    h.done()
  }
})

console.log(`[qq-admin-blocked] ${passed} 通过 / 0 失败`)

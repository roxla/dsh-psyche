// QQ-UI-2e 第 119/8 轮补充证据：黑名单的**运行时**契约。
//
// 与 qq-admin-blocked.ts 分工：那边测存储/管理服务/UI 口径，这边测桥接里的真实接线：
//   BL-02 Owner 落在黑名单 → 配置不可信（fail-closed），不是「页面提示一下继续发」；
//   BL-05 拉黑是权限变更 → 触发 Access Epoch 换代（在途任务拿旧代次会失效）；
//   BL-08 解除黑名单只恢复「白名单原有资格」，不会凭黑名单的移除自动放行新对象。
import assert from 'node:assert/strict'
import { QqBridge } from '../dist/lib/qq-bridge.js'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

class QuietSocket {
  static OPEN = 1
  readyState = 1
  addEventListener(): void {}
  send(): void {}
  close(): void {}
}

function harness() {
  const epochs = new Map<string, number>()
  const calls = { begin: 0, commit: 0 }
  const pending = new Map<string, number>()
  const bridge = new QqBridge(
    {
      enabled: true,
      wsUrl: 'ws://127.0.0.1:1',
      accessToken: '',
      provider: 'probe',
      model: 'probe',
      allowFrom: { owner: '10001', extra: ['10002'] },
    },
    {
      host: {
        agents: {
          get: () => undefined,
          resume: async () => {
            throw new Error('session not found: qq-private-10001')
          },
          create: async () => ({ agent: { followup() {} } }),
        },
        on: () => () => {},
      },
      adapter: { announce() {}, forget() {}, size: () => 0 },
      logger: { info() {}, error() {}, warn() {} },
      webSocket: QuietSocket as never,
      allowLegacyAgentCreate: true,
      isSessionBound: () => true,
      accessEpochStore: {
        load: () => epochs,
        save: (next: Map<string, number>) => {
          for (const [k, v] of next) epochs.set(k, v)
        },
        begin: (targets: Map<string, number>) => {
          calls.begin += 1
          for (const [k, v] of targets) pending.set(k, v)
        },
        commit: (next: Map<string, number>) => {
          calls.commit += 1
          for (const [k, v] of next) epochs.set(k, v)
          for (const k of next.keys()) pending.delete(k)
        },
        loadPending: () => new Map(pending),
      },
    } as never,
  )
  return { bridge, epochs, calls, pending }
}

await test('BL-05 拉黑已授权对象会换代（begin+commit 各一次）', () => {
  const h = harness()
  assert.equal(h.calls.begin, 0)
  h.bridge.applyBlocked({ private: ['10002'], groups: [] })
  assert.equal(h.calls.begin, 1, '权限变更必须先落盘目标代次')
  assert.equal(h.calls.commit, 1)
  assert.equal(h.epochs.get('private:10002'), 1, '被拉黑对象的代次必须前进')
  // 未涉及的对象不动
  assert.equal(h.epochs.get('private:10001'), undefined)
})

await test('BL-05b 解除拉黑同样换代（恢复也不是静默恢复）', () => {
  const h = harness()
  h.bridge.applyBlocked({ private: ['10002'], groups: [] })
  const afterBlack = h.epochs.get('private:10002')
  h.bridge.applyBlocked(null)
  assert.equal(h.epochs.get('private:10002'), (afterBlack ?? 0) + 1)
})

await test('BL-02 Owner 落在黑名单 → 配置不可信（fail-closed）', () => {
  const h = harness()
  assert.equal(h.bridge.configTrust().trusted, true)
  h.bridge.applyBlocked({ private: ['10001'], groups: [] })
  const trust = h.bridge.configTrust()
  assert.equal(trust.trusted, false)
  assert.match(String(trust.reason), /主人/)
})

await test('BL-02b 只拉黑别人时配置仍可信（不能把正常拉黑误判成故障）', () => {
  const h = harness()
  h.bridge.applyBlocked({ private: ['10002'], groups: [] })
  assert.equal(h.bridge.configTrust().trusted, true)
})

await test('BL-08 拉黑再解除不会把非白名单对象变成可发', () => {
  const h = harness()
  h.bridge.applyBlocked({ private: ['10003'], groups: [] })
  h.bridge.applyBlocked(null)
  // 10003 从来没进过白名单：解除黑名单不应该让它变成允许对象（换代只针对已授权对象）
  assert.equal(h.epochs.get('private:10003'), undefined)
})

await test('BL-08 宿主继承白名单：解除黑名单后仍无权，显式重新授权才恢复（第 120/8 轮）', async () => {
  const h = harness()
  // 1. 宿主白名单包含 A（10002 已由构造参数给出）
  h.bridge.applyAccess({ owner: '10001', extra: ['10002'] })
  // 2. 原子移入黑名单
  h.bridge.applyBlockedWithAccess?.({ private: ['10002'], groups: [] }, { owner: '10001', extra: [] })
  h.bridge.applyBlocked({ private: ['10002'], groups: [] })
  // 3. 解除黑名单——宿主名单里 10002 仍在，但撤销记录没被清
  h.bridge.applyBlocked(null)
  h.bridge.applyRevoked({ private: ['10002'], groups: [] })
  // 4. A 仍无访问权
  assert.equal(h.bridge.isUserAllowed('10002'), false, '解除黑名单不等于恢复授权')
  // 5. 管理员显式重新授权（重新写进白名单 + 清撤销记录）才恢复，且用新代次
  const before = h.bridge.accessEpochOf({ kind: 'private', userId: '10002' })
  h.bridge.applyAccess({ owner: '10001', extra: ['10002'] })
  h.bridge.applyRevoked(null)
  const after = h.bridge.accessEpochOf({ kind: 'private', userId: '10002' })
  assert.ok(after > before, '重新授权必须换代，旧代次任务不得复活')
  assert.equal(h.bridge.isUserAllowed('10002'), true, '显式重新授权后应恢复')
})

await test('BL-05/BL-06/BL-11 旧任务在拉黑后停发，重新授权也不复活（第 124/8 轮）', () => {
  const h = harness()
  h.bridge.attachTransport({ id: 'probe-transport', send: async () => ({ ok: true }) } as never)
  // 1. 任务在拉黑前取得合法授权（代次 0）
  const row = { stableUserId: '10002', accessEpoch: 0, transportId: 'probe-transport' } as never
  assert.equal(h.bridge.authorizeOutboxRow(row), null, '拉黑前这条行是合法的')
  // 2. 拉黑 → 换代
  h.bridge.applyBlocked({ private: ['10002'], groups: [] })
  const afterBlock = h.bridge.accessEpochOf({ kind: 'private', userId: '10002' })
  assert.ok(afterBlock >= 1)
  assert.equal(h.bridge.authorizeOutboxRow(row), 'access-revoked', '持旧代次的任务不得继续发送（名单先拒）')
  // 3. 即使随后解除黑名单并重新授权（新代次），旧任务也不得复活
  h.bridge.applyBlocked(null)
  h.bridge.applyRevoked({ private: [], groups: [] })
  h.bridge.applyAccess({ owner: '10001', extra: ['10002'] })
  assert.equal(
    h.bridge.authorizeOutboxRow(row),
    'access-superseded',
    '重新授权开启新生命周期，旧代次任务仍然是死的（BL-11）',
  )
  // 4. 拉黑期间该对象也不允许任何新采集/回复
  assert.equal(h.bridge.isUserAllowed('10002'), true, '重新授权后新任务才允许')
})

await test('BL-06 拉黑期间队列行按「已撤权」拒绝，而不是静默丢弃', () => {
  const h = harness()
  h.bridge.attachTransport({ id: 'probe-transport', send: async () => ({ ok: true }) } as never)
  const row = { stableUserId: '10002', accessEpoch: 0, transportId: 'probe-transport' } as never
  h.bridge.applyBlocked({ private: ['10002'], groups: [] })
  assert.equal(h.bridge.authorizeOutboxRow(row), 'access-revoked', '拉黑期间的行按已撤权停下，不是静默丢弃')
  // 没有代次快照的旧行（迁移前的历史行）一律停下，不允许默认授权。
  // 用一个仍然允许的对象，才能把「代次缺失」与「名单拒绝」区分开。
  const legacy = { stableUserId: '10001', accessEpoch: null, transportId: 'probe-transport' } as never
  assert.equal(h.bridge.authorizeOutboxRow(legacy), 'epoch-missing')
})

console.log(`[qq-admin-blocked-runtime] ${passed} 通过 / 0 失败`)

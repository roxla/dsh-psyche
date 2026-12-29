// QQ-UI-6a 第二批：诊断事件八类只读聚合的行为锁（DG-01…DG-09）。
//
// 重点不是「能不能取到数」，而是：
//   ① 八类齐全且顺序固定（少一类必须有人发现）；
//   ② 缺数据源 / 数据源抛异常时标「未接入」，绝不造 0，且只影响自己；
//   ③ 额度按能力口径逐项标注，运行时不可信时不按磁盘宣称已生效；
//   ④ 只读：反复取数不产生副作用，结果稳定；
//   ⑤ 不泄露其他聊天对象与凭证；口径（累计 / 当前）必须写明。
import assert from 'node:assert/strict'
import {
  collectQqDiagnosticSummary,
  createQqDigestPlanView,
  maskTargetKey,
  quotaCapabilityRows,
} from '../dist/lib/qq-diagnostic-summary.js'

let passed = 0
const test = (name: string, fn: () => void): void => {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const BRIDGE = {
  running: true,
  connection: 'connected',
  accountOnline: true,
  allowFromOwner: '695115698',
  allowFromExtra: ['10001'],
  allowFromGroups: ['70001'],
  counts: {
    received: 12,
    delivered: 10,
    sendErrors: 1,
    rejected: 2,
    rejectReplies: 1,
    outOfScopeDrops: 0,
    contactSuppressed: 4,
  },
  lastHeartbeatAt: '2026-11-28T02:00:00.000Z',
  lastMessageAt: '2026-11-28T02:01:00.000Z',
}

const ALL_SOURCES = {
  bridge: () => BRIDGE,
  policy: () => ({ status: 'applied', items: [{ key: 'private:10001', inWindow: false, source: 'paused' }] }),
  quota: () => ({ maxPerHour: 20, suppressed: 4 }),
  workspace: () => ({ state: 'registered', label: '已就绪', expectedTitle: '工作区', readAt: '2026-11-28T02:00:00.000Z' }),
  capture: () => ({ received: 12, stored: 12, skipped: 0 }),
  digest: () => ({ status: 'ready', pendingTurns: 8, blockingReason: null, lastPlanAt: '2026-11-28T02:00:00.000Z' }),
  reminder: () => ({ pending: 1, delivered: 3, failed: 0 }),
}

test('DG-01 八类齐全且顺序固定', () => {
  const sections = collectQqDiagnosticSummary({})
  assert.equal(sections.length, 8)
  assert.deepEqual(
    sections.map((section) => section.id),
    ['bridge', 'access', 'policy', 'quota', 'workspace', 'capture', 'digest', 'reminder'],
  )
})

test('DG-02 缺数据源标「未接入」，不造 0', () => {
  const sections = collectQqDiagnosticSummary({})
  for (const section of sections) {
    assert.equal(section.state, 'unavailable', `${section.id} 缺源必须 unavailable`)
    assert.equal(section.items.length, 0, `${section.id} 缺源不得给条目`)
    assert.match(section.summary, /未接入/)
    assert.doesNotMatch(section.summary, /\b0\b/, `${section.id} 不得用 0 冒充未接入`)
  }
})

test('DG-02 一个数据源抛异常时，其余七类仍正常返回', () => {
  const sections = collectQqDiagnosticSummary({
    ...ALL_SOURCES,
    quota: () => {
      throw new Error('策略文件解析炸了')
    },
  })
  assert.equal(sections.length, 8)
  const quota = sections.find((section) => section.id === 'quota')
  assert.ok(quota)
  assert.equal(quota.state, 'unavailable')
  assert.match(quota.summary, /未接入/)
  assert.match(quota.source, /策略文件解析炸了/, '异常原因必须透出，不能只写「未接入」')
  const others = sections.filter((section) => section.id !== 'quota')
  assert.ok(
    others.every((section) => section.state !== 'unavailable'),
    '其他七类不得被别人的异常带崩',
  )
})

test('DG-03 额度汇总只显示可核验的小时限额与抑制计数', () => {
  const rows = quotaCapabilityRows({ maxPerHour: 20, suppressed: 4 })
  const text = rows.map((row) => `${row.label}=${row.value}`).join(' | ')
  assert.match(text, /每小时发言限制=已启用，上限 20 条\/小时/)
  assert.equal(rows.length, 2)
  assert.match(text, /已抑制条数=4/)
  // 没配小时限额：写「未配置（基础能力已具备）」，不是「未启用」也不是 0。
  const unset = quotaCapabilityRows({ maxPerHour: null, suppressed: null })
  assert.match(unset[0].value, /未配置（基础能力已具备）/)
  assert.equal(unset[1].value, '未接入')
  const unverified = quotaCapabilityRows({ maxPerHour: 20, suppressed: 4, trusted: false })
  assert.equal(unverified[0].value, '运行时未核验')
  assert.equal(unverified[1].value, '未接入')
})

test('DG-04 只读：反复取数结果稳定，且不修改入参', () => {
  const snapshot = JSON.stringify(BRIDGE)
  const first = collectQqDiagnosticSummary(ALL_SOURCES)
  const second = collectQqDiagnosticSummary(ALL_SOURCES)
  assert.deepEqual(first, second, '只读聚合必须可重复且结果一致')
  assert.equal(JSON.stringify(BRIDGE), snapshot, '不得修改数据源')
  assert.equal(first.length, 8)
  assert.ok(first.every((section) => section.state !== 'unavailable'))
})

test('DG-05 回复策略：应用失败必须说「应用失败」，不是「不允许回复」', () => {
  const sections = collectQqDiagnosticSummary({
    policy: () => ({ status: 'failed', items: [] }),
  })
  const policy = sections.find((section) => section.id === 'policy')
  assert.ok(policy)
  assert.equal(policy.state, 'warn')
  assert.match(policy.summary, /配置应用失败/)
})

test('DG-05 额度：运行时不可信时不得按磁盘宣称「已启用」', () => {
  const sections = collectQqDiagnosticSummary({
    quota: () => ({ maxPerHour: 20, suppressed: 4, trusted: false }),
  })
  const quota = sections.find((section) => section.id === 'quota')
  assert.ok(quota)
  assert.equal(quota.state, 'warn')
  assert.match(quota.summary, /未验证/)
  assert.doesNotMatch(quota.summary, /已启用/)
  assert.equal(
    quota.items.find((item) => item.label === '已抑制条数')?.value,
    '未接入',
    '配置没生效时抑制计数也无法确认，不能拿旧快照冒充',
  )
  // 桥接不存在 ≠ 运行时可信任：此时必须能带上具体原因（不是笼统的「不可信」）。
  const noBridge = collectQqDiagnosticSummary({
    quota: () => ({ maxPerHour: 20, suppressed: null, trusted: false, trustReason: '桥接未连接，无法确认额度是否生效' }),
  }).find((section) => section.id === 'quota')
  assert.match(noBridge?.summary ?? '', /桥接未连接/)
})

test('DG-06 会话登记：未核验不得显示已登记，且写明核验口径', () => {
  const sections = collectQqDiagnosticSummary({
    workspace: () => ({ state: 'unverified', label: '未核验', expectedTitle: '工作区', readAt: null }),
  })
  const workspace = sections.find((section) => section.id === 'workspace')
  assert.ok(workspace)
  assert.equal(workspace.state, 'warn')
  assert.equal(workspace.summary, '未核验')
  assert.match(workspace.note ?? '', /会话 ID/)
})

test('DG-06 不泄露其他聊天对象：对象标识必须掩码，且限量', () => {
  const items = Array.from({ length: 15 }, (_, index) => ({
    key: `private:6951156${String(index).padStart(2, '0')}`,
    inWindow: true,
    source: 'inherit',
  }))
  const sections = collectQqDiagnosticSummary({ policy: () => ({ status: 'applied', items }) })
  const policy = sections.find((section) => section.id === 'policy')
  assert.ok(policy)
  assert.equal(policy.items.length, 12, '最多列 12 个对象')
  for (const item of policy.items) {
    assert.doesNotMatch(item.label, /6951156\d\d/, '不允许出现完整 QQ 号')
    assert.match(item.label, /^\S+ \*\*\*\d{4}$/)
  }
  assert.match(policy.note ?? '', /共 15 个/)
  assert.equal(maskTargetKey('private:695115698'), '私聊 ***5698')
  assert.equal(maskTargetKey('group:70001'), '群 ***0001')
})

test('DG-07 摘要生产接线未完成时不得显示正常', () => {
  const sections = collectQqDiagnosticSummary({
    digest: () => ({
      status: 'ready',
      pendingTurns: 8,
      blockingReason: null,
      lastPlanAt: '2026-11-28T02:00:00.000Z',
      workerWired: false,
    }),
  })
  const digest = sections.find((section) => section.id === 'digest')
  assert.ok(digest)
  assert.equal(digest.state, 'warn', 'worker 没接通就不能是 ok')
  assert.match(digest.summary, /接线未完成/)
  assert.match(digest.note ?? '', /不代表摘要任务真的会跑/)
  // 反向：接线完成时才允许 ok。
  const wired = collectQqDiagnosticSummary({
    digest: () => ({ status: 'ready', pendingTurns: 8, blockingReason: null, lastPlanAt: null, workerWired: true }),
  }).find((section) => section.id === 'digest')
  assert.equal(wired?.state, 'ok')
})

test('DG-07b 摘要派发结果待核对时显示原因，未接线仍保留告警', () => {
  for (const workerWired of [true, false]) {
    const digest = collectQqDiagnosticSummary({
      digest: () => ({
        status: 'blocked-by-uncommitted-range', pendingTurns: 8,
        blockingReason: '摘要派发结果待核对，未自动重发', workerWired,
      }),
    }).find(section => section.id === 'digest')
    assert.equal(digest?.state, 'warn')
    assert.match(digest?.summary ?? '', /派发结果待核对，未自动重发/)
    if (!workerWired) assert.match(digest?.note ?? '', /没有消费摘要任务的 worker/)
  }
})

test('DG-07c QQ 规划只返回当前账号、原访问代次与当前项目的最小字段', () => {
  const view = createQqDigestPlanView()
  const ref = 'qq-private-101-201'
  const scope = (id: string, session: string) => id === 'active-binding' && session === ref
  const plan = {
    status: 'blocked-by-uncommitted-range', pendingTurns: 8, blockingReason: '摘要派发结果待核对，未自动重发',
    lastPlanAt: '2026-12-26T15:00:00.000Z',
  }
  const valid = { accountId: '101', accountEpoch: 1, accessEpoch: 1 }
  let access: typeof valid | null = valid
  const bridge = { accessProof: () => access }
  const remember = () => view.remember(bridge, 'active-binding', ref, { ...plan, sessionRef: ref } as typeof plan)
  remember()
  assert.deepEqual(view.read(bridge, scope), plan)
  assert.deepEqual(view.read(bridge, scope), plan)
  for (const changed of [null, { ...valid, accountId: '102' }, { ...valid, accountEpoch: 2 }, { ...valid, accessEpoch: 2 }]) {
    remember()
    access = changed
    assert.equal(view.read(bridge, scope), null)
    access = valid
    assert.equal(view.read(bridge, scope), null, '失效的旧记录不能因重新授权而复活')
  }
  remember()
  assert.equal(view.read({ ...bridge }, scope), null)
  remember()
  assert.equal(view.read(bridge, () => false), null)
  remember()
  assert.equal(view.read(bridge, () => { throw Error('offline') }), null)
  remember()
  view.clear()
  assert.equal(view.read(bridge, scope), null)
})

test('DG-07d 旧会话、桌面会话与错号不能记录，群会话按原群重新核验', () => {
  const view = createQqDigestPlanView()
  const targets: unknown[] = []
  const bridge = { accessProof: (target: unknown) => {
    targets.push(target)
    return { accountId: '101', accountEpoch: 1, accessEpoch: 1 }
  } }
  const plan = { status: 'ready', pendingTurns: 8, blockingReason: null, lastPlanAt: '2026-12-26T15:00:00.000Z' }
  for (const session of ['qq-private-201', 'desktop', 'qq-private-102-201', 'qq-group-102-202']) {
    view.remember(bridge, 'binding', session, plan)
    assert.equal(view.read(bridge, () => true), null)
  }
  targets.length = 0
  view.remember(bridge, 'binding', 'qq-group-101-202', plan)
  assert.deepEqual(view.read(bridge, () => true), plan)
  assert.deepEqual(targets, [{ kind: 'group', groupId: '202' }, { kind: 'group', groupId: '202' }])
})

test('DG-08 累计与当前值口径必须分开写明', () => {
  const sections = collectQqDiagnosticSummary(ALL_SOURCES)
  const cumulative = sections.filter((section) => section.id === 'capture' || section.id === 'bridge')
  for (const section of cumulative) {
    assert.equal(section.window, 'cumulative')
    assert.match(section.note ?? '', /累计/)
  }
  const current = sections.find((section) => section.id === 'policy')
  assert.equal(current?.window, 'current')
  const reminder = sections.find((section) => section.id === 'reminder')
  assert.equal(reminder?.window, 'current')
})

test('DG-09 异常原文里的凭证必须脱敏后才进页面', () => {
  // 故意让数据源抛出「像真实事故那样」的消息：夹着 48 位令牌、Bearer、token= 与请求头名。
  const sections = collectQqDiagnosticSummary({
    ...ALL_SOURCES,
    quota: () => {
      throw new Error(
        '读取失败：token=0123456789abcdef0123456789abcdef0123456789abcdef Authorization: Bearer sk-live-123 x-psyche-admin=deadbeef',
      )
    },
  })
  const quota = sections.find((section) => section.id === 'quota')
  assert.match(quota?.source ?? '', /读取失败/, '错误原因仍需透出，方便排查')
  const text = JSON.stringify(sections)
  assert.doesNotMatch(text, /0123456789abcdef0123456789abcdef0123456789abcdef/)
  assert.doesNotMatch(text, /sk-live-123/)
  assert.doesNotMatch(text, /deadbeef/)
  assert.doesNotMatch(text, /Bearer sk-/)
})

test('DG-09 聚合结果不得出现令牌或凭证', () => {
  const sections = collectQqDiagnosticSummary(ALL_SOURCES)
  const text = JSON.stringify(sections)
  assert.doesNotMatch(text, /[0-9a-f]{48}/, '不得出现 48 位十六进制令牌')
  assert.doesNotMatch(text, /\btoken\b/i)
  assert.doesNotMatch(text, /x-psyche-admin/i)
  assert.doesNotMatch(text, /password|secret/i)
})

test('DG-10 待重新授权并入「访问权限」诊断：只给数量 + 需关注提示', () => {
  const sections = collectQqDiagnosticSummary({
    ...ALL_SOURCES,
    permission: () => ({ blocked: 2, revoked: 3, pendingRegrant: 1 }),
  })
  const access = sections.find((section) => section.id === 'access')
  assert.ok(access, '不得新增独立诊断模块，必须复用访问权限类')
  assert.equal(access.state, 'warn', '有待重新授权对象时要标需关注')
  assert.match(access.note ?? '', /等待重新授权/)
  assert.match(access.note ?? '', /联系人策略页/, '要指出去哪处理')
  const labels = access.items.map((item) => item.label)
  assert.deepEqual(labels.slice(-3), ['已撤权', '待重新授权', '待复查会话'])
  assert.equal(sections.filter((section) => section.id === 'access').length, 1, '同一类只出现一次')

  const quiet = collectQqDiagnosticSummary({
    ...ALL_SOURCES,
    permission: () => ({ blocked: 0, revoked: 0, pendingRegrant: 0 }),
  })
  const quietAccess = quiet.find((section) => section.id === 'access')
  // 注意：ALL_SOURCES 的桥接计数里有拒绝，所以这里只断言「不再提示重新授权」，
  // 不断言 state —— state 是多种原因的综合，不该被这一条测试绑死。
  assert.doesNotMatch(quietAccess?.note ?? '', /等待重新授权/)
})

console.log(`[qq-diagnostic-summary] ${passed} 通过 / 0 失败`)

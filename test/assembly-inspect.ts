// 组装回执检查器：出口视图 + 查询参数 + 排序。
//
// 为什么要有这套断言：回执以前只有 QQ 控制中心 iframe 一个出口（要 control-token），
// 控制中心按冻结顺序要退役；搬出来的这份出口必须自己证明三件事：
//   1) 视图只吐标识与计数，没有任何可能承载原文的字段（「不保存用户原文」在出口处可验证）；
//   2) 查询参数非法时不静默改写用户的选择（sessionId 过长报错，limit 非法落默认）；
//   3) 排序统一为时间倒序——store.recent(sessionId) 返回的是升序切片，出口必须自己纠正。
import assert from 'node:assert/strict'
import { AssemblyReceiptStore, assemblyReceiptView, type AssemblyReceipt } from '../dist/lib/assembly-receipt.js'
import {
  ASSEMBLY_INSPECT_DEFAULT_LIMIT,
  ASSEMBLY_INSPECT_MAX_LIMIT,
  buildAssemblyInspectBody,
  parseAssemblyInspectQuery,
} from '../dist/lib/assembly-inspect.js'

let passed = 0
const ok = (name: string, fn: () => void): void => {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

/** 造一条回执；只填断言用得到的字段。 */
function receipt(options: {
  at: string
  sessionId: string | null
  channel?: 'desktop' | 'owner-private' | 'other' | 'unknown'
  inputs?: Record<string, string>
  kept?: string[]
}): AssemblyReceipt {
  const store = new AssemblyReceiptStore({
    perSession: 20,
    total: 200,
    now: () => new Date(options.at),
  })
  return store.record({
    receiver: {
      channel: options.channel ?? 'desktop',
      delegated: false,
      delegatedBy: 'none',
      sessionId: options.sessionId,
      turnId: 'turn-1',
    },
    inputs: options.inputs ?? { memoryDiscipline: '纪律', persona: '人格', mood: '心情' },
    kept: options.kept ?? ['memoryDiscipline', 'persona', 'mood'],
    dropped: [],
    warnings: [],
    usedChars: 9,
    usedTokens: 3,
    recallSourceIds: ['src_a', 'src_b'],
    recallSessionRef: 'c9d88fae',
    projectCheckpointId: 'ckp_1',
    projectRevision: 2,
  })
}

// ── 一、视图映射 ─────────────────────────────────────────────

ok('kept 的块原样带出，keptCount 只数进装配的那些', () => {
  const view = assemblyReceiptView(
    receipt({
      at: '2026-11-28T10:00:00.000Z',
      sessionId: 'session-desktop-1',
      inputs: { memoryDiscipline: '纪律', persona: '人格', mood: '' },
      kept: ['memoryDiscipline', 'persona'],
    }),
  )
  assert.equal(view.keptCount, 2)
  assert.deepEqual(
    view.blocks.map((block) => `${block.name}:${block.kept}:${block.reason}`),
    ['memoryDiscipline:true:kept', 'persona:true:kept', 'mood:false:empty'],
  )
})

ok('非空但没进装配：persona 记 over-budget，其他块记 budget', () => {
  const view = assemblyReceiptView(
    receipt({
      at: '2026-11-28T10:00:00.000Z',
      sessionId: 'session-desktop-1',
      inputs: { memo: '', persona: '很长的人格', mood: '心情' },
      kept: [],
    }),
  )
  const byName = new Map(view.blocks.map((block) => [block.name, block.reason]))
  assert.equal(byName.get('persona'), 'over-budget')
  assert.equal(byName.get('mood'), 'budget')
  assert.equal(byName.get('memo'), 'empty')
})

ok('totalChars 是源头合计，usedChars 是最终文本，两者不混用', () => {
  const view = assemblyReceiptView(
    receipt({
      at: '2026-11-28T10:00:00.000Z',
      sessionId: 'session-a',
      inputs: { mood: '12345', persona: '678' },
      kept: ['mood'],
    }),
  )
  assert.equal(view.totalChars, 8)
  assert.equal(view.usedChars, 9)
  assert.equal(view.usedTokens, 3)
})

ok('视图字段是白名单：没有任何可能承载原文的键', () => {
  const view = assemblyReceiptView(receipt({ at: '2026-11-28T10:00:00.000Z', sessionId: 'session-a' }))
  assert.deepEqual(Object.keys(view).sort(), [
    'assemblyId',
    'at',
    'blocks',
    'channel',
    'delegated',
    'delegatedBy',
    'keptCount',
    'project',
    'recall',
    'sessionId',
    'totalChars',
    'turnId',
    'usedChars',
    'usedTokens',
    'warnings',
  ])
  for (const block of view.blocks) {
    assert.deepEqual(Object.keys(block).sort(), ['chars', 'kept', 'name', 'reason'])
  }
})

ok('召回与项目折叠成概况：条数、会话、跳过原因、检查点', () => {
  const view = assemblyReceiptView(receipt({ at: '2026-11-28T10:00:00.000Z', sessionId: 'session-a' }))
  assert.deepEqual(view.recall, { count: 2, sessionRef: 'c9d88fae', skipped: null })
  assert.deepEqual(view.project, { checkpointId: 'ckp_1', revision: 2 })
})

ok('告警只放受控名称，其余一律折叠成占位（AS-02）', () => {
  const hex = 'abcdef0123456789abcdef0123456789'
  const store = new AssemblyReceiptStore({ now: () => new Date('2026-11-28T10:00:00.000Z') })
  const view = assemblyReceiptView(
    store.record({
      receiver: { channel: 'desktop', delegated: false, delegatedBy: 'none', sessionId: 'session-a', turnId: null },
      inputs: { persona: '用户原话：我的密码是 hunter2', mood: '心情' },
      kept: ['persona'],
      dropped: [],
      warnings: [
        'persona-over-budget',
        `上游 401：Bearer sk-live-abcdefgh`,
        `token=${hex}`,
        '项目检查点 ckp_1 超限',
        'memory-discipline-missing',
      ],
      usedChars: 10,
      usedTokens: 3,
    }),
  )
  const text = JSON.stringify(view)
  // 受控名称原样保留（界面靠它区分「人格超预算」和「纪律缺失」）。
  assert.deepEqual(view.warnings, ['persona-over-budget', 'unrecognized-warning', 'memory-discipline-missing'])
  // 自由文本一个字节都不出去：不靠正则猜形状，靠白名单认名字。
  for (const forbidden of ['hunter2', 'sk-live-abcdefgh', hex, '项目检查点', '上游 401']) {
    assert.ok(!text.includes(forbidden), `视图里出现了自由文本：${forbidden}`)
  }
})

ok('块名与 reason 都是固定枚举，不承载自由文本（AS-02）', () => {
  const view = assemblyReceiptView(receipt({ at: '2026-11-28T10:00:00.000Z', sessionId: 'session-a' }))
  const reasons = new Set(['kept', 'empty', 'budget', 'over-budget'])
  for (const block of view.blocks) {
    assert.ok(reasons.has(block.reason), `reason 越界：${block.reason}`)
    assert.ok(!block.name.includes('：') && !block.name.includes(' '), `块名不像受控名称：${block.name}`)
  }
})

// ── 二、查询参数 ─────────────────────────────────────────────

ok('没有参数：默认 20 条、不筛会话、不报错', () => {
  const query = parseAssemblyInspectQuery(() => null)
  assert.equal(query.limit, ASSEMBLY_INSPECT_DEFAULT_LIMIT)
  assert.equal(query.sessionId, null)
  assert.equal(query.error, null)
})

ok('limit 超过上限夹到 50（第 141 轮裁定恢复 50），非法值落默认而不是报错', () => {
  assert.equal(ASSEMBLY_INSPECT_MAX_LIMIT, 50)
  assert.equal(parseAssemblyInspectQuery(() => '500').limit, ASSEMBLY_INSPECT_MAX_LIMIT)
  assert.equal(parseAssemblyInspectQuery(() => '0').limit, ASSEMBLY_INSPECT_DEFAULT_LIMIT)
  assert.equal(parseAssemblyInspectQuery(() => 'abc').limit, ASSEMBLY_INSPECT_DEFAULT_LIMIT)
})

ok('sessionId 去空白，没填才算全局', () => {
  const query = parseAssemblyInspectQuery((name) => (name === 'sessionId' ? '  session-1  ' : null))
  assert.equal(query.sessionId, 'session-1')
  // 参数整个没出现 = 用户没提会话 → 全局，这是允许的。
  assert.equal(parseAssemblyInspectQuery(() => null).sessionId, null)
})

ok('sessionId 填了但为空要报错，不退化成全局查询（AS-03）', () => {
  const query = parseAssemblyInspectQuery((name) => (name === 'sessionId' ? '   ' : null))
  assert.equal(query.sessionId, null)
  assert.ok(query.error !== null && query.error.includes('sessionId 不能为空'), `error=${query.error}`)
})

ok('sessionId 过长报错，不静默退化成全局', () => {
  const query = parseAssemblyInspectQuery((name) => (name === 'sessionId' ? 'x'.repeat(201) : null))
  assert.equal(query.sessionId, null)
  assert.ok(query.error !== null && query.error.includes('sessionId 过长'), `error=${query.error}`)
})

// ── 三、响应体 ───────────────────────────────────────────────

/** 造一个可手动拨表的 store：回执时间是 record 那一刻的注入时钟。 */
function makeStore(): { store: AssemblyReceiptStore; record: (at: string, sessionId: string) => void } {
  let clock = new Date('2026-11-28T10:00:00.000Z')
  const store = new AssemblyReceiptStore({ now: () => clock })
  return {
    store,
    record: (at: string, sessionId: string): void => {
      clock = new Date(at)
      store.record({
        receiver: { channel: 'desktop', delegated: false, delegatedBy: 'none', sessionId, turnId: null },
        inputs: { mood: 'm' },
        kept: ['mood'],
        dropped: [],
        warnings: [],
        usedChars: 1,
        usedTokens: 1,
      })
    },
  }
}

ok('运行快照只导出对应时间的受限投影视图，回执过期后失效', () => {
  const store = new AssemblyReceiptStore({ total: 1 })
  const snapshot = { scope: 'personal' as const, personaRevision: 'abc', moodAvailable: true, affectAvailable: false,
    projectBound: false, contactBound: false, confirmedGrowthCount: 0, intentionAvailable: false,
    activity: null, capabilities: 1, budget: { maxChars: 8000, maxTokens: 2000 } }
  const input = { receiver: { channel: 'desktop' as const, delegated: false, delegatedBy: 'none' as const,
    sessionId: 'sess-private', turnId: 'turn-private' }, inputs: { persona: 'private' }, kept: [], dropped: [],
    warnings: [], usedChars: 0, usedTokens: 0, recallSourceIds: ['src_private'] }
  const { assemblyId, at } = store.record({ ...input, snapshot })
  assert.deepEqual(store.snapshotForExport(assemblyId, at), { assemblyId, at, snapshot })
  assert.equal(store.snapshotForExport(assemblyId, 'wrong-time'), null)
  const other = store.record(input)
  assert.equal(store.snapshotForExport(assemblyId, at), null)
  assert.equal(store.snapshotForExport(other.assemblyId, other.at), null)
})

ok('回执表没接线：available=false 且块名清单照样给出来', () => {
  const body = buildAssemblyInspectBody(null, parseAssemblyInspectQuery(() => null))
  assert.equal(body.available, false)
  assert.equal(body.size, 0)
  assert.deepEqual(body.items, [])
  assert.ok(body.blockNames.includes('persona'))
})

ok('全局取最近：时间倒序，size 是总数不受 limit 影响', () => {
  const { store, record } = makeStore()
  record('2026-11-28T10:00:00.000Z', 'session-a')
  record('2026-11-28T10:01:00.000Z', 'session-b')
  record('2026-11-28T10:02:00.000Z', 'session-a')

  const body = buildAssemblyInspectBody(store, parseAssemblyInspectQuery((name) => (name === 'limit' ? '2' : null)))
  assert.equal(body.size, 3)
  assert.equal(body.items.length, 2)
  assert.deepEqual(
    body.items.map((item) => item.at),
    ['2026-11-28T10:02:00.000Z', '2026-11-28T10:01:00.000Z'],
  )
})

ok('按会话筛：只给该会话，且仍是时间倒序（store 给的是升序切片）', () => {
  const { store, record } = makeStore()
  record('2026-11-28T10:00:00.000Z', 'session-a')
  record('2026-11-28T10:01:00.000Z', 'session-b')
  record('2026-11-28T10:02:00.000Z', 'session-a')

  const body = buildAssemblyInspectBody(
    store,
    parseAssemblyInspectQuery((name) => (name === 'sessionId' ? 'session-a' : null)),
  )
  assert.equal(body.sessionId, 'session-a')
  assert.deepEqual(
    body.items.map((item) => item.at),
    ['2026-11-28T10:02:00.000Z', '2026-11-28T10:00:00.000Z'],
  )
})

console.log(`[assembly-inspect] ${passed} 通过 / 0 失败`)

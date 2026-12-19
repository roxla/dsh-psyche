// QQ 会话「记一下」的自动证据：让结论落在当前联系人的 private 域。
//
// 真机现象（2026-12-02，transcript #274/#280/#288）：模型在 QQ 私聊里调 psyche_recall
// 三次全部 abstain——因为 psyche_remember 只落了一条自述来源，结论被算进 personal/unknown 域，
// 而 private 表面看不见 personal。工具的补丁是：模型没带来源时，由宿主补当前通道最近一条入站来源。
//
// 验收：
// 1. 钩子给了来源 → core.remember 收到它（数组原样）；
// 2. 模型显式给了 sourceIds → 钩子不被调用、显式来源不被覆盖；
// 3. 钩子返回 null / 空数组 → 不加 sourceIds（不猜来源）；
// 4. 钩子返回 roomId → 原样传给 core.remember（群场景）；
// 5. exec 被原样转交给钩子（钩子靠它读 RuntimeInput 绑定）。
//
// 跑法：node test/qq-remember-evidence.ts（需要先 npm run build）
import { buildTools } from '../dist/lib/tools.js'

let passed = 0
let failed = 0

function ok(label, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
  }
}

const eq = (label, actual, expected) =>
  ok(label, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })

function makeCore(sink) {
  const core = {
    remember: async (input) => {
      sink.push(input)
      return { ok: true, eventId: 'evt_test', artifactId: 'art_test', revision: 1, artifactKind: 'fact', state: 'active', independentEvidenceCount: 1 }
    },
  }
  return core
}

function rememberTool(tools) {
  return tools.find((tool) => tool?.name === 'psyche_remember')
}

const exec = { agent: { id: 'qq-private-3427744395-695115698' } }

console.log('\n[QQ-REMEMBER-EVIDENCE] 自动挂当前通道来源')

// ── 1. 钩子补来源 ────────────────────────────────────────────────
{
  const sink = []
  const tools = buildTools(makeCore(sink), {
    rememberEvidence: (seen) => {
      eq('R1 exec 原样转交钩子', seen, exec)
      return { sourceIds: ['src_qq_1'], roomId: null }
    },
  })
  const tool = rememberTool(tools)
  ok('R0 psyche_remember 存在', tool !== undefined)
  await tool.execute({ statement: '用户的测试标记是 X', kind: 'fact' }, exec)
  eq('R2 补上来源', sink[0]?.sourceIds, ['src_qq_1'])
  ok('R3 没带 roomId 时不加字段', sink[0]?.roomId === undefined, sink[0]?.roomId)
}

// ── 2. QQ 显式来源必须通过宿主核验 ──────────
{
  const sink = []
  let called = 0
  const tools = buildTools(makeCore(sink), {
    recallScope: () => ({ surface: 'private', contactId: '695115698' }),
    rememberEvidence: () => {
      called += 1
      return { sourceIds: ['src_auto'], roomId: null }
    },
  })
  const tool = rememberTool(tools)
  const denied = await tool.execute({ statement: '用户的测试标记是 Y', kind: 'fact', sourceIds: 'src_user_a, src_user_b' }, exec)
  ok('R4 QQ 未核验显式来源直接拒绝且无 Core 写入', denied.ok === false && sink.length === 0)
  eq('R5 QQ 会话里始终调用宿主补来源', called, 1)
}

// ── 2b. 桌面会话行为不变：显式来源照旧优先，且不调用钩子 ────────────────────
{
  const sink = []
  let called = 0
  const tools = buildTools(makeCore(sink), {
    recallScope: () => ({ surface: 'personal' }),
    rememberEvidence: () => {
      called += 1
      return { sourceIds: ['src_auto'], roomId: null }
    },
  })
  await rememberTool(tools).execute({ statement: '桌面显式来源', kind: 'fact', sourceIds: 'src_user_a, src_user_b' }, { agent: { id: 'desktop-1' } })
  eq('R5b 桌面端显式来源不被覆盖', sink[0]?.sourceIds, 'src_user_a, src_user_b')
  eq('R5c 桌面端显式来源时钩子不调用', called, 0)
}

// ── 3. 钩子为空则不补 ────────────────────────────────────────────
{
  const sink = []
  const tools = buildTools(makeCore(sink), {
    rememberEvidence: () => null,
  })
  await rememberTool(tools).execute({ statement: '无来源', kind: 'fact' }, { agent: { id: 'desktop-1' } })
  ok('R6 钩子 null 时不加 sourceIds', sink[0] !== undefined && !('sourceIds' in sink[0]), sink[0])
}
{
  const sink = []
  const tools = buildTools(makeCore(sink), {
    rememberEvidence: () => ({ sourceIds: [], roomId: null }),
  })
  await rememberTool(tools).execute({ statement: '空来源', kind: 'fact' }, { agent: { id: 'desktop-1' } })
  ok('R7 钩子空数组时不加 sourceIds', sink[0] !== undefined && !('sourceIds' in sink[0]), sink[0])
}

// ── 4. 群场景带 roomId ──────────────────────────────────────────
{
  const sink = []
  const tools = buildTools(makeCore(sink), {
    rememberEvidence: () => ({ sourceIds: ['src_room_1'], roomId: 'rm_test' }),
  })
  await rememberTool(tools).execute({ statement: '群里说的', kind: 'fact' }, exec)
  eq('R8 roomId 原样传递', sink[0]?.roomId, 'rm_test')
  eq('R9 群里也带来源', sink[0]?.sourceIds, ['src_room_1'])
}

console.log(`\n${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

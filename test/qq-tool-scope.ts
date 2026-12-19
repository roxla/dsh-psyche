/**
 * QQ 会话工具边界的纯函数与守卫接线测试（评审第 42 轮口径）。
 *
 * 口径：加入 QQ 白名单只授予对话权限；凭据、开发仓库、其他联系人文件都在授权外。
 * 这里只测判定与接线，真机复验见 docs/audit/qq-tool-scope.md。
 */
import assert from 'node:assert/strict'
import {
  QQ_ALLOWED_PSYCHE_TOOLS,
  QqToolPresentation,
  decideQqToolCall,
  installQqToolGuard,
  isQqSessionId,
  qqToolDenial,
} from '../dist/lib/qq-tool-scope.js'
import { buildTools } from '../dist/lib/tools.js'

let passed = 0
let failed = 0
function eq(actual: unknown, expected: unknown, label: string): void {
  try {
    assert.deepEqual(actual, expected)
    passed += 1
    console.log(`ok ${label}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${label}: ${String((error as Error).message).slice(0, 200)}`)
  }
}

// A. 会话 id 形态
eq(isQqSessionId('qq-private-3427744395-695115698'), true, 'A1 私聊会话是 QQ 会话')
eq(isQqSessionId('qq-group-3427744395-473972987'), true, 'A2 群会话是 QQ 会话')
eq(isQqSessionId('session-e0cbd168-e04f-4f5f'), false, 'A3 桌面会话不是 QQ 会话')
eq(isQqSessionId(''), false, 'A4 空串不是 QQ 会话')
eq(isQqSessionId(undefined), false, 'A5 undefined 不是 QQ 会话')
eq(isQqSessionId(' qq-private-a-b '), true, 'A6 前后空白仍识别')

// B. 默认拒绝面
for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'bash', 'run_code', 'subagent']) {
  eq(typeof qqToolDenial(name), 'string', `B ${name} 被拒`)
}
for (const name of ['mcp__snowluma__qq_status', 'browser_read', 'ego_click', 'windows_computer_use_click', 'team_task_create', 'blender_status']) {
  eq(typeof qqToolDenial(name), 'string', `B ${name} 被拒`)
}
for (const name of ['web_search', 'web_fetch', 'research']) {
  eq(typeof qqToolDenial(name), 'string', `B ${name} 默认关（联网不外发）`)
}

// C. 允许清单（逐项审定）
for (const name of ['psyche_recall', 'psyche_fetch', 'psyche_remember', 'send_meme', 'meme_render', 'remember', 'ask_user_question']) {
  eq(qqToolDenial(name), undefined, `C ${name} 保留`)
}
// C2. 未知名字与整族放行：默认拒绝（评审第 43 轮第 1 条）
for (const name of ['future_tool_from_a_new_plugin', 'bili_search', 'generate_anything', 'psyche_future_tool']) {
  eq(typeof qqToolDenial(name), 'string', `C2 ${name} 未知即拒`)
}
// C3. 逐名锁：真的把 buildTools 注册的全部 psyche 工具过一遍。
// 任何新增的 psyche 工具只要没同时改 qq-tool-scope 的清单和这里，就会 FAIL——
// 不允许再出现「加一个工具就自动获得 QQ 权限」。
const registeredTools = buildTools({} as never, {}) as Array<{ name: string }>
const registeredPsyche = registeredTools.map((tool) => tool.name).filter((name) => name.startsWith('psyche_')).sort()
eq(
  [...QQ_ALLOWED_PSYCHE_TOOLS].sort(),
  ['psyche_fetch', 'psyche_recall', 'psyche_remember'],
  'C3 放行清单恰好三个名字',
)
for (const name of registeredPsyche) {
  const allowed = QQ_ALLOWED_PSYCHE_TOOLS.has(name)
  eq(qqToolDenial(name) === undefined, allowed, `C3 ${name} 与逐名清单一致`)
}
for (const name of ['psyche_stances', 'psyche_state', 'psyche_context', 'psyche_relationship', 'psyche_growth_candidates', 'psyche_propose', 'psyche_forget', 'psyche_revise', 'psyche_review', 'psyche_clash', 'psyche_create_reminder', 'psyche_list_reminders']) {
  eq(typeof qqToolDenial(name), 'string', `C3 ${name} 明确拒（可跨对象/全局）`)
}

// D. 守卫判定
eq(
  decideQqToolCall({ name: 'pwsh', agent: { id: 'qq-private-3427744395-695115698' } }),
  'QQ 会话只授予对话权限：pwsh 不在授权范围内',
  'D1 QQ 会话跑 pwsh 被拒',
)
eq(
  decideQqToolCall({ name: 'psyche_recall', agent: { id: 'qq-private-3427744395-695115698' } }),
  undefined,
  'D2 QQ 会话用记忆工具放行',
)
eq(
  decideQqToolCall({ name: 'pwsh', agent: { id: 'session-e0cbd168' } }),
  undefined,
  'D3 桌面会话不受影响',
)
eq(decideQqToolCall({ name: 'read' }), undefined, 'D4 无 agent 的调用不拦')

// E. 接线：guard 被注册、拒绝走字符串、卸载可用
const registered: Array<(execution: { name: string; agent?: { id?: string } }) => string | undefined> = []
const host = {
  guard(guard: (execution: { name: string; agent?: { id?: string } }) => string | undefined) {
    registered.push(guard)
    return () => {
      registered.pop()
    }
  },
}
const logs: string[] = []
const dispose = installQqToolGuard(host, { warn: (message) => logs.push(message) })
eq(registered.length, 1, 'E1 守卫已注册')
const guard = registered[0]!
eq(
  guard({ name: 'read', agent: { id: 'qq-private-3424395' } }),
  'QQ 会话只授予对话权限：read 不在授权范围内',
  'E2 守卫返回字符串拒绝',
)
eq(guard({ name: 'psyche_recall', agent: { id: 'qq-group-473972987' } }), undefined, 'E3 守卫放行记忆工具')
eq(logs.length, 1, 'E4 拒绝写了日志')
eq(logs[0]?.includes('工具越界已拒'), true, 'E5 日志带原因')
dispose()
eq(registered.length, 0, 'E6 卸载移除守卫')

// F. 宿主不给 guard 时退化成空实现
const noGuard = installQqToolGuard({ register: () => () => {} }, { warn: (m) => logs.push(m) })
eq(typeof noGuard, 'function', 'F1 返回卸载函数')
eq(logs.length, 2, 'F2 记了「宿主没有 tools.guard」')
noGuard()

const scopedAgent = { id: 'qq-private-3427744395-695115698' }
let available = false
const releaseMediaGuard = installQqToolGuard(host, undefined, undefined, undefined,
  (_agent, capability) => available && capability === 'emoji')
try {
  const mediaGuard = registered[0]!
  eq(typeof mediaGuard({ name: 'send_meme', agent: scopedAgent }), 'string', 'G1 未知或缺少实际表情能力时拒绝')
  eq(mediaGuard({ name: 'psyche_recall', agent: scopedAgent }), undefined, 'G2 记忆工具沿用当前会话授权')
  eq(mediaGuard({ name: 'send_meme', agent: { id: 'desktop' } }), undefined, 'G3 桌面工具不占用 QQ 能力')
  available = true
  eq(mediaGuard({ name: 'send_meme', agent: scopedAgent }), undefined, 'G4 当前表情能力恢复后可以调用')
  eq(typeof mediaGuard({ name: 'meme_render', agent: scopedAgent }), 'string', 'G5 单项能力不会给另一项放行')
} finally { releaseMediaGuard() }

let registeredMedia = ['send_meme']
const masks = new Set<string[]>()
const presentation = new QqToolPresentation({ definitions: () => registeredMedia.map(name => ({ name })) })
const modelAgent = { ...scopedAgent, ctx: { tools: { restrict({ deny }: { deny: string[] }) {
  masks.add(deny)
  return () => { masks.delete(deny) }
} } } }
let emojiAvailable = false
presentation.update(modelAgent, capability => capability === 'emoji' && emojiAvailable)
eq([...masks][0]?.join(','), 'send_meme', 'H1 在实际 QQ Agent 的工具呈现里移除不可用能力')
registeredMedia = ['send_meme', 'meme_render']
presentation.refresh()
eq([...masks][0]?.join(','), 'send_meme,meme_render', 'H2 新注册工具在同一会话复核')
emojiAvailable = true
presentation.refresh()
eq([...masks][0]?.join(','), 'meme_render', 'H3 恢复表情能力只释放自己的过滤')
presentation.release(scopedAgent.id)
eq(masks.size, 0, 'H4 会话卸载移除自己的呈现过滤')

console.log(`${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

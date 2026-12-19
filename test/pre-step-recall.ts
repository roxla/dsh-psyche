// Q5-F：日常召回迁到 agent/pre-step 之后的入口判定。
//
// 时序探针实测的关键事实：`payload.messages` 里 `role` 全是 `user`，但
// `source.kind` 分三种（user / agent-message / subagent-settled）。按 role 取
// 本轮问题会把「子代理完成回执」当成用户提问——这类消息是系统回执，拿它去查
// 日常召回毫无意义，还会顶掉真正的用户问题。
//
// 下面把四种状态一次钉住：委派优先、无用户输入、候选不唯一、唯一命中。
import assert from 'node:assert/strict'
import { turnStyleSection } from '../dist/lib/continuity-surface.js'
import {
  buildRecallMessage,
  delegationOfAgent,
  enforceConversationRecall,
  extractRecallQuery,
  RECALL_INJECTION,
  RECALL_MESSAGE_PREFIX,
  retireRecallSurfaceBlocks,
  stripRecallBlocks,
  stripPreviousMemory,
  textOfContent,
  verifyConversationRecall,
} from '../dist/lib/pre-step-recall.js'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const userMsg = (id: string, text: string): unknown => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

const agentMsg = (id: string, text: string): unknown => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'agent-message' },
})

const settledMsg = (): unknown => ({
  id: 'settled-1',
  role: 'user',
  content: [{ type: 'text', text: '[Agent probe finished]' }],
  source: { kind: 'subagent-settled' },
})

await test('接收者身份未验证时不查（fail-closed）', () => {
  const result = extractRecallQuery({
    messages: [userMsg('m1', '我之前跟你说过蓝盒子的标签')],
    delegated: false,
    receiverVerified: false,
  })
  assert.equal(result.status, 'receiver-unverified')
  assert.equal(result.query, null)
})

await test('委派接收者优先短路：即使带 kind=user 也不读正文', () => {
  const result = extractRecallQuery({
    messages: [userMsg('m1', '我之前跟你说过蓝盒子的标签')],
    delegated: true,
    receiverVerified: true,
  })
  assert.equal(result.status, 'delegated')
  assert.equal(result.query, null)
  assert.equal(result.queryMode, 'none')
})

await test('只有代理事件时是 no-user-input', () => {
  const result = extractRecallQuery({
    messages: [agentMsg('m2', '帮我查一下'), settledMsg()],
    delegated: false,
    receiverVerified: true,
  })
  assert.equal(result.status, 'no-user-input')
  assert.equal(result.query, null)
})

await test('多条用户候选无法唯一定位时拒绝猜', () => {
  const result = extractRecallQuery({
    messages: [userMsg('m3', '问题一'), userMsg('m4', '问题二')],
    delegated: false,
    receiverVerified: true,
  })
  assert.equal(result.status, 'current-user-message-unresolved')
  assert.equal(result.query, null)
  assert.equal(result.queryMode, 'none')
})

await test('唯一命中时取正文，并区分具体查询与续聊', () => {
  const specific = extractRecallQuery({
    messages: [settledMsg(), userMsg('m5', '之前蓝盒子的标签叫什么')],
    delegated: false,
    receiverVerified: true,
  })
  assert.equal(specific.status, 'ok')
  assert.equal(specific.query, '之前蓝盒子的标签叫什么')
  assert.equal(specific.messageId, 'm5')
  assert.equal(specific.queryMode, 'specific')

  const followUp = extractRecallQuery({
    messages: [userMsg('m6', '接着上次说')],
    delegated: false,
    receiverVerified: true,
  })
  assert.equal(followUp.queryMode, 'continue')
})

await test('正文为空的用户消息退成 no-user-input', () => {
  const result = extractRecallQuery({
    messages: [{ id: 'm7', role: 'user', content: [], source: { kind: 'user' } }],
    delegated: false,
    receiverVerified: true,
  })
  assert.equal(result.status, 'no-user-input')
  assert.equal(result.messageId, 'm7')
})

await test('content 里的非文本 part 被跳过', () => {
  const text = textOfContent([
    { type: 'text', text: '第一段' },
    { type: 'image', url: 'x' },
    { type: 'text', text: '第二段' },
  ])
  assert.equal(text, '第一段\n第二段')
})

await test('摘旧块只认来源标记，不碰用户自己写的同样文本', () => {
  const recallOld = buildRecallMessage({
    text: '旧的召回块',
    sourceIds: ['src_1'],
    sessionRef: 'session-A',
    id: 'old',
  })
  const memoryBlock = {
    id: 'msg_psyche_memory_1',
    role: 'user',
    content: [{ type: 'text', text: '记忆上下文' }],
    source: { kind: 'psyche-memory', psyche: { injection: 'memory-context' } },
  }
  const userSaysSameWords = userMsg('u-1', '旧的召回块')
  const kept = stripRecallBlocks([recallOld, memoryBlock, userSaysSameWords])
  assert.equal(kept.length, 2, '召回块被摘掉，其它两块保留')
  assert.ok(!kept.some((m) => (m as { id?: string }).id === (recallOld as { id: string }).id))
  assert.ok(kept.includes(memoryBlock as never))
  assert.ok(kept.includes(userSaysSameWords as never))
})

await test('注入块的形状：role 是 user，但 source.kind 不是 user', () => {
  const message = buildRecallMessage({
    text: '- 11-21 17:08 你说：…',
    sourceIds: ['src_a', 'src_b'],
    sessionRef: 'session-1',
    id: 'x1',
  }) as {
    id: string
    role: string
    content: Array<{ type: string; text: string }>
    source: { kind: string; summary: string; psyche: { injection: string; sourceIds: string[] } }
  }
  assert.ok(message.id.startsWith(RECALL_MESSAGE_PREFIX))
  assert.equal(message.role, 'user', 'Provider 要看到正文，必须是 user 语义')
  assert.notEqual(message.source.kind, 'user', '但不能冒充用户说的话')
  assert.equal(message.source.kind, 'psyche-memory')
  assert.equal(message.source.psyche.injection, RECALL_INJECTION)
  assert.deepEqual(message.source.psyche.sourceIds, ['src_a', 'src_b'])
  assert.ok(message.source.summary.includes('2 条来源'))
  assert.ok(message.content[0]!.text.includes('17:08'))
})

await test('委派深度从会话 header 读：缺席是顶层，正数是子代理', () => {
  // 顶层会话：header 在，delegationDepth 缺席
  assert.equal(delegationOfAgent({ session: { header: { version: 0, id: 's1' } } }), false)
  // 显式 0 也是顶层
  assert.equal(delegationOfAgent({ session: { header: { delegationDepth: 0 } } }), false)
  // 子代理：父深度 + 1
  assert.equal(delegationOfAgent({ session: { header: { delegationDepth: 1 } } }), true)
  assert.equal(delegationOfAgent({ session: { header: { delegationDepth: 3 } } }), true)
  // 只有展示用的 origin 时按否定信号用
  assert.equal(delegationOfAgent({ session: { header: { origin: 'subagent' } } }), true)
  // 拿不到 header 才是「判不出」，交给 fail-closed
  assert.equal(delegationOfAgent({}), null)
  assert.equal(delegationOfAgent({ session: {} }), null)
  assert.equal(delegationOfAgent(null), null)
})

await test('判不出接收者身份时不查（fail-closed 走 receiver-unverified）', () => {
  const unresolved = extractRecallQuery({
    messages: [userMsg('m1', '之前蓝盒子的标签叫什么？')],
    delegated: null,
    receiverVerified: false,
  })
  assert.equal(unresolved.status, 'receiver-unverified')
  assert.equal(unresolved.query, null)
})

await test('最终模型消息只保留一个同会话正文和来源均有效的原话块', () => {
  const ordinary = userMsg('m2', '接着上次说')
  const recalled = buildRecallMessage({ text: '有依据的原话', sourceIds: ['src_fixture'], sessionRef: 'old', id: 'grant' })
  const altered = { ...recalled, content: [{ type: 'text', text: '改动后的内容' }] }
  const grant = { messageId: recalled.id, content: JSON.stringify(recalled.content), canRead: () => true }
  assert.deepEqual(verifyConversationRecall([ordinary, altered, recalled, recalled], grant), [ordinary, recalled])
  assert.deepEqual(verifyConversationRecall([ordinary, recalled], { ...grant, canRead: () => false }), [ordinary])
  assert.deepEqual(verifyConversationRecall([ordinary, recalled]), [ordinary])
  assert.deepEqual(verifyConversationRecall([ordinary, recalled], { ...grant, canRead() { throw new Error('closed db') } }), [ordinary])
})

await test('DSH 冻结请求时旧块和已撤权块都不得残留', () => {
  const ordinary = userMsg('m2', '接着上次说')
  const recalled = buildRecallMessage({ text: '有依据的原话', sourceIds: ['src_fixture'], sessionRef: 'old', id: 'grant' })
  const other = buildRecallMessage({ text: '别的召回', sourceIds: ['src_other'], sessionRef: 'old', id: 'other' })
  const grant = { messageId: recalled.id, content: JSON.stringify(recalled.content), canRead: () => true }

  // 宿主 Object.freeze(request.messages)：旧版热补丁放行了非当前 grant 的旧块，现须拦截
  const stale = enforceConversationRecall(Object.freeze([ordinary, other]), grant)
  assert.equal(stale.ok, false)
  assert.equal(stale.applied, false)
  assert.equal(stale.removed, 1)
  assert.equal(stale.matchedGrant, 0)
  assert.equal(stale.keptGrant, false)

  // 本请求签发的那一块已失效、又被冻住移不掉：必须拒绝
  const revoked = enforceConversationRecall(Object.freeze([ordinary, recalled]), { ...grant, canRead: () => false })
  assert.equal(revoked.ok, false)
  assert.equal(revoked.applied, false)
  assert.equal(revoked.matchedGrant, 1)
  assert.equal(revoked.keptGrant, false)

  let reads = 0
  assert.equal(enforceConversationRecall([ordinary, other, recalled], {
    ...grant, canRead: () => ++reads === 1,
  }).ok, false)
  assert.equal(enforceConversationRecall(Object.freeze([ordinary, recalled]), grant).ok, true)
  // 可变数组仍原地只留一个当前块
  const mutable = [ordinary, recalled, recalled]
  const applied = enforceConversationRecall(mutable, grant)
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, true)
  assert.deepEqual(mutable, [ordinary, recalled])
})

await test('旧召回块在请求构建前退休为空 user 消息，只留在会话日志里', () => {
  const ordinary = userMsg('m2', '普通消息')
  const recalled = buildRecallMessage({ text: '旧召回', sourceIds: ['src_fixture'], sessionRef: 'old', id: 'r1' })
  const events = new Map<number, { type: string; data: unknown }>([
    [1, { type: 'user/message', data: recalled }],
    [2, { type: 'user/message', data: ordinary }],
  ])
  const nodes = [1, 2]
  const appended: unknown[] = []
  const session = {
    surface: { nodes },
    eventAt(seq: number) { return events.get(seq) },
    append(type: string, data: unknown, opts: unknown) {
      const seq = 10 + appended.length
      events.set(seq, { type, data })
      const op = (opts as { surfaceOp: { startSeq: number; endSeq: number } }).surfaceOp
      nodes.splice(nodes.indexOf(op.startSeq), op.endSeq - op.startSeq + 1, seq)
      appended.push({ type, data, opts })
      return { seq }
    },
  }
  assert.equal(retireRecallSurfaceBlocks(session), 1)
  assert.deepEqual(nodes, [10, 2])
  assert.equal(events.get(10)?.type, 'user/message')
  assert.equal(events.get(2)?.type, 'user/message')
  const record = appended[0] as { type: string; data: Record<string, any>; opts: Record<string, any> }
  assert.equal(record.type, 'user/message')
  assert.deepEqual(record.data.content, [])
  assert.equal(record.data.role, 'user')
  assert.match(String(record.data.id), /^msg_psyche_retired_/)
  assert.equal(record.data.source.kind, 'psyche-memory')
  assert.equal(record.data.source.form, 'notice')
  assert.equal(record.data.source.summary, '已退休的对话召回')
  assert.equal('turn' in record.data, false)
  assert.equal('step' in record.data, false)
  assert.deepEqual(record.opts.surfaceOp, { op: 'replace', startSeq: 1, endSeq: 1 })
  assert.deepEqual(record.opts.sourceEventSeqs, [1])
  // 已经退休过的表面再扫一遍不会再动；接口缺失或为空也不抛
  assert.equal(events.get(1)?.data, recalled)
  const rebuilt = Object.freeze(nodes.map(n => events.get(n)?.data))
  assert.equal(enforceConversationRecall(rebuilt).ok, true)
  const genuine = userMsg(recalled.id, '真人输入，前缀重名')
  events.set(3, { type: 'user/message', data: genuine })
  nodes.push(3)
  assert.deepEqual(stripRecallBlocks([genuine]), [genuine])
  assert.equal(retireRecallSurfaceBlocks(session), 0)
  const marked = { ...recalled, source: { ...recalled.source, kind: 'user' } }
  const legacy = { id: 'msg_psyche_12345678-1234-1234-1234-123456789abc', role: 'user', content: 'old' }
  const tool = { id: recalled.id, source: { kind: 'tool' }, role: 'tool', content: 'quote' }
  assert.deepEqual(stripPreviousMemory([marked, genuine, tool, legacy]), [genuine, tool])
  events.set(4, { type: 'user/message', data: marked })
  events.set(5, { type: 'user/message', data: legacy })
  nodes.push(4, 5)
  assert.equal(retireRecallSurfaceBlocks(session), 2)
  assert.equal(retireRecallSurfaceBlocks(session), 0)
  assert.deepEqual(nodes, [10, 2, 3, 11, 12])
  const block = '<memory-context request-id="old">【记忆】- [art@1] PRIVATE</memory-context>'
  const replay = userMsg('msg_psyche_reinserted', block)
  const literal = userMsg('msg_host_user', block)
  assert.deepEqual(stripPreviousMemory([replay, literal]), [literal])
  events.set(6, {type:'user/message', data:replay})
  events.set(7, {type:'user/message', data:literal})
  nodes.push(6, 7)
  assert.equal(retireRecallSurfaceBlocks(session), 1)
  assert.equal(retireRecallSurfaceBlocks(session), 0)
  assert.equal(events.get(6)?.data, replay)
  assert.equal(nodes.includes(6), false)
  assert.equal(nodes.includes(7), true)
  const style = turnStyleSection('本轮表达：减少重复称呼。')
  const other = style.replace('减少', '增加')
  const runtime = { ...userMsg('ctx', ''), source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: 'A' + style + 'B' + other + 'C' }] }
  events.set(8, { type: 'user/message', data: runtime })
  events.set(9, { type: 'user/message', data: userMsg('quoted', style) })
  nodes.push(8, 9)
  assert.equal(retireRecallSurfaceBlocks(session), 1)
  assert.equal(retireRecallSurfaceBlocks(session), 0)
  assert.equal(nodes.includes(9), true)
  assert.equal(nodes.includes(8), false)
  assert.equal(runtime.content[0].text, 'A' + style + 'B' + other + 'C')
  assert.equal((appended.at(-1) as any).data.content[0].text, 'AB' + other + 'C')
  assert.equal(retireRecallSurfaceBlocks({}), 0)
  assert.equal(retireRecallSurfaceBlocks(null), 0)
})

console.log(`${passed} 通过 0 失败`)

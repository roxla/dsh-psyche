// QQ-UI-5：词条是否真的进了模型输入（同一句黑话在两个对象里各取其义）。
//
// 验的是「注入」这一段，不是取词算法本身（那是 test/qq-slang.ts）：
// ① A 的私聊：模型收到的文本里有 A 的释义，没有 B 的标记；
// ② B 的群：反过来，只有 B 的释义；
// ③ 没挂词库时，用户消息原样不变；
// ④ 同一对象键换一个账号：注入零条。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { QqBridge } from '../dist/lib/qq-bridge.js'
import { QqSlangStore } from '../dist/lib/qq-slang.js'
import { SlangProjectionBudgetStore } from '../dist/lib/slang-projection-budget.js'
import { slangTokensOf, slangTokensUpperBound } from '../dist/lib/slang-injection.js'

let passed = 0
let failed = 0
function ok(label: string, value: unknown, extra?: unknown): void {
  if (value) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.error(`  FAIL ${label} ${JSON.stringify(extra)}`)
  }
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

class Socket {
  static all: Socket[] = []
  listeners = new Map<string, Array<(event?: unknown) => void>>()
  sent: Array<{ action: string; params: Record<string, unknown> }> = []
  constructor(_url: string) {
    Socket.all.push(this)
  }
  addEventListener(name: string, callback: (event?: unknown) => void): void {
    const list = this.listeners.get(name) ?? []
    list.push(callback)
    this.listeners.set(name, list)
  }
  emit(name: string, value?: unknown): void {
    for (const callback of this.listeners.get(name) ?? []) callback(value)
  }
  message(value: unknown): void {
    this.emit('message', { data: JSON.stringify(value) })
  }
  send(text: string): void {
    this.sent.push(JSON.parse(text))
  }
  close(): void {
    this.emit('close')
  }
}

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-slang-inject-'))
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger })
migrate(opened.db, logger)
const db = opened.db as never
const store = new QqSlangStore({ db: db as never, now: () => Date.now() })

// 同一句「大肥鱼」在两个对象里各是一回事：A 的私聊里指群主本人，B 的群里指那个表情包。
const aEntry = store.create({
  accountId: '99999',
  objectKey: 'private:10001',
  term: '大肥鱼',
  meaning: '对象A的释义标记：指的是群主本人，不是鱼',
})
const bEntry = store.create({
  accountId: '99999',
  objectKey: 'private:180002',
  term: '大肥鱼',
  meaning: '对象B的释义标记：指的是那张鲸鱼表情包',
})
store.confirm('99999', 'private:10001', aEntry.entryId, 'owner')
store.confirm('99999', 'private:180002', bEntry.entryId, 'owner')
// 群里的同一个词面又是第三种意思：验证「私聊 / 群」两条路各自只取自己的词条。
const cEntry = store.create({
  accountId: '99999',
  objectKey: 'group:190001',
  term: '大肥鱼',
  meaning: '对象C的释义标记：群里指的是开黑组队',
})
store.confirm('99999', 'group:190001', cEntry.entryId, 'owner')

let seq = 0
function inbound(userId: string, messageType: 'private' | 'group' = 'private'): Record<string, unknown> {
  if (messageType === 'group') {
    return {
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      self_id: '99999',
      group_id: '190001',
      user_id: '10001',
      sender: { user_id: '10001', nickname: 'owner' },
      message_id: `slang-g-${++seq}`,
      raw_message: '这个 大肥鱼 是谁',
      message: '这个 大肥鱼 是谁',
    }
  }
  return {
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    self_id: '99999',
    user_id: userId,
    sender: { user_id: userId },
    message_id: `slang-p-${++seq}`,
    raw_message: '这个 大肥鱼 是谁',
  }
}

const followups: unknown[] = []
function makeBridge(
  slang: QqSlangStore | null,
  allowGroup = true,
  budget: SlangProjectionBudgetStore | null = null,
  tokenizer: 'byte-bpe' | 'unknown' = 'byte-bpe',
  declared: { provider: string; model: string } = { provider: 'probe', model: 'probe' },
  model = 'probe',
  agentModel = model,
  // 宿主真实形状（`AgentOptions`）还是早期测试替身（`model.current()`）。
  // 第 17 轮隔离宿主实测：真实 Agent 只有 `options`，只读 `model.current()` 会永远读不到路由。
  agentShape: 'options' | 'legacy' = 'legacy',
): QqBridge {
  return new QqBridge(
    {
      enabled: true,
      wsUrl: 'ws://127.0.0.1:1',
      accessToken: '',
      provider: 'probe',
      model,
      slangTokenizer: tokenizer,
      slangTokenizerProvider: declared.provider,
      slangTokenizerModel: declared.model,
      allowFrom: { owner: '10001', extra: ['180002'], groups: ['190001'] },
      groups: { enabled: true, allowed: ['190001'] },
      ...(allowGroup ? { allowGroup: true, allowFromGroups: { owner: true, extra: [] } } : {}),
    },
    {
      host: {
        agents: {
          // 第 224 轮第 7 轮裁定：字节上界要绑「本轮真正执行的模型」，所以从这个 Agent 上读。
          get: (id: string) => ({
            followup: (message: unknown) => {
              followups.push(message)
            },
            ...(agentShape === 'options'
              ? { options: { provider: 'probe', model: agentModel } }
              : { model: { current: () => ({ provider: 'probe', model: agentModel }) } }),
          }),
          resume: async () => {
            throw new Error('session not found: probe')
          },
          create: async () => ({
            agent: {
              followup: (message: unknown) => {
                followups.push(message)
              },
            },
          }),
        },
        on: () => () => {},
      } as never,
      adapter: { announce: () => {}, forget: () => {}, size: () => 0 },
      logger,
      webSocket: Socket as never,
      isSessionBound: () => true,
      allowLegacyAgentCreate: true,
      slang,
      ...(budget === null
        ? {}
        : {
            slangRemainingChars: (sessionId?: string | null) => budget.remaining(sessionId ?? null)?.chars ?? null,
            slangRemainingTokens: (sessionId?: string | null) => budget.remaining(sessionId ?? null)?.tokens ?? null,
          }),
    } as never,
  )
}

const text = (message: unknown): string => {
  const content = (message as { content?: Array<{ text?: string }> }).content ?? []
  return content.map((part) => part.text ?? '').join('')
}

// 宿主额度信号：第 224 轮第 4 轮裁定之后，拿不到剩余 token 就不注入，
// 所以下面凡是期望「真的注入」的用例，都必须先给这一轮的剩余额度。
const budgetStore = new SlangProjectionBudgetStore()
budgetStore.record({ sessionId: 'qq-private-99999-10001', chars: 600, tokens: 600 })

// ① A 的私聊
const bridgeA = makeBridge(store, true, budgetStore)
bridgeA.start()
await flush()
Socket.all.at(-1)!.emit('open')
await flush()
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
ok('A 的入站真的走到了 agent', followups.length === 1, followups.length)
const textA = text(followups.at(-1))
ok('A 的模型输入带 A 的释义标记', textA.includes('对象A的释义标记'), textA)
ok('A 的模型输入不含 B 的标记', !textA.includes('对象B的释义标记'), textA)
ok('A 的模型输入仍含原话', textA.includes('这个 大肥鱼 是谁'), textA)

// ② B 的群
budgetStore.record({ sessionId: 'qq-private-99999-180002', chars: 600, tokens: 600 })
Socket.all.at(-1)!.message(inbound('180002'))
await flush()
const textB = text(followups.at(-1))
ok('B 的模型输入带 B 的释义标记', textB.includes('对象B的释义标记'), textB)
ok('B 的模型输入不含 A 的标记', !textB.includes('对象A的释义标记'), textB)

// ②b 群聊：桥的群消息本身只走采集路径（不进 followup），群回复的模型输入由
// group-host-turn 的 #modelInput 组装；它对 bridge.slangModelText 的调用就是这里验的入口。
const textGroup = bridgeA.slangModelText({ kind: 'group', groupId: '190001' }, '这个 大肥鱼 是谁', {
  remainingTokens: 600,
})
ok('群的模型输入带群的释义标记', textGroup.includes('对象C的释义标记'), textGroup)
ok('群的模型输入不含私聊 A/B 的标记', !textGroup.includes('对象A的释义标记') && !textGroup.includes('对象B的释义标记'), textGroup)
ok('群的模型输入仍以投影原文结尾', textGroup.endsWith('这个 大肥鱼 是谁'), textGroup)
ok('群与私聊用的是同一条词面', store.get('99999', 'group:190001', cEntry.entryId)?.term === store.get('99999', 'private:10001', aEntry.entryId)?.term)

// ②c 字符够、token 不够：宿主剩余折成字符后，最终注入段连标题与尾注都不越界。
budgetStore.record({ sessionId: 'qq-private-99999-10001', chars: 600, tokens: 300 })
const tight = budgetStore.remaining('qq-private-99999-10001')
ok('token 更紧时剩余字符按 token 收窄', tight !== null && tight.chars < 600, tight)
const textTight = bridgeA.slangModelText({ kind: 'private', userId: '10001' }, '这个 大肥鱼 是谁', {
  remainingChars: tight?.chars ?? null,
  remainingTokens: tight?.tokens ?? null,
})
const tightBlock = textTight.slice(0, textTight.length - '这个 大肥鱼 是谁'.length - 2)
ok('token 不足时注入段仍守预算', tightBlock.length <= (tight?.chars ?? 0), { len: tightBlock.length, tight })
ok('收窄后标题仍完整', textTight.includes('本对话对象的黑话'), textTight)
ok('收窄后原话没被截断', textTight.endsWith('这个 大肥鱼 是谁'))

// ②d token 上界：按字节数（BPE 词表由字节构成，token 至少占 1 字节，所以字节数一定是上界）。
ok('上界按 UTF-8 字节数算', slangTokensUpperBound('中abc') === 6, slangTokensUpperBound('中abc'))
ok('一个汉字至少 3 字节', slangTokensUpperBound('中') === 3, slangTokensUpperBound('中'))
ok('上界不小于粗算', slangTokensUpperBound('中中中中中中中中中中') >= slangTokensOf(10), { bound: slangTokensUpperBound('中中中中中中中中中中'), estimate: slangTokensOf(10) })
budgetStore.record({ sessionId: 'qq-private-99999-10001', chars: 600, tokens: 200 })
const bridgeTight = makeBridge(store, true, budgetStore)
bridgeTight.start()
await flush()
Socket.all.at(-1)!.emit('open')
await flush()
const beforeTokens = followups.length
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
const textTokens = text(followups.at(-1))
const tokenPrefix = textTokens.slice(0, textTokens.length - '这个 大肥鱼 是谁'.length)
ok('有 token 信号时确实注入了', followups.length === beforeTokens + 1 && tokenPrefix !== '', textTokens)
ok(
  '注入段整段按字节上界核算后不超过剩余 token',
  slangTokensUpperBound(tokenPrefix) <= 200,
  { bound: slangTokensUpperBound(tokenPrefix), chars: tokenPrefix.length },
)
// 剩余 token 少到连标题都放不下：整段不注入，而不是拼一个超额的段。
budgetStore.record({ sessionId: 'qq-private-99999-10001', chars: 600, tokens: 5 })
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
const textImpossible = text(followups.at(-1))
ok('放不下时整段不注入', textImpossible === '这个 大肥鱼 是谁', textImpossible)

// ②e 计数能力缺失：词条命中但没有剩余 token 信号 → 不注入，原话逐字传递。
const bridgeUnknown = makeBridge(store)
bridgeUnknown.start()
await flush()
Socket.all.at(-1)!.emit('open')
await flush()
const beforeUnknown = followups.length
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
const textUnknown = text(followups.at(-1))
ok('没有 token 信号时不注入', followups.length === beforeUnknown + 1 && textUnknown === '这个 大肥鱼 是谁', textUnknown)

// ②f 剩余额度充足、词条确实命中，但当前模型的分词契约没核验 → 不猜上界，原话逐字传递。
budgetStore.record({ sessionId: 'qq-private-99999-10001', chars: 600, tokens: 600 })
const bridgeUnverified = makeBridge(store, true, budgetStore, 'unknown')
bridgeUnverified.start()
await flush()
Socket.all.at(-1)!.emit('open')
await flush()
const beforeUnverified = followups.length
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
const textUnverified = text(followups.at(-1))
ok(
  '分词契约未核验时不注入',
  followups.length === beforeUnverified + 1 && textUnverified === '这个 大肥鱼 是谁',
  textUnverified,
)

// ②g 第 6 轮裁定：契约绑在声明时的 provider/model 上——同一条 byte-bpe 声明，
// 实际执行的模型换掉之后就不再认它（不许旧 Agent 的声明被新模型静默继承）。
const bridgeSwitched = makeBridge(
  store,
  true,
  budgetStore,
  'byte-bpe',
  { provider: 'probe', model: 'probe' },
  'probe-b',
)
bridgeSwitched.start()
await flush()
Socket.all.at(-1)!.emit('open')
await flush()
const beforeSwitched = followups.length
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
const textSwitched = text(followups.at(-1))
ok(
  '换成未声明的模型后不再注入',
  followups.length === beforeSwitched + 1 && textSwitched === '这个 大肥鱼 是谁',
  textSwitched,
)

// ②h 第 7 轮裁定 3c：配置已切到 B 并只为 B 声明了 byte-bpe，但旧 Agent 仍在用 A 跑 →
// 注入必须按「本轮真正执行的模型」判，读到的 A 与声明的 B 不同 → 逐字等于原话。
const bridgeStaleAgent = makeBridge(
  store,
  true,
  budgetStore,
  'byte-bpe',
  { provider: 'probe', model: 'probe-b' },
  'probe-b',
  'probe',
)
bridgeStaleAgent.start()
await flush()
Socket.all.at(-1)!.emit('open')
await flush()
const beforeStale = followups.length
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
const textStale = text(followups.at(-1))
ok(
  '旧 Agent 仍在跑未声明的模型时零注入',
  followups.length === beforeStale + 1 && textStale === '这个 大肥鱼 是谁',
  textStale,
)

// ②i 同一份声明，换成真正跑 B 的 Agent → 正常注入（证明上面那条不是「一律不注入」）。
const bridgeNewAgent = makeBridge(
  store,
  true,
  budgetStore,
  'byte-bpe',
  { provider: 'probe', model: 'probe-b' },
  'probe-b',
  'probe-b',
)
bridgeNewAgent.start()
await flush()
Socket.all.at(-1)!.emit('open')
await flush()
const beforeNewAgent = followups.length
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
const textNewAgent = text(followups.at(-1))
ok(
  '换成真正跑已声明模型的 Agent 后恢复注入',
  followups.length === beforeNewAgent + 1 && textNewAgent.includes('对象A的释义标记'),
  textNewAgent,
)

// ②j 第 17 轮隔离宿主实测补正：真实宿主的 Agent 只有 `options`（AgentOptions），
// 没有 `model.current()`。只读后者会在生产上永远读不到路由 → 分词契约永远核验不过 → 零注入。
{
  const bridgeRealShape = makeBridge(
    store,
    true,
    budgetStore,
    'byte-bpe',
    { provider: 'probe', model: 'probe' },
    'probe',
    'probe',
    'options',
  )
  bridgeRealShape.start()
  await flush()
  Socket.all.at(-1)!.emit('open')
  await flush()
  const beforeRealShape = followups.length
  Socket.all.at(-1)!.message(inbound('10001'))
  await flush()
  const textRealShape = text(followups.at(-1))
  ok(
    '真实 Agent 形状（只有 options）也能核出路由并注入',
    followups.length === beforeRealShape + 1 && textRealShape.includes('对象A的释义标记'),
    textRealShape,
  )
  bridgeRealShape.stop()
}

// ③ 没挂词库：原样
const bridgeNone = makeBridge(null)
bridgeNone.start()
await flush()
Socket.all.at(-1)!.emit('open')
await flush()
const before = followups.length
Socket.all.at(-1)!.message(inbound('10001'))
await flush()
const textNone = text(followups.at(-1))
ok('没有词库时不注入', followups.length === before + 1 && textNone === '这个 大肥鱼 是谁', { textNone })

// ④ 另一个账号（换成 20002 登录）：同一对象键也读不到 99999 的词条。
// 这一轮同样给出剩余额度，否则「不注入」会是额度缺失造成的，验不到账号隔离。
budgetStore.record({ sessionId: 'qq-private-20002-20002', chars: 600, tokens: 600 })
const bridgeOther = makeBridge(store, true, budgetStore)
bridgeOther.start()
await flush()
const otherSocket = Socket.all.at(-1)!
otherSocket.emit('open')
await flush()
otherSocket.message({ ...inbound('20002'), self_id: '20002' })
await flush()
const textOther = text(followups.at(-1))
ok('换账号后同一对象键不注入', !textOther.includes('对象A的释义标记') && !textOther.includes('对象B的释义标记'), textOther)

bridgeA.stop()
bridgeNone.stop()
bridgeUnknown.stop()
bridgeTight.stop()
bridgeUnverified.stop()
bridgeSwitched.stop()
bridgeOther.stop()
store.close?.()
try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  // 清理失败不影响结论
}

console.log(`\nqq-slang-inject: ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

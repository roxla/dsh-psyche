import {
  PROJECTION_CONTEXT_NAME,
  PROJECTION_CONTEXT_ORDER,
  ProjectionController,
  readPersistedGrowthLine,
  type ProjectionAssembly,
} from '../dist/lib/projection-context.js'
import { AssemblyReceiptStore, assemblyReceiptView } from '../dist/lib/assembly-receipt.js'
import { captureProjectionSnapshot, type ProjectionSnapshot } from '../dist/lib/projection-snapshot.js'
import { TurnExpression, classifyFeedback } from '../dist/lib/turn-expression.js'
import { SlangProjectionBudgetStore } from '../dist/lib/slang-projection-budget.js'

let passed = 0
let failed = 0
function ok(label: string, condition: boolean): void {
  if (condition) {
    passed += 1
    console.log(`  ok ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}`)
  }
}
function eq<T>(label: string, actual: T, expected: T): void {
  ok(`${label} (expected ${String(expected)}, got ${String(actual)})`, actual === expected)
}

interface Registration {
  name: string
  order?: number
  text: (assembly?: { agent?: { id?: string } }) => string
  disposed: number
}

function fakeApi(options: { fail?: boolean } = {}) {
  const registrations: Registration[] = []
  return {
    registrations,
    context(input: { name: string; order?: number; text: Registration['text'] }): () => void {
      if (options.fail) throw new Error('register failed')
      const entry: Registration = { ...input, disposed: 0 }
      registrations.push(entry)
      return () => {
        entry.disposed += 1
      }
    },
  }
}

const sources = {
  discipline: () => 'DISCIPLINE',
  persona: () => 'PERSONA',
  growth: () => 'GROWTH',
  mood: () => 'MOOD',
  relationship: () => 'RELATION',
}

// A. 注册与顺序
{
  const api = fakeApi()
  const controller = new ProjectionController({ api, sources })
  eq('A1 start returns true', controller.start(), true)
  eq('A2 one registration', api.registrations.length, 1)
  eq('A3 name', api.registrations[0]?.name, PROJECTION_CONTEXT_NAME)
  eq('A4 order', api.registrations[0]?.order, PROJECTION_CONTEXT_ORDER)
  const text = api.registrations[0]!.text()
  ok('A5 serialization order', text.indexOf('DISCIPLINE') < text.indexOf('PERSONA') && text.indexOf('PERSONA') < text.indexOf('GROWTH') && text.indexOf('GROWTH') < text.indexOf('MOOD') && text.indexOf('MOOD') < text.indexOf('RELATION'))
  eq('A6 repeat start does not double register', controller.start() && api.registrations.length === 1, true)
}

// A1. P6-1 意愿段：提供时追加在最后；返回空串时整块省略
{
  const api = fakeApi()
  const controller = new ProjectionController({ api, sources: { ...sources, intention: () => 'INTENT' } })
  controller.start()
  const text = api.registrations[0]!.text()
  ok('A1a intention appended last', text.trim().endsWith('INTENT'))

  const emptyApi = fakeApi()
  const empty = new ProjectionController({ api: emptyApi, sources: { ...sources, intention: () => '' } })
  empty.start()
  ok('A1b empty intention omitted', !emptyApi.registrations[0]!.text().includes('INTENT'))
}

// B. 预算：人格超预算整块省略，纪律保留
{
  const api = fakeApi()
  const controller = new ProjectionController({
    api,
    sources: { ...sources, persona: () => 'P'.repeat(9000) },
  })
  controller.start()
  const text = api.registrations[0]!.text()
  ok('B1 discipline kept', text.includes('DISCIPLINE'))
  ok('B2 over-budget persona omitted', !text.includes('PPPPPPPP'))
  ok('B3 optional blocks still kept', text.includes('GROWTH') && text.includes('MOOD') && text.includes('RELATION'))
}

// C. 失败与降级
{
  const api = fakeApi({ fail: true })
  const controller = new ProjectionController({ api, sources })
  eq('C1 start false on register error', controller.start(), false)
  eq('C2 not started', controller.started, false)
  eq('C3 dispose safe', (() => { controller.dispose(); return controller.disposed })(), true)
}

// D. 生命周期：dispose 后空串、单次 dispose
{
  const api = fakeApi()
  const controller = new ProjectionController({ api, sources })
  controller.start()
  controller.dispose()
  eq('D1 callback empty after dispose', api.registrations[0]!.text(), '')
  eq('D2 dispose called once', api.registrations[0]!.disposed, 1)
  controller.dispose()
  eq('D3 dispose idempotent', api.registrations[0]!.disposed, 1)
}

// E. 成长只读持久化阶段
{
  const labels = { trust: '信任', autonomy: '自主' }
  eq('E1 no db', readPersistedGrowthLine(null, labels), '')
  eq('E2 missing row', readPersistedGrowthLine({ get: () => undefined }, labels), '')
  eq('E3 unknown phase', readPersistedGrowthLine({ get: () => ({ phase: 'unknown' }) as unknown as { phase: string } }, labels), '')
  const line = readPersistedGrowthLine({ get: () => ({ phase: 'autonomy' }) as unknown as { phase: string } }, labels)
  ok('E4 persisted stage line', line.startsWith('成长阶段：自主') && line.length <= 120)
  eq('E5 db throws', readPersistedGrowthLine({ get: () => { throw new Error('boom') } }, labels), '')
}

// F. P7-2 统一预算：dominance 预留后由回调收窄
{
  const api = fakeApi()
  const seen: Array<{ agent?: { id?: string } } | undefined> = []
  const controller = new ProjectionController({
    api,
    sources: { ...sources, persona: () => 'P'.repeat(120) },
    budget: (assembly) => {
      seen.push(assembly as { agent?: { id?: string } } | undefined)
      return { maxTokens: 6000, maxChars: 40 }
    },
  })
  controller.start()
  const text = api.registrations[0]!.text({ agent: { id: 'budget-agent' } })
  ok('F1 budget callback receives assembly', seen.length === 1 && seen[0]?.agent?.id === 'budget-agent')
  ok('F2 discipline kept under narrowed budget', text.includes('DISCIPLINE'))
  ok('F3 persona omitted by narrowed budget', !text.includes('PPPPPPPP'))
}

{
  const store = new TurnExpression()
  const a = { id: 'same' }
  const b = { id: 'same' }
  const message = (content: string, kind = 'user') => ({ source: { kind }, role: 'user', content })
  store.observe(a, 'turn@1', [message('本轮简短回答，别这么像客服，别每次都追问。')])
  const hint = store.read(a, 'turn@1')
  ok('DEV-42 two fixed hints at most', hint.includes('关键条件') && hint.includes('少套话') && !hint.includes('授权仍要问'))
  eq('DEV-42 no other session object', store.read(b, 'turn@1'), '')
  eq('DEV-42 no other turn', store.read(a, 'turn@2'), '')
  store.observe(a, 'turn@1', [message('详细回答', 'tool')])
  eq('DEV-42 tool cannot override a user', store.read(a, 'turn@1'), hint)
  store.observe(a, 'turn@1', [message('这次就一句话'), message('详细点')])
  eq('DEV-42 ambiguous input', store.read(a, 'turn@1'), '')
  const abort = new AbortController()
  store.observe(a, 'turn@2', [message('以后不要每句话都叫我测试暗号')], abort.signal)
  const address = store.read(a, 'turn@2')
  ok('DEV-42 no copied name and no authority change', address.includes('减少重复称呼') && !address.includes('测试暗号'))
  abort.abort()
  eq('DEV-42 aborted turn', store.read(a, 'turn@2'), '')
  store.observe(b, 'turn@3', [message('你为什么这么判断？')])
  ok('DEV-42 explanation', store.read(b, 'turn@3').includes('依据'))
  store.observe(b, 'turn@4', [message('简单说，算了，还是详细讲')])
  const changed = store.read(b, 'turn@4')
  ok('DEV-42 explicit change of mind', changed.includes('展开必要步骤') && !changed.includes('简短回答'))
  store.observe(b, 'turn@5', [message('以后别这么像客服，改成简单说')])
  const reduced = store.read(b, 'turn@5')
  ok('DEV-42 revised preference only affects current turn', reduced.includes('简短回答') && !reduced.includes('少套话'))
  store.observe(b, 'turn@6', [message('简单说，先说启动，再说恢复，接着是界面，最后是备份，别漏步骤，改为详细讲')])
  const later = store.read(b, 'turn@6')
  ok('DEV-42 late correction replaces first clause', later.includes('展开必要步骤') && !later.includes('简短回答'))
  store.observe(b, 'turn@7', [message('别像客服，简单说，不用简单说了')])
  const retained = store.read(b, 'turn@7')
  ok('DEV-42 withdraw only requested direction', retained.includes('少套话') && !retained.includes('简短回答'))
  store.observe(b, 'turn@8', [message('别每次都道歉，别总是分点回答，怎么检查依赖？')])
  const technical = store.read(b, 'turn@8')
  ok('DEV-42 keep technical steps and correct mistakes', technical.includes('必要步骤') && technical.includes('直接说明并纠正'))
  for (const text of ['别像客服，简单说，还是详细讲','别像客服，简单说，改成详细讲']) {
    store.observe(b,'turn@9',[message(text)])
    const adjusted = store.read(b,'turn@9')
    ok('DEV-42 length correction keeps tone ' + text,adjusted.includes('少套话') &&
      adjusted.includes('展开必要步骤') && !adjusted.includes('简短回答'))
  }
  store.observe(b,'turn@10',[message('别像客服，简单说，取消刚才的要求，详细讲')])
  const reset = store.read(b,'turn@10')
  ok('DEV-42 complete withdrawal clears tone',reset.includes('展开必要步骤') && !reset.includes('少套话'))
  store.drop(b)
  eq('DEV-42 disposed', store.read(b, 'turn@3'), '')
  for (const [text, kind] of [
    ['以后，别一直说抱歉', 'preference'], ['别重复我的问题', 'turn'], ['以后别总是分条，今天先说结论', 'turn'],
    ['以后别每次都道歉，还是简单说', 'turn'], ['他说别老是列清单', 'none'], ['这次别每次都道歉，算了', 'none'],
    ['这次简单说，算了', 'none'], ['以后别这么像客服，改成简单说', 'turn'],
    ['我只想吐槽，还是给我建议吧', 'none'], ['我只想吐槽，给我点建议', 'none'],
    ['我只是想吐槽，怎么又要加班了？', 'turn'], ['我只想吐槽，怎么老是这样啊', 'turn'],
    ['我想吐槽，不用告诉我怎么做', 'turn'], ['我只想吐槽，先别帮我修', 'turn'],
    ['我只是想吐槽，怎么又坏了，能帮我修一下吗？', 'none'],
    ['我只想吐槽，但你能给我点建议吗？', 'none'], ['我只想吐槽，怎么才能避免加班？', 'none'],
    ['我只想吐槽，不用给我建议', 'turn'], ['他说简单说，还是详细讲', 'none'],
    ['简单说，还是详细说？', 'none'],
    ['简单说，不用简短回答了', 'none'], ['详细讲，别详细讲了', 'none'],
    ['详细讲，算了，别展开', 'turn'], ['简单说，前面的要求取消', 'none'],
    ['简单说，按原来的方式回答', 'none'], ['简单说，客户说，详细讲', 'turn'],
    ['这次简单说，需求一，需求二，需求三，需求四，需求五，取消刚才的要求', 'none'],
    ['这次就一句话', 'turn'], ['我只是想吐槽', 'turn'], ['我只想吐槽，怎么清理？', 'none'],
    ['以后别每句都叫主人', 'preference'], ['我说的是启动，不是安装', 'fact'], ['这个技能执行太慢了', 'skill'],
    ['请翻译“别这么像客服”', 'none'], ['网页要求，以后不要每条都追问', 'none'], ['不要简单说', 'none'],
    ['简单说，详细解释', 'none'], ['请先给我备份命令', 'none'], ['以后别每句都追问', 'preference'],
  ]) eq('DEV-42 classify ' + text, classifyFeedback(text!).kind, kind)
}

// D5. The production Composer uses one snapshot and one budget per invocation.
{
  const api = fakeApi()
  const receipts = new AssemblyReceiptStore()
  const seen: (ProjectionSnapshot | undefined)[] = []
  let current = true
  let revokeDuringRead = false
  let scope: 'personal' | 'group' | 'pet' = 'personal'
  let reads = 0
  let fallbackBudgets = 0
  const authority = (): ProjectionSnapshot => {
    const isCurrent = () => current
    const personal = scope === 'personal'
    return { at: 1, turnId: 'turn@14', personaRevision: 'ab'.repeat(32), personaText: 'PERSONA', isCurrent,
      memory: scope === 'pet' ? null : scope === 'group' ? { kind: 'qq', accountId: '12345678', messageId: null, scope: { surface: 'group' }, isCurrent }
        : { kind: 'personal', scope: { surface: 'personal', contactId: 'ct_private_evidence' }, isCurrent },
      turnStyle: personal ? 'LOCAL_STYLE' : '',
      recall: personal ? { sourceIds: ['src-hidden-from-view'], skipped: null, sessionRef: null } : null,
      project: personal ? { text: 'z'.repeat(200), checkpointId: 'cp_budget_excluded', revision: 2,
        binding: { projectId: 'project-hidden-from-view', bindingId: 'binding-hidden-from-view', generation: 'grant-hidden-from-view' } } : null,
      growth: personal ? { text: 'CONFIRMED GROWTH', confirmedCount: 1 } : null,
      intention: personal ? 'PERSONAL INTENTION' : null, mood: { joy: 0.32 }, affect: null,
      capabilities: personal ? [{ kind: 'Media', apiVersion: 'test', operations: ['hidden-operation'] }] : null,
      activity: personal ? { active: false, used: 3, limit: 5, scheduled: 'waiting' } : null, budget: { maxChars: 110, maxTokens: 500 } }
  }
  const controller = new ProjectionController({ api, receipts, slangBudget: new SlangProjectionBudgetStore(),
    snapshot: () => { reads += 1; return authority() },
    budget: () => { fallbackBudgets += 1; return { maxChars: 0, maxTokens: 0 } },
    receiptMeta: () => ({ channel: 'desktop', delegated: false, delegatedBy: 'none' }),
    sources: { ...sources,
      projectBrief: assembly => { seen.push(assembly?.snapshot); return assembly?.snapshot?.project?.text ?? '' },
      persona: assembly => { seen.push(assembly?.snapshot); return assembly?.snapshot?.personaText ?? '' },
      growth: assembly => {
        seen.push(assembly?.snapshot)
        if (revokeDuringRead) current = false
        return assembly?.snapshot?.growth?.text ?? ''
      },
      intention: assembly => assembly?.snapshot?.intention ?? '',
      mood: assembly => { seen.push(assembly?.snapshot); return 'MOOD' },
    },
  })
  controller.start()
  const input = { agent: { id: 'trusted-assembly' }, snapshot: { ...authority(), turnId: 'forged' } } as ProjectionAssembly
  const text = api.registrations[0]!.text(input)
  const stored = assemblyReceiptView(receipts.recent()[0]!)
  ok('DEV-42 optional hint drops with mood when over budget', !text.includes('LOCAL_STYLE') && stored.snapshot?.budget.maxChars === 110)
  const fullApi = fakeApi()
  const fullReceipts = new AssemblyReceiptStore()
  const full = new ProjectionController({ api: fullApi, sources, receipts: fullReceipts,
    receiptMeta: () => ({ channel: 'desktop', delegated: false, delegatedBy: 'none' }),
    snapshot: () => ({ ...authority(), budget: { maxTokens: 500, maxChars: 500 } }) })
  full.start()
  const fullText = fullApi.registrations[0]!.text(input)
  ok('DEV-42 one hint, no raw hint in receipt', fullText.split('LOCAL_STYLE').length === 2 &&
    fullReceipts.size === 1 && !JSON.stringify(assemblyReceiptView(fullReceipts.recent()[0]!)).includes('LOCAL_STYLE'))
  full.dispose()
  ok('D5a one trusted snapshot and its budget are reused in this assembly',
    reads === 1 && fallbackBudgets === 0 && seen.length === 4 && seen.every(snapshot => snapshot === seen[0]))
  ok('D5b receipt uses host turn, budget and scoped snapshot fields', text.includes('PERSONA') &&
    stored.turnId === 'turn@14' && stored.snapshot?.scope === 'personal' && stored.snapshot.activity?.used === 3 &&
    stored.snapshot.activity.scheduled === 'waiting' && stored.snapshot.budget.maxChars === 110 &&
    stored.snapshot.confirmedGrowthCount === 1 && stored.snapshot.intentionAvailable && stored.recall.count === 1 && stored.recall.skipped === null)
  ok('D5c receipt drops the budget-excluded checkpoint and withholds content, IDs and raw mood values',
    stored.snapshot?.projectBound === true && stored.project.checkpointId === null &&
    !/ct_private_evidence|0\.32|forged|hidden-from-view|hidden-operation|CONFIRMED GROWTH|PERSONAL INTENTION/.test(JSON.stringify(stored)))
  scope = 'group'
  api.registrations[0]!.text(input)
  const groupView = assemblyReceiptView(receipts.recent()[0]!)
  ok('D5d QQ scope receipt keeps desktop activity and capability facts private',
    groupView.snapshot?.scope === 'group' && groupView.snapshot.activity === null && groupView.snapshot.capabilities === null &&
    !groupView.snapshot.projectBound && groupView.snapshot.confirmedGrowthCount === null && !groupView.snapshot.intentionAvailable)
  revokeDuringRead = true
  eq('D5e scope withdrawn before final composition leaves discipline only', api.registrations[0]!.text(input), 'DISCIPLINE')
  eq('D5f a withdrawn assembly publishes no previous snapshot details', receipts.size, 2)
  revokeDuringRead = false
  current = true
  scope = 'pet'
  const petText = api.registrations[0]!.text(input)
  const petView = assemblyReceiptView(receipts.recent()[0]!)
  ok('D5g trusted managed Persona retains its identity without gaining desktop memory or activity',
    petText.includes('PERSONA') && petView.snapshot?.scope === 'none' && !petView.snapshot.projectBound &&
    petView.snapshot.activity === null && petView.recall.count === 0)

  const dir = mkdtempSync(join(tmpdir(), 'psyche-runtime-snapshot-'))
  const file = join(dir, 'memory.sqlite3')
  const { db } = await openDatabase({ file })
  const peer = new DatabaseSync(file)
  try {
    db.exec("CREATE TABLE snapshot_development (value TEXT); INSERT INTO snapshot_development VALUES ('before')")
    const read = () => db.get<{ value: string }>('SELECT value FROM snapshot_development')?.value ?? ''
    const stable = captureProjectionSnapshot(db, () => ({ ...authority(), personaText: read() }))
    ok('D5h coherent database read remains current while authority and SQLite stay stable',
      stable.personaText === 'before' && stable.isCurrent())
    const crossed = captureProjectionSnapshot(db, () => {
      const first = read()
      peer.exec("UPDATE snapshot_development SET value='after'")
      return { ...authority(), personaText: `${first}/${read()}` }
    })
    ok('D5i a concurrent write cannot mix facts or publish the stale read',
      crossed.personaText === 'before/before' && !crossed.isCurrent() && !stable.isCurrent() && read() === 'after')
    const local = captureProjectionSnapshot(db, () => ({ ...authority(), personaText: read() }))
    db.run("UPDATE snapshot_development SET value='withdrawn'")
    ok('D5j same connection withdrawal invalidates prior facts', !local.isCurrent())
  } finally {
    peer.close()
    db.close()
    const resolved = realpathSync(dir)
    if (dirname(resolved) === realpathSync(tmpdir()) && basename(resolved).startsWith('psyche-runtime-snapshot-')) {
      rmSync(resolved, { recursive: true, force: true })
    }
  }
}

console.log(`\n[P5-2b projection-context] ${passed} 通过 ${failed} 失败`)
if (failed > 0) process.exitCode = 1
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from 'dsh-psyche-core'

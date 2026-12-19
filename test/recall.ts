// P2-Recall R3：统一召回内核（REC-01~12）。
//
// 验收口径（用户 m18536 冻结）：
// - 主动 Recall 与自动注入共用 searchFts 的候选与排序；
// - head → state → disclosure → Scope → Subject → LIMIT（全部在 SQL 里）；
// - challenged 带争议说明；Event 不收原文；支持证据数按 D5-B 口径；
// - 两个易漏用例：受限高相关候选超过公开时仍补满 TopK；Scope 不匹配的高分候选不挤掉合法记忆。
//
// 跑法：node test/recall.ts（需要先 npm run build）
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, migrate } from '../dist/lib/adapter.js'
import { Core } from '../dist/lib/store.js'
import { searchFts } from '../dist/lib/fts.js'
import { recallMemory } from '../dist/lib/recall.js'
import { resolveDiaryDate } from '../packages/core/dist/diary-store.js'
import { archiveArtifact } from '../packages/core/dist/memory-hygiene.js'
import { requestExternalSourceDeletion } from '../packages/core/dist/external-source.js'

let passed = 0
let failed = 0

function ok(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
  }
}

function eq(label: string, actual: unknown, expected: unknown): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(label, same, same ? undefined : { actual, expected })
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-recall-'))
const log = { info() {}, debug() {}, warn() {}, error() {} }
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: log })
const db = opened.db
migrate(db, log)
const core = new Core({ db, config: {
  recallAliases: [['Nebula Cache', '星云缓存'], ['重名快照', '皓月任务'], ['重名快照', '云谷任务']],
  recallScopedAliases: [
    { surface: 'personal', targetId: 'ct_alice', terms: ['专属代号', '皓月计划'] },
    { surface: 'personal', targetId: 'ct_bob', terms: ['专属代号', '云谷计划'] },
  ],
}, logger: log, dataDir: dir })

console.log('\n[P2-Recall R3] 统一召回内核')

let sourceSeq = 0

async function source(text: string, sessionRef?: string): Promise<string> {
  sourceSeq += 1
  const captured = await core.capture({
    platform: 'dsh',
    channel: 'desktop',
    sessionRef: sessionRef ?? `recall-s${sourceSeq}`,
    origin: 'user',
    kind: 'message',
    text,
  })
  return captured.sourceId
}

async function fact(
  text: string,
  options: { subjectRefs?: string[]; disclosure?: 'public' | 'restricted' | 'secret'; kind?: 'fact' | 'belief';
    temporal?: { validFrom: string; validTo?: string } } = {},
): Promise<string> {
  // 两条不同会话来源 → 两条独立证据（活动窗口不同），才能升格成 fact。
  const a = await source(text)
  const b = await source(`${text}（补充确认）`)
  const remembered = await core.remember({
    text,
    kind: options.kind ?? 'fact',
    statement: text,
    sourceIds: [a, b],
    disclosure: options.disclosure ?? 'public',
    ...(options.temporal ? { temporal: options.temporal } : {}),
    ...(options.subjectRefs === undefined ? {} : { subjectRefs: options.subjectRefs }),
  })
  if (!remembered.artifactId) throw new Error(`未升格：${JSON.stringify(remembered)}`)
  return remembered.artifactId
}

// ── 1. 基础：文本召回等价于 searchFts（同 query 同 scope）────────────────
const aliceFact = await fact('周末去城西看展', { subjectRefs: ['ct_alice'] })
const bobFact = await fact('周末去城东爬山', { subjectRefs: ['ct_bob'] })
const globalFact = await fact('周末的雨下得很大', { subjectRefs: ['topic_weather'] })
// R3.1：真正「无 Evidence」的结论才是 global；有来源但属于个人域的结论需要可信身份。
const noEvidenceFact = await fact('周末没有来源的全局结论')
db.run('DELETE FROM artifact_evidence WHERE artifact_id = ?', [noEvidenceFact])

const engine = recallMemory(db, { text: '周末' }, { contactId: 'ct_alice', surface: 'personal' })
const direct = searchFts(db, '周末', { scope: { contactId: 'ct_alice', surface: 'personal' }, limit: 24 })
eq('候选顺序与 searchFts 一致', engine.items.map((item) => item.artifactId), direct.map((row) => row.artifactId))
ok('全局记忆可召回', engine.items.some((item) => item.artifactId === globalFact))
ok('Alice 私有记忆可召回', engine.items.some((item) => item.artifactId === aliceFact))
ok('Bob 私有记忆不串到 Alice', !engine.items.some((item) => item.artifactId === bobFact))

// ── 2. 无绑定：只给无 Evidence 的 global（个人域来源不降级成全局）──────────
const anonymous = recallMemory(db, { text: '周末' }, {})
ok('无绑定只召回无 Evidence 的全局结论', anonymous.items.every((item) => item.artifactId === noEvidenceFact))
ok('无绑定不召回 Alice 私有', !anonymous.items.some((item) => item.artifactId === aliceFact))
ok('无绑定不召回个人域来源的结论', !anonymous.items.some((item) => item.artifactId === globalFact))

// ── 3. Subject 精确匹配（不是子串）──────────────────────────────────────
await fact('关于 ct_a 的精确记忆', { subjectRefs: ['ct_a'] })
await fact('关于 ct_aa 的精确记忆', { subjectRefs: ['ct_aa'] })
const ctA = recallMemory(db, { subject: 'ct_a' }, { contactId: 'ct_a', surface: 'personal' })
eq('subject 精确只命中 ct_a', ctA.items.map((item) => item.statement), ['关于 ct_a 的精确记忆'])
const ctAA = recallMemory(db, { subject: 'ct_aa' }, { contactId: 'ct_aa', surface: 'personal' })
eq('subject 精确只命中 ct_aa', ctAA.items.map((item) => item.statement), ['关于 ct_aa 的精确记忆'])

// ── 4. 状态：superseded / draft 不进；challenged 进且带争议说明 ─────────
const revised = await fact('原本说喜欢咖啡')
const newSource = await source('后来改口说更喜欢茶')
await core.revise({
  artifactId: revised,
  statement: '后来改口说更喜欢茶',
  sourceIds: [newSource],
  refs: [revised],
})
const reviewer = await source('给 belief 一个争议标记')
const belief = await fact('半夜容易 emo', { kind: 'belief' })
await core.review({ artifactId: belief, verdict: 'challenged', sourceIds: [reviewer] })

const stateEngine = recallMemory(db, { text: '喜欢' }, { contactId: 'ct_alice', surface: 'personal' })
ok('revise 后只返回新 head', stateEngine.items.some((item) => item.statement.includes('更喜欢茶')))
ok('旧 revision 不返回', !stateEngine.items.some((item) => item.statement === '原本说喜欢咖啡'))
const challengedItem = recallMemory(db, { text: 'emo' }, { contactId: 'ct_alice', surface: 'personal' }).items.find((item) => item.artifactId === belief)
ok('challenged 可召回', challengedItem !== undefined)
ok('challenged 带 statusNote', typeof challengedItem?.statusNote === 'string' && challengedItem.statusNote.length > 0)

// ── 5. 披露：restricted / secret 不进（即使文本完全命中）───────────────
await fact('秘密计划去冰岛', { disclosure: 'restricted' })
await fact('绝密计划去月球', { disclosure: 'secret' })
const disclosureEngine = recallMemory(db, { text: '计划' }, { contactId: 'ct_alice', surface: 'personal' })
ok('restricted 不召回', !disclosureEngine.items.some((item) => item.statement.includes('冰岛')))
ok('secret 不召回', !disclosureEngine.items.some((item) => item.statement.includes('月球')))

// ── 6. Event 不算原文：只有 type/at，没有 eventId / text ────────────────
const withEvent = await fact('被一条事件触发的结论')
const linkedAt = '2099-11-13T03:00:00.000Z'
// 直接给结论挂一条触发事件（capture 只写 Source，不写 Event；这里手工插一条验证输出形状）
db.run(
  `INSERT INTO events (event_id, persona_id, kind, type, at, text, confidence, created_at)
   VALUES (?, 'main', 'interaction', 'conversation', ?, ?, 'medium', ?)`,
  ['evt_recall_1', linkedAt, '触发事件的原话', new Date().toISOString()],
)
db.run(
  `INSERT INTO artifact_trigger_events (artifact_id, revision, event_id) VALUES (?, 1, ?)`,
  [withEvent, 'evt_recall_1'],
)
const linkedSource = await source('可见事件的证据')
db.run(`INSERT INTO event_sources(event_id, source_id) VALUES (?,?)`, ['evt_recall_1', linkedSource])
const eventEngine = recallMemory(db, { text: '被一条事件触发' }, { contactId: 'ct_alice', surface: 'personal' })
const eventItem = eventEngine.items.find((item) => item.artifactId === withEvent)
ok('关联事件摘要存在', eventItem?.relatedEvents.some(event => event.at === linkedAt) === true)
const eventShape = JSON.stringify(eventItem?.relatedEvents ?? [])
ok('关联事件只有 type/at', !eventShape.includes('evt_recall_1') && !eventShape.includes('触发事件的原话'))
ok('关联事件带 type', eventItem?.relatedEvents[0]?.type === 'conversation')
ok('无可信表面的关联事件时间不对外披露',
  recallMemory(db, { text: '被一条事件触发' }).items.every(item => item.relatedEvents.every(event => event.at !== linkedAt)))
await core.revise({ artifactId: withEvent, statement: '被一条事件触发的结论已修订',
  refs: [withEvent], sourceIds: [await source('修订后的证据，未引用旧事件')], actor: 'human' })
const oldOnlyAt = '2099-11-14T03:00:00.000Z'
db.run(`INSERT INTO events(event_id, persona_id, kind, type, at, text, confidence, created_at)
  VALUES ('evt_recall_old_only','main','interaction','conversation',?, '旧版本独有关联','medium',?)`, [oldOnlyAt, linkedAt])
db.run(`INSERT INTO event_sources(event_id, source_id) VALUES ('evt_recall_old_only',?)`, [linkedSource])
db.run(`INSERT INTO artifact_trigger_events(artifact_id, revision, event_id) VALUES (?,1,'evt_recall_old_only')`, [withEvent])
const revisedEventItem = recallMemory(db, { text: '被一条事件触发' },
  { contactId: 'ct_alice', surface: 'personal' }).items.find(item => item.artifactId === withEvent)
ok('当前版本不会带出旧版本关联的事件',
  revisedEventItem?.revision === 2 && revisedEventItem.relatedEvents.every(event => event.at !== oldOnlyAt), revisedEventItem)
const sharedEventFact = await fact('事件允许独立召回的事实')
const restrictedEventFact = await fact('事件牵涉另一个联系人的记忆', { subjectRefs: ['ct_bob'] })
db.run(`INSERT INTO artifact_trigger_events(artifact_id, revision, event_id) VALUES (?,1,?), (?,1,?)`,
  [sharedEventFact, 'evt_recall_1', restrictedEventFact, 'evt_recall_1'])
ok('关联事件同时涉及其他联系人的记忆时不披露时间',
  (await core.recall({ text: '事件允许独立召回' }, { contactId: 'ct_alice', surface: 'personal' })).results
    .find(item => item.artifactId === sharedEventFact)?.relatedEvents.every(event => event.at !== linkedAt) === true)

// ── 7. 支持证据数：只算 supports、按 independence_key 去重 ──────────────
const evidenceFact = await fact('支持证据口径测试')
const evidenceItem = recallMemory(db, { text: '支持证据口径' }, { contactId: 'ct_alice', surface: 'personal' }).items.find((item) => item.artifactId === evidenceFact)
ok('两条独立来源 → 支持证据 2', evidenceItem?.supportEvidenceCount === 2)

// 同一活动窗口里的两条来源只算一份独立证据（belief 需要 ≥2 个独立活动组，因此不升格）
const sameWindowA = await source('同一活动窗口补充', 'recall-same-window')
const sameWindowB = await source('同一活动窗口再补充', 'recall-same-window')
const dedup = await core.remember({
  text: '去重口径测试',
  kind: 'belief',
  statement: '去重口径测试',
  sourceIds: [sameWindowA, sameWindowB],
  disclosure: 'public',
})
ok('同一活动窗口只算一份独立证据（belief 不升格）', !dedup.artifactId)

// contradicts 不计入支持证据数
const contradictSource = await source('我觉得这条不对')
await core.clash({ targetId: evidenceFact, text: '我觉得这条不对', sourceIds: [contradictSource] })
const afterClash = recallMemory(db, { text: '支持证据口径' }, { contactId: 'ct_alice', surface: 'personal' }).items.find((item) => item.artifactId === evidenceFact)
eq('contradicts 不影响支持证据数', afterClash?.supportEvidenceCount, evidenceItem?.supportEvidenceCount)

// ── 8. LIMIT 前过滤：受限高相关候选不会把公开候选挤出 TopK ─────────────
for (let i = 0; i < 12; i += 1) {
  await fact(`稀有词候选 ${i}`, { disclosure: 'restricted' })
}
await fact('稀有词公开候选甲')
await fact('稀有词公开候选乙')
const limited = recallMemory(db, { text: '稀有词', limit: 2 }, { contactId: 'ct_alice', surface: 'personal' })
eq('过滤后仍补满 TopK', limited.items.length, 2)
ok('TopK 全是公开候选', limited.items.every((item) => item.disclosure === 'public'))

// ── 9. Scope 不匹配的高分候选不挤掉合法记忆 ────────────────────────────
for (let i = 0; i < 8; i += 1) {
  await fact(`挤占词 ${i}`, { subjectRefs: ['ct_bob'] })
}
await fact('挤占词 Alice 的合法记忆', { subjectRefs: ['ct_alice'] })
const scoped = recallMemory(db, { text: '挤占词', limit: 2 }, { contactId: 'ct_alice', surface: 'personal' })
eq('Scope 不匹配不挤占', scoped.items.map((item) => item.statement), ['挤占词 Alice 的合法记忆'])

// ── 10. 无 text 的结构化列表：不是子串兜底 ──────────────────────────────
const listed = recallMemory(db, { kind: 'fact' }, { contactId: 'ct_alice', surface: 'personal' })
ok('无 text 也能按 kind 翻', listed.items.length > 0)
ok('列表仍只给当前 head', listed.items.every((item) => item.revision >= 1))

// Opt-in MMR runs through the same Core entry point and persists the final order in the receipt.
const nearA = await fact('Nebula cache queue latency')
const nearB = await fact('Nebula queue cache latency')
const different = await fact('Nebula disk throughput persistent metrics')
const restricted = await fact('Nebula cache queue', { disclosure: 'restricted' })
const privateFact = await fact('Nebula hidden metrics', { subjectRefs: ['ct_bob'] })
const diversityScope = { contactId: 'ct_alice', surface: 'personal' } as const
const diversityQuery = { text: 'Nebula', limit: 2, ranking: 'diverse' } as const
const baseline = await core.recall({ text: 'Nebula', limit: 2 }, diversityScope)
eq('默认排序保留两条高相关近重复', new Set(baseline.results.map(item => item.artifactId)).has(nearA) &&
  baseline.results.some(item => item.artifactId === nearB), true)
const diverse = await core.recall(diversityQuery, diversityScope)
eq('MMR 保留第一相关项并让出一席', diverse.results.map(item => item.artifactId), [baseline.results[0].artifactId, different])
const receipt = db.get<{ run_id: string }>("SELECT run_id FROM recall_runs WHERE query_mode='recall-mmr'")!
const choices = db.all<{ artifact_id: string; selected: number; reject_reason: string | null }>(
  'SELECT artifact_id, selected, reject_reason FROM recall_candidates WHERE run_id=? ORDER BY raw_rank', [receipt.run_id],
)
ok('MMR 回执不含受限或越域候选', !choices.some(row => row.artifact_id === restricted || row.artifact_id === privateFact))
ok('MMR 回执保留了未选中的排序预算原因', choices.some(row => row.selected === 0 && row.reject_reason === 'mmr-budget'))
eq('MMR 排序可重复', (await core.recall(diversityQuery, diversityScope)).results, diverse.results)
db.run(`INSERT INTO artifact_relations (artifact_id, revision, target_artifact_id, target_revision, relation, created_at)
        VALUES (?, 1, ?, 1, 'contradicts', ?)`, [nearA, nearB, new Date().toISOString()])
const together = await core.recall(diversityQuery, diversityScope)
eq('真实冲突两端一起保留', together.results.map(item => item.artifactId).sort(), [nearA, nearB].sort())
const constrained = await core.recall({ ...diversityQuery, limit: 1 }, diversityScope)
eq('不能同屏时整组跳过', constrained.results.map(item => item.artifactId), [different])
eq('MMR 最终授权失效返回空集合', (await core.recall(diversityQuery, { ...diversityScope, isCurrent: () => false })).results, [])

// C4 reads an actual historical revision by authored validity and by time of recording.
const firstValidity = { validFrom: '2025-01-01T00:00:00Z', validTo: '2025-02-01T00:00:00Z' }
const historyId = await fact('当时选择方案甲', { subjectRefs: ['ct_alice'], temporal: firstValidity })
const recorded = db.get<{ created_at: string }>(
  'SELECT created_at FROM artifact_revisions WHERE artifact_id=? AND revision=1', [historyId],
)!.created_at
await new Promise(resolve => setTimeout(resolve, 5))
const sourceOfChange = await source('修订了方案，改选乙')
await core.revise({ artifactId: historyId, statement: '当前选择方案乙', sourceIds: [sourceOfChange], refs: [historyId],
  temporal: { validFrom: '2025-02-01T00:00:00Z' } })
// The outer quotation may be imported before its target is available.
const citation = await core.capture({ platform: 'dsh', channel: 'desktop', sessionRef: 'old-quote',
  origin: 'user', kind: 'message', text: '引用稍后同步的来源', quotedSourceRefs: ['src_deferred_history'] })
const nestedCitation = await core.capture({ platform: 'dsh', channel: 'desktop', sessionRef: 'indirect-quote',
  origin: 'user', kind: 'message', text: '再引用', quotedSourceRefs: [citation.sourceId] })
const delayedBasis = await core.remember({ kind: 'fact', statement: '引用链完成后才能证明这条结论',
  sourceIds: [nestedCitation.sourceId], disclosure: 'public' })
const delayedId = delayedBasis.artifactId!
const beforeImport = new Date().toISOString()
await new Promise(resolve => setTimeout(resolve, 5))
const importedAt = new Date().toISOString()
db.run(`INSERT INTO sources (source_id,persona_id,platform,channel,session_ref,origin,kind,text,captured_at,created_at)
  VALUES ('src_deferred_history','main','dsh','desktop','delayed','user','message','补齐原始资料',?,?)`,
  [recorded, importedAt])
eq('历史证据等待二级引文实际入库',
  (await core.recall({ history: { artifactId: delayedId, knownAt: beforeImport } }, diversityScope)).results, [])
const afterImport = (await core.recall({ history: { artifactId: delayedId, knownAt: importedAt } }, diversityScope)).results[0]
eq('引用链的可知时间取最晚入库点', afterImport?.history?.evidence[0].firstKnownAt, importedAt)
const asKnown = { history: { artifactId: historyId, knownAt: recorded, validAt: '2025-01-01T08:00:00+08:00' } }
const past = await core.recall(asKnown, diversityScope)
const originalEvent = db.get<{ type: string; at: string; recordedAt: string }>(
  'SELECT e.type, e.at, e.created_at AS recordedAt FROM events e JOIN artifact_trigger_events t USING(event_id) WHERE t.artifact_id=? AND t.revision=1',
  [historyId],
)!
eq('历史事件只显示该版写入时关联的类型、发生与记录时间', past.results[0]?.history?.events, [originalEvent])
const firstSupport = past.results[0]?.history?.evidence.find(entry => entry.relation === 'supports')
ok('历史证据按关系和独立来源计数',
  firstSupport?.count === 2 && (Date.parse(firstSupport.firstKnownAt) <= Date.parse(recorded)), firstSupport)
await new Promise(resolve => setTimeout(resolve, 5))
const lateHistorySource = await source('历史界线之后才到账的来源')
db.run(`INSERT INTO artifact_evidence(artifact_id, revision, source_id, relation, independence_key, created_at)
  VALUES (?,1,?,'supports','late-history-source',?)`, [historyId, lateHistorySource, recorded])
const remainingPast = (await core.recall(asKnown, diversityScope)).results[0]
eq('证据链接回填到更早时点也不会计入迟到来源', remainingPast?.history?.evidence, past.results[0]?.history?.evidence)
const unrelatedOldEvent = await core.remember({ kind: 'fact', statement: '更早发生的其他会谈',
  at: '2025-01-01T00:00:00.000Z', sourceIds: [await source('另一场会谈')], disclosure: 'public' })
db.run('INSERT INTO artifact_trigger_events(artifact_id, revision, event_id) VALUES (?,1,?)', [historyId, unrelatedOldEvent.eventId])
eq('很早发生而迟到关联的事件不计入旧版本历史',
  (await core.recall(asKnown, diversityScope)).results[0]?.history?.events, past.results[0]?.history?.events)
eq('历史时间返回当时已知版本及真实记录时间', past.results.map(item => [item.revision, item.statement, item.history?.recordedAt]),
  [[1, '当时选择方案甲', recorded]])
const atTime = await core.recall({ history: { browse: true, knownAt: recorded }, limit: 20 }, diversityScope)
ok('省略记忆 ID 时可浏览当时可见的历史认知', atTime.results.some(item =>
  item.artifactId === historyId && item.revision === 1 && item.statement === '当时选择方案甲'), atTime.results.map(item => item.artifactId))
eq('历史浏览按时点选择旧版本而不显示后来修订', atTime.results.find(item => item.artifactId === historyId)?.revision, 1)
eq('历史浏览中的证据汇总按各自记忆隔离',
  atTime.results.find(item => item.artifactId === historyId)?.history?.evidence, past.results[0]?.history?.evidence)
eq('历史浏览沿用当前联系人 Scope',
  (await core.recall({ history: { browse: true, knownAt: recorded }, limit: 20 }, { ...diversityScope, contactId: 'ct_bob' }))
    .results.some(item => item.artifactId === historyId), false)
eq('历史浏览按记录时间选择第一条',
  (await core.recall({ history: { browse: true, knownAt: recorded }, limit: 1 }, diversityScope)).results, atTime.results.slice(0, 1))
eq('历史浏览在上限之前过滤缺少有效区间的结论',
  (await core.recall({ history: { browse: true, knownAt: recorded, validAt: firstValidity.validFrom }, limit: 1 },
    diversityScope)).results, past.results)
eq('两个时间分别取值，月底有效范围不包含结束点', (await core.recall({ history: { ...asKnown.history,
  validAt: firstValidity.validTo } }, diversityScope)).results, [])
eq('更新后的版本从真实有效起点生效', (await core.recall({ history: { artifactId: historyId,
  validAt: '2025-02-01T00:00:00Z' } }, diversityScope)).results.map(item => item.revision), [2])
eq('最新认知的有效区间不符时不会回退旧结论', (await core.recall({ history: { artifactId: historyId,
  validAt: '2025-01-15T00:00:00Z' } }, diversityScope)).results, [])
eq('历史内容缺显式生效时间时不猜测', (await core.recall({ history: { artifactId: nearA,
  validAt: new Date().toISOString() } }, diversityScope)).results, [])
eq('仅有观察时间的记录仍可按当时已知查询，观察时间不作为事实生效时间',
  (await core.recall({ history: { artifactId: nearA, knownAt: new Date().toISOString() } }, diversityScope)).results[0]?.history?.validFrom, null)
eq('越域或无可信表面时不能读历史', [
  (await core.recall(asKnown, { surface: 'personal', contactId: 'ct_bob' })).abstained,
  (await core.recall(asKnown, {})).abstained,
], [true, true])
eq('真实记录前已发生的事实不会变成当时已知', (await core.recall({ history: { ...asKnown.history,
  knownAt: '2025-01-28T00:00:00Z' } }, diversityScope)).results, [])
let authorizedHistoryReads = 0
eq('晚到旧版本会在读取完成后复核授权', (await core.recall(asKnown, { ...diversityScope,
  isCurrent: () => ++authorizedHistoryReads <= 2 })).results, [])
const deniedHistory = db.get<{ run_id: string; matched_count: number }>(
  "SELECT run_id, matched_count FROM recall_runs WHERE query_mode='recall-time' ORDER BY rowid DESC LIMIT 1",
)!
eq('历史授权失效时回执不留下候选 ID', [deniedHistory.matched_count,
  db.get<{ total: number }>('SELECT count(*) AS total FROM recall_candidates WHERE run_id=?', [deniedHistory.run_id])?.total], [0, 0])
eq('授权范围内的既有 Fetch 仍可读合法历史版本', (await core.fetch(`${historyId}@1`, 500, diversityScope)).items[0].type, 'artifact')
await core.forget({ artifactId: historyId })
eq('遗忘后仍无法使用已知时点获取旧内容', (await core.recall(asKnown, diversityScope)).results, [])
eq('遗忘后按 ID 和版本号读取旧正文也失败关闭', (await core.fetch(`${historyId}@1`, 500, diversityScope)).items[0].type, 'missing')
let invalidHistory = false
try { await core.recall({ history: { ...asKnown.history, knownAt: '2025-02-30T09:00:00Z' } }, diversityScope) }
catch (error) { invalidHistory = (error as { code?: string }).code === 'E_VALIDATION' }
ok('无效日历时点明确拒绝', invalidHistory)

const englishAlias = await fact('Nebula Cache keepalive settings')
const chineseAlias = await fact('星云缓存有效时间为十五分钟')
const foreignAlias = await fact('星云缓存第三方候选', { subjectRefs: ['ct_bob'] })
const privateAlias = await fact('Nebula Cache restricted value', { disclosure: 'restricted' })
const expansion = { text: 'Ｎｅｂｕｌａ　Ｃａｃｈｅ', matching: 'expanded' } as const
const aliasResults = (await core.recall(expansion, diversityScope)).results.map(item => item.artifactId)
ok('NFKC 和配置的双语别名查到两边', aliasResults.includes(englishAlias) && aliasResults.includes(chineseAlias))
ok('扩展的每个候选仍经授权和披露', !aliasResults.includes(foreignAlias) && !aliasResults.includes(privateAlias))
ok('默认搜索保持原行为', !(await core.recall({ text: '星云缓存' }, diversityScope)).results.some(item => item.artifactId === englishAlias))
for (const [text, chosen] of [
  ['我问的不是星云缓存，是Ｎｅｂｕｌａ　Ｃａｃｈｅ', [nearA, nearB, englishAlias]],
  ['不是Nebula Cache，我问的是星云缓存？', [chineseAlias]],
  ['我想问的不是“Ｎｅｂｕｌａ　Cache”，而是「星云缓存」。', [chineseAlias]],
  ['不是《星云缓存》，我问的是“Ｎｅｂｕｌａ　Ｃａｃｈｅ”', [nearA, nearB, englishAlias]],
] as const) {
  eq('明确区分同组的两个名字时只用指定词 ' + text,
    (await core.recall({ ...expansion, text }, diversityScope)).results.map(item => item.artifactId).sort(), [...chosen].sort())
}
const moon = await fact('皓月任务和皓月计划')
const cloud = await fact('云谷任务和云谷计划')
const scopedQuery = { text: '专属代号', matching: 'expanded' } as const
eq('限定别名只匹配当前联系人', (await core.recall(scopedQuery, diversityScope)).results.map(x => x.artifactId), [moon])
eq('同一名称在不同联系人指向独立实体',
  (await core.recall(scopedQuery, { ...diversityScope, contactId: 'ct_bob' })).results.map(x => x.artifactId), [cloud])
eq('缺少联系人时限定别名失效', (await core.recall(scopedQuery, { surface: 'personal' })).results, [])
eq('同域多义名称不代选实体', (await core.recall({ ...scopedQuery, text: '重名快照' }, diversityScope)).results, [])
for (const text of ['专属代号？', '你还记得专属代号吗？', '专属代号是什么？',
  '你还记得专属代号不？', '专属代号指的是什么？', '专属代号是啥来着？', '专属代号叫啥来着？',
  '我刚才说错了，我想问的是专属代号。', '我问的不是星云缓存，是专属代号', '不是星云缓存，我问的是专属代号？']) {
  const ids = (await core.recall({ ...scopedQuery, text }, diversityScope)).results.map(item => item.artifactId)
  eq('完整问句别名只匹配当前联系人 ' + text, ids, [moon])
}
for (const text of ['重名快照是谁？', '不记得专属代号吗？', '专属代号改成什么？', '之前的专属代号呢？',
  '重名快照指的是什么？', '你还记得专属代号不？别提了', '专属代号；别提这个', '专属代号；我说错了',
  '我说错了，我问的是重名快照', '不是专属代号，我问的是别的', '我说错了，我问的是专属代号；算了',
  '我刚才说错了，我问的是之前的专属代号', '不是项目名称，是专属代号', '专属代号；当时怎么叫的', '专属代号；原来叫什么',
  '专属代号；最初的名字', '专属代号；这个说法已过期', '专属代号；这条已经失效']) {
  const ids = (await core.recall({ ...scopedQuery, text }, diversityScope)).results.map(item => item.artifactId)
  ok('限定问句不剥离或代选 ' + text, !ids.includes(moon) && !ids.includes(cloud))
}
const evidencePhrase = '海棠苑西门的绿色信箱'
const directSource = await source('新地址的取件点在小区门口')
const phraseSource = await source(evidencePhrase)
const pickupFact = await core.remember({ kind: 'fact', statement: '新地址的取件点在小区门口',
  sourceIds: [directSource, phraseSource], disclosure: 'public' })
const phraseQuery = { text: evidencePhrase, limit: 4 }
const phraseResults = (await core.recall(phraseQuery, diversityScope)).results
eq('支持证据整句定位公开结论', phraseResults.map(item => item.artifactId), [pickupFact.artifactId])
ok('召回只给结论，不复述证据内容', !JSON.stringify(phraseResults).includes(evidencePhrase))
eq('证据片段不作整句匹配', (await core.recall({ text: '海棠苑西门' }, diversityScope)).results, [])
eq('证据检索保留种类限制', (await core.recall({ ...phraseQuery, kind: 'belief' }, diversityScope)).results, [])
eq('证据检索保留主体限制', (await core.recall({ ...phraseQuery, subject: 'ct_bob' }, diversityScope)).results, [])
eq('失去当前权限后不通过证据返回', (await core.recall(phraseQuery, { ...diversityScope, isCurrent: () => false })).results, [])
await core.revise({ artifactId: pickupFact.artifactId!, statement: '取件点已迁到商场北门',
  sourceIds: [await source('改在北门取件')], refs: [pickupFact.artifactId!] })
eq('旧修订继承的来源不能作为新结论别名', (await core.recall(phraseQuery, diversityScope)).results, [])
const clauseOne = await fact('Quartz 队列重试规则')
const clauseTwo = await fact('Mantle 日志分片格式')
const clauses = await core.recall({ text: 'Quartz 队列；Mantle 日志', matching: 'expanded', limit: 2 }, diversityScope)
eq('多事项使用同一结果额度覆盖各独立分句', clauses.results.map(item => item.artifactId), [clauseOne, clauseTwo])
const overlap = await fact('Quartz 队列上下限与 Mantle 日志保留期')
const thirdClause = await fact('Copper 图表采用平滑曲线')
const foreignThird = await fact('Saffron 图例使用三角形', { subjectRefs: ['ct_bob'] })
const multi = { text: 'Quartz 队列；Mantle 日志；Copper 图表', matching: 'expanded', limit: 2 } as const
for (const ranking of [undefined, 'diverse'] as const) {
  const result = await core.recall({ ...multi, ranking }, diversityScope)
  eq(`两个位置覆盖三个事项，重复命中只占一位（${ranking ?? '默认'}）`,
    result.results.map(item => item.artifactId), [overlap, thirdClause])
}
const scopedMulti = await core.recall({ ...multi, text: 'Quartz 队列；Copper 图表；Saffron 图例' }, diversityScope)
eq('越域事项无覆盖优先权，可见事项仍填满预算', scopedMulti.results.map(item => item.artifactId).includes(thirdClause), true)
const multiReceipt = db.get<{ run_id: string; eligible_count: number }>(
  "SELECT run_id, eligible_count FROM recall_runs WHERE query_mode='recall-expanded' ORDER BY rowid DESC LIMIT 1",
)!
ok('多事项回执记录有权候选的筛选，排除越域候选',
  multiReceipt.eligible_count > 2 && db.get(
    "SELECT 1 FROM recall_candidates WHERE run_id=? AND reject_reason='coverage-budget'", [multiReceipt.run_id],
  ) !== undefined && db.get(
    "SELECT 1 FROM recall_candidates WHERE run_id=? AND artifact_id=?", [multiReceipt.run_id, foreignThird],
  ) === undefined)
const aliasClause = await core.recall({ ...multi, text: 'Copper 图表；星云缓存' }, diversityScope)
ok('已配置的词面别名与原分句共用覆盖，保留另一个事项',
  aliasClause.results.some(item => item.artifactId === thirdClause) &&
  aliasClause.results.some(item => item.artifactId === englishAlias || item.artifactId === chineseAlias))
eq('含否定时保留整句条件，避免分句或模糊回退造成相反结果',
  (await core.recall({ text: 'Quartz 队列；不要删除', matching: 'expanded' }, diversityScope)).results, [])
eq('排他限定不被分句移除',
  (await core.recall({ text: 'Quartz 队列；只保留中午结果', matching: 'expanded' }, diversityScope)).results, [])
const mixedAliases = await fact('Nebula Cache 与星云缓存并存')
const longAlias = await fact('星云缓存' + '日志'.repeat(988) + 'ＮＥＢＵＬＡ　Cache')
for (const matching of ['expanded', 'adaptive'] as const) {
  const corrected = await core.recall({ matching, text: '不是Nebula Cache，我问的是星云缓存？' }, diversityScope)
  eq('纠偏过滤混合及长事实 ' + matching, corrected.results.map(item => item.artifactId), [chineseAlias])
}
const literalAliases = await core.recall({ text: '星云缓存' }, diversityScope)
ok('字面搜索仍能查到混合与长正文', [mixedAliases, longAlias].every(id => literalAliases.results.some(row => row.artifactId === id)))
const plainTopic = await fact('鹿角车站的末班车已调整')
await fact('鹿角车站和秋林广场之间有接驳车')
await fact('鹿角车站有临时入口', { subjectRefs: ['ct_bob'] })
await fact('鹿角车站的内部通道', { disclosure: 'restricted' })
for (const matching of ['expanded', 'adaptive'] as const) {
  for (const text of ['不是秋林广场，我问的是鹿角车站', '我问的不是「秋林广场」，是“鹿角车站”。']) {
    const corrected = await core.recall({ matching, text }, diversityScope)
    eq('无别名纠偏仅命中允许的单一主题 ' + matching + text, corrected.results.map(row => row.artifactId), [plainTopic])
  }
}
const reordered = await fact('在海港博物馆看了灯塔展')
await fact('海港博物馆介绍另外一场灯塔展', { subjectRefs: ['ct_bob'] })
await fact('海港博物馆里有车展')
eq('肯定问句保留两端线索并允许短语换序',
  (await core.recall({ text: '灯塔展在海港博物馆吗？', matching: 'expanded' }, diversityScope)).results.map(item => item.artifactId),
  [reordered])
eq('换序不会删去否定词',
  (await core.recall({ text: '灯塔展不在海港博物馆吗？', matching: 'expanded' }, diversityScope)).results, [])
eq('换序不会删去排他限定',
  (await core.recall({ text: '灯塔展只在海港博物馆吗？', matching: 'expanded' }, diversityScope)).results, [])
const aliasReceipt = db.get<{ returned_count: number }>(
  "SELECT returned_count FROM recall_runs WHERE query_mode='recall-expanded' AND returned_count=2 AND requested_limit=2",
)
ok('扩展模式使用既有召回回执', aliasReceipt?.returned_count === 2)

const datedId = await fact('桔橙星历发布决定', { temporal: { validFrom: '2025-01-01T00:00:00Z' } })
const datedForeign = await fact('桔橙星历另一方私有设置', { subjectRefs: ['ct_bob'] })
const datedText = '桔橙星历'
const datedRevision = db.get<{ created_at: string }>('SELECT created_at FROM artifact_revisions WHERE artifact_id=? AND revision=1', [datedId])!
const localPeriod = resolveDiaryDate(new Date(datedRevision.created_at), 'Asia/Shanghai')
const nextMorning = new Date(localPeriod.periodEnd + 60_000)
const dated = (text: string, now = nextMorning) =>
  recallMemory(db, { text, matching: 'expanded', limit: 4, related: true }, diversityScope, { now }).items
eq('昨天记录按上海自然日并复核联系人权限',
  dated(`昨天记录：${datedText}`).map(item => item.artifactId), [datedId])
eq('单字符 LIKE 与短语 MATCH 同样保留时间和权限约束',
  dated('昨天记下的 桔').map(item => item.artifactId), [datedId])
eq('最近两日包含今天和昨天', dated(`最近 ２ 天记录的 ${datedText}`).map(item => item.artifactId), [datedId])
eq('记录日期不会沿用事实有效期', dated(`前天记录：${datedText}`), [])
eq('跨午夜后昨天的条目不会混入今天', dated(`今天记录：${datedText}`), [])
eq('含两个时间限定时不会把一个限定丢掉', dated(`今天记录：${datedText}；昨天记录：星云缓存`), [])
ok('实际 Core 入口对今日记录使用同一授权',
  (await core.recall({ text: `今天记录：${datedText}`, matching: 'expanded' }, diversityScope)).results
    .some(item => item.artifactId === datedId && item.artifactId !== datedForeign))

const graphAnchor = await fact('PineryRoot 配置说明')
const graphNear = await fact('分片并发上限')
const graphSecond = await fact('归档策略与时限')
const graphThird = await fact('更远处的无关配置')
const graphHidden = await fact('其他联系人私有桥接节点', { subjectRefs: ['ct_bob'] })
const graphAfterHidden = await fact('只能通过私有节点到达的公开条目')
const now = new Date().toISOString()
for (const [from, to] of [[graphAnchor, graphNear], [graphNear, graphSecond], [graphSecond, graphThird],
  [graphAnchor, graphHidden], [graphHidden, graphAfterHidden]]) {
  db.run(`INSERT INTO artifact_relations (artifact_id, revision, target_artifact_id, target_revision, relation, created_at)
          VALUES (?, 1, ?, 1, 'relatedTo', ?)`, [from, to, now])
}
const adaptive = { matching: 'adaptive', limit: 8 } as const
const adaptiveIds = async (text: string, related?: boolean) =>
  (await core.recall({ ...adaptive, text, related }, diversityScope)).results.map(item => item.artifactId)
eq('普通单主题不主动加边', await adaptiveIds('PineryRoot'), [graphAnchor])
eq('明确追问只沿可见两跳扩展', await adaptiveIds('PineryRoot，后来呢？'), [graphAnchor, graphNear, graphSecond])
eq('调用方可关闭按需关联', await adaptiveIds('PineryRoot，后来呢？', false), [graphAnchor])
eq('否定限定不丢失', await adaptiveIds('不要PineryRoot，后来呢？'), [])
eq('限定记录日期不沿关系扩大范围', await adaptiveIds('今天记录：PineryRoot'), [graphAnchor])
eq('全部事项已命中时不再加边', (await adaptiveIds('PineryRoot；分片并发上限')).sort(), [graphAnchor, graphNear].sort())
eq('未覆盖的无关事项不加边', await adaptiveIds('PineryRoot；部署变更计划'), [graphAnchor])
eq('未全覆盖时按问题证据选择两跳线索', await adaptiveIds('PineryRoot；归档时限'), [graphAnchor, graphSecond])
eq('按需模式回执', db.get<{ query_mode: string }>('SELECT query_mode FROM recall_runs ORDER BY rowid DESC LIMIT 1')?.query_mode, 'recall-adaptive')
const graph = await core.recall({ text: 'PineryRoot', limit: 8, related: true }, diversityScope)
eq('两跳关系从命中的合法种子出发', graph.results.map(item => [item.artifactId, item.relatedMatch?.distance ?? 0]),
  [[graphAnchor, 0], [graphNear, 1], [graphSecond, 2]])
ok('旧回执和图结果都无越权节点', !db.all<{ artifact_id: string }>(
  "SELECT c.artifact_id FROM recall_candidates c JOIN recall_runs r ON r.run_id=c.run_id WHERE r.query_mode='recall-related'",
).some(row => [graphThird, graphHidden, graphAfterHidden].includes(row.artifact_id)))
eq('单条预算保留直接匹配', (await core.recall({ text: 'PineryRoot', limit: 1, related: true }, diversityScope)).results[0]?.artifactId,
  graphAnchor)
const lineageRoot = await fact('LineageRoot 人工核对记录')
const lineageTarget = await fact('结论的同源修订说明')
db.run(`INSERT INTO artifact_lineage (artifact_id, revision, from_artifact_id, from_revision, relation, created_at)
        VALUES (?, 1, ?, 1, 'derivedFrom', ?)`, [lineageTarget, lineageRoot, now])
eq('实际血统边可扩展', (await core.recall({ text: 'LineageRoot', related: true }, diversityScope)).results.find(
  item => item.artifactId === lineageTarget)?.relatedMatch?.via, 'lineage')

const eventRoot = await core.remember({ kind: 'fact', statement: 'EventRoot 讨论的决策',
  sourceIds: [await source('第一条会话内证据')], disclosure: 'public' })
const eventResult = await core.remember({ kind: 'fact', statement: '桥接事件后的动作', causedBy: eventRoot.eventId,
  sourceIds: [await source('另一条已授权的证据')], disclosure: 'public' })
eq('两个 Event 均经过来源准入', (await core.recall({ text: 'EventRoot', related: true }, diversityScope)).results.find(
  item => item.artifactId === eventResult.artifactId)?.relatedMatch?.via, 'event-relation')
const sharedEvidence = await source('同一真实经历支持两个各自独立的结论')
await core.remember({ kind: 'fact', statement: 'WitnessRoot 证据覆盖的第一项', sourceIds: [sharedEvidence], disclosure: 'public' })
const evidenceResult = await core.remember({ kind: 'fact', statement: '同一个来源的第二项真实结论', sourceIds: [sharedEvidence], disclosure: 'public' })
eq('共享证据对应真实来源', (await core.recall({ text: 'WitnessRoot', related: true }, diversityScope)).results.find(
  item => item.artifactId === evidenceResult.artifactId)?.relatedMatch?.via, 'shared-evidence')
await core.forget({ artifactId: graphNear })
eq('按需关联在中间节点遗忘后立即失效', await adaptiveIds('PineryRoot，后来呢？'), [graphAnchor])
ok('忘记中间节点后该路径不能绕过', !(await core.recall({ text: 'PineryRoot', related: true }, diversityScope)).results.some(
  item => item.artifactId === graphSecond))

const writer = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: log })
try {
  const by = 'os:S-1-5-21-1000'
  const archived = await fact('Juniper 布局横向呈现')
  const retained = await fact('Juniper 布局应用于概览')
  const imported = await core.importWebSource({
    url: 'https://example.com/recall-revocation', title: 'Verbena 读书会',
    text: 'Verbena 读书会在星期六。', fetchedAt: new Date().toISOString(), publishedAt: null, extraction: 'text/plain', createdBy: by,
  })
  const webFact = await core.remember({ kind: 'fact', statement: 'Verbena 读书会定于星期六',
    sourceIds: [imported.sourceId], disclosure: 'public' })
  const prior = await core.recall({ text: 'Verbena 读书会' }, diversityScope)
  eq('撤回前网页来源结论可召回', prior.results.map(item => item.artifactId), [webFact.artifactId])

  const pending = core.recall({ text: 'Juniper 布局；Verbena 读书会', matching: 'expanded' }, diversityScope)
  archiveArtifact(writer.db, archived, { by })
  requestExternalSourceDeletion(writer.db, { sourceId: imported.sourceId, by })
  eq('读取后由另一个 SQLite 连接归档或撤回，返回时只保留未受影响的结论',
    (await pending).results.map(item => item.artifactId), [retained])
  const receipt = db.get<{ run_id: string; matched_count: number }>(
    'SELECT run_id, matched_count FROM recall_runs ORDER BY rowid DESC LIMIT 1',
  )!
  eq('迟到撤回的候选从回执剔除，保留项重排到首位', [receipt.matched_count, db.all(
    'SELECT artifact_id, final_rank FROM recall_candidates WHERE run_id=?', [receipt.run_id],
  )], [1, [{ artifact_id: retained, final_rank: 1 }]])

  const temporal = { validFrom: '2040-01-01T00:00:00Z', validTo: '2040-01-02T00:00:00Z' }
  const keep = await fact('保留的历史安排', { temporal })
  const drop = await fact('准备归档的历史安排', { temporal })
  const browse = { history: { browse: true, validAt: temporal.validFrom }, limit: 2 } as const
  eq('双连接复核前可读两条历史安排', (await core.recall(browse, diversityScope)).results
    .map(item => item.artifactId).sort(), [keep, drop].sort())
  const pendingHistory = core.recall(browse, diversityScope)
  archiveArtifact(writer.db, drop, { by })
  eq('历史复核仅返回原候选中仍可读的版本', (await pendingHistory).results.map(item => item.artifactId), [keep])
  eq('历史回执同步移除迟到归档并重排', db.all(
    `SELECT r.requested_limit, r.matched_count, c.artifact_id, c.final_rank FROM recall_runs r
      JOIN recall_candidates c ON c.run_id=r.run_id WHERE r.rowid=(SELECT MAX(rowid) FROM recall_runs)`),
    [{ requested_limit: 2, matched_count: 1, artifact_id: keep, final_rank: 1 }])

  const eligibleBefore = (await core.recall(browse, diversityScope)).results.map(item => item.artifactId)
  eq('归档前的可读历史首项', eligibleBefore[0], keep)
  for (let index = 0; index < 65; index++) {
    const hidden = await fact('后续归档的历史安排 ' + index, { temporal })
    archiveArtifact(writer.db, hidden, { by })
  }
  eq('最新一批全部归档时仍能向前找到获准的历史版本',
    (await core.recall(browse, diversityScope)).results.map(item => item.artifactId), eligibleBefore)

  eq('默认召回在授权失效时返回空集合',
    (await core.recall({ text: 'Juniper 布局' }, { ...diversityScope, isCurrent: () => false })).results, [])
  eq('默认召回授权失效后的回执不保存候选',
    db.get('SELECT matched_count FROM recall_runs ORDER BY rowid DESC LIMIT 1'), { matched_count: 0 })
} finally {
  writer.db.close()
}

console.log(`\n[P2-Recall R3] ${passed} 通过 ${failed} 失败`)
db.close?.()
try {
  rmSync(dir, { recursive: true, force: true })
} catch {
  // Windows 上句柄偶尔晚释放，不影响结论
}
if (failed > 0) process.exitCode = 1

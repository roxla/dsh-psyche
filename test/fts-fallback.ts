/**
 * 长句/长查询回退（v1）：
 * - exact phrase 为空时，按内容子句重试（整句 / 子句 OR / 子句前 8 个 bigram）；
 * - 仍为空时，句尾 2 字 / 1 字 LIKE 兜底；
 * - 只在 exact 为空时触发，安全过滤、Scope、排序语义不变。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../dist/lib/adapter.js'
import { Core } from '../dist/lib/store.js'
import { analyzeFtsQuery, fallbackFtsQueries, fallbackLikeHints, searchFts } from '../dist/lib/fts.js'

const checks: string[] = []
let failed = 0
function ok(name: string): void {
  checks.push(`ok   ${name}`)
}
function eq<T>(actual: T, expected: T, name: string): void {
  if (Object.is(actual, expected)) ok(name)
  else {
    failed += 1
    checks.push(`FAIL ${name}: expected ${String(expected)}, got ${String(actual)}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-fts-fallback-'))
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'node:sqlite' })
const core = new Core({ db: opened.db, config: {}, logger: { warn() {}, info() {}, debug() {} } as never, dataDir: dir })

const src = await core.capture({
  platform: 'dsh-session',
  sessionRef: 's-fallback-1',
  captureKey: '1',
  origin: 'user',
  kind: 'message',
  text: 'R6-3C 私聊联通测试第二轮，我喜欢喝乌龙茶。',
})
const src2 = await core.capture({
  platform: 'dsh-session',
  sessionRef: 's-fallback-2',
  captureKey: '2',
  origin: 'user',
  kind: 'message',
  text: '用户的下午茶习惯：喜欢乌龙茶。',
})
const fact = await core.remember({
  kind: 'fact',
  statement: 'R6-3C 私聊联通测试第二轮，用户偏好乌龙茶。',
  sourceIds: [src.sourceId, src2.sourceId],
  disclosure: 'public',
})
const factId = fact.artifactId

const sports = await core.remember({
  kind: 'fact', statement: '用户提过赛事录播。', disclosure: 'public',
  sourceIds: [(await core.capture({
    platform: 'dsh-session', sessionRef: 's-fallback-3', captureKey: '3',
    origin: 'user', kind: 'message', text: '用户提过赛事录播。',
  })).sourceId],
})
for (const statement of ['用户最喜欢去老茶馆。', '我喜欢喝茶饮料。', '用户平时读历史书。', '我看过赛事预告，明天有演唱会直播。']) {
  const source = await core.capture({
    platform: 'dsh-session', sessionRef: 's-fallback-more', captureKey: statement,
    origin: 'user', kind: 'message', text: statement,
  })
  await core.remember({ kind: 'fact', statement, disclosure: 'public', sourceIds: [source.sourceId] })
}
eq(searchFts(opened.db, '小明平时喝什么茶？').length, 0, '不丢弃人物限定')
eq(searchFts(opened.db, '我以前喜欢喝啥茶？').length, 0, '不丢弃时间限定')
eq(searchFts(opened.db, '平时读啥书？').map(hit => hit.statement).join(), '用户平时读历史书。', '按动宾证据匹配其他单字')
eq(searchFts(opened.db, '我提过不看赛事直播还是录播？').length, 0, '备选问句保留否定')
const probes = [
  ['那你平时喜欢喝啥茶？', factId], ['今天到底发生什么事？', null],
  ['那平时喝啥茶？', factId], ['发生什么事？', null],
  ['那你平时喝什么茶？', factId], ['我提过赛事直播还是录播？', sports.artifactId],
] as const
for (const [question, target] of probes) {
  const hits = searchFts(opened.db, question)
  eq(hits.map(hit => hit.artifactId).join(), target ?? '', '口语对照 ' + question)
}
eq(searchFts(opened.db, '喝啥茶').some(hit => hit.artifactId === factId), true, '短句保留具体目标')
eq(searchFts(opened.db, '不喝啥茶').length, 0, '不把否定回退成肯定')
eq(searchFts(opened.db, '喝啥茶', { exactOnly: true }).length, 0, '精确模式不放宽')
eq(searchFts(opened.db, '喝啥茶', { scope: { surface: 'private', contactId: 'ct_nobody' } }).length, 0, '短句保留联系人隔离')
eq(searchFts(opened.db, '事').some(hit => hit.artifactId === sports.artifactId), true, '直接单字搜索保留')
eq(searchFts(opened.db, '我提过天气直播还是录播？').length, 0, '选项不能脱离问题主体')

for (const statement of ['小李喜欢喝红茶。', '用户不爱喝绿茶。', '用户爱去茶馆。', '用户平时开越野车。']) {
  const source = await core.capture({
    platform: 'dsh-session', sessionRef: 's-target', captureKey: statement,
    origin: 'user', kind: 'message', text: statement,
  })
  await core.remember({ kind: 'fact', statement, disclosure: 'public', sourceIds: [source.sourceId] })
}
for (const question of ['平时爱喝哪款茶？', '你爱喝哪款茶？', '平时喝哪款茶？', '平时喝茶吗？',
  '爱喝茶吗？', '喝哪样茶？', '平时喝哪类茶？']) {
  eq(searchFts(opened.db, question).map(hit => hit.artifactId).join(), factId, '限定饮用偏好 ' + question)
}
const drinks = searchFts(opened.db, '平时喜欢喝点什么？')
eq(drinks.some(hit => hit.artifactId === factId), true, '宽泛饮用提问包含有品类证据的偏好')
eq(drinks.filter(hit => hit.artifactId !== factId).map(hit => hit.statement).join(), '我喜欢喝茶饮料。', '同时保留明确饮用动作，排除否定、他人与场所')
eq(searchFts(opened.db, '你平时开哪款车？').map(hit => hit.statement).join(), '用户平时开越野车。', '其他名词和量词')
for (const question of ['你不喝茶吗？', '她爱喝哪款茶？', '以前开哪款车？', '我只喝茶吗？', '喜欢点什么？', '喝茶']) {
  eq(fallbackLikeHints(analyzeFtsQuery(question)).length, 0, '保留限定或缺少目标 ' + question)
}
eq(searchFts(opened.db, '喝点什么？', { exactOnly: true }).length, 0, '精确模式禁用饮品推断')
eq(searchFts(opened.db, '喝点什么？', { scope: { surface: 'group', roomId: 'unrelated' } }).length, 0, '饮品推断遵从群范围')

const long = 'R6-3C 私聊联通测试第二轮，你还记得吗？'
const longHits = searchFts(opened.db, long)
eq(longHits.some((hit) => hit.artifactId === factId), true, '长句（含疑问尾）命中结论')

const filler = '那你平时喝什么茶？'
const fillerHits = searchFts(opened.db, filler)
eq(fillerHits.length > 0, true, '纯疑问句走 LIKE 兜底命中')
eq(fillerHits.some((hit) => hit.artifactId === factId), true, 'LIKE 兜底命中的是乌龙茶结论')

const multi = '昨天聊了项目，今天想问下乌龙茶。'
eq(searchFts(opened.db, multi).some((hit) => hit.artifactId === factId), true, '多子句 OR 命中')

const short = '乌龙茶'
eq(searchFts(opened.db, short).some((hit) => hit.artifactId === factId), true, '短查询仍正常')

const english = 'R6-3C 私聊联通测试'
eq(searchFts(opened.db, english).some((hit) => hit.artifactId === factId), true, '英文数字混合仍命中')

// 安全：其它 Contact 的 restricted 结论不能被回退捞出来。
const other = await core.remember({
  kind: 'fact',
  statement: '别人的秘密：R6-3C 私聊联通测试第二轮，用户偏好乌龙茶。',
  sourceIds: [src.sourceId],
  disclosure: 'restricted',
  subjectRefs: ['ct_someone_else'],
})
const leak = searchFts(opened.db, long)
eq(leak.some((hit) => hit.artifactId === other.artifactId), false, '回退不绕过披露过滤（restricted 不返回）')
const scoped = searchFts(opened.db, long, { scope: { contactId: 'ct_nobody', surface: 'private' } })
eq(scoped.length, 0, '回退不绕过 Scope（无匹配 Contact 不返回）')

// 候选自检：纯寒暄不产生 FTS 回退候选；长句至少有一个候选。
eq(fallbackFtsQueries(analyzeFtsQuery('嗯嗯，好的')).length, 0, '纯寒暄不产生回退候选')
eq(fallbackFtsQueries(analyzeFtsQuery(long)).length > 0, true, '长句产生回退候选')
eq(fallbackLikeHints(analyzeFtsQuery(filler)).includes('茶'), true, '疑问句的 LIKE 线索包含「茶」')

eq(fallbackLikeHints(analyzeFtsQuery('完全不存在的关键词组合')).length, 0, '无匹配陈述不截尾')
eq(fallbackLikeHints(analyzeFtsQuery('你还记得前些年我最喜欢什么茶吗')).length, 0, '长查询不降为单字')
eq(fallbackLikeHints(analyzeFtsQuery('你喜欢什么茶叶？')).join(), '茶叶', '双字名词不再单字拆分')
eq(searchFts(opened.db, '完全不存在的随机关键词茶').length, 0, '无关长句末字相同仍为空')

opened.db.close()
rmSync(dir, { recursive: true, force: true })
console.log(checks.join('\n'))
const passed = checks.length - failed
console.log(`\n[P2-FTS5 fallback] ${passed} 通过 ${failed} 失败`)
if (failed > 0) process.exit(1)

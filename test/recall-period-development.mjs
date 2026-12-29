import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, composeInjection, openDatabase } from 'dsh-psyche-core'
import { bigramText } from '../packages/core/dist/fts.js'
import { searchExpandedRecall } from '../packages/core/dist/recall-query-expansion.js'

const dataDir = mkdtempSync(join(tmpdir(), 'period-recall-'))
const { db } = await openDatabase({ file: join(dataDir, 'memory.sqlite3') })
const core = new Core({ db, dataDir, config: {} })
const scope = { surface: 'personal', contactId: 'ct_self' }
async function add(statement, options = {}) {
  const { sourceId } = await core.capture({ origin: 'user', platform: 'desktop', channel: 'desktop',
    sessionRef: 'period', text: statement })
  return (await core.remember({ kind: 'fact', statement, sourceIds: [sourceId], disclosure: 'public', ...options })).artifactId
}
async function check(query, answer) {
  const expected = answer ? [answer] : []
  const automatic = searchExpandedRecall(db, query, { scope, limit: 8 }, [], true)
  assert.deepEqual(automatic.hits.map(item => item.statement), expected, 'automatic ' + query)
  for (const matching of ['expanded', 'adaptive']) {
    const result = await core.recall({ text: query, matching, related: true, ranking: 'diverse' }, scope)
    assert.deepEqual(result.results.map(item => item.statement), expected, matching + ' ' + query)
    const composed = composeInjection(db, result.results, scope)
    assert.equal(composed.items.length, expected.length)
    if (answer) assert.ok(composed.text.includes(answer))
  }
}
try {
  const plan = '数据库备份按双周生成'
  const id = await add(plan)
  await add('数据库备份每周两次')
  await add('数据库备份每月十四号生成')
  await add('每十四天保留两份数据库备份')
  await add('每十四天清理数据库备份')
  await add('每两周生成一份文件备份')
  await add('备份数据库后每两周发一次报告')
  await add('数据库备份不按双周生成')
  await add('测试数据库备份按双周生成')
  await add('数据库备份按双周生成，但仅限年底')
  await add('数据库每两周备份一次', { disclosure: 'secret' })
  await add('每两周保留数据库副本', { subjectRefs: ['ct_other'] })
  const question = '每十四日留一份库底副本'
  await check(question, plan)
  await check(question + '，这和之前安排一致吗？', plan)
  await check('每隔14天保留一份数据库副本', plan)
  await check('每两个星期做一次数据库备份', plan)
  await check('每十四周留一份库底副本')
  await check('每周两次留一份库底副本')
  await check('每月十四日留一份库底副本')
  await check('每十四日留两份库底副本')
  await check('每十四日不要留库底副本')
  await check('昨天备份成功了吗？')
  const other = '数据库每三周备份一次'
  await add(other)
  await check('每隔二十一天保存一份库底副本', other)
  const archive = '每四个星期给数据库做一次备份'
  const rewrite = '每隔28天留存一份库底副本'
  const terms = new Set(bigramText(archive).split(' '))
  assert.ok(bigramText(rewrite).split(' ').every(term => !terms.has(term)))
  const archiveId = await add(archive)
  await add('每四周给临时数据库做一次备份')
  await add('每四周给数据库做两次备份')
  await add('每四周禁止给数据库做备份')
  await add('每四周清理一次数据库备份')
  await check(rewrite, archive)
  assert.deepEqual(searchExpandedRecall(db, rewrite, { scope, limit: 1 }, [], true).hits.map(hit => hit.statement), [archive])
  await check('数据库每二十八天进行一次备份', archive)
  await check('每四周备份一次数据库', archive)
  await check('每隔28天留存两份库底副本')
  await check('每隔28天留存一份日志副本')
  await check('每隔28天不要留存库底副本')
  await check('每隔28天留存一份库底副本，只有冬天')
  const config = '网关配置文件每六星期备份一次'
  await add(config)
  await add('配置文件每六星期备份一次')
  await check('每42天给网关配置文件生成一份备份', config)
  await check('每六周留存一份网关配置文件副本', config)
  await check('每42天给路由配置文件生成一份备份')
  await core.forget({ artifactId: archiveId })
  await check(rewrite)
  await core.forget({ artifactId: id })
  await check(question)
  console.log('Period recall passed: original, held-out intervals, counts, scope, forgetting and domain negatives')
} finally {
  db.close()
  rmSync(dataDir, { recursive: true, force: true })
}

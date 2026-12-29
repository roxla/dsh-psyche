import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, composeInjection, openDatabase } from 'dsh-psyche-core'
import { searchExpandedRecall } from '../packages/core/dist/recall-query-expansion.js'

const dataDir = mkdtempSync(join(tmpdir(), 'bounded-recall-'))
const { db } = await openDatabase({ file: join(dataDir, 'memory.sqlite3') })
const core = new Core({ db, dataDir, config: {} })
const scope = { surface: 'personal', contactId: 'ct_self', platform: 'desktop' }
async function remember(statement, options = {}) {
  const { sourceId } = await core.capture({ platform: 'desktop', channel: 'desktop',
    origin: 'user', sessionRef: 'bounded-recall', text: statement })
  return (await core.remember({ kind: 'fact', statement, sourceIds: [sourceId], disclosure: 'public', ...options })).artifactId
}

async function verify(text, expected = []) {
  for (const matching of ['expanded', 'adaptive']) {
    const result = await core.recall({ text, matching, related: true, ranking: 'diverse', limit: 8 }, scope)
    assert.deepEqual(result.results.map(item => item.statement), expected, matching + ' ' + text)
    const composed = composeInjection(db, result.results, scope)
    assert.equal(composed.items.length, expected.length)
    for (const statement of expected) assert.ok(composed.text.includes(statement), composed.text)
    assert.equal(composeInjection(db, result.results, scope, { maxChars: 3 }).items.length, 0)
  }
  const automatic = searchExpandedRecall(db, text, { limit: 8, scope }, [], true)
  assert.deepEqual(automatic.hits.map(item => item.statement), expected, 'pre-step ' + text)
}

try {
  const denied = '白杨库禁止越过审批直接执行清理'
  const allowed = '白杨库在审批之后可以清理'
  const id = await remember(denied)
  await remember(allowed)
  await remember('旧白杨库禁止清理')
  await remember('白杨库禁止重启；松林库可以清理')
  await remember('白杨库禁止清理日志')
  await remember('白杨库禁止取消清理')
  await remember('白杨库禁止清理', { disclosure: 'secret' })
  await remember('白杨库不得清理', { subjectRefs: ['ct_other'] })
  await verify('白杨库禁止清理', [denied])
  await verify('白杨库不允许清理吗？', [denied])
  await verify(allowed, [allowed])
  await verify('白杨库不得清理；只限昨天')
  await verify('松林库禁止清理')
  const other = '冬青集群严禁未经审核直接重启'
  await remember(other)
  await verify('冬青集群不得重启', [other])
  await verify('冬青集群不得发布')
  const permit = '青杉队列审核通过后允许排空'
  const bypass = '青杉队列未获批准不得排空'
  const stillDenied = '青杉队列即使获批后仍然不允许重启'
  const permitId = await remember(permit)
  await remember(bypass)
  await remember(stillDenied)
  await remember('青杉队列获批后也禁止排空日志')
  await remember('青杉队列审核后允许取消排空')
  await remember('青杉队列获批后可以重启', { disclosure: 'secret' })
  await remember('旧青杉队列批准后允许排空')
  await remember('青杉队列确认后允许排空')
  await verify('青杉队列获批后可以排空吗？', [permit])
  await verify('青杉队列通过审批后能否排空？', [permit])
  await verify('青杉队列禁止跳过审核直接排空', [bypass])
  await verify('青杉队列未经审批不能排空吗？', [bypass])
  await verify('青杉队列经批准后仍不得重启', [stillDenied])
  await verify('青杉队列获批后能否重启？', [stillDenied])
  await verify('青杉队列获批后允许重启吗？')
  await verify('青杉队列未经审批可以排空吗？')
  await verify('青杉队列授权后允许排空')
  await verify('青杉队列获批后禁止排空')
  await verify('青杉队列禁止跳过审核重启')
  await verify('青杉队列拒绝审批后可以排空吗？')
  // A highly ranked opposite fact must not consume the only eligible slot.
  const best = searchExpandedRecall(db, '青杉队列通过审批后能否排空？', { limit: 1, scope }, [], true)
  assert.deepEqual(best.hits.map(hit => hit.statement), [permit])
  await core.forget({ artifactId: permitId })
  await verify('青杉队列通过审批后能否排空？')
  await core.forget({ artifactId: id })
  await verify('白杨库禁止清理')
  console.log('Constrained recall: polarity, approvals, compound clauses, substring, scope, forgetting and composition passed')
} finally {
  db.close()
  rmSync(dataDir, { recursive: true, force: true })
}

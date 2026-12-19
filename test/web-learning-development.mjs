import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, openDatabase } from 'dsh-psyche-core'
import { webLearning } from '../dist/lib/web-learning.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-learning-'))
const { db } = await openDatabase({ file: join(dir, 'test.sqlite') })
const core = new Core({ db, dataDir: dir })
const run = (operation, data, current = () => true) => webLearning(core, { operation, ...data }, current)
try {
  const statement = '风车借助风力转动。'
  const input = { url: 'https://public.example/page?private=omitted', title: '风车', text: statement + '第二段。',
    fetchedAt: new Date().toISOString(), publishedAt: null, extraction: 'text/plain', createdBy: 'os:test' }
  const { sourceId } = await core.importWebSource(input)
  const list = await run('list', { page: 1 })
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].url, 'https://public.example/page')
  assert.equal(list.items[0].text, undefined)
  const target = { sourceId, digest: list.items[0].digest }
  const preview = await run('preview', target)
  assert.equal(preview.text, input.text)
  const learn = { ...target, confirmed: true, statement }
  await assert.rejects(run('preview', target, () => false), /EXPIRED/)
  await assert.rejects(run('learn', { ...learn, confirmed: false }), /INVALID/)
  await assert.rejects(run('learn', { ...learn, digest: 'incorrect' }), /EXPIRED/)
  await assert.rejects(run('learn', { ...learn, statement: '原文之外的结论' }), /INVALID/)
  let checks = 0
  await assert.rejects(run('learn', learn, () => ++checks === 1), /EXPIRED/)
  assert.equal(db.get('SELECT count(*) n FROM artifacts').n, 0)
  const saved = await run('learn', learn)
  assert.equal(saved.accepted.length, 1)
  assert.deepEqual((await run('learn', learn)).accepted, saved.accepted)
  const artifactId = saved.accepted[0].artifactId
  assert.equal(db.get('SELECT disclosure FROM artifact_revisions WHERE artifact_id=?', [artifactId]).disclosure, 'restricted')
  const other = await core.remember({ kind: 'fact', sourceIds: [sourceId], statement: '第二段。' })
  await assert.rejects(run('withdraw', { ...learn, artifactId: other.artifactId }), /CONFLICT/)
  await assert.rejects(run('delete', target), /INVALID/)
  const withdrawn = await run('withdraw', { ...learn, artifactId })
  assert.deepEqual(withdrawn.accepted, [])
  await assert.rejects(run('learn', learn), /CONFLICT/)
  assert.equal(db.get('SELECT count(*) n FROM artifacts').n, 2)
  assert.equal((await run('delete', { ...target, confirmed: true })).logicalOnly, true)
  await assert.rejects(run('preview', target), /EXPIRED/)
  assert.deepEqual((await run('list', { page: 1 })).items, [])
  console.log('Web learning PASS: import, read, selection constraints, replay, withdrawal and source deletion')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

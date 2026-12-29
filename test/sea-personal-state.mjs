import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Core, openDatabase, quarantineSource } from 'dsh-psyche-core'
import { readLatestIntentionLine } from '../dist/lib/intention-context.js'
import { intentionGrant } from '../dist/lib/project-plan-intention.js'
import { activeContinuity, retiredContext } from '../dist/lib/continuity-surface.js'
import { readSeaState } from '../dist/lib/sea-state.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-sea-personal-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3') })
const core = new Core({ db, dataDir: dir })
const now = Date.now()

try {
  const personal = await core.capture({ platform: 'desktop', channel: 'desktop', sessionRef: 'personal',
    stableUserId: 'personal-contact', displayName: '本地伙伴', origin: 'user', text: '保留个人证据。' })
  const qq = await core.capture({ platform: 'qq', channel: 'private', sessionRef: 'qq-private-20001-30001',
    stableUserId: '30001', displayName: 'QQ私聊对象', origin: 'user', text: '私聊材料。' })
  const quoted = await core.capture({ platform: 'desktop', channel: 'desktop', sessionRef: 'desktop-quote',
    stableUserId: 'quoted-contact', displayName: '含私聊引用', origin: 'user', text: '带原话引用。',
    quotedSourceRefs: [qq.sourceId] })
  assert.deepEqual((await readSeaState(db, core, 'relations')).contacts.map((contact) => contact.displayName), ['本地伙伴'])

  const put = (id, statement, score, ids) => db.run(
    `INSERT INTO intentions(intention_id, persona_id, attention_id, semantic_key, type, statement, score, status, scope,
      evidence_json, evidence_digest, created_at, updated_at, expires_at)
      VALUES (?, 'main', ?, ?, 'reflection', ?, ?, 'internal', 'personal', ?, 'digest', ?, ?, ?)`,
    [id, id, id, statement, score, JSON.stringify(ids), now, now, now + 60_000],
  )
  put('personal', '整理个人资料', 1, [personal.sourceId])
  put('cross', '携带私聊引用的念头', 2, [quoted.sourceId])
  put('missing', '来源缺失的念头', 3, ['src_missing'])
  assert.deepEqual((await readSeaState(db, core, 'intention')).intention, { text: '整理个人资料' })
  assert.equal(readLatestIntentionLine(db, { now, personaId: 'main', personalOnly: true }), '此刻的念头：整理个人资料')
  let clock = now
  const permission = intentionGrant(db, null, () => true, () => clock)
  const framed = { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: permission.section }] }
  assert.equal(permission.requiresAdmission, true)
  assert.deepEqual(activeContinuity([framed], undefined, undefined, permission), [permission])
  assert.deepEqual(activeContinuity([], undefined, undefined, permission), [])
  assert.equal(retiredContext(framed).content[0].text, '')
  clock += 60_000
  assert.equal(permission.current(), false)
  clock = now
  quarantineSource(db, { sourceId: personal.sourceId })
  assert.equal(activeContinuity([framed], undefined, undefined, permission), null)
  assert.equal((await readSeaState(db, core, 'intention')).intention, null)
  assert.deepEqual((await readSeaState(db, core, 'relations')).contacts, [])
  await assert.rejects(readSeaState({ all() { throw new Error('read failed') } }, core, 'relations'), /read failed/)
  const alternate = await core.capture({ platform: 'desktop', channel: 'desktop', sessionRef: 'other',
    origin: 'user', text: '独立资料' })
  put('other', '整理个人资料', 1, [alternate.sourceId])
  assert.equal(intentionGrant(db, null, () => true, () => now).section, permission.section)
  assert.equal(permission.current(), false, 'same words from another intention cannot renew the retired grant')
  console.log('[sea-personal-state] relation and intention disclosure checks passed')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { Core, openDatabase, requestExternalSourceDeletion } from 'dsh-psyche-core'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { defineParticipant, PSYCHE_PROTOCOLS } from '../packages/sdk/dist/index.js'
import { participant } from '../packages/sdk/examples/skill.mjs'

const dir = mkdtempSync(join(tmpdir(), 'psyche-skill-'))
const file = join(dir, 'profile.sqlite')
let { db } = await openDatabase({ file })
const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true, skillDatabase: () => db })
try {
  db.exec(`DROP TABLE topic_follow_events; DROP TABLE skill_review_events;
    DELETE FROM schema_migrations WHERE version>=64;
    PRAGMA user_version=63;
    CREATE TRIGGER deny_v64 BEFORE INSERT ON schema_migrations WHEN NEW.version=64
      BEGIN SELECT RAISE(ABORT,'skill migration rollback'); END`)
  db.close()
  await assert.rejects(openDatabase({ file }), /skill migration rollback/)
  const original = new DatabaseSync(file)
  assert.equal(original.prepare('PRAGMA user_version').get().user_version, 63)
  assert.equal(original.prepare("SELECT name FROM sqlite_master WHERE name='skill_review_events'").get(), undefined)
  original.exec('DROP TRIGGER deny_v64')
  original.close()
  const upgraded = await openDatabase({ file })
  db = upgraded.db
  assert.equal(db.userVersion(), 66)
  const snapshot = new DatabaseSync(upgraded.applied[0].backupFile, { readOnly: true })
  assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, 63)
  assert.equal(snapshot.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  snapshot.close()

  const skill = participant()
  const originalActivation = skill.activate
  let calls = 0
  let fail = true
  let context
  const started = Promise.withResolvers()
  const late = Promise.withResolvers()
  skill.activate = async ctx => {
    context = ctx
    const handler = await originalActivation(ctx)
    return { invoke(call) {
      calls++
      if (fail) return 'wrong'
      if (call.input === 'slow') {
        started.resolve(call.signal)
        return late.promise
      }
      if (call.input === 'broken') throw new Error('fixture error')
      return handler.invoke(call)
    } }
  }
  const registration = runtime.register(skill)
  await runtime.authorize(registration.registrationId, 1)
  const { id, instanceId, revision } = runtime.list()[0]
  assert.equal(runtime.list()[0].skill, undefined)
  const session = new AbortController()
  const owner = { id: 'host:owner:' + 'b'.repeat(64), signal: session.signal }
  const send = (operation, review, input, current = true) => runtime.reviewSkill({
    id, instanceId, revision, operation, eventId: review?.eventId, declarationHash: review?.declarationHash, input,
  }, owner, () => current)
  await assert.rejects(runtime.invokePublic(id, instanceId, PSYCHE_PROTOCOLS.skill, 'run', 'plain'), /PERMISSION/)
  const consumer = runtime.register(defineParticipant({ id: 'example.consumer', name: 'consumer', version: '1.0.0',
    entry: 'consumer.mjs', operations: { media: ['read'] }, requires: [{ domain: 'skill' }],
    activate: () => ({ media: { read: () => '' } }) }))
  await assert.rejects(runtime.authorize(consumer.registrationId, 1), /DEPENDENCY_UNAVAILABLE/)
  assert.equal(calls, 0)
  const candidate = await send('status')
  await assert.rejects(send('test', candidate, null, false), /EXPIRED/)
  const failed = await send('test', candidate)
  assert.equal(failed.state, 'failed')
  await assert.rejects(send('approve', failed), /REVIEW_REQUIRED/)
  fail = false
  const passed = await send('test', failed)
  await assert.rejects(send('approve', { ...passed, declarationHash: 'bad' }), /CONFLICT/)
  const approved = await send('approve', passed)
  assert.deepEqual(approved.history.map(event => event.current), [true, false, false, false, false])
  assert.deepEqual(Object.keys(approved.history[0]).sort(), ['at', 'current', 'declarationHash', 'kind', 'version'])
  const slow = send('run', approved, 'slow')
  const signal = await started.promise
  await assert.rejects(send('run', approved, 'slow'), /BUSY/)
  const revoked = await send('revoke', await send('status'))
  assert.equal(signal.aborted, true)
  late.resolve('sensitive output')
  await assert.rejects(slow, /RESULT_UNAVAILABLE/)
  assert.equal((await send('status')).state, 'revoked')
  assert.equal(calls, 3)
  const second = await send('approve', await send('test', revoked))
  await assert.rejects(send('run', second, 'broken'), /RESULT_UNAVAILABLE/)
  const unknown = await send('status')
  assert.equal(unknown.state, 'unknown')
  await assert.rejects(send('run', unknown, 'broken'), /REVIEW_REQUIRED/)
  const third = await send('approve', await send('test', unknown))
  context.setAvailable(PSYCHE_PROTOCOLS.skill, false)
  context.setAvailable(PSYCHE_PROTOCOLS.skill, true)
  await assert.rejects(send('run', third, 'stale'), /REVISION_CONFLICT/)
  const target = runtime.list()[0]
  const fresh = await runtime.reviewSkill({ ...target, operation: 'status' }, owner, () => true)
  assert.equal(fresh.state, 'candidate')
  assert.ok(fresh.history.length && fresh.history.every(event => !event.current))
  session.abort()
  assert.ok(runtime.list()[0].revision > target.revision)
  await registration.dispose()
  const newSession = new AbortController()
  const nextOwner = { ...owner, signal: newSession.signal }
  const replacement = runtime.register(skill)
  await runtime.authorize(replacement.registrationId, 1)
  const next = runtime.list().find(item => item.id === replacement.registrationId)
  assert.notEqual(next.instanceId, instanceId)
  const restored = await runtime.reviewSkill({ ...next, operation: 'status' }, nextOwner, () => true)
  assert.equal(restored.state, 'candidate')
  assert.ok(restored.history.every(event => !event.current))
  await assert.rejects(runtime.reviewSkill({ ...next, operation: 'run', declarationHash: third.declarationHash,
    eventId: third.eventId, input: 'old' }, nextOwner, () => true), /CONFLICT/)
  await assert.rejects(runtime.reviewSkill({ ...next, operation: 'run', declarationHash: restored.declarationHash,
    eventId: restored.eventId, input: 'new' }, nextOwner, () => true), /REVIEW_REQUIRED/)
  newSession.abort()
  assert.ok(runtime.list().find(item => item.id === next.id).revision > next.revision)
  assert.throws(() => db.run('DELETE FROM skill_review_events'), /immutable/)
  assert.throws(() => db.run("UPDATE skill_review_events SET version='v2'"), /immutable/)
  assert.equal(JSON.stringify(db.all('SELECT * FROM skill_review_events')).includes('sensitive output'), false)
  const core = new Core({ db, dataDir: dir })
  const webRuntime = new EcosystemRuntime({ ready: () => true, permits: () => true, skillDatabase: () => db })
  const url = 'https://example.org/guide'
  const guide = 'A verified guide to sorting'
  const sha256 = createHash('sha256').update(guide).digest('hex')
  const waiting = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const inputs = []
  const buildSkill = documentUrl => defineParticipant({
    id: 'example.guide', name: 'Documented skill', version: '1.0.0', entry: 'guide.mjs',
    operations: { skill: ['run'] },
    skill: { purpose: 'echo', risk: 'echoes input', evidence: 'public guide', sample: 'a', expected: 'a',
      evidencePage: { url: documentUrl, sha256 } },
    activate: () => ({ skill: { run: ({ input }) => {
      inputs.push(input)
      if (input === 'wait') {
        waiting.resolve()
        return finish.promise
      }
      return input
    } } }),
  })
  assert.throws(() => webRuntime.register(buildSkill(url + '?x=1')), /INVALID_ECOSYSTEM_SKILL_PAGE/)
  const reg = webRuntime.register(buildSkill(url))
  await webRuntime.authorize(reg.registrationId, 1)
  const item = webRuntime.list()[0]
  const activeOwner = { ...owner, signal: new AbortController().signal }
  const call = (operation, status, input) => webRuntime.reviewSkill({ id: item.id, instanceId: item.instanceId,
    revision: item.revision, operation, input, eventId: status?.eventId, declarationHash: status?.declarationHash },
    activeOwner, () => true)
  const pending = await call('status')
  assert.equal(pending.evidencePage, null)
  const store = text => core.importWebSource({ url, text, title: 'Guide', extraction: 'text/plain', publishedAt: null,
    fetchedAt: new Date().toISOString(), createdBy: 'os:test' })
  await store('other revision')
  await assert.rejects(call('test', pending), /EXPIRED/)
  assert.deepEqual(inputs, [])
  const source = await store(guide)
  const ready = await call('status')
  assert.deepEqual(ready.evidencePage, { title: 'Guide', url, digest: sha256 })
  const permission = await call('approve', await call('test', ready))
  const result = call('run', permission, 'wait')
  await waiting.promise
  requestExternalSourceDeletion(db, { sourceId: source.sourceId, by: 'os:test' })
  finish.resolve('late result')
  await assert.rejects(result, /RESULT_UNAVAILABLE/)
  const lost = await call('status')
  assert.equal(lost.evidencePage, null)
  assert.equal(lost.state, 'unknown')
  assert.equal((await call('revoke', lost)).state, 'revoked')
  assert.deepEqual(inputs, ['a', 'wait'])
  await webRuntime.dispose()
  console.log('Skill evidence PASS: exact published version, revocation during call, late result and withdrawal')
  console.log('Skill review PASS: v64 rollback and snapshot, declarations, test, approval, concurrency, late result, revocation and expiry')
} finally {
  await runtime.dispose()
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

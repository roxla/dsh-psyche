import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Core, openDatabase, ensureProject, bindSession, unbindSession } from '../packages/core/dist/index.js'
import { desktopContinuation, observeContinuation, overflowJournal } from '../dist/lib/desktop-continuation.js'
import { HostContextMonitor } from '../dist/lib/context-pressure.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-revocation-'))
const file = join(dir, 'memory.sqlite3')
let { db } = await openDatabase({ file })
try {
  const origin = { ownerId: 'owner', personaHash: 'persona', stableUserId: 'personal', contactId: null,
    sessionId: 'origin', now: Date.now(), projectCurrent: () => true }
  const target = { ...origin, sessionId: 'reader' }
  const saveMode = mode => desktopContinuation(db, origin, { action: 'policy', mode })
  const read = (action, id) => desktopContinuation(db, target, { action, id })
  const capture = async text => (await new Core({ db, dataDir: dir, config: {} }).capture({
    sessionRef: origin.sessionId, text, origin: 'user', platform: 'dsh-session', channel: 'desktop',
  })).sourceId
  const reopen = async () => {
    db.close()
    ;({ db } = await openDatabase({ file }))
  }
  const end = { type: 'turn/end' }
  const pending = () => {
    const receipt = observeContinuation(db, { ...origin, latestUserSource: null }, end)
    const revision = receipt.pendingRevision ?? receipt.pendingTask
    assert.ok(revision)
    return revision
  }
  const replay = (key, id) => observeContinuation(db, { ...origin, latestUserSource: id }, { type: 'pressure' }, key)
  const ask = () => read('suggest').suggestion
  const start = () => {
    const session = { id: origin.sessionId }
    const monitor = new HostContextMonitor(() => {}, () => overflowJournal(db, origin))
    monitor.step({ session })
    return monitor.beforeRequest(session, { purpose: 'chat', provider: 'test', model: 'm',
      messages: [{ role: 'user', content: 'synthetic rejection' }] })
  }
  const overflow = { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
  saveMode('ask')
  await capture('核对接续测试一。')
  const point = observeContinuation(db, origin, end).id
  assert.equal(ask(), point)
  assert.equal(read('claim', point).replayed, false)
  if (process.argv.includes('--receiver')) {
    ensureProject(db, { projectId: 'task', canonicalName: '测试' })
    bindSession(db, { projectId: 'task', bindingId: 'moved', platform: 'desktop',
      sessionRef: target.sessionId, grantGeneration: 'temporary' })
    unbindSession(db, { bindingId: 'moved' })
    await reopen()
    assert.equal(read('status').canSave, false)
    for (const action of ['preview','claim','receipts']) {
      assert.throws(() => read(action, point), /E_CONTINUATION_UNAVAILABLE/, 'retired reader: ' + action)
    }
    assert.deepEqual(read('list').items, [])
    assert.equal(ask(), null)
    assert.equal(read('cancel', point).cancelled, true)
    console.log('Retired receiver PASS: no read/claim/receipts after restart, cancellation remains available')
  } else {
    const queued = pending()
    const stale = start()
    assert.equal(read('cancel', point).cancelled, true)
    saveMode('ask')
    const next = await capture('新任务只读，禁止重新发送。')
    stale.observe(overflow)
    assert.equal(start().blocked, false)
    assert.equal(replay(queued, next), undefined, 'cancelled auto-save cannot borrow a new grant')
    await reopen()
    assert.equal(ask(), null)
    assert.deepEqual(read('list').items, [])
    for (const action of ['preview','claim','receipts']) assert.throws(() => read(action, point), /E_CONTINUATION_UNAVAILABLE/)
    const beforePause = pending()
    saveMode('paused')
    saveMode('ask')
    assert.equal(replay(beforePause, next), undefined, 'a pause invalidates deferred capture')
    const fresh = pending()
    const active = replay(fresh, next)
    assert.equal(active.id, ask())
    assert.equal(replay(fresh, next).id, active.id)
    start().observe(overflow)
    await reopen()
    assert.equal(start().blocked, true)
    assert.equal(ask(), active.id)
    const core = new Core({ db, dataDir: dir, config: {} })
    const fact = await core.remember({ kind: 'fact', statement: '新任务只读，禁止重新发送。', sourceIds: [next], disclosure: 'public' })
    await core.revise({ artifactId: fact.artifactId, statement: '新任务只读，禁止重新发送。', sourceIds: [next],
      refs: [fact.artifactId], disclosure: 'secret' })
    await reopen()
    assert.equal(ask(), null)
    assert.deepEqual(read('list').items, [])
    for (const action of ['preview','claim','receipts']) assert.throws(() => read(action, active.id), /E_CONTINUATION_UNAVAILABLE/)
    assert.doesNotMatch(JSON.stringify(db.all("SELECT * FROM operations WHERE tool LIKE 'continuation-%' OR tool LIKE 'ctx-%'")), /新任务只读|synthetic rejection/)
    console.log('Deferred capture PASS: cancelled and paused callbacks fenced, fresh save idempotent, overflow persists, revoked source hidden')
  }
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

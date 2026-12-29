import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../packages/core/dist/index.js'
import { desktopContinuation, overflowJournal } from '../dist/lib/desktop-continuation.js'
import { observeChatStream } from '../dist/lib/context-recovery.js'
import { HostContextMonitor } from '../dist/lib/context-pressure.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-overflow-revision-'))
const file = join(dir, 'memory.sqlite3')
let { db } = await openDatabase({ file })
try {
  const access = { ownerId: 'owner', personaHash: 'persona', stableUserId: 'personal', contactId: null,
    sessionId: 'private-session', now: Date.now(), projectCurrent: () => true }
  const mode = mode => desktopContinuation(db, access, { action: 'policy', mode })
  const journal = () => overflowJournal(db, access)
  const stream = text => {
    const session = { id: access.sessionId }
    const monitor = new HostContextMonitor(() => {}, journal)
    monitor.step({ session })
    return monitor.beforeRequest(session, { purpose: 'chat', provider: 'local', model: 'm',
      messages: [{ role: 'user', content: 'private-text-' + text }] })
  }
  const reject = { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
  const success = { type: 'finish', reason: { kind: 'stop' } }
  const reopen = async () => {
    db.close()
    ;({ db } = await openDatabase({ file }))
  }
  mode('save')
  const staleFailure = stream('old')
  const staleSuccess = stream('late')
  const writer = journal()
  stream('known').observe(reject)
  mode('paused')
  assert.equal(journal(), undefined)
  mode('save')
  stream('fresh').observe(reject)
  staleFailure.observe(reject)
  const unknownBlocked = stream('old').blocked
  writer.append(writer.after, 'a'.repeat(64))
  const staleWriter = journal().failures.has('a'.repeat(64))
  staleSuccess.observe(success)
  const knownBlocked = stream('known').blocked
  const freshBlocked = stream('fresh').blocked
  await reopen()
  assert.deepEqual({ unknownBlocked, knownBlocked, freshBlocked, staleWriter },
    { unknownBlocked: false, knownBlocked: true, freshBlocked: true, staleWriter: false },
    'old failure, late success and cached writer must not borrow a resumed grant')
  assert.equal(stream('old').blocked, false)
  assert.equal(stream('known').blocked, true)
  assert.equal(stream('fresh').blocked, true)
  const changed = stream('changed')
  mode('ask')
  changed.observe(success)
  assert.equal(stream('fresh').blocked, true)
  const valid = stream('shorter')
  mode('ask')
  valid.observe(success)
  await reopen()
  assert.equal(stream('fresh').blocked, false)
  assert.equal(stream('known').blocked, false)
  const rows = db.all("SELECT * FROM operations WHERE tool IN ('ctx-overflow','ctx-progress') ORDER BY rowid")
  assert.deepEqual(rows.map(row => row.tool), ['ctx-overflow', 'ctx-overflow', 'ctx-progress'])
  assert.doesNotMatch(JSON.stringify(rows), /private-text|private-session/)
  const refusal = Object.assign(new Error('private-refusal'), { code: 'CONTEXT_WINDOW_EXCEEDED' })
  const direct = stream('no-finish')
  await assert.rejects(async () => {
    for await (const chunk of observeChatStream(() => { throw refusal }, direct)) assert.fail(String(chunk))
  }, error => error === refusal)
  direct.observe(reject)
  await reopen()
  assert.equal(stream('no-finish').blocked, true)
  assert.equal(stream('different').blocked, false)
  const records = db.all("SELECT * FROM operations WHERE tool='ctx-overflow'")
  assert.equal(records.length, 3, 'one additional refusal despite late finish after exception')
  assert.doesNotMatch(JSON.stringify(records), /private-text|private-refusal|private-session/)
  // Different wrappers for one session share the same durable journal. An old
  // success must not acknowledge a refusal it couldn't have observed.
  const late = stream('slow')
  const sibling = stream('peer')
  stream('newest').observe(reject)
  sibling.observe(reject)
  late.observe(success)
  await reopen()
  assert.equal(stream('newest').blocked, true, 'late success erased a newer overflow after restart')
  assert.equal(stream('peer').blocked, true, 'both independent refusals must survive')
  assert.equal(stream('no-finish').blocked, true)
  const cached = journal()
  const key = 'b'.repeat(64)
  cached.append(cached.after, key)
  cached.append(cached.after, key)
  assert.equal(db.get("SELECT COUNT(*) n FROM operations WHERE tool='ctx-overflow' AND args_hash=?", [key]).n, 1)
  cached.append(cached.after)
  assert.ok(journal().failures.has(key), 'a stale writer cannot clear newer failures')
  stream('real-progress').observe(success)
  await reopen()
  assert.equal(stream('newest').blocked, false)
  assert.equal(stream('peer').blocked, false)
  assert.equal(journal().failures.size, 0)
  // Keep one monitor alive across another wrapper's progress and a database reopen.
  const session = { id: access.sessionId }
  const monitor = new HostContextMonitor(() => {}, journal)
  monitor.step({ session })
  const live = text => monitor.beforeRequest(session, { purpose: 'chat', provider: 'local', model: 'm',
    messages: [{ role: 'user', content: 'private-text-' + text }] })
  live('shared').observe(reject)
  assert.equal(live('shared').blocked, true)
  assert.equal(stream('shared').blocked, true)
  const early = stream('too-early')
  stream('another').observe(reject)
  early.observe(success)
  assert.equal(live('shared').blocked, true, 'uncommitted progress is not a release')
  stream('advanced').observe(success)
  await reopen()
  assert.equal(stream('shared').blocked, false)
  assert.equal(live('shared').blocked, false, 'a live monitor must see committed progress from a sibling')
  stream('shared').observe(reject)
  assert.equal(live('shared').blocked, true, 'a later refusal must still win')
  stream('advanced-again').observe(success)
  assert.equal(live('shared').blocked, false)
  const duplicate = live('same')
  stream('same').observe(reject)
  duplicate.observe(reject)
  assert.equal(live('same').blocked, true)
  stream('next').observe(success)
  assert.equal(live('same').blocked, false, 'duplicate refusal should follow the original durable row')
  // Progress in another scope, or a journal write failure, cannot release a local refusal.
  const original = journal()
  let reading = { ...original, append: () => { throw Error('storage offline') } }
  const fallback = new HostContextMonitor(() => {}, () => reading)
  fallback.step({ session })
  const request = { purpose: 'chat', provider: 'local', model: 'm', messages: [{ role: 'user', content: 'offline' }] }
  fallback.beforeRequest(session, request).observe(reject)
  reading = { ...original, after: original.after + 1 }
  assert.equal(fallback.beforeRequest(session, request).blocked, true)
  live('scoped').observe(reject)
  mode('paused')
  mode('save')
  stream('new-grant').observe(success)
  assert.equal(live('scoped').blocked, true, 'another grant cannot clear a local refusal')
  console.log('Overflow revision PASS: stale success, refusal and writer fenced; restart, policy change, idempotent save and progress')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

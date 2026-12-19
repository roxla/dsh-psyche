import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPersonaInitService, initPathsOf, openDatabase } from 'dsh-psyche-core'
import { checkQqBusiness, QqBusinessLifecycle } from '../dist/lib/qq-business-lifecycle.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-qq-persona-gate-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3') })
const persona = createPersonaInitService({ dataDir: dir, db })
const inputs = {
  enabled: true, paused: false, ready: false, agents: true, toolGuard: true,
  restorePending: () => restorePending,
  persona: () => persona.status().snapshot,
}
let restorePending = false
const gate = new QqBusinessLifecycle(() => checkQqBusiness(inputs))
let starts = 0
let stops = 0
let current
let pendingStop
const start = (allow) => {
  starts += 1
  current = allow
  return async () => { stops += 1; await pendingStop }
}

try {
  await gate.reconcile(start)
  assert.equal(starts, 0)
  inputs.ready = true
  assert.deepEqual(gate.status(), { reason: 'persona-uninitialized' })
  await gate.reconcile(start)
  assert.equal(starts, 0)

  persona.startCustom({ name: '测试人格', identity: '对话尊重边界并以当前会话的明确授权为依据。'.repeat(12) })
  await Promise.all([gate.reconcile(start), gate.reconcile(start)])
  assert.equal(starts, 1)
  const first = current
  assert.equal(first(), true)

  restorePending = true
  assert.equal(first(), false)
  let release
  pendingStop = new Promise((resolve) => { release = resolve })
  const stopping = gate.reconcile(start)
  restorePending = false
  const starting = gate.reconcile(start)
  assert.equal(first(), false)
  assert.equal(starts, 1)
  release()
  await Promise.all([stopping, starting])
  assert.equal(starts, 2)
  assert.equal(stops, 1)

  appendFileSync(initPathsOf(dir).identity, '\n原文已改变。', 'utf8')
  assert.deepEqual(gate.status(), { reason: 'persona-identity-drift' })
  assert.equal(current(), false)
  await gate.reconcile(start)
  assert.equal(stops, 2)
  persona.acceptDrift()
  inputs.toolGuard = false
  await gate.reconcile(start)
  assert.equal(starts, 2)
  inputs.toolGuard = true
  await gate.reconcile(start)
  assert.equal(starts, 3)
  await gate.dispose()
  assert.equal(current(), false)
  assert.equal(stops, 3)
  await gate.reconcile(start)
  assert.equal(starts, 3)
} finally {
  await gate.dispose()
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
console.log('[qq-persona-business-gate] development checks passed')

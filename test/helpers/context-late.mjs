// Isolated profile probe. Exercise the shipped monitor with a real host Session
// and controlled late callbacks; no tool or external provider is dispatched.
import assert from 'node:assert/strict'

export async function lateEvents(HostContextMonitor, session) {
  const journal = []
  const monitor = new HostContextMonitor(() => {}, () => ({
    scope: 'fixture', after: 0, failures: new Set(), append: (_, key) => journal.push(key ? 'overflow' : 'progress'),
  }))
  const request = text => ({ purpose: 'chat', provider: 'smoke', model: 'smoke', messages: [{ role: 'user', content: text }] })
  const error = { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
  const stop = { type: 'finish', reason: { kind: 'stop' } }
  const start = (target, turn, seq) => monitor.event(target, { type: 'turn/start', seq, data: { turn } })
  const original = { session }
  start(session, 1, 1)
  monitor.step(original)
  const old = monitor.beforeRequest(session, request('old'))
  const fresh = { session }
  monitor.step(fresh)
  old.observe(error)
  assert.equal(journal.length, 0)
  const pending = monitor.beforeRequest(session, request('late'))
  const pendingStop = monitor.beforeRequest(session, request('stop'))
  start(session, 2, 10)
  pendingStop.observe(stop)
  pending.observe(error)
  assert.deepEqual(journal, [], 'retired streams changed the current journal')
  const current = monitor.beforeRequest(session, request('same'))
  current.observe(error)
  const before = monitor.latest
  monitor.event(session, { type: 'turn/end', seq: 15, data: { turn: 1 } })
  monitor.event(session, { type: 'tool/result', seq: 16, data: { turn: 1, step: 1 } })
  assert.equal(monitor.latest, before, 'late turn and tool receipts must not publish a fresh reading')
  const other = { id: 'another-session' }
  monitor.step({ session: other })
  start(other, 2, 10)
  assert.equal(monitor.beforeRequest(other, request('same')).blocked, false)
  assert.equal(monitor.beforeRequest(session, request('same')).blocked, true)
  start(session, 1, 1)
  const next = monitor.beforeRequest(session, request('changed'))
  assert.equal(next.blocked, false)
  next.observe(stop)
  assert.deepEqual(journal, ['overflow', 'progress'])
  // The newest stream can finish successfully after another route has
  // reported overflow. That success started too early to clear this refusal.
  for (const kind of ['stop', 'tool-calls']) {
    const local = new HostContextMonitor(() => {})
    local.step(fresh)
    const begin = text => local.beforeRequest(session, request(text))
    const long = begin('oversized')
    const concurrent = begin('shorter')
    long.observe(error)
    concurrent.observe({ type: 'finish', reason: { kind } })
    assert.equal(begin('oversized').blocked, true, kind + ' cleared an unseen refusal')
    const recovery = begin('edited after refusal')
    assert.equal(recovery.blocked, false)
    recovery.observe(stop)
    assert.equal(begin('oversized').blocked, false, 'later progress must release the refusal')
  }
  return true
}

import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { OpLogger } from 'dsh-psyche-core'
import { createLoadDiagnostics, startupDiagnostics } from '../dist/lib/load-diagnostics.js'

const log = new OpLogger()
const sink = []
const diagnostics = createLoadDiagnostics(log, {
  warn(message) { sink.push(message) },
  error() { throw new Error('host unavailable') },
})
const clock = mock.method(Date, 'now', () => 1000)
try {
  const warn = code => diagnostics.report('原话召回', 'lookup-failed', '跳过原话注入',
    Object.assign(new Error('sample-secret'), { code }))
  for (let i = 0; i < 20; i++) {
    warn('EACCES')
    warn('SQLITE_BUSY')
    warn('sample-secret')
  }
  assert.equal(sink.length, 3)
  assert.equal(log.entries().length, 3)
  assert.doesNotMatch(JSON.stringify([sink, log.entries()]), /sample-secret/)
  clock.mock.mockImplementation(() => 31000)
  warn('EACCES')
  assert.equal(sink.length, 4)
  clock.mock.mockImplementation(() => 1)
  warn('EACCES')
  assert.equal(sink.length, 5)
  diagnostics.reset('原话召回')
  warn('EACCES')
  assert.equal(sink.length, 6)
  const failed = { status: 'unavailable', reason: 'identity_read_failed' }
  diagnostics.persona(failed)
  diagnostics.persona(failed)
  diagnostics.persona({ status: 'ready' })
  diagnostics.persona(failed)
  assert.equal(sink.length, 8)
  diagnostics.report('人格校验', 'inspect-failed', '暂停运行', new SyntaxError('sample-secret'))
  diagnostics.report('记忆复核', 'validation-failed', '阻止发送')
  assert.deepEqual(startupDiagnostics(log).map(item => item.message), ['inspect-failed · invalid-format · 暂停运行'])
  log.clear()
  diagnostics.reset()
  warn('EACCES')
  assert.equal(log.entries().length, 1)
} finally {
  clock.mock.restore()
}
console.log('Load diagnostics PASS: alternating codes, recovery, rollback, redaction, host failure and purge')

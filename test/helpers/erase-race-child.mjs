import { once } from 'node:events'
import assert from 'node:assert/strict'
import { openDatabase } from '../../packages/core/dist/adapter.js'
import { claimErase, completeErase, eraseProofDigest, eraseSourceContent, failErase } from '../../packages/core/dist/external-source-erase.js'

const [file, driverPreference, sourceId, by, point] = process.argv.slice(2)
const { db } = await openDatabase({ file, driverPreference })
try {
  const options = { sourceId, by, now: new Date('2026-12-18T00:00:00Z') }
  const claim = claimErase(db, options)
  assert.ok(claim)
  const attempt = { ...options, attempt: claim.eraseEventId }
  if (point === 'before-commit') {
    // Suspend inside the outer write transaction after the cleanup and FTS
    // checkpoint. No test hook or timer is installed in the production path.
    db.transaction(() => {
      eraseSourceContent(db, attempt)
      assert.equal(db.get('SELECT text FROM sources WHERE source_id=?', [sourceId]).text, '[erased]')
      process.send(point)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000)
      throw new Error('parent did not interrupt cleanup')
    }, { important: true })
  } else {
    const proof = point === 'after-commit' ? eraseSourceContent(db, attempt) : null
    const resume = once(process, 'message')
    process.send(point)
    await resume
    assert.throws(() => failErase(db, { ...attempt, stage: 'late', errorCode: 'E_BUSY' }), /E_ERASE_NOT_PENDING/)
    assert.throws(() => eraseSourceContent(db, attempt), /E_ERASE_NOT_PENDING/)
    if (proof) assert.throws(() => completeErase(db, {
      ...attempt, proofDigest: eraseProofDigest(proof),
    }), /E_ERASE_NOT_PENDING/)
  }
} finally {
  db.close()
  process.disconnect()
}

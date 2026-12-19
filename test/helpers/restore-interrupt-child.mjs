// Process-local barrier immediately after the real filesystem rename. The
// restore code and journal are identical to an ordinary startup.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { applyPendingRestore, readRestoreJournal } from '../../dist/lib/restore.js'

const [dataDir, point] = process.argv.slice(2)
const journal = readRestoreJournal(dataDir)
if (!process.send || journal?.phase !== 'pending') throw new Error('missing isolated restore fixture')
const rename = fs.renameSync
fs.renameSync = (from, to) => {
  rename(from, to)
  const movedOld = from === journal.targetPath && to === journal.oldPath
  const installed = from === journal.stagingPath && to === journal.targetPath
  const validated = point === 'validated' && readRestoreJournal(dataDir)?.phase === 'validated'
  if ((point === 'old' && movedOld) || (point === 'installed' && installed) || validated) {
    process.send(point)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000)
    throw new Error('parent did not interrupt restore')
  }
}
syncBuiltinESMExports()
applyPendingRestore({ dataDir })
throw new Error('missed restore barrier')

import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { Db } from './adapter.js'
import { createArchive, verifyArchive } from './archive.js'
import { readCounters } from './ops.js'
import type { ArchiveJob } from './owner-archive.js'

function snapshotCounts(file: string): Record<string, number> {
  const handle = new DatabaseSync(file, { readOnly: true })
  try {
    const db = new Db({ driver: 'node:sqlite', file, handle: handle as unknown as Db['handle'] })
    return { ...readCounters(db) }
  } finally {
    handle.close()
  }
}

const { file, ...job } = workerData as ArchiveJob
const db = new DatabaseSync(file, { readOnly: true })
try {
  const archive = createArchive({ ...job, db, counts: snapshotCounts, kind: 'backup', driver: 'node:sqlite' })
  if (!verifyArchive(archive.file).ok) throw new Error('E_ARCHIVE_VERIFICATION')
  parentPort!.postMessage(archive)
} finally {
  db.close()
}

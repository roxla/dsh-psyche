import { linkSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { Db } from './adapter.js'
import { pruneArchives, type ArchiveResult } from './archive.js'

interface OwnerArchiveOptions {
  db: Db
  dataDir: string
  version: string
  algorithmVersion: string
  signal: AbortSignal
  isCurrent(): boolean
}

export interface ArchiveJob {
  file: string
  dataDir: string
  outDir: string
  schemaVersion: number
  version: string
  algorithmVersion: string
}

function stageArchive(job: ArchiveJob, signal: AbortSignal): Promise<ArchiveResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./owner-archive-worker.js', import.meta.url), { workerData: job })
    let result: ArchiveResult | undefined
    let failure: Error | undefined
    const stop = () => { void worker.terminate() }
    signal.addEventListener('abort', stop, { once: true })
    worker.once('message', (archive: ArchiveResult) => { result = archive })
    worker.once('error', error => { failure = error })
    // Wait for file handles to close before cleaning the private staging directory.
    worker.once('exit', code => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(new Error('E_OWNER_RESULT_EXPIRED'))
      else if (code || failure || !result) reject(failure ?? new Error('E_ARCHIVE_WORKER'))
      else resolve(result)
    })
    if (signal.aborted) stop()
  })
}

// These journals are append-only. Discard a snapshot if a privacy decision
// or an artifact revision raced its creation, including from a separate CLI.
function privacyStamp(db: Db): string {
  return JSON.stringify(db.get(`SELECT
    (SELECT max(rowid) FROM artifact_revisions) AS revision,
    (SELECT max(event_id) FROM external_source_deletion_events) AS withdrawal,
    (SELECT max(erase_event_id) FROM external_source_erase_events) AS erasure,
    (SELECT max(id) FROM topic_follow_events) AS topic`))
}

const exporting = new Set<string>()

export async function createOwnerArchive(options: OwnerArchiveOptions): Promise<ArchiveResult> {
  const { db, dataDir, version, algorithmVersion, signal, isCurrent } = options
  if (signal.aborted || !isCurrent()) throw new Error('E_OWNER_RESULT_EXPIRED')
  if (exporting.has(dataDir)) throw new Error('E_ARCHIVE_BUSY')
  const stamp = privacyStamp(db)
  const destination = join(dataDir, 'exports')
  mkdirSync(destination, { recursive: true })
  const outDir = mkdtempSync(join(destination, '.staging-'))
  exporting.add(dataDir)
  try {
    const result = await stageArchive({
      file: db.file, schemaVersion: db.userVersion(), version, algorithmVersion, dataDir, outDir,
    }, signal)
    const file = join(destination, basename(result.file))
    if (signal.aborted || !isCurrent()) throw new Error('E_OWNER_RESULT_EXPIRED')
    db.transaction(() => {
      if (stamp !== privacyStamp(db)) throw new Error('E_ARCHIVE_PRIVACY_CHANGED')
      if (signal.aborted || !isCurrent()) throw new Error('E_OWNER_RESULT_EXPIRED')
      // Publish atomically without overwriting an existing export from the same second.
      linkSync(result.file, file)
    })
    pruneArchives(destination, 5)
    return { ...result, file }
  } finally {
    exporting.delete(dataDir)
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3 })
  }
}

import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Db } from './adapter.js'

export function snapshotSchema(db: Db, version: number, errorCode: string): string {
  const root = join(dirname(db.file), '.schema-backups')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const backupFile = join(mkdtempSync(join(root, `v${version}-`)), 'memory.sqlite3')
  db.run('VACUUM INTO ?', [backupFile])
  const fd = openSync(backupFile, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
  db.run('ATTACH DATABASE ? AS before_schema_upgrade', [backupFile])
  try {
    if (db.pragma('before_schema_upgrade.user_version') !== version || db.pragma('before_schema_upgrade.quick_check') !== 'ok') {
      throw new Error(errorCode)
    }
  } finally { db.exec('DETACH DATABASE before_schema_upgrade') }
  return backupFile
}

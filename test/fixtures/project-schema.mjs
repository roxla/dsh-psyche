import { DatabaseSync } from 'node:sqlite'
import { Db, MIGRATIONS } from 'dsh-psyche-core'
import { migrateGroupAccountReceipts } from '../../packages/core/dist/group-account-receipts.js'

// Build an empty project database through the requested historical migration.
// Replaying only SQL would skip the v50 account rebuild.
export function projectDatabaseAt(file, version) {
  if (version !== 55 && version !== 56) throw new Error('Unsupported project fixture version')
  const db = new Db({ handle: new DatabaseSync(file), file, driver: 'node:sqlite' })
  try {
    db.applyBasePragmas()
    if (db.userVersion() !== 0) throw new Error('Project fixture requires a fresh database')
    const now = new Date().toISOString()
    for (const step of MIGRATIONS) {
      if (step.version > version) break
      if (step.rebuild === 'group-account-receipts') {
        migrateGroupAccountReceipts(db, { name: step.name, fresh: true })
        continue
      }
      db.transaction(() => {
        db.exec(step.sql)
        step.seed?.(db, now)
        db.run('INSERT INTO schema_migrations(version,name,applied_at) VALUES (?,?,?)', [step.version, step.name, now])
        db.exec(`PRAGMA user_version=${step.version}`)
      })
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

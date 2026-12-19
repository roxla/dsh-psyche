import { DatabaseSync } from 'node:sqlite'
import { Db, type DbLogger } from '../../packages/core/dist/adapter.js'
import { MIGRATIONS } from '../../packages/core/dist/schema.js'

export function openHistoricalDb(file: string, version: number, logger?: DbLogger): Db {
  const db = new Db({ file, logger, driver: 'node:sqlite', handle: new DatabaseSync(file) })
  db.applyBasePragmas()
  for (const step of MIGRATIONS) {
    if (step.version > version) break
    if (step.rebuild) throw new Error('Historical fixture must precede the managed rebuild')
    db.transaction(() => {
      db.exec(step.sql)
      const now = new Date().toISOString()
      step.seed?.({ run: (sql, params) => db.run(sql, params as never) }, now)
      db.run('INSERT INTO schema_migrations(version,name,applied_at) VALUES (?,?,?)', [step.version, step.name, now])
      db.exec(`PRAGMA user_version=${step.version}`)
    })
  }
  return db
}

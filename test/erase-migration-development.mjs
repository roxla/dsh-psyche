import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from 'dsh-psyche-core'

const directory = mkdtempSync(join(tmpdir(), 'psyche-erase-guard-'))
const file = join(directory, 'memory.sqlite3')
try {
  const initial = await openDatabase({ file })
  initial.db.exec(`DROP INDEX uq_erasure_completion;
    DELETE FROM schema_migrations WHERE version>=66;
    PRAGMA user_version=65;
    CREATE TRIGGER fail_erase_schema BEFORE INSERT ON schema_migrations WHEN NEW.version=66
      BEGIN SELECT RAISE(ABORT,'erasure migration rollback'); END`)
  initial.db.close()
  await assert.rejects(openDatabase({ file }), /erasure migration rollback/)
  const before = new DatabaseSync(file)
  assert.equal(before.prepare('PRAGMA user_version').get().user_version, 65)
  assert.equal(before.prepare("SELECT 1 FROM sqlite_master WHERE name='uq_erasure_completion'").get(), undefined)
  before.exec('DROP TRIGGER fail_erase_schema')
  before.close()
  const next = await openDatabase({ file })
  assert.equal(next.db.userVersion(), 66)
  assert.equal(next.db.get("SELECT COUNT(*) n FROM pragma_index_list('external_source_erase_events') WHERE name='uq_erasure_completion' AND [unique]=1 AND partial=1").n, 1)
  const snapshot = new DatabaseSync(next.applied[0].backupFile, { readOnly: true })
  assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, 65)
  assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  snapshot.close()
  next.db.close()
  console.log('Erasure v66 migration PASS: rollback, snapshot and partial uniqueness')
} finally {
  rmSync(directory, { recursive: true, force: true })
}

import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { beginErase, eraseSourceContent, failErase, openDatabase, requestErase } from 'dsh-psyche-core'

const tool = fileURLToPath(new URL('../tools/psyche-source.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'psyche-source-cli-'))
const owner = process.platform === 'win32'
  ? /S-1-5-[\d-]+/.exec(execFileSync('whoami', ['/user'], { encoding: 'utf8' }))?.[0]
  : String(process.getuid())
assert.ok(owner, 'test requires a real local OS identity')

const run = (command, dataDir, ...args) => spawnSync(process.execPath, [tool, command, '--data-dir', dataDir, ...args], {
  encoding: 'utf8',
  timeout: 30_000,
})
const confirmedOwner = ['--owner', owner]
let passed = 0
let failed = 0
function check(name, verify) {
  try { verify(); passed += 1; console.log(`ok ${name}`) }
  catch (error) { failed += 1; console.error(`FAIL ${name}: ${error.message}`) }
}

try {
  const missingCases = [
    ['未知命令不建目录', 'unknown', 2, []],
    ['只读列表不建目录', 'list', 2, []],
    ['缺 Owner 不建目录', 'delete', 2, ['--source', 'src_example', '--yes']],
    ['错误 Owner 不建目录', 'purge', 2, ['--owner', 'wrong-owner', '--yes']],
    ['缺删除来源不建目录', 'delete', 2, [...confirmedOwner, '--yes']],
    ['purge 预览不建目录', 'purge', 0, confirmedOwner],
    ['record 预览不读取内容文件', 'record', 0, [...confirmedOwner, '--source', 'src_example', '--kind', 'file', '--scope', 'personal', '--provenance', 'fixture', '--disclosure', 'private', '--content-file', join(dir, 'absent.txt')]],
    ['erase 缺二次确认不建目录', 'erase', 2, [...confirmedOwner, '--source', 'src_example']],
    ['已确认写入要求现有数据库', 'purge', 2, [...confirmedOwner, '--yes']],
  ]
  for (const [name, command, status, args] of missingCases) {
    const dataDir = join(dir, `missing-${passed + failed}`)
    check(name, () => {
      assert.equal(run(command, dataDir, ...args).status, status)
      assert.equal(existsSync(dataDir), false, 'CLI created a directory or database')
    })
  }

  const legacy = mkdtempSync(join(dir, 'legacy-'))
  const legacyFile = join(legacy, 'memory.sqlite3')
  const fixture = new DatabaseSync(legacyFile)
  fixture.exec('CREATE TABLE user_marker (value TEXT); INSERT INTO user_marker VALUES (\'legacy\');')
  fixture.close()
  const before = readFileSync(legacyFile)
  const legacyCases = [
    ['读取旧库列表不触发迁移', 'list', 2, []],
    ['原库的错误身份不触发迁移', 'delete', 2, ['--owner', 'wrong-owner', '--source', 'src_example', '--yes']],
    ['预览保留原库字节及目录内容', 'purge', 0, confirmedOwner],
    ['缺网页地址报参数错误', 'import-web', 2, [...confirmedOwner, '--yes']],
    ['记忆预览识别缺失的来源字段值', 'remember-web', 2, [...confirmedOwner, '--source', '--statement', 'fixture']],
    ['非法字幕地址不触发迁移', 'import-subtitles', 2, [...confirmedOwner, '--url', 'file:///fixture', '--subtitle-file', join(dir, 'missing.srt'), '--yes']],
    ['文件未读取成功不触发迁移', 'record', 2, [...confirmedOwner, '--source', 'src_example', '--kind', 'file', '--scope', 'personal', '--provenance', 'fixture', '--disclosure', 'private', '--content-file', join(dir, 'missing.txt'), '--yes']],
  ]
  for (const [name, command, status, args] of legacyCases) {
    check(name, () => {
      assert.equal(run(command, legacy, ...args).status, status)
      assert.deepEqual(readdirSync(legacy), ['memory.sqlite3'])
      assert.deepEqual(readFileSync(legacyFile), before, 'CLI mutated the legacy database')
    })
  }

  const data = mkdtempSync(join(dir, 'current-'))
  const file = join(data, 'memory.sqlite3')
  const { db } = await openDatabase({ file })
  db.close()
  const srt = join(dir, 'fixture.srt')
  writeFileSync(srt, '1\n00:00:01,000 --> 00:00:03,000\n这里是用于验证字幕导入的当地植物观察说明。\n')
  const flags = [...confirmedOwner, '--url', 'https://example.com/fixture', '--subtitle-file', srt]
  check('有效的字幕预览不登记', () => {
    assert.equal(run('import-subtitles', data, ...flags).status, 0)
    const db = new DatabaseSync(file, { readOnly: true })
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM external_sources').get().n, 0) }
    finally { db.close() }
  })
  let sourceId
  check('确认后的有效字幕仍可导入', () => {
    const result = run('import-subtitles', data, ...flags, '--yes')
    assert.equal(result.status, 0, result.stderr)
    sourceId = JSON.parse(result.stdout.trim()).sourceId
    const db = new DatabaseSync(file, { readOnly: true })
    try { assert.equal(db.prepare('SELECT scope FROM external_sources WHERE source_id=?').get(sourceId)?.scope, 'personal') }
    finally { db.close() }
  })
  check('只读列表仍可显示当前库的来源', () => {
    assert.ok(sourceId)
    const result = run('list', data, '--kind', 'file')
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.includes(sourceId))
  })
  check('确认后的逻辑删除仍走原有来源治理', () => {
    assert.ok(sourceId)
    assert.equal(run('delete', data, ...confirmedOwner, '--source', sourceId, '--yes').status, 0)
    const db = new DatabaseSync(file, { readOnly: true })
    try { assert.equal(db.prepare('SELECT action FROM external_source_deletion_events WHERE source_id=?').get(sourceId)?.action, 'delete') }
    finally { db.close() }
  })
  const startErase = () => promisify(execFile)(process.execPath, [
    tool, 'erase', '--data-dir', data, ...confirmedOwner, '--source', sourceId,
    '--confirm', sourceId, '--export-proof',
  ], { timeout: 30_000 })
  const outputs = await Promise.all([startErase(), startErase()])
  check('两个独立 CLI 进程仅完成并导出一次', () => {
    assert.equal(outputs.filter(result => result.stdout.includes('proof exported')).length, 1)
    assert.equal(readdirSync(join(data, 'exports')).filter(name => name.startsWith('erase-proof-')).length, 1)
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM external_source_erase_events WHERE action='erased'").get().n, 1)
    } finally { db.close() }
  })
  check('真实 CLI 擦除后核对证明与只读清单', () => {
    const erased = run('erase', data, ...confirmedOwner, '--source', sourceId, '--confirm', sourceId, '--export-proof')
    assert.equal(erased.status, 0, erased.stderr)
    const list = run('list', data, '--kind', 'file', '--include-deleted')
    assert.equal(list.status, 0, list.stderr)
    assert.match(list.stdout, /erase: erased/)
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      assert.equal(db.prepare("SELECT stage FROM external_source_erase_events WHERE action='erased' AND source_id=?").get(sourceId)?.stage, 'verified-v3')
    } finally { db.close() }
  })
  check('文件丢失后重导同一证明，不补填未留存的 WAL 观测', () => {
    const folder = join(data, 'exports')
    const path = join(folder, readdirSync(folder)[0])
    const first = JSON.parse(readFileSync(path, 'utf8'))
    rmSync(path)
    const retry = run('erase', data, ...confirmedOwner, '--source', sourceId, '--confirm', sourceId, '--export-proof')
    assert.equal(retry.status, 0, retry.stderr)
    const restored = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(restored, { ...first, wal: null })
    assert.deepEqual(readdirSync(folder), [`erase-proof-${first.eraseEventId}.json`])
  })
  check('旧导出摘要异常时拒绝复用并保留现场', () => {
    const folder = join(data, 'exports')
    const path = join(folder, readdirSync(folder)[0])
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    saved.proof.ftsHits = 2
    writeFileSync(path, JSON.stringify(saved))
    const retry = run('erase', data, ...confirmedOwner, '--source', sourceId, '--confirm', sourceId, '--export-proof')
    assert.equal(retry.status, 2)
    assert.match(retry.stderr, /E_EXPORT_PROOF_CONFLICT/)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), saved)
    assert.equal(readdirSync(folder).length, 1)
  })
  const retryData = mkdtempSync(join(dir, 'resample-'))
  const retryDb = await openDatabase({ file: join(retryData, 'memory.sqlite3') })
  retryDb.db.close()
  const imported = run('import-subtitles', retryData, ...flags, '--yes')
  assert.equal(imported.status, 0, imported.stderr)
  const retryId = JSON.parse(imported.stdout.trim()).sourceId
  assert.equal(run('delete', retryData, ...confirmedOwner, '--source', retryId, '--yes').status, 0)
  const originalFile = join(dir, 'original.txt')
  const { db: partial } = await openDatabase({ file: join(retryData, 'memory.sqlite3') })
  const original = partial.get('SELECT text FROM sources WHERE source_id=?', [retryId]).text
  try {
    const input = { sourceId: retryId, by: 'os:' + owner }
    requestErase(partial, input)
    beginErase(partial, input)
    eraseSourceContent(partial, input)
    failErase(partial, { ...input, stage: 'checkpoint1', errorCode: 'E_WAL_BUSY' })
  } finally { partial.close() }
  const verify = (...extra) => run('erase', retryData, ...confirmedOwner, '--source', retryId,
    '--confirm', retryId, '--export-proof', '--verify-original-file', ...extra)
  check('缺核验文件或与原文不匹配时不出具证明', () => {
    assert.equal(verify().status, 2)
    const wrong = verify(srt)
    assert.equal(wrong.status, 2)
    assert.match(wrong.stderr, /E_ERASE_ORIGINAL_MISMATCH/)
    assert.ok(!existsSync(join(retryData, 'exports')))
  })
  check('重新采样后核验并导出，原文不进入回执和输出', () => {
    writeFileSync(originalFile, original, 'utf8')
    const result = verify(originalFile)
    assert.equal(result.status, 0, result.stderr)
    const folder = join(retryData, 'exports')
    const receipt = readFileSync(join(folder, readdirSync(folder)[0]), 'utf8')
    assert.ok(JSON.parse(receipt).proof.ftsSamples > 0)
    assert.ok(!(receipt + result.stdout + result.stderr).includes(original))
    const reopened = new DatabaseSync(join(retryData, 'memory.sqlite3'), { readOnly: true })
    try {
      assert.equal(reopened.prepare("SELECT count(*) AS n FROM external_source_erase_events WHERE stage='resampled-original'").get().n, 1)
      assert.equal(reopened.prepare('SELECT text FROM sources WHERE source_id=?').get(retryId).text, '[erased]')
    } finally { reopened.close() }
  })
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`[source-cli-preflight] ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1

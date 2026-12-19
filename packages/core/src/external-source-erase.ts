/**
 * P5-R-3a 外部来源物理擦除（append-only 事件账本 + 受控维护）。
 *
 * 边界（P5-R-3 冻结设计）：
 * - 逻辑删除默认；物理擦除必须 Owner 显式请求，且 Source 已逻辑下线；
 * - 清理来源正文及能沿证据定位的派生正文和索引，保留来源身份和证据关系；
 * - 绕过 sources append-only 触发器时必须在同一事务内 DROP → UPDATE → 重建，并校验 DDL 哈希；
 * - 任何一步失败都保持逻辑下线，写 erase_failed，绝不记录 erased；
 * - erased 只能由读回验证全部通过后写入，证明摘要只进事件账本。
 */
import { createHash } from 'node:crypto'
import { bigramText, verifyFtsIndex } from './fts.js'
import { cleanEraseProjections, eraseProjectionsClean } from './erase-projections.js'
import type { Db } from './adapter.js'

export type EraseAction = 'erase_request' | 'erase_started' | 'erase_failed' | 'erased'
export type EraseStatus = 'not_logically_deleted' | 'logical_deleted' | 'erase_pending' | 'erase_failed' | 'erased' | 'needs_verification'

export interface EraseEvent {
  eraseEventId: number
  sourceId: string
  action: EraseAction
  stage: string | null
  errorCode: string | null
  at: string
  by: string
  proofDigest: string | null
}

export interface EraseWriteOptions {
  sourceId: string
  by: string
  now?: Date
  attempt?: number
}

export interface EraseProof {
  sourceId: string
  contentSha256: string
  triggerDdlHash: string
  placeholder: string
  ftsSamples: number | null
  checkedVersions: number
  verification: 'source-and-linked-rows-v2'
  ftsHits: number | null
  ftsIntegrity: boolean
  at: string
}

const ERASED_PLACEHOLDER = '[erased]'
const OWNER_RE = /^os:[A-Za-z0-9_.:-]+$/

function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString()
}

function assertOwner(by: string): void {
  if (!OWNER_RE.test(by)) throw new Error('E_OWNER_UNVERIFIED')
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function rowToEvent(row: Record<string, unknown>): EraseEvent {
  return {
    eraseEventId: Number(row.erase_event_id),
    sourceId: String(row.source_id),
    action: String(row.action) as EraseAction,
    stage: row.stage === null || row.stage === undefined ? null : String(row.stage),
    errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    at: String(row.at),
    by: String(row.by),
    proofDigest: row.proof_digest === null || row.proof_digest === undefined ? null : String(row.proof_digest),
  }
}

export function latestEraseEvent(db: Db, sourceId: string): EraseEvent | null {
  const row = db.get<Record<string, unknown>>(
    `SELECT erase_event_id, source_id, action, stage, error_code, at, by, proof_digest
       FROM external_source_erase_events
      WHERE source_id = ?
      ORDER BY erase_event_id DESC
      LIMIT 1`, [sourceId])
  return row ? rowToEvent(row) : null
}

export function eraseStatusOf(db: Db, sourceId: string): EraseStatus {
  return inspectErase(db, sourceId).status
}

export interface EraseReceipt {
  sourceId: string
  eraseEventId: number
  at: string
  proof: EraseProof
  proofDigest: string
}

export function inspectErase(db: Db, sourceId: string): { status: EraseStatus; receipt?: EraseReceipt } {
  const deletion = db.get<{ action: string }>(
    `SELECT action FROM external_source_deletion_events
      WHERE source_id = ? ORDER BY event_id DESC LIMIT 1`, [sourceId])
  if (!deletion || (deletion.action !== 'delete' && deletion.action !== 'purge')) return { status: 'not_logically_deleted' }
  const latest = latestEraseEvent(db, sourceId)
  if (!latest) return { status: 'logical_deleted' }
  if (latest.action === 'erase_request' || latest.action === 'erase_started') return { status: 'erase_pending' }
  if (latest.action === 'erase_failed') {
    return { status: latest.errorCode === 'E_ERASE_SAMPLE_UNAVAILABLE' ? 'needs_verification' : 'erase_failed' }
  }
  const { stage, proofDigest, eraseEventId, at } = latest
  if (stage !== 'verified-v3' || !proofDigest) return { status: 'needs_verification' }
  const proof = readEraseProof(db, sourceId, latest)
  if (!proof) return { status: 'needs_verification' }
  return { status: 'erased', receipt: { sourceId, eraseEventId, at, proof, proofDigest } }
}

function insertEvent(db: Db, event: Omit<EraseEvent, 'eraseEventId'>): EraseEvent {
  const result = db.prepare(
    `INSERT INTO external_source_erase_events
       (source_id, action, stage, error_code, at, by, proof_digest)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(event.sourceId, event.action, event.stage, event.errorCode, event.at, event.by, event.proofDigest)
  const id = Number(result.lastInsertRowid ?? 0)
  return { ...event, eraseEventId: id }
}

export function requestErase(db: Db, options: EraseWriteOptions): EraseEvent {
  assertOwner(options.by)
  return db.transaction(() => requestInTransaction(db, options), { important: true })
}

function requestInTransaction(db: Db, options: EraseWriteOptions): EraseEvent {
  const status = eraseStatusOf(db, options.sourceId)
  if (status === 'not_logically_deleted') throw new Error('E_ERASE_REQUIRES_LOGICAL_DELETE')
  if (status === 'erased') throw new Error('E_ALREADY_ERASED')
  if (db.get(`SELECT 1 FROM external_source_erase_events WHERE source_id=? AND action='erased' AND stage='verified-v3'`, [options.sourceId])) {
    throw new Error('E_ERASE_PROOF_DRIFT')
  }
  // Reuse the canonical request across retries. A claim identifies one execution of that request.
  const prior = db.get<Record<string, unknown>>(`SELECT * FROM external_source_erase_events
    WHERE source_id=? AND action='erase_request' ORDER BY erase_event_id LIMIT 1`, [options.sourceId])
  if (prior) return rowToEvent(prior)
  const original = sourceContent(db, options.sourceId)
  if (original === ERASED_PLACEHOLDER) throw new Error('E_ORIGINAL_HASH_MISSING')
  const proofDigest = sha256(original)
  return insertEvent(db, {
    sourceId: options.sourceId,
    action: 'erase_request',
    stage: 'requested',
    errorCode: null,
    at: nowIso(options.now),
    by: options.by,
    proofDigest,
  })
}

const CLAIM_DURATION_MS = 120_000

function leaseAge(at: string, now?: Date): number {
  return (now?.getTime() ?? Date.now()) - Date.parse(at)
}

// Claim the maintenance pass under BEGIN IMMEDIATE. Its event ID fences late
// callbacks across CLI processes, including the checkpoint/VACUUM gap.
export function claimErase(db: Db, options: EraseWriteOptions): EraseEvent | null {
  assertOwner(options.by)
  return db.transaction(() => {
    const status = eraseStatusOf(db, options.sourceId)
    if (status === 'erased') return null
    if (status !== 'erase_pending') requestInTransaction(db, options)
    const last = latestEraseEvent(db, options.sourceId)
    if (last?.action === 'erase_started') {
      // An index checkpoint records progress, not a lease renewal.
      const attempt = latestAttempt(db, options.sourceId)
      const started = attempt?.stage === 'claim' ? attempt.at : last.at
      if ((attempt?.stage === 'claim' || last.stage?.startsWith('fts-v2/')) &&
          leaseAge(started, options.now) < CLAIM_DURATION_MS) return null
    }
    return insertEvent(db, { sourceId: options.sourceId, action: 'erase_started', stage: 'claim',
      errorCode: null, proofDigest: null, by: options.by, at: nowIso(options.now) })
  }, { important: true })
}

function latestAttempt(db: Db, sourceId: string): EraseEvent | null {
  const row = db.get<Record<string, unknown>>(
    `SELECT * FROM external_source_erase_events WHERE source_id=?
      AND (action<>'erase_started' OR stage IN ('started','claim')) ORDER BY erase_event_id DESC LIMIT 1`,
    [sourceId])
  return row ? rowToEvent(row) : null
}

function checkAttempt(db: Db, options: EraseWriteOptions): EraseEvent | null {
  const latest = latestAttempt(db, options.sourceId)
  if (options.attempt === undefined && latest?.stage !== 'claim') return null
  if (latest?.stage !== 'claim' || options.attempt !== latest.eraseEventId || options.by !== latest.by) {
    throw new Error('E_ERASE_ATTEMPT_EXPIRED')
  }
  const age = leaseAge(latest.at, options.now)
  if (!Number.isFinite(age) || age < 0 || age >= CLAIM_DURATION_MS) {
    throw new Error('E_ERASE_ATTEMPT_EXPIRED')
  }
  return latest
}

export function beginErase(db: Db, options: EraseWriteOptions): EraseEvent {
  assertOwner(options.by)
  return db.transaction(() => beginInTransaction(db, options), { important: true })
}

function beginInTransaction(db: Db, options: EraseWriteOptions): EraseEvent {
  const status = eraseStatusOf(db, options.sourceId)
  if (status !== 'erase_pending' && status !== 'erase_failed' && status !== 'needs_verification') throw new Error('E_ERASE_NOT_PENDING')
  if (latestEraseEvent(db, options.sourceId)?.stage === 'verified-v3') throw new Error('E_ERASE_PROOF_DRIFT')
  originalDigest(db, options.sourceId)
  // A claimed execution has already started. Appending a legacy start would
  // replace its fence and allow a second worker to claim the same request.
  const claim = checkAttempt(db, options)
  if (claim) return claim
  return insertEvent(db, {
    sourceId: options.sourceId,
    action: 'erase_started',
    stage: 'started',
    errorCode: null,
    at: nowIso(options.now),
    by: options.by,
    proofDigest: null,
  })
}

export function failErase(
  db: Db,
  options: EraseWriteOptions & { stage: string; errorCode: string },
): EraseEvent {
  assertOwner(options.by)
  return db.transaction(() => {
    const current = latestEraseEvent(db, options.sourceId)
    if (!current || current.action === 'erased') throw new Error('E_ERASE_NOT_PENDING')
    checkAttempt(db, options)
    return insertEvent(db, {
      sourceId: options.sourceId,
      action: 'erase_failed',
      stage: options.stage,
      errorCode: options.errorCode,
      at: nowIso(options.now),
      by: options.by,
      proofDigest: null,
    })
  }, { important: true })
}

export function completeErase(
  db: Db,
  options: EraseWriteOptions & { proofDigest: string },
): EraseEvent {
  assertOwner(options.by)
  return db.transaction(() => {
    if (eraseStatusOf(db, options.sourceId) !== 'erase_pending') throw new Error('E_ERASE_NOT_PENDING')
    if (!/^[0-9a-f]{64}$/u.test(options.proofDigest)) throw new Error('E_ERASE_INVALID_PROOF')
    const content = sourceContent(db, options.sourceId)
    const original = originalDigest(db, options.sourceId)
    if (sha256(content) === original) throw new Error('E_ERASE_ORIGINAL_PRESENT')
    checkAttempt(db, options)
    const verified = checkedIndex(db, options.sourceId)
    if (verified.samples === null) throw new Error('E_ERASE_SAMPLE_UNAVAILABLE')
    if (!currentRowsClean(db, options.sourceId, verified.versions)) throw new Error('E_ERASE_PROJECTION_CHANGED')
    if (latestEraseEvent(db, options.sourceId)?.proofDigest !== options.proofDigest) throw new Error('E_ERASE_INVALID_PROOF')
    const proofDigest = eraseProofDigest({
      sourceId: options.sourceId, contentSha256: original,
      triggerDdlHash: triggerDdlHash(eraseTriggerDdl(db)), placeholder: content,
      verification: 'source-and-linked-rows-v2', checkedVersions: verified.versions,
      ftsSamples: verified.samples, ftsHits: verified.samples === null ? null : 0, ftsIntegrity: true, at: verified.at,
    })
    if (verified.digest !== options.proofDigest || verified.digest !== proofDigest) throw new Error('E_ERASE_INVALID_PROOF')
    checkAttempt(db, options)
    return insertEvent(db, {
      sourceId: options.sourceId,
      action: 'erased',
      stage: 'verified-v3',
      errorCode: null,
      at: nowIso(options.now),
      by: options.by,
      proofDigest: options.proofDigest,
    })
  }, { important: true })
}

interface TriggerDdl {
  name: string
  sql: string
}

export function eraseTriggerDdl(db: Db): TriggerDdl[] {
  return db.all<TriggerDdl & Record<string, unknown>>(
    `SELECT name, sql FROM sqlite_master
      WHERE type = 'trigger' AND tbl_name = 'sources'
      ORDER BY name`,
  )
}

export function triggerDdlHash(ddl: TriggerDdl[]): string {
  return sha256(JSON.stringify(ddl.map(item => [item.name, item.sql])))
}

function sourceContent(db: Db, sourceId: string): string {
  const row = db.get<{ text: string }>('SELECT text FROM sources WHERE source_id = ?', [sourceId])
  if (!row || typeof row.text !== 'string') throw new Error('E_SOURCE_NOT_FOUND')
  return row.text
}

function ftsSamplesOf(text: string): string[] {
  const samples: string[] = []
  const compact = text.replace(/\s+/g, ' ').trim()
  const step = Math.max(1, Math.floor(compact.length / 8))
  for (let i = 0; i < compact.length && samples.length < 8; i += step) {
    const sample = compact.slice(i, i + 6)
    if (sample.length >= 2) samples.push(sample)
  }
  return [...new Set(samples)]
}

export function ftsIntegrityOk(db: Db): boolean {
  try {
    db.exec("INSERT INTO fts_index(fts_index) VALUES('integrity-check')")
    return true
  } catch {
    return false
  }
}

export function countFtsSamples(db: Db, text: string): { samples: number; hits: number } {
  const samples = ftsSamplesOf(text)
  let hits = 0
  const probe = db.prepare(`SELECT COUNT(*) AS n FROM fts_index
    WHERE instr(raw_text,?)>0 OR (?<>'' AND instr(bigram_text,?)>0)`)
  for (const sample of samples) {
    const tokens = bigramText(sample)
    const row = probe.get(sample, tokens, tokens) as { n: number }
    hits += Number(row.n)
  }
  // raw_text 只保留前 2000 字。无来源引用的历史版本也必须检查完整正文。
  if (text.length > 0) {
    const match = db.get(`SELECT 1 FROM diary_versions WHERE instr(body,?)>0
      UNION ALL SELECT 1 FROM artifact_revisions WHERE instr(statement,?)>0 LIMIT 1`, [text, text])
    if (match) hits++
  }
  return { samples: samples.length, hits }
}

function originalDigest(db: Db, sourceId: string): string {
  const request = db.get<{ proof_digest: string }>(
    `SELECT proof_digest FROM external_source_erase_events
      WHERE source_id=? AND action='erase_request' AND proof_digest IS NOT NULL
      ORDER BY erase_event_id LIMIT 1`, [sourceId])
  if (!request || !/^[0-9a-f]{64}$/u.test(request.proof_digest)) throw new Error('E_ORIGINAL_HASH_MISSING')
  return request.proof_digest
}

// 仅在物理擦除时分批摘要索引。VACUUM 后核对同一份已采样的数据，账本不保留原文片段。
function indexDigest(db: Db): string {
  const hash = createHash('sha256')
  const batch = db.prepare(`SELECT CAST(rowid AS TEXT) AS id, raw_text, bigram_text FROM fts_index
    WHERE rowid >= CAST(? AS INTEGER) ORDER BY rowid LIMIT 128`)
  let cursor = '-9223372036854775808'
  for (;;) {
    const rows = batch.all(cursor) as Array<{ id: string; raw_text: string; bigram_text: string }>
    for (const row of rows) {
      hash.update(JSON.stringify([row.id, row.raw_text, row.bigram_text]))
    }
    const last = rows.at(-1)
    if (rows.length < 128 || !last || last.id === '9223372036854775807') return hash.digest('hex')
    cursor = String(BigInt(last.id) + 1n)
  }
}

function checkFtsContents(db: Db): void {
  const report = verifyFtsIndex(db)
  if (!report.integrityOk) throw new Error('E_FTS_INTEGRITY')
  if (report.orphan.length || report.duplicate.length || report.contentMismatch.length ||
      report.mapMismatch.length || report.mapMissing.length || report.mapOrphan.length) {
    throw new Error('E_FTS_CHANGED')
  }
}

const verificationStage = /^fts-v2\/([0-8]|na)\/(\d+)\/([0-9a-f]{64})$/u

function currentRowsClean(db: Db, sourceId: string, versions: number): boolean {
  return !!db.get("SELECT 1 FROM sources WHERE source_id=? AND metadata='{}'", [sourceId]) &&
    eraseProjectionsClean(db, sourceId, versions)
}

/** Validate the immutable proof against the source and event chain, independent of subsequent unrelated index writes. */
function readEraseProof(db: Db, sourceId: string, completed: EraseEvent): EraseProof | null {
  const snapshot = db.get<{ stage: string; proof_digest: string; at: string }>(
    `SELECT stage,proof_digest,at FROM external_source_erase_events
      WHERE source_id=? AND action='erase_started' AND erase_event_id<? ORDER BY erase_event_id DESC LIMIT 1`,
    [sourceId, completed.eraseEventId])
  const stage = snapshot?.stage?.match(verificationStage)
  if (!snapshot || !stage || stage[1] === 'na' || snapshot.proof_digest !== completed.proofDigest) return null
  const original = db.get<{ proof_digest: string }>(`SELECT proof_digest FROM external_source_erase_events
    WHERE source_id=? AND action='erase_request' AND erase_event_id<? ORDER BY erase_event_id LIMIT 1`,
    [sourceId, completed.eraseEventId])
  if (!original || !/^[0-9a-f]{64}$/u.test(original.proof_digest)) return null
  const placeholder = sourceContent(db, sourceId)
  if (sha256(placeholder) === original.proof_digest) return null
  const proof: EraseProof = {
    sourceId, contentSha256: original.proof_digest, placeholder, triggerDdlHash: triggerDdlHash(eraseTriggerDdl(db)),
    verification: 'source-and-linked-rows-v2', checkedVersions: Number(stage[2]),
    ftsSamples: Number(stage[1]), ftsHits: 0, ftsIntegrity: true, at: snapshot.at,
  }
  return eraseProofDigest(proof) === completed.proofDigest && currentRowsClean(db, sourceId, proof.checkedVersions) ? proof : null
}

function checkedIndex(db: Db, sourceId: string): { samples: number | null; versions: number; digest: string; at: string } {
  const event = db.get<{ stage: string; proof_digest: string; at: string }>(
    `SELECT stage, proof_digest, at FROM external_source_erase_events
      WHERE source_id=? AND action='erase_started' AND stage LIKE 'fts-v2/%'
      ORDER BY erase_event_id DESC LIMIT 1`, [sourceId])
  const match = event?.stage.match(verificationStage)
  if (!event || !match) throw new Error('E_FTS_PROOF_MISSING')
  if (indexDigest(db) !== match[3]) throw new Error('E_FTS_CHANGED')
  checkFtsContents(db)
  return { samples: match[1] === 'na' ? null : Number(match[1]), versions: Number(match[2]), digest: event.proof_digest, at: event.at }
}

export function eraseSourceContent(
  db: Db,
  options: EraseWriteOptions & { placeholder?: string; verificationText?: string },
): EraseProof {
  assertOwner(options.by)
  return db.transaction(() => {
    const { sourceId } = options
    if (eraseStatusOf(db, sourceId) !== 'erase_pending') throw new Error('E_ERASE_NOT_PENDING')
    checkAttempt(db, options)
    const before = sourceContent(db, sourceId)
    const placeholder = options.placeholder ?? ERASED_PLACEHOLDER
    const contentSha256 = originalDigest(db, sourceId)
    const ddl = eraseTriggerDdl(db)
    if (ddl.length === 0) throw new Error('E_TRIGGER_MISSING')
    const ddlHash = triggerDdlHash(ddl)
    const retry = before === placeholder && contentSha256 !== sha256(before)
    let samples: number | null = null
    if (!retry && sha256(before) !== contentSha256) throw new Error('E_ERASE_CONTENT_CHANGED')
    // The caller may supply the original text for verification only. Never put
    // the supplied value back into the source, events or exported receipt.
    const supplied = options.verificationText
    if (supplied !== undefined && sha256(supplied) !== contentSha256) {
      throw new Error('E_ERASE_ORIGINAL_MISMATCH')
    }
    if (retry && supplied === undefined) {
      // Only an existing verified snapshot can supply a prior sample count.
      const previous = db.get<{ stage: string }>(
        "SELECT stage FROM external_source_erase_events WHERE source_id=? AND stage LIKE 'fts-v2/%' ORDER BY erase_event_id DESC LIMIT 1", [sourceId])
      if (previous) {
        try { samples = checkedIndex(db, sourceId).samples }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'E_FTS_CHANGED') throw error
          // Index changes make the previous sample result unusable. Recheck the current rows after cleanup.
        }
      }
    }
    for (const trigger of ddl) db.exec(`DROP TRIGGER ${JSON.stringify(trigger.name)}`)
    db.prepare("UPDATE sources SET text=?,metadata='{}' WHERE source_id=?").run(placeholder, sourceId)
    for (const trigger of ddl) db.exec(trigger.sql)
    if (triggerDdlHash(eraseTriggerDdl(db)) !== ddlHash) throw new Error('E_TRIGGER_RESTORE_MISMATCH')
    if (sourceContent(db, sourceId) !== placeholder) throw new Error('E_ERASE_READBACK_MISMATCH')
    const checkedVersions = cleanEraseProjections(db, sourceId)
    const verificationText = retry ? supplied : before
    if (verificationText !== undefined) {
      const fts = countFtsSamples(db, verificationText)
      if (fts.hits > 0) throw new Error('E_FTS_RESIDUE')
      samples = fts.samples
      if (retry) {
        insertEvent(db, {
          sourceId, action: 'erase_started', stage: 'resampled-original', at: nowIso(options.now),
          by: options.by, errorCode: null, proofDigest: contentSha256,
        })
      }
    }
    checkFtsContents(db)
    const proof: EraseProof = {
      sourceId, contentSha256, triggerDdlHash: ddlHash, placeholder,
      verification: 'source-and-linked-rows-v2', checkedVersions,
      ftsSamples: samples, ftsHits: samples === null ? null : 0, ftsIntegrity: true, at: nowIso(options.now),
    }
    const indexHash = indexDigest(db)
    // Recheck after scanning the complete index, before committing the transaction.
    checkAttempt(db, options)
    insertEvent(db, {
      sourceId, action: 'erase_started', stage: `fts-v2/${samples ?? 'na'}/${checkedVersions}/${indexHash}`,
      at: proof.at, by: options.by, errorCode: null, proofDigest: eraseProofDigest(proof),
    })
    return proof
  }, { important: true })
}

export function eraseProofDigest(proof: EraseProof): string {
  return sha256(JSON.stringify([
    proof.sourceId,
    proof.contentSha256,
    proof.triggerDdlHash,
    proof.placeholder,
    proof.verification,
    proof.checkedVersions,
    proof.ftsSamples,
    proof.ftsHits,
    proof.ftsIntegrity,
    proof.at,
  ]))
}

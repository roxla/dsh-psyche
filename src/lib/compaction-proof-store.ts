import { createHash } from 'node:crypto'
import { readCheckpointRevision, type Db } from 'dsh-psyche-core'
import { checkpointEvidenceVisible } from './checkpoint-evidence.js'
import { confirmsReplacement, summaryReferences, type CompactionProof, type CompactionProofStore, type ContinuityPoint } from './compaction-continuity.js'

const liveBinding = `FROM project_compaction_receipts r JOIN project_session_bindings b ON b.binding_id=r.binding_id
    JOIN projects p ON p.project_id=b.project_id AND p.persona_id=b.persona_id
    WHERE b.persona_id='main' AND b.platform='desktop' AND b.session_ref=? AND b.grant_generation=r.binding_generation
      AND b.unbound_at IS NULL AND p.status='active' AND r.persona_hash=? AND r.expires_at>? AND r.consumed_at IS NULL`

type History = (sessionRef: string) => { session: object; through: number } | undefined
type Receipt = {
  binding: string; id: string; start: number; end: number; turn: number | null; wake: number | null
  low: number; high: number; count: number
}
const receiptFields = `r.binding_id AS binding, r.compaction_id AS id, r.start_seq AS start, r.end_seq AS end,
  r.wake_turn AS turn, r.wake_start_seq AS wake,
  r.shadow_first AS low, r.shadow_last AS high, r.shadow_count AS count`

// The host's session journal, not a surviving SQLite row, is the witness after
// an interrupted write. Inspect only event metadata. Never infer a clean tail
// from absent history, a sequence gap, or an unbounded scan.
function reconcile(history: History, sessionRef: string, proof: Receipt, claim?: { seq: number; turn: number }) {
  const source = history(sessionRef)
  if (!source) return 'unknown'
  const { through } = source
  const session = source.session as { id?: string; eventAt?(seq: number): unknown }
  if (session.id !== sessionRef || typeof session.eventAt !== 'function' || !Number.isSafeInteger(through) ||
      through < proof.end || through - proof.end > 2048 || !Number.isSafeInteger(proof.start) ||
      !Number.isSafeInteger(proof.end) || proof.start < 1 || proof.end - proof.start < 3 || proof.end - proof.start > 2048) return 'unknown'
  const at = (seq: number) => {
    const event = session.eventAt!(seq) as { type?: string; seq?: number; data?: { compactionId?: string; turn?: number | null; error?: unknown } } | null
    return event?.seq === seq ? event : null
  }
  // A callback still being delivered cannot vouch for the entire journal.
  if (session.eventAt(through + 1) != null) return 'unknown'
  const start = at(proof.start)
  const end = at(proof.end)
  const wake = claim?.seq ?? proof.wake
  const turn = claim?.turn ?? proof.turn
  if (!wake || !Number.isSafeInteger(wake) || wake < 1 || turn == null || through < wake ||
      (wake >= proof.start && wake <= proof.end) || (claim && claim.seq !== through)) return 'unknown'
  const owner = wake < proof.start ? turn : null
  if (start?.type !== 'compaction/start' || start.data?.compactionId !== proof.id || start.data.turn !== owner ||
      end?.type !== 'compaction/end' || end.data?.compactionId !== proof.id || end.data.turn !== owner ||
      end.data.error !== undefined) return 'unknown'
  const assigned = at(wake)
  if (assigned?.type !== 'turn/start' || assigned.data?.turn !== turn) return 'unknown'
  let replacement: ReturnType<typeof summaryReferences>
  for (let seq = proof.start + 1; seq < proof.end; seq++) {
    const event = at(seq)
    if (!event?.type) return 'unknown'
    if (event.type === 'compaction/start' || event.type === 'compaction/end' || event.type === 'turn/start' ||
        (event.type === 'turn/end' && event.data?.turn === owner)) return 'unknown'
    if (replacement && !replacement.committed) {
      if (!confirmsReplacement(proof.start, replacement, event)) return 'unknown'
      replacement.committed = true
    } else if (event.type === 'compaction/summary') {
      const data = event.data
      if (replacement || !data || data.compactionId !== proof.id ||
          (data.turn !== undefined && data.turn !== owner)) return 'unknown'
      replacement = summaryReferences(proof.start, seq, data)
      if (!replacement || replacement.shadowed.length !== proof.count ||
          Math.min(...replacement.shadowed) !== proof.low || Math.max(...replacement.shadowed) !== proof.high) return 'unknown'
    }
  }
  if (!replacement?.committed) return 'unknown'
  for (let seq = proof.end + 1; seq <= through; seq++) {
    const event = seq === wake ? assigned : at(seq)
    if (!event?.type) return 'unknown'
    if (event.type === 'compaction/start' || (event.type === 'turn/start' && seq !== wake) ||
        (event.type === 'turn/end' && seq > wake && event.data?.turn === turn)) return 'retired'
  }
  return { summarySeq: replacement.summarySeq, references: replacement.shadowed }
}

export function createCompactionProofStore(database: () => Db | null, personaHash: () => string | null,
  history: History): CompactionProofStore {
  const state = () => {
    const db = database()
    const identity = personaHash()
    return db && identity ? { db, identity } : null
  }
  const validCheckpoint = (db: Db, sessionRef: string, point: ContinuityPoint) => {
    const checkpoint = readCheckpointRevision(db, { checkpointId: point.checkpointId, revision: point.revision })
    return checkpoint?.revision && checkpoint.projectId === point.projectId && checkpointEvidenceVisible(db, checkpoint, sessionRef)
  }
  // A failed write must not restore a previously assembled grant. Keep the
  // highest pending start until retirement commits or the old proof expires.
  const pending = new Map<string, { seq: number; until: number }>()
  const retire = (sessionRef: string, captured: NonNullable<ReturnType<typeof state>>) => {
    const marker = pending.get(sessionRef)
    if (!marker) return
    const { db, identity } = captured
    const now = Date.now()
    // A delayed event cannot retire a newer receipt or a later assignment.
    const older = `SELECT r.binding_id ${liveBinding} AND r.end_seq<?
      AND (r.wake_start_seq IS NULL OR r.wake_start_seq<?)`
    const params = [sessionRef, identity, now, marker.seq, marker.seq]
    if (db.get(older, params)) {
      db.transaction(() => {
        db.run(`UPDATE project_compaction_receipts SET consumed_at=? WHERE binding_id IN (${older})`, [now, ...params])
        if (db.get(older, params)) throw new Error('Compaction receipt retirement pending')
      }, { important: true })
    }
    if (pending.get(sessionRef) === marker) pending.delete(sessionRef)
  }
  // Compare the exact row before consuming. A concurrent replacement or a
  // later assignment must not be retired by a delayed reconciliation.
  const current = (db: Db, sessionRef: string, identity: string, proof: Receipt, claim?: { seq: number; turn: number }) => {
    try {
      const status = reconcile(history, sessionRef, proof, claim)
      if (status === 'retired') {
        const now = Date.now()
        const match = `SELECT r.binding_id ${liveBinding} AND r.binding_id=? AND r.compaction_id=? AND r.start_seq=?
          AND r.end_seq=? AND r.wake_start_seq IS ? AND r.wake_turn IS ?`
        const params = [sessionRef, identity, now, proof.binding, proof.id, proof.start, proof.end, proof.wake, proof.turn]
        db.run(`UPDATE project_compaction_receipts SET consumed_at=? WHERE binding_id IN (${match})`, [now, ...params])
        if (db.get(match, params)) throw new Error('Compaction receipt retirement pending')
      }
      return typeof status === 'object' ? status : null
    } catch { return false }
  }
  return {
    supersede(sessionRef, startSeq) {
      const now = Date.now()
      for (const [id, entry] of pending) if (entry.until <= now) pending.delete(id)
      pending.set(sessionRef, { seq: Math.max(startSeq, pending.get(sessionRef)?.seq ?? 0), until: now + 60 * 60_000 })
      const captured = state()
      if (captured) retire(sessionRef, captured)
    },
    save(sessionRef: string, proof: CompactionProof) {
      const captured = state()
      if (!captured) return
      retire(sessionRef, captured)
      const { db, identity } = captured
      const { point, ownerTurn, wakeStartSeq } = proof
      db.transaction(() => {
        const current = db.get(`SELECT 1 FROM project_session_bindings b JOIN projects p ON p.project_id=b.project_id AND p.persona_id=b.persona_id
          WHERE b.binding_id=? AND b.grant_generation=? AND b.project_id=? AND b.session_ref=? AND b.unbound_at IS NULL
            AND b.platform='desktop' AND b.persona_id='main' AND p.status='active'`, [point.bindingId, point.generation, point.projectId, sessionRef])
        if (!current || !validCheckpoint(db, sessionRef, point)) return
        db.run(`INSERT INTO project_compaction_receipts (binding_id, binding_generation, persona_hash, checkpoint_id, checkpoint_revision,
          compaction_id, start_seq, end_seq, shadow_first, shadow_last, shadow_count, wake_turn, wake_start_seq, expires_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(binding_id) DO UPDATE SET binding_generation=excluded.binding_generation, persona_hash=excluded.persona_hash,
            checkpoint_id=excluded.checkpoint_id, checkpoint_revision=excluded.checkpoint_revision, compaction_id=excluded.compaction_id,
            start_seq=excluded.start_seq, end_seq=excluded.end_seq, shadow_first=excluded.shadow_first, shadow_last=excluded.shadow_last,
            shadow_count=excluded.shadow_count, wake_turn=excluded.wake_turn, wake_start_seq=excluded.wake_start_seq,
            expires_at=excluded.expires_at, consumed_at=NULL WHERE excluded.end_seq>project_compaction_receipts.end_seq`,
        [point.bindingId, point.generation, identity, point.checkpointId, point.revision, proof.compactionId, proof.startSeq,
          proof.endSeq, proof.shadowFirst, proof.shadowLast, proof.shadowCount, ownerTurn, wakeStartSeq, proof.expiresAt])
      }, { important: true })
    },
    turn(sessionRef, type, seq, turn) {
      const captured = state()
      if (!captured) return
      retire(sessionRef, captured)
      const { db, identity } = captured
      const now = Date.now()
      // Preserve a confirmed assignment across reloads. Only its matching turn can finish it.
      const start = type === 'turn/start'
      const eligible = `${liveBinding} AND r.end_seq<? AND ${start
        ? '(r.wake_turn IS NULL OR r.wake_start_seq<?)' : 'r.wake_turn=? AND r.wake_start_seq<?'}`
      const params = [sessionRef, identity, now, seq, ...(start ? [] : [turn]), seq]
      if (!db.get(`SELECT 1 ${eligible}`, params)) return
      db.transaction(() => {
        if (start) {
          const rows = db.all<Receipt>(`SELECT ${receiptFields} ${eligible}`, params)
          if (rows.length !== 1) return
          // A prior wake may have been interrupted before turn/end. Reconcile
          // it, but never transfer an earlier assignment to a different turn.
          if (rows[0].wake !== null) {
            current(db, sessionRef, identity, rows[0])
            return
          }
          if (!current(db, sessionRef, identity, rows[0], { seq, turn })) return
        }
        const assignment = start ? 'wake_turn=?, wake_start_seq=?' : 'consumed_at=?'
        db.run(`UPDATE project_compaction_receipts SET ${assignment}
          WHERE binding_id IN (SELECT r.binding_id ${eligible})${start ? ' AND wake_turn IS NULL' : ''}`,
          [...(start ? [turn, seq] : [now]), ...params])
      }, { important: true })
    },
    read(sessionRef, point, wakeStartSeq) {
      const captured = state()
      if (!captured) return null
      try { retire(sessionRef, captured) } catch { return null }
      const { db, identity } = captured
      return db.transaction(() => {
        const known = db.get<Receipt & { revision: number }>(
          `SELECT r.checkpoint_revision AS revision, ${receiptFields}
          ${liveBinding} AND r.binding_id=? AND r.binding_generation=? AND b.project_id=? AND r.checkpoint_id=? AND r.wake_start_seq=?`,
        [sessionRef, identity, Date.now(), point.bindingId, point.generation, point.projectId, point.checkpointId, wakeStartSeq])
        const witness = known && current(db, sessionRef, identity, known)
        if (!known || !witness || point.revision < known.revision ||
            !validCheckpoint(db, sessionRef, { ...point, revision: known.revision })) return null
        // The host may reuse the same name and shadow count in one turn.
        // Bind the public frame to the exact replacement without exposing
        // session, project, persona or compaction identifiers in the prompt.
        const stamp = createHash('sha256').update(JSON.stringify(['project-wake-v2', sessionRef, identity,
          point.projectId, point.bindingId, point.generation, point.checkpointId, point.revision,
          known.revision, known.id, known.start, known.end, wakeStartSeq, known.count, witness.summarySeq, witness.references]))
          .digest().subarray(0, 16).toString('base64url')
        return { count: known.count, stamp }
      }, { deferred: true })
    },
  }
}

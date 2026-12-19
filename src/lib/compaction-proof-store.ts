import { readCheckpointRevision, type Db } from 'dsh-psyche-core'
import { checkpointEvidenceVisible } from './checkpoint-evidence.js'
import type { CompactionProof, CompactionProofStore, ContinuityPoint } from './compaction-continuity.js'

const liveBinding = `FROM project_compaction_receipts r JOIN project_session_bindings b ON b.binding_id=r.binding_id
    JOIN projects p ON p.project_id=b.project_id AND p.persona_id=b.persona_id
    WHERE b.persona_id='main' AND b.platform='desktop' AND b.session_ref=? AND b.grant_generation=r.binding_generation
      AND b.unbound_at IS NULL AND p.status='active' AND r.persona_hash=? AND r.expires_at>? AND r.consumed_at IS NULL`

export function createCompactionProofStore(database: () => Db | null, personaHash: () => string | null): CompactionProofStore {
  const state = () => {
    const db = database()
    const identity = personaHash()
    return db && identity ? { db, identity } : null
  }
  const validCheckpoint = (db: Db, sessionRef: string, point: ContinuityPoint) => {
    const checkpoint = readCheckpointRevision(db, { checkpointId: point.checkpointId, revision: point.revision })
    return checkpoint?.revision && checkpoint.projectId === point.projectId && checkpointEvidenceVisible(db, checkpoint, sessionRef)
  }
  return {
    save(sessionRef: string, proof: CompactionProof) {
      const captured = state()
      if (!captured) return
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
      const { db, identity } = captured
      const now = Date.now()
      // Preserve a confirmed assignment across reloads. Only its matching turn can finish it.
      const start = type === 'turn/start'
      const candidates = `SELECT r.binding_id ${liveBinding} AND r.end_seq<?
        AND (${start ? 'r.wake_turn IS NULL' : 'r.wake_turn=? AND r.wake_start_seq<?'})`
      const params = [sessionRef, identity, now, seq, ...(start ? [] : [turn, seq])]
      if (!db.get(candidates, params)) return
      const assignment = start ? 'wake_turn=?, wake_start_seq=?' : 'consumed_at=?'
      db.transaction(() => db.run(`UPDATE project_compaction_receipts SET ${assignment} WHERE binding_id IN (${candidates})`,
        [...(start ? [turn, seq] : [now]), ...params]), { important: true })
    },
    read(sessionRef, point, wakeStartSeq) {
      const captured = state()
      if (!captured) return null
      const { db, identity } = captured
      return db.transaction(() => {
        const known = db.get<{ revision: number; count: number }>(`SELECT r.checkpoint_revision AS revision, r.shadow_count AS count
          ${liveBinding} AND r.binding_id=? AND r.binding_generation=? AND b.project_id=? AND r.checkpoint_id=? AND r.wake_start_seq=?`,
        [sessionRef, identity, Date.now(), point.bindingId, point.generation, point.projectId, point.checkpointId, wakeStartSeq])
        if (!known || point.revision < known.revision ||
            !validCheckpoint(db, sessionRef, { ...point, revision: known.revision })) return null
        return known.count
      }, { deferred: true })
    },
  }
}

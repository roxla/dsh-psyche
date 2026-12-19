import { sourceCanBeDerived, derivedSourceVisible, type CheckpointView, type Db } from 'dsh-psyche-core'

/** Revalidate every source that could have contributed to the revision body. */
export function checkpointEvidenceVisible(db: Db, view: CheckpointView, manualSession?: string, collect?: Set<string>): boolean {
  const originDigest = view.revision?.originDigestId
  if (!originDigest) return false
  const ids = new Set<string>()
  const visible = derivedSourceVisible('s.source_id', { surface: 'personal' }, view.projectId)

  const digestSources = (digestId: string) => db.get<{ sourceIds: string | null; mode: string; sessionRef: string; boundAt: string;
    unboundAt: string | null }>(`SELECT d.source_ids_json AS sourceIds, j.mode, b.session_ref AS sessionRef,
      b.bound_at AS boundAt, b.unbound_at AS unboundAt FROM session_digests d
      JOIN digest_jobs j ON j.job_id=d.job_id JOIN project_session_bindings b ON b.binding_id=j.binding_id
      WHERE d.digest_id=? AND b.persona_id='main' AND b.platform='desktop' AND b.project_id=? AND j.status='succeeded'`,
  [digestId, view.projectId])

  const origin = digestSources(originDigest)
  if (!origin) return false
  const hasOtherDigest = view.references.some(ref => ref.digestId && ref.digestId !== originDigest)
  const manual = origin.mode === 'manual' && origin.sessionRef === manualSession && origin.unboundAt === null && !hasOtherDigest
    ? origin : null
  const addDigest = (digest: NonNullable<ReturnType<typeof digestSources>>, allowEmpty: boolean): boolean => {
    try {
      const sources: unknown = JSON.parse(digest.sourceIds ?? '')
      if (!Array.isArray(sources) || (!allowEmpty && sources.length === 0) ||
          sources.some(id => typeof id !== 'string' || id.length === 0)) return false
      for (const id of sources as string[]) ids.add(id)
      return true
    } catch { return false }
  }
  if (!addDigest(origin, origin.mode === 'manual')) return false
  // Iterate each digest once even when several revisions share the same evidence.
  const digests = new Set([originDigest])
  for (const reference of view.references) {
    if (reference.sourceId) ids.add(reference.sourceId)
    if (reference.digestId) digests.add(reference.digestId)
  }
  for (const digestId of digests) {
    if (digestId !== originDigest) {
      const digest = digestSources(digestId)
      if (!digest || !addDigest(digest, false)) return false
    }
    const inputs = db.all<{ sourceId: string | null; digestId: string | null }>(`
      SELECT ref.source_id AS sourceId, ref.digest_id AS digestId FROM checkpoint_revisions r
      JOIN checkpoint_references ref USING(checkpoint_id,revision) WHERE r.origin_digest_id=?
      UNION ALL SELECT i.source_id, NULL FROM session_digests d JOIN digest_job_inputs i USING(job_id)
      WHERE d.digest_id=?`, [digestId, digestId])
    for (const input of inputs) {
      if (input.sourceId) ids.add(input.sourceId)
      if (input.digestId) digests.add(input.digestId)
    }
  }
  for (const id of ids) {
    if (db.get(`SELECT 1 FROM sources s WHERE s.source_id=? AND (${visible.sql}) AND (s.platform<>'project-mcp' OR
      CASE WHEN json_valid(s.metadata) THEN json_extract(s.metadata, '$.projectId')=? AND json_extract(s.metadata, '$.branchKey')=? ELSE 0 END)`,
    [id, ...visible.params, view.projectId, view.branchKey])) continue
    // The explicit manual save can attach this desktop session's pre-binding sources. Only that
    // same active session may read the exception. Project/IPC projections use the captured scope.
    if (!manual || !db.get(`SELECT 1 FROM sources s
      WHERE s.source_id=? AND s.persona_id='main' AND s.session_ref=? AND s.captured_at<?
        AND s.platform IN ('desktop','dsh','dsh-session') AND s.channel='desktop' AND s.room_id IS NULL AND s.origin='user'
        AND ${sourceCanBeDerived('s')}
        AND CASE WHEN json_valid(s.quoted_source_refs) THEN json_type(s.quoted_source_refs)='array'
          AND json_array_length(s.quoted_source_refs)=0 ELSE 0 END
        AND NOT EXISTS (SELECT 1 FROM quarantined_sources q WHERE q.source_id=s.source_id)
        AND NOT EXISTS (SELECT 1 FROM external_sources x WHERE x.source_id=s.source_id)
        AND NOT EXISTS (SELECT 1 FROM project_session_bindings b WHERE b.persona_id=s.persona_id AND b.session_ref=s.session_ref
          AND b.bound_at<=s.captured_at AND (b.unbound_at IS NULL OR b.unbound_at>s.captured_at))`,
    [id, manual.sessionRef, manual.boundAt])) return false
  }
  // 仅在全部来源校验通过后向调用方交付完整依赖，供后续手动修订继承。
  if (collect) for (const id of ids) collect.add(id)
  return true
}

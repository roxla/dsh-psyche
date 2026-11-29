/**
 * 摘要素材夹具：给「直接入队」的任务补上消费序号区间。
 *
 * 第 87/8 轮方案 B 之后，唯一有效的推进水位是 `committed_consumption_seq`，
 * 而它只认 `from_consumption_seq` / `to_consumption_seq` —— 这两个字段由
 * `planDigestJobInner` 在入队后**同事务封存**时写入。测试里为了单独验证领取、
 * 租约、失败重试这些机制，常常绕开规划直接 `enqueueDigestJob()`，那批任务在真实
 * 生产里不存在，但夹具必须把封存这一步补上，否则完成时水位永远不动。
 *
 * 这里只做「分配序号 + 回写区间」，不写 `digest_job_inputs`、不写 `input_count`，
 * 因此不会触发完成前那一步封存校验（它只对已封存任务生效）。序号按绑定内
 * MAX+1 严格连续追加，与 `trg_digest_turn_seq_strict_append` 一致。
 */
export interface DigestFixtureDb {
  all<T>(sql: string, params?: readonly unknown[]): T[]
  get<T>(sql: string, params?: readonly unknown[]): T | undefined
  run(sql: string, params?: readonly unknown[]): { changes?: number | bigint }
}

const ASSIGNED_AT = '2026-11-01T00:00:00.000Z'

/** 给所有「还没写消费区间」的在途 range 任务补上区间。幂等。 */
export function assignPendingConsumptionWindows(db: DigestFixtureDb): void {
  const jobs = db.all<{
    job_id?: string | null
    binding_id?: string | null
    from_seq?: number | null
    to_seq?: number | null
  }>(
    `SELECT job_id, binding_id, from_seq, to_seq FROM digest_jobs
      WHERE mode = 'range' AND status IN ('pending', 'running')
        AND from_consumption_seq IS NULL
      ORDER BY created_at, job_id`,
  )
  for (const job of jobs) {
    const jobId = String(job.job_id ?? '')
    const bindingId = String(job.binding_id ?? '')
    const fromSeq = Number(job.from_seq ?? 0)
    const toSeq = Number(job.to_seq ?? 0)
    if (jobId === '' || bindingId === '' || toSeq < fromSeq) continue
    const sessionRef = String(
      db.get<{ session_ref?: string | null }>(
        `SELECT session_ref FROM project_session_bindings WHERE binding_id = ?`,
        [bindingId],
      )?.session_ref ?? '',
    )
    let maxSeq = Number(
      db.get<{ m?: number | null }>(
        `SELECT MAX(consumption_seq) AS m FROM digest_turn_seq WHERE binding_id = ?`,
        [bindingId],
      )?.m ?? 0,
    )
    let first = 0
    let last = 0
    for (let turn = fromSeq; turn <= toSeq; turn += 1) {
      const turnId = `turn@${turn}`
      const existing = db.get<{ consumption_seq?: number | null }>(
        `SELECT consumption_seq FROM digest_turn_seq
          WHERE binding_id = ? AND session_ref = ? AND turn_id = ?`,
        [bindingId, sessionRef, turnId],
      )
      const mapped = Number(existing?.consumption_seq ?? 0)
      let seq = mapped
      if (seq === 0) {
        maxSeq += 1
        seq = maxSeq
        db.run(
          `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
           VALUES (?, ?, ?, ?, ?)`,
          [bindingId, sessionRef, turnId, seq, ASSIGNED_AT],
        )
      }
      if (first === 0) first = seq
      last = seq
    }
    if (first > 0) {
      db.run(
        `UPDATE digest_jobs SET from_consumption_seq = ?, to_consumption_seq = ? WHERE job_id = ?`,
        [first, last, jobId],
      )
    }
  }
}

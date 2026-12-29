/**
 * G2-A：会话摘要队列。
 *
 * 这一层只做「排队、领取、提交、失败重试、水位」——**不调用模型**。摘要正文由调用方
 * 生成后交给 `completeDigestJob()`；把模型调用留在外面，测试就能用临时库 + 固定时钟
 * 验证队列语义，不必为它准备一个可用的模型。
 *
 * 四条纪律：
 *   1. 入队幂等。同一个 (binding, 区间, 算法版本) 只该有一条 range 任务，重复入队返回
 *      既有那一行，不新增。
 *   2. 一次只被一个 worker 领走。领取用「条件 UPDATE + 检查变化行数」，在事务里做，
 *      两个 worker 同时领取只有一个能改到。
 *   3. 失败不回退水位。水位取的是「已成功任务里最大的 to_seq」，失败任务保留在表里
 *      供重试，但它不参与水位。
 *   4. 成功不重复写。一个 job 最多一条 `session_digests`（`idx_digests_job` 唯一），
 *      重放同一 job 的提交直接返回既有摘要。
 */

import { referencesWithdrawnSource } from './erase-projections.js'
import { createHash } from 'node:crypto'
import { normalizePlatform, parseIsoInstant } from './iso-instant.js'

/**
 * 当前区间任务的算法版本。
 *
 * C2-1a 同时改了「有效轮」的判定口径（同源 + 窗口 + 时间可证明），所以版本必须跟着变：
 * 历史任务的 `digest-v1` 与新口径不可比，规划时据此判断「旧水位解释得通吗」。
 * 只有全部历史任务都已是当前版本，才允许继续推进自动消费。
 */
/**
 * 摘要区间的算法版本。
 *
 * - `digest-v2`：C2-1a 的有效轮口径（同源 + 窗口 + 时间可证明）。
 * - `digest-v4`：C2-2 方案 B 起，规划的待摘要单位从「有效轮计数」换成「消费序号」，
 *   被隔离（`quarantined_sources`）的来源不再进候选，区间边界改由「还没有消费序号的轮」推导。
 *   旧 `digest-v3` 在途任务被 `version-mismatch` 挡下，不再推进新口径水位（已知代价，见报告 §13.7）。
 * - `digest-v3`：C2-1b 起，有效轮还要求「用户可见的最终助手正文」并且整轮落在同一绑定窗口
 *   （取消生成的半截话不算最终正文、跨绑定半轮整轮排除）。口径变了，同一水位下的轮次含义
 *   就不再可比，所以升版：历史 `digest-v2` 任务会被判成「不可解释」，按既有冻结契约暂停而不
 *   重算水位（第 76/8 轮第 3 条）。
 */
export const DIGEST_RANGE_VERSION = 'digest-v4'
const RANGE_VERSION_DEFAULT = DIGEST_RANGE_VERSION

/**
 * 稳定轮次身份的形状。
 *
 * - `turn@<宿主 seq>`：桌面会话，一轮以宿主 `turn/start` 的 seq 命名。
 * - `qq-turn:<32 hex>`：QQ 群「发言轮」（第 31 轮裁定）。同一账号、同一群内发言人不变即
 *   续接同一轮，换人开新轮；id 由「账号化 session_ref + 该轮首条 message_id」的哈希得出，
 *   所以重连重放、分批到达都能得到同一个 id。
 *
 * 为什么不是会话内的 turn 号：turn 号在会话内单调、但插件重启后无法从内存恢复
 * 对应关系，历史行也没法证明归属。宿主事件 seq 在同一会话里单调且不复用（第 80/8
 * 轮探针：16 份日志 0 重复、0 逆序），再加上 session_ref 才能唯一定位一轮。
 */
const STABLE_TURN_ID = /^(?:turn@(\d+)|qq-turn:[0-9a-f]{32})$/

/**
 * 这一轮是不是账号作用域的 QQ 群「发言轮」。
 *
 * 第 33 轮裁定 B 第 1 条：只有群发言轮改用「落库顺序 + 封存时分配消费序号」，
 * 桌面会话的 `turn@N` 语义原样保留。群轮次的身份是哈希，没有自带轮号，所以任何
 * 「拿轮号当消费序号」的地方都必须先按这个判据分流。
 */
function isGroupSpeechTurn(turnId: string): boolean {
  return turnId.startsWith('qq-turn:')
}

/**
 * 「封存之后才出现的素材」的登记原因（写进 `quarantined_sources.reason`）。
 *
 * 第 85/8 轮 R2：迟到素材属于*新增*，不是*篡改*，所以既不改写已封批次、也不冻结绑定，
 * 只单独记一笔等人工复查（自动复查留给 AM-2/3）。
 */
const LATE_CAPTURE_QUARANTINE_REASON = 'late-capture-after-seal'

/**
 * 领取后多久算租约过期。过期的 running 任务会被下一次领取重新视为可领；同时，
 * 过期之后即使没人重领，原来那次领取也不再有权提交（P0-B2「过期即失效」）。
 */
export const DIGEST_LEASE_MS = 5 * 60_000

/**
 * 这次领取是否还在租约内。
 *
 * 读的是**库里**的 `claimed_at`，不是调用方记的时间：调用方可以声称自己刚领到，
 * 但只有库里的领取时刻才作数，否则「完成时顺手延长租约」永远无法被拒绝。
 * `claimed_at` 缺失或不可解析一律视为已过期——拿不到领取凭据就没有提交权。
 */
function leaseExpired(claimedAt: string | null, now: Date, leaseMs: number): boolean {
  if (claimedAt === null || claimedAt === '') return true
  const claimedMs = Date.parse(claimedAt)
  if (!Number.isFinite(claimedMs)) return true
  return claimedMs + leaseMs <= now.getTime()
}

/**
 * 续排结果。`planned` 表示真的建了新任务；`none` 表示查过了、不需要（含后一区间已存在）；
 * `skipped-not-committed` 表示本次没有实际提交，压根不该续排；`skipped-inactive` 表示
 * 绑定已解绑或项目已归档；`failed` 表示检查/写入过程抛错。
 */
export type DigestReplanOutcome =
  | 'planned'
  | 'none'
  | 'skipped-not-committed'
  | 'skipped-inactive'
  | 'failed'


export interface DigestJobRow {
  readonly jobId: string
  readonly bindingId: string
  readonly fromSeq: number
  readonly toSeq: number
  readonly algorithmVersion: string
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'no_change' | 'cancelled'
  readonly attempts: number
  readonly errorCode: string | null
  readonly nextRetryAt: string | null
  readonly claimedAt: string | null
  readonly finishedAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface SessionDigestRow {
  readonly digestId: string
  readonly jobId: string
  readonly bodyJson: string
  readonly sourceIdsJson: string
  readonly createdAt: string
}

/** 只要求用到的那几个方法，便于测试注入替身。 */
export interface DigestDb {
  get<T>(sql: string, params?: readonly unknown[]): T | undefined
  all<T>(sql: string, params?: readonly unknown[]): readonly T[]
  run(sql: string, params?: readonly unknown[]): { changes: number }
  transaction<T>(fn: () => T): T
}

interface RawJobRow {
  job_id?: string
  binding_id?: string
  from_seq?: number
  to_seq?: number
  algorithm_version?: string
  status?: string
  attempts?: number
  error_code?: string | null
  next_retry_at?: string | null
  claimed_at?: string | null
  finished_at?: string | null
  created_at?: string
  updated_at?: string
}

interface RawDigestRow {
  digest_id?: string
  job_id?: string
  body_json?: string
  source_ids_json?: string
  created_at?: string
}

function toJobRow(row: RawJobRow): DigestJobRow {
  return {
    jobId: String(row.job_id ?? ''),
    bindingId: String(row.binding_id ?? ''),
    fromSeq: Number(row.from_seq ?? 0),
    toSeq: Number(row.to_seq ?? 0),
    algorithmVersion: String(row.algorithm_version ?? ''),
    status: (row.status ?? 'pending') as DigestJobRow['status'],
    attempts: Number(row.attempts ?? 0),
    errorCode: row.error_code ?? null,
    nextRetryAt: row.next_retry_at ?? null,
    claimedAt: row.claimed_at ?? null,
    finishedAt: row.finished_at ?? null,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  }
}

function toDigestRow(row: RawDigestRow): SessionDigestRow {
  return {
    digestId: String(row.digest_id ?? ''),
    jobId: String(row.job_id ?? ''),
    bodyJson: String(row.body_json ?? '{}'),
    sourceIdsJson: String(row.source_ids_json ?? '[]'),
    createdAt: String(row.created_at ?? ''),
  }
}

export interface EnqueueDigestInput {
  readonly db: DigestDb
  readonly bindingId: string
  readonly fromSeq: number
  readonly toSeq: number
  readonly algorithmVersion?: string
  readonly now: Date
}

export type EnqueueDigestStatus = 'created' | 'replayed' | 'bad-range'

export interface EnqueueDigestResult {
  readonly status: EnqueueDigestStatus
  readonly job: DigestJobRow | null
}

/**
 * 入队一个区间任务。
 *
 * 区间不合法（`fromSeq < 1` 或 `toSeq < fromSeq`）直接拒绝，不写库——空区间与倒置区间
 * 都不是「没内容」，而是调用方算错了，静默吞掉会让水位永远推不动。
 */
export function enqueueDigestJob(input: EnqueueDigestInput): EnqueueDigestResult {
  const { db, bindingId, fromSeq, toSeq } = input
  const version = input.algorithmVersion ?? RANGE_VERSION_DEFAULT
  if (!Number.isInteger(fromSeq) || !Number.isInteger(toSeq) || fromSeq < 1 || toSeq < fromSeq) {
    return { status: 'bad-range', job: null }
  }
  const nowIso = input.now.toISOString()

  const existing = db.get<RawJobRow>(
    `SELECT * FROM digest_jobs
      WHERE binding_id = ? AND from_seq = ? AND to_seq = ? AND algorithm_version = ? AND mode = 'range'`,
    [bindingId, fromSeq, toSeq, version],
  )
  if (existing !== undefined) return { status: 'replayed', job: toJobRow(existing) }

  const jobId = `djob_${bindingId}_${fromSeq}_${toSeq}_${version}`.replace(/[^A-Za-z0-9_.:-]/g, '_')
  db.run(
    `INSERT INTO digest_jobs (
       job_id, binding_id, from_seq, to_seq, algorithm_version, status, attempts,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    [jobId, bindingId, fromSeq, toSeq, version, nowIso, nowIso],
  )
  const inserted = db.get<RawJobRow>(`SELECT * FROM digest_jobs WHERE job_id = ?`, [jobId])
  return { status: 'created', job: inserted === undefined ? null : toJobRow(inserted) }
}

export interface ClaimDigestInput {
  readonly db: DigestDb
  readonly now: Date
}

// j 是当前候选。同绑定的前段持有有效租约时不能越过它；无派发意图的
// 后段不妨碍前段补洞。已经派发但结果不明时，整条绑定都要等待核对。
const dispatchBarrier = `NOT EXISTS (
  SELECT 1 FROM digest_jobs q
   WHERE q.binding_id = j.binding_id AND q.mode = 'range' AND q.job_id <> j.job_id
     AND ((q.status = 'running' AND (
         q.error_code = 'digest-dispatch-pending'
         OR ((q.claimed_at IS NULL OR q.claimed_at > ?)
           AND (q.from_consumption_seq IS NULL OR j.to_consumption_seq IS NULL
             OR q.from_consumption_seq <= j.to_consumption_seq))))
       OR (q.status = 'failed' AND (
         q.error_code LIKE 'sealed_inputs_changed:%'
         OR q.error_code IN ('digest-dispatch-unresolved', 'digest-response-unattributed')))))`

/** 领取后路由与授权检查期间，另一进程可能已补领前段。写派发意图时原子复核。 */
export function reserveDigestDispatch(db: DigestDb, job: DigestJobRow, now: Date): 'reserved' | 'deferred' | 'lease-lost' {
  const staleBefore = new Date(now.getTime() - DIGEST_LEASE_MS).toISOString()
  const owned = `job_id = ? AND binding_id = ? AND mode = 'range' AND status = 'running'
    AND attempts = ? AND claimed_at = ? AND claimed_at > ? AND error_code IS NOT 'digest-dispatch-pending'`
  const args = [job.jobId, job.bindingId, job.attempts, job.claimedAt, staleBefore]
  return db.transaction(() => {
    const intent = db.run(
      `UPDATE digest_jobs AS j SET error_code = 'digest-dispatch-pending', updated_at = ?
         WHERE ${owned} AND ${dispatchBarrier}`, [now.toISOString(), ...args, staleBefore])
    if (intent.changes === 1) return 'reserved'
    // 只能退回自己尚未派发的一次领取。过期、换代和已派发的记录均不得改动。
    const deferred = db.run(
      `UPDATE digest_jobs SET status = 'pending', attempts = attempts - 1, claimed_at = NULL,
         error_code = 'digest-binding-busy', updated_at = ?, next_retry_at = ?
         WHERE ${owned}`, [now.toISOString(), new Date(now.getTime() + 60_000).toISOString(), ...args])
    return deferred.changes === 1 ? 'deferred' : 'lease-lost'
  })
}

/**
 * 领取一条可跑的任务。
 *
 * 候选是「pending 且到期」或者「running 但租约过期」——后者是为了进程崩溃后任务不会
 * 永久卡在 running。领取动作是条件 UPDATE，返回变化行数，只有真正改到的那次才算领到。
 *
 * C2-2（第 82/8 轮）：领取前先核对封存素材。不一致就把任务冻结成 `failed` 并返回 `null`，
 * 该绑定随后整条停摆（见 {@link hasQuarantinedSeal}），等人工复查。
 *
 * 租期固定为 {@link DIGEST_LEASE_MS}：领取、完成、失败共用同一个常量，调用方不能改写。
 * （P0-B2 第 51/8 轮：早期版本允许调用方传 `leaseMs`，于是「领取时用短租期、
 * 完成时省略参数」就能让写入守卫按长租期放行——租期必须唯一，不能按入口变。）
 */
export function claimDigestJob(input: ClaimDigestInput): DigestJobRow | null {
  const { db } = input
  const nowIso = input.now.toISOString()
  const staleBefore = new Date(input.now.getTime() - DIGEST_LEASE_MS).toISOString()

  return db.transaction(() => {
    // Only a fresh claimant reconciles an expired dispatch. A request may
    // have left the host before its receipt was committed. Never replay it.
    db.run(
      `UPDATE digest_jobs SET status = 'failed', error_code = 'digest-dispatch-unresolved',
          finished_at = ?, updated_at = ?, next_retry_at = NULL
        WHERE mode = 'range' AND algorithm_version = ? AND status = 'running'
          AND error_code = 'digest-dispatch-pending' AND claimed_at <= ?`,
      [nowIso, nowIso, RANGE_VERSION_DEFAULT, staleBefore],
    )
    const candidate = db.get<RawJobRow>(
      // C1：领取也要核绑定有效性——项目归档、绑定解绑之后，遗留任务不能再被领走。
      // 这与 planEligibleDigestJob / resumeDigestBacklog 的资格判定保持同一口径。
      `SELECT j.* FROM digest_jobs j
         JOIN project_session_bindings b ON b.binding_id = j.binding_id
         JOIN projects p ON p.project_id = b.project_id
        WHERE j.mode = 'range'
          AND j.algorithm_version = ?
          AND b.unbound_at IS NULL
          AND p.status = 'active'
          AND b.persona_id = p.persona_id
          AND ${dispatchBarrier}
          AND ((j.status = 'pending' AND (j.next_retry_at IS NULL OR j.next_retry_at <= ?))
            OR (j.status = 'running' AND j.claimed_at IS NOT NULL AND j.claimed_at <= ?))
        ORDER BY j.created_at, j.job_id
        LIMIT 1`,
      [RANGE_VERSION_DEFAULT, staleBefore, nowIso, staleBefore],
    )
    if (candidate === undefined) return null
    const jobId = String(candidate.job_id ?? '')
    // 第 82/8 轮：领取即核对封存素材。校验失败就冻结再返回——这一轮不领任何任务。
    // 失败关闭而不是「跳过这条找下一条」：被改动过的素材不该交给模型，而继续往后领
    // 会把摘要推到水位空洞之外，人工成本反而变大。
    const sealProblem = sealedInputsProblem(db, jobId)
    if (sealProblem !== null) {
      quarantineSealedJob(db, jobId, sealProblem, nowIso)
      return null
    }
    const changed = db.run(
      `UPDATE digest_jobs
          SET status = 'running', claimed_at = ?, attempts = attempts + 1, updated_at = ?
        WHERE job_id = ?
          AND mode = 'range'
          AND (status = 'pending'
               OR (status = 'running' AND claimed_at IS NOT NULL AND claimed_at <= ?))`,
      [nowIso, nowIso, jobId, staleBefore],
    )
    if (changed.changes === 0) return null
    const claimed = db.get<RawJobRow>(`SELECT * FROM digest_jobs WHERE job_id = ?`, [jobId])
    return claimed === undefined ? null : toJobRow(claimed)
  })
}

export interface CompleteDigestInput {
  readonly db: DigestDb
  readonly jobId: string
  /**
   * 领取时拿到的尝试次数。写回时用它做条件，防止「租约过期后被别人重领、
   * 自己迟到写回」把别人的结果覆盖掉。第 45 轮外部评审 Q2。
   */
  readonly attempts: number
  readonly bodyJson: string
  readonly sourceIds: readonly string[]
  readonly now: Date
  /** Recheck the originating authorization while holding the settlement transaction. */
  readonly authorize?: () => boolean
  /** 跑完但没有值得记的变化时用 `no_change`，它同样算处理完、也推水位。 */
  readonly outcome?: 'succeeded' | 'no_change'
  /**
   * 自动摘要总开关（P0-B2）。只有开启时才允许在提交后续排下一批；
   * 这个值在规划写入的同一事务里被复核，不是提交前读一次就算了。
   */
  readonly autoEnabled?: boolean
}

export interface CompleteDigestResult {
  readonly status: 'completed' | 'replayed' | 'not-running' | 'lease-lost' | 'version-mismatch' | 'sealed-inputs-changed' | 'authorization-changed'
  readonly digest: SessionDigestRow | null
  /** 本次提交之后的续排结果，供调用方记诊断；不写库。 */
  readonly replan: DigestReplanOutcome
  /** `replan === 'failed'` 时的错误文本，其余情况为 null。 */
  readonly replanError: string | null
}


/**
 * 提交一条任务的产物。
 *
 * 同一个 job 最多一条摘要：已存在就直接返回（重放不重复写）。写入与状态变更在同一个
 * 事务里，避免「摘要写了、任务还是 running」这种半成品。
 *
 * P0-B2：提交权在**写入点**裁决，而不是只在进入函数时比一下 `attempts`。
 * 条件 UPDATE 同时匹配 job、`mode='range'`、`running`、本次 `attempts`、以及
 * 「库里 `claimed_at` + 租约 > now」。命中 0 行时什么都不写——没有摘要、没有水位推进、
 * 也不续排。过期但无人重领同样按失效处理：与领取侧的可重领边界正好互补。
 */
/**
 * 摘要任务的完成内核：租约凭据 + 版本 + 封存校验 + 结算 + 连续前缀推进，必须在调用方的事务里执行。
 *
 * 第 90/8 轮第 2 条把 `saveCheckpoint()` 也接到这里，是为了让两条完成路径共用同一套前置条件——
 * 原先它自己写 `status = 'succeeded'` 再推进水位，等于绕开 `completeDigestJob()` 的租约令牌校验；
 * 一旦两边语义漂移，数据库层的保护还在、业务完成状态却不可信。
 */
export type SettleDigestOutcome =
  | { status: 'settled'; bindingId: string }
  | {
      status: 'replayed' | 'not-running' | 'version-mismatch' | 'lease-lost' | 'sealed-inputs-changed'
      bindingId: string
    }

export function settleDigestJobSuccess(input: {
  db: DigestDb
  jobId: string
  attempts: number
  now: Date
  /**
   * 结算成哪种终态：`no_change` 表示「这一批确实处理了、但没产生新摘要」。
   * 两者都算「处理完」，都推进连续前缀；区别只写进 `digest_jobs.status` 供审计。
   */
  outcome?: 'succeeded' | 'no_change'
}): SettleDigestOutcome {
  const { db, jobId } = input
  const outcome = input.outcome ?? 'succeeded'
  const nowIso = input.now.toISOString()
  const staleBefore = new Date(input.now.getTime() - DIGEST_LEASE_MS).toISOString()

  const job = db.get<RawJobRow>(`SELECT * FROM digest_jobs WHERE job_id = ?`, [jobId])
  const bindingId = String(job?.binding_id ?? '')
  if (job === undefined) return { status: 'not-running', bindingId }
  const status = String(job.status ?? '')
  if (status === 'succeeded' || status === 'no_change') return { status: 'replayed', bindingId }
  if (status !== 'running') return { status: 'not-running', bindingId }
  if (String(job.algorithm_version ?? '') !== RANGE_VERSION_DEFAULT) {
    return { status: 'version-mismatch', bindingId }
  }
  if (Number(job.attempts ?? 0) !== input.attempts) return { status: 'lease-lost', bindingId }
  if (leaseExpired(job.claimed_at ?? null, input.now, DIGEST_LEASE_MS)) {
    return { status: 'lease-lost', bindingId }
  }

  const sealedRow = db.get<{ input_count?: number | null }>(
    `SELECT input_count FROM digest_jobs WHERE job_id = ?`,
    [jobId],
  )
  if (sealedRow?.input_count !== undefined && sealedRow?.input_count !== null) {
    const sealedCheck = verifySealedJobInputs(db, jobId)
    if (!sealedCheck.ok) return { status: 'sealed-inputs-changed', bindingId }
  }

  const settled = db.run(
    `UPDATE digest_jobs
        SET status = ?, finished_at = ?, next_retry_at = NULL, error_code = NULL, updated_at = ?
      WHERE job_id = ?
        AND mode = 'range'
        AND status = 'running'
        AND attempts = ?
        AND claimed_at IS NOT NULL
        AND claimed_at > ?`,
    [outcome, nowIso, nowIso, jobId, input.attempts, staleBefore],
  )
  if (settled.changes !== 1) return { status: 'lease-lost', bindingId }

  advanceCommittedConsumptionSeq(db, bindingId)
  return { status: 'settled', bindingId }
}

export function completeDigestJob(input: CompleteDigestInput): CompleteDigestResult {
  const { db, jobId } = input
  const outcome = input.outcome ?? 'succeeded'
  const nowIso = input.now.toISOString()
  // P0-B2：租期固定，三个入口共用 `DIGEST_LEASE_MS`。没有任何调用方能改写它，
  // 所以不存在「领取用短租期、完成按长租期放行」的窗口。
  /** 事务里读到的 binding_id，续排时要用（`job` 是闭包局部变量，外面看不到）。 */
  let completedBindingId = ''
  const completed = db.transaction(() => {
    if ((input.authorize && !input.authorize()) || referencesWithdrawnSource(db, input.sourceIds, [], jobId)) {
      return { status: 'authorization-changed', digest: null } as const
    }
    const settlement = settleDigestJobSuccess({
      db,
      jobId,
      attempts: input.attempts,
      now: input.now,
      outcome,
    })
    completedBindingId = settlement.bindingId
    if (settlement.status === 'replayed') {
      const replay = db.get<RawDigestRow>(`SELECT * FROM session_digests WHERE job_id = ?`, [jobId])
      return { status: 'replayed', digest: replay === undefined ? null : toDigestRow(replay) } as const
    }
    if (settlement.status !== 'settled') {
      return { status: settlement.status, digest: null } as const
    }

    const digestId = `dgst_${jobId}`
    const alreadyWritten = db.get<RawDigestRow>(`SELECT * FROM session_digests WHERE job_id = ?`, [jobId])
    if (alreadyWritten !== undefined) {
      return { status: 'replayed', digest: toDigestRow(alreadyWritten) } as const
    }
    db.run(
      `INSERT INTO session_digests (digest_id, job_id, body_json, source_ids_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [digestId, jobId, input.bodyJson, JSON.stringify([...input.sourceIds]), nowIso],
    )
    // 第 44/46 轮外部评审 Q3：项目绑定的连续水位要跟着推进。
    //
    // 这里不能用 MAX(to_seq)：如果 [17,24] 先成功而 [9,16] 还在退避，
    // MAX 会把水位直接推到 24，中间那段就再也不会被处理了。必须从当前水位出发，
    // 反复找「接得上的成功区间」（含 no_change），一直推到第一个空隙为止。
    //
    // 第 81/8 轮 + 第 87/8 轮方案 B：C2-2 起唯一有效水位是消费序号那一维，
    // 只推进「连续成功前缀」，不能因为某个后段任务先成功就越过中间的空洞。
    // 旧的 `committed_to_seq`（按轮号计数）自此只读保留，摘要路径不再写它：
    // 两个水位同步推进与「旧水位在 v4 任务完成后保持不变」的裁定直接冲突，
    // 而规划游标已经整体切到消费序号，旧列再写也没有读方会用它。
    const inserted = db.get<RawDigestRow>(`SELECT * FROM session_digests WHERE digest_id = ?`, [digestId])
    return { status: 'completed', digest: inserted === undefined ? null : toDigestRow(inserted) } as const
  })

  // P0-B2：只有「本次真的提交了」才进入续排。replayed / lease-lost / not-running 都
  // 不新建任务——那些情况要么别人已经处理过，要么本来就没轮到我们。
  if (completed.status !== 'completed') {
    return {
      status: completed.status,
      digest: completed.digest,
      replan: 'skipped-not-committed',
      replanError: null,
    }
  }
  const replanned = replanAfterCommit({
    db,
    bindingId: completedBindingId,
    now: input.now,
    leaseMs: DIGEST_LEASE_MS,
    autoEnabled: input.autoEnabled,
  })
  return {
    status: 'completed',
    digest: completed.digest,
    replan: replanned.replan,
    replanError: replanned.error,
  }
}


export interface FailDigestInput {
  readonly db: DigestDb
  readonly jobId: string
  /** 领取时拿到的尝试次数，用作「这次领取」的凭据；被顶掉的写回会失败。 */
  readonly attempts: number
  readonly errorCode: string
  readonly now: Date
  /** 下次可重试的时间；不传就退回 pending 立即可领。 */
  readonly nextRetryAt?: Date | null
}

/**
 * 失败侧的裁决结果。
 *
 * 布尔返回值分不出「已记录失败」和「租约早就失效」——前者可以重试，后者说明这条
 * 任务已经属于别人。诊断与重试策略需要这个区别，所以保留布尔包装的同时给出原因。
 */
export type FailDigestOutcome = 'recorded' | 'lease-lost' | 'not-running'

export interface FailDigestResult {
  readonly status: FailDigestOutcome
}

/**
 * 记一次失败。任务回到 pending 等下一次领取，`attempts` 已在领取时加过。
 *
 * 失败**不动水位**：`successfulWatermark()` 只看已成功的任务，所以一批任务里前面成功、
 * 后面失败时，水位停在上一条成功处，重试不会丢内容也不重复计入。
 *
 * P0-B2：与完成同一套写入点裁决——条件 UPDATE 同时匹配 job、`mode='range'`、
 * `running`、本次 `attempts`、以及库中 `claimed_at + 租约 > now`。
 */
export function failDigestJobResult(input: FailDigestInput): FailDigestResult {
  const nowIso = input.now.toISOString()
  // 同 complete：租期固定，失败方同样不能自己定租期。
  const staleBefore = new Date(input.now.getTime() - DIGEST_LEASE_MS).toISOString()
  const changed = input.db.run(
    `UPDATE digest_jobs
        SET status = 'pending', error_code = ?, next_retry_at = ?, claimed_at = NULL, updated_at = ?
      WHERE job_id = ?
        AND mode = 'range'
        AND status = 'running'
        AND attempts = ?
        AND claimed_at IS NOT NULL
        AND claimed_at > ?`,
    [
      input.errorCode,
      input.nextRetryAt === null || input.nextRetryAt === undefined ? null : input.nextRetryAt.toISOString(),
      nowIso,
      input.jobId,
      input.attempts,
      staleBefore,
    ],
  )
  if (changed.changes === 1) return { status: 'recorded' }
  // 没改到：要么任务已经不在 running（别人收口了），要么这次领取已经过期/被顶掉。
  const job = input.db.get<RawJobRow>(`SELECT * FROM digest_jobs WHERE job_id = ?`, [input.jobId])
  if (job === undefined || String(job.status ?? '') !== 'running') return { status: 'not-running' }
  if (Number(job.attempts ?? 0) !== input.attempts) return { status: 'lease-lost' }
  if (leaseExpired(job.claimed_at ?? null, input.now, DIGEST_LEASE_MS)) return { status: 'lease-lost' }
  return { status: 'lease-lost' }
}

/** 兼容包装：只回答「这次失败有没有被记下」。需要区分原因时用 {@link failDigestJobResult}。 */
export function failDigestJob(input: FailDigestInput): boolean {
  return failDigestJobResult(input).status === 'recorded'
}


/**
 * 把绑定的消费序号水位推到「连续成功前缀」的末端。
 *
 * 两条完成路径都必须调用它，否则同一件事会有两种收尾：
 * - `completeDigestJob()`（摘要 worker 自己提交摘要）；
 * - 项目交接的 `saveCheckpoint()`（人工把某次摘要落成检查点，顺手把任务标成 succeeded）。
 * 后者在方案 B 之前只推进旧的轮号水位；切到消费序号之后如果不同步推进，规划会看到
 * 「序号超过水位、又没有在途任务」的永久假空洞——这正是 fail-closed 反噬的一种。
 *
 * 不能用 MAX(to_consumption_seq)：如果 [17,24] 先成功而 [9,16] 还在退避，MAX 会把水位
 * 直接推到 24，中间那段就再也不会被处理。必须从当前水位出发反复找接得上的成功区间
 * （含 no_change），一直推到第一个空隙为止。
 */
export function advanceCommittedConsumptionSeq(db: DigestDb, bindingId: string): number {
  const consumptionRow = db.get<{ committed_consumption_seq?: number }>(
    `SELECT committed_consumption_seq FROM project_session_bindings WHERE binding_id = ?`,
    [bindingId],
  )
  let consumption = Number(consumptionRow?.committed_consumption_seq ?? 0)
  for (;;) {
    const nextSeq = db.get<{ t?: number }>(
      `SELECT MAX(to_consumption_seq) AS t FROM digest_jobs
        WHERE binding_id = ?
          AND mode = 'range'
          AND status IN ('succeeded', 'no_change')
          AND to_consumption_seq IS NOT NULL
          AND from_consumption_seq <= ?
          AND to_consumption_seq > ?`,
      [bindingId, consumption + 1, consumption],
    )
    const reachedSeq = Number(nextSeq?.t ?? 0)
    if (!Number.isFinite(reachedSeq) || reachedSeq <= consumption) break
    consumption = reachedSeq
  }
  db.run(
    `UPDATE project_session_bindings
        SET committed_consumption_seq = ?
      WHERE binding_id = ?`,
    [consumption, bindingId],
  )
  return consumption
}

/**
 * 该绑定上「已处理到第几轮」。没有成功任务时返回 0，不是 null。
 *
 * 第 52 轮外部评审 P0-B：这里必须读绑定表里的连续水位，不能 `SELECT MAX(to_seq)`。
 * MAX 只回答「成功过的最大右端」，回答不了「中间有没有空洞」：[17,24] 先成功、
 * [9,16] 还在退避时，MAX 会把读取方带到 24，规划就从 25 开始，中间那 8 轮再也不会
 * 被摘要。连续前缀这个语义只由完成路径维护，读数就只认它。
 *
 * 第 87/8 轮方案 B：这里读的是**消费序号水位** `committed_consumption_seq`。
 * 旧的 `committed_to_seq` 按轮号计数，是 C2-2 之前那套口径的产物，C2-2 起只读保留
 * （既有读方仍在用），不再由摘要路径推进，也不再作为规划游标——两个水位同步推进
 * 会让「旧水位在新区间完成后保持不变」这条裁定与规划读数直接冲突。
 */
export function successfulWatermark(db: DigestDb, bindingId: string): number {
  const row = db.get<{ committed_consumption_seq?: number | null }>(
    `SELECT committed_consumption_seq FROM project_session_bindings WHERE binding_id = ?`,
    [bindingId],
  )
  const value = row?.committed_consumption_seq
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * 旧口径水位（按轮号计数）。C2-2 起摘要路径不再写它，只为既有读方保留。
 */
export function legacyWatermark(db: DigestDb, bindingId: string): number {
  const row = db.get<{ committed_to_seq?: number | null }>(
    `SELECT committed_to_seq FROM project_session_bindings WHERE binding_id = ?`,
    [bindingId],
  )
  const value = row?.committed_to_seq
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 该绑定上还有多少条待处理任务（含待重试）。用于「够不够一批」的判断与诊断。 */
export function pendingDigestCount(db: DigestDb, bindingId: string): number {
  const row = db.get<{ n?: number | null }>(
    `SELECT COUNT(*) AS n FROM digest_jobs
      WHERE binding_id = ? AND mode = 'range' AND status IN ('pending', 'running')`,
    [bindingId],
  )
  const value = row?.n
  return typeof value === 'number' ? value : 0
}

/** 读取某条任务关联的摘要（没有就返回 null）。 */
export function readDigestOfJob(db: DigestDb, jobId: string): SessionDigestRow | null {
  const row = db.get<RawDigestRow>(`SELECT * FROM session_digests WHERE job_id = ?`, [jobId])
  if (!row || referencesWithdrawnSource(db, [], [], jobId)) return null
  return toDigestRow(row)
}

/** 一批至少要攒够多少个有效轮才值得摘要。 */
export const DIGEST_MIN_TURNS = 8

export interface PlanDigestInput {
  readonly db: DigestDb
  readonly bindingId: string
  readonly sessionRef: string
  readonly now: Date
  readonly minTurns?: number
  /**
   * 调用方声明的归属（C1 第 2 条，第 66/8 轮收紧为**必填**）。
   *
   * 必填的理由：可选参数等于「不传就跳过校验」，而归属恰恰是这里最该核的东西。
   * 生产路径从 Capture 记录里带过来；内部续排从它刚刚读到的绑定行填同一个值。
   */
  readonly personaId: string
  readonly platform: string
}

/**
 * 规划时的结构化诊断（C2-1a）。
 *
 * 只带计数与原因码，**不带**聊天正文、联系人、会话标识之外的身份信息——
 * 这份数据会进日志，隐私边界与既有策略一致。
 */
export interface DigestPlanDiagnostics {
  /** 窗口内带 turn_id 的行数（去重前，不看同源与时间）。 */
  readonly candidateRows: number
  /** 窗口内去重后的轮数（同上，不看同源与时间）。 */
  readonly candidateTurns: number
  /** 窗口内通过「有效轮」定义的轮数（按 turn_id 去重）。 */
  readonly effectiveTurns: number
  /** 各类排除原因的计数；单位见 `DIGEST_EXCLUDED_UNITS`。 */
  readonly excluded: Readonly<Record<string, number>>
  /** 绑定窗口，左闭右开。 */
  readonly window: { readonly from: string; readonly to: string }
  /** 旧口径（非事件时间）的行数，用于判断水位是否还解释得通。 */
  readonly legacyRows: number
}

export interface PlanDigestResult {
  readonly status:
    | 'ready'
    | 'below-threshold'
    | 'provenance-unverifiable'
    | 'sealed-inputs-quarantined'
    | 'blocked-by-uncommitted-range'
  /** 已处理到第几轮（来自已成功任务）。 */
  readonly watermark: number
  /**
   * 水位之后还有几个有效轮。
   *
   * 水位解释不通时是 `null`——不能用 0 冒充「没有待摘要轮」。
   */
  readonly pendingTurns: number | null
  readonly job: DigestJobRow | null
  /**
   * 本次规划顺手登记了多少条「封存后才出现的迟到素材」待复查（第 85/8 轮 R2）。
   *
   * 这些来源不会被塞进已封批次，也不会自己成批：它们被登记成待复查后不再当证据。
   * 与 `excluded` 的分工是：`excluded` 数「本来就不该进摘要」的行，这里数「本该进、
   * 但来得太晚、需要人看一眼」的行。
   */
  readonly latePendingReview?: number
  /**
   * 本次新增的待复查条数（第 86/8 轮第 3 条：与总量分开）。
   *
   * 与 `latePendingReview` 相同，保留旧名字是为了不让既有调用方与日志解析同时失效；
   * 新代码应当读这个字段，语义更明确。
   */
  readonly latePendingReviewAdded?: number
  /**
   * 当前**累计**待复查总量（`reason = late-capture-after-seal` 的行数）。
   *
   * 不能拿「本次新增 0 条」推出「没有待复查素材」——第 86/8 轮点名的正是这种误读。
   */
  readonly latePendingReviewTotal?: number
  /**
   * 空洞阻塞时挡住规划的那条任务（第 88/8 轮第 1 条）。
   *
   * 只有 `blocked-by-uncommitted-range` 才有；调用方据此把「自动摘要停摆」与
   * 「素材还不够」分开：前者要有人看，后者是正常等待。
   */
  readonly blockedBy?: {
    readonly jobId: string
    readonly status: string
    readonly fromConsumptionSeq: number | null
    readonly toConsumptionSeq: number | null
    readonly attempts: number
    /** 已派发但没有可归属的结果，禁止自动重发。 */
    readonly dispatchUnresolved?: boolean
  }
  readonly diagnostics?: DigestPlanDiagnostics
  /**
   * 水位解释不通时的结构化阻塞原因（第 103/8 轮方案 C）。
   *
   * `provenance-unverifiable` 只说「解释不通」，调用方与日志需要知道**为什么**：
   * 是库里还留着旧算法版本的在途任务（升级后没人能完成它），还是旧口径行，
   * 还是只有水位却找不到任务。三种原因的处理方式完全不同，不能混成一个状态。
   */
  readonly blocking?: DigestPlanBlocking
}

/**
 * 水位无法推进的结构化原因（第 103/8 轮方案 C：显式阻塞诊断）。
 *
 * 刻意**不做**任何自动处置：不取消旧任务、不改封存素材、不重新选材、不推进水位。
 * 旧版本任务属于 `foreignJobs`，取消它并不会让历史消费区间变得可比——那需要
 * 独立的受控退役方案（M-C22-10）。
 */
export interface DigestPlanBlocking {
  readonly reason: 'legacy-algorithm-version' | 'legacy-rows' | 'missing-history'
  readonly bindingId: string
  /** 当前实现使用的区间算法版本。 */
  readonly currentVersion: string
  /** 非当前版本的任务条数（`reason = 'legacy-algorithm-version'` 时 > 0）。 */
  readonly taskCount: number
  /** 按「版本 + 状态」分组的明细，便于日志与人工复查直接读。 */
  readonly tasks: readonly {
    readonly version: string
    readonly status: string
    readonly count: number
  }[]
}

/**
 * 排除原因的统计单位。
 *
 * `excluded` 里每一项的数字含义不同，混着看会误读：
 * - `rows`：以来源行为单位，同一行可能同时命中多条原因（允许重叠）。
 * - `turns`：以轮为单位，一轮只算一次，且三档互斥：只有问、只有答、两者都缺。
 *
 * 第 71/8 轮第 3 条：既无用户正文也无助手正文的轮次既不该记成 `missingUserText`
 * 也不该记成 `missingSelfText`，单独记 `missingBothText`。所以三档之和等于
 * 「有 turn_id 但没成为有效轮」的轮数，不会重复。
 */
export const DIGEST_EXCLUDED_UNITS: Readonly<Record<string, 'rows' | 'turns'>> = {
  unverifiedTime: 'rows',
  wrongPersona: 'rows',
  wrongPlatform: 'rows',
  beforeWindow: 'rows',
  afterWindow: 'rows',
  missingTurnId: 'rows',
  // C2-2：历史 `turn-N` 身份不可证明，按行/按轮都无意义——这里按行数，便于和来源行对账。
  unstableTurnId: 'rows',
  missingUserText: 'turns',
  missingSelfText: 'turns',
  missingBothText: 'turns',
  // C2-1b：被取消/中断的生成不算「用户可见的最终正文」，所以这一轮不算有效轮。
  interruptedSelf: 'turns',
  // C2-1b：一轮的行跨过绑定窗口边界（解绑/重绑），不能拼成一段素材。
  crossesBinding: 'turns',
  // C2-1b：一轮里混有不可信时间的行 → 无法证明整轮归属，保守排除（不拿落库时间当证据）。
  unprovableSpan: 'turns',
  // C2-2（第 33 轮裁定 B 第 1 条）：群发言轮的最后一条还是开放轮（同一个人可能继续说），
  // 封存它会让之后合法的续接永远落在水位之前。开放轮按轮只排除一次。
  openTurn: 'turns',
  // C2-2（第 85/8 轮 R2）：来源被隔离（人工注入隔离 / 封存后迟到待复查），整行不当证据。
  quarantined: 'rows',
}

/**
 * C2-2（第 80/8 轮第 2、3 条）：规划成功后在**同一个事务**里封存素材与消费序号。
 *
 * 为什么必须同事务：一旦任务落库，素材集合就不能再变——否则「规划时看到的是这批行、
 * 领取后读到的是另一批行」，区间与水位都会被悄悄改写。这里做三件事：
 * 1. 给每个稳定轮次分配一个持久化的 `consumption_seq`（已有则复用，绝不复用旧号给新轮）；
 * 2. 逐行写 `digest_job_inputs`（`content_hash` 固定住这一行当时的内容）；
 * 3. 回写任务的 `from/to_consumption_seq`、`input_count`、`input_digest`（集合级摘要）。
 */
interface SealedInputRow {
  readonly sourceId: string
  readonly origin: string
  readonly text: string | null
  readonly capturedAt: string
}

/**
 * 轮次的**同会话内落库顺序**，只用来给「还没有消费序号」的轮次排序兜底。
 *
 * 第 33 轮裁定 B 第 1 条：桌面轮仍按 `turn@N` 比较；群发言轮的 id 是哈希、没有轮号，
 * 所以这里返回 `MAX_SAFE_INTEGER`——调用方按来源行的 `rowid` 顺序拿到轮次列表，稳定排序
 * 会保留这个顺序。**不要**再用它当 `from/to_consumption_seq` 或水位边界：群轮次的
 * 消费序号一律以 `digest_turn_seq` 为准（裁定 B 第 2 条）。
 */
function digestTurnOrdinal(turnId: string): number {
  const matched = STABLE_TURN_ID.exec(turnId)
  if (matched === null) return Number.MAX_SAFE_INTEGER
  const ordinal = matched[1]
  return ordinal === undefined ? Number.MAX_SAFE_INTEGER : Number(ordinal)
}

function hashSealedInput(turnId: string, row: SealedInputRow): string {
  return createHash('sha256')
    .update([turnId, row.sourceId, row.origin, row.text ?? '', row.capturedAt].join('\u0000'), 'utf8')
    .digest('hex')
}

/**
 * C2-2（第 80/8 轮第 2 条）：读取侧校验——封存的素材集合必须**原样**还在。
 *
 * 领取之后、真正把素材交给模型之前调一次。任何不一致都失败关闭：不重新选材、不回填、
 * 不推进水位——否则「封存」等于没封。返回 `ok` 表示行数、顺序、逐行哈希、集合摘要全部对上。
 */
export function verifySealedJobInputs(
  db: DigestDb,
  jobId: string,
): { ok: true } | { ok: false; reason: 'no-inputs' | 'count-mismatch' | 'row-mismatch' | 'digest-mismatch' } {
  const job = db.get<{ input_count: number | null; input_digest: string | null }>(
    `SELECT input_count, input_digest FROM digest_jobs WHERE job_id = ?`,
    [jobId],
  )
  const sealed = db.all<{ source_id: string; ordinal: number; turn_id: string; content_hash: string }>(
    `SELECT source_id, ordinal, turn_id, content_hash FROM digest_job_inputs WHERE job_id = ? ORDER BY ordinal`,
    [jobId],
  )
  if (sealed.length === 0) return { ok: false, reason: 'no-inputs' }
  if (Number(job?.input_count ?? -1) !== sealed.length) return { ok: false, reason: 'count-mismatch' }

  const hashes: string[] = []
  for (const [index, row] of sealed.entries()) {
    if (Number(row.ordinal) !== index + 1) return { ok: false, reason: 'row-mismatch' }
    const source = db.get<{ origin: string | null; text: string | null; captured_at: string | null }>(
      `SELECT origin, text, captured_at FROM sources WHERE source_id = ?`,
      [row.source_id],
    )
    if (source === undefined) return { ok: false, reason: 'row-mismatch' }
    const expected = hashSealedInput(String(row.turn_id), {
      sourceId: String(row.source_id),
      origin: String(source.origin ?? ''),
      text: typeof source.text === 'string' ? source.text : null,
      capturedAt: String(source.captured_at ?? ''),
    })
    if (expected !== String(row.content_hash)) return { ok: false, reason: 'row-mismatch' }
    hashes.push(expected)
  }

  const digest = createHash('sha256').update(hashes.join('\n'), 'utf8').digest('hex')
  if (digest !== String(job?.input_digest ?? '')) return { ok: false, reason: 'digest-mismatch' }
  return { ok: true }
}

/**
 * C2-2（第 82/8 轮）：封存失效的统一错误码前缀。
 *
 * 领取与启动恢复都往这里写。`status='failed'` + 这个前缀 = 「该绑定的摘要流水被冻住，
 * 等人复查」——水位不再推进，后续任务也不再被领取，直到人处理掉这一行。
 */
export const SEAL_BROKEN_ERROR_CODE = 'sealed_inputs_changed'
export const SEAL_DISPATCH_PREFIX = 'sealed_inputs_changed:dispatch-unresolved:'

/** 只读布尔查询，调用方负责当前绑定的可见性检查。 */
export function hasUnresolvedDigestDispatch(
  db: { get(sql: string, params: readonly string[]): unknown },
  bindingId: string,
): boolean {
  return !!db.get(
    `SELECT 1 FROM digest_jobs WHERE binding_id = ? AND mode = 'range' AND status = 'failed'
       AND (error_code IN ('digest-dispatch-unresolved', 'digest-response-unattributed')
         OR error_code GLOB ?) LIMIT 1`,
    [bindingId, SEAL_DISPATCH_PREFIX + '*'],
  )
}

const SEAL_BROKEN_PREFIX_LIKE = `${SEAL_BROKEN_ERROR_CODE}:%`

/**
 * 任务声明的封存集合是否还完整。返回 `null` 表示通过（或该任务没声明封存）。
 *
 * 手工插入的遗留任务没有 `input_count`，沿用旧口径——不能因为缺封存信息就一律拒绝。
 */
function sealedInputsProblem(db: DigestDb, jobId: string): string | null {
  const row = db.get<{ input_count?: number | null }>(
    `SELECT input_count FROM digest_jobs WHERE job_id = ?`,
    [jobId],
  )
  if (row === undefined) return 'job-missing'
  if (row.input_count === undefined || row.input_count === null) return null
  const check = verifySealedJobInputs(db, jobId)
  return check.ok ? null : check.reason
}

/**
 * 把封存失效的任务冻结成终态 `failed`，留给人复查。
 *
 * 只改「还能被领」的两态（pending/running），已经收口的行不动——避免覆盖别人刚写的结果。
 * 不写 `claimed_at` 的清理：failed 不进候选查询，租约字段自然失效。
 */
function quarantineSealedJob(db: DigestDb, jobId: string, reason: string, nowIso: string): boolean {
  // 启动清扫与派发可能交错。根据写入点的派发意图保留两项事实，
  // 不能让素材失效抹掉待对账的调用，也不能将未派发的任务记成已派发。
  const changed = db.run(
    `UPDATE digest_jobs
        SET status = 'failed', error_code = CASE
              WHEN status = 'running' AND error_code = 'digest-dispatch-pending' THEN ?
              ELSE ? END,
            finished_at = ?, next_retry_at = NULL, updated_at = ?
      WHERE job_id = ?
        AND mode = 'range'
        AND status IN ('pending', 'running')`,
    [SEAL_DISPATCH_PREFIX + reason, `${SEAL_BROKEN_ERROR_CODE}:${reason}`, nowIso, nowIso, jobId],
  )
  return changed.changes === 1
}

/**
 * 该绑定上是否有被封存失效冻结的任务。有就整条绑定停下。
 *
 * 为什么不在冻结后继续领后面的任务：后面任务的消费序号在水位空洞之外，跑完只能写摘要、
 * 推不动连续前缀，等于把失败的代价从「一批」放大成「一长串待人工处理」。
 */
export function hasQuarantinedSeal(db: DigestDb, bindingId: string): boolean {
  const row = db.get<{ n?: number | null }>(
    `SELECT COUNT(*) AS n FROM digest_jobs
      WHERE binding_id = ? AND mode = 'range' AND status = 'failed' AND error_code LIKE ?`,
    [bindingId, SEAL_BROKEN_PREFIX_LIKE],
  )
  return typeof row?.n === 'number' && row.n > 0
}

/**
 * 第 33 轮裁定 B 第 2 条：消费序号由「轮次 ↔ 序号」的持久映射分配，不按轮号推算。
 *
 * - 已有映射一律复用（重放、重启、重新规划都拿到同一个号）；
 * - 新轮次按调用方给的顺序（同一会话内 = 来源行 `rowid` 顺序）从 `MAX+1` 起连续追加；
 * - 必须在封存所在的同一个事务里调用，否则「号分配了、素材没封」会留下无法解释的空洞。
 *
 * 群发言轮的 id 是哈希，没有轮号可用——这正是裁定 B 要替换掉的旧做法
 * （`digestTurnOrdinal` 对群轮次返回 NaN，会把 `from/to` 写成非法值）。
 */
function allocateDigestTurnSeqs(input: {
  db: DigestDb
  bindingId: string
  sessionRef: string
  turnIds: readonly string[]
  nowIso: string
}): Map<string, number> {
  const { db, bindingId, sessionRef, turnIds, nowIso } = input
  const seqByTurn = new Map<string, number>()
  for (const row of db.all<{ turn_id?: string | null; consumption_seq?: number | null }>(
    `SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = ? AND session_ref = ?`,
    [bindingId, sessionRef],
  )) {
    seqByTurn.set(String(row.turn_id ?? ''), Number(row.consumption_seq ?? 0))
  }
  // 触发器 `trg_digest_turn_seq_strict_append` 按 **binding** 维度的 MAX+1 校验，
  // 所以上界也必须按绑定取，不能只看本会话（同一绑定理论上只有一个 session_ref，但不靠假设）。
  const maxRow = db.get<{ top?: number | null }>(
    `SELECT MAX(consumption_seq) AS top FROM digest_turn_seq WHERE binding_id = ?`,
    [bindingId],
  )
  let maxSeq = Number(maxRow?.top ?? 0)
  if (!Number.isSafeInteger(maxSeq) || maxSeq < 0) maxSeq = 0

  for (const turnId of turnIds) {
    if (seqByTurn.has(turnId)) continue
    maxSeq += 1
    db.run(
      `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
       VALUES (?, ?, ?, ?, ?)`,
      [bindingId, sessionRef, turnId, maxSeq, nowIso],
    )
    seqByTurn.set(turnId, maxSeq)
  }
  return seqByTurn
}

function sealDigestJobInputs(input: {
  db: DigestDb
  jobId: string
  bindingId: string
  sessionRef: string
  sealed: Map<string, SealedInputRow[]>
  nowIso: string
  /**
   * 只封这些轮次。`sealed` 装的是整条会话窗口里「会被交给摘要」的所有行，包含前面任务
   * 已经封过的轮次；把它们一起封进新任务会让同一批素材被摘要第二次，任务的
   * `from_consumption_seq` 也会被拉回最早那一号，空洞判定就再也对不上。
   */
  onlyTurns?: ReadonlySet<string>
}): { sealed: boolean; latePending: number } {
  const { db, jobId, bindingId, sessionRef, sealed, nowIso } = input
  // 群发言轮的 ordinal 一律是 MAX_SAFE_INTEGER，稳定排序会保留 `sealed` 的插入顺序，
  // 也就是来源行的 `rowid` 顺序（裁定 B 第 1 条）。桌面轮仍按 `turn@N` 升序。
  const turnIds = [...sealed.keys()]
    .filter((turnId) => input.onlyTurns === undefined || input.onlyTurns.has(turnId))
    .sort((a, b) => digestTurnOrdinal(a) - digestTurnOrdinal(b))
  // 注意：这里不能提前返回，重放路径要先走下面的 priorSeal 分支登记迟到素材。
  if (turnIds.length === 0) {
    const priorSealRow = db.get<{ input_count?: number | null }>(
      `SELECT input_count FROM digest_jobs WHERE job_id = ?`,
      [jobId],
    )
    if (priorSealRow !== undefined && priorSealRow.input_count !== null && priorSealRow.input_count !== undefined) {
      const latePending = registerLateSealedInputs({ db, jobId, bindingId, sealed, nowIso })
      return { sealed: false, latePending }
    }
    return { sealed: false, latePending: 0 }
  }

  // 已经封过的区间（入队是幂等的，可能拿回同一条已封任务）：不再追加任何素材，
  // 只把「封存之后才出现」的来源登记待复查。第 85/8 轮 R2 第 1、2 行就是这么要求的：
  // 原封存不变，迟到素材单独记一笔，不回退水位、不重算集合。
  const priorSeal = db.get<{ input_count?: number | null }>(
    `SELECT input_count FROM digest_jobs WHERE job_id = ?`,
    [jobId],
  )
  if (priorSeal !== undefined && priorSeal.input_count !== null && priorSeal.input_count !== undefined) {
    const latePending = registerLateSealedInputs({ db, jobId, bindingId, sealed, nowIso })
    return { sealed: false, latePending }
  }

  const existing = new Map<string, number>()
  for (const row of db.all<{ turn_id: string; consumption_seq: number }>(
    `SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = ? AND session_ref = ?`,
    [bindingId, sessionRef],
  )) {
    existing.set(String(row.turn_id), Number(row.consumption_seq))
  }
  // 与 `trg_digest_turn_seq_strict_append` 对齐：上界按绑定取 MAX，而不是只看本会话。
  const maxRow = db.get<{ top?: number | null }>(
    `SELECT MAX(consumption_seq) AS top FROM digest_turn_seq WHERE binding_id = ?`,
    [bindingId],
  )
  let maxSeq = Number(maxRow?.top ?? 0)
  if (!Number.isSafeInteger(maxSeq) || maxSeq < 0) maxSeq = 0

  let ordinal = 0
  let minConsumption = Number.POSITIVE_INFINITY
  let maxConsumption = 0
  const hashes: string[] = []

  for (const turnId of turnIds) {
    let seq = existing.get(turnId)
    if (seq === undefined) {
      maxSeq += 1
      seq = maxSeq
      db.run(
        `INSERT INTO digest_turn_seq (binding_id, session_ref, turn_id, consumption_seq, assigned_at)
         VALUES (?, ?, ?, ?, ?)`,
        [bindingId, sessionRef, turnId, seq, nowIso],
      )
    }
    if (seq < minConsumption) minConsumption = seq
    if (seq > maxConsumption) maxConsumption = seq

    const rows = [...(sealed.get(turnId) ?? [])].sort((a, b) => a.sourceId.localeCompare(b.sourceId))
    for (const row of rows) {
      ordinal += 1
      const contentHash = hashSealedInput(turnId, row)
      hashes.push(contentHash)
      db.run(
        `INSERT INTO digest_job_inputs (job_id, source_id, ordinal, turn_id, content_hash)
         VALUES (?, ?, ?, ?, ?)`,
        [jobId, row.sourceId, ordinal, turnId, contentHash],
      )
    }
  }

  const inputDigest = createHash('sha256').update(hashes.join('\n'), 'utf8').digest('hex')
  db.run(
    `UPDATE digest_jobs
        SET from_consumption_seq = ?, to_consumption_seq = ?, input_count = ?, input_digest = ?
      WHERE job_id = ?`,
    [minConsumption, maxConsumption, ordinal, inputDigest, jobId],
  )
  return { sealed: true, latePending: 0 }
}

/**
 * 封存完成之后才出现的素材：登记「待复查」，绝不回填进已封的那一批。
 *
 * 第 85/8 轮 R2 把两种情况分开算：*新增素材* 与 *修改原有封存素材* 是两件事。
 * 前者留痕待复查即可（原封存不动、水位不回退）；后者由读取侧校验判成
 * `sealed-inputs-changed` 并冻结绑定。这里只处理前者。
 *
 * 落点用现成的 `quarantined_sources`：它是 append-only、幂等、可重开读，语义正好是
 * 「这条来源暂不作为证据」。代价是：目前没有解除隔离的路径（人工复查走后续受控方案，
 * AM-2/3），所以迟到素材在复查落地前不会被摘要——这比静默丢弃可查，比改写已封批次安全。
 */
function registerLateSealedInputs(input: {
  db: DigestDb
  jobId: string
  bindingId: string
  sealed: Map<string, SealedInputRow[]>
  nowIso: string
}): number {
  const { db, jobId, bindingId, sealed } = input
  const already = new Set<string>()
  for (const row of db.all<{ source_id?: string | null }>(
    `SELECT source_id FROM digest_job_inputs WHERE job_id = ?`,
    [jobId],
  )) {
    already.add(String(row.source_id ?? ''))
  }

  const late: SealedInputRow[] = []
  for (const turnId of [...sealed.keys()].sort((a, b) => digestTurnOrdinal(a) - digestTurnOrdinal(b))) {
    for (const row of sealed.get(turnId) ?? []) {
      if (row.sourceId === '' || already.has(row.sourceId)) continue
      late.push(row)
    }
  }
  if (late.length === 0) return 0

  let registered = 0
  for (const row of late) {
    // 与 quarantine.ts 的 `quarantineSource()` 同一张表、同一条 SQL——这里不直接调它，
    // 是因为规划核心只依赖窄接口 `DigestDb`，而那个函数签名要完整 `Db`（驱动、慢查询
    // 阈值等）。语义完全一致：INSERT OR IGNORE，幂等，绝不覆盖既有 reason/note。
    const added = db.run(
      `INSERT OR IGNORE INTO quarantined_sources (source_id, reason, note, quarantined_at)
       VALUES (?, ?, ?, ?)`,
      [
        row.sourceId,
        LATE_CAPTURE_QUARANTINE_REASON,
        `迟到素材：绑定 ${bindingId} 的任务 ${jobId} 封存后才出现`,
        input.nowIso,
      ],
    )
    if (added.changes === 1) registered += 1
  }
  return registered
}

/**
 * 规划事务内的迟到登记（第 85/8 轮 R2 第 2 行）。
 *
 * 第 89/8 轮之后它不再自己判时间，而是复用 `findLateCaptureHits()` 的固定判据：
 * 「该轮在某个已封存任务的消费区间里、却不在那个任务的封存集合里」就是迟到。
 * `sealed` 参数保留只为兼容调用点——判据以库里的封存集合为准，不以内存里这一批为准。
 */
function registerConsumedTurnLateSources(input: {
  db: DigestDb
  bindingId: string
  sessionRef: string
  sealed: Map<string, SealedInputRow[]>
  nowIso: string
}): number {
  const hits = findLateCaptureHits(input.db, { bindingId: input.bindingId })
  if (hits.length === 0) return 0
  return registerLateCaptureHits(input.db, hits, input.nowIso)
}

/**
 * 迟到素材的固定判据（第 89/8 轮第 3 条裁定后重写）。
 *
 * 上一版用「落库时间 > 任务生命周期时间」当判据，第 89/8 轮指出它会漏三类素材：领取前到达、
 * running 期间到达、以及「事件发生在封存前、实际补采在封存后」。根因是拿**不断变化的生命周期
 * 时间**当边界——任务越早结束，能被判成迟到的窗口就越窄。
 *
 * 现在的判据只有两条，都不依赖时间：
 * 1. **封存边界**：任务封存那一刻定下的消费区间 `[from_consumption_seq, to_consumption_seq]`，
 *    之后无论任务是 pending / running / succeeded 都不再变；
 * 2. **封存集合**：这一行在不在该任务的 `digest_job_inputs` 里。
 *
 * 落在区间里、又不在集合里 = 迟到（R2g 封存后领取前、R2h running 期间、R2i 事件早于封存但入库晚于封存
 * 都自动覆盖）；已经在集合里 = 重复捕获，不新增登记（R2j）。
 *
 * 同时保留与规划侧一致的**资格判定**（可信时间、窗口内、同 persona、同 platform、稳定 turn 身份）：
 * 封存当时因为人格/平台/窗口被排除的行本来就不该进摘要，不能拿它冒充迟到，否则每次补偿都会刷出
 * 一批噪声。没有消费序号的历史轮次改用「轮号早于已封轮次的最高轮号」当边界（R2c）。
 */
interface LateCaptureSourceRow {
  source_id?: string | null
  turn_id?: string | null
  captured_at?: string | null
  persona_id?: string | null
  platform?: string | null
  time_source?: string | null
}

interface LateCaptureBindingRow {
  binding_id?: string | null
  session_ref?: string | null
  persona_id?: string | null
  platform?: string | null
  bound_at?: string | null
  unbound_at?: string | null
}

interface LateCaptureJobRow {
  job_id?: string | null
  status?: string | null
  from_consumption_seq?: number | null
  to_consumption_seq?: number | null
  sealed_at?: string | null
}

interface LateCaptureHit {
  sourceId: string
  bindingId: string
  turnId: string
  consumptionSeq: number | null
  jobId: string
}

function findLateCaptureHits(
  db: DigestDb,
  filter: { sourceId?: string; bindingId?: string },
): LateCaptureHit[] {
  const hits: LateCaptureHit[] = []
  const bindings = db.all<LateCaptureBindingRow>(
    `SELECT binding_id, session_ref, persona_id, platform, bound_at, unbound_at
       FROM project_session_bindings
      WHERE unbound_at IS NULL${filter.bindingId === undefined ? '' : ' AND binding_id = ?'}`,
    filter.bindingId === undefined ? [] : [filter.bindingId],
  )

  for (const binding of bindings) {
    const bindingId = String(binding.binding_id ?? '')
    const sessionRef = String(binding.session_ref ?? '')
    if (bindingId === '' || sessionRef === '') continue

    const jobs = db.all<LateCaptureJobRow>(
      `SELECT job_id, status, from_consumption_seq, to_consumption_seq,
              COALESCE(finished_at, claimed_at, created_at) AS sealed_at
         FROM digest_jobs
        WHERE binding_id = ?
          AND mode = 'range'
          AND input_count IS NOT NULL
          AND from_consumption_seq IS NOT NULL
          AND to_consumption_seq IS NOT NULL
        ORDER BY from_consumption_seq`,
      [bindingId],
    )
    if (jobs.length === 0) continue

    // 封存集合：只要这一行被任何一批封过，它就不再是迟到候选（重复捕获不新增登记）。
    const sealedSourceIds = new Set<string>()
    for (const row of db.all<{ source_id?: string | null }>(
      `SELECT i.source_id AS source_id
         FROM digest_job_inputs i
         JOIN digest_jobs j ON j.job_id = i.job_id
        WHERE j.binding_id = ?`,
      [bindingId],
    )) {
      sealedSourceIds.add(String(row.source_id ?? ''))
    }

    const seqByTurn = new Map<string, number>()
    for (const row of db.all<{ turn_id?: string | null; consumption_seq?: number | null }>(
      `SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = ?`,
      [bindingId],
    )) {
      seqByTurn.set(String(row.turn_id ?? ''), Number(row.consumption_seq ?? 0))
    }

    let maxSealedOrdinal = 0
    for (const turnId of seqByTurn.keys()) {
      // 群发言轮没有轮号（`digestTurnOrdinal` 返回 MAX_SAFE_INTEGER），不能拿来当边界。
      if (isGroupSpeechTurn(turnId)) continue
      maxSealedOrdinal = Math.max(maxSealedOrdinal, digestTurnOrdinal(turnId))
    }

    const windowFromMs = parseIsoInstant(binding.bound_at) ?? Number.NEGATIVE_INFINITY
    const windowToMs = parseIsoInstant(binding.unbound_at) ?? Number.POSITIVE_INFINITY
    const bindingPersona = String(binding.persona_id ?? '')
    const bindingPlatform = normalizePlatform(binding.platform)

    const sourceRows = db.all<LateCaptureSourceRow>(
      `SELECT s.source_id AS source_id, s.turn_id AS turn_id, s.captured_at AS captured_at,
              s.persona_id AS persona_id, s.platform AS platform,
              json_extract(s.metadata, '$.dsh.timeSource') AS time_source
         FROM sources s
        WHERE s.session_ref = ?${filter.sourceId === undefined ? '' : ' AND s.source_id = ?'}`,
      filter.sourceId === undefined ? [sessionRef] : [sessionRef, filter.sourceId],
    )

    for (const row of sourceRows) {
      const sourceId = String(row.source_id ?? '')
      const turnId = String(row.turn_id ?? '')
      if (sourceId === '' || turnId === '' || !STABLE_TURN_ID.test(turnId)) continue
      if (sealedSourceIds.has(sourceId)) continue

      const capturedMs = parseIsoInstant(row.captured_at)
      if (row.time_source !== 'event' || capturedMs === null) continue
      if (capturedMs < windowFromMs || capturedMs >= windowToMs) continue
      if (String(row.persona_id ?? '') !== bindingPersona) continue
      if (normalizePlatform(row.platform) !== bindingPlatform) continue

      const seq = seqByTurn.get(turnId)
      if (seq !== undefined) {
        const covering = jobs.find(
          (job) =>
            Number(job.from_consumption_seq ?? 0) <= seq &&
            Number(job.to_consumption_seq ?? 0) >= seq,
        )
        if (covering === undefined) continue
        hits.push({
          sourceId,
          bindingId,
          turnId,
          consumptionSeq: seq,
          jobId: String(covering.job_id ?? ''),
        })
        continue
      }

      // 没有消费序号的轮次：只有「轮号早于已封轮次最高轮号」才算历史遗漏，
      // 之后的轮次是正常待摘的新素材，不能在这里登记。
      //
      // 第 90/8 轮第 1 条：不能把「绑定已有成功任务」当成登记的必要条件——
      // 第一批任务长期停在 pending / running / cancelled 时，与它同轮号区间的补采
      // 恰恰是最需要被记下来的一类（这些历史轮次根本没拿到消费序号，说明它们被跳过了）。
      // 判据只用「有没有封存边界」：jobs 这一层已按 input_count IS NOT NULL 过滤，
      // 所以只要 maxSealedOrdinal > 0 就存在可比较的边界。
      //
      // 群发言轮反过来：没有消费序号说明它还没闭合、本来就要等下一批（裁定 B 第 1 条），
      // 不是历史遗漏。把它们登记成迟到会永久隔离掉正常待摘的轮次。
      if (isGroupSpeechTurn(turnId)) continue
      if (digestTurnOrdinal(turnId) >= maxSealedOrdinal) continue
      const boundaryJob = jobs[jobs.length - 1]
      hits.push({
        sourceId,
        bindingId,
        turnId,
        consumptionSeq: null,
        jobId: String(boundaryJob?.job_id ?? ''),
      })
    }
  }

  return hits
}

/** 把命中行写进 `quarantined_sources`，返回新增条数。幂等：`INSERT OR IGNORE`，绝不覆盖既有原因。 */
function registerLateCaptureHits(db: DigestDb, hits: readonly LateCaptureHit[], nowIso: string): number {
  let added = 0
  for (const hit of hits) {
    const result = db.run(
      `INSERT OR IGNORE INTO quarantined_sources (source_id, reason, note, quarantined_at)
       VALUES (?, ?, ?, ?)`,
      [
        hit.sourceId,
        LATE_CAPTURE_QUARANTINE_REASON,
        hit.consumptionSeq === null
          ? `迟到素材：绑定 ${hit.bindingId} 的 ${hit.turnId}（未分配消费序号）在封存边界之后才出现`
          : `迟到素材：绑定 ${hit.bindingId} 的 ${hit.turnId}（消费序号 ${hit.consumptionSeq}）不在任务 ${hit.jobId} 的封存集合里`,
        nowIso,
      ],
    )
    if (result.changes === 1) added += 1
  }
  return added
}

/** 待复查总量：只按 reason 精确计数，不做前缀匹配（第 86/8 轮 C 条裁定）。 */
export function countLateCapturePending(db: DigestDb): number {
  const row = db.get<{ n?: number | null }>(
    `SELECT COUNT(*) AS n FROM quarantined_sources WHERE reason = ?`,
    [LATE_CAPTURE_QUARANTINE_REASON],
  )
  return Number(row?.n ?? 0)
}

/**
 * 「正常入口」：可信 Source 成功入库后立刻做一次**单行**迟到检测。
 *
 * 第 86/8 轮要求登记不能只靠下一次规划（规划可能永远不再发生）；第 89/8 轮要求判据固定，
 * 所以这里只问一句「这一行是不是落在某个已封存任务的区间里、却不在那个集合里」。
 */
export function registerLateSourceOnCapture(input: { db: DigestDb; sourceId: string; now: Date }): number {
  if (input.sourceId === '') return 0
  const hits = findLateCaptureHits(input.db, { sourceId: input.sourceId })
  if (hits.length === 0) return 0
  return registerLateCaptureHits(input.db, hits, input.now.toISOString())
}

/**
 * 「补偿入口」：启动恢复时扫一遍所有仍在消费的绑定，把漏登记的迟到素材补上。
 *
 * 覆盖插件退出、写入中断、以及本功能上线前就已经存在的迟到素材。不是定时任务，只在恢复时跑一次。
 */
export function compensateLateCaptureReviews(db: DigestDb, now: Date): number {
  const hits = findLateCaptureHits(db, {})
  if (hits.length === 0) return 0
  return registerLateCaptureHits(db, hits, now.toISOString())
}

/**
 * 判断一个绑定是否够一批了，够就入队。
 *
 * 「有效轮」按**用户发言条数**算：一条用户消息加上它引出的回复是一轮，而回复可能缺失
 * （模型失败、被撤权拦下），所以只数用户的。这个口径比「数模型回复」稳——回复缺一条
 * 不该让整批永远凑不齐。
 *
 * 区间从「上次成功处理到的下一轮」开始，避免同一段被反复摘要。
 *
 * 这是**纯规划核心**：调用方必须已经处在事务里。`planDigestJob()` 与
 * `planEligibleDigestJob()` 各自开事务后再调它，资格复核与写入因此在同一个事务里。
 */
/**
 * 把「水位解释不通」拆成可读的结构化原因（第 103/8 轮方案 C）。
 *
 * 只读查询，不改任何状态：调用方拿到 `reason` 后自行决定是提示升级前检查旧任务、
 * 还是提示水位口径不可比。旧版本任务的退役与历史素材恢复不在这里做（M-C22-10）。
 */
function describeProvenanceBlocking(input: {
  db: DigestDb
  bindingId: string
  legacyRows: number
  historyJobs: number
  foreignJobs: number
}): DigestPlanBlocking {
  const base = {
    bindingId: input.bindingId,
    currentVersion: RANGE_VERSION_DEFAULT,
  }
  if (input.foreignJobs > 0) {
    const grouped = input.db.all<{
      version?: string | null
      status?: string | null
      count?: number | null
    }>(
      `SELECT algorithm_version AS version, status, COUNT(*) AS count
         FROM digest_jobs
        WHERE binding_id = ? AND mode = 'range' AND algorithm_version <> ?
        GROUP BY algorithm_version, status
        ORDER BY algorithm_version, status`,
      [input.bindingId, RANGE_VERSION_DEFAULT],
    )
    return {
      ...base,
      reason: 'legacy-algorithm-version',
      taskCount: input.foreignJobs,
      tasks: grouped.map((row) => ({
        version: String(row.version ?? ''),
        status: String(row.status ?? ''),
        count: Number(row.count ?? 0),
      })),
    }
  }
  if (input.legacyRows > 0) {
    return { ...base, reason: 'legacy-rows', taskCount: 0, tasks: [] }
  }
  return { ...base, reason: 'missing-history', taskCount: 0, tasks: [] }
}

function planDigestJobInner(input: PlanDigestInput): PlanDigestResult {
  const { db, bindingId, sessionRef } = input
  const minTurns = input.minTurns ?? DIGEST_MIN_TURNS

  {
    const watermark = successfulWatermark(db, bindingId)

    // C2-1a：先取绑定窗口与同源身份，再统计。
    //
    // 第 69/8 轮第 1 条：有效轮必须限定 persona / platform / session_ref 与绑定窗口；
    // 第 70/8 轮第 1 条 + 第 71/8 轮第 1 条 + 第 72/8 轮第 1 条：
    // 时间必须「来源可信」且「值本身合法」。`timeSource='event'` 只说明取自事件，
    // 形状/日历非法（2026-02-30、2026-13-01、无时区）都不能当可信事件时间，
    // 所以这里不再用 SQL GLOB 兜底，改为复用 `parseIsoInstant()` 逐行严格解析。
    const bindingRow = db.get<{ bound_at?: string | null; unbound_at?: string | null }>(
      `SELECT bound_at, unbound_at FROM project_session_bindings WHERE binding_id = ?`,
      [bindingId],
    )
    const windowFrom = String(bindingRow?.bound_at ?? '')
    const windowTo = String(bindingRow?.unbound_at ?? '') || '9999-12-31T23:59:59.999Z'
    const windowFromMs = parseIsoInstant(windowFrom) ?? Number.NEGATIVE_INFINITY
    const windowToMs = parseIsoInstant(windowTo) ?? Number.POSITIVE_INFINITY
    const scopePersona = (input.personaId ?? '').trim()
    const scopePlatform = normalizePlatform(input.platform)

    interface SourceRow {
      source_id?: string | null
      turn_id?: string | null
      captured_at?: string | null
      persona_id?: string | null
      platform?: string | null
      origin?: string | null
      text?: string | null
      time_source?: string | null
      event_at?: string | null
      interrupted?: string | number | null
    }
    const rows = db.all<SourceRow>(
      `SELECT source_id, turn_id, captured_at, persona_id, platform, origin, text,
              json_extract(metadata, '$.dsh.timeSource') AS time_source,
              json_extract(metadata, '$.dsh.eventAt') AS event_at,
              json_extract(metadata, '$.dsh.interrupted') AS interrupted
         FROM sources WHERE session_ref = ?
        ORDER BY rowid`,
      [sessionRef],
    )

    // C2-2（第 85/8 轮 R2）：被隔离的来源不能再当证据。
    //
    // 迟到的素材在这里被登记成待复查后，下一次规划必须真的把它排除掉，否则「登记了
    // 却照样进摘要」就是自欺；人工注入隔离（R6-CAP-2）走的是同一张表，同一规则。
    const quarantinedIds = new Set<string>()
    for (const row of db.all<{ source_id?: string | null }>(
      `SELECT source_id FROM quarantined_sources`,
    )) {
      quarantinedIds.add(String(row.source_id ?? ''))
    }

    let candidateRows = 0
    let legacyRows = 0
    let missingTurnId = 0
    let unstableTurnId = 0
    let wrongPersona = 0
    let wrongPlatform = 0
    let beforeWindow = 0
    let afterWindow = 0
    let quarantinedRows = 0
    const candidateTurnSet = new Set<string>()
    // 裁定 B 第 1 条：同一会话内只按「首次落库顺序」排序。`rows` 已按 rowid 升序取出，
    // 这里记下每个稳定轮次第一次出现的位置；群发言轮没有自带轮号，这是它唯一的顺序来源。
    const turnOrder: string[] = []
    const seenTurns = new Set<string>()
    const turnFlags = new Map<
      string,
      {
        user: boolean
        self: boolean
        selfInterrupted: boolean
        minMs: number
        maxMs: number
        untrustedRows: number
      }
    >()

    // C2-2：规划成功后要在同一事务里封存这一批素材（逐行 hash + 集合摘要）。
    const sealedInputs = new Map<string, SealedInputRow[]>()

    for (const row of rows) {
      // 被隔离的来源（含迟到待复查）整行跳过：它既不算候选行，也不能把一轮凑成有效轮。
      if (quarantinedIds.has(String(row.source_id ?? ''))) {
        quarantinedRows += 1
        continue
      }
      // 严格解析失败（含 null / 非法日历 / 缺时区）一律不算可信时间。
      const capturedMs = parseIsoInstant(row.captured_at)
      // 第 24 轮（评审第 25 轮第 3 条）：QQ 来源光有 `timeSource='event'` 不够——
      // 历史行可能是「把接收时间写进 captured_at 却标成 event」，所以还要求
      // `metadata.dsh.eventAt` 可解析且与 `captured_at` 同刻，才算可追溯的事件时间。
      const eventAtMs = parseIsoInstant(row.event_at)
      const needsEventAt = normalizePlatform(row.platform) === 'qq'
      const trusted =
        row.time_source === 'event' &&
        capturedMs !== null &&
        (!needsEventAt || (eventAtMs !== null && eventAtMs === capturedMs))
      const inWindow = capturedMs !== null && capturedMs >= windowFromMs && capturedMs < windowToMs
      const turnId = typeof row.turn_id === 'string' ? row.turn_id : null

      if (turnId === null) {
        if (inWindow) missingTurnId += 1
        if (!trusted) legacyRows += 1
        continue
      }
      // C2-2（第 80/8 轮第 4 条）：历史 `turn-N` 全部保守排除。
      //
      // 旧身份是「会话内 turn 号」，没有跨重启保证，也不是本次要迁移的对象。这类行
      // **保留在库里**（不删、不改、不猜稳定身份），只是不参与摘要；同时单独计数，
      // 让诊断能说清「有多少轮是因为身份不可证明被排除的」。
      if (!STABLE_TURN_ID.test(turnId)) {
        unstableTurnId += 1
        if (!trusted) legacyRows += 1
        continue
      }
      if (!seenTurns.has(turnId)) {
        seenTurns.add(turnId)
        turnOrder.push(turnId)
      }
      // C2-1b 第 3 条：一轮的行必须全部落在同一个绑定窗口里。这里记录这一轮**可信**行的
      // 时间跨度，后面据此判断它有没有跨过窗口边界。
      //
      // 第 76/8 轮第 2 条：跨度只能拿「可证明的时间」当证据——落库时间不能证明任何窗口归属，
      // 所以只统计 `timeSource='event'` 且严格解析成功的行，并且必须与当前绑定同源
      // （persona / 规范化 platform）才计入，否则别的 persona 的行会把跨度撑到窗口外。
      {
        const span = turnFlags.get(turnId) ?? {
          user: false,
          self: false,
          selfInterrupted: false,
          minMs: Number.POSITIVE_INFINITY,
          maxMs: Number.NEGATIVE_INFINITY,
          untrustedRows: 0,
        }
        if (!trusted) {
          // 只要这一轮里出现不可信时间的行，就无法证明它整体落在窗口内（落库时间不是证据）。
          span.untrustedRows += 1
        } else if (
          row.persona_id === scopePersona &&
          normalizePlatform(row.platform) === scopePlatform &&
          capturedMs !== null
        ) {
          span.minMs = Math.min(span.minMs, capturedMs)
          span.maxMs = Math.max(span.maxMs, capturedMs)
        }
        turnFlags.set(turnId, span)
      }
      if (!trusted) {
        legacyRows += 1
        continue
      }
      if (!inWindow) {
        if (capturedMs < windowFromMs) beforeWindow += 1
        else afterWindow += 1
        continue
      }
      // 候选行只在「时间可追溯 + 落在绑定窗口内」之后才计数：
      // 缺 eventAt 的 QQ 旧行不能先混进候选再在别处被拦。
      candidateRows += 1
      candidateTurnSet.add(turnId)
      if (row.persona_id !== scopePersona) {
        wrongPersona += 1
        continue
      }
      if (normalizePlatform(row.platform) !== scopePlatform) {
        wrongPlatform += 1
        continue
      }
      const hasText = typeof row.text === 'string' && row.text.trim() !== ''
      // 这一行是「会被交给摘要的素材」→ 记下来等规划成功后封存。
      {
        const list = sealedInputs.get(turnId) ?? []
        list.push({
          sourceId: String(row.source_id ?? ''),
          origin: String(row.origin ?? ''),
          text: typeof row.text === 'string' ? row.text : null,
          capturedAt: String(row.captured_at ?? ''),
        })
        sealedInputs.set(turnId, list)
      }
      const flags = turnFlags.get(turnId) ?? {
        user: false,
        self: false,
        selfInterrupted: false,
        minMs: Number.POSITIVE_INFINITY,
        maxMs: Number.NEGATIVE_INFINITY,
        untrustedRows: 0,
      }
      if (hasText && row.origin === 'user') flags.user = true
      if (hasText && row.origin === 'self') {
        // 第 70/8 轮：有效轮要的是「用户可见的最终助手正文」。被取消的生成（interrupted）
        // 即使留下了半截正文，也不是最终正文，单独记账，不并入有效轮。
        const interrupted = Number(row.interrupted) === 1 || row.interrupted === 'true'
        if (interrupted) flags.selfInterrupted = true
        else flags.self = true
      }
      turnFlags.set(turnId, flags)
    }

    // 第 33 轮裁定 B 第 1 条：群发言轮的「最后一条」是开放轮——同一个人可能继续说，
    // 现在封存它，之后合法的续接会落在已推进的水位之前，永远进不了摘要（且全程绿灯）。
    // 群轮次只按发言人变化切分，所以开放轮最多一个：按落库顺序最后一个群轮次。
    let openGroupTurnId: string | null = null
    for (const turnId of turnOrder) {
      if (isGroupSpeechTurn(turnId)) openGroupTurnId = turnId
    }

    const candidateTurns = candidateTurnSet.size
    let effectiveTurns = 0
    let missingUserText = 0
    let missingSelfText = 0
    let missingBothText = 0
    let interruptedSelf = 0
    let crossesBinding = 0
    let unprovableSpan = 0
    let openTurn = 0
    // 这一批真正可以进入摘要的轮次，按落库顺序排队（裁定 B 第 1 条）。
    const eligibleTurns: string[] = []
    for (const turnId of turnOrder) {
      const flags = turnFlags.get(turnId)
      if (flags === undefined) continue
      // 只统计在窗口里有行的轮次：窗口外的轮次不是这个绑定的素材。
      if (!candidateTurnSet.has(turnId)) continue
      // 第 76/8 轮第 2 条：这一轮混有不可信时间的行 → 无法证明整轮归属，保守排除。
      if (flags.untrustedRows > 0) {
        unprovableSpan += 1
        continue
      }
      // 跨窗口边界（解绑/重绑）的轮次整轮排除——把前后半轮拼起来就是伪造一段经历。
      if (flags.minMs < windowFromMs || flags.maxMs >= windowToMs) {
        crossesBinding += 1
        continue
      }
      if (isGroupSpeechTurn(turnId)) {
        // 群轮次只装用户发言（群里的助手回复不走这条落库路径），所以资格口径是
        // 「有用户正文 + 已闭合」，不能沿用桌面会话的「问 + 最终答」。
        if (turnId === openGroupTurnId) {
          openTurn += 1
          continue
        }
        if (flags.user) {
          effectiveTurns += 1
          eligibleTurns.push(turnId)
        } else {
          missingUserText += 1
        }
        continue
      }
      if (flags.user && flags.self) {
        effectiveTurns += 1
        eligibleTurns.push(turnId)
      } else if (flags.user && flags.selfInterrupted) interruptedSelf += 1
      else if (flags.user) missingSelfText += 1
      else if (flags.self || flags.selfInterrupted) missingUserText += 1
      else missingBothText += 1
    }

    const excluded: Record<string, number> = {
      missingTurnId,
      unstableTurnId,
      unverifiedTime: legacyRows,
      wrongPersona,
      wrongPlatform,
      beforeWindow,
      afterWindow,
      missingUserText,
      missingSelfText,
      missingBothText,
      interruptedSelf,
      crossesBinding,
      unprovableSpan,
      openTurn,
      quarantined: quarantinedRows,
    }

    // 第 85/8 轮 R2 第 1、2 行：迟到素材要留痕，且必须发生在阈值判断**之前**——
    // 已消费轮次的新素材不会再加进有效轮，等到入队分支再登记就永远等不到。
    let latePendingReview = registerConsumedTurnLateSources({
      db,
      bindingId,
      sessionRef,
      sealed: sealedInputs,
      nowIso: input.now.toISOString(),
    })

    const diagnostics: DigestPlanDiagnostics = {
      candidateRows,
      candidateTurns,
      effectiveTurns,
      excluded,
      window: { from: windowFrom, to: windowTo },
      legacyRows,
    }

    // 第 69/8 轮第 4 条 + 第 71/8 轮第 2 条：不得按新口径重算、重置或推进无法解释的水位。
    //
    // 「解释得通」的条件收紧为：
    // - 这个绑定没有历史水位、也没有历史任务（全新绑定）；或
    // - 历史任务**全部**由当前算法版本 `digest-v2` 产生，且不存在旧口径行。
    //
    // 只有「存在历史水位/任务」这一件事本身，就已经不足以证明可比（旧水位是旧计数口径
    // 算出来的）；所以 watermark>0 但查不到任务时同样暂停。反过来，用新口径创建的任务
    // 版本对得上，可以正常续排，不会被误伤。
    const historyStats = db.get<{ jobs?: number | null; foreignJobs?: number | null }>(
      `SELECT COUNT(*) AS jobs,
              SUM(CASE WHEN algorithm_version = ? THEN 0 ELSE 1 END) AS foreignJobs
         FROM digest_jobs WHERE binding_id = ? AND mode = 'range'`,
      [RANGE_VERSION_DEFAULT, bindingId],
    )
    const historyJobs = Number(historyStats?.jobs ?? 0)
    const foreignJobs = Number(historyStats?.foreignJobs ?? 0)
    const hasHistory = watermark > 0 || historyJobs > 0
    const provenanceBlocked =
      hasHistory && (legacyRows > 0 || historyJobs === 0 || foreignJobs > 0)
    if (provenanceBlocked) {
      return {
        status: 'provenance-unverifiable',
        watermark,
        pendingTurns: null,
        job: null,
        blocking: describeProvenanceBlocking({ db, bindingId, legacyRows, historyJobs, foreignJobs }),
        latePendingReview,
        latePendingReviewAdded: latePendingReview,
        latePendingReviewTotal: countLateCapturePending(db),
        diagnostics,
      }
    }

    // 第 87/8 轮方案 B：唯一有效水位是消费序号水位 `committed_consumption_seq`；
    // 旧的 `committed_to_seq` 从此只读保留（既有读方还在用），不再由摘要路径推进。
    //
    // 第 33 轮裁定 B：`from/to_consumption_seq` 必须**就是消费序号本身**，不能再拿轮号
    // 推算（群发言轮的 id 是哈希，旧写法会得到 NaN）。待摘要素材 = 「有资格进摘要、但
    // 还没有消费序号映射」的轮次；映射在这里分配，与封存同事务（第 2 条）。
    const seqByTurn = new Map<string, number>()
    for (const row of db.all<{ turn_id?: string | null; consumption_seq?: number | null }>(
      `SELECT turn_id, consumption_seq FROM digest_turn_seq WHERE binding_id = ?`,
      [bindingId],
    )) {
      seqByTurn.set(String(row.turn_id ?? ''), Number(row.consumption_seq ?? 0))
    }
    const batchTurnIds = eligibleTurns.filter((turnId) => !seqByTurn.has(turnId))
    const pendingTurns = batchTurnIds.length

    // 第 87/8 轮方案 B + R3：水位之后只要还有「已封存但没提交」的轮次，就是空洞。
    //
    // 空洞不能靠「往后规划一段新区间」来补：封存是按落库顺序分配消费序号的，后段先封存
    // 就会拿到紧接水位之后的号，被当成「已消费」直接推过去——原本那几轮永远进不了摘要。
    // 所以空洞只由它自己那条任务修复（重试 / 续租 / 人工裁决），规划在这里停下，
    // 不新建区间；这正是 R3「优先复用原任务记录，不得重新选材或重新分配序号」。
    const aheadSeqs = [...seqByTurn.values()].filter((seq) => seq > watermark)
    if (aheadSeqs.length > 0) {
      // 第 88/8 轮第 1 条：这是「停摆」，不是「素材不够」。
      // 之前返回 below-threshold + pendingTurns=0，等于把一个卡住的自动摘要系统
      // 说成正常等待，既掩盖任务故障，也让恢复逻辑分不清正常等待与异常阻塞。
      // 现在单独一个状态，并把真实待摘要轮数、阻塞任务与其消费区间一起交出去。
      const aheadMin = Math.min(...aheadSeqs)
      const blockedRow = db.get<{
        job_id: string
        status: string
        from_consumption_seq?: number | null
        to_consumption_seq?: number | null
        attempts?: number | null
      }>(
        `SELECT job_id, status, from_consumption_seq, to_consumption_seq, attempts
           FROM digest_jobs
          WHERE binding_id = ? AND mode = 'range'
            AND (status IN ('pending', 'running', 'cancelled')
              OR (status = 'failed' AND error_code IN ('digest-dispatch-unresolved', 'digest-response-unattributed')))
            AND from_consumption_seq IS NOT NULL AND to_consumption_seq IS NOT NULL
            AND ? BETWEEN from_consumption_seq AND to_consumption_seq
          -- 被取消的任务同样会造成空洞：它占掉了消费序号却不提交，必须报出来，
          -- 否则调用方只看到「阻塞」却不知道该恢复哪一条（第 88/8 轮要求返回阻塞任务）。
          ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, created_at, job_id
          LIMIT 1`,
        // 多段封存时，先诊断挡住水位的第一段。
        [bindingId, aheadMin],
      )
      return {
        status: 'blocked-by-uncommitted-range',
        watermark,
        // 真实待摘要轮数：阻塞的是「已封存未提交」的区间，未封存的轮仍然算得出。
        pendingTurns,
        job: null,
        blockedBy:
          blockedRow === undefined || blockedRow === null
            ? undefined
            : {
                jobId: String(blockedRow.job_id),
                status: String(blockedRow.status),
                fromConsumptionSeq:
                  blockedRow.from_consumption_seq === null ||
                  blockedRow.from_consumption_seq === undefined
                    ? null
                    : Number(blockedRow.from_consumption_seq),
                toConsumptionSeq:
                  blockedRow.to_consumption_seq === null ||
                  blockedRow.to_consumption_seq === undefined
                    ? null
                    : Number(blockedRow.to_consumption_seq),
                attempts: Number(blockedRow.attempts ?? 0),
                ...(blockedRow.status === 'failed' ? { dispatchUnresolved: true } : {}),
              },
        latePendingReview,
        latePendingReviewAdded: latePendingReview,
        latePendingReviewTotal: countLateCapturePending(db),
        diagnostics,
      }
    }

    if (pendingTurns < minTurns) {
      return {
        status: 'below-threshold',
        watermark,
        pendingTurns,
        job: null,
        latePendingReview,
        latePendingReviewAdded: latePendingReview,
        latePendingReviewTotal: countLateCapturePending(db),
        diagnostics,
      }
    }

    // 手上还有没做完的任务时不再开新的：否则第 9 轮进来会建出 [1,9]，
    // 和第 8 轮那个 [1,8] 覆盖同一段素材，同一批内容被摘要两次。
    // 等 [1,8] 完成、水位推到 8，下一次检查才会建 [9,16]。
    if (pendingDigestCount(db, bindingId) > 0) {
      return {
        status: 'below-threshold',
        watermark,
        pendingTurns,
        job: null,
        latePendingReview,
        latePendingReviewAdded: latePendingReview,
        latePendingReviewTotal: countLateCapturePending(db),
        diagnostics,
      }
    }

    // 区间边界 = 这一批轮次**分配到的消费序号**的首尾（裁定 B 第 2 条）。
    //
    // 分配就在这个事务里做完：先给「还没有号」的轮次按落库顺序发 `MAX+1..MAX+n`，
    // 再入队、再封存。三件事同事务意味着要么全成要么全不成——不会出现「号占了、素材没封」
    // 的空洞，也不会出现「素材封了、号还没落」的短号。
    // 空洞（已有号但没提交）在上面的 `aheadSeqs` 分支就停住了，这里只会是连续新素材。
    if (batchTurnIds.length === 0) {
      return {
        status: 'below-threshold',
        watermark,
        pendingTurns,
        job: null,
        latePendingReview,
        latePendingReviewAdded: latePendingReview,
        latePendingReviewTotal: countLateCapturePending(db),
        diagnostics,
      }
    }
    const allocated = allocateDigestTurnSeqs({
      db,
      bindingId,
      sessionRef,
      turnIds: batchTurnIds,
      nowIso: input.now.toISOString(),
    })
    const fromSeq = allocated.get(batchTurnIds[0] as string)
    const toSeq = allocated.get(batchTurnIds[batchTurnIds.length - 1] as string)
    if (fromSeq === undefined || toSeq === undefined || toSeq < fromSeq) {
      return {
        status: 'below-threshold',
        watermark,
        pendingTurns,
        job: null,
        latePendingReview,
        latePendingReviewAdded: latePendingReview,
        latePendingReviewTotal: countLateCapturePending(db),
        diagnostics,
      }
    }
    const enqueued = enqueueDigestJob({ db, bindingId, fromSeq, toSeq, now: input.now })
    if (enqueued.job !== null) {
      // 入队是幂等的：同区间同版本会拿回既有的那条任务。既有任务若已封存（input_count
      // 非空），再次「封存」等于往封好的集合里追加素材——那是 R1 明令禁止的。所以两条路
      // 必须分开：新建的才封存，拿回来的只登记迟到素材（第 85/8 轮 R2 第 1、2 行）。
      // 只封这一批（`batchTurnIds`）：开放轮、缺文本轮、跨窗口轮都没有号，不能顺手带进来。
      const unsealedTurnIds = new Set(batchTurnIds)
      const sealOutcome = sealDigestJobInputs({
        db,
        jobId: enqueued.job.jobId,
        bindingId,
        sessionRef,
        sealed: sealedInputs,
        nowIso: input.now.toISOString(),
        onlyTurns: unsealedTurnIds,
      })
      latePendingReview += sealOutcome.latePending
    }
    return {
      status: 'ready',
      watermark,
      pendingTurns,
      job: enqueued.job,
      latePendingReview,
      latePendingReviewAdded: latePendingReview,
      latePendingReviewTotal: countLateCapturePending(db),
      diagnostics,
    }
  }
}

/** C1 第 2 条用到的绑定事实（规划入口的归属复核）。 */
interface PlanBindingRow {
  session_ref?: string | null
  unbound_at?: string | null
  project_id?: string | null
  persona_id?: string | null
  platform?: string | null
}

/**
 * C1 第 2 条的归属复核（第 66/8 轮收紧为必填）：调用方声明的 persona / platform /
 * sessionRef 必须与绑定行**逐项相等**，不再有「没声明就跳过」的分支。
 * 返回非 null 表示拒绝（失败关闭，不建任务）。
 *
 * 与 `planEligibleDigestJob` 的「未解绑 + 项目 active」检查配套：
 * 一个管「你是不是这个归属」，一个管「这个归属现在还算不算数」。
 */
function scopeRejection(
  binding: PlanBindingRow,
  input: { sessionRef: string; personaId: string; platform: string },
): DigestEligibility | null {
  const declaredPersona = (input.personaId ?? '').trim()
  const declaredPlatform = normalizePlatform(input.platform)
  const declaredSession = (input.sessionRef ?? '').trim()
  const actualPersona = String(binding.persona_id ?? '')
  const actualPlatform = normalizePlatform(binding.platform)
  const actualSession = String(binding.session_ref ?? '')
  if (declaredPersona === '' || declaredPlatform === '' || declaredSession === '') return 'scope-mismatch'
  if (declaredPersona !== actualPersona) return 'scope-mismatch'
  if (declaredPlatform !== actualPlatform) return 'scope-mismatch'
  if (declaredSession !== actualSession) return 'scope-mismatch'
  return null
}

/**
 * 规划一条任务（不带资格复核）。
 *
 * 第 49 轮外部评审：检查与插入必须在同一个事务里。分成「先读 pendingDigestCount、
 * 再 enqueue」两步的话，两个并发规划者会同时看到「没活」而各插一条 [1,8]——
 * 单进程靠 JS 单线程碰不到，两个 worker 或两次并发检查就会漏。
 */
export function planDigestJob(input: PlanDigestInput): PlanDigestResult {
  const { db, bindingId } = input
  return db.transaction((): PlanDigestResult => {
    const binding = db.get<PlanBindingRow>(
      `SELECT session_ref, unbound_at, project_id, persona_id, platform
         FROM project_session_bindings WHERE binding_id = ?`,
      [bindingId],
    )
    const rejected = binding === undefined ? null : scopeRejection(binding, input)
    if (rejected !== null) {
      return { status: 'below-threshold', watermark: 0, pendingTurns: 0, job: null }
    }
    if (binding !== undefined) {
      const projectId = String(binding.project_id ?? '')
      const project =
        projectId === ''
          ? undefined
          : db.get<{ status?: string | null; persona_id?: string | null }>(
              `SELECT status, persona_id FROM projects WHERE project_id = ?`,
              [projectId],
            )
      if (
        project !== undefined &&
        String(project.persona_id ?? '') !== '' &&
        String(project.persona_id ?? '') !== String(binding.persona_id ?? '')
      ) {
        return { status: 'below-threshold', watermark: 0, pendingTurns: 0, job: null }
      }
    }
    return planDigestJobInner(input)
  })
}

/** 规划前的资格判定结果。`ok` 之外都表示「查过、不该排」。 */
export type DigestEligibility =
  | 'ok'
  | 'auto-off'
  | 'unbound'
  | 'project-inactive'
  /** 调用方声明的 persona/platform/sessionRef 与该绑定不一致（C1 第 2 条）。 */
  | 'scope-mismatch'
  /** 绑定指向的项目不属于同一个人格（跨人格 project 关联）。 */
  | 'project-persona-mismatch'
  /** 该绑定上有封存失效被冻结的任务，等人复查期间不再规划新的一批（C2-2 第 82/8 轮）。 */
  | 'sealed-inputs-quarantined'

export interface PlanEligibleInput extends PlanDigestInput {
  /**
   * 自动摘要总开关。默认 `true`（沿用既有行为），AM-1 接上配置后再由调用方传真实值。
   * 这个值在**规划写入的同一事务里**被复核，正常续排与启动恢复都走这条路径。
   */
  readonly autoEnabled?: boolean
}

export interface PlanEligibleResult extends PlanDigestResult {
  readonly eligibility: DigestEligibility
}

interface BindingFactsRow {
  session_ref?: string | null
  unbound_at?: string | null
  project_id?: string | null
  persona_id?: string | null
  platform?: string | null
}

/**
 * 带资格复核的规划：自动模式开启、绑定仍活动、项目仍 active，三项都在事务内判。
 *
 * P0-B2 要求「资格要在规划写入的同一事务内复核」——否则关掉自动模式/解绑/归档的
 * 瞬间正好有一个规划者在跑，就会留下一条谁都不该再处理的任务。
 */
export function planEligibleDigestJob(input: PlanEligibleInput): PlanEligibleResult {
  const { db, bindingId } = input
  return db.transaction((): PlanEligibleResult => {
    const binding = db.get<BindingFactsRow>(
      `SELECT session_ref, unbound_at, project_id, persona_id, platform
         FROM project_session_bindings WHERE binding_id = ?`,
      [bindingId],
    )
    if (binding === undefined || (binding.unbound_at ?? null) !== null) {
      return { eligibility: 'unbound', status: 'below-threshold', watermark: 0, pendingTurns: 0, job: null }
    }
    // C1 第 2 条：声明的作用域必须与绑定一致，否则规划入口拒绝建任务。
    if (scopeRejection(binding, input) !== null) {
      return {
        eligibility: 'scope-mismatch',
        status: 'below-threshold',
        watermark: 0,
        pendingTurns: 0,
        job: null,
      }
    }
    const projectId = String(binding.project_id ?? '')
    const project =
      projectId === ''
        ? undefined
        : db.get<{ status?: string | null; persona_id?: string | null }>(
            `SELECT status, persona_id FROM projects WHERE project_id = ?`,
            [projectId],
          )
    if (project === undefined || String(project.status ?? '') !== 'active') {
      return { eligibility: 'project-inactive', status: 'below-threshold', watermark: 0, pendingTurns: 0, job: null }
    }
    // 跨人格的 project 关联不认：绑定的 persona 与项目的 persona 必须一致。
    const projectPersona = String(project.persona_id ?? '')
    if (projectPersona !== '' && projectPersona !== String(binding.persona_id ?? '')) {
      return {
        eligibility: 'project-persona-mismatch',
        status: 'below-threshold',
        watermark: 0,
        pendingTurns: 0,
        job: null,
      }
    }
    if (input.autoEnabled === false) {
      return { eligibility: 'auto-off', status: 'below-threshold', watermark: 0, pendingTurns: 0, job: null }
    }
    // C2-2（第 82/8 轮）：该绑定有封存失效的冻结任务时不再规划新批次。
    // 否则会一次次排出跑不动（或跑完也推不动水位）的任务，把一次人工复查放大成积压。
    if (hasQuarantinedSeal(db, bindingId)) {
      return {
        eligibility: 'sealed-inputs-quarantined',
        status: 'sealed-inputs-quarantined',
        watermark: 0,
        pendingTurns: 0,
        job: null,
      }
    }
    const sessionRef = input.sessionRef !== '' ? input.sessionRef : String(binding.session_ref ?? '')
    if (sessionRef === '') {
      return { eligibility: 'unbound', status: 'below-threshold', watermark: 0, pendingTurns: 0, job: null }
    }
    const planned = planDigestJobInner({ ...input, sessionRef })
    return { eligibility: 'ok', ...planned }
  })
}

export interface ReplanAfterCommitInput {
  readonly db: DigestDb
  readonly bindingId: string
  readonly now: Date
  readonly leaseMs: number
  readonly autoEnabled?: boolean
}

/**
 * 提交之后的续排。只在本次**实际提交**之后调用。
 *
 * 异常不再静默吞掉：返回 `failed` 与错误文本，让调用方记一条能定位到 job 的诊断。
 * 已提交的摘要不会因为续排失败而回滚——两者本就分属不同事务。
 */
export function replanAfterCommit(input: ReplanAfterCommitInput): {
  readonly replan: DigestReplanOutcome
  readonly error: string | null
} {
  if (input.bindingId === '') return { replan: 'skipped-inactive', error: null }
  try {
    const row = input.db.get<BindingFactsRow>(
      `SELECT session_ref, unbound_at, persona_id, platform
         FROM project_session_bindings WHERE binding_id = ?`,
      [input.bindingId],
    )
    const sessionRef = typeof row?.session_ref === 'string' ? row.session_ref : ''
    if (row === undefined || (row.unbound_at ?? null) !== null || sessionRef === '') {
      return { replan: 'skipped-inactive', error: null }
    }
    const planned = planEligibleDigestJob({
      db: input.db,
      bindingId: input.bindingId,
      sessionRef,
      // 内部续排的作用域取自刚刚读到的绑定行本身（不是猜、也不是跳过校验）。
      personaId: String(row.persona_id ?? ''),
      platform: String(row.platform ?? ''),
      now: input.now,
      autoEnabled: input.autoEnabled,
    })
    if (planned.eligibility !== 'ok') return { replan: 'skipped-inactive', error: null }
    if (planned.status === 'ready' && planned.job !== null) return { replan: 'planned', error: null }
    return { replan: 'none', error: null }
  } catch (error) {
    return { replan: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}

export interface ResumeDigestInput {
  readonly db: DigestDb
  readonly now: Date
  readonly autoEnabled?: boolean
  readonly minTurns?: number
  /**
   * 入口闸的补充条件（第 37 轮评审第 2 条）：启动恢复也是「新建作业」的一条路径，
   * 必须复用与生产入口同一组条件（群仍允许、账号一致、路由可用）。
   *
   * 传 null/不传表示不过滤；回调抛错按「不允许」处理（失败关闭）。
   */
  readonly allowBinding?: ((binding: ResumeDigestBindingScope) => boolean) | null
}

/** 启动恢复时交给闸门的绑定作用域（与绑定行自身字段一致，不缺参）。 */
export interface ResumeDigestBindingScope {
  readonly bindingId: string
  readonly sessionRef: string
  readonly personaId: string
  readonly platform: string
}

export interface ResumedDigestBinding {
  readonly bindingId: string
  readonly eligibility: DigestEligibility
  readonly status: PlanDigestResult['status']
  readonly job: DigestJobRow | null
}

export interface ResumeDigestResult {
  readonly scanned: number
  readonly planned: number
  readonly results: readonly ResumedDigestBinding[]
  /** 本次恢复顺手冻结的任务条数（封存素材已被改动，等人工复查）。 */
  readonly quarantined: number
  /** 本次因入口条件不满足而跳过的绑定数（第 37 轮评审第 2 条）。 */
  readonly skippedByScope?: number
  /** 在本次准入范围内，因派发结果待核对而停滞的绑定数。 */
  readonly unresolvedDispatches?: number
  /** 本次恢复顺手登记的「封存后迟到素材」条数（第 85/8 轮 R2）。 */
  readonly latePendingReview: number
  /** 本次启动恢复新补登记的条数（第 86/8 轮补偿入口）。 */
  readonly latePendingReviewAdded?: number
  /** 累计待复查总量，见 `PlanDigestResult.latePendingReviewTotal`。 */
  readonly latePendingReviewTotal?: number
  /** 补偿入口单独补出的条数（含「本次规划没跑到任何绑定」的情况）。 */
  readonly latePendingCompensated?: number
  /**
   * 本次启动恢复遇到「因旧算法版本任务而暂停」的绑定（第 103/8 轮方案 C）。
   *
   * 不是错误，也不自动处置：只汇总出来让启动日志明确说「自动摘要暂停，待复查」，
   * 避免升级后无声停摆。
   */
  readonly legacyBlocked?: readonly ResumedLegacyBlocked[]
}

/** 启动恢复里「被旧版本任务挡住」的绑定摘要。 */
export interface ResumedLegacyBlocked {
  readonly bindingId: string
  readonly taskCount: number
  readonly currentVersion: string
  readonly tasks: readonly {
    readonly version: string
    readonly status: string
    readonly count: number
  }[]
}

/**
 * 启动恢复：把「已提交但没来得及续排」的积压补出来。
 *
 * 只扫「绑定仍活动且项目 active」的行，规划逻辑与续排完全共用
 * `planEligibleDigestJob`——两条路径的资格判定必须一模一样，否则重启会绕过运行时规则。
 * 幂等：已有后续区间时 `planEligibleDigestJob` 返回 `below-threshold`，不会新建；
 * 反复调用只会补出真正缺的那一条。本函数不建定时器、不发消息、不调用模型。
 *
 * C2-2（第 82/8 轮）：启动恢复是另一条「任务会被重新拾起」的入口，所以进来先按封存
 * 素材清一遍在途任务——素材被改动过的任务冻结成 `failed`，不等领取时才发现。
 */
export function resumeDigestBacklog(input: ResumeDigestInput): ResumeDigestResult {
  const nowIso = input.now.toISOString()
  // 第 86/8 轮第 3 条「补偿入口」：先补登记迟到素材——插件退出、写入中断、本功能上线前
  // 就已经存在的迟到行都在这条路上补齐；它不依赖下面按绑定的规划是否真的排出任务。
  const latePendingCompensated = compensateLateCaptureReviews(input.db, input.now)
  // 先冻结：顺序很重要——清扫必须在下面按绑定规划之前完成，否则同一轮里
  // 还会给一条已经坏掉的绑定排新任务。
  let quarantined = 0
  for (const outstanding of input.db.all<{ job_id?: string | null }>(
    `SELECT job_id FROM digest_jobs
      WHERE mode = 'range' AND status IN ('pending', 'running')
      ORDER BY created_at, job_id`,
  )) {
    const jobId = String(outstanding.job_id ?? '')
    if (jobId === '') continue
    const problem = sealedInputsProblem(input.db, jobId)
    if (problem !== null && quarantineSealedJob(input.db, jobId, problem, nowIso)) {
      quarantined += 1
    }
  }
  const rows = input.db.all<{
    binding_id?: string | null
    session_ref?: string | null
    persona_id?: string | null
    platform?: string | null
  }>(
    `SELECT b.binding_id AS binding_id, b.session_ref AS session_ref,
            b.persona_id AS persona_id, b.platform AS platform
       FROM project_session_bindings b
       JOIN projects p ON p.project_id = b.project_id
      WHERE b.unbound_at IS NULL
        AND p.status = 'active'
        AND b.persona_id = p.persona_id
      ORDER BY b.binding_id`,
  )
  const results: ResumedDigestBinding[] = []
  const legacyBlocked: ResumedLegacyBlocked[] = []
  let planned = 0
  let latePendingReview = 0
  let skippedByScope = 0
  let unresolvedDispatches = 0
  for (const row of rows) {
    const bindingId = String(row.binding_id ?? '')
    const sessionRef = typeof row.session_ref === 'string' ? row.session_ref : ''
    if (bindingId === '' || sessionRef === '') continue
    // 启动恢复同样要过生产入口那组条件（第 37 轮评审第 2 条）：
    // 群会话没有活 Agent 时，这里同样读不到路由，不能绕过入口自己建作业。
    if (input.allowBinding !== undefined && input.allowBinding !== null) {
      let allowed = false
      try {
        allowed =
          input.allowBinding({
            bindingId,
            sessionRef,
            personaId: String(row.persona_id ?? ''),
            platform: String(row.platform ?? ''),
          }) === true
      } catch {
        // 闸门抛错不能当成放行：宁可这次少补一条，也不要建出跑不动的作业。
        allowed = false
      }
      if (!allowed) {
        skippedByScope += 1
        continue
      }
    }
    const plannedOne = planEligibleDigestJob({
      db: input.db,
      bindingId,
      sessionRef,
      // 启动恢复同样把绑定行自己的归属填回去，避免「缺参即跳过」的口子。
      personaId: String(row.persona_id ?? ''),
      platform: String(row.platform ?? ''),
      now: input.now,
      autoEnabled: input.autoEnabled,
      minTurns: input.minTurns,
    })
    if (plannedOne.status === 'ready' && plannedOne.job !== null) planned += 1
    // blockedBy 只描述第一个水位缺口，后段也可能有已派发但未结算的旧任务。
    // 按已准入绑定计一次；不改变首个阻塞原因、租约或后续规划。
    if (plannedOne.blockedBy?.dispatchUnresolved ||
        ((plannedOne.eligibility === 'sealed-inputs-quarantined' || plannedOne.status === 'blocked-by-uncommitted-range') &&
          hasUnresolvedDigestDispatch(input.db, bindingId))) {
      unresolvedDispatches += 1
    }
    if (plannedOne.blocking?.reason === 'legacy-algorithm-version') {
      legacyBlocked.push({
        bindingId,
        taskCount: plannedOne.blocking.taskCount,
        currentVersion: plannedOne.blocking.currentVersion,
        tasks: plannedOne.blocking.tasks,
      })
    }
    latePendingReview += plannedOne.latePendingReview ?? 0
    results.push({
      bindingId,
      eligibility: plannedOne.eligibility,
      status: plannedOne.status,
      job: plannedOne.job,
    })
  }
  return {
    scanned: results.length,
    planned,
    results,
    quarantined,
    latePendingReview,
    latePendingReviewAdded: latePendingReview,
    latePendingReviewTotal: countLateCapturePending(input.db),
    latePendingCompensated,
    legacyBlocked,
    skippedByScope,
    unresolvedDispatches,
  }
}


/**
 * C2-2D D2：摘要任务的**生产执行器**。
 *
 * 规划侧（`planDigestJob` / `resumeDigestBacklog`）早就把作业写进了 `digest_jobs`，
 * 但此前没有任何代码去领取并执行它——`session_digests` 永远是空的，诊断页 DG-07
 * 只能如实写 `workerWired: false`。这个模块补的就是那一段。
 *
 * 三条硬规矩（第 224 轮外部评审定，不得放宽）：
 *
 * 1. **先判能力再领取**。没有可用的 `summarize` 时本轮处理 0 条，作业状态、
 *    `attempts`、水位一律保持原值——不能拿「领取后失败」冒充「能力缺失」，
 *    否则队列会被无谓的重试次数污染。领取**之后**才出现的问题（抛错、空正文）
 *    才按既有失败语义结算。
 *
 * 2. **模型调用不在事务里，领取与结算各用一次自己的租约**。完成/失败都带领取时
 *    拿到的 `attempts`；任何一侧回 `lease-lost` 说明这条作业已经属于别人，
 *    立刻停止结算并结束本轮（不再继续领后续作业，避免连续撞租约）。
 *
 * 3. **组装输入时核归属**。作业所属绑定与会话、封存素材的来源必须同会话、
 *    同 persona；读不全就直接失败，绝不把「不确定是谁说的」内容交给模型。
 *
 * `bodyJson` 沿用 C2-2 已冻结的字段语义（`goal` / `completed` / `blockers` /
 * `nextSteps` / `itemKey`，见 `src/lib/project-handoff-routes.ts`），另加
 * `fromSeq` / `toSeq` / `turns` / `provider` / `model` 供审计。
 */

import { CODE, PsycheError } from './errors.js'
import {
  andExternalSourceActive,
  sourceCanBeDerived,
  DIGEST_LEASE_MS,
  claimDigestJob,
  reserveDigestDispatch,
  completeDigestJob,
  failDigestJobResult,
  type DigestDb,
  type DigestJobRow,
} from './store.js'

/** 自动摘要写进 `bodyJson.itemKey` 的固定值，与手动保存的 `manual` 区分。 */
export const DIGEST_WORKER_ITEM_KEY = 'auto'

/** 一条作业的素材（按封存顺序）。 */
export interface DigestWorkerTurn {
  readonly turnId: string
  readonly lines: readonly string[]
}

export interface DigestWorkerInput {
  readonly jobId: string
  readonly bindingId: string
  readonly sessionRef: string
  readonly fromSeq: number
  readonly toSeq: number
  readonly turnCount: number
  readonly turns: readonly DigestWorkerTurn[]
  readonly sourceIds: readonly string[]
}

export interface DigestSummary {
  readonly goal: string
  readonly completed?: readonly string[]
  readonly blockers?: readonly string[]
  readonly nextSteps?: readonly string[]
  readonly provider: string
  readonly model: string
}

/** 本条作业真正要用的 provider/model（取自作业所属会话的 Agent）。 */
export interface DigestRoute {
  readonly provider: string
  readonly model: string
}

/** 生产实现由 `src/index.ts` 接到当前 provider/model；测试注入替身。 */
export type DigestSummarizer = (
  input: DigestWorkerInput, route: DigestRoute, recheck?: () => void,
) => Promise<DigestSummary>

export interface DigestWorkerOptions {
  readonly db: DigestDb
  readonly now?: () => Date
  /** 单轮最多领几条；默认 1。 */
  readonly maxJobs?: number
  /** System context must permit background dispatch before touching the queue. */
  readonly canStart?: () => boolean
  /** 没有它就一条也不领（见规矩 1）。 */
  readonly summarize?: DigestSummarizer | null
  /** 交给 `completeDigestJob` 做续排裁决；默认 false。 */
  readonly autoEnabled?: boolean
  /**
   * 这一轮真正要用的路由。**没有路由就不调模型**（评审第 11 轮第 1 条：
   * 不得借用前台会话的模型把后台会话原文发出去）。
   */
  readonly resolveRoute?: (target: { readonly sessionRef: string; readonly bindingId: string }) => DigestRoute | null
  /** 调模型前的最后一次授权复核；返回 false 就跳过本轮（不烧 attempts）。 */
  readonly authorize?: (target: { readonly sessionRef: string; readonly bindingId: string }) => boolean
  /** 失败后的重试间隔（按已尝试次数取），默认 [60s, 300s]。 */
  readonly retryDelayMs?: readonly number[]
  readonly warn?: (code: string) => void
}

export type DigestWorkerFailure =
  | 'no-summarizer'
  | 'route-unavailable'
  | 'not-authorized'
  | 'inputs-missing'
  | 'attribution-unverified'
  | 'summarize-failed'
  | 'activity-budget'
  | 'foreground-busy'
  | 'binding-busy'
  | 'summary-invalid'
  | 'response-unattributed'
  | 'dispatch-unresolved'
  | 'empty-summary'
  | 'lease-lost'

export interface DigestWorkerStep {
  readonly jobId: string
  readonly status: 'succeeded' | 'failed' | 'lease-lost' | 'deferred'
  readonly failure?: DigestWorkerFailure
  readonly digestChars: number
}

export interface DigestWorkerRun {
  /** 领到并试着跑的条数（能力缺失时为 0）。 */
  readonly processed: number
  readonly succeeded: number
  readonly failed: number
  /** 领取后主动退回队列的条数（无路由、已撤权）。 */
  readonly deferred: number
  /** 能力缺失时非空：本轮什么都没动。 */
  readonly skipped: 'no-summarizer' | null
  readonly steps: readonly DigestWorkerStep[]
}

interface InputRow {
  source_id?: string | null
  ordinal?: number | null
  turn_id?: string | null
}

interface SourceRow {
  text?: string | null
  origin?: string | null
  session_ref?: string | null
  persona_id?: string | null
  captured_at?: string | null
  time_source?: string | null
  /** 第 22 轮：可追溯的事件时间（metadata.dsh.eventAt）；旧行可能缺失。 */
  event_at?: string | null
}

interface BindingRow {
  session_ref?: string | null
  persona_id?: string | null
  bound_at?: string | null
  unbound_at?: string | null
}

/**
 * 严格 ISO 解析：只认「带时区」的完整时间串。
 *
 * 和 core 的 `parseIsoInstant` 同口径，但这里只用得到毫秒数，所以在本地实现一份，
 * 避免为了一个函数把 core 的内部工具也导出。解析失败返回 null（= 时间未知）。
 */
function isoMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) return null
  const ms = Date.parse(text)
  if (!Number.isFinite(ms)) return null
  return Math.abs(ms) <= 8.64e15 ? ms : null
}

/**
 * 跑一轮。返回本轮实际发生了什么，调用方（定时器、诊断页）据此记账。
 *
 * 不抛异常：任何一条作业的失败都收敛成 `steps` 里的一步。调用方要区分
 * 「没接线」「队列为空」「跑了但失败」时看 `skipped` / `processed` / `failed`。
 */
export async function runDigestWorkerOnce(options: DigestWorkerOptions): Promise<DigestWorkerRun> {
  const summarize = options.summarize ?? null
  const steps: DigestWorkerStep[] = []
  const empty = (skipped: 'no-summarizer' | null): DigestWorkerRun => ({
    processed: steps.length,
    succeeded: steps.filter((step) => step.status === 'succeeded').length,
    failed: steps.filter((step) => step.status === 'failed').length,
    deferred: steps.filter((step) => step.status === 'deferred').length,
    skipped,
    steps,
  })

  if (summarize === null) return empty('no-summarizer')

  const now = options.now ?? (() => new Date())
  const maxJobs = Math.max(0, Math.floor(options.maxJobs ?? 1))

  for (let index = 0; index < maxJobs; index += 1) {
    if (options.canStart?.() === false) break
    const claimed = claimDigestJob({ db: options.db, now: now() })
    if (claimed === null) break

    // 调模型前先核路由与授权：拿不准就这一轮不跑，绝不把原文交给不确定的地方。
    const target = { sessionRef: targetSessionRef(options.db, claimed), bindingId: claimed.bindingId }
    const route = options.resolveRoute?.(target) ?? null
    if (options.resolveRoute !== undefined && route === null) {
      options.warn?.('DIGEST_ROUTE_UNAVAILABLE')
      const deferred = releaseClaim(options.db, claimed, 'digest-route-unavailable', now)
      steps.push({
        jobId: claimed.jobId,
        status: deferred ? 'deferred' : 'lease-lost',
        failure: deferred ? 'route-unavailable' : undefined,
        digestChars: 0,
      })
      break
    }
    if (options.authorize !== undefined && !options.authorize(target)) {
      options.warn?.('DIGEST_NOT_AUTHORIZED')
      const deferred = releaseClaim(options.db, claimed, 'digest-not-authorized', now)
      steps.push({
        jobId: claimed.jobId,
        status: deferred ? 'deferred' : 'lease-lost',
        failure: deferred ? 'not-authorized' : undefined,
        digestChars: 0,
      })
      break
    }

    const step = await runOne(options, summarize, claimed, now, route ?? { provider: 'unspecified', model: 'unspecified' }, target)
    steps.push(step)
    // 租约已经被别人拿走：收手，不再继续领（规矩 2）。
    if (step.status === 'lease-lost') break
  }

  return empty(null)
}

/** 作业所属绑定的会话标识；读不到就是空串（调用方的路由解析会因此返回 null）。 */
function targetSessionRef(db: DigestDb, job: DigestJobRow): string {
  const row = db.get<{ session_ref?: string | null }>(
    `SELECT session_ref FROM project_session_bindings WHERE binding_id = ?`,
    [job.bindingId],
  )
  return typeof row?.session_ref === 'string' ? row.session_ref : ''
}

/**
 * 把刚领到的作业**原样退回**队列：`attempts` 减回去、状态回 `pending`。
 *
 * 为什么必须减：这两条退路（无路由、已撤权）根本没调模型。若照既有失败语义
 * 结算，一次部署里没有 Agent 就会把队列的 attempts 烧光，最后整批作业转
 * `failed`——那是**能力缺失冒充失败**，正是本模块第 1 条硬规矩要防的。
 *
 * 条件全部写进 WHERE：只有还握着同一次领取、且仍 `running` 的行才会被改。
 * 改到 0 行说明租约已经属于别人，调用方按 `lease-lost` 收手。
 */
function releaseClaim(db: DigestDb, job: DigestJobRow, errorCode: string, now: () => Date, deniedBeforeSend = false): boolean {
  // 退路的延后只留一个轮询间隔：这两种情况是「现在还不能跑」，不是「跑失败了」。
  // 之前写成 10 分钟，会让「Agent 刚加载好」也白等十分钟——第 17 轮裁定要求
  // 观察到的必须是 worker 真去核对了路由，而不是被自己的退避挡住。
  // A rejected transport admission proves no hand-off, even at expiry.
  // Otherwise a late revocation must leave an expired dispatch to reconciliation.
  // In either case, never release a newer claim reusing the same attempt count.
  const at = now()
  const result = db.run(
    `UPDATE digest_jobs
        SET status = 'pending',
            attempts = MAX(attempts - 1, 0),
            error_code = ?,
            next_retry_at = ?,
            claimed_at = NULL,
            updated_at = ?
      WHERE job_id = ? AND binding_id = ? AND mode = 'range' AND status = 'running' AND attempts = ?
        AND claimed_at = ? AND (? = 1 OR claimed_at > ?)`,
    [errorCode, new Date(at.getTime() + 60_000).toISOString(), at.toISOString(), job.jobId, job.bindingId,
      job.attempts, job.claimedAt, deniedBeforeSend ? 1 : 0, new Date(at.getTime() - DIGEST_LEASE_MS).toISOString()],
  )
  return result.changes > 0
}

async function runOne(
  options: DigestWorkerOptions,
  summarize: DigestSummarizer,
  job: DigestJobRow,
  now: () => Date,
  route: DigestRoute,
  target: { readonly sessionRef: string; readonly bindingId: string },
): Promise<DigestWorkerStep> {
  const delays = options.retryDelayMs ?? [60_000, 300_000]
  const fail = (failure: DigestWorkerFailure, errorCode: string): DigestWorkerStep => {
    const spent = Math.max(0, job.attempts)
    // 用尽既定次数就转终态：否则一条永远解析不了的作业会一直占着队列。
    // A completed but unattributable reply may already have been billed.
    if (failure === 'response-unattributed' || failure === 'dispatch-unresolved' || spent > delays.length) {
      const at = now()
      const result = options.db.run(
        `UPDATE digest_jobs SET status = 'failed', error_code = ?, next_retry_at = NULL, updated_at = ?, finished_at = ?
         WHERE job_id = ? AND mode = 'range' AND status = 'running' AND attempts = ?
           AND claimed_at = ? AND claimed_at > ?`,
        [errorCode, at.toISOString(), at.toISOString(), job.jobId, job.attempts, job.claimedAt,
          new Date(at.getTime() - DIGEST_LEASE_MS).toISOString()],
      )
      if (result.changes === 0) return { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
      return { jobId: job.jobId, status: 'failed', failure, digestChars: 0 }
    }
    const delay = spent <= delays.length ? delays[Math.max(0, spent - 1)] ?? 60_000 : 60_000
    const result = failDigestJobResult({
      db: options.db,
      jobId: job.jobId,
      attempts: job.attempts,
      errorCode,
      now: now(),
      nextRetryAt: new Date(now().getTime() + delay),
    })
    return result.status === 'recorded'
      ? { jobId: job.jobId, status: 'failed', failure, digestChars: 0 }
      : // `lease-lost`（别人重领）与 `not-running`（别人已经收口）都是「这次失败没被记下」，
        // 一律认输，绝不把别人的终态改写成自己的失败。
        { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
  }

  const loaded = loadInput(options.db, job)
  if (loaded.ok === false) {
    options.warn?.(loaded.code)
    // 时间归属不成立（越界或时间未知）不是「模型失败」：这条作业的素材本身不该发出去，
    // 记失败只会三次之后把它标成 failed，看起来像摘要坏了。退回到待处理，等人工/规划处理。
    if (loaded.code === 'DIGEST_INPUT_OUT_OF_WINDOW') {
      const released = releaseClaim(options.db, job, 'digest-input-out-of-window', now)
      return released
        ? { jobId: job.jobId, status: 'deferred', failure: 'attribution-unverified', digestChars: 0 }
        : { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
    }
    return fail(loaded.failure, loaded.code)
  }

  const checkAuthorization = (): DigestWorkerStep | null => {
    if (options.authorize === undefined || options.authorize(target)) return null
    options.warn?.('DIGEST_NOT_AUTHORIZED')
    const released = releaseClaim(options.db, job, 'digest-not-authorized', now)
    return released
      ? { jobId: job.jobId, status: 'deferred', failure: 'not-authorized', digestChars: 0 }
      : { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
  }
  const beforeRequest = checkAuthorization()
  if (beforeRequest) return beforeRequest

  const sealed = JSON.stringify(loaded.input)
  // Called by the host admission callback under the same write reservation
  // as the transport hand-off. No authorization survives a retry by itself.
  const recheck = () => {
    const active = options.db.get(
      `SELECT 1 FROM digest_jobs WHERE job_id = ? AND binding_id = ? AND status = 'running'
       AND attempts = ? AND claimed_at = ? AND claimed_at > ?`,
      [job.jobId, job.bindingId, job.attempts, job.claimedAt, new Date(now().getTime() - DIGEST_LEASE_MS).toISOString()],
    )
    const liveRoute = options.resolveRoute?.(target)
    const latest = loadInput(options.db, job)
    if (!active || options.authorize?.(target) !== true ||
        liveRoute?.provider !== route.provider || liveRoute.model !== route.model ||
        !latest.ok || JSON.stringify(latest.input) !== sealed) {
      throw new PsycheError(CODE.finalCheck, '摘要任务、模型或素材授权已变化')
    }
  }
  // The authorized provider may hand off before its stream settles or
  // before the host transaction commits. Persist the intent independently
  // of that transaction. The local, non-authorized adapter has no transport.
  if (options.authorize) {
    const intent = reserveDigestDispatch(options.db, job, now())
    if (intent === 'deferred') return { jobId: job.jobId, status: intent, failure: 'binding-busy', digestChars: 0 }
    if (intent === 'lease-lost') return { jobId: job.jobId, status: intent, digestChars: 0 }
  }
  let summary: DigestSummary
  try {
    summary = await summarize(loaded.input, route, recheck)
  } catch (error) {
    const code = typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code: string }).code) : ''
    // An unattributable response follows dispatch. Revocation must not turn
    // this into a pre-dispatch deferral that refunds and retries the attempt.
    if (code === 'digest-dispatch-unresolved') {
      options.warn?.('DIGEST_DISPATCH_UNRESOLVED')
      return fail('dispatch-unresolved', code)
    }
    if (code === 'digest-response-unattributed') {
      options.warn?.('DIGEST_RESPONSE_UNATTRIBUTED')
      return fail('response-unattributed', code)
    }
    if (error instanceof Error && (error.message === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET' ||
        error.message === 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY')) {
      const failure = error.message === 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY' ? 'foreground-busy' : 'activity-budget'
      const released = releaseClaim(options.db, job, `digest-${failure}`, now, true)
      return released
        ? { jobId: job.jobId, status: 'deferred', failure, digestChars: 0 }
        : { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
    }
    if (code === CODE.finalCheck) {
      options.warn?.('DIGEST_ADMISSION_DENIED')
      const released = releaseClaim(options.db, job, 'digest-admission-denied', now, true)
      return released
        ? { jobId: job.jobId, status: 'deferred', failure: 'not-authorized', digestChars: 0 }
        : { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
    }
    const authorization = checkAuthorization()
    if (authorization) return authorization
    if (code === 'digest-summary-invalid') {
      options.warn?.('DIGEST_SUMMARY_INVALID')
      return fail('summary-invalid', 'digest-summary-invalid')
    }
    options.warn?.('DIGEST_SUMMARIZE_FAILED')
    return fail('summarize-failed', 'digest-summarize-failed')
  }
  const afterRequest = checkAuthorization()
  if (afterRequest) return afterRequest

  const body = buildBody(summary, loaded.input)
  if (body === null) {
    options.warn?.('DIGEST_SUMMARY_EMPTY')
    return fail('empty-summary', 'digest-summary-empty')
  }

  let denial: DigestWorkerFailure = 'not-authorized'
  const completed = completeDigestJob({
    db: options.db,
    jobId: job.jobId,
    attempts: job.attempts,
    bodyJson: JSON.stringify(body),
    sourceIds: loaded.input.sourceIds,
    now: now(),
    autoEnabled: options.autoEnabled === true,
    authorize() {
      if (options.authorize && !options.authorize(target)) return false
      const currentInput = loadInput(options.db, job)
      if (currentInput.ok) return JSON.stringify(currentInput.input) === sealed
      denial = currentInput.failure
      return false
    },
  })
  if (completed.status === 'authorization-changed') {
    options.warn?.('DIGEST_COMMIT_AUTHORIZATION_CHANGED')
    const released = releaseClaim(options.db, job, 'digest-commit-authorization-changed', now)
    return released ? { jobId: job.jobId, status: 'deferred', failure: denial, digestChars: 0 }
      : { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
  }
  if (completed.status === 'completed') {
    return { jobId: job.jobId, status: 'succeeded', digestChars: body.goal.length }
  }
  if (completed.status === 'replayed') {
    // 这条作业已经有摘要了（别人先结算成功）：本次写入没有发生，按被顶掉处理。
    options.warn?.('DIGEST_SETTLE_REPLAYED')
    return { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
  }
  if (completed.status === 'lease-lost') {
    // 结算被顶掉：不是「失败」，而且不能再动这条作业。
    options.warn?.('DIGEST_LEASE_LOST')
    return { jobId: job.jobId, status: 'lease-lost', digestChars: 0 }
  }
  options.warn?.(`DIGEST_COMPLETE_${completed.status.toUpperCase().replace(/-/g, '_')}`)
  return { jobId: job.jobId, status: 'failed', failure: 'lease-lost', digestChars: 0 }
}

type Loaded =
  | { readonly ok: true; readonly input: DigestWorkerInput }
  | { readonly ok: false; readonly failure: DigestWorkerFailure; readonly code: string }

/**
 * 读封存素材并核对归属。任何一行读不到、或者来源不属于这条绑定，都失败关闭。
 *
 * 这里**不**再调 `verifySealedJobInputs()`：那条校验在领取时已经跑过一次
 * （`claimDigestJob` 里），重复调用只会在同一轮里制造两个真相。
 */
function loadInput(db: DigestDb, job: DigestJobRow): Loaded {
  const binding = db.get<BindingRow>(
    `SELECT session_ref, persona_id, bound_at, unbound_at FROM project_session_bindings WHERE binding_id = ?`,
    [job.bindingId],
  )
  const sessionRef = String(binding?.session_ref ?? '')
  const personaId = String(binding?.persona_id ?? '')
  if (binding === undefined || sessionRef === '' || personaId === '') {
    return { ok: false, failure: 'attribution-unverified', code: 'DIGEST_UNKNOWN_SESSION' }
  }
  if (binding?.unbound_at !== null && binding?.unbound_at !== undefined) {
    return { ok: false, failure: 'attribution-unverified', code: 'DIGEST_SESSION_UNBOUND' }
  }
  // 第 21 轮（D3 晚到消息反例）：封存侧再核一次「事件时间是否落在绑定区间」。
  // 为什么封存侧还要核：历史作业（修复前封存的）里可能已经躺着一批按接收时间归属的
  // 来源；只在规划入口拦截挡不住它们。这里宁可让整条作业停住，也不把绑定前的原文
  // 发给 Provider。窗口取左闭右开，和规划侧口径一致。
  const windowFromMs = isoMs(binding?.bound_at) ?? Number.NEGATIVE_INFINITY
  const windowToMs = binding?.unbound_at == null ? Number.POSITIVE_INFINITY : (isoMs(binding.unbound_at) ?? Number.POSITIVE_INFINITY)

  const rows = db.all<InputRow>(
    `SELECT source_id, ordinal, turn_id FROM digest_job_inputs WHERE job_id = ? ORDER BY ordinal`,
    [job.jobId],
  )
  if (rows.length === 0) return { ok: false, failure: 'inputs-missing', code: 'DIGEST_INPUTS_MISSING' }

  const turns = new Map<string, string[]>()
  const sourceIds: string[] = []
  for (const row of rows) {
    const sourceId = String(row.source_id ?? '')
    const turnId = String(row.turn_id ?? '')
    if (sourceId === '' || turnId === '') {
      return { ok: false, failure: 'attribution-unverified', code: 'DIGEST_INPUT_ROW_UNREADABLE' }
    }
    const source = db.get<SourceRow>(
      `SELECT s.text, s.origin, s.session_ref, s.persona_id, s.captured_at,
              json_extract(s.metadata, '$.dsh.timeSource') AS time_source,
              json_extract(s.metadata, '$.dsh.eventAt') AS event_at
         FROM sources s WHERE s.source_id = ?
          AND NOT EXISTS (
            WITH RECURSIVE evidence(source_id) AS (
              SELECT s.source_id
              UNION
              SELECT ref.value FROM evidence e JOIN sources q ON q.source_id=e.source_id
                JOIN json_each(CASE WHEN json_valid(q.quoted_source_refs) THEN q.quoted_source_refs ELSE '[]' END) ref
            )
            SELECT 1 FROM evidence e LEFT JOIN sources evidence_source ON e.source_id=evidence_source.source_id
            WHERE evidence_source.source_id IS NULL OR evidence_source.persona_id<>s.persona_id
              OR evidence_source.session_ref<>s.session_ref OR evidence_source.session_ref IS NULL
              OR NOT json_valid(evidence_source.quoted_source_refs)
              OR substr(ltrim(evidence_source.quoted_source_refs),1,1)<>'['
              OR NOT (${andExternalSourceActive('evidence_source')})
              OR NOT (${sourceCanBeDerived('evidence_source', 'handoff')})
              OR EXISTS (SELECT 1 FROM quarantined_sources q WHERE q.source_id=e.source_id)
          )`,
      [sourceId],
    )
    if (source === undefined) {
      return { ok: false, failure: 'attribution-unverified', code: 'DIGEST_INPUT_SOURCE_MISSING' }
    }
    // 归属：会话与 persona 都必须对得上。对不上就当「不知道是谁说的」处理。
    if (String(source.session_ref ?? '') !== sessionRef || String(source.persona_id ?? '') !== personaId) {
      return { ok: false, failure: 'attribution-unverified', code: 'DIGEST_INPUT_FOREIGN' }
    }
    // 时间归属：只认「来自事件」且可解析的时间戳，并且必须落在绑定窗口内。
    // 缺时间、时间来源不可信、落在窗口外，一律停整条作业（reason=attribution-unverified），
    // 由调用方按退路处理，不消耗模型失败次数。
    //
    // 第 22 轮：`time_source='event'` 只是标记，历史上有些行根本没有可追溯的
    // `metadata.dsh.eventAt`——那种行的时间等于「没有来源」，不能仅凭标记放行；
    // 要求 eventAt 存在且与 captured_at 同一时刻，才是完整的时间归属证据。
    const sourceMs = source.time_source === 'event' ? isoMs(source.captured_at) : null
    const declaredMs = isoMs(source.event_at)
    if (sourceMs === null || declaredMs === null || declaredMs !== sourceMs) {
      return { ok: false, failure: 'attribution-unverified', code: 'DIGEST_INPUT_OUT_OF_WINDOW' }
    }
    if (sourceMs < windowFromMs || sourceMs >= windowToMs) {
      return { ok: false, failure: 'attribution-unverified', code: 'DIGEST_INPUT_OUT_OF_WINDOW' }
    }
    const text = typeof source.text === 'string' ? source.text.trim() : ''
    if (text === '') continue
    const origin = String(source.origin ?? 'unknown')
    const list = turns.get(turnId) ?? []
    list.push(`${origin}: ${text}`)
    turns.set(turnId, list)
    sourceIds.push(sourceId)
  }
  if (sourceIds.length === 0) {
    return { ok: false, failure: 'inputs-missing', code: 'DIGEST_INPUT_TEXT_MISSING' }
  }

  return {
    ok: true,
    input: {
      jobId: job.jobId,
      bindingId: job.bindingId,
      sessionRef,
      fromSeq: job.fromSeq,
      toSeq: job.toSeq,
      turnCount: turns.size,
      turns: [...turns.entries()].map(([turnId, lines]) => ({ turnId, lines })),
      sourceIds,
    },
  }
}

interface DigestBody {
  readonly itemKey: string
  readonly goal: string
  readonly completed: readonly string[]
  readonly blockers: readonly string[]
  readonly nextSteps: readonly string[]
  readonly fromSeq: number
  readonly toSeq: number
  readonly turns: number
  readonly provider: string
  readonly model: string
}

/** 正文为空就当这次没摘要——写一条空摘要比失败更难查。 */
function buildBody(summary: DigestSummary, input: DigestWorkerInput): DigestBody | null {
  const goal = typeof summary.goal === 'string' ? summary.goal.trim() : ''
  if (goal === '') return null
  return {
    itemKey: DIGEST_WORKER_ITEM_KEY,
    goal,
    completed: cleanList(summary.completed),
    blockers: cleanList(summary.blockers),
    nextSteps: cleanList(summary.nextSteps),
    fromSeq: input.fromSeq,
    toSeq: input.toSeq,
    turns: input.turnCount,
    provider: String(summary.provider ?? ''),
    model: String(summary.model ?? ''),
  }
}

function cleanList(value: readonly string[] | undefined): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter((item) => item !== '')
}

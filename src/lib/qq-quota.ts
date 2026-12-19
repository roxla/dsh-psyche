/**
 * 对象级发言上限的预占账本（QQ-UI-4 A 批）。
 *
 * 契约见 `docs/design/qq-ui-4-quota-contract.md`（v4，第 186 轮裁定）。
 * 三条不能省的纪律：
 *
 * 1. **发送许可 = 一次成功的状态转移**。`reserved → dispatching` 的条件更新
 *    `changes() === 1` 且事务提交成功，才是唯一许可；读到 `dispatching` 不构成许可。
 *    因此调用方必须先拿到 `dispatch()` 的返回值，再决定是否调用发送接口。
 * 2. **代次（epoch）是崩溃恢复的失效依据**。桥接每次启动把 `executor_epoch` 抬一格；
 *    `dispatch` 把当前代次写进行。恢复扫描只处置代次更旧的行——同一代次内的「超时」
 *    不能证明原执行者已死，因此不得据此改判。
 * 3. **用量由窗口内的行现算**，不建计数器表：分钟/小时是滚动窗口，固定 window_start
 *    的计数回答不了「此刻往前 60 秒有几条」。
 *
 * 这个文件只依赖一个窄 db 接口（all / run / transaction），可以在没有宿主的情况下测。
 */

/** 账本需要的最小数据库接口（`packages/core` 的 adapter 满足；测试可直接用真 sqlite）。 */
export interface QqQuotaDb {
  all<T>(sql: string, params?: readonly (string | number | null)[]): T[]
  run(sql: string, params?: readonly (string | number | null)[]): { changes: number }
  transaction<T>(fn: () => T): T
}

import type { QqQuotaDispatchResult, QqQuotaLimits, QqQuotaPeriod, QqQuotaReserveResult, QqQuotaScope, QqQuotaSettleOutcome, QqQuotaTarget } from 'dsh-psyche-qq/business/qq-quota-policy'
export type { QqQuotaDispatchResult, QqQuotaLimits, QqQuotaPeriod, QqQuotaReserveResult, QqQuotaScope, QqQuotaSettleOutcome, QqQuotaTarget } from 'dsh-psyche-qq/business/qq-quota-policy'
export { qqReplyDeliveryKey, resolveQqQuotaLimits } from 'dsh-psyche-qq/business/qq-quota-policy'

/** 未结算预占的存活期：只用于回收**从未进入 dispatching** 的行。 */
export const QQ_QUOTA_TTL_MS = 10 * 60 * 1000

/**
 * 额度自然日窗口使用的有效时区（第 188 轮第 4 条）。
 *
 * 插件里回复时段与提醒的「一天」都是按这个时区算的，额度不能另起一套；
 * 需要改时区时改这一处，别在调用点各写各的。
 */
export const QQ_QUOTA_TIME_ZONE = 'Asia/Shanghai'

/**
 * 领取凭据（Schema v48）。
 *
 * 每次预占（含提醒受限重新预占）生成一个新的随机凭据并落库；派发、放弃以及派发复核
 * 失败后的释放都按它做条件更新。执行者代次只能区分「哪一代进程」，同代内的两次领取
 * （生产中就是同一个 worker 延后后重领）只能靠这个凭据区分。
 */
let quotaClaimSeq = 0
function newClaimToken(at: number): string {
  quotaClaimSeq += 1
  return `qc_${at.toString(36)}_${quotaClaimSeq.toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/** 计费行（占额度的状态）。`unknown` 也占额度，直到窗口把它的 charged_at 移出去。 */
const CHARGED_STATES = "('reserved','dispatching','sent','unknown')"

interface ReservationRow {
  reservation_id: string
  state: string
  charged_at: number
  dispatch_epoch: number
  claim_token: string | null
}

interface MetaRow {
  clock_high_water: number
  executor_epoch: number
  executor_id: string
}

/**
 * 自然日窗口（配置时区）。
 *
 * 用 `Intl` 取该时区下的「今天已经过了多少秒」，再从这个时刻往回推，得到当日 00:00
 * 的 UTC 毫秒。这样跨午夜与跨时区变更都不需要自己维护时区表；夏令时的边界按
 * `Intl` 给出的墙上时间处理，与界面显示的时间一致。
 */
export function qqQuotaDayWindow(nowMs: number, timeZone: string): { start: number; end: number } {
  const wall = (at: number): { date: string; seconds: number; fractional: number } => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(at))
    const pick = (type: string): string => {
      const found = parts.find((part) => part.type === type)
      return found === undefined ? '00' : found.value
    }
    // hour 在部分实现里把午夜给成 "24"，归一到 0。
    const hour = Number(pick('hour')) % 24
    return {
      date: `${pick('year')}-${pick('month')}-${pick('day')}`,
      seconds: (hour * 60 + Number(pick('minute'))) * 60 + Number(pick('second')),
      fractional: at % 1000,
    }
  }
  const today = wall(nowMs)
  const naive = nowMs - today.seconds * 1000 - today.fractional
  const candidates = [naive, naive + 3600 * 1000, naive - 3600 * 1000, naive + 2 * 3600 * 1000, naive - 2 * 3600 * 1000]
  for (const candidate of candidates) {
    const parts = wall(candidate)
    if (parts.date === today.date && parts.seconds === 0) return { start: candidate, end: candidate + 24 * 60 * 60 * 1000 }
  }
  // 极端时区（夏令时跨度超过两小时）兜底：仍按墙上时间回推，宁可窗口偏一小时也不给额度。
  return { start: naive, end: naive + 24 * 60 * 60 * 1000 }
}

/** 某一周期在 `now` 时刻的窗口区间（左开右闭，端点按「恰好到期即移出」处理）。 */
export function qqQuotaWindow(period: QqQuotaPeriod, nowMs: number, timeZone: string): { start: number; end: number } {
  if (period === 'minute') return { start: nowMs - 60 * 1000, end: nowMs }
  if (period === 'hour') return { start: nowMs - 60 * 60 * 1000, end: nowMs }
  return qqQuotaDayWindow(nowMs, timeZone)
}

/** 周期名给人看的写法（诊断事件与界面共用，避免两处各写一套）。 */
export const QQ_QUOTA_PERIOD_LABEL: Record<QqQuotaPeriod, string> = {
  minute: '每分钟',
  hour: '每小时',
  day: '每日',
}

const ALL_PERIODS: readonly QqQuotaPeriod[] = ['minute', 'hour', 'day']

/**
 * 预占账本。
 *
 * `now` 与 `timeZone` 都可注入，测试能把时钟推着走；生产里 `now` 缺省用 `Date.now()`。
 */
export class QqQuotaLedger {
  readonly #db: QqQuotaDb
  #timeZone: string
  readonly #clock: () => number
  #executorId: string
  #epoch = 0
  #highWater = 0

  constructor(options: { db: QqQuotaDb; timeZone: string; executorId?: string; now?: () => number }) {
    this.#db = options.db
    this.#timeZone = options.timeZone
    this.#clock = options.now ?? (() => Date.now())
    this.#executorId = options.executorId ?? `qd_${Math.random().toString(36).slice(2)}`
    // 已在 v47 上跑过的库没有 delivery_seq 列（v47 是本次开发中的版本，不保证外部
    // 已经是最终形状）。补一次列，失败就算了——下一次 reserve 会再报出来。
    try {
      this.#db.run('ALTER TABLE qq_quota_meta ADD COLUMN delivery_seq INTEGER NOT NULL DEFAULT 0')
    } catch {
      // 列已存在（新库走 schema 建表）时 SQLite 报重复列，忽略。
    }
    // 第 199 轮补列：v48 先只加了 claim_token，`purpose` 是同一版本里后补的。
    // 已经用 44c5d08 建过库的实例缺这一列。和新库一样补一次，失败就保持原状——
    // 这种情况下 reserve 会带着 purpose 写入并立即报错，比悄悄按 reply 处理更安全。
    try {
      this.#db.run('ALTER TABLE qq_quota_reservations ADD COLUMN purpose TEXT')
    } catch {
      // 列已存在时忽略。
    }
  }

  /**
   * 本地逻辑投递号。
   *
   * 上游没有稳定身份（比如直接回话、拒绝文案）时用它做投递键的一部分：
   * 持久化递增，重启后接着往下发号，所以不会与旧行撞键；同一进程内也不会重复。
   */
  nextDeliveryId(): string {
    return this.#db.transaction(() => {
      this.#db.run('UPDATE qq_quota_meta SET delivery_seq = delivery_seq + 1 WHERE id = 1')
      const rows = this.#db.all<{ delivery_seq: number }>('SELECT delivery_seq FROM qq_quota_meta WHERE id = 1')
      return `d${rows.length === 0 ? 1 : Number(rows[0].delivery_seq)}`
    })
  }

  /** 当前执行者代次（派发时写进行，恢复扫描据此判断失效）。 */
  get epoch(): number {
    return this.#epoch
  }

  /**
   * 本实例的代次是否仍是库里的当前代次。
   *
   * 第 188 轮第 4 条：只读一次 meta，不缓存结论——新执行者可能刚刚抬过代，
   * 旧实例手里的缓存值证明不了自己还有权派发。
   */
  #epochIsCurrent(): boolean {
    const row = this.#readMeta()
    // 不把新代次写进本实例：一旦采纳，下一次派发就又「合法」了，fencing 就失效了。
    // 旧实例只能靠 syncEpoch()/beginEpoch() 显式重生，那属于新执行者路径。
    this.#highWater = Math.max(this.#highWater, row.clock_high_water)
    return row.executor_epoch === this.#epoch
  }

  /**
   * 桥接启动时抬一代。
   *
   * 这一步就是 fencing：抬代之后，旧执行者即使还活着也领不到新许可
   * （`dispatch` 会比对代次），它残留的 `dispatching` 行才可以被判成 `unknown`。
   */
  beginEpoch(): number {
    return this.#db.transaction(() => {
      this.#db.run('UPDATE qq_quota_meta SET executor_epoch = executor_epoch + 1, executor_id = ? WHERE id = 1', [
        this.#executorId,
      ])
      const row = this.#readMeta()
      this.#epoch = row.executor_epoch
      this.#highWater = row.clock_high_water
      return this.#epoch
    })
  }

  /** 读回已有代次（测试与诊断用，不抬代）。 */
  syncEpoch(): number {
    const row = this.#readMeta()
    this.#epoch = row.executor_epoch
    this.#highWater = row.clock_high_water
    return this.#epoch
  }

  /**
   * 记账时刻：`max(真实时钟, 高水位)`。
   *
   * 回拨时钟不能换来额度——高水位存单行元数据，跨清理与重启保留，因此这条保证
   * 不依赖明细行是否还在。
   */
  now(): number {
    const real = this.#clock()
    const at = Math.max(real, this.#highWater)
    if (real < this.#highWater - 5 * 60 * 1000) {
      // 回拨超过 5 分钟：不回退，只留痕（调用方负责记诊断），额度不放宽。
      return this.#highWater
    }
    return at
  }

  /** 生效的自然日时区（第 216 轮 C2）。 */
  timeZone(): string {
    return this.#timeZone
  }

  /**
   * 切换自然日时区。
   *
   * 语义：**新账**按新时区算自然日；既有行的 `charged_at` 原值不动，所以历史记录
   * 在新时区下的归属会跟着变——这正是「切换时区」该有的效果，不是数据迁移。
   * 滚动 60 秒 / 3600 秒窗口与时区无关，不受影响。
   */
  setTimeZone(timeZone: string): void {
    const zone = timeZone.trim()
    if (zone === '') throw new Error('timeZone 不能为空')
    // 时区名交给 Intl 判定：账本不猜，也不接受 Asia/China 这种近似写法。
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone })
    } catch {
      throw new Error(`不是有效的 IANA 时区：${zone}`)
    }
    this.#timeZone = zone
  }

  /** 某对象在某周期的已用量（诊断与界面用）。 */
  used(target: QqQuotaTarget, period: QqQuotaPeriod): number {
    const at = this.now()
    return this.#count(target, period, at)
  }

  /**
   * 预占一条发送名额。
   *
   * 单事务里做三件事：按投递键幂等核对 → 三窗计数 → 通过则写一行 `reserved`；
   * 任一窗口超限就整笔拒绝，**不写行**。
   */
  reserve(input: {
    target: QqQuotaTarget
    deliveryKey: string
    limits: QqQuotaLimits
    reservationId?: string
    /** 这条投递的用途。只有提醒（'reminder'）有资格走「受限重新预占」。 */
    purpose?: 'reply' | 'reminder'
  }): QqQuotaReserveResult {
    const key = input.deliveryKey.trim()
    if (key === '') throw new Error('deliveryKey 不能为空')
    // 第 187 轮第 3 条：崩溃遗留的 reserved 不能在额度判定里继续占位。
    // 每次预占前先按 TTL 收一遍（不依赖是否有定时器在跑）。
    this.expireReserved()
    return this.#db.transaction(() => {
      const at = Math.max(this.#clock(), this.#highWater)
      const existing = this.#db.all<{ reservation_id: string; state: string }>(
        'SELECT reservation_id, state FROM qq_quota_reservations WHERE account_id = ? AND scope = ? AND object_id = ? AND delivery_key = ?',
        [input.target.accountId, input.target.scope, input.target.objectId, key],
      )
      if (existing.length > 0) {
        // 第 194 轮第 1 条：提醒因额度不足在「派发复核」被挡下时，那一行会被置 released 并
        // 记 `quota-presend-<period>`——它能证明这次投递从未进入 dispatching。到点后同一条
        // 逻辑投递要能重新预占，否则提醒会一直显示「已延后」却永远发不出去。
        // 只对这一种 reason 开放，且原行就地回到 reserved（同一 reservation_id，保留审计链）。
        const reopenable = this.#db.all<{
          reservation_id: string
          state: string
          reason: string | null
          dispatched_at: number | null
          purpose: string | null
        }>(
          'SELECT reservation_id, state, reason, dispatched_at, purpose FROM qq_quota_reservations WHERE reservation_id = ?',
          [existing[0].reservation_id],
        )[0]
        // 第 198 轮裁定：重开资格必须同时满足四条，缺一不可——
        // ① 已置 released；② 原因**恰为**三窗之一（不是前缀匹配，避免普通回复混入）；
        // ③ dispatched_at IS NULL（能证明从未进入 dispatching）；
        // ④ 这条投递的用途是提醒（普通回复超限不补发）。
        const reopenReason = reopenable?.reason ?? ''
        const reopenableNow =
          reopenable !== undefined &&
          reopenable.state === 'released' &&
          (reopenReason === 'quota-presend-minute' ||
            reopenReason === 'quota-presend-hour' ||
            reopenReason === 'quota-presend-day') &&
          reopenable.dispatched_at === null &&
          reopenable.purpose === 'reminder' &&
          input.purpose === 'reminder'
        if (reopenableNow) {
          for (const period of ALL_PERIODS) {
            const limit = this.#limitOf(input.limits, period)
            if (limit === null) continue
            if (this.#count(input.target, period, at, reopenable.reservation_id) >= limit) {
              return { ok: false as const, reason: 'quota-exceeded' as const, period }
            }
          }
          const reopenedToken = newClaimToken(at)
          this.#db.run(
            `UPDATE qq_quota_reservations
                SET state = 'reserved', charged_at = ?, settled_at = NULL, reason = NULL,
                    dispatch_epoch = 0, claim_token = ?, purpose = 'reminder'
              WHERE reservation_id = ? AND state = 'released'`,
            [at, reopenedToken, reopenable.reservation_id],
          )
          this.#bumpHighWater(at)
          return {
            ok: true as const,
            reservationId: reopenable.reservation_id,
            reused: true,
            state: 'reserved',
            claimToken: reopenedToken,
          }
        }
        return {
          ok: true as const,
          reservationId: existing[0].reservation_id,
          reused: true,
          state: existing[0].state,
          claimToken: null,
        }
      }
      for (const period of ALL_PERIODS) {
        const limit = this.#limitOf(input.limits, period)
        if (limit === null) continue
        if (this.#count(input.target, period, at) >= limit) {
          return { ok: false as const, reason: 'quota-exceeded' as const, period }
        }
      }
      const id = input.reservationId ?? `qr_${Math.random().toString(36).slice(2)}_${at.toString(36)}`
      const claimToken = newClaimToken(at)
      this.#db.run(
        `INSERT INTO qq_quota_reservations
           (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch, claim_token, purpose)
         VALUES (?, ?, ?, ?, ?, 'reserved', ?, 0, ?, ?)`,
        [id, input.target.accountId, input.target.scope, input.target.objectId, key, at, claimToken, input.purpose ?? 'reply'],
      )
      this.#bumpHighWater(at)
      return { ok: true as const, reservationId: id, reused: false, state: 'reserved', claimToken }
    })
  }

  /**
   * 取得发送许可（唯一允许外发的入口）。
   *
   * 返回 `granted: true` 时，调用方才可以调用一次发送接口——而且必须在事务提交之后。
   * 同一事务内会按派发时刻重核三窗（排除自身旧 charged_at）：预占后停顿过久的情况
   * 在这里被拦下，改置 `released`，不进入 `dispatching`。
   */
  dispatch(
    reservationId: string,
    options: { limits: QqQuotaLimits; claimToken: string; beforeDispatch?: () => 'ok' | 'revoked' | 'window-closed' },
  ): QqQuotaDispatchResult {
    return this.#db.transaction(() => {
      const row = this.#read(reservationId)
      if (row === null || row.state !== 'reserved') return { granted: false as const, reason: 'not-reserved' as const }
      // Schema v48：同代内两次领取只能靠凭据区分。不符时一行都不写——旧领取者既不能
      // 派发，也不能把别人的预占改成 released/expired。
      if (row.claim_token === null || row.claim_token !== options.claimToken) {
        return { granted: false as const, reason: 'stale-claim' as const }
      }
      const at = Math.max(this.#clock(), this.#highWater)
      // 第 188 轮第 4 条：代次隔离。新执行者一启动就把 meta.executor_epoch 抬上去，
      // 旧实例此后拿不到任何新派发许可——即使它手里还握着一条 reserved 行。
      if (!this.#epochIsCurrent()) return { granted: false as const, reason: 'stale-executor' as const }
      if (row.charged_at <= at - QQ_QUOTA_TTL_MS) {
        // 与 TTL 回收竞争同一个前态：这里没拿到许可，交给扫描去置 expired。
        return { granted: false as const, reason: 'expired' as const }
      }
      const verdict = options.beforeDispatch?.() ?? 'ok'
      if (verdict !== 'ok') {
        this.#db.run(
          "UPDATE qq_quota_reservations SET state = 'released', settled_at = ?, reason = ? WHERE reservation_id = ? AND state = 'reserved' AND claim_token = ?",
          [at, verdict === 'revoked' ? 'revoked' : 'window-closed', reservationId, options.claimToken],
        )
        return { granted: false as const, reason: verdict === 'revoked' ? ('revoked' as const) : ('window-closed' as const) }
      }
      const over = this.#overLimit(this.#targetOf(row, reservationId), options.limits, at, reservationId)
      if (over !== null) {
        // 第 187 轮第 4 条：这一跳是「派发时额度已满」，与回复时段关闭分开记。
        this.#db.run(
          "UPDATE qq_quota_reservations SET state = 'released', settled_at = ?, reason = ? WHERE reservation_id = ? AND state = 'reserved' AND claim_token = ?",
          [at, `quota-presend-${over}`, reservationId, options.claimToken],
        )
        return { granted: false as const, reason: 'quota-exceeded' as const, period: over }
      }
      const bumped = this.#db.run(
        `UPDATE qq_quota_reservations
            SET state = 'dispatching', dispatched_at = ?, charged_at = ?, dispatch_epoch = ?
          WHERE reservation_id = ? AND state = 'reserved' AND claim_token = ? AND charged_at > ?`,
        [at, at, this.#epoch, reservationId, options.claimToken, at - QQ_QUOTA_TTL_MS],
      )
      if (bumped.changes !== 1) return { granted: false as const, reason: 'not-reserved' as const }
      this.#bumpHighWater(at)
      return { granted: true as const, reservationId }
    })
  }

  /**
   * 结算（按前态 CAS）。
   *
   * - 正常回执：`dispatching → sent / released / unknown`
   * - `released` 也允许从 `reserved` 直接来（发送前复核失败）
   * - `unknown` 之后只能由 Owner 裁决（`resolveUnknown`），这里不再改判
   * - 迟到回执：状态已不是 `dispatching` 时一律拒绝（返回 `false`），只留审计
   */
  settle(reservationId: string, outcome: QqQuotaSettleOutcome, reason: string): boolean {
    return this.#db.transaction(() => {
      const at = Math.max(this.#clock(), this.#highWater)
      // 第 187 轮第 2 条：`released` 只允许从 `dispatching` 来。发送前放弃走 `abandon`，
      // 那条只碰 `reserved`，因此拿不到许可的调用者不可能退掉别人正在发送的额度。
      const allowed = "('dispatching')"
      const changed = this.#db.run(
        `UPDATE qq_quota_reservations
            SET state = ?, settled_at = ?, unknown_at = ?, reason = ?
          WHERE reservation_id = ? AND state IN ${allowed} AND settled_at IS NULL`,
        [
          outcome,
          outcome === 'unknown' ? null : at,
          outcome === 'unknown' ? at : null,
          reason,
          reservationId,
        ],
      )
      if (changed.changes !== 1) return false
      this.#bumpHighWater(at)
      return true
    })
  }

  /**
   * 发送前放弃预占。
   *
   * 只允许 `reserved → released`：调用者证明的是「我这条没进入派发」，
   * 它无权把别人已经推进到 `dispatching` 的行改回 `released`（那会凭空退额）。
   */
  abandon(reservationId: string, reason: string, claimToken: string): boolean {
    return this.#db.transaction(() => {
      // 第 198 轮裁定：放弃同样要过代次检查。否则新执行者抬代后，旧执行者手里的
      // T1 仍能把那一行释放掉——它已经无权代表这一代进程做任何写入了。
      if (!this.#epochIsCurrent()) return false
      const at = Math.max(this.#clock(), this.#highWater)
      const changed = this.#db.run(
        "UPDATE qq_quota_reservations SET state = 'released', settled_at = ?, reason = ? WHERE reservation_id = ? AND state = 'reserved' AND claim_token = ? AND settled_at IS NULL",
        [at, reason, reservationId, claimToken],
      )
      if (changed.changes !== 1) return false
      this.#bumpHighWater(at)
      return true
    })
  }

  /**
   * Owner 裁决 `unknown`（与 P1 待裁决队列同源）。
   *
   * 只允许 `unknown → sent / released`，一次为限；`sent` 保留占用，`released` 退额。
   */
  /**
   * 按「对端号 + 提醒 id」找可能的额度行（Owner 裁决用）。
   *
   * 队列行里没有登录账号，拼不出完整投递键；这里按投递键的固定后缀
   * （`|inreminder:<id>|reminder|s0`）在该对端号上找候选。返回多行说明分不清是哪一笔——
   * 调用方必须停下来，不许挑一行猜。
   */
  findReminderCandidates(
    objectId: string,
    reminderId: string,
  ): Array<{ reservationId: string; accountId: string; deliveryKey: string; state: string }> {
    const suffix = `|inreminder:${reminderId}|reminder|s0`
    const rows = this.#db.all<{
      reservation_id: string
      account_id: string
      delivery_key: string
      state: string
    }>(
      `SELECT reservation_id, account_id, delivery_key, state FROM qq_quota_reservations
        WHERE scope = 'private' AND object_id = ?
          AND substr(delivery_key, -length(?)) = ?
        ORDER BY reservation_id ASC`,
      [objectId, suffix, suffix],
    )
    return rows.map((row) => ({
      reservationId: row.reservation_id,
      accountId: row.account_id,
      deliveryKey: row.delivery_key,
      state: row.state,
    }))
  }

  /**
   * 在**调用方已开的事务里**收敛一条 unknown（不自己开事务）。
   *
   * 队列行与额度行必须一起落地：任一侧没写成就整体回滚，
   * 不能出现「队列判了已送达、额度还挂着 unknown」这种半成品。
   */
  settleUnknownInTx(reservationId: string, verdict: 'sent' | 'released', reason: string): boolean {
    const at = Math.max(this.#clock(), this.#highWater)
    const changed = this.#db.run(
      `UPDATE qq_quota_reservations
          SET state = ?, settled_at = ?, reason = ?
        WHERE reservation_id = ? AND state = 'unknown' AND settled_at IS NULL`,
      [verdict, at, reason, reservationId],
    )
    if (changed.changes !== 1) return false
    this.#bumpHighWater(at)
    return true
  }

  /**
   * 按投递身份定位一行（只读，不返回凭据）。
   *
   * Owner 裁决片用它把「队列行上可恢复的投递身份」换成额度行的 `reservation_id`：
   * 提醒的投递键是确定的（`qqReplyDeliveryKey({ ..., inReplyTo: 'reminder:<id>', purpose: 'reminder' })`），
   * 所以不需要另开 Schema，也不需要把凭据读出来。
   */
  findByDeliveryKey(
    target: QqQuotaTarget,
    deliveryKey: string,
  ): { reservationId: string; state: string } | null {
    const row = this.#db.all<{ reservation_id: string; state: string }>(
      `SELECT reservation_id, state FROM qq_quota_reservations
        WHERE account_id = ? AND scope = ? AND object_id = ? AND delivery_key = ?`,
      [target.accountId, target.scope, target.objectId, deliveryKey.trim()],
    )[0]
    return row === undefined ? null : { reservationId: row.reservation_id, state: row.state }
  }

  /**
   * 按投递身份做 Owner 裁决：定位与收敛在同一个事务里。
   *
   * 只接受 `unknown` 作为前态（`resolveUnknown` 的 CAS）。两笔不同的 unknown 各自有各自的
   * 投递键，裁决一笔不会碰到另一笔；同一笔被并发裁决时，第二次 `changes` 为 0、返回 false。
   */
  resolveUnknownByDeliveryKey(
    target: QqQuotaTarget,
    deliveryKey: string,
    verdict: 'sent' | 'released',
    reason: string,
  ): { resolved: boolean; reservationId: string | null } {
    return this.#db.transaction(() => {
      const found = this.findByDeliveryKey(target, deliveryKey)
      if (found === null) return { resolved: false as const, reservationId: null }
      const at = Math.max(this.#clock(), this.#highWater)
      const changed = this.#db.run(
        `UPDATE qq_quota_reservations
            SET state = ?, settled_at = ?, reason = ?
          WHERE reservation_id = ? AND state = 'unknown' AND settled_at IS NULL`,
        [verdict, at, reason, found.reservationId],
      )
      if (changed.changes !== 1) return { resolved: false as const, reservationId: found.reservationId }
      this.#bumpHighWater(at)
      return { resolved: true as const, reservationId: found.reservationId }
    })
  }

  resolveUnknown(reservationId: string, verdict: 'sent' | 'released', reason: string): boolean {
    return this.#db.transaction(() => {
      const at = Math.max(this.#clock(), this.#highWater)
      const changed = this.#db.run(
        `UPDATE qq_quota_reservations
            SET state = ?, settled_at = ?, reason = ?
          WHERE reservation_id = ? AND state = 'unknown' AND settled_at IS NULL`,
        [verdict, at, reason, reservationId],
      )
      if (changed.changes !== 1) return false
      this.#bumpHighWater(at)
      return true
    })
  }

  /**
   * TTL 回收：只碰从未进入 `dispatching` 的 `reserved`。
   *
   * `dispatching` / `unknown` 永不在这里消失——它们可能已经外发，退额等于允许重发。
   */
  expireReserved(): number {
    const at = this.now()
    const changed = this.#db.run(
      "UPDATE qq_quota_reservations SET state = 'expired', settled_at = ?, reason = 'expired' WHERE state = 'reserved' AND charged_at <= ?",
      [at, at - QQ_QUOTA_TTL_MS],
    )
    return changed.changes
  }

  /**
   * 恢复扫描：只处置**代次更旧**的 `dispatching` 行（原执行者已被抬代作废）。
   *
   * 同一代次内的超时不算失效依据——这正是第 186 轮点出的那条边界。
   */
  recoverStaleDispatching(): number {
    if (this.#epoch <= 0) return 0
    const at = Math.max(this.#clock(), this.#highWater)
    const changed = this.#db.run(
      "UPDATE qq_quota_reservations SET state = 'unknown', unknown_at = ?, reason = 'executor-superseded' WHERE state = 'dispatching' AND dispatch_epoch < ?",
      [at, this.#epoch],
    )
    return changed.changes
  }

  #read(reservationId: string): ReservationRow | null {
    const rows = this.#db.all<ReservationRow>(
      'SELECT reservation_id, state, charged_at, dispatch_epoch, claim_token FROM qq_quota_reservations WHERE reservation_id = ?',
      [reservationId],
    )
    return rows.length === 0 ? null : rows[0]
  }

  #targetOf(row: ReservationRow, reservationId: string): QqQuotaTarget {
    const rows = this.#db.all<{ account_id: string; scope: string; object_id: string }>(
      'SELECT account_id, scope, object_id FROM qq_quota_reservations WHERE reservation_id = ?',
      [reservationId],
    )
    void row
    const found = rows[0]
    return {
      accountId: found.account_id,
      scope: found.scope === 'group' ? 'group' : 'private',
      objectId: found.object_id,
    }
  }

  /**
   * 某对象在某周期最早腾出名额的时刻（B 批：提醒因额度不足延后时用它算下次尝试）。
   *
   * `limit` 是**当前有效上限**：用量只有在降到 `limit - 1` 时才有名额，所以要等到
   * 「第 `count - limit + 1` 条」占用退出窗口（单纯等最早一条是不够的——上限被调小时，
   * 窗口里可能已经堆了远超上限的用量）。
   *
   * - `minute` / `hour`：那条占用的 `charged_at + 窗口长度`；
   * - `day`：当地下一个 00:00（自然日整体清空）；
   * - 用量还没到上限：直接返回 `now`（现在就有名额，不该延后）。
   */
  nextAvailableAt(target: QqQuotaTarget, period: QqQuotaPeriod, limit: number | null = null): number {
    const at = this.now()
    if (limit === null) return at
    const window = qqQuotaWindow(period, at, this.#timeZone)
    const rows = this.#db.all<{ charged_at: number }>(
      `SELECT charged_at FROM qq_quota_reservations
        WHERE account_id = ? AND scope = ? AND object_id = ?
          AND state IN ${CHARGED_STATES} AND charged_at > ? AND charged_at <= ?
          AND NOT (state = 'reserved' AND charged_at <= ?)
        ORDER BY charged_at ASC`,
      [target.accountId, target.scope, target.objectId, window.start, window.end, at - QQ_QUOTA_TTL_MS],
    )
    if (rows.length < limit) return at
    if (period === 'day') return window.end
    // 需要腾出 `rows.length - limit + 1` 个名额：第 `rows.length - limit` 条（0 基）退出后
    // 用量正好降到 limit - 1，下一次预占才有位置。
    const leaving = rows[Math.min(rows.length - limit, rows.length - 1)]
    const span = period === 'minute' ? 60 * 1000 : 60 * 60 * 1000
    return Math.max(at, Number(leaving.charged_at) + span)
  }

  #count(target: QqQuotaTarget, period: QqQuotaPeriod, at: number, excludeId?: string): number {
    const window = qqQuotaWindow(period, at, this.#timeZone)
    const params: (string | number)[] = [target.accountId, target.scope, target.objectId, window.start, window.end]
    let sql = `SELECT COUNT(*) AS n FROM qq_quota_reservations
                WHERE account_id = ? AND scope = ? AND object_id = ?
                  AND state IN ${CHARGED_STATES} AND charged_at > ? AND charged_at <= ?`
    // 第 188 轮第 3:只读计数也要排除已过 TTL 的 reserved——否则预检会先返回，
    // 后面的 reserve → expireReserved() 根本没机会把过期行收走，额度就永久少了名额。
    // dispatching / unknown 仍按原计费窗口算（它们可能真的发出去了）。
    sql += " AND NOT (state = 'reserved' AND charged_at <= ?)"
    params.push(at - QQ_QUOTA_TTL_MS)
    if (excludeId !== undefined) {
      sql += ' AND reservation_id <> ?'
      params.push(excludeId)
    }
    const rows = this.#db.all<{ n: number }>(sql, params)
    return rows.length === 0 ? 0 : Number(rows[0].n)
  }

  #overLimit(
    target: QqQuotaTarget,
    limits: QqQuotaLimits,
    at: number,
    excludeId: string,
  ): QqQuotaPeriod | null {
    for (const period of ALL_PERIODS) {
      const limit = this.#limitOf(limits, period)
      if (limit === null) continue
      if (this.#count(target, period, at, excludeId) >= limit) return period
    }
    return null
  }

  #limitOf(limits: QqQuotaLimits, period: QqQuotaPeriod): number | null {
    if (period === 'minute') return limits.maxPerMinute
    if (period === 'hour') return limits.maxPerHour
    return limits.maxPerDay
  }

  #readMeta(): MetaRow {
    const rows = this.#db.all<MetaRow>(
      'SELECT clock_high_water, executor_epoch, executor_id FROM qq_quota_meta WHERE id = 1',
      [],
    )
    if (rows.length === 0) return { clock_high_water: 0, executor_epoch: 0, executor_id: '' }
    return rows[0]
  }

  #bumpHighWater(at: number): void {
    if (at <= this.#highWater) return
    this.#highWater = at
    this.#db.run('UPDATE qq_quota_meta SET clock_high_water = ? WHERE id = 1 AND clock_high_water < ?', [at, at])
  }
}

/**
 * C2-2D D2：摘要执行器的**触发面**。
 *
 * 评审第 11 轮定：启动恢复后跑一次，此后固定间隔轮询；同一进程同一时刻只跑一轮
 * （单飞），`maxJobs` 交给执行器限制单轮领取数。
 *
 * 单飞不是性能优化，是正确性：两轮并发领取会把同一个会话的两段区间同时送进模型，
 * 写回时又互相抢租约，失败语义会变得没法解释。
 */

import type { DigestWorkerOptions, DigestWorkerRun } from './digest-worker.js'

/** 默认轮询间隔（评审指定 60 秒）。 */
export const DIGEST_INTERVAL_MS = 60_000

export interface DigestSchedulerOptions {
  /** 跑一轮；通常是 `() => runDigestWorkerOnce(...)`。 */
  readonly run: () => Promise<DigestWorkerRun | null>
  readonly intervalMs?: number
  /** 默认用全局 `setInterval`；测试注入假实现。 */
  readonly setIntervalFn?: (handler: () => void, ms: number) => unknown
  readonly clearIntervalFn?: (handle: unknown) => void
  readonly log?: (line: string) => void
  readonly onInterval?: () => void
}

export interface DigestScheduler {
  /** 已经开始的那一轮的 promise；用于测试与「跑完再退出」。 */
  readonly inFlight: () => Promise<void> | null
  readonly stop: () => void
  /** 手动触发一轮（已在跑则复用同一轮）。 */
  readonly kick: () => Promise<void>
}

/**
 * 启动调度：立即跑一次，之后按间隔跑。
 *
 * 任何一轮抛错都只记日志——调度器不能因为一条坏数据把整个进程的定时器带停。
 */
export function startDigestScheduler(options: DigestSchedulerOptions): DigestScheduler {
  const intervalMs = Math.max(1_000, Math.floor(options.intervalMs ?? DIGEST_INTERVAL_MS))
  const setIntervalFn =
    options.setIntervalFn ?? ((handler: () => void, ms: number) => globalThis.setInterval(handler, ms))
  const clearIntervalFn =
    options.clearIntervalFn ?? ((handle: unknown) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>))
  let pending: Promise<void> | null = null
  let stopped = false

  const kick = (): Promise<void> => {
    if (pending !== null) return pending
    if (stopped) return Promise.resolve()
    pending = (async () => {
      try {
        const result = await options.run()
        if (result !== null && result.processed > 0) {
          options.log?.(`[psyche] 摘要轮询：处理 ${result.processed} 条（成功 ${result.succeeded} / 失败 ${result.failed}）`)
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        options.log?.(`[psyche] 摘要轮询失败（不影响其他功能）：${detail}`)
      } finally {
        pending = null
      }
    })()
    return pending
  }

  void kick()
  const tick = (): void => {
    if (stopped) return
    options.onInterval?.()
    void kick()
  }
  const handle = setIntervalFn(tick, intervalMs)

  return {
    inFlight: () => pending,
    kick,
    stop: () => {
      if (stopped) return
      stopped = true
      clearIntervalFn(handle)
    },
  }
}

/** 生产接线用：把 worker 选项包成「跑一轮」。 */
export function digestRunner(options: DigestWorkerOptions): () => Promise<DigestWorkerRun | null> {
  return async () => {
    const { runDigestWorkerOnce } = await import('./digest-worker.js')
    return runDigestWorkerOnce(options)
  }
}

/**
 * C2-2D D2 第 2 段：触发面的单飞与容错。
 *
 * 评审第 11 轮：启动后跑一次、此后固定间隔、同一进程同一时刻只跑一轮。
 * 这里用假定时器把这三条验出来，不依赖真实 60 秒。
 */
import assert from 'node:assert/strict'

import { DIGEST_INTERVAL_MS, startDigestScheduler } from '../dist/lib/digest-scheduler.js'

let passed = 0
let failed = 0

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL ${name}`)
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  }
}

interface FakeTimer {
  readonly fire: () => void
  readonly handles: unknown[]
  readonly cleared: unknown[]
  readonly intervals: number[]
}

function fakeTimer(): FakeTimer {
  const handles: unknown[] = []
  const cleared: unknown[] = []
  const intervals: number[] = []
  let handler: (() => void) | null = null
  return {
    fire: () => handler?.(),
    handles,
    cleared,
    intervals,
    // setIntervalFn 由被测代码传入，用闭包保存 handler
    // （对象方法里直接赋值，读回来靠 fire）
    ...({
      setIntervalFn: (fn: () => void, ms: number) => {
        handler = fn
        intervals.push(ms)
        const handle = { id: handles.length + 1 }
        handles.push(handle)
        return handle
      },
      clearIntervalFn: (handle: unknown) => {
        cleared.push(handle)
      },
    } as object),
  } as FakeTimer
}

await test('启动即跑一次，并把默认间隔交给定时器', async () => {
  const timer = fakeTimer() as unknown as FakeTimer & {
    setIntervalFn: (fn: () => void, ms: number) => unknown
    clearIntervalFn: (handle: unknown) => void
  }
  let runs = 0
  const scheduler = startDigestScheduler({
    run: async () => {
      runs += 1
      return { processed: 0, succeeded: 0, failed: 0, skipped: null, steps: [] }
    },
    setIntervalFn: timer.setIntervalFn,
    clearIntervalFn: timer.clearIntervalFn,
  })
  await scheduler.inFlight()
  assert.equal(runs, 1)
  assert.equal(timer.intervals[0], DIGEST_INTERVAL_MS)
  scheduler.stop()
})

await test('同一时刻只跑一轮：并发 kick 复用同一轮', async () => {
  const timer = fakeTimer() as unknown as FakeTimer & {
    setIntervalFn: (fn: () => void, ms: number) => unknown
    clearIntervalFn: (handle: unknown) => void
  }
  let running = 0
  let peak = 0
  let runs = 0
  const scheduler = startDigestScheduler({
    run: async () => {
      running += 1
      peak = Math.max(peak, running)
      runs += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      running -= 1
      return { processed: 0, succeeded: 0, failed: 0, skipped: null, steps: [] }
    },
    setIntervalFn: timer.setIntervalFn,
    clearIntervalFn: timer.clearIntervalFn,
  })
  await Promise.all([scheduler.inFlight(), scheduler.kick(), scheduler.kick()])
  assert.equal(runs, 1)
  assert.equal(peak, 1)
  scheduler.stop()
})

await test('定时器触发会再跑一轮', async () => {
  const timer = fakeTimer() as unknown as FakeTimer & {
    setIntervalFn: (fn: () => void, ms: number) => unknown
    clearIntervalFn: (handle: unknown) => void
  }
  let runs = 0
  const scheduler = startDigestScheduler({
    run: async () => {
      runs += 1
      return { processed: 0, succeeded: 0, failed: 0, skipped: null, steps: [] }
    },
    setIntervalFn: timer.setIntervalFn,
    clearIntervalFn: timer.clearIntervalFn,
  })
  await scheduler.inFlight()
  timer.fire()
  await scheduler.inFlight()
  assert.equal(runs, 2)
  scheduler.stop()
})

await test('run 抛错只记日志，不影响下一轮', async () => {
  const timer = fakeTimer() as unknown as FakeTimer & {
    setIntervalFn: (fn: () => void, ms: number) => unknown
    clearIntervalFn: (handle: unknown) => void
  }
  const log: string[] = []
  let attempt = 0
  const scheduler = startDigestScheduler({
    run: async () => {
      attempt += 1
      if (attempt === 1) throw new Error('boom')
      return { processed: 0, succeeded: 0, failed: 0, skipped: null, steps: [] }
    },
    setIntervalFn: timer.setIntervalFn,
    clearIntervalFn: timer.clearIntervalFn,
    log: (line) => log.push(line),
  })
  await scheduler.inFlight()
  timer.fire()
  await scheduler.inFlight()
  assert.equal(attempt, 2)
  assert.match(log[0] ?? '', /摘要轮询失败/)
  scheduler.stop()
})

await test('stop 之后定时器不再触发，且清掉句柄', async () => {
  const timer = fakeTimer() as unknown as FakeTimer & {
    setIntervalFn: (fn: () => void, ms: number) => unknown
    clearIntervalFn: (handle: unknown) => void
  }
  let runs = 0
  const scheduler = startDigestScheduler({
    run: async () => {
      runs += 1
      return { processed: 0, succeeded: 0, failed: 0, skipped: null, steps: [] }
    },
    setIntervalFn: timer.setIntervalFn,
    clearIntervalFn: timer.clearIntervalFn,
  })
  await scheduler.inFlight()
  scheduler.stop()
  scheduler.stop()
  await scheduler.kick()
  timer.fire()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(runs, 1)
  assert.equal(timer.cleared.length, 1)
})

console.log(`\n[digest-scheduler] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

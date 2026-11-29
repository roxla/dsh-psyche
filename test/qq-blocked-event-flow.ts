/**
 * BL-11：拒绝期间的受控事件流。
 *
 * GPT 第 132/8 轮把「QQ 消息时间下界的实际事件流验证」收归 BL-11；第 135/8 轮要求
 * 先做 BL-11 再做 BL-07-C。这条测试串起四段状态，而不是再验一遍单个判定函数：
 *
 *   1. 允许 → 入站被采集
 *   2. 拉黑 → 入站被拒（不进采集）
 *   3. 拉黑期间的历史消息在「解除 + 重新授权」之后回扫 → 早于下界，拒采
 *   4. 同一对象在重新授权之后的新消息 → 允许
 *
 * 判据都落在「采集真正被调用了几次」上，不看返回值自证。
 */
import assert from 'node:assert/strict'
import {
  skipCaptureForBlocked,
  type QqCaptureCandidate,
} from '../dist/lib/qq-capture-gate.js'

let passed = 0
let failed = 0
function ok(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    return
  }
  failed += 1
  console.error(`FAIL ${name}`, detail ?? '')
}

const BLOCKED_AT = Date.parse('2026-01-01T10:00:00.000Z')
// 重新授权发生在 10:05：下界 = 那一刻，拉黑窗口是 [10:00, 10:05)
const FLOOR = new Date('2026-01-01T10:05:00.000Z').toISOString()

/** 受控采集端：只有真被调用才计数。 */
function makeSink() {
  const stored: Array<{ id: string; at?: string }> = []
  return {
    stored,
    capture(candidate: QqCaptureCandidate): void {
      stored.push({ id: candidate.stableUserId, at: candidate.capturedAt })
    },
  }
}

/** 一段入站：先过闸门，放行才写库。返回闸门给出的跳过原因（null = 采集了）。 */
function inbound(
  sink: ReturnType<typeof makeSink>,
  candidate: QqCaptureCandidate,
  deps: { allowed: boolean; floor?: string | null },
): string | null {
  const skip = skipCaptureForBlocked(candidate, () => deps.allowed, deps.floor ?? null)
  if (skip !== null) return skip
  sink.capture(candidate)
  return null
}

// ① 允许期间：正常采集
{
  const sink = makeSink()
  const reason = inbound(sink, { stableUserId: '10002', capturedAt: '2026-01-01T09:00:00.000Z' }, {
    allowed: true,
  })
  ok('允许期间消息被采集', reason === null && sink.stored.length === 1, { reason, n: sink.stored.length })
}

// ② 拉黑期间：同一入口直接拒，不进采集
{
  const sink = makeSink()
  const reason = inbound(sink, { stableUserId: '10002', capturedAt: '2026-01-01T10:30:00.000Z' }, {
    allowed: false,
  })
  ok('拉黑期间消息被拒且未采集', reason === 'access-revoked' && sink.stored.length === 0, {
    reason,
    n: sink.stored.length,
  })
}

// ③ 解除 + 重新授权后，回扫拉黑期间的历史消息：早于下界，拒采
{
  const sink = makeSink()
  const reason = inbound(sink, { stableUserId: '10002', capturedAt: '2026-01-01T10:00:30.000Z' }, {
    allowed: true,
    floor: FLOOR,
  })
  ok('回扫拒绝期间的旧消息（早于下界）', reason === 'before-regrant' && sink.stored.length === 0, {
    reason,
    n: sink.stored.length,
  })
}

// ③b 时间戳缺失的回扫同样拒（不能因为缺字段就当成现在）
{
  const sink = makeSink()
  const reason = inbound(sink, { stableUserId: '10002' }, { allowed: true, floor: FLOOR })
  ok('回扫缺失时间戳时拒采', reason === 'before-regrant' && sink.stored.length === 0, {
    reason,
    n: sink.stored.length,
  })
}

// ④ 重新授权之后的新消息：允许（下界之后）
{
  const sink = makeSink()
  const reason = inbound(sink, { stableUserId: '10002', capturedAt: '2026-01-01T10:05:30.000Z' }, {
    allowed: true,
    floor: FLOOR,
  })
  ok('下界之后的新消息恢复采集', reason === null && sink.stored.length === 1, {
    reason,
    n: sink.stored.length,
  })
}

// ⑤ 整条流串一遍：允许 → 拉黑 → 解除重授权 → 回扫 → 新消息
{
  const sink = makeSink()
  const steps: Array<string | null> = []
  steps.push(inbound(sink, { stableUserId: '10003', capturedAt: '2026-01-01T09:30:00.000Z' }, { allowed: true }))
  steps.push(inbound(sink, { stableUserId: '10003', capturedAt: '2026-01-01T10:10:00.000Z' }, { allowed: false }))
  steps.push(
    inbound(sink, { stableUserId: '10003', capturedAt: '2026-01-01T10:02:00.000Z' }, { allowed: true, floor: FLOOR }),
  )
  steps.push(inbound(sink, { stableUserId: '10003', capturedAt: '2026-01-01T10:06:00.000Z' }, { allowed: true, floor: FLOOR }))
  assert.deepEqual(steps, [null, 'access-revoked', 'before-regrant', null])
  ok('事件流四步各归各位', sink.stored.length === 2, sink.stored)
}

console.log(`[qq-blocked-event-flow] ${passed} 通过 ${failed} 失败`)
if (failed > 0) process.exitCode = 1

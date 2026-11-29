// 第 96/8 轮 S2 采集侧 + 第 97/8 轮三处边界：插件重启后从宿主会话历史恢复轮次身份。
//
// 覆盖（严格对应 GPT 第 96/8 轮的 S2a–S2h 八类行为锁）：
// - S2a 插件重启后补采既有轮次：恢复完全相同的稳定身份（turn@<turn/start seq>）
// - S2b 用户消息先于 turn/start：不关联，不归上一轮
// - S2c 日志缺失 / 读取失败 / 空日志：仍 unproven，不参与摘要；不阻塞正常落库
// - S2d 缺 turn/end（开放区间延伸到日志末尾）：不恢复（第 97/8 轮收紧）
// - S2e 日志截断（末尾半轮、无 end）：不恢复
// - S2f 区间重叠 / 起止倒序 / turn 号非法 / 多个候选命中：不恢复（重叠两段一起作废）
// - S2i 历史读取长期不返回：有界超时降级 unproven，且后续可重试
// - S2g 内存 Map 命中不能绕过归属校验：「上一轮已结束、下一轮尚未开始」时到达的消息不沿用旧身份
// - S2h 重放稳定：同一事件重放（时钟/时区变化）不改变稳定身份
//
// 跑法：node test/capture-turn-recovery.ts（需要先 npm run build）

import {
  CaptureHost,
  DSH_CHANNEL,
  DSH_PLATFORM,
} from '../dist/lib/capture-host.js'
import {
  SessionLogTurnIndex,
  resolveTurnForSeq,
  turnSpansOf,
} from '../dist/lib/session-log-turns.js'

let passed = 0
let failed = 0

function ok(label, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
  }
}

function eq(label, actual, expected) {
  ok(label, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

const SESSION = 'session-turn-recovery'

function turnStart(seq, turn, at = '2026-11-26T10:00:00.000Z') {
  return { type: 'turn/start', seq, time: at, data: { turn } }
}

function turnEnd(seq, at = '2026-11-26T10:05:00.000Z') {
  return { type: 'turn/end', seq, time: at, data: {} }
}

function userEvent(seq, text = '你好', at = '2026-11-26T10:00:01.000Z') {
  return {
    type: 'user/message',
    seq,
    time: at,
    data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }
}

/** 读取永不 resolve 的服务，用来验证有界超时。 */
function hangingService() {
  return {
    opened: 0,
    list() {
      return []
    },
    open() {
      this.opened += 1
      return {
        read: () => new Promise(() => {}),
        close: () => {},
      }
    },
  }
}

/**
 * 逐次可控的读取服务：`hold(n)` 让第 n 次读取挂起，`release(n)` 放行；
 * 第 n 次返回 `snapshots[n-1]`（越界为空数组）。用来构造「旧读取迟到返回」的精确时序。
 */
function gatedReadService(snapshots) {
  const gates = new Map()
  let call = 0
  const gateOf = (nth) => {
    let gate = gates.get(nth)
    if (gate === undefined) {
      let resolve
      const promise = new Promise((r) => {
        resolve = r
      })
      gate = { promise, resolve }
      gates.set(nth, gate)
    }
    return gate
  }
  return {
    get calls() {
      return call
    },
    hold(nth) {
      gateOf(nth)
    },
    release(nth) {
      gateOf(nth).resolve()
    },
    list() {
      return [{ header: { id: SESSION } }]
    },
    open() {
      call += 1
      const nth = call
      return {
        read: async () => {
          const gate = gates.get(nth)
          if (gate !== undefined) await gate.promise
          return snapshots[nth - 1] ?? []
        },
        close: () => {},
      }
    },
  }
}

/**
 * 第一次读取先卡住、放行后返回**较旧**的快照；之后每次返回较新的快照。
 * 用来验证「超时后迟到的旧读取」不会倒灌缓存、也不会清掉新一轮的单飞记录。
 */
function staleReadService(oldEvents, newEvents) {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let call = 0
  return {
    get calls() {
      return call
    },
    releaseFirst() {
      release()
    },
    list() {
      return [{ header: { id: SESSION } }]
    },
    open() {
      call += 1
      const nth = call
      return {
        read: async () => {
          if (nth === 1) {
            await gate
            return oldEvents
          }
          return newEvents
        },
        close: () => {},
      }
    },
  }
}

function fakeService(events, options = {}) {
  const { fail = false, empty = false } = options
  return {
    calls: 0,
    opened: 0,
    closed: 0,
    list() {
      return [{ header: { id: SESSION } }]
    },
    open() {
      this.opened += 1
      if (fail) throw new Error('日志不可读')
      return {
        read: () => {
          this.calls += 1
          return empty ? [] : events
        },
        close: () => {
          this.closed += 1
        },
      }
    },
  }
}

function hostOf(sinkItems, resolver) {
  return new CaptureHost({
    sink: {
      capture: async (input) => {
        sinkItems.push(input)
        return { sourceId: `src_${input.captureKey}`, replayed: false }
      },
    },
    scope: { enabled: true },
    personaId: 'main',
    ...(resolver === undefined ? {} : { turnsFromLog: resolver }),
    logger: { warn: () => {} },
  })
}

async function scenario(label, events, eventsToFeed, resolverOptions) {
  const items = []
  const service = fakeService(events, resolverOptions)
  const index = new SessionLogTurnIndex({ service })
  const host = hostOf(items, index)
  for (const event of eventsToFeed) host.handle({ id: SESSION }, event)
  await host.drain()
  console.log(`\n${label}`)
  return { items, service, host }
}

/** 一整轮：start / 一条用户消息 / end。eventSeq 落在闭区间内。 */
function closedTurn(startSeq, endSeq, turn) {
  return [turnStart(startSeq, turn), userEvent(startSeq + 2), turnEnd(endSeq)]
}

async function main() {
  console.log('[capture-turn-recovery] 轮次身份从会话历史恢复')

  // ---- 纯函数：闭合区间解析 ----
  const spans = turnSpansOf([
    turnStart(4, 1),
    userEvent(8),
    turnEnd(12),
    turnStart(20, 2),
    userEvent(24),
    turnEnd(28),
  ])
  eq('S2a turnSpansOf 解析出两个闭合区间', spans, [
    { turn: 1, startSeq: 4, endSeq: 12 },
    { turn: 2, startSeq: 20, endSeq: 28 },
  ])
  eq('S2a 区间内事件归该轮', resolveTurnForSeq(spans, 8), 4)
  eq('S2a 与 turn/start 同号不归该轮（严谨边界）', resolveTurnForSeq(spans, 4), null)
  eq('S2a 与 turn/end 同号不归该轮', resolveTurnForSeq(spans, 12), null)
  eq('S2b 两轮之间的事件不归上一轮', resolveTurnForSeq(spans, 16), null)
  eq('S2b 早于第一轮的事件不归属', resolveTurnForSeq(spans, 1), null)

  // ---- S2d / S2e：开放区间（缺 turn/end、日志在轮中被截断）一律不恢复 ----
  const openOnly = turnSpansOf([turnStart(4, 1), userEvent(8)])
  eq('S2d 缺 turn/end 的区间被丢弃', openOnly, [])
  eq('S2d 开放区间内的事件不恢复身份', resolveTurnForSeq(openOnly, 8), null)
  const truncated = turnSpansOf([turnStart(4, 1), userEvent(8), turnEnd(12), turnStart(20, 2), userEvent(24)])
  eq('S2e 截断日志只保留已闭合的那一轮', truncated, [{ turn: 1, startSeq: 4, endSeq: 12 }])
  eq('S2e 截断处之后的事件不恢复身份', resolveTurnForSeq(truncated, 24), null)

  // ---- S2f：重叠 / 倒序 / 非法 turn 号 / 多候选命中 ----
  const overlapping = turnSpansOf([
    turnStart(4, 1),
    userEvent(6),
    turnEnd(20),
    // 与上一区间重叠（start 10 < previousEnd 20）
    turnStart(10, 2),
    userEvent(12),
    turnEnd(30),
  ])
  // 第 98/8 轮第 1 条：重叠必须两段一起作废。只留第一段的话，重叠区里的事件会命中第一轮，
  // 等于把歧义洗成唯一归属——正是本轮要堵的口子。
  eq('S2f 重叠的两段区间一起作废', overlapping, [])
  eq('S2f 重叠区里的事件不恢复身份（不给前一轮）', resolveTurnForSeq(overlapping, 6), null)
  eq('S2f 重叠区里的事件不恢复身份（不给后一轮）', resolveTurnForSeq(overlapping, 12), null)

  const turnNotIncreasing = turnSpansOf([
    turnStart(4, 2),
    userEvent(6),
    turnEnd(10),
    turnStart(20, 1),
    userEvent(22),
    turnEnd(28),
  ])
  eq('S2f 轮号不增的两段一起作废', turnNotIncreasing, [])
  eq('S2f 轮号异常区里的事件不恢复身份', resolveTurnForSeq(turnNotIncreasing, 6), null)

  // 第 99/8 轮：A[1,100] / B[10,20] / C[30,40] —— A 与 B 冲突双双作废后，C 与 B 不冲突，
  // 只看相邻两段就会把 C 留下；但 C 仍在 A 的范围内，归属依旧无法证明。三段必须全部作废。
  const nestedOverlap = turnSpansOf([
    turnStart(1, 1),
    userEvent(5),
    turnEnd(100),
    turnStart(10, 2),
    userEvent(15),
    turnEnd(20),
    turnStart(30, 3),
    userEvent(35),
    turnEnd(40),
  ])
  eq('S2f 三段嵌套重叠全部作废', nestedOverlap, [])
  eq('S2f 嵌套重叠里的最内层事件也不恢复身份', resolveTurnForSeq(nestedOverlap, 35), null)

  const reversed = turnSpansOf([turnStart(20, 1), userEvent(22), turnEnd(10)])
  eq('S2f 起止倒序被丢弃', reversed, [])
  const badTurn = turnSpansOf([turnStart(4, 0), userEvent(6), turnEnd(12)])
  eq('S2f turn 号非正被丢弃', badTurn, [])
  eq(
    'S2f 多个候选命中判为无法证明',
    resolveTurnForSeq(
      [
        { turn: 1, startSeq: 1, endSeq: 10 },
        { turn: 2, startSeq: 2, endSeq: 20 },
      ],
      5,
    ),
    null,
  )

  // ---- S2i：历史读取长期不返回 → 有界超时降级 unproven，且后续可重试 ----
  const hanging = hangingService()
  const hangIndex = new SessionLogTurnIndex({ service: hanging, readTimeoutMs: 25 })
  const hangItems = []
  const hangHost = hostOf(hangItems, hangIndex)
  const startedAt = Date.now()
  hangHost.handle({ id: SESSION }, userEvent(8, '宿主读取卡住时的消息'))
  await hangHost.drain()
  const elapsed = Date.now() - startedAt
  eq('S2i 读取卡住时仍标 unproven', hangItems[0]?.metadata?.dsh?.turnSource, 'unproven')
  eq('S2i 读取卡住时消息仍然落库（不阻塞）', hangItems.length, 1)
  ok('S2i 读取卡住时在超时窗口内返回', elapsed < 2000, { elapsed })
  eq('S2i 首次读取确实尝试过打开历史', hanging.opened, 1)
  hangHost.handle({ id: SESSION }, userEvent(10, '第二条消息'))
  await hangHost.drain()
  eq('S2i 超时后单飞记录被清掉、下一次重新读（而不是永远挂在同一个 promise 上）', hanging.opened, 2)

  // ---- S2j：超时后迟到的旧读取不得倒灌缓存，也不得清掉新一轮单飞记录 ----
  const stale = staleReadService(
    [turnStart(2, 1), userEvent(5), turnEnd(40)],
    [turnStart(60, 2), userEvent(70), turnEnd(80)],
  )
  const staleIndex = new SessionLogTurnIndex({ service: stale, readTimeoutMs: 25 })
  const staleItems = []
  const staleHost = hostOf(staleItems, staleIndex)
  staleHost.handle({ id: SESSION }, userEvent(5, '先卡住的那一条'))
  await staleHost.drain()
  eq('S2j 首次读取卡住 → 该条仍落库并标 unproven', staleItems[0]?.metadata?.dsh?.turnSource, 'unproven')
  staleHost.handle({ id: SESSION }, userEvent(70, '第二条触发新读取'))
  await staleHost.drain()
  eq('S2j 第二条消息读到较新的快照', await staleIndex.resolve(SESSION, 70), 60)
  stale.releaseFirst()
  await new Promise((resolve) => setTimeout(resolve, 5))
  eq('S2j 迟到的旧快照不得覆盖新缓存（旧区间里的事件仍判无法证明）', await staleIndex.resolve(SESSION, 5), null)
  eq('S2j 新缓存仍然可用', await staleIndex.resolve(SESSION, 70), 60)
  // resolve() 每次都真去读（只有 in-flight 去重、没有缓存命中），所以用「增量」而不是绝对值：
  // 若迟到读取的 finally 把新一轮单飞记录清掉了，这条消息就还会再打开一次。
  const callsBefore = stale.calls
  staleHost.handle({ id: SESSION }, userEvent(70, '第三条'))
  await staleHost.drain()
  eq('S2j 迟到读取的 finally 不清掉新一轮单飞记录（第三条仍会去读一次）', stale.calls, callsBefore + 1)

  // ---- S2k：超时后迟到的旧读取即使读到更大的 maxSeq 也拿不到缓存写权 ----
  const gated = gatedReadService([
    [turnStart(2, 1), userEvent(150), turnEnd(200)],
    [turnStart(60, 2), userEvent(70), turnEnd(80)],
  ])
  const gatedIndex = new SessionLogTurnIndex({ service: gated, readTimeoutMs: 25 })
  const gatedItems = []
  const gatedHost = hostOf(gatedItems, gatedIndex)
  gated.hold(1)
  gatedHost.handle({ id: SESSION }, userEvent(150, '先卡住的那一条'))
  await gatedHost.drain()
  gatedHost.handle({ id: SESSION }, userEvent(70, '第二条'))
  await gatedHost.drain()
  eq('S2k 第二条消息把较新的快照写进缓存', gatedIndex.cachedSnapshotKey(SESSION), '80')
  gated.release(1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  eq(
    'S2k 迟到的旧读取即使 maxSeq 更大（200）也不得覆盖缓存',
    gatedIndex.cachedSnapshotKey(SESSION),
    '80',
  )

  // ---- S2m：旧读取结束时新读取仍在进行，旧 finally 不得清掉新单飞记录 ----
  const overlapService = gatedReadService([
    [turnStart(2, 1), userEvent(5), turnEnd(40)],
    [turnStart(60, 2), userEvent(70), turnEnd(80)],
  ])
  const overlapIndex = new SessionLogTurnIndex({ service: overlapService, readTimeoutMs: 120 })
  const overlapItems = []
  const overlapHost = hostOf(overlapItems, overlapIndex)
  overlapService.hold(1)
  overlapService.hold(2)
  overlapHost.handle({ id: SESSION }, userEvent(5, '第一条（会超时）'))
  await overlapHost.drain()
  overlapHost.handle({ id: SESSION }, userEvent(70, '第二条（新的读取，仍在进行）'))
  await new Promise((resolve) => setTimeout(resolve, 10))
  eq('S2m 第二条确实发起了新一轮读取', overlapService.calls, 2)
  overlapService.release(1)
  await new Promise((resolve) => setTimeout(resolve, 20))
  eq('S2m 旧读取结束后新读取仍在进行，单飞记录没有被旧 finally 清掉', overlapService.calls, 2)
  overlapService.release(2)
  await overlapHost.drain()

  // ---- S2a：插件重启后补采既有轮次，恢复同一个稳定身份 ----
  const live = await scenario(
    'S2a 重启后补采既有轮次 → 恢复原身份',
    [...closedTurn(4, 12, 1), ...closedTurn(20, 28, 2)],
    [userEvent(24, '重启后才补采到的上一轮消息')],
  )
  eq('S2a 补采落到原轮次的稳定身份', live.items[0]?.turnId, 'turn@20')
  eq('S2a 时间来源标 event', live.items[0]?.metadata?.dsh?.turnSource, 'event')
  eq('S2a 只读打开一次历史', live.service.opened, 1)
  eq('S2a 读一次就缓存', live.service.calls, 1)

  // ---- S2b：早于 turn/start 的消息不归上一轮 ----
  const before = await scenario(
    'S2b 用户消息先于 turn/start',
    [turnStart(4, 1), userEvent(3), turnEnd(12)],
    [userEvent(3, '开轮前来的消息')],
  )
  eq('S2b 不归入上一轮（无身份）', before.items[0]?.turnId, null)
  eq('S2b 标 unproven', before.items[0]?.metadata?.dsh?.turnSource, 'unproven')
  eq('S2b 消息本身仍然保留（不丢经历）', before.items[0]?.text, '开轮前来的消息')

  const between = await scenario(
    'S2b 落在 turn/end 与下一次 turn/start 之间',
    [turnStart(4, 1), turnEnd(12), ...closedTurn(20, 28, 2)],
    [userEvent(16, '两轮之间的消息')],
  )
  eq('S2b 两轮之间不归属', between.items[0]?.turnId, null)
  eq('S2b 两轮之间标 unproven', between.items[0]?.metadata?.dsh?.turnSource, 'unproven')

  // ---- S2c：日志读不出来 / 为空 → unproven，但消息照常落库 ----
  const broken = await scenario('S2c 日志读取失败', [...closedTurn(4, 12, 1)], [userEvent(8)], { fail: true })
  eq('S2c 读取失败时无身份', broken.items[0]?.turnId, null)
  eq('S2c 读取失败时标 unproven', broken.items[0]?.metadata?.dsh?.turnSource, 'unproven')
  eq('S2c 读取失败仍然落库（不阻塞）', broken.items.length, 1)

  const empty = await scenario('S2c 日志为空', [], [userEvent(8)], { empty: true })
  eq('S2c 日志为空时无身份', empty.items[0]?.turnId, null)

  // ---- S2d 端到端：日志里那轮没有 turn/end → 不恢复 ----
  const noEnd = await scenario(
    'S2d 日志缺 turn/end',
    [turnStart(4, 1), userEvent(8)],
    [userEvent(8, '缺 end 的轮次')],
  )
  eq('S2d 缺 turn/end 不恢复身份', noEnd.items[0]?.turnId, null)
  eq('S2d 缺 turn/end 标 unproven', noEnd.items[0]?.metadata?.dsh?.turnSource, 'unproven')

  // ---- S2g：内存 Map 命中不能绕过归属校验 ----
  const afterEnd = await scenario(
    'S2g 上一轮已结束、下一轮尚未开始',
    [...closedTurn(4, 12, 1)],
    [turnStart(4, 1), userEvent(6), turnEnd(12), userEvent(14, '下一轮还没开始就说的话')],
  )
  eq('S2g turn/end 之后的消息不沿用上一轮身份', afterEnd.items[1]?.turnId, null)
  eq('S2g 标 unproven', afterEnd.items[1]?.metadata?.dsh?.turnSource, 'unproven')
  eq('S2g 轮次内的消息仍拿原身份（对照）', afterEnd.items[0]?.turnId, 'turn@4')

  const inTurn = await scenario(
    'S2g 轮次未结束时的实时身份仍然有效',
    [...closedTurn(4, 12, 1)],
    [turnStart(4, 1), userEvent(6, '轮次进行中')],
  )
  eq('S2g 轮次内仍然是 turn@4', inTurn.items[0]?.turnId, 'turn@4')
  eq('S2g 轮次内标 event', inTurn.items[0]?.metadata?.dsh?.turnSource, 'event')
  eq('S2g 轮次内不需要读历史', inTurn.service.opened, 0)

  // ---- S2h：重放稳定（时钟/时区变化不改身份） ----
  const replayEvents = [...closedTurn(4, 12, 1)]
  const first = await scenario('S2h 首次捕获', replayEvents, [userEvent(8, '同一事件', '2026-11-26T10:00:01.000Z')])
  const second = await scenario('S2h 时钟变化后重放', replayEvents, [
    userEvent(8, '同一事件', '2026-11-26T23:59:59.000Z'),
  ])
  eq('S2h 重放后稳定身份不变', second.items[0]?.turnId, first.items[0]?.turnId)
  eq('S2h 重放后仍是 turn@4', second.items[0]?.turnId, 'turn@4')

  // ---- 未注入解析器：保持原语义（unproven） ----
  const noResolver = []
  const plain = hostOf(noResolver)
  plain.handle({ id: SESSION }, userEvent(8, '没有历史来源'))
  await plain.drain()
  eq('未注入解析器时仍标 unproven', noResolver[0]?.metadata?.dsh?.turnSource, 'unproven')

  // ---- 采集范围：注入解析器但会话被排除时完全不读历史 ----
  const excluded = []
  const service = fakeService([...closedTurn(4, 12, 1)])
  const index = new SessionLogTurnIndex({ service })
  const scoped = new CaptureHost({
    sink: { capture: async (input) => (excluded.push(input), { sourceId: 'x', replayed: false }) },
    scope: { enabled: true, excludeSessions: [SESSION] },
    personaId: 'main',
    turnsFromLog: index,
    logger: { warn: () => {} },
  })
  scoped.handle({ id: SESSION }, userEvent(8))
  await scoped.drain()
  eq('被排除的会话不采集', excluded.length, 0)
  eq('被排除的会话不读历史', service.opened, 0)

  // ---- 通道常量仍在（防止误删导出） ----
  eq('通道常量未变', DSH_CHANNEL, 'desktop')
  eq('平台常量未变', DSH_PLATFORM, 'dsh-session')

  console.log(`\n[capture-turn-recovery] ${passed} 通过 / ${failed} 失败`)
  if (failed > 0) process.exitCode = 1
}

await main()

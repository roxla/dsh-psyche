// QQ-UI-1B 第 153/154 轮复核：时段换算的**时间语义**反证。
//
// 评审第 154 轮指出：点格子是「主动编辑」，编辑后不该与原规则完全一致；正确的验收基准是
// **未编辑区域逐分钟不变、被编辑的那一格按预期增删**，再以「预期规则」对照运行期判定。
// 本文件按这个基准写：每个规则集点若干格子，逐分钟（7×1440）比对 inReplyWindow，
// 并比对 nextAllowedReplyAt（其期望值用原规则 + 那一格翻转独立推算，不复用被测实现）。
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { inReplyWindow, nextAllowedReplyAt } from '../dist/lib/qq-reply-window.js'

let passed = 0
const failures = []
function ok(name, value, detail) {
  if (value === true) passed += 1
  else failures.push(detail === undefined ? name : `${name} :: ${JSON.stringify(detail)}`)
  console.log(`  ${value === true ? 'ok' : 'FAIL'} ${name}`)
}

// 只取产物里的纯函数：不渲染、不 apply 插件，所以给最小上下文就够。
const context = { console, __ModuleLoader__: { load() {} } }
vm.runInNewContext(readFileSync('dist/client/index.js', 'utf8'), context)
const model = {
  lines: context.qqLinesToWindows,
  text: context.qqWindowsToLines,
  toggle: context.qqToggleHour,
  intervals: context.qqDayIntervals,
}
ok('产物里能拿到时段换算的纯函数', Object.values(model).every((fn) => typeof fn === 'function'))

const WEEK = 7 * 24 * 60
const DAY_MINUTES = 1440
const clockFromIndex = (index) => ({ day: (Math.floor(index / DAY_MINUTES) % 7) + 1, minute: index % DAY_MINUTES })
const clockFor = (index) => (_tz, _at) => clockFromIndex(index)
const BASE = Date.UTC(2026, 0, 5, 0, 0) // 2026-01-05 是周一
const atMinute = (index) => new Date(BASE + index * 60_000)
const rule = (windows) => ({ mode: 'windows', timeZone: 'Asia/Shanghai', windows })
const allowedAt = (windows, index) => inReplyWindow(rule(windows), atMinute(index), clockFor(index))

// 规则集：非整点 / 跨夜（周日→周一）/ 跨夜（周三→周四）/ 多段混合。
const RULES = {
  非整点: [{ days: [1, 2, 3, 4, 5], startMinute: 510, endMinute: 1065 }],
  跨夜周日进周一: [{ days: [7], startMinute: 1320, endMinute: 360 }],
  跨夜周三进周四: [{ days: [3], startMinute: 1290, endMinute: 330 }],
  多段混合: [
    { days: [1, 2], startMinute: 480, endMinute: 720 },
    { days: [5], startMinute: 1080, endMinute: 90 },
    { days: [6, 7], startMinute: 540, endMinute: 600 },
  ],
}

function sameAcrossWeek(before, after) {
  for (let index = 0; index < WEEK; index += 1) {
    const a = allowedAt(before, index)
    const b = allowedAt(after, index)
    if (a !== b) return { index, day: clockFromIndex(index).day, minute: clockFromIndex(index).minute, a, b }
  }
  return null
}

// 「点了 (day, hour) 这一格」的期望：该小时内逐分钟取反，其余分钟不变。
function editedMatchesExpectation(before, after, day, hour) {
  for (let index = 0; index < WEEK; index += 1) {
    const { day: atDay, minute } = clockFromIndex(index)
    const inside = atDay === day && Math.floor(minute / 60) === hour
    const was = allowedAt(before, index)
    const now = allowedAt(after, index)
    const want = inside ? !was : was
    if (now !== want) return { index, day: atDay, minute, inside, was, now, want }
  }
  return null
}

// nextAllowedReplyAt 会在内部按分钟推进并反复问时钟，所以它的时钟必须**按被问的那个时刻**回答，
// 不能用固定索引的时钟（那会让它在 8 天里始终看到同一分钟）。
const clockByBase = (_tz, at) => clockFromIndex(Math.round((at.getTime() - BASE) / 60_000))

// nextAllowedReplyAt 的期望值：从该分钟起，按「原规则 + 那一格翻转」的谓词找第一个允许的分钟。
function expectedNextAllowed(before, day, hour, fromIndex) {
  for (let index = fromIndex; index < fromIndex + WEEK; index += 1) {
    const { day: atDay, minute } = clockFromIndex(index)
    const inside = atDay === day && Math.floor(minute / 60) === hour
    const want = inside ? !allowedAt(before, index) : allowedAt(before, index)
    if (want) return index
  }
  return null
}

function nextAllowedMismatch(before, after, day, hour) {
  for (let from = 0; from < WEEK; from += 97) {
    const actual = nextAllowedReplyAt(rule(after), atMinute(from), clockByBase)
    const expected = expectedNextAllowed(before, day, hour, from)
    const actualIndex = actual === null ? null : Math.round((actual.getTime() - BASE) / 60_000)
    if (actualIndex !== expected) return { from, expected, actualIndex }
  }
  return null
}

for (const [label, windows] of Object.entries(RULES)) {
  // 1) 文本往返（不编辑）：语义必须完全不变，`24:00` 也能在文本里表达。
  const viaText = model.lines(model.text(windows))
  const drift = sameAcrossWeek(windows, viaText)
  ok(`文本往返不改变准入（${label}）`, drift === null, drift)

  // 2) 点格子 = 主动编辑：未编辑区域逐分钟不变、被点的那一格按预期增删。
  for (const [day, hour] of [[1, 9], [3, 4], [7, 23]]) {
    const toggled = model.toggle(windows, day, hour)
    const mismatch = editedMatchesExpectation(windows, toggled, day, hour)
    ok(`点格子（周${day} ${hour}点）后只有那一格变了（${label}）`, mismatch === null, mismatch)
    const nextMismatch = nextAllowedMismatch(windows, toggled, day, hour)
    ok(`点格子（周${day} ${hour}点）后下次可回时刻符合预期（${label}）`, nextMismatch === null, nextMismatch)
    const back = model.toggle(toggled, day, hour)
    const roundTrip = sameAcrossWeek(windows, back)
    ok(`同一格再点一次回到原语义（${label}）`, roundTrip === null, roundTrip)
  }
}

// 3) 跨夜后半段归次日：周日 22:00-06:00 的 02:00 必须落在周一，而不是周日。
{
  const windows = RULES['跨夜周日进周一']
  const sunday2 = allowedAt(windows, 6 * DAY_MINUTES + 120)
  const monday2 = allowedAt(windows, 7 * DAY_MINUTES + 120)
  const mondayIntervals = model.intervals(windows, 1)
  const sundayIntervals = model.intervals(windows, 7)
  ok('跨夜段：周日 02:00 不许回', sunday2 === false)
  ok('跨夜段：周一 02:00 许回（后半段归次日）', monday2 === true)
  ok('跨夜段：周一区间表里确有 [0,360)', mondayIntervals.some(([from, to]) => from === 0 && to === 360))
  ok('跨夜段：周日区间表只有 [1320,1440)', sundayIntervals.length === 1 && sundayIntervals[0][0] === 1320 && sundayIntervals[0][1] === DAY_MINUTES)
}

// 4) 24:00 的表达：文本能读能写（`type=time` 表达不了 24:00，文本是它的有效入口）。
{
  const windows = model.lines('1,2 20:00-24:00')
  ok('文本可表达 24:00（20:00-24:00 解析成 endMinute 1440）', windows.length === 1 && windows[0].endMinute === 1440)
  ok('24:00 能写回文本（不变成 00:00）', model.text(windows) === '1,2 20:00-24:00')
  const lateNight = allowedAt(windows, 23 * 60 + 59)
  const nextDay = allowedAt(windows, 24 * 60 + 0)
  ok('24:00 是开区间上界：23:59 许回、次日 00:00 不许回', lateNight === true && nextDay === false)
}

// 5) 全天允许（VIS-05）：不能等于「继承」。`[1-7] 00:00-24:00` 必须经文本与网格双向转换、
//    仍全天放行；空窗口数组仍然全天不允许。
{
  const allDay = model.lines('1,2,3,4,5,6,7 00:00-24:00')
  const coveredDays = new Set()
  for (const window of allDay) for (const day of window.days) coveredDays.add(day)
  ok(
    '全天允许：文本能读成 00:00-24:00 覆盖周一到周日',
    allDay.length > 0 && allDay.every((w) => w.startMinute === 0 && w.endMinute === DAY_MINUTES) && coveredDays.size === 7,
    allDay,
  )
  ok('全天允许：能写回同样语义的文本', model.text(allDay) === '1,2,3,4,5,6,7 00:00-24:00')
  let allAllowed = true
  for (let index = 0; index < WEEK; index += 1) if (!allowedAt(allDay, index)) allAllowed = false
  ok('全天允许：运行期整整一周每分钟都放行', allAllowed === true)

  // 网格侧：从空草稿逐格点亮 168 格，得到与文本同一语义的全天规则。
  let painted = []
  for (let day = 1; day <= 7; day += 1) for (let hour = 0; hour < 24; hour += 1) painted = model.toggle(painted, day, hour)
  const paintedDrift = sameAcrossWeek(allDay, painted)
  ok('全天允许：网格点亮 168 格与文本输入同一语义', paintedDrift === null, paintedDrift)

  const empty = []
  let noneAllowed = true
  for (let index = 0; index < WEEK; index += 1) if (allowedAt(empty, index)) noneAllowed = false
  ok('空窗口数组：整整一周每分钟都不放行', noneAllowed === true)
  ok('空窗口数组：没有下一次可回时刻', nextAllowedReplyAt(rule(empty), atMinute(0), clockFor(0)) === null)
}

console.log(`[qq-schedule-semantics] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length > 0) { for (const name of failures) console.log('  - ' + name); process.exitCode = 1 }

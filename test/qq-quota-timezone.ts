/**
 * QQ-UI-4 C2（第 216 轮）：自然日时区。
 *
 * 验收口径（评审写死的值）：
 * - 观测时刻 2026-12-01T16:00:10Z，既有记录 charged_at=2026-12-01T15:59:50Z；
 * - 上海刚跨午夜、纽约仍是同一自然日 → 切到 America/New_York 后**日用量由 0 变 1**；
 * - 滚动 60 秒 / 3600 秒用量均维持 1；
 * - 库中 charged_at 原值不变。
 * 反向：切换之后**新记录**按新时区归档（纽约自然日）。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { QqQuotaLedger } from '../dist/lib/qq-quota.js'

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const dir = mkdtempSync(join(tmpdir(), 'qq-tz-'))
const opened = await openDatabase({ file: join(dir, 'quota.sqlite3'), driverPreference: 'auto', logger })
migrate(opened.db, logger)
const db = opened.db as never

const OBSERVED = Date.parse('2026-12-01T16:00:10Z')
const CHARGED = Date.parse('2026-12-01T15:59:50Z')
const target = { accountId: '10001', scope: 'private' as const, objectId: '20002' }

const seed = (id: string, chargedAt: number): void => {
  db.run(
    `INSERT INTO qq_quota_reservations
       (reservation_id, account_id, scope, object_id, delivery_key, state, charged_at, dispatch_epoch, claim_token, purpose)
     VALUES (?, ?, 'private', ?, ?, 'sent', ?, 0, 'tk', 'reply')`,
    [id, target.accountId, target.objectId, `k-${id}`, chargedAt],
  )
}

let passed = 0
const failures: string[] = []
const ok = (label: string, value: unknown, extra?: unknown): void => {
  if (value) { passed += 1; console.log(`  ok   ${label}`) }
  else { failures.push(label); console.log(`  FAIL ${label}${extra === undefined ? '' : `：${JSON.stringify(extra)}`}`) }
}

const ledger = new QqQuotaLedger({ db, timeZone: 'Asia/Shanghai', executorId: 'tz-test', now: () => OBSERVED })
seed('r1', CHARGED)

// 一、上海：这条记录属于「前一天」，所以日用量是 0；滚动窗口仍算 1。
ok('上海视角下日用量是 0（已跨午夜）', ledger.used(target, 'day') === 0, ledger.used(target, 'day'))
ok('滚动 60 秒用量是 1', ledger.used(target, 'minute') === 1, ledger.used(target, 'minute'))
ok('滚动 3600 秒用量是 1', ledger.used(target, 'hour') === 1, ledger.used(target, 'hour'))

// 二、切到纽约：同一时刻纽约仍是 12-01 白天，日用量变 1；滚动窗口不受影响。
ledger.setTimeZone('America/New_York')
ok('生效时区已切换', ledger.timeZone() === 'America/New_York', ledger.timeZone())
ok('纽约视角下日用量由 0 变 1', ledger.used(target, 'day') === 1, ledger.used(target, 'day'))
ok('切换后滚动 60 秒仍为 1', ledger.used(target, 'minute') === 1, ledger.used(target, 'minute'))
ok('切换后滚动 3600 秒仍为 1', ledger.used(target, 'hour') === 1, ledger.used(target, 'hour'))
const chargedNow = db.get<{ charged_at: number }>('SELECT charged_at FROM qq_quota_reservations WHERE reservation_id = ?', ['r1'])
ok('库中 charged_at 原值不变', chargedNow?.charged_at === CHARGED, chargedNow)

// 三、反向：切换后**经正常派发路径**写入的新记录，按新时区归档（第 217/8 轮）。
// 不用手插行——reserve → dispatch → settle 走的正是生产那条路。
const liveLimits = { maxPerMinute: 5, maxPerDay: 5, maxPerHour: null as number | null }
const reserved = ledger.reserve({ target, deliveryKey: 'k-live-1', limits: liveLimits, purpose: 'reply' })
ok('正常预占拿到许可', reserved.ok === true && typeof (reserved as any).claimToken === 'string', reserved)
const dispatched = ledger.dispatch((reserved as any).reservationId, { limits: liveLimits, claimToken: (reserved as any).claimToken })
ok('正常派发拿到许可', dispatched.granted === true, dispatched)
ledger.settle((reserved as any).reservationId, 'sent', 'send-ok')
ok('新记录在纽约自然日里累加（2）', ledger.used(target, 'day') === 2, ledger.used(target, 'day'))
ledger.setTimeZone('Asia/Shanghai')
ok('切回上海后，只有上海当天的那条算今日（1）', ledger.used(target, 'day') === 1, ledger.used(target, 'day'))

// 四、非法时区必须在入口被挡住，不能静默落成错值。
let rejected = false
try { ledger.setTimeZone('Beijing/Nowhere') } catch { rejected = true }
ok('账本也拒绝非 IANA 的时区名', rejected === true && ledger.timeZone() === 'Asia/Shanghai')
rejected = false
try { ledger.setTimeZone('   ') } catch { rejected = true }
ok('空时区被拒绝', rejected === true)

console.log(`\n[qq-quota-timezone] ${passed} 通过 / ${failures.length} 失败`)
if (failures.length > 0) {
  for (const line of failures) console.log(`  - ${line}`)
  process.exit(1)
}

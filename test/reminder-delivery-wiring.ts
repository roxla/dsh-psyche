// 提醒派发器的组装点：桥接没连上就不写、代次用稳定号查（第 53 轮外部评审的顺序）。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, migrate } from '../packages/core/dist/adapter.js'
import { cancelReminder, createReminder } from '../packages/core/dist/reminders.js'
import { enqueueReminderReply } from '../packages/core/dist/reminder-outbox.js'
import { createReminderDelivery } from '../dist/lib/reminder-delivery.js'
import { insertLegacyDesktopReminder } from './helpers/legacy-desktop-reminder.ts'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const dir = mkdtempSync(join(tmpdir(), 'psyche-delivery2-'))
const opened = await openDatabase({ file: join(dir, 'm.sqlite3'), driverPreference: 'auto', logger: quiet })
const db = opened.db
await migrate(db, quiet)

let passed = 0
let failed = 0
function eq(label: string, actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { passed += 1; console.log('  ok ' + label) }
  else { failed += 1; console.error('  FAIL ' + label, { actual, expected }) }
}
function ok(label: string, good: boolean, detail?: unknown) {
  if (good) { passed += 1; console.log('  ok ' + label) }
  else { failed += 1; console.error('  FAIL ' + label, detail) }
}

const AT = '2026-09-01T00:00:00.000Z'
db.run(
  `INSERT OR IGNORE INTO contacts
     (contact_id, persona_id, platform, stable_user_id, display_name, relation_label, created_at, updated_at)
   VALUES ('ct_owner', 'main', 'qq', '90001', 'Owner', 'owner', ?, ?)`,
  [AT, AT],
)

const now = new Date(AT)
const made = createReminder({
  db, personaId: 'main', receiver: { channel: 'qq', contactId: 'ct_owner' },
  dueAt: AT, timezone: 'Asia/Shanghai', text: '该喝水了', requestId: 'req-d2-1', now,
  // 迁移 39：代次必须在登记时就定下来，到期扫描不现查
  accessEpoch: 5,
})
ok('登记提醒', made.status === 'created', made.status)

function outboxCount(): number {
  return Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM qq_reply_outbox')?.n ?? 0)
}

// ① 桥接不存在 → 什么都不写
{
  const delivery = createReminderDelivery({ isAllowed: () => true,
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => null,
    enqueue: (input) => enqueueReminderReply(input as never),
    now: () => now,
  })
  eq('桥接为空时一条都不入队', await delivery.tick(), 0)
  eq('outbox 仍是 0', outboxCount(), 0)
}

// ② 桥接存在但没连上（transportId 为空）→ 也不写
{
  const delivery = createReminderDelivery({ isAllowed: () => true,
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => ({ transportId: '', accessEpochOf: () => 1 }),
    enqueue: (input) => enqueueReminderReply(input as never),
    now: () => now,
  })
  eq('没连上时一条都不入队', await delivery.tick(), 0)
  eq('outbox 仍是 0', outboxCount(), 0)
  // BL-06（第 138 轮）：桥接不可用时是「失败关闭且不消耗」——不掉行、不标失败，
  // 连上之后的下一轮还能照常投递。若这里把提醒判死，等于断线就吞掉提醒。
  eq('桥接不可用时不把提醒判死', db.get<{ status: string }>('SELECT status FROM reminders WHERE request_id = ?', ['req-d2-1'])?.status, 'pending')
  eq('桥接不可用时也不入队（没有任何 queued 记录）', delivery.lastReport().queued, [])
}

// ③ 正常路径：入队一条，且代次来自稳定号
{
  const seen: string[] = []
  const delivery = createReminderDelivery({ isAllowed: () => true,
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => ({
      transportId: 'probe-transport',
      accessEpochOf: (target) => { seen.push(target.userId); return 5 },
    }),
    enqueue: (input) => enqueueReminderReply(input as never),
    now: () => now,
  })
  eq('入队一条', await delivery.tick(), 1)
  eq('outbox 有一条', outboxCount(), 1)
  eq('入队不再现查代次（用行里的快照）', seen, [])
  const row = db.get<{ access_epoch: number | null }>(
    'SELECT access_epoch FROM qq_reply_outbox ORDER BY rowid DESC LIMIT 1',
  )
  eq('代次 5 落到了队列行上', row?.access_epoch, 5)
}

// ④ 再扫一次不重复
{
  const delivery = createReminderDelivery({ isAllowed: () => true,
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => ({ transportId: 'probe-transport', accessEpochOf: () => 5 }),
    enqueue: (input) => enqueueReminderReply(input as never),
    now: () => now,
  })
  eq('再扫一次不入队', await delivery.tick(), 0)
  eq('outbox 仍是一条', outboxCount(), 1)
}

// ⑤ 历史桌面提醒不会被塞进 QQ 队列（第 57 轮 P1-E 起新登记会被入口拒绝，历史行直接落库）
{
  const deskId = insertLegacyDesktopReminder({
    db: db as never, reminderId: 'rem_legacy_desktop_wiring', dueAt: AT,
    text: '桌面提醒', sessionRef: 'desk-1', now,
  })
  ok('历史桌面提醒已落库', deskId.length > 0, deskId)
  const delivery = createReminderDelivery({ isAllowed: () => true,
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => ({ transportId: 'probe-transport', accessEpochOf: () => 5 }),
    enqueue: (input) => enqueueReminderReply(input as never),
    now: () => now,
  })
  const queued = await delivery.tick()
  ok('桌面提醒不会进 QQ 队列（入队数为 0）', queued === 0, queued)
  eq('outbox 没有多行', outboxCount(), 1)
}

// ⑥ 取消后不再入队
{
  const made2 = createReminder({
    db, personaId: 'main', receiver: { channel: 'qq', contactId: 'ct_owner' },
    dueAt: AT, timezone: 'Asia/Shanghai', text: '要取消的', requestId: 'req-d2-3', now,
  })
  const id = made2.reminder?.reminder_id ?? ''
  cancelReminder({ db, personaId: 'main', receiver: { channel: 'qq', contactId: 'ct_owner' }, reminderId: id, now })
  const delivery = createReminderDelivery({ isAllowed: () => true,
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => ({ transportId: 'probe-transport', accessEpochOf: () => 5 }),
    enqueue: (input) => enqueueReminderReply(input as never),
    now: () => now,
  })
  eq('取消过的不会入队', await delivery.tick(), 0)
  eq('outbox 仍是一条', outboxCount(), 1)
}

// ⑦ BL-06：拉黑/撤权期间到期的提醒不得入队（只靠行里的旧代次拦不住新登记的提醒）
{
  const made3 = createReminder({
    db, personaId: 'main', receiver: { channel: 'qq', contactId: 'ct_owner' },
    dueAt: AT, timezone: 'Asia/Shanghai', text: '拉黑期间的提醒', requestId: 'req-d2-4', now,
  })
  ok('拉黑期间的提醒已登记', made3.status === 'created', made3.status)
  let allowedCalls = 0
  const delivery = createReminderDelivery({
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => ({ transportId: 'probe-transport', accessEpochOf: () => 5 }),
    enqueue: (input) => enqueueReminderReply(input as never),
    // 运行时判定为「不允许」，且入队口必须真的调用它一次
    isAllowed: () => { allowedCalls += 1; return false },
    now: () => now,
  })
  eq('不允许时一条都不入队', await delivery.tick(), 0)
  ok('入队口确实做过权限判定', allowedCalls > 0, allowedCalls)
  eq('outbox 没有多行', outboxCount(), 1)
}

// ⑧ BL-06 fail-closed：完全没有提供权限判定时，不得默认放行。
//    判定口径（handoff 第 3 条）不能只是「tick 返回 0」——桥接、代次、提醒状态任何一处出问题
//    都会让 tick 返回 0。所以先在同一份夹具上跑一次「判定为允许」的正对照，再拿掉回调跑一次；
//    两次唯一的差别就是这个回调，顺序也就不能颠倒（正对照会把那一条提醒发掉）。
{
  const positive = createReminder({
    db, personaId: 'main', receiver: { channel: 'qq', contactId: 'ct_owner' },
    dueAt: AT, timezone: 'Asia/Shanghai', text: '正对照：判定允许', requestId: 'req-d2-5', now,
  })
  ok('正对照的提醒已登记', positive.status === 'created', positive.status)
  const beforePositive = outboxCount()
  const allowedDelivery = createReminderDelivery({ isAllowed: () => true,
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => ({ transportId: 'probe-transport', accessEpochOf: () => 5 }),
    enqueue: (input) => enqueueReminderReply(input as never),
    now: () => now,
  })
  eq('正对照：判定允许时能入队一条（夹具本身是可投递的）', await allowedDelivery.tick(), 1)
  eq('正对照：outbox 多一行', outboxCount(), beforePositive + 1)

  const made4 = createReminder({
    db, personaId: 'main', receiver: { channel: 'qq', contactId: 'ct_owner' },
    dueAt: AT, timezone: 'Asia/Shanghai', text: '没有权限判定的提醒', requestId: 'req-d2-6', now,
  })
  ok('无权限判定的提醒已登记', made4.status === 'created', made4.status)
  const beforeMissing = outboxCount()
  const delivery = createReminderDelivery({
    db, personaId: 'main', ownerId: 'owner',
    bridge: () => ({ transportId: 'probe-transport', accessEpochOf: () => 5 }),
    enqueue: (input) => enqueueReminderReply(input as never),
    now: () => now,
  })
  eq('缺判定时一条都不入队', await delivery.tick(), 0)
  eq('outbox 没有多行', outboxCount(), beforeMissing)
  const refused = delivery.lastReport().skipped
    .filter((item) => item.reminderId === (made4.reminder?.reminder_id ?? ''))
  eq('拒绝原因就是「已撤权」：缺回调 = 无法证明允许，不是别的条件碰巧拦住',
    refused.map((item) => item.reason), ['access-revoked'])
  const killed = db.get<{ status: string; delivery_result: string | null }>(
    'SELECT status, delivery_result FROM reminders WHERE reminder_id = ?',
    [made4.reminder?.reminder_id ?? ''],
  )
  eq('被拒的提醒落成「确定没发出去」，不是继续停在待发',
    [killed?.status, killed?.delivery_result], ['failed', 'failed'])
}
db.close()
console.log(`[reminder-delivery-wiring] ${passed} 通过 ${failed} 失败`)
if (failed > 0) process.exitCode = 1

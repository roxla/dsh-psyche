/**
 * 第 206 轮：私聊会话 id 必须带登录账号。
 *
 * 起因：只用对端号时，甲、乙两个登录账号和同一个人聊天会落进同一个 Agent 会话，历史就串了。
 * 句柄层只隔离「谁拿着按钮」，管不到底层会话定位——所以隔离要落在会话 id 上。
 */
import { qqSessionIdFor, qqTargetOf, qqTrustedAccountId } from '../dist/lib/qq-bridge.js'

let passed = 0
let failed = 0

function check(name: string, ok: boolean): void {
  if (ok) {
    passed += 1
    return
  }
  failed += 1
  console.error(`✗ ${name}`)
}

const PEER = '11223344'

// S-01/S-02 带账号与不带账号两种形态
check('S-01 带账号时 id 含账号与对端号', qqSessionIdFor({ kind: 'private', userId: PEER }, '55667788') === `qq-private-55667788-${PEER}`)
check('S-02 不传账号时退回旧形态（历史会话仍认得出）', qqSessionIdFor({ kind: 'private', userId: PEER }) === `qq-private-${PEER}`)

// S-03 空/空白账号按「没有账号」处理，不生成 `qq-private--<uid>`
check('S-03 空账号退回旧形态', qqSessionIdFor({ kind: 'private', userId: PEER }, '   ') === `qq-private-${PEER}`)

// S-04 群聊也带账号：宿主没有「群会话 id 之外的账号级历史隔离」，
// 只用群号会让两个登录账号打开同一个群时落进同一个 Agent 会话（第 207 轮裁定）。
check(
  'S-04 群聊 id 带登录账号（两账号不共用同一群会话）',
  qqSessionIdFor({ kind: 'group', groupId: '99887766' }, '55667788') === 'qq-group-55667788-99887766',
)
check(
  'S-04b 群聊不传账号时退回旧形态',
  qqSessionIdFor({ kind: 'group', groupId: '99887766' }) === 'qq-group-99887766',
)
check(
  'S-04c 两个账号打开同一个群得到不同会话',
  qqSessionIdFor({ kind: 'group', groupId: '99887766' }, '11110000') !==
    qqSessionIdFor({ kind: 'group', groupId: '99887766' }, '22220000'),
)

// S-05 同一对端、两个账号 → 两个不同会话（这就是隔离本身）
const a = qqSessionIdFor({ kind: 'private', userId: PEER }, '11110000')
const b = qqSessionIdFor({ kind: 'private', userId: PEER }, '22220000')
check('S-05 两个账号对同一对端得到不同会话', a !== b)

// S-06/S-07 还原：新形态仍能取回真实对端号（不是账号、不是整段）
check('S-06 新形态还原出对端号', qqTargetOf(a)?.userId === PEER)
check('S-07 旧形态还原出对端号', qqTargetOf(`qq-private-${PEER}`)?.userId === PEER)

// S-08 群聊还原（旧形态与账号化形态都要认出群号）
check('S-08 群聊还原出群号', qqTargetOf('qq-group-99887766')?.groupId === '99887766')
check('S-08b 账号化群 id 还原出群号', qqTargetOf('qq-group-55667788-99887766')?.groupId === '99887766')

// S-09 非数字段不当账号形态解析：整段就是对端号（避免把别人的 id 解释错）
check('S-09 非数字片段退回整段作对端号', qqTargetOf('qq-private-alice-123')?.userId === 'alice-123')

// S-10 空 id 与未知前缀
check('S-10 空的私聊 id 返回 null', qqTargetOf('qq-private-') === null)
check('S-11 未知前缀返回 null', qqTargetOf('qq-desktop-1') === null)

// S-12 账号化的 id 不能再被当成「旧形态整段」
check('S-12 账号化 id 不会被误读成含连字符的对端号', qqTargetOf(`qq-private-55667788-${PEER}`)?.userId === PEER)

// S-10…S-12 第 209 轮：什么算「没有可信登录账号」只有一个判定点，入站路径据此停止新建。
check('S-10 缺失/null 视为没有账号', qqTrustedAccountId(null) === '' && qqTrustedAccountId(undefined) === '')
check('S-11 空白账号视为没有账号', qqTrustedAccountId('   ') === '' && qqTrustedAccountId('') === '')
check('S-12 有账号时只做 trim', qqTrustedAccountId(' 55667788 ') === '55667788')

console.log(`[qq-session-account] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

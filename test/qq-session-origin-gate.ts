// QQ-UI-2e BL-07-C：补挂入口的「来历门」接线断言（源码级）。
//
// 为什么用源码断言而不是行为断言：这段接线住在 src/index.ts 的插件启动闭包里，
// 依赖宿主 runtime / workspace API / 桥接实例，仓库里没有可注入的宿主桩。
// 这里钉的是**形状**，行为部分由它调用的三个纯函数各自单测覆盖：
//   - 登记表读回（test/qq-session-origin.ts）
//   - 待复查记账（test/qq-session-cleanup.ts）
//   - 建会话前的登记闸（test/qq-group-session-origin.ts）
// 跑法：node test/qq-session-origin-gate.ts
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

let passed = 0
let failed = 0
function ok(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
  }
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = readFileSync(join(ROOT, 'src/index.ts'), 'utf8')

/** 取两个标记之间的源码；任一标记缺失就返回空串（断言会因此失败，而不是静默通过）。 */
function sliceBetween(source: string, startNeedle: string, endNeedle: string): string {
  const start = source.indexOf(startNeedle)
  if (start < 0) return ''
  const end = source.indexOf(endNeedle, start + startNeedle.length)
  return end < 0 ? '' : source.slice(start, end)
}

const gate = sliceBetween(ENTRY, 'const qqSessionOriginGate = (sessionId: string)', 'const ensureQqWorkspace = async')
const ensure = sliceBetween(ENTRY, 'const ensureQqWorkspace = async', 'const createQqSession = async')

// ---- A. 门本身的四条失败关闭分支 ----
{
  ok('A1 能定位到来历门', gate.length > 0, gate.length)
  ok('A2 先用会话前缀圈定检查范围（私聊会话不进这道门）',
    gate.indexOf("sessionId.startsWith('qq-group-')") >= 0
      && gate.indexOf("sessionId.startsWith('qq-group-')") < gate.indexOf('readQqGroupSessions('),
    gate.indexOf("sessionId.startsWith('qq-group-')"))
  ok('A3 登记表读不出来 → origin-unreadable', gate.includes("reason: 'origin-unreadable'"))
  ok('A4 查不到这一行 → origin-missing', gate.includes("reason: 'origin-missing'"))
  ok('A5 旧格式的行没有成员号 → origin-user-unknown', gate.includes("reason: 'origin-user-unknown'"))
  // 第 139 轮评审：isUserAllowed 判的是私聊白名单，不能给群成员补挂加这道门槛。
  ok('A6 门里不用私聊白名单判群成员（isUserAllowed 不出现）',
    gate.includes('isUserAllowed') === false && gate.includes("reason: 'access-revoked'") === false,
    gate.includes('isUserAllowed'))
  ok('A7 群被移出名单时拒绝记的是群号，不是成员号（成员号只作归属证据）',
    gate.includes('{ target: entry.groupId, reason:'), gate.slice(0, 0))
  // 第 138 轮：登记行必须与这条会话自洽（聊天类型 + 所属群号），对不上按归属不明处理。
  ok('A8 聊天类型/群号与登记行不一致 → origin-group-mismatch（不猜）',
    gate.includes("reason: 'origin-group-mismatch'")
      && gate.includes("entry.kind !== 'group'")
      && gate.includes('entry.groupId !== sessionTarget.groupId'),
    gate.slice(0, 0))
  // 第 138 轮：群成员会话的权限对象是群，不能只凭成员 QQ 号判。
  ok('A9 群权限单独复核（isGroupAllowed），群被移出名单 → group-revoked',
    gate.includes('qqBridge?.isGroupAllowed(entry.groupId)') && gate.includes("reason: 'group-revoked'"),
    gate.slice(0, 0))
  ok('A10 群权限是群会话唯一的准入判定（isGroupAllowed 出现、isUserAllowed 不出现）',
    gate.indexOf('isGroupAllowed(entry.groupId)') >= 0 && gate.includes('isUserAllowed') === false,
    { group: gate.indexOf('isGroupAllowed(entry.groupId)'), user: gate.indexOf('isUserAllowed(entry.userId)') })
}

// ---- B. 重新授权：结清待复查记录 ----
{
  ok('B1 授权通过时结清记账（成员号 + 会话号两条都结）',
    gate.includes('clearSessionCleanup(')
      && gate.includes("{ target: entry.userId, kind: 'group' }")
      && gate.includes("{ target: sessionId, kind: 'group' }"))
  ok('B2 结清写失败要可见', gate.includes('logger.warn?.') && gate.includes('clearSessionCleanup('))
}

// ---- C. 跳过补挂：三条副作用齐全且都发生在挂载之前 ----
{
  const gateAt = ensure.indexOf('qqSessionOriginGate(sessionId)')
  const rootAt = ensure.indexOf('ensureQqWorkspaceRoot(')
  const attachAt = ensure.indexOf('attachQqSessionToWorkspace(')
  ok('C1 补挂入口第一件事就是过来历门', gateAt >= 0 && rootAt > gateAt, { gateAt, rootAt })
  ok('C2 被拦下时不再去建/挂工作区', gateAt >= 0 && attachAt > gateAt && rootAt > gateAt, { gateAt, attachAt })
  ok('C3 拦下时记一条待复查（幂等去重由记账函数保证）', ensure.includes('queueSessionCleanup('))
  ok('C4 拦下时留可见诊断：日志 + 卡片尝试记录 + 步骤',
    ensure.includes('群会话补挂已跳过（') && ensure.includes('recordWorkspaceAttempt(`skip:') && ensure.includes('session-attach-skipped:'))
  ok('C5 拦下后直接返回，不降级成「先挂上再说」', /return\s*\n\s*\}\s*\n\s*const workspaceId = await ensureQqWorkspaceRoot/.test(ensure),
    ensure.slice(0, 400))
}

// ---- D. 登记失败必须响亮，不能只 return false ----
{
  const wiring = sliceBetween(ENTRY, 'rememberSession:(sessionId,identity)', 'announce(snapshot)')
  const announce = sliceBetween(ENTRY, 'announce(snapshot)', 'bound(sessionId,roomId)')
  ok('D1 登记钩子收下的是实际身份（成员号 + 聊天类型 + 群号），不是单个成员号',
    wiring.includes('rememberQqGroupSession(snowlumaStateDir(),sessionId,identity)'), wiring.slice(0, 200))
  ok('D2 登记失败要产生可见诊断（不是静默拒绝创建）',
    wiring.includes('群会话来历登记失败') && wiring.includes('logger.warn?.'), wiring.slice(0, 400))
  ok('D3 announce 与登记用同一份实际身份（不许两处各查一套）',
    wiring.includes('if(!ok)logger.warn?.') && !wiring.includes('SELECT c.stable_user_id')
      && announce.includes('groupTriggerSenderIdentity(target,b.batch_id)') && announce.includes('stableUserId:identity.userId'),
    announce.slice(0, 400))
}

// ---- E. 第 139 轮：身份只能来自创建方传入，会话名前缀只做一致性校验 ----
{
  const origin = readFileSync(join(ROOT, 'src/lib/qq-session-origin.ts'), 'utf8')
  const restored = sliceBetween(ENTRY, 'onAccessRestored:', 'setTimeout:')
  ok('E1 旧格式行不再用前缀补身份（kind/groupId 一律未知）',
    origin.includes('return { sessionId: line, kind: null, userId: null, groupId: null, at: \'\' }'), origin.slice(0, 200))
  ok('E2 补挂门不从前缀推身份（只在一致性校验里用一次比较）',
    gate.includes('qqSessionGroupId(') === false
      && gate.includes('qqSessionKind(') === false
      && gate.includes('const sessionTarget = qqTargetOf(sessionId)')
      && gate.includes('entry.groupId !== sessionTarget.groupId'), gate.slice(0, 200))
  ok('E3 登记入口要求创建方给出 groupId（群会话缺群号拒绝）',
    origin.includes("if (kind === 'group' && (groupId === null || groupId.length === 0)) return false"), origin.slice(0, 200))
  ok('E4 重新授权实际生效时结清待复查（不是等下次补挂）',
    restored.includes('clearSessionCleanup(dir, targets,'), restored.slice(0, 200))
  // 第 139 轮评审：恢复事件按 peer 逐条结清，只清这条 peer 记下的账，不顺手清整组。
  ok('E5 恢复事件只结清该 peer 的账（target 来自 peer 键、kind 来自 peer 类型）',
    restored.includes("peer.key.includes(':')") && restored.includes('peer.kind')
      && restored.includes('targets.push({ target: id, kind: peer.kind })'), restored.slice(0, 400))
  ok('E6 门的结清发生在全部判定之后（未通过时不会走到结清）',
    gate.indexOf('clearSessionCleanup(') > gate.indexOf('isGroupAllowed(entry.groupId)')
      && gate.indexOf('isGroupAllowed(entry.groupId)') > 0,
    { clear: gate.indexOf('clearSessionCleanup('), group: gate.indexOf('isGroupAllowed(entry.groupId)') })
}

console.log(`\n[qq-session-origin-gate] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

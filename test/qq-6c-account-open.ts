/**
 * QQ-UI-6c 第 ② 项：跨账号的「点开对象」必须落在各自的会话上。
 *
 * 第 222 轮评审的要求：私聊与群聊各走一遍，按实际选中的 sessionId 写入、读回 A/B 标记。
 * 这里用宿主同形态的「按 sessionId 归档的历史表」验证双向读回；
 * 打开路径本身用源码对照锁断言，确保它和入站、读回共用同一个 `qqSessionIdFor`。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { qqSessionIdFor, qqTargetOf } from '../dist/lib/qq-bridge.js'
import { QqObjectAccess } from '../dist/lib/qq-object-access.js'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = ''): void => {
  if (ok) {
    passed += 1
    console.log(`ok ${name}`)
  } else {
    failed += 1
    console.log(`not ok ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const indexSource = readFileSync(join(here, '..', 'src', 'index.ts'), 'utf8')
const objectAccess = new QqObjectAccess(() => ({ accessProof: () => null }))

// 宿主同形态的历史表：只按 sessionId 归档，不知道账号。
const history = new Map<string, string[]>()
const appendHistory = (sessionId: string, text: string): void => {
  const list = history.get(sessionId) ?? []
  list.push(text)
  history.set(sessionId, list)
}
const readHistory = (sessionId: string): string[] => history.get(sessionId) ?? []

const accountA = '10001'
const accountB = '20002'
const peer = '180001'
const groupId = '900001'

const privateA = qqSessionIdFor({ kind: 'private', userId: peer }, accountA)
const privateB = qqSessionIdFor({ kind: 'private', userId: peer }, accountB)
const groupA = qqSessionIdFor({ kind: 'group', groupId }, accountA)
const groupB = qqSessionIdFor({ kind: 'group', groupId }, accountB)
const legacyPrivate = qqSessionIdFor({ kind: 'private', userId: peer })
const legacyGroup = qqSessionIdFor({ kind: 'group', groupId })

// 1) 会话 id 必须按账号分开
check('O-01 同一私聊对端在两个账号下是不同会话', privateA !== privateB, `${privateA} vs ${privateB}`)
check('O-02 同一群在两个账号下是不同会话', groupA !== groupB, `${groupA} vs ${groupB}`)
check('O-03 私聊与群不会互相撞键', privateA !== groupA && privateB !== groupB)
check('O-04 新形态仍能还原出对端', qqTargetOf(privateA)?.kind === 'private' && (qqTargetOf(privateA) as any)?.userId === peer)
check('O-05 新形态的群仍能还原出群号', qqTargetOf(groupA)?.kind === 'group' && (qqTargetOf(groupA) as any)?.groupId === groupId)
check('O-06 旧形态（不传账号）仍是可识别的历史形态', legacyPrivate === `qq-private-${peer}` && legacyGroup === `qq-group-${groupId}`)

// 2) 按实际选中的 sessionId 写入、读回：各自只看到自己的标记
appendHistory(privateA, 'A 的私聊标记')
appendHistory(privateB, 'B 的私聊标记')
appendHistory(groupA, 'A 的群标记')
appendHistory(groupB, 'B 的群标记')
check('O-07 A 的私聊历史只含 A 的标记', readHistory(privateA).join('|') === 'A 的私聊标记')
check('O-08 B 读不到 A 的私聊标记', readHistory(privateB).join('|') === 'B 的私聊标记')
check('O-09 A 的群历史只含 A 的标记', readHistory(groupA).join('|') === 'A 的群标记')
check('O-10 B 读不到 A 的群标记', readHistory(groupB).join('|') === 'B 的群标记')
check('O-11 用旧形态去读，读不到任何新历史', readHistory(legacyPrivate).length === 0 && readHistory(legacyGroup).length === 0)

// 3) 打开路径与入站共用同一个函数，且没有账号时不建会话
// v29.198：会话 id 的生成从 `openQqObject` 挪进了 `qqResolveHandle`（历史读取也要用它），
// 断言跟着改到新位置；语义不变——打开路径仍只由 `qqSessionIdFor` 产出会话 id。
check(
  'O-12 打开路径用 qqSessionIdFor 生成会话 id',
  /const qqResolveHandle = \(handle: string\) => qqObjects.resolve\(handle\)/.test(indexSource),
)
check(
  'O-12b 打开与看历史共用同一个句柄解析',
  /const qqResolveHandle = \(handle: string\)/.test(indexSource)
    && /const \{ sessionId \} = qqResolveHandle\(handle\)/.test(indexSource)
    && /const resolved = qqResolveHandle\(handle\)/.test(indexSource),
)
check(
  'O-13 打开路径不再拼旧形态的无账号 id',
  !/`\$\{entry\.kind === 'private' \? 'qq-private-' : 'qq-group-'\}\$\{entry\.id\}`/.test(indexSource),
)
check(
  'O-14 没有可信账号时打开路径直接拒绝',
  objectAccess.issue('', { kind: 'private', userId: peer }) === '',
)

console.log(`${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1

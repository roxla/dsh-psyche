// C2-2D（群采集独立批次第 2 段）：摘要外发前的群授权复核。
//
// 采集、封存、外发是三道不同的闸。采集成功只表示「这条可以落库」，
// 不能顺带成为「可以把原文交给 Provider」的授权。群消息尤其如此：
// `config.groups` 管采集，`allowFrom.groups` 管这个群还能不能被机器人处理；
// 后者被撤掉以后，已经采到、已经封存、已经在队列里的作业也必须停住。
//
// 这里只做纯判定，不碰数据库也不碰桥：调用方把「此刻群是否仍被允许」传进来。

import { qqAccountOfSession, qqTargetOf } from './qq-bridge.js'

export type GroupAllowedLookup = (groupId: string) => boolean

export interface DigestAccountAuthzInput {
  readonly sessionRef: string
  readonly currentAccount: string
}

/**
 * 群作业的**账号归属**是否与当前登录账号一致。
 *
 * 为什么单独一道：群白名单是「这台机器允许处理哪些群」，不是「这份作业属于谁」。
 * 甲采集、甲建作业，进程后来换上乙的登录态（乙也允许同一个群）时，
 * 只看群白名单会把甲的原文发给 Provider。所以群作业必须带账号，
 * 且必须等于此刻的可信登录账号；旧形态会话（没有账号段）一律不认。
 */
export function digestGroupAccountMatches(input: DigestAccountAuthzInput): boolean {
  if (!input.sessionRef.startsWith('qq-group-')) return true
  const owner = qqAccountOfSession(input.sessionRef)
  const current = input.currentAccount.trim()
  if (owner === null || current === '') return false
  return owner === current
}

export interface DigestSendAuthzInput {
  readonly sessionRef: string
  readonly groupAllowed?: GroupAllowedLookup | null
}

/**
 * 群会话在**发送前**是否仍然被允许。
 *
 * - 私聊（或任何非群会话）：不归这里管，返回 `true`。
 * - 群会话但会话 id 解析不出群号：按拒绝处理（宁可少发，不能错发）。
 * - 群会话且能解析：必须由调用方给出「此刻仍允许」的判定；缺失即拒绝。
 */
export function digestGroupStillAllowed(input: DigestSendAuthzInput): boolean {
  // 先按前缀判「这是不是群会话」：`qq-group-` 后面解析不出群号时，
  // 说明这条会话 id 本身有问题，按拒绝处理，不能当成私聊放行。
  if (!input.sessionRef.startsWith('qq-group-')) return true
  const target = qqTargetOf(input.sessionRef)
  if (target === null || target.kind !== 'group') return false
  const groupId = target.groupId.trim()
  if (groupId === '') return false
  if (input.groupAllowed === undefined || input.groupAllowed === null) return false
  try {
    return input.groupAllowed(groupId) === true
  } catch {
    // 判定本身抛错时按拒绝处理：授权检查失败不能当成授权通过。
    return false
  }
}

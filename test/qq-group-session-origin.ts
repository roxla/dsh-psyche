import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'

import { ensureGroupSessionOrigin, provisionGroupSession } from '../dist/lib/group-host-turn.js'

let passed = 0

const identity = (userId: string, groupId: string | null = '70001') =>
  ({ kind: 'group' as const, userId, groupId })

await test('BL-04 群会话来历：未提供登记钩子时保持旧行为（不接 QQ 黑名单的场景）', () => {
  assert.doesNotThrow(() => ensureGroupSessionOrigin('sess-a', null, undefined))
  passed++
})

await test('BL-07-C 群会话来历：登记必须带上开会话成员的稳定号与实际群号', () => {
  const seen: string[] = []
  assert.doesNotThrow(() =>
    ensureGroupSessionOrigin('sess-b', identity('10001'), (id, who) => {
      seen.push(`${id}:${who.userId}:${who.groupId}`)
      return true
    }),
  )
  assert.deepEqual(seen, ['sess-b:10001:70001'])
  passed++
})

await test('BL-07-C 群会话来历：拿不到成员号时直接拒绝创建（不能把“不可验证”写成“已登记”）', () => {
  let calls = 0
  for (const who of [null, identity('')]) {
    assert.throws(
      () => ensureGroupSessionOrigin('sess-n', who, () => {
        calls++
        return true
      }),
      /GROUP_SESSION_ORIGIN_UNREGISTERED/,
    )
  }
  assert.equal(calls, 0)
  passed++
})

await test('BL-04 群会话来历：登记失败直接抛错，不允许降级创建', () => {
  let calls = 0
  assert.throws(
    () =>
      ensureGroupSessionOrigin('sess-c', identity('10001'), () => {
        calls++
        return false
      }),
    /GROUP_SESSION_ORIGIN_UNREGISTERED/,
  )
  assert.equal(calls, 1)
  passed++
})

await test('BL-04 群会话来历：唯一的建会话入口里，登记严格早于 resume / create（源码顺序断言）', () => {
  const src = readFileSync(new URL('../src/lib/group-host-turn.ts', import.meta.url), 'utf8')
  const provision = src.slice(src.indexOf('export async function provisionGroupSession'))
  const guard = provision.indexOf('ensureGroupSessionOrigin(options.sessionId')
  const resume = provision.indexOf('options.resume()')
  const create = provision.indexOf('options.create()')
  assert.ok(guard > 0, 'provisionGroupSession 里必须调用 ensureGroupSessionOrigin')
  assert.ok(resume > guard, '登记必须在 resume 之前')
  assert.ok(create > guard, '登记必须在 create 之前')

  // #ensureOwned 不得绕过 provisionGroupSession 自己建会话：
  // agents.resume / create 只允许以「传进去的闭包」形式出现，且必须排在
  // provisionGroupSession( 之后（闭包在执行前不会真正调用）。
  const ensureOwned = src.slice(src.indexOf('async #ensureOwned'), src.indexOf('async #history'))
  const provisionAt = ensureOwned.indexOf('provisionGroupSession(')
  const resumeAt = ensureOwned.indexOf('agents.resume(')
  const createAt = ensureOwned.indexOf('agents.create(')
  assert.ok(provisionAt > 0, '#ensureOwned 必须经 provisionGroupSession 建会话')
  assert.ok(resumeAt > provisionAt, 'agents.resume 只能作为闭包传进 provisionGroupSession')
  assert.ok(createAt > provisionAt, 'agents.create 只能作为闭包传进 provisionGroupSession')
  assert.equal(ensureOwned.split('agents.resume(').length - 1, 1, 'resume 入口应唯一')
  assert.equal(ensureOwned.split('agents.create(').length - 1, 1, 'create 入口应唯一')
  // BL-07-C / 第 139 轮：身份只能来自统一查询，不许在这里另查一套 SQL，也不许从会话名推。
  assert.ok(ensureOwned.includes('identity:groupTriggerSenderIdentity('), '身份必须由统一查询给出')
  assert.equal(ensureOwned.includes('qqSessionGroupId('), false, '不得从会话 id 前缀推群号')
  passed++
})

await test('BL-04 群会话来历：登记失败时 resume / create / dispose 调用次数均为零', async () => {
  let resumeCalls = 0
  let createCalls = 0
  let disposeCalls = 0
  await assert.rejects(
    () =>
      provisionGroupSession({
        sessionId: 'sess-d',
        identity: identity('10001'),
        remember: () => false,
        resume: async () => {
          resumeCalls++
          return { dispose: async () => void disposeCalls++ }
        },
        create: async () => {
          createCalls++
          return { dispose: async () => void disposeCalls++ }
        },
      }),
    /GROUP_SESSION_ORIGIN_UNREGISTERED/,
  )
  assert.equal(resumeCalls, 0)
  assert.equal(createCalls, 0)
  assert.equal(disposeCalls, 0)
  passed++
})

await test('BL-04 群会话来历：登记成功后先 resume，resume 失败才 create（不乱建会话）', async () => {
  const order: string[] = []
  const owned = await provisionGroupSession({
    sessionId: 'sess-e',
    identity: identity('10001'),
    remember: (id, who) => {
      order.push(`remember:${id}:${who.userId}:${who.groupId}`)
      return true
    },
    resume: async () => {
      order.push('resume')
      throw new Error('no such session')
    },
    create: async () => {
      order.push('create')
      return { dispose: async () => {} }
    },
  })
  assert.deepEqual(order, ['remember:sess-e:10001:70001', 'resume', 'create'])
  assert.equal(typeof owned.dispose, 'function')
  passed++
})

console.log(`[qq-group-session-origin] ${passed} 通过 / 0 失败`)

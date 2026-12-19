import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createQqChannel, QqBridge } from 'dsh-psyche-qq'
import { oneBotFixture } from './helpers/proactive-onebot.mjs'

const capture = Promise.withResolvers()
const finishCapture = Promise.withResolvers()
const events = [{ post_type: 'message', message_type: 'group', sub_type: 'normal', self_id: '39999',
  group_id: '50001', user_id: '10001', message_id: '876', time: 1_800_000_000,
  message: [{ type: 'text', data: { text: 'package intake fixture' } }] }]
const server = await oneBotFixture('accepted', '39999', { standard: true, afterStatus: events })
const subs = new Set()
const channel = createQqChannel({ enabled: true, wsUrl: server.wsUrl, accessToken: server.token,
  provider: 'fixture', model: 'fixture', connectionProvider: 'onebot11', expectedAccountId: '39999',
  allowFrom: { owner: '12000', extra: [], groups: ['50001'] }, accountScopedGroups: true,
  receiveMessages: true, singleConnection: true, sendTimeoutMs: 400 }, {
  host: { on(_name, listener) { subs.add(listener); return () => subs.delete(listener) } },
  adapter: { announce() { assert.fail('group intake must not create a private session') }, forget() {}, size() { return 0 } },
  logger: { info() {}, warn() {}, error() {} },
  groupIntake: { policies: () => new Map(), partsText: () => assert.fail('explicit string capture does not parse a full policy') },
  createReplyWorker() { assert.fail('worker is only created for an explicitly attached Outbox') },
  async ingestGroupMessage(input, current) {
    assert.equal(current(), true)
    capture.resolve({ input, current })
    await finishCapture.promise
    return { retained: true, replayed: false }
  },
})

try {
  assert.ok(channel instanceof QqBridge)
  channel.start()
  assert.equal(await channel.transportWaitConnected(800), true)
  assert.equal(channel.accessAccount(), '39999')
  const { input: received, current } = await Promise.race([capture.promise,
    delay(700, undefined, { ref: false }).then(() => { throw new Error('missing group intake') })])
  assert.equal(received.externalRoomId, '50001')
  const route = channel.configuredTransportId()
  assert.equal(received.messageId, `${route.split(':').at(-1)}:876`)
  assert.equal(received.text, 'package intake fixture')
  assert.equal(received.eventAt, new Date(1_800_000_000_000).toISOString())
  assert.equal(received.transportId, route)
  const target = { kind: 'private', userId: '12000' }
  assert.equal((await channel.sendOutgoingText(target, 'signed transport fixture')).ok, true)
  assert.equal(server.actions.filter(row => row.action === 'send_private_msg').length, 1)
  const ending = channel.close()
  assert.equal(channel.close(), ending)
  assert.equal(current(), false)
  let retired = false
  void ending.then(() => { retired = true })
  await delay(10)
  assert.equal(retired, false)
  finishCapture.resolve()
  await ending
  assert.equal(channel.accessAccount(), '')
  assert.equal(channel.adminSnapshot().running, false)
  assert.equal(subs.size, 0)
  assert.equal((await channel.sendOutgoingText(target, 'closed')).ok, false)
  assert.equal(server.actions.filter(row => row.action === 'send_private_msg').length, 1)
  console.log('QQ standalone bridge PASS: verified real WebSocket, account-scoped inbound, correlated send and drain')
} finally {
  finishCapture.resolve()
  await channel.close()
  await server.close()
}

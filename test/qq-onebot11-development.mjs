import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createQqProvider, hasValidOneBotEndpoint, sendOneBotOnce, QqOneBotConnection } from 'dsh-psyche-qq'
import { QqBridge } from '../dist/lib/qq-bridge.js'
import { buildQqAdminPayload } from '../dist/lib/qq-admin.js'
import { mapQqSendResult } from '../dist/lib/qq-transport.js'
import { oneBotFixture } from './helpers/proactive-onebot.mjs'

const target = { kind: 'private', userId: '10001' }

for (const scenario of ['subscribe-error', 'sync-close', 'cancel-authorize', 'disconnect-after-send']) {
  const controller = new AbortController()
  const listeners = new Map()
  let closed = 0
  let sent = 0
  class Wire {
    on(type, listener) {
      listeners.set(type, listener)
      if (scenario === 'subscribe-error' && type === 'message') throw Error('registration failed')
      if (scenario === 'sync-close' && type === 'close') listener()
    }
    off(type) { listeners.delete(type) }
    close() { closed++ }
    send() { sent++ }
  }
  const pending = sendOneBotOnce({
    endpoint:{wsUrl:'ws://127.0.0.1', token:''}, socket:Wire, accountId:'39999',
    action:'send_private_msg', params:{}, echo:'one', strict:true, signal:controller.signal, timeoutMs:50,
    authorize() {
      if (scenario === 'cancel-authorize') controller.abort()
      return true
    },
  })
  listeners.get('open')?.()
  listeners.get('message')?.(JSON.stringify({post_type:'meta_event', meta_event_type:'heartbeat',
    self_id:'39999', status:{online:true}}))
  listeners.get('close')?.()
  const outcome = await pending
  assert.equal(outcome.error, scenario === 'cancel-authorize' ? 'inactive-before-send'
    : scenario === 'disconnect-after-send' ? 'disconnected' : 'not-connected')
  assert.equal(sent, scenario === 'disconnect-after-send' ? 1 : 0)
  assert.equal(closed, 1)
  assert.equal(listeners.size, 0)
  if (sent) assert.equal(mapQqSendResult(outcome).outcome, 'unknown')
}


{
  const endpoint = {wsUrl: 'ws://127.0.0.1', token: ''}
  const timers = new Set()
  const connection = new QqOneBotConnection({
    setTimeout(callback) { timers.add(callback); return callback },
    clearTimeout(handle) { timers.delete(handle) },
  })
  let messages = 0
  let stale
  class Socket {
    listeners = new Map()
    closed = false
    on(name, listener) { this.listeners.set(name, listener) }
    off(name) { this.listeners.delete(name) }
    close() { this.closed = true }
  }
  class Replaced extends Socket {
    on(name, listener) {
      super.on(name, listener)
      if (name === 'message') stale = listener
      if (name === 'close') listener()
      if (name === 'error') throw Error('registration on closed connection')
    }
  }
  const first = connection.open(Replaced, endpoint)
  let next
  connection.listen(first, {
    message() { messages++ },
    close() {
      connection.release(false)
      next = connection.open(Socket, endpoint)
      connection.listen(next, {message() { messages++ }})
      connection.setTimer('handshake', () => {}, 100)
    },
    error() {},
  })
  assert.equal(first.listeners.size, 0)
  assert.equal(connection.socket, next)
  assert.equal(next.closed, false)
  assert.equal(timers.size, 1)
  stale()
  next.listeners.get('message')()
  assert.equal(messages, 1)
  connection.release(true)
  assert.equal(timers.size, 0)
  assert.equal(next.closed, true)
  const failed = connection.open(Replaced, endpoint)
  assert.throws(() => connection.listen(failed, {error() {}}), /registration/)
  assert.equal(failed.closed, true)
  assert.equal(connection.socket, null)
}

async function standardBridge(mode, expectedAccountId, work, { profile = 'onebot11', afterStatus, versionInfo, verifiedAcks, handleAction, singleConnection } = {}) {
  const server = await oneBotFixture(mode, '39999', { standard: profile !== 'snowluma', afterStatus, versionInfo, handleAction })
  const log = []
  const writeLog = (message, detail) => log.push([message, detail])
  const bridge = new QqBridge({
    enabled: true, wsUrl: server.wsUrl, accessToken: server.token, snowlumaHome: 'unused',
    connectionProvider: profile, expectedAccountId, provider: 'fixture', model: 'fixture', sendTimeoutMs: 200,
    verifiedConnectionScopedAcks: verifiedAcks,
    singleConnection: singleConnection ?? (profile !== 'snowluma'), receiveMessages: afterStatus !== undefined, allowFrom: { owner: '10001', extra: [] },
  }, {
    host: { on() { return () => {} } },
    adapter: { announce() { assert.fail('wire fixture must not create a Host session') }, forget() {}, size() { return 0 } },
    discoverToken() { assert.fail('standard profile must not read SnowLuma configuration') },
    logger: { info: writeLog, warn: writeLog, error: writeLog },
  })
  try {
    bridge.start()
    await work(bridge, server.actions, server.actionConnections)
    assert.doesNotMatch(JSON.stringify(log), /fixture-token|access_token/)
  } finally {
    await bridge.stop()
    await server.close()
  }
}

assert.equal(hasValidOneBotEndpoint({ wsUrl: 'ws://192.0.2.1/path', token: 'value' }), false)
assert.equal(hasValidOneBotEndpoint({ wsUrl: 'ws://127.0.0.1/custom?access_token=duplicate', token: 'value' }), false)

await standardBridge('wrong-then-right', '39999', async (bridge, actions) => {
  assert.equal(bridge.accessAccount(), '')
  assert.equal((await bridge.sendOutgoingText(target, 'pre-verification')).error, 'not-connected')
  assert.ok(await bridge.transportWaitConnected(800))
  assert.equal(bridge.accessAccount(), '39999')
  const payload = buildQqAdminPayload({ enabled: true, snapshot: bridge.adminSnapshot(), logs: [] })
  assert.equal(payload.protocol.accountVerification, 'verified')
  assert.equal(payload.protocol.receiptMode, 'echo-required')
  assert.deepEqual(payload.protocol.capabilities.loginQuery.observation.evidence, 'login-rpc')
  assert.equal(payload.protocol.capabilities.rpcHealth.observation.evidence, 'status-rpc')
  assert.equal(payload.protocol.capabilities.temporaryPrivateIntake.reason, 'policy-blocked')
  assert.equal(payload.protocol.capabilities.inboundVoice.reason, 'metadata-only')
  assert.doesNotMatch(payload.protocol.scope.account, /^39999$/u)
  assert.doesNotMatch(JSON.stringify(payload), /fixture-token|access_token/)
  assert.deepEqual(actions.map(({ action }) => action), ['get_login_info', 'get_version_info', 'get_status'])
  const first = bridge.sendOutgoingText(target, 'first')
  const second = bridge.sendOutgoingText({ kind: 'group', groupId: '50001' }, 'second')
  assert.deepEqual((await Promise.all([first, second])).map(({ messageId }) => messageId), ['wire-4', 'wire-5'])
  assert.deepEqual(actions.slice(3).map(({ action }) => action), ['send_private_msg', 'send_group_msg'])
  assert.equal(bridge.capabilities().privateSend.observation.evidence, 'send-ack')
  assert.equal(bridge.capabilities().groupSend.observation.evidence, 'send-ack')
  assert.equal(bridge.capabilities().correlatedReceipt.observation.evidence, 'send-ack')
  assert.equal(bridge.capabilities().nativeReceipt.effective, 'available')
  assert.equal(bridge.capabilities().nativeReceipt.verification, 'not-verified')
})

{
  const pending = Promise.withResolvers()
  await standardBridge('accepted', '39999', async (bridge, actions) => {
    assert.ok(await bridge.transportWaitConnected(800))
    const first = bridge.sendOutgoingText(target, 'before-revocation', { accessEpoch: bridge.accessEpochOf(target) })
    const respond = await Promise.race([pending.promise, first.then(() => assert.fail('Expected a pending send'))])
    bridge.applyAccess({ owner: '10002', extra: [] })
    bridge.applyAccess(null)
    respond()
    assert.equal((await first).messageId, 'accepted-before-change')
    assert.equal(actions.filter(item => item.action === 'send_private_msg').length, 1)
    for (const key of ['privateSend', 'text', 'nativeReceipt', 'correlatedReceipt']) {
      assert.equal(bridge.capabilities()[key].observed, false, key)
    }
    assert.ok((await bridge.sendOutgoingText(target, 'current')).ok)
    assert.equal(bridge.capabilities().privateSend.observed, true)
    bridge.applyRevoked({ private: [target.userId], groups: [] })
    assert.equal(bridge.capabilities().privateSend.observed, false)
  }, { handleAction(action, send) {
    if (action.params.message[0].data.text !== 'before-revocation') return false
    pending.resolve(() => send({ status: 'ok', retcode: 0, echo: action.echo, data: { message_id: 'accepted-before-change' } }))
    return true
  } })
}

await standardBridge('accepted', '89999', async (bridge, actions) => {
  assert.equal(await bridge.transportWaitConnected(300), false)
  assert.equal(bridge.accessAccount(), '')
  assert.equal(bridge.capabilities().accountBinding.observed, false)
  assert.equal(bridge.capabilities().correlatedReceipt.observed, false)
  assert.equal(bridge.adminSnapshot().protocol.failure, 'login-account-mismatch')
  assert.equal((await bridge.sendOutgoingText(target, 'unexpected account')).error, 'not-connected')
  assert.deepEqual(actions.map(({ action }) => action), ['get_login_info'])
})

await standardBridge('no-echo', '39999', async (bridge, actions) => {
  assert.ok(await bridge.transportWaitConnected(800))
  assert.equal(mapQqSendResult(await bridge.sendOutgoingText(target, 'missing echo')).outcome, 'unknown')
  assert.equal(actions.length, 4)
})

await standardBridge('disconnect', '39999', async (bridge, actions) => {
  assert.ok(await bridge.transportWaitConnected(800))
  const result = await bridge.sendOutgoingText(target, 'disconnect after writing')
  assert.equal(result.error, 'disconnected')
  assert.equal(mapQqSendResult(result).outcome, 'unknown')
  await delay(20)
  assert.equal(actions.length, 4)
  assert.equal(bridge.accessAccount(), '')
})

const untrustedInbound = { post_type: 'message', message_type: 'private', user_id: 10001, message_id: 90, raw_message: 'untrusted' }
const waylay = createQqProvider({ id: 'waylay', expectedAccountId: '39999', wsUrl: 'ws://127.0.0.1/', token: 'fixture' })
const waylayVersion = { app_name: 'waylay', app_version: '0.5.1', psyche_source_id_version: 2 }
assert.equal(waylay.readMessageId(untrustedInbound), null)
assert.equal(waylay.readMessageId({ ...untrustedInbound, psyche_source_id: '3278443218410163727' }), '3278443218410163727')
assert.equal(waylay.readMessageId({ ...untrustedInbound, message_id: 1, psyche_source_id: '3278443218410163728' }), '3278443218410163728')
assert.equal(waylay.readQuotedMessageId({ id: '90' }), null)
assert.equal(waylay.readQuotedMessageId({ id: '90', psyche_source_id: '3278443218410163727' }), '3278443218410163727')

await standardBridge('accepted', '39999', async (bridge, actions) => {
  assert.equal(await bridge.transportWaitConnected(230), false)
  assert.equal(bridge.adminSnapshot().protocol.failure, 'source-identity-unavailable')
  assert.deepEqual(actions.map(({ action }) => action), ['get_login_info', 'get_version_info'])
}, { profile: 'waylay', versionInfo: { app_name: 'waylay', app_version: '0.5.1' } })

await standardBridge('accepted', '39999', async (bridge, actions) => {
  assert.equal(await bridge.transportWaitConnected(230), false)
  assert.equal(bridge.adminSnapshot().protocol.failure, 'source-identity-unavailable')
  assert.deepEqual(actions.map(({ action }) => action), ['get_login_info', 'get_version_info'])
}, { versionInfo: { app_name: 'ArkLink', app_version: '0.12.0' } })

await standardBridge('accepted', '39999', async (bridge, actions) => {
  assert.ok(await bridge.transportWaitConnected(800))
  const result = await bridge.sendOutgoingText(target, 'in flight at logout')
  assert.equal(mapQqSendResult(result).outcome, 'unknown')
  assert.equal(bridge.accessAccount(), '')
  const { protocol } = bridge.adminSnapshot()
  assert.equal(protocol.failure, 'account-offline')
  assert.equal(protocol.capabilities.accountBinding.observed, false)
  assert.equal(protocol.capabilities.privateSend.effective, 'unavailable')
  assert.equal(protocol.capabilities.privateSend.observed, false)
  assert.equal((await bridge.sendOutgoingText(target, 'after logout')).error, 'not-connected')
  assert.equal(actions.filter(row => row.action === 'send_private_msg').length, 1)
}, { handleAction(action, send) {
  send({post_type:'notice', notice_type:'bot_status', sub_type:'offline', self_id:'39999'})
  send({status:'ok', retcode:0, echo:action.echo, data:{message_id:'late'}})
  return true
} })

await standardBridge('offline', '39999', async (bridge, actions) => {
  assert.equal(await bridge.transportWaitConnected(230), false)
  assert.equal(bridge.adminSnapshot().protocol.failure, 'account-offline')
  assert.equal((await bridge.sendOutgoingText(target, 'offline')).error, 'not-connected')
  assert.deepEqual(actions.map(({ action }) => action), ['get_login_info', 'get_version_info', 'get_status'])
})

await standardBridge('accepted', '39999', async (bridge, actions) => {
  assert.equal(await bridge.transportWaitConnected(230), false)
  assert.equal(bridge.adminSnapshot().protocol.failure, 'login-account-mismatch')
  assert.equal((await bridge.sendOutgoingText(target, 'mismatched event')).error, 'not-connected')
  assert.deepEqual(actions.map(({ action }) => action), ['get_login_info', 'get_version_info', 'get_status'])
}, { afterStatus: [{ ...untrustedInbound, self_id: '89999' }] })

await standardBridge('wrong-account-ack', '39999', async (bridge) => {
  assert.ok(await bridge.transportWaitConnected(800))
  assert.equal(mapQqSendResult(await bridge.sendOutgoingText(target, 'stale account receipt')).outcome, 'unknown')
  assert.equal(bridge.accessAccount(), '')
})

await standardBridge('accepted', '39999', async (bridge, actions) => {
  assert.ok(await bridge.transportWaitConnected(800))
  const data = buildQqAdminPayload({ enabled: true, snapshot: bridge.adminSnapshot(), logs: [] })
  assert.equal(data.protocol.profile, 'waylay')
  assert.equal(data.protocol.backend.version, '0.5.1')
  assert.equal(data.protocol.capabilities.text.effective, 'available')
  assert.equal(data.protocol.capabilities.text.verification, 'not-verified')
  assert.equal(data.protocol.capabilities.inboundQuote.declared, 'supported')
  assert.equal(data.protocol.capabilities.inboundQuote.observed, false)
  assert.equal(data.protocol.capabilities.replyQuote.effective, 'unknown')
  assert.equal(data.protocol.capabilities.voice.reason, 'unsupported')
  assert.equal(data.protocol.capabilities.groupIntake.reason, 'group-account-migration')
  assert.equal(data.counts.received, 0)
  const sent = await bridge.sendOutgoingText(target, 'one provider path')
  assert.equal(sent.ok, true)
  assert.equal(sent.messageId, undefined)
  assert.equal(bridge.capabilities().text.observed, true)
  assert.deepEqual(actions.map(({ action }) => action), ['get_login_info', 'get_version_info', 'get_status', 'send_private_msg'])
}, { profile: 'waylay', versionInfo: waylayVersion, afterStatus: [untrustedInbound, { ...untrustedInbound, self_id: '39999' }] })

for (const account of [undefined, '59999']) {
  await standardBridge('accepted', '39999', async (bridge, actions) => {
    assert.ok(await bridge.transportWaitConnected(800))
    const sent = await bridge.sendOutgoingText(target, 'mixed event connection')
    assert.equal(sent.error, 'protocol-result-unknown')
    assert.equal(mapQqSendResult(sent).outcome, 'unknown')
    assert.equal(actions.length, 1)
    assert.equal(bridge.capabilities().privateSend.observed, false)
  }, { profile:'snowluma', verifiedAcks:true, handleAction(action, send) {
    send({post_type:'message', message_type:'private', self_id:account, user_id:'10001'})
    send({status:'ok', retcode:0, data:{message_id:'late'}})
    return true
  } })
}

await standardBridge('accepted', '39999', async bridge => {
  assert.ok(await bridge.transportWaitConnected(800))
  assert.equal(bridge.capabilities().correlatedReceipt.observed, false)
  assert.equal(bridge.adminSnapshot().protocol.receiptMode, 'echo-required')
  const result = await bridge.sendOutgoingText(target, 'echo on isolated connection')
  assert.equal(result.ok, true)
  assert.equal(Object.hasOwn(result, 'echoMatched'), false)
  const capability = bridge.adminSnapshot().protocol.capabilities.correlatedReceipt
  assert.equal(capability.observation.evidence, 'send-ack')
  assert.equal(capability.effective, 'available')
  assert.equal(capability.verification, 'not-verified')
}, { profile: 'snowluma' })

await standardBridge('no-echo', '39999', async bridge => {
  assert.ok(await bridge.transportWaitConnected(800))
  assert.equal(bridge.adminSnapshot().protocol.receiptMode, 'legacy-single')
  assert.ok((await bridge.sendOutgoingText(target, 'single request')).ok)
  assert.equal(bridge.adminSnapshot().protocol.pendingSends, 0)
}, {profile:'snowluma', singleConnection:true, verifiedAcks:true})

await standardBridge('duplicate-no-echo', '39999', async (bridge, actions, connections) => {
  assert.ok(await bridge.transportWaitConnected(800))
  const payload = buildQqAdminPayload({ enabled: true, snapshot: bridge.adminSnapshot(), logs: [] })
  assert.equal(payload.protocol.profile, 'snowluma-compat')
  assert.equal(payload.protocol.receiptMode, 'legacy-isolated')
  const sends = await Promise.all([bridge.sendOutgoingText(target, 'one'), bridge.sendOutgoingText(target, 'two')])
  assert.deepEqual(sends.map(({ messageId }) => messageId).sort(), ['wire-1', 'wire-2'])
  assert.deepEqual(actions.map(({ action }) => action), ['send_private_msg', 'send_private_msg'])
  assert.equal(bridge.capabilities().correlatedReceipt.observed, false)
  assert.equal(new Set(connections).size, 2, '每个无 echo 请求拥有自己的物理连接')
  assert.ok(connections.every((connection) => connection !== 1), '主接收连接不消费无 echo 回执')
}, { profile: 'snowluma', verifiedAcks: true })

await standardBridge('no-echo', '39999', async (bridge, actions) => {
  assert.ok(await bridge.transportWaitConnected(800))
  assert.equal(mapQqSendResult(await bridge.sendOutgoingText(target, 'unverified receipt scope')).outcome, 'unknown')
  assert.equal(actions.length, 1)
}, { profile: 'snowluma' })

console.log('[qq-onebot11-development] loopback protocol checks passed')

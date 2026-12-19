import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QqProviderSwitch, createQqProvider } from 'dsh-psyche-qq'
import { QqBridge } from '../dist/lib/qq-bridge.js'
import { oneBotFixture } from './helpers/proactive-onebot.mjs'

const dir = mkdtempSync(join(tmpdir(), 'psyche-provider-switch-'))
const server = await oneBotFixture('accepted', '39999', { standard: true })
const fallback = { provider: 'snowluma', wsUrl: 'ws://127.0.0.1:1/', token: '', account: '30001' }
const file = join(dir, 'qq-provider.json')
const service = new QqProviderSwitch(file, fallback, () => '')
const order = []
const wire = new Set()
let active = null

const lifecycle = {
  async stop() {
    order.push('stop')
    await active?.stop()
    active = null
  },
  async connect() {
    order.push('connect')
    assert.equal(service.trafficAllowed, false)
    const { choice, attempt } = service.activation()
    assert.ok(attempt)
    const bridge = new QqBridge({ enabled: true, connectionProvider: choice.provider, wsUrl: choice.wsUrl,
      accessToken: choice.token, expectedAccountId: choice.account, allowFrom: { owner: '10001', extra: [] },
      singleConnection: true, provider: 'fixture', model: 'fixture', receiveMessages: false }, {
      host: { on() { return () => {} } },
      adapter: { announce() { assert.fail('Provisional connection cannot announce') }, forget() {}, size() { return 0 } },
      logger: { info() {}, warn() {}, error() {} },
      trafficAllowed: () => service.trafficAllowed,
      onAccountReady(account) {
        order.push('verified')
        assert.equal(bridge.accessAccount(), '')
        assert.equal(service.verified(attempt, account), true)
      },
    })
    active = bridge
    wire.add(bridge)
    bridge.start()
    assert.equal(bridge.transportStatus(), 'disconnected')
  },
  failure: () => active?.adminSnapshot().protocol.failure ?? null,
}

try {
  const config = join(dir, 'config')
  mkdirSync(config)
  const snow = (account, wsUrl = '') => createQqProvider({
    id: 'snowluma', snowlumaHome: dir, wsUrl, token: '', expectedAccountId: account,
  }).resolveEndpoint()
  for (const [account, port] of [['30001', 3001], ['39999', 3002]]) {
    writeFileSync(join(config, 'onebot_' + account + '.json'), JSON.stringify({
      networks: { wsServers: [{ port, accessToken: 'local-' + port }] },
    }))
  }
  assert.equal(snow('39999').token, 'local-3002')
  assert.equal(snow('39999', 'ws://127.0.0.1:3002/').token, 'local-3002')
  assert.equal(snow('39999', 'ws://127.0.0.1:3001/').token, '')
  assert.equal(snow('39999', 'ws://127.0.0.1:3002/other').token, '')
  assert.equal(snow('50000'), null)
  assert.equal(snow(''), null)
  assert.equal(snow('', 'ws://127.0.0.1:3002').token, 'local-3002')
  const draft = new QqProviderSwitch(join(dir, 'draft.json'), fallback, () => dir)
  draft.save({ ...fallback, revision: 0, token: 'fixture-token' })
  for (const bad of [{ account: '9'.repeat(21) }, { account: 30001 }, { wsUrl: 'w'.repeat(2049) },
    { token: 'x'.repeat(4097) }, { token: null }, { token: 'x', clearToken: true }, { clearToken: 'true' }]) {
    assert.throws(() => draft.save({ ...fallback, revision: 1, ...bad }), /QQ_PROVIDER_/)
    assert.equal(draft.view().revision, 1)
  }
  draft.save({ ...fallback, revision: 1 })
  assert.equal(draft.view().saved.tokenConfigured, true)
  draft.save({ ...fallback, revision: 2, clearToken: true })
  assert.equal(draft.view().saved.tokenConfigured, false)
  assert.doesNotMatch(JSON.stringify(draft.view()), /fixture-token/)
  const candidate = { provider: 'onebot11', wsUrl: server.wsUrl, account: '39999', token: server.token }
  service.save({ ...candidate, revision: service.view().revision })
  assert.equal(service.view().effective.provider, 'snowluma')
  assert.equal(service.view().pending.provider, 'onebot11')
  const switching = service.apply(service.view().revision, true, lifecycle, 800)
  assert.equal(service.view().effective.provider, 'snowluma')
  assert.equal(service.trafficAllowed, false)
  await switching
  assert.deepEqual(order, ['stop', 'connect', 'verified'])
  assert.equal(active.accessAccount(), '39999')
  assert.equal(service.view().pending, null)
  assert.equal(service.view().effective.provider, 'onebot11')
  assert.doesNotMatch(JSON.stringify(service.view()), /fixture-token/)

  service.save({ ...candidate, provider: 'napcat', account: '80001', revision: service.view().revision })
  await assert.rejects(service.apply(service.view().revision, true, lifecycle, 200), /login-account-mismatch/)
  assert.equal(active, null)
  assert.equal(service.trafficAllowed, false)
  const restarted = new QqProviderSwitch(file, fallback, () => '')
  assert.equal(restarted.canConnect, false)
  assert.equal(restarted.view().effective.provider, 'onebot11')
  assert.equal(restarted.view().saved.provider, 'napcat')
  assert.ok(server.actions.every((item) => !item.action.startsWith('send_')))

  let staleAttempt
  await assert.rejects(service.apply(service.view().revision, false, {
    ...lifecycle,
    connect: () => {
      staleAttempt = service.activation().attempt
      return new Promise(() => {})
    },
  }, 20), /verification-timeout/)
  assert.equal(service.verified(staleAttempt, '39999'), false)
  assert.equal(service.trafficAllowed, false)

  const owner = new AbortController()
  const reachedProbe = Promise.withResolvers()
  const pending = service.apply(service.view().revision, false, {
    ...lifecycle,
    signal: owner.signal,
    async connect() { reachedProbe.resolve(service.activation().attempt) },
  }, 800)
  const rejected = assert.rejects(pending, /QQ_PROVIDER_AUTHORIZATION_EXPIRED/u)
  const revokedAttempt = await reachedProbe.promise
  owner.abort()
  assert.equal(service.verified(revokedAttempt, '39999'), false)
  await rejected
  assert.equal(service.view().effective.provider, 'onebot11')
  assert.equal(service.trafficAllowed, false)

  await service.apply(service.view().revision, false, lifecycle, 800)
  assert.equal(service.trafficAllowed, true)
  assert.equal(active.accessAccount(), '39999')
  assert.equal(service.view().effective.provider, 'onebot11')
  assert.equal(service.view().pending.provider, 'napcat')
  service.pause()
  assert.equal(active.accessAccount(), '')
  for (const [reason, expected] of [
    ['failure', /connect-failed/], ['timeout', /verification-timeout/],
    ['revoked', /QQ_PROVIDER_AUTHORIZATION_EXPIRED/], ['expired', /QQ_PROVIDER_AUTHORIZATION_EXPIRED/],
    ['stale', /QQ_PROVIDER_ACCOUNT_CHANGED/], ['cancelled', /switch-cancelled/],
    ['success', null],
  ]) {
    const gate = Promise.withResolvers()
    const observed = Promise.withResolvers()
    const cleanup = Promise.withResolvers()
    const drained = Promise.withResolvers()
    const abort = new AbortController()
    let authorized = true
    let current = true
    let resumed = 0
    let stops = 0
    const switching = service.apply(service.view().revision, true, {
      signal: abort.signal,
      isCurrent: () => authorized,
      failure: () => null,
      async stop() {
        if (++stops === 2) {
          cleanup.resolve()
          await drained.promise
        }
      },
      async connect() {
        const { attempt } = service.activation()
        assert.equal(service.verified(attempt, '80001', {
          current: () => current,
          resume() {
            assert.equal(service.trafficAllowed, true)
            resumed++
          },
        }), true)
        observed.resolve(attempt)
        await gate.promise
      },
    }, reason === 'timeout' ? 30 : 1000)
    const result = expected ? assert.rejects(switching, expected) : switching
    const attempt = await observed.promise
    assert.equal(service.trafficAllowed, false, reason)
    assert.equal(new QqProviderSwitch(file, fallback, () => '').canConnect, false)
    assert.equal(service.view().effective.provider, 'onebot11')
    assert.equal(resumed, 0)
    if (reason === 'failure') gate.reject(new Error('connect-failed'))
    if (reason === 'revoked') abort.abort()
    if (reason === 'expired') authorized = false
    if (reason === 'stale') current = false
    if (reason === 'cancelled') service.cancel()
    if (['expired', 'stale', 'success'].includes(reason)) gate.resolve()
    if (expected) {
      await cleanup.promise
      assert.equal(service.canConnect, false)
      assert.equal(service.view().phase, 'stopping')
      assert.equal(service.verified(attempt, '80001'), false)
      await assert.rejects(service.apply(service.view().revision, false, lifecycle), /SWITCH_BUSY/)
      drained.resolve()
    }
    await result
    gate.resolve()
    assert.equal(service.verified(attempt, '80001'), false)
    assert.equal(resumed, expected ? 0 : 1)
    const fresh = new QqProviderSwitch(file, fallback, () => '')
    assert.equal(fresh.canConnect, !expected)
    assert.equal(fresh.view().effective.provider, expected ? 'onebot11' : 'napcat')
  }
  console.log('[qq-provider-switch-development] loopback, provisional login, revocation, late completion, drain and restart passed')
} finally {
  for (const bridge of wire) await bridge.stop()
  await server.close()
  rmSync(dir, { recursive: true, force: true })
}

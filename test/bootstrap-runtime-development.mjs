import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { participant as skillParticipant } from '../packages/sdk/examples/skill.mjs'
import { apply, Config } from '../dist/index.js'
import { Core, createArchive, openDatabase, reconcileIntentions, SCHEMA_VERSION,
  InjectionManifestStore, recordExternalSource, requestExternalSourceDeletion, claimErase, eraseSourceContent,
  completeErase, eraseProofDigest, eraseStatusOf, ensureProject, bindSession, unbindSession, saveCheckpoint,
  appendDecisionItems, createDecision, finalizeDecision } from 'dsh-psyche-core'
import { OWNER_HTTP_POLICIES, OwnerHttpAuthority } from '../dist/lib/owner-http.js'
import { createOwnerHttpClient, ownerRequestProof } from '../tools/lib/owner-http-client.mjs'

const dir = mkdtempSync(join(tmpdir(), 'psyche-bootstrap-'))
const profiles = []
const quiet = { info() {}, warn() {}, debug() {}, error() {} }
const headers = { host: '127.0.0.1:42170', origin: 'http://127.0.0.1:42170', 'content-type': 'application/json' }
const identity = '我会在长期相处中保持透明、审慎和独立思考。'.repeat(14)
const ownerKeys = generateKeyPairSync('ed25519')
process.env.PSYCHE_ECOSYSTEM_OWNER_PUBLIC_KEY = ownerKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
const registrations = new Map()
const originalRegister = OwnerHttpAuthority.prototype.register
OwnerHttpAuthority.prototype.register = function (route) {
  const dispose = originalRegister.call(this, route)
  const paths = registrations.get(this) ?? new Set()
  registrations.set(this, paths)
  paths.add(route.path)
  return () => { paths.delete(route.path); dispose() }
}

function start(dataDir, options = {}) {
  const notices = []
  const bound = new Set()
  const hooks = new Map()
  const routes = new Map()
  const services = new Map()
  const rootCleanup = []
  let runtimeMounts = 0
  let injectTools
  const registered = new Set()
  const webServer = { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }
  const scope = (cleanup, root = false) => ({
    logger: { ...quiet, warn: text => notices.push(text), error: text => notices.push(text),
      debug(text) {
        const binding = /runtime binding: session=(\S+)/u.exec(text)
        if (binding) bound.add(binding[1])
      },
    },
    tools: { register(tool) {
      if (options.failTool && registered.size === 1) throw new Error('private-path-marker')
      registered.add(tool)
      return () => registered.delete(tool)
    } },
    get: (name) => services.get(name),
    provide(name, value) {
      services.set(name, value)
      cleanup.unshift(() => services.delete(name))
    },
    inject(names, callback) {
      if (names[0] === 'webServer') callback({ ...this, webServer })
      if (names[0] === 'agents' && options.agents) callback({ ...this, agents: options.agents })
      if (names[0] === 'llm' && options.llm) callback({ ...this, llm: options.llm })
    },
    on(name, listener) {
      const previous = hooks.get(name)
      if (previous && (name === 'agent/created' || name === 'agent/disposed')) {
        hooks.set(name, payload => { previous(payload); listener(payload) })
      } else hooks.set(name, listener)
      return () => hooks.delete(name)
    },
    effect(effect, label) {
      if (root || label === 'dsh-psyche.runtime-bindings()' || label === 'dsh-psyche.injection()' ||
          label === 'dsh-psyche.tools()' || label === 'dsh-psyche.final-check()' || label?.startsWith('dsh-psyche.route(') ||
          label === 'dsh-psyche.capture()' || label === 'dsh-psyche.lifecycle()' || label === 'dsh-psyche.web-schedule-logout()') {
        const dispose = effect()
        if (typeof dispose === 'function') cleanup.unshift(dispose)
      }
    },
    plugin(plugin) {
      const childCleanup = []
      if (plugin.name === 'psyche-runtime') {
        runtimeMounts++
        injectTools = () => plugin.apply(scope(childCleanup))
        if (!options.delayTools) injectTools()
      }
      return { async dispose() { for (const stop of childCleanup) await stop() } }
    },
  })
  apply(scope(rootCleanup, true), Config({ dataDir, ownerPublicKey: options.publicKey,
    ...(options.resumeWebSchedules ? { activity: { resumeWebSchedules: true } } : {}) }))
  const dispatch = async (target, method, body, extraHeaders = {}) => {
    const route = routes.get('/api/psyche')
    assert.ok(route, target)
    assert.equal(route.auth, 'required')
    assert.ok(target === route.path || target.startsWith(route.path + '/'))
    const responseHeaders = new Map()
    const response = { statusCode: 200, headers: responseHeaders,
      setHeader(name, value) { responseHeaders.set(name.toLowerCase(), value) },
      end(value) { this.body = responseHeaders.get('content-type')?.startsWith('application/json') ? JSON.parse(value) : value } }
    await route.handler({ method, url: target, ...(method === 'POST' ? { body } : {}),
      headers: { ...headers, ...extraHeaders } }, response)
    return { ...response, status: response.statusCode }
  }
  const client = createOwnerHttpClient(options.privateKey ?? ownerKeys.privateKey, dispatch)
  return {
    get mounts() { return runtimeMounts }, routes, services, registered, injectTools: () => injectTools(),
    dispatch, client, notices, hooks, bound,
    async call(path, body, token) {
      const scope = /^\/(init|restore)(?:\/|$)/u.test(path) ? 'bootstrap' : 'owner'
      const method = body === undefined ? 'GET' : 'POST'
      return client.call(`/api/psyche${path}`, { method, body: body ?? null, scope, token: token ?? await client.session(scope) })
    },
    async close() { for (const stop of rootCleanup.splice(0)) await stop() },
  }
}

try {
  const dataDir = join(dir, 'first-run')
  const guards = new WeakMap()
  const llm = {}
  const agents = new Map()
  const profile = start(dataDir, { llm, agents })
  profiles.push(profile)
  const publicStatus = await profile.dispatch('/api/psyche/status', 'GET')
  assert.deepEqual(Object.keys(publicStatus.body).sort(), ['enabled', 'ok', 'ready'])
  const anonymous = await profile.dispatch('/api/psyche/qq/admin/session', 'POST', {}, { 'x-psyche-admin-session': '1' })
  assert.equal(anonymous.status, 403)
  assert.equal('token' in anonymous.body, false)
  const initial = await profile.call('/panel')
  assert.equal(initial.body.bootstrap.reason, 'setup')
  assert.equal(profile.mounts, 0)
  assert.equal(profile.routes.has('/api/psyche/prefs'), false)
  assert.equal(profile.routes.has('/api/psyche/ecosystem'), false)
  assert.equal(profile.services.has('psycheEcosystem'), false)
  assert.equal(existsSync(join(dataDir, 'memory.sqlite3')), false)
  assert.equal((await profile.dispatch('/api/psyche/init/custom', 'POST', { identity })).statusCode, 403)
  const token = await profile.client.session('bootstrap')
  assert.equal((await profile.call('/panel', undefined, token)).statusCode, 403)
  assert.equal((await profile.call('/init/custom', { identity, name: '开发样例' }, token)).statusCode, 200)
  for (let retries = 0; retries < 50 && (await profile.call('/panel')).body.bootstrap.ready !== true; retries++) await delay(30)
  assert.equal((await profile.call('/panel')).body.bootstrap.ready, true)
  const doctor = (await profile.call('/host-doctor', {})).body
  assert.equal(doctor.databaseSchema, SCHEMA_VERSION)
  assert.equal(doctor.memoryTransport.mode, 'local-only')
  assert.equal((await profile.call('/panel')).body.memoryTransport, 'local-only')
  assert.equal(doctor.memoryTransport.protocol, null)
  assert.deepEqual(doctor.build, initial.body.bootstrap.build)
  assert.match(doctor.build.entrySha256, /^[a-f0-9]{64}$/)
  assert.ok(Number.isFinite(Date.parse(doctor.startedAt)))
  const guard = profile.hooks.get('llm/stream')
  const quote = '<memory-context request-id="quoted">字面文本</memory-context>'
  const messages = Object.freeze([['user','user'],['assistant','model'],['tool','tool']].map(([role,kind]) =>
    Object.freeze({ role, id:'msg_psyche_recall_' + kind, source:{kind}, content:[{type:'text',text:quote + ' <memory-context'}] })))
  let calls = 0
  function run(input) {
    return guard({sessionId:'ordinary',messages:input}, () => {
      calls++
      return (async function* () { yield input })()
    })
  }
  const relays = [
    {kind:'agent-message', form:'relay', senderSessionId:'fixture-sender'},
    {kind:'subagent-settled', form:'notice', senderSessionId:'fixture-sender'},
  ].map(source => Object.freeze({role:'user', source, content:[
    {type:'text', text:'代码示例'}, {type:'text', text:'<memory-context request-id="example">'},
  ]}))
  const history = Object.freeze([...messages, ...relays])
  const ordinary = run(history)
  assert.equal(calls, 0)
  assert.equal((await ordinary.next()).value, history)
  await ordinary.return()
  assert.equal(calls, 1)
  const stale = {role:'user', id:'msg_psyche_stale', source:{kind:'psyche-memory', psyche:{injection:'memory-context'}},
    content:[{type:'text',text:quote}]}
  for (const value of [stale, {...stale, content:'truncated'}, {...stale, id:'msg_psyche_recall_stale'}]) {
    await assert.rejects(run(Object.freeze([...messages, value])).next(), {code:'E_FINAL_CHECK'})
  }
  assert.equal(calls, 1)
  assert.equal(profile.notices.filter(row => row.includes('frozen-stale-memory')).length, 1)
  for (const id of ['msg_psyche_reinserted', 'msg_psyche_recall_old']) {
    const replay = {id, role:'user', source:{kind:'user'}, content:[
      {type:'text',text:'<memory-context request-id="old">【记忆】- [art@1] PRIVATE</memory-context>'},
    ]}
    await assert.rejects(run(Object.freeze([...history, replay])).next(), {code:'E_FINAL_CHECK'})
  }
  for (const relay of relays) {
    const invalid = [
      {...relay, role:'assistant'},
      {...relay, source:{...relay.source, senderSessionId:''}},
      {...relay, source:{...relay.source, form:'other'}},
      {...relay, source:{...relay.source, psyche:{injection:'memory-context'}}},
      {...relay, source:{kind:'runtime-context'}},
      {...relay, content:quote},
      {...relay, content:'<memory-context request-id="old">\n【记忆】\n- [art@1] PRIVATE'},
      {...relay, id:'msg_psyche_old'},
      {...relay, content:'<memory-context request-id="old" block-type="memory-context">'},
    ]
    for (const value of invalid) {
      await assert.rejects(run(Object.freeze([...history, value])).next(), {code:'E_FINAL_CHECK'})
    }
  }
  assert.equal(calls, 1)
  assert.ok(profile.notices.every(row => !row.includes(quote) && !row.includes('PRIVATE')))
  const cleaned = [...messages, stale]
  assert.deepEqual((await run(cleaned).next()).value, messages)
  assert.equal(calls, 2)
  const assembly = (await profile.call('/ops')).body.logs.filter(row => row.scope === '记忆组装')
  assert.ok(assembly.some(row => row.message.startsWith('需重建请求')))
  assert.ok(assembly.some(row => row.message.startsWith('无法安全组装')))
  assert.ok(assembly.at(-1).message.startsWith('安全降级'))
  assert.ok(assembly.every(row => !row.message.includes(quote)))
  assert.ok((await profile.call('/ops')).body.logs.some(row =>
    row.scope === '记忆复核' && row.level === 'error' && row.message.includes('阻止发送')))
  assert.equal(profile.mounts, 1)
  const policyPaths = OWNER_HTTP_POLICIES.map(item => item.path).sort()
  assert.deepEqual([...registrations.values()].map(paths => [...paths].sort()), [policyPaths])
  assert.deepEqual([...profile.routes.keys()].filter(path => path.startsWith('/api/psyche')), ['/api/psyche'])
  const chart = await profile.dispatch('/api/psyche/assets/echarts.js', 'GET')
  assert.equal(chart.status, 200)
  assert.equal(chart.headers.get('content-type'), 'application/javascript; charset=utf-8')
  assert.equal(chart.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(chart.body, readFileSync(new URL('../assets/echarts.min.js', import.meta.url), 'utf8'))
  assert.equal((await profile.dispatch('/api/psyche/assets/echarts.js', 'POST', {})).status, 403)
  assert.equal((await profile.dispatch('/api/psyche/assets/unknown.js', 'GET')).status, 403)
  assert.equal(profile.routes.has('/psyche/echarts.js'), false)
  assert.equal((await profile.call('/qq')).statusCode, 200)
  const qqQuota = await profile.call('/qq/admin/quota')
  assert.equal(qqQuota.statusCode, 200)
  const savedQuota = await profile.call('/qq/admin/quota', { revision: qqQuota.body.revision, defaults: { maxPerMinute: 3 } })
  assert.equal(savedQuota.statusCode, 200)
  assert.equal((await profile.call('/qq/admin/quota')).body.defaults.maxPerMinute.value, 3)
  const usage = await profile.call('/usage?category=desktop')
  assert.equal(usage.statusCode, 200)
  assert.equal(usage.body.ledger.categories.length, 5)
  assert.equal(usage.body.ledger.retention.possiblyIncomplete, false)
  assert.equal(usage.body.ledger.retention.limit, 5000)
  assert.equal((await profile.call('/prefs', { sea: true })).statusCode, 200)
  for (let retries = 0; retries < 50 && !profile.services.has('psycheEcosystem'); retries++) await delay(30)
  assert.deepEqual(Object.keys(profile.services.get('psycheEcosystem')), ['register'])
  for (const { authority, path, methods } of OWNER_HTTP_POLICIES) {
    if (authority === 'public' || authority === 'public-asset') continue
    for (const method of methods) {
      const denied = await profile.dispatch(path, method, {})
      assert.equal(denied.statusCode, 403, `${method} ${path}`)
      assert.deepEqual(Object.keys(denied.body).sort(), ['error', 'ok'])
    }
  }
  const ecosystem = await profile.call('/ecosystem', { action: 'list' })
  assert.equal(ecosystem.statusCode, 200)
  assert.ok(ecosystem.body.participants.some(row => row.component === 'roxla.psyche-web' && row.status === 'discovered'))
  const diaryRequest = { action: 'diary-review', date: '2026-12-03', period: 'week' }
  for (const request of [{ action: 'persona-brief' }, { action: 'decision-trace', range: 7 }]) {
    assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', request)).status, 403)
  }
  const registration = profile.services.get('psycheEcosystem').register(skillParticipant())
  const activeSkill = await profile.call('/ecosystem', { action: 'authorize', id: registration.registrationId, revision: 1 })
  const participant = activeSkill.body.participants.find(row => row.id === registration.registrationId)
  assert.equal(participant.skill.sample, '梨,苹果,梨')
  const skillCommand = { action: 'skill', id: participant.id, instanceId: participant.instanceId, revision: participant.revision }
  assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', { ...skillCommand, operation: 'test' })).status, 403)
  const skill = (operation, review, input) => profile.call('/ecosystem', { ...skillCommand, operation,
    ...(review && { eventId: review.eventId, declarationHash: review.declarationHash }), ...(input && { input }) })
  const candidate = (await skill('status')).body.review
  assert.equal(candidate.state, 'candidate')
  assert.equal((await skill('approve', candidate)).status, 400)
  const tested = (await skill('test', candidate, 'ignored')).body.review
  assert.equal(tested.output, '梨、苹果')
  assert.equal((await skill('run', tested, '苹果,苹果')).status, 400)
  const approved = (await skill('approve', tested)).body.review
  const returned = (await skill('run', approved, '苹果,苹果')).body.review
  assert.equal(returned.output, '苹果')
  assert.equal((await skill('run', approved, '苹果,苹果')).status, 409)
  const revoked = (await skill('revoke', returned)).body.review
  assert.equal((await skill('run', revoked, '苹果,苹果')).status, 400)
  assert.equal(JSON.stringify(revoked).includes('苹果'), false)
  await registration.dispose()
  const personaExport = (await profile.call('/ecosystem', { action: 'persona-brief' })).body.artifact
  assert.equal(personaExport.filename, 'persona-brief.md')
  assert.ok(personaExport.content.includes(identity) && !personaExport.content.includes(dataDir))
  const decisions = (await profile.call('/ecosystem', { action: 'decision-trace', range: 7 })).body.artifact
  assert.deepEqual(decisions, { filename: 'decision-trace.jsonl', next: null, content: '' })
  assert.equal((await profile.call('/ecosystem', { action: 'decision-trace', range: 0 })).status, 400)
  assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', diaryRequest)).status, 403)
  const diary = await profile.call('/ecosystem', diaryRequest)
  assert.equal(diary.status, 200)
  assert.deepEqual(diary.body.review, { period: 'week', selected: '2026-12-03', start: '2026-11-30',
    end: '2026-12-06', timezone: 'Asia/Shanghai', days: [] })
  assert.equal((await profile.call('/ecosystem', { ...diaryRequest, action: 'diary-save' })).status, 400)
  const emptyDiary = await profile.call('/ecosystem', { ...diaryRequest, action: 'diary-save', period: 'day' })
  assert.equal(emptyDiary.body.skipped, 'no-content')
  const exportDay = { ...diaryRequest, action: 'diary-export', period: 'day' }
  assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', exportDay)).status, 403)
  assert.deepEqual((await profile.call('/ecosystem', exportDay)).body.artifact, { filename: 'daily-journal.md', content: '' })
  assert.equal((await profile.call('/ecosystem', { ...exportDay, period: 'week' })).status, 400)
  const traceRequest = { action: 'activity-trace', range: 7 }
  assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', traceRequest)).status, 403)
  const trace = await profile.call('/ecosystem', traceRequest)
  assert.equal(trace.status, 200)
  assert.deepEqual(trace.body.trace.items, [])
  assert.equal(trace.body.trace.activity.active, false)
  const feedback = { action: 'activity-feedback', activityId: '12345678-1234-1234-1234-123456789abc', revision: 0, rating: 'helpful' }
  assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', feedback)).status, 403)
  assert.equal((await profile.call('/ecosystem', feedback)).body.error, 'ECOSYSTEM_ACTIVITY_UNAVAILABLE')
  const policyRequest = { action: 'activity-reading-policy', intentionId: 'int:missing', provider: 'roxla.psyche-web',
    revision: 0, preferredMode: 'scheduled', reviewHash: 'invalid' }
  assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', policyRequest)).status, 403)
  assert.equal((await profile.call('/ecosystem', policyRequest)).body.error, 'ECOSYSTEM_ACTIVITY_POLICY_EVIDENCE')
  const web = ecosystem.body.participants.find(row => row.component === 'roxla.psyche-web')
  const activated = await profile.call('/ecosystem', { action: 'authorize', id: web.id, revision: web.revision })
  const activeWeb = activated.body.participants.find(row => row.id === web.id)
  const scheduleDb = (await openDatabase({ file: join(dataDir, 'memory.sqlite3') })).db
  const intentionId = 'int:schedule-development'
  try {
    const now = new Date()
    const store = new Core({ db: scheduleDb, config: {}, dataDir })
    const memorySourceIds = []
    for (const sessionRef of ['history-onboarding-a', 'history-onboarding-b']) {
      const memorySource = await store.capture({ origin: 'user', platform: 'desktop', channel: 'desktop', sessionRef,
        text: '历史入口定向检查' })
      memorySourceIds.push(memorySource.sourceId)
    }
    const occurred = '2025-01-02T08:00:00.000Z'
    const historical = await store.remember({ kind: 'fact', statement: '历史入口定向检查', at: occurred,
      disclosure: 'public', sourceIds: memorySourceIds })
    const ids = new Set()
    scheduleDb.transaction(() => {
      for (let i = 0; i < 101; i++) {
        const { decisionId } = createDecision(scheduleDb, { opId: 'page-' + i, kind: 'review',
          createdAt: now.toISOString(), inputHash: 'internal-input' }).record
        ids.add(decisionId)
        appendDecisionItems(scheduleDb, decisionId, [{ refType: 'source', refId: memorySourceIds[0] }])
        finalizeDecision(scheduleDb, decisionId, { status: 'committed', reason: 'private-text',
          resultArtifactId: historical.artifactId, resultRevision: 1 })
      }
    })
    const exportTrace = async before => (await profile.call('/ecosystem', { action: 'decision-trace', range: 1,
      ...(before ? { before } : {}) })).body.artifact
    const firstPage = await exportTrace()
    assert.ok(firstPage.next)
    const lastPage = await exportTrace(firstPage.next)
    assert.equal(lastPage.next, null)
    for (const [page, size] of [[firstPage, 100], [lastPage, 1]]) {
      const receipts = page.content.trim().split('\n').map(line => JSON.parse(line))
      assert.equal(receipts.length, size)
      assert.doesNotMatch(page.content, /private-text|internal-input|历史入口定向检查|src_/)
      for (const receipt of receipts) assert.ok(ids.delete(receipt.decisionId))
    }
    assert.equal(ids.size, 0)
    for (const action of ['expression-list', 'expression-mode', 'expression-decision']) {
      assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', { action, enabled: true })).status, 403)
    }
    const initialPreferences = await profile.call('/ecosystem', { action: 'expression-list' })
    assert.equal(initialPreferences.status, 200)
    assert.equal(initialPreferences.body.enabled, false)
    assert.deepEqual(initialPreferences.body.items, [])
    const lookup = { action: 'memory-priorities', artifactId: historical.artifactId }
    const search = { action: 'search-personal-memories', query: '历史入口' }
    assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', search)).status, 403)
    for (const query of [undefined, ' ', '%'.repeat(81), ['历史入口']]) {
      const malformed = query === undefined ? { action: search.action } : { ...search, query }
      assert.equal((await profile.call('/ecosystem', malformed)).status, 400)
    }
    assert.equal((await profile.call('/ecosystem', { ...search, artifactId: historical.artifactId })).status, 400)
    const results = await profile.call('/ecosystem', search)
    assert.equal(results.status, 200)
    assert.deepEqual(results.body.items, [{ artifactId:historical.artifactId, revision:1, statement:'历史入口定向检查' }])
    const initial = await profile.call('/ecosystem', lookup)
    assert.equal(initial.status, 200)
    assert.equal(initial.body.items.length, 1)
    const confirm = { ...lookup, action: 'set-memory-priority', revision: 1, eventId: 0, category: 'requirement' }
    assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', confirm)).status, 403)
    const marked = await profile.call('/ecosystem', confirm)
    assert.equal(marked.status, 200)
    const selected = marked.body.items[0]
    assert.equal(selected.category, 'requirement')
    assert.ok(selected.eventId > 0)
    assert.equal((await profile.call('/ecosystem', confirm)).status, 409)
    assert.equal((await profile.call('/ecosystem', { action: 'memory-priorities' })).body.items[0].artifactId, historical.artifactId)
    const withdrawn = await profile.call('/ecosystem', { ...confirm, eventId: selected.eventId, category: 'withdraw' })
    assert.equal(withdrawn.body.items[0].category, 'withdraw')
    assert.equal((await profile.call('/ecosystem', { action: 'memory-priorities' })).body.items.length, 0)
    const historyRequest = { action: 'memory-history', artifactId: historical.artifactId, knownAt: new Date().toISOString() }
    assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', historyRequest)).status, 403)
    const history = await profile.call('/ecosystem', historyRequest)
    assert.equal(history.status, 200)
    assert.equal(history.body.item.artifactId, historical.artifactId)
    assert.equal(history.body.item.history.evidence[0].count, 2)
    assert.deepEqual(history.body.item.history.events, [{
      type: 'conversation', at: occurred, recordedAt: history.body.item.history.events[0]?.recordedAt,
    }])
    assert.ok(Date.parse(history.body.item.history.events[0].recordedAt) > Date.parse(occurred))
    const historyBrowse = await profile.call('/ecosystem', { action: 'memory-history', browse: true,
      knownAt: historyRequest.knownAt, limit: 20 })
    assert.equal(historyBrowse.status, 200)
    assert.equal(historyBrowse.body.items.some(item => item.artifactId === historical.artifactId), true)
    assert.equal((await profile.call('/ecosystem', { action: 'memory-history', knownAt: historyRequest.knownAt })).status, 400)
    assert.equal((await profile.call('/ecosystem', { ...historyRequest, browse: true })).status, 400)
    assert.equal((await profile.call('/ecosystem', { ...historyRequest, knownAt: '2000-01-01T00:00:00Z' })).body.item, null)
    assert.equal((await profile.call('/ecosystem', { ...historyRequest, knownAt: 'invalid' })).status, 400)
    const evidence = await store.importWebSource({ url: 'https://example.com/schedule-evidence', title: '开发夹具',
      text: '用于验证延后阅读的有效依据。', fetchedAt: now.toISOString(), publishedAt: null, extraction: 'text/plain', createdBy: 'os:fixture' })
    reconcileIntentions(scheduleDb, { personaId: 'main', now: now.toISOString(), candidates: [{ intentionId,
      attentionId: 'att:schedule-development', kind: 'open-plan', scope: { kind: 'personal' }, title: '读取已选公开内容',
      score: 0.8, evidenceIds: [evidence.sourceId], createdAt: now.toISOString(), expiresAt: new Date(+now + 3600_000).toISOString() }],
    decisions: [{ intentionId, choice: 'internal', reason: 'selected' }] })
  } finally { scheduleDb.close() }
  const queue = { action: 'schedule-web-activity', id: activeWeb.id, revision: activeWeb.revision, instanceId: activeWeb.instanceId,
    intentionId, intentionRevision: 1, goal: '阅读已选网页', url: 'https://example.com/schedule-target', delayMinutes: 1 }
  assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', queue)).status, 403)
  const scheduled = await profile.call('/ecosystem', queue)
  assert.equal(scheduled.status, 202, JSON.stringify(scheduled.body))
  assert.equal(scheduled.body.scheduled.state, 'scheduled')
  const cancel = await profile.call('/ecosystem', { action: 'cancel-web-schedule', scheduleId: scheduled.body.scheduled.id })
  assert.equal(cancel.body.scheduled.state, 'cancelled')
  assert.equal((await profile.call('/ecosystem', { ...queue, repeatCount: 3, overridePolicyId: 'one-time' })).body.error,
    'ECOSYSTEM_ACTIVITY_SERIES_OVERRIDE')
  const recurring = await profile.call('/ecosystem', { ...queue, repeatCount: 3 })
  assert.equal(recurring.status, 202)
  assert.equal(recurring.body.scheduled.repeatCount, 3)
  assert.equal(recurring.body.scheduled.occurrence, 1)
  assert.equal((await profile.call('/ecosystem', { action: 'cancel-web-schedule', scheduleId: recurring.body.scheduled.id })).body.scheduled.state,
    'cancelled')
  assert.equal((await profile.call('/ecosystem', traceRequest)).body.trace.activity.used, 0)
  assert.equal((await profile.call('/ecosystem', { ...queue, persistAfterRestart: true })).body.error,
    'ECOSYSTEM_ACTIVITY_RESUME_UNAVAILABLE')
  const activity = (operation, input) => ({ action: 'activity', protocol: { apiVersion: 'activity.psyche/v1alpha1', kind: 'Activity' },
    operation, input })
  const statusCall = activity('status', null)
  assert.equal((await profile.dispatch('/api/psyche/ecosystem', 'POST', statusCall)).status, 403)
  const activityStatus = (await profile.call('/ecosystem', statusCall)).body.activity
  assert.equal(activityStatus.availability.webReading, true)
  assert.equal(activityStatus.requestId, null)
  assert.ok(activityStatus.unifiedBudget)
  const { action: _legacySchedule, delayMinutes, ...task } = queue
  assert.equal((await profile.call('/ecosystem', activity('schedule', { ...task, delayMinutes, persistAfterRestart: 'true' }))).body.error,
    'ECOSYSTEM_ACTIVITY_INVALID')
  assert.equal((await profile.call('/ecosystem', activity('execute', { ...task, requestId: '12345678-1234-1234-1234-123456789abc',
    url: 'file:///private.txt' }))).body.error, 'ECOSYSTEM_ACTIVITY_INVALID')
  const commandSchedule = await profile.call('/ecosystem', activity('schedule', { ...task, delayMinutes, repeatHours: 1, repeatCount: 2 }))
  assert.equal(commandSchedule.status, 202, JSON.stringify(commandSchedule.body))
  const scheduleId = commandSchedule.body.scheduled.id
  assert.equal((await profile.call('/ecosystem', statusCall)).body.activity.scheduled.id, scheduleId)
  assert.equal((await profile.call('/ecosystem', activity('cancel', { target: 'execution', id: scheduleId }))).body.cancelled, false)
  assert.equal((await profile.call('/ecosystem', activity('cancel', { target: 'schedule', id: scheduleId }))).body.scheduled.state, 'cancelled')
  assert.equal((await profile.call('/ecosystem', activity('trace', { range: 1, status: 'all' }))).body.trace.activity.used, 0)
  assert.equal((await profile.call('/ecosystem', activity('schedule', { ...task, delayMinutes, action: 'authorize' }))).body.error,
    'ECOSYSTEM_ACTIVITY_INVALID')
  assert.equal((await profile.call('/ecosystem', { ...statusCall, protocol: { ...statusCall.protocol, kind: 'Memory' } })).body.error,
    'ECOSYSTEM_ACTIVITY_INVALID')
  const grantHeaders = { 'x-psyche-admin': await profile.client.session() }
  const challenge = (await profile.dispatch('/api/psyche/owner/challenge', 'POST', {}, { 'x-psyche-admin-session': '1' })).body
  const makeProof = (target, method = 'GET', body = null, key = ownerKeys.privateKey, issued = challenge) => ({
    ...grantHeaders, 'x-psyche-owner-proof': ownerRequestProof(key, issued, {
      method, target, scope: `owner:${method === 'GET' ? 'read' : 'write'}`, body,
    }),
  })
  const signedRead = makeProof('/api/psyche/qq')
  const racing = await Promise.all(Array.from({ length: 2 }, () => profile.dispatch('/api/psyche/qq', 'GET', undefined, signedRead)))
  assert.deepEqual(racing.map(item => item.status).sort(), [200, 403])
  const guardedPrefs = '/api/psyche/prefs'
  assert.equal((await profile.dispatch(guardedPrefs, 'POST', { sea: false }, makeProof(guardedPrefs, 'POST', { sea: true }))).status, 403)
  assert.equal((await profile.dispatch('/api/psyche/qq?scope=other', 'GET', undefined, makeProof('/api/psyche/qq?scope=original'))).status, 403)
  assert.equal((await profile.dispatch('/api/psyche/qq', 'GET', undefined, makeProof('/api/psyche/panel'))).status, 403)
  assert.equal((await profile.dispatch('/api/psyche/ops', 'GET', undefined, makeProof('/api/psyche/ops', 'POST', {}))).status, 403)
  assert.equal((await profile.dispatch('/api/psyche/qq', 'GET', undefined, makeProof('/api/psyche/qq', 'GET', null,
    generateKeyPairSync('ed25519').privateKey))).status, 403)
  assert.equal((await profile.dispatch('/api/psyche/qq', 'GET', undefined, makeProof('/api/psyche/qq', 'GET', null,
    ownerKeys.privateKey, { ...challenge, deadline: 0 }))).status, 403)
  assert.equal((await profile.dispatch('/api/psyche/__qa_unregistered', 'GET', undefined, makeProof('/api/psyche/__qa_unregistered'))).status, 403)
  // ERASE-27: a separate connection commits after the first successful
  // integrity check, while the adapter has not yet received the request.
  const writer = (await openDatabase({ file: join(dataDir, 'memory.sqlite3') })).db
  const mark = InjectionManifestStore.prototype.markVerified
  const agent = { id: 'erase-session', session: { id: 'erase-session' } }
  const by = 'os:erase-test'
  let sent = 0
  let erased = false
  try {
    profile.hooks.get('agent/created')({ agent })
    const core = new Core({ db: writer, dataDir, config: {} })
    const material = await core.capture({ origin: 'user', channel: 'desktop', sessionRef: 'owner-growth', text: '成长素材' })
    const revoke = { action: 'revoke-growth-source', sourceId: material.sourceId, confirm: material.sourceId }
    assert.equal((await profile.dispatch('/api/psyche/ops', 'POST', revoke)).status, 403)
    assert.equal((await profile.call('/ops', { ...revoke, confirm: 'wrong' })).status, 400)
    assert.equal((await profile.call('/ops', { ...revoke, sourceId: 'missing', confirm: 'missing' })).status, 404)
    for (let i = 0; i < 2; i++) assert.equal((await profile.call('/ops', revoke)).status, 200)
    assert.equal(writer.get("SELECT count(*) n FROM operations WHERE tool='growth-revoke'").n, 1)
    const text = '琥珀装置采用内部蓝图'
    const { sourceId } = await core.capture({ origin: 'external', channel: 'web', sessionRef: 'external-test', text })
    recordExternalSource(writer, { sourceId, content: text, kind: 'web', provenance: 'test://dispatch',
      scope: 'personal', disclosure: 'public', createdBy: by })
    await core.remember({ sourceIds: [sourceId], kind: 'fact', statement: text, disclosure: 'public' })
    const question = [{ role: 'user', id: 'msg_probe', source: { kind: 'user' }, content: '琥珀装置' }]
    const assemble = async (turn, modelSelection) => {
      const step = profile.hooks.get('agent/pre-step')
      const result = await step({ agent, turn, step: 1, messages: question, modelSelection }, async () => ({ kind: 'enter', messages: question }))
      return freezeData(result.messages)
    }
    function freezeData(value) {
      if (value && typeof value === 'object' && !(value instanceof AbortSignal)) {
        for (const entry of Object.values(value)) freezeData(entry)
        Object.freeze(value)
      }
      return value
    }
    const dispatch = messages => {
      const request = Object.freeze({ provider: 'fixture', model: 'test', sessionId: agent.id, messages })
      return guard(request, () => (async function* () {
        const accept = () => { sent++; return true }
        const effective = Object.freeze({ ...request, messages: freezeData(structuredClone(messages)) })
        if (messages.length > question.length) guards.get(request)({ id: 'attempt', request, effective, accept })
        else accept()
        yield messages
        yield { type: 'finish', reason: { kind: 'stop' } }
      })())
    }
    for (let retry = 0; retry < 100 && !profile.bound.has(agent.id); retry++) await delay(10)
    assert.ok(profile.bound.has(agent.id))
    agents.set(agent.id, agent)
    // Host input capture is queued. A turn can end before the source commits.
    const fast = { id: 'fast-desktop', session: { id: 'fast-desktop', header: {} } }
    agents.set(fast.id, fast)
    profile.hooks.get('agent/created')({ agent: fast })
    for (let retry = 0; retry < 100 && !profile.bound.has(fast.id); retry++) await delay(10)
    assert.ok(profile.bound.has(fast.id))
    const resume = async (action, extra = {}) => (await profile.call('/project-handoff/continue',
      { action, sessionId: fast.id, ...extra })).body
    const signalEvent = (type, seq, data) => profile.hooks.get('session/event')(fast.session, { type, seq, time: Date.now(), data })
    const fastTurn = (turn, content) => {
      signalEvent('turn/start', 3 * turn, { turn })
      signalEvent('user/message', 3 * turn + 1, { id: 'fast-' + turn, source: { kind: 'user' }, role: 'user', content })
      signalEvent('turn/end', 3 * turn + 2, { turn })
    }
    assert.equal((await resume('policy', { mode: 'ask' })).mode, 'ask')
    const fastInput = '只读核对 814 个文件，不允许删除。'
    fastTurn(1, fastInput)
    const capturedCount = () => writer.get("SELECT COUNT(*) AS n FROM sources WHERE session_ref='fast-desktop'").n
    for (let retry = 0; retry < 100 && !capturedCount(); retry++) await delay(10)
    assert.equal(capturedCount(), 1)
    const points = (await resume('list')).items
    assert.equal(points.length, 1, 'immediate turn end must save the committed input')
    assert.equal((await resume('preview', { id: points[0].id })).text, fastInput)
    fastTurn(2, '请核对 815 个文件，禁止发送。')
    for (let retry = 0; retry < 100 && capturedCount() < 2; retry++) await delay(10)
    const secondPoints = (await resume('list')).items
    assert.equal(secondPoints.length, 2)
    assert.match((await resume('preview', { id: secondPoints[0].id })).text, /^请核对 815 个文件，禁止发送。/)
    fastTurn(3, '请先核对 816 个文件。')
    fastTurn(4, '改口，核对 817 个文件。')
    for (let retry = 0; retry < 100 && capturedCount() < 4; retry++) await delay(10)
    assert.equal(capturedCount(), 4)
    const newest = (await resume('list')).items
    assert.equal(newest.length, 3, 'a superseded pending save must not publish a stale task')
    assert.equal((await resume('preview', { id: newest[0].id })).text, '改口，核对 817 个文件。')
    fastTurn(5, '')
    assert.equal((await resume('draft')).ok, false, 'a filtered input cannot fall back to the preceding task')
    assert.equal((await resume('list')).items.length, 3)
    fastTurn(6, '核对 818 个文件。')
    profile.hooks.get('session/disposed')(fast.session)
    for (let retry = 0; retry < 100 && capturedCount() < 5; retry++) await delay(10)
    assert.equal(capturedCount(), 5)
    assert.equal((await resume('list')).items.length, 3, 'disposed session cannot publish a pending save')
    const urgent = { id: 'pressure-only', session: { id: 'pressure-only', header: {} } }
    agents.set(urgent.id, urgent)
    profile.hooks.get('agent/created')({ agent: urgent })
    for (let retry = 0; retry < 100 && !profile.bound.has(urgent.id); retry++) await delay(10)
    const progress = action => profile.call('/project-handoff/continue', { action, sessionId: urgent.id, mode: 'save' })
    assert.equal((await progress('policy')).body.mode, 'save')
    const input = { role: 'user', id: 'urgent-one', source: { kind: 'user' }, content: '保留 819 号目标。' }
    const event = profile.hooks.get('session/event')
    event(urgent.session, { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } })
    event(urgent.session, { type: 'user/message', seq: 2, time: Date.now(), data: input })
    const step = profile.hooks.get('agent/pre-step')
    const entered = await step({ agent: urgent, turn: 1, step: 1, messages: [input] },
      async () => ({ kind: 'enter', messages: [input] }))
    const localCount = async () => (await progress('list')).body.items.filter(item => item.local).length
    assert.equal(await localCount(), 0)
    const stream = guard({ provider: 'fixture', model: 'test', sessionId: urgent.id, messages: entered.messages },
      () => (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
      })())
    for await (const chunk of stream) assert.equal(chunk.type, 'finish')
    assert.equal(await localCount(), 1, 'unexpected overflow must preserve progress before turn/end')
    event(urgent.session, { type: 'turn/end', seq: 3, time: Date.now(), data: { turn: 1 } })
    assert.equal(await localCount(), 1)
    const rejected = (await profile.call('/host-doctor', {})).body.contextPressure
    assert.equal(rejected.warning, 'overflow', 'turn/end without a reason lost the stream refusal')
    assert.equal(rejected.remainingTokens, null)
    agents.delete(urgent.id)
    agents.delete(fast.id)
    const local = await assemble(0)
    assert.equal(JSON.stringify(local).includes(text), false)
    let attempts = 0
    const pressureRequest = { provider: 'fixture', model: 'test', sessionId: agent.id, messages: local }
    const pressureDispatch = async request => {
      for await (const chunk of guard(request, () => (async function* () {
        attempts++
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
      })())) assert.equal(chunk.type, 'finish')
    }
    await pressureDispatch(pressureRequest)
    await assert.rejects(pressureDispatch(structuredClone(pressureRequest)), /超限/)
    assert.equal(attempts, 1)
    await pressureDispatch({ ...pressureRequest, messages: [] })
    assert.equal(attempts, 2)
    // A partial stream on a third input does not settle either overflow.
    const partial = guard({ ...pressureRequest, messages: [{ role: 'user', content: '短消息' }] },
      () => (async function* () {
        yield { type: 'text-delta', text: '部分回答' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })())
    await partial.next()
    await partial.return()
    await assert.rejects(pressureDispatch(structuredClone(pressureRequest)), /超限/)
    await assert.rejects(pressureDispatch({ ...pressureRequest, messages: [] }), /超限/)
    assert.equal(attempts, 2)
    const overlapping = { ...pressureRequest, messages: [{ role: 'user', content: '并行输入' }] }
    const openStream = (request, code) => guard(request, () => (async function* () {
      attempts++
      yield { type: 'text-delta', text: '片段' }
      yield { type: 'finish', reason: { kind: 'error', failure: { code } } }
    })())
    const firstStream = openStream(overlapping, 'CONTEXT_WINDOW_EXCEEDED')
    const secondStream = openStream({ ...overlapping, provider: 'backup' }, 'TIMEOUT')
    await firstStream.next()
    await secondStream.next()
    assert.equal((await firstStream.next()).value.reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal((await secondStream.next()).value.reason.failure.code, 'TIMEOUT')
    await firstStream.next()
    await secondStream.next()
    await assert.rejects(pressureDispatch(structuredClone(overlapping)), /超限/)
    assert.equal(attempts, 4)
    llm.transportAdmission = {
      protocol: 'dsh.transport-admission/2',
      bind(request, admit) {
        guards.set(request, admit)
        return () => guards.delete(request)
      },
    }
    const admitted = (await profile.call('/host-doctor', {})).body.memoryTransport
    assert.equal(admitted.mode, 'per-attempt')
    assert.equal(admitted.protocol, 'dsh.transport-admission/2')
    assert.equal((await profile.call('/panel')).body.memoryTransport, 'per-attempt')
    const gate = llm.transportAdmission
    delete llm.transportAdmission
    assert.equal((await profile.call('/panel')).body.memoryTransport, 'local-only')
    llm.transportAdmission = gate
    const localReceipt = await profile.call('/injection?session=' + agent.id + '&turn=0')
    assert.equal(localReceipt.body.injection.items[0].useStage, 'local')
    const switched = await assemble(1, { provider: 'other', model: 'test' })
    assert.ok(JSON.stringify(switched).includes(text))
    await assert.rejects(dispatch(switched).next(), { code: 'E_FINAL_CHECK' })
    const replaced = await assemble(2, { provider: 'fixture', model: 'test' })
    llm.transportAdmission = { ...llm.transportAdmission }
    await assert.rejects(dispatch(replaced).next(), { code: 'E_FINAL_CHECK' })
    const differentModel = await assemble(3, { provider: 'fixture', model: 'alternate' })
    await assert.rejects(dispatch(differentModel).next(), { code: 'E_FINAL_CHECK' })
    assert.equal(sent, 0)
    // Reassembling the same memories creates a new receipt, not a shorter prompt.
    const overflowRoute = { provider: 'fixture', model: 'overflow' }
    let overflowDeliveries = 0
    const overflowWithMemory = async turn => {
      const messages = await assemble(turn, overflowRoute)
      assert.ok(JSON.stringify(messages).includes(text))
      const request = Object.freeze({ ...overflowRoute, sessionId: agent.id, messages })
      const effective = Object.freeze({ ...request, messages: freezeData(structuredClone(messages)) })
      const stream = guard(request, () => (async function* () {
        guards.get(request)({ id: 'long', request, effective, accept() { overflowDeliveries++; return true } })
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
      })())
      await Array.fromAsync(stream)
      assert.equal(guards.has(request), false)
    }
    await overflowWithMemory(26)
    await assert.rejects(overflowWithMemory(27), /超限/)
    assert.equal(overflowDeliveries, 1)
    const blockedReceipt = (await profile.call('/injection?session=' + agent.id + '&turn=27')).body.injection
    assert.deepEqual(blockedReceipt.delivery, { accepted: 0, rejected: 0, unknown: 0 })
    // After llm/stream preflight the adapter can still queue this request.
    // A project change on another connection invalidates that exact step.
    ensureProject(writer, { projectId: 'dispatch-project', canonicalName: '交付时项目' })
    const bind = id => bindSession(writer, { projectId: 'dispatch-project', bindingId: id,
      grantGeneration: 'grant-' + id, platform: 'desktop', sessionRef: agent.id })
    const queued = async (turn, change) => {
      const messages = await assemble(turn, { provider: 'fixture', model: 'test' })
      assert.ok(JSON.stringify(messages).includes(text))
      const request = Object.freeze({ provider: 'fixture', model: 'test', sessionId: agent.id, messages })
      const effective = Object.freeze({ ...request, messages: freezeData(structuredClone(messages)) })
      let delivered = 0
      const stream = guard(request, () => (async function* () {
        change()
        guards.get(request)({ id: 'queued', request, effective, accept() { delivered++; return true } })
        yield { type: 'finish', reason: { kind: 'stop' } }
      })())
      await assert.rejects(stream.next(), { code: 'E_FINAL_CHECK' })
      assert.equal(delivered, 0)
    }
    await queued(28, () => {
      bind('temporary-project')
      assert.ok(unbindSession(writer, { bindingId: 'temporary-project' }))
    })
    await queued(30, () => bind('project-1'))
    await queued(31, () => {
      assert.ok(unbindSession(writer, { bindingId: 'project-1' }))
      bind('project-2')
    })
    await queued(32, () => saveCheckpoint(writer, {
      projectId: 'dispatch-project', bindingId: 'project-2', branchKey: 'feature/queued',
      mode: 'manual', requestId: 'switch-branch', fromSeq: 1, toSeq: 1,
      algorithmVersion: 'manual-v1', digest: { bodyJson: '{}' },
      revision: { generator: 'manual-v1', currentGoal: '切换到新分支', confidence: 'medium' },
    }))
    await queued(33, () => {
      for (const [seq, branchKey] of [[2, 'temporary'], [3, 'feature/queued']]) {
        saveCheckpoint(writer, {
          projectId: 'dispatch-project', bindingId: 'project-2', branchKey,
          mode: 'manual', requestId: 'reselect-' + seq, fromSeq: seq, toSeq: seq,
          algorithmVersion: 'manual-v1', digest: { bodyJson: '{}' },
          revision: { generator: 'manual-v1', currentGoal: '切换分支后返回原分支', confidence: 'medium' },
        })
      }
    })
    await queued(34, () => assert.ok(unbindSession(writer, { bindingId: 'project-2' })))
    const results = []
    for (const [index, scenario] of ['stop', 'error', 'truncated', 'partial', 'aborted', 'denied-retry',
      'unmapped-retry', 'mapped-retry', 'stale-text', 'stale-finish', 'split', 'unauthorized'].entries()) {
      const turn = 40 + index
      const proof = new WeakMap()
      const abort = new AbortController()
      const mapped = ['mapped-retry', 'stale-text', 'stale-finish', 'split', 'unauthorized'].includes(scenario)
      if (mapped) llm.transportAdmission.attemptFor = (_, chunk) => proof.get(chunk)
      const messages = await assemble(turn, { provider: 'fixture', model: 'test' })
      const request = Object.freeze({ provider: 'fixture', model: 'test', sessionId: agent.id, messages, signal: abort.signal })
      const effective = Object.freeze({ ...request, messages: freezeData(structuredClone(messages)) })
      const source = guard(request, () => (async function* () {
        const attempt = id => guards.get(request)({ id, request, effective, accept: () => true })
        attempt('one')
        if (scenario === 'denied-retry') assert.throws(() => attempt('one'), { code: 'E_FINAL_CHECK' })
        if (mapped || scenario === 'unmapped-retry') attempt('two')
        const delta = { type: 'text-delta', text: '回复', attemptId: 'two' }
        if (scenario !== 'unauthorized') proof.set(delta, scenario === 'stale-text' ? 'one' : 'two')
        yield delta
        if (scenario === 'partial') return
        if (scenario === 'aborted') abort.abort()
        if (scenario === 'split') attempt('three')
        const kind = scenario === 'error' ? 'error' : scenario === 'truncated' ? 'max-tokens' : 'stop'
        const finish = { type: 'finish', reason: { kind } }
        proof.set(finish, scenario === 'stale-finish' ? 'one' : scenario === 'split' ? 'three' : 'two')
        yield finish
      })())
      const chunks = await Array.fromAsync(source)
      assert.equal(chunks.length, scenario === 'partial' ? 1 : 2)
      const count = writer.get(`SELECT count(*) n FROM recall_use_events e JOIN recall_runs r USING (run_id)
        WHERE r.session_ref=? AND r.turn=? AND e.kind='response'`, [agent.id, turn]).n
      const receipt = (await profile.call('/injection?session=' + agent.id + '&turn=' + turn)).body.injection
      const twice = mapped || scenario === 'unmapped-retry'
      const accepted = scenario === 'split' ? 3 : twice ? 2 : 1
      const rejected = scenario === 'denied-retry' ? 1 : 0
      assert.deepEqual(receipt.delivery, { accepted, rejected, unknown: 0 }, scenario)
      assert.equal(receipt.items[0].useStage, count ? 'response' : 'sent', scenario)
      if (count) results.push([scenario, count])
    }
    delete llm.transportAdmission.attemptFor
    assert.deepEqual(results, [['stop', 1], ['mapped-retry', 1]])
    const first = await assemble(4, { provider: 'fixture', model: 'test' })
    assert.ok(JSON.stringify(first).includes(text), 'trusted pre-step must inject external evidence')
    const allowed = dispatch(first)
    await allowed.next()
    assert.equal((await allowed.next()).value.reason.kind, 'stop')
    assert.equal((await allowed.next()).done, true)
    assert.equal(sent, 1)
    const frozen = await assemble(5)
    assert.ok(JSON.stringify(frozen).includes(text))
    InjectionManifestStore.prototype.markVerified = function (id) {
      const result = mark.call(this, id)
      assert.ok(result)
      requestExternalSourceDeletion(writer, { sourceId, by, action: 'delete', reason: 'test' })
      const attempt = claimErase(writer, { sourceId, by }).eraseEventId
      const proof = eraseSourceContent(writer, { sourceId, by, attempt })
      completeErase(writer, { sourceId, by, attempt, proofDigest: eraseProofDigest(proof) })
      erased = eraseStatusOf(writer, sourceId) === 'erased'
      return result
    }
    await assert.rejects(dispatch(frozen).next(), { code: 'E_FINAL_CHECK' })
    assert.ok(erased)
    assert.equal(sent, 1)
    const clean = await assemble(6)
    assert.ok(!JSON.stringify(clean).includes(text))
    await dispatch(clean).next()
    assert.equal(sent, 2)
  } finally {
    InjectionManifestStore.prototype.markVerified = mark
    profile.hooks.get('agent/disposed')({ agent })
    writer.close()
  }

  const beforeLogout = makeProof('/api/psyche/qq')
  assert.equal((await profile.call('/owner/logout', {})).status, 200)
  assert.equal((await profile.dispatch('/api/psyche/qq', 'GET', undefined, beforeLogout)).status, 403)
  assert.equal((await profile.call('/qq')).status, 200)
  assert.equal(existsSync(join(dataDir, 'memory.sqlite3')), true)
  await profile.close()

  const pending = start(dataDir, { delayTools: true })
  profiles.push(pending)
  await pending.call('/panel')
  await delay(1150)
  const waiting = (await pending.call('/panel')).body.bootstrap
  assert.equal(waiting.ready, false)
  assert.ok(waiting.diagnostics.some(entry => entry.message.includes('tools-service-timeout')))
  pending.injectTools()
  for (let i = 0; i < 50 && !(await pending.call('/panel')).body.bootstrap.ready; i++) await delay(30)
  assert.equal((await pending.call('/panel')).body.bootstrap.ready, true)
  assert.deepEqual((await pending.call('/panel')).body.bootstrap.diagnostics, [])
  assert.ok(pending.registered.size > 1)
  await pending.close()
  assert.equal(pending.registered.size, 0)

  const broken = start(dataDir, { failTool: true })
  profiles.push(broken)
  await broken.call('/panel')
  await delay(150)
  const failure = (await broken.call('/panel')).body.bootstrap
  assert.equal(failure.ready, false)
  assert.equal((await broken.dispatch('/api/psyche/status', 'GET')).body.ready, false)
  assert.equal(broken.registered.size, 0)
  assert.ok(failure.diagnostics.some(entry => entry.message.includes('tools-registration-failed')))
  assert.equal(JSON.stringify([failure, broken.notices]).includes('private-path-marker'), false)
  await broken.close()

  const startResume = async () => {
    const started = start(dataDir, { resumeWebSchedules: true })
    profiles.push(started)
    let provider
    for (let i = 0; i < 100; i++) {
      const result = await started.call('/ecosystem', { action: 'owner-list' })
      provider = result.body?.participants?.find(item => item.component === 'roxla.psyche-web' && item.status === 'active')
      if (provider) break
      await delay(10)
    }
    assert.ok(provider)
    return { started, provider }
  }
  const firstResume = await startResume()
  const durableRequest = (provider) => ({ ...queue, id: provider.id, instanceId: provider.instanceId,
    revision: provider.revision, persistAfterRestart: true, repeatCount: 2 })
  const issued = await firstResume.started.call('/ecosystem', durableRequest(firstResume.provider))
  assert.equal(issued.status, 202, JSON.stringify(issued.body))
  assert.equal(issued.body.scheduled.durable, true)
  await firstResume.started.close()
  const secondResume = await startResume()
  assert.notEqual(secondResume.provider.instanceId, firstResume.provider.instanceId)
  const restoredSchedule = (await secondResume.started.call('/ecosystem', { action: 'activity-status' })).body.activity
  assert.equal(restoredSchedule.canResumeSchedule, true)
  assert.equal(restoredSchedule.scheduled.id, issued.body.scheduled.id)
  assert.equal(restoredSchedule.scheduled.state, 'scheduled')
  assert.equal((await secondResume.started.call('/owner/logout', {})).status, 200)
  const afterLogout = (await secondResume.started.call('/ecosystem', { action: 'activity-status' })).body.activity
  assert.equal(afterLogout.scheduled.state, 'cancelled')
  assert.equal(afterLogout.used, 0)
  const toRevoke = await secondResume.started.call('/ecosystem', durableRequest(secondResume.provider))
  assert.equal(toRevoke.status, 202)
  const revoke = await secondResume.started.call('/ecosystem', { action: 'revoke', id: secondResume.provider.id,
    revision: secondResume.provider.revision })
  assert.equal(revoke.status, 200)
  assert.equal((await secondResume.started.call('/ecosystem', { action: 'activity-status' })).body.activity.scheduled.state, 'cancelled')
  await secondResume.started.close()

  const db = (await openDatabase({ file: join(dataDir, 'memory.sqlite3') })).db
  let archive
  try {
    archive = createArchive({ db, dataDir, outDir: dir, counts: {}, version: 'development', schemaVersion: SCHEMA_VERSION,
      algorithmVersion: 'development', namePrefix: 'bootstrap' }).file
  } finally { db.close() }

  const target = join(dir, 'restore-without-core')
  const restoring = start(target)
  profiles.push(restoring)
  await restoring.call('/panel')
  const restoreToken = await restoring.client.session('bootstrap')
  const earlier = await restoring.call('/restore/prepare', { file: archive }, restoreToken)
  const prior = { restoreId: earlier.body.restoreId }
  assert.equal((await restoring.call('/restore/cancel', prior, restoreToken)).body.ok, true)
  const prepared = await restoring.call('/restore/prepare', { file: archive }, restoreToken)
  assert.notEqual(prepared.body.restoreId, prior.restoreId)
  for (const action of ['confirm', 'cancel']) {
    for (const body of [{}, prior]) {
      assert.equal((await restoring.call('/restore/' + action, body, restoreToken)).statusCode, 400)
    }
  }
  assert.equal(prepared.statusCode, 200, JSON.stringify(prepared.body))
  assert.equal(prepared.body.mode, 'adopt')
  const confirmed = await restoring.call('/restore/confirm', { restoreId: prepared.body.restoreId }, restoreToken)
  assert.equal(confirmed.statusCode, 200, JSON.stringify(confirmed.body))
  assert.equal((await restoring.call('/panel')).body.bootstrap.reason, 'restore')
  assert.equal(restoring.mounts, 0)
  assert.equal(existsSync(join(target, 'memory.sqlite3')), false)
  await restoring.close()
  const recovered = start(target)
  profiles.push(recovered)
  for (let retries = 0; retries < 50 && (await recovered.call('/panel')).body.bootstrap.ready !== true; retries++) await delay(30)
  assert.equal((await recovered.call('/panel')).body.bootstrap.ready, true)
  assert.equal(recovered.mounts, 1)
  assert.equal(existsSync(join(target, 'memory.sqlite3')), true)

  const existing = start(dataDir)
  profiles.push(existing)
  for (let retries = 0; retries < 50 && (await existing.call('/panel')).body.bootstrap.ready !== true; retries++) await delay(30)
  assert.equal((await existing.call('/panel')).body.bootstrap.ready, true)
  assert.equal(existing.mounts, 1)
  writeFileSync(join(dataDir, 'identity.md'), `${identity}\n已人工变化。`)
  assert.equal((await existing.call('/ecosystem', { action: 'persona-brief' })).body?.artifact, undefined)
  assert.equal((await existing.call('/panel')).body.bootstrap.ready, false)
  assert.ok(existing.notices.some(row => row.includes('人格校验') && row.includes('identity-drift')))
  assert.ok(existing.notices.every(row => !row.includes(identity)))
  const faults = (await existing.call('/panel')).body.bootstrap.diagnostics
  assert.equal(faults.length, 1)
  assert.equal(faults[0].scope, '人格校验')
  assert.equal(faults[0].message, 'identity-drift · 暂停运行')
  assert.ok(!JSON.stringify(faults).includes(identity))
  assert.equal((await existing.dispatch('/api/psyche/status', 'GET')).body.diagnostics, undefined)
  assert.ok([403, 503].includes((await existing.call('/prefs', { sea: false })).statusCode))

  const priorPin = process.env.PSYCHE_ECOSYSTEM_OWNER_PUBLIC_KEY
  delete process.env.PSYCHE_ECOSYSTEM_OWNER_PUBLIC_KEY
  const rotated = generateKeyPairSync('ed25519')
  const pinnedDir = join(dir, 'pinned-owner')
  const pin = key => key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
  try {
    const pinned = start(pinnedDir, { publicKey: pin(ownerKeys) })
    profiles.push(pinned)
    const firstToken = await pinned.client.session('bootstrap')
    assert.equal((await pinned.call('/init', undefined, firstToken)).status, 200)
    await pinned.close()
    const changed = start(pinnedDir, { publicKey: pin(rotated), privateKey: rotated.privateKey })
    profiles.push(changed)
    const priorClient = createOwnerHttpClient(ownerKeys.privateKey, changed.dispatch)
    await assert.rejects(priorClient.session('bootstrap'), /HTTP 403/)
    assert.equal((await changed.call('/init', undefined, await changed.client.session('bootstrap'))).status, 200)
    await changed.close()
    process.env.PSYCHE_ECOSYSTEM_OWNER_PUBLIC_KEY = pin(ownerKeys)
    const conflict = start(pinnedDir, { publicKey: pin(rotated), privateKey: rotated.privateKey })
    profiles.push(conflict)
    const noAnchor = await conflict.dispatch('/api/psyche/owner/challenge', 'POST', {}, { 'x-psyche-admin-session': '1' })
    assert.equal(noAnchor.status, 403)
    assert.equal(noAnchor.body.error.code, 'E_OWNER_KEY_CONFLICT')
    assert.equal((await conflict.dispatch('/api/psyche/panel', 'GET')).body.error.code, 'E_OWNER_KEY_CONFLICT')
    await conflict.close()
    delete process.env.PSYCHE_ECOSYSTEM_OWNER_PUBLIC_KEY
    const invalid = start(pinnedDir, { publicKey: 'invalid' })
    profiles.push(invalid)
    assert.equal((await invalid.dispatch('/api/psyche/panel', 'GET')).body.error.code, 'E_OWNER_KEY_INVALID')
  } finally {
    process.env.PSYCHE_ECOSYSTEM_OWNER_PUBLIC_KEY = priorPin
  }
  console.log('[bootstrap-runtime-development] first run, authorized activation, empty restore, existing profile and drift passed')
} finally {
  for (const profile of profiles.reverse()) await profile.close()
  OwnerHttpAuthority.prototype.register = originalRegister
  rmSync(dir, { recursive: true, force: true })
}

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Core, createHostBindingCapability, generateDiary, InjectionManifestStore, listDiaries, openDatabase, PreStepInjector,
  quarantineSource, readDiary, readDiaryReview, resolveDiaryDate, RuntimeInputStore, searchDiaryFts, upsertDiary, validateFinalRequest,
  beginErase, eraseSourceContent, recordExternalSource, requestErase, requestExternalSourceDeletion,
  appendDecisionItems, createDecision, finalizeDecision, forgottenStateFor, readDecisionTrace,
} from 'dsh-psyche-core'
import { SCOPED_DIARY_ALGORITHM } from '../packages/core/dist/diary-visibility.js'

const dir = mkdtempSync(join(tmpdir(), 'psyche-diary-dev-'))
const { db } = await openDatabase({ file: join(dir, 'memory.sqlite3') })
const core = new Core({ db, dataDir: dir })
const now = new Date()
const day = now.toISOString().slice(0, 10)
const personal = { surface: 'personal', platform: 'desktop' }
const generate = (scope) => generateDiary(db, { date: day, timezone: 'UTC', now, scope })

try {
  async function remember(text, capture, disclosure = 'public') {
    const source = await core.capture({ origin: 'user', kind: 'message', text, ...capture })
    await core.remember({ kind: 'fact', statement: text, sourceIds: [source.sourceId], disclosure })
    return source.sourceId
  }
  const desktop = await remember('青石松桥是我今天整理笔记时使用的练习主题。', {
    platform: 'desktop', channel: 'desktop', sessionRef: 'desktop-fixture',
  })
  const privateInput = (account) => ({
    platform: 'qq', channel: 'private', stableUserId: '30001', sessionRef: `qq-private-${account}-30001`,
    metadata: { qqAccountId: account },
  })
  const one = await remember('云松竹桥是甲账号私聊中确认的主题，今天只记在本会话。', privateInput('20001'))
  const two = await remember('云松竹桥是乙账号私聊中确认的主题，供另一位伙伴查看。', privateInput('20002'))
  await remember('紫雾荷塘是受限会话里的私密材料，只保留在原始访问范围。', privateInput('20001'), 'restricted')
  const contactId = db.get('SELECT sender_contact_id FROM sources WHERE source_id=?', [one]).sender_contact_id
  const qq = (account, isCurrent = () => true) => ({
    ...privateInput(account), surface: 'private', contactId, qqAccountId: account, isCurrent,
  })

  let current = true
  const scope = qq('20001', () => current)
  const runtimeInputs = new RuntimeInputStore()
  const agent = { id: scope.sessionRef }
  runtimeInputs.bind(createHostBindingCapability({ sessionId: agent.id, platform: 'qq', adapterId: 'fixture-qq' }), {
    sessionId: agent.id, platform: 'qq', stableUserId: '30001', contactId, trustedSource: 'channel-adapter',
  })
  const manifests = new InjectionManifestStore()
  const injector = new PreStepInjector({ db, runtimeInputs, manifests })
  const query = [{ role: 'user', content: '云松竹桥' }]
  const position = { turn: 1, step: 1 }
  assert.equal(injector.inject(agent, query, position, null).injected, false)
  const injection = injector.inject(agent, query, position, { scope, isCurrent: scope.isCurrent })
  assert.ok(injection.injected)
  assert.match(injection.composed.text, /甲账号/)
  assert.doesNotMatch(injection.composed.text, /乙账号/)
  const final = { db, manifests, messages: injection.messages, sessionId: agent.id, runtimeInput: runtimeInputs.read(agent.id), requireQqAccess: true }
  assert.ok(validateFinalRequest(final).ok)
  current = false
  assert.equal(validateFinalRequest(final).ok, false)

  const global = await generate(personal)
  assert.ok(global.diaryId)
  assert.match(readDiary(db, global.diaryId, null, personal).version.body, /青石松桥/)
  assert.doesNotMatch(readDiary(db, global.diaryId, null, personal).version.body, /云松竹桥|紫雾荷塘/)
  assert.equal(readDiary(db, global.diaryId), null)
  assert.equal(searchDiaryFts(db, '青石松桥', qq('20001')).length, 0)
  const artifact = db.get('SELECT artifact_id, revision FROM artifact_evidence WHERE source_id=?', [desktop])
  const basis = await core.capture({ origin: 'user', kind: 'message', platform: 'desktop', channel: 'desktop',
    sessionRef: 'desktop-fixture', text: '单独登记的决定依据。' })
  const decision = createDecision(db, { opId: 'diary-development-fixture', kind: 'review', inputHash: 'fixture' }).record
  appendDecisionItems(db, decision.decisionId, [{ refType: 'source', refId: basis.sourceId }])
  finalizeDecision(db, decision.decisionId, { status: 'committed', resultArtifactId: artifact.artifact_id,
    resultRevision: artifact.revision })
  const daily = readDiaryReview(db, { scope: personal, period: 'day', timezone: 'UTC', date: day })
  const trace = () => readDecisionTrace(db, personal, '').items
  assert.ok(trace().some(item => item.resultDiaryId === global.diaryId))
  assert.ok(trace().some(item => item.decisionId === decision.decisionId && item.inputCount === 1))
  assert.ok(!JSON.stringify(trace()).includes(basis.sourceId))
  assert.equal(readDecisionTrace(db, qq('20001'), ''), null)
  assert.equal(readDecisionTrace(db, { ...personal, isCurrent: () => false }, ''), null)
  assert.match(daily.days[0].oneLine, /青石松桥/)
  assert.equal(daily.days[0].saved.revision, global.version)
  assert.equal(daily.days[0].decisions[0].ref.refId, artifact.artifact_id)
  quarantineSource(db, { sourceId: basis.sourceId })
  const afterBasisRevoked = readDiaryReview(db, { scope: personal, period: 'day', timezone: 'UTC', date: day }).days[0]
  assert.ok(!trace().some(item => item.decisionId === decision.decisionId))
  assert.match(afterBasisRevoked.oneLine, /青石松桥/)
  assert.deepEqual(afterBasisRevoked.decisions, [])
  const diaryCount = db.get('SELECT COUNT(*) n FROM diaries').n
  const weekly = readDiaryReview(db, { scope: personal, period: 'week', timezone: 'UTC', date: day })
  assert.equal(new Date(`${weekly.start}T00:00:00Z`).getUTCDay(), 1)
  assert.equal(new Date(`${weekly.end}T00:00:00Z`).getUTCDay(), 0)
  assert.match(JSON.stringify(weekly), /青石松桥/)
  assert.doesNotMatch(JSON.stringify(weekly), /云松竹桥|紫雾荷塘/)
  assert.equal(db.get('SELECT COUNT(*) n FROM diaries').n, diaryCount)
  assert.equal(readDiaryReview(db, { scope: { ...personal, isCurrent: () => false }, period: 'week' }), null)
  assert.deepEqual(readDiaryReview(db, { scope: personal, period: 'day', date: '2020-01-01' }).days, [])
  assert.throws(() => resolveDiaryDate(now, 'UTC', '2026-02-31'))
  assert.equal(new Date(resolveDiaryDate(now, 'Pacific/Kiritimati', '2026-01-01').periodStart).toISOString(), '2025-12-31T10:00:00.000Z')
  const daylight = resolveDiaryDate(now, 'America/New_York', '2026-03-08')
  assert.equal(daylight.periodEnd - daylight.periodStart, 23 * 3_600_000)

  const diaryA = await generate(qq('20001'))
  const diaryB = await generate(qq('20002'))
  assert.ok(diaryA.diaryId && diaryB.diaryId && diaryA.diaryId !== diaryB.diaryId)
  assert.ok(!trace().some(item => item.resultDiaryId === diaryA.diaryId || item.resultDiaryId === diaryB.diaryId))
  assert.deepEqual(searchDiaryFts(db, '云松竹桥', qq('20001')).map((item) => item.diaryId), [diaryA.diaryId])
  assert.equal(searchDiaryFts(db, '紫雾荷塘', qq('20001')).length, 0)
  assert.equal(readDiary(db, diaryB.diaryId, null, qq('20001')), null)
  assert.equal(readDiary(db, diaryA.diaryId, null, qq('20001', () => false)), null)
  assert.deepEqual(listDiaries(db, { access: qq('20001') }).map((row) => row.diaryId), [diaryA.diaryId])

  const legacy = upsertDiary(db, {
    scope: {}, localDate: '2020-01-01', periodStart: 0, periodEnd: 86_400_000, timezone: 'UTC',
    sourceRefs: [{ refType: 'source', refId: desktop }], algorithmVersion: 'diary-v1',
    sourceDigest: 'legacy', contentHash: 'legacy', now: now.toISOString(), body: '古桥秘密是历史夹具中的未核验正文。',
  })
  assert.equal(readDiary(db, legacy.diaryId, 1, personal), null)
  assert.equal(searchDiaryFts(db, '古桥秘密', personal).length, 0)

  let grant = true
  const late = core.recall({ text: '云松竹桥' }, qq('20001', () => grant))
  grant = false
  assert.deepEqual((await late).results, [])

  const pending = core.recall({ text: '云松竹桥' }, qq('20002'))
  quarantineSource(db, { sourceId: two })
  assert.ok((await pending).results.every((item) => item.kind !== 'diary'))
  assert.equal(readDiary(db, diaryB.diaryId, 1, qq('20002')), null)
  assert.deepEqual(searchDiaryFts(db, '云松竹桥', qq('20001')).map((item) => item.diaryId), [diaryA.diaryId])

  const externalText = '待擦除的外部资料 EXTERNAL-ERASE-9254'
  const external = await core.capture({ platform: 'desktop', channel: 'desktop', origin: 'external', kind: 'web', text: externalText })
  const owner = 'os:diary-fixture'
  recordExternalSource(db, { sourceId: external.sourceId, kind: 'web', provenance: 'test://diary', content: externalText,
    scope: 'personal', disclosure: 'public', createdBy: owner })
  const linked = upsertDiary(db, {
    scope: personal, localDate: '2020-01-02', periodStart: 0, periodEnd: 86_400_000, timezone: 'UTC',
    sourceRefs: [{ refType: 'source', refId: external.sourceId }], algorithmVersion: SCOPED_DIARY_ALGORITHM,
    sourceDigest: 'external', contentHash: 'external', now: now.toISOString(), body: '整理了一份青松札记。',
  })
  assert.equal(searchDiaryFts(db, '青松札记', personal)[0]?.diaryId, linked.diaryId)
  assert.match(JSON.stringify(readDiaryReview(db, { scope: personal, date: '2020-01-02', period: 'day' })), /青松札记/)
  requestExternalSourceDeletion(db, { sourceId: external.sourceId, action: 'delete', by: owner })
  requestErase(db, { sourceId: external.sourceId, by: owner })
  beginErase(db, { sourceId: external.sourceId, by: owner })
  assert.equal(eraseSourceContent(db, { sourceId: external.sourceId, by: owner }).ftsHits, 0)
  assert.equal(readDiary(db, linked.diaryId, 1, personal), null)
  assert.equal(searchDiaryFts(db, '青松札记', personal).length, 0)
  assert.deepEqual(readDiaryReview(db, { scope: personal, date: '2020-01-02', period: 'day' }).days, [])
  quarantineSource(db, { sourceId: desktop })
  assert.ok(!trace().some(item => item.resultDiaryId === global.diaryId))
  assert.doesNotMatch(JSON.stringify(readDiaryReview(db, { scope: personal, date: day, period: 'week', timezone: 'UTC' })), /青石松桥/)

  const forgottenSource = await core.capture({
    platform: 'desktop', channel: 'desktop', sessionRef: 'diary-forget-fixture',
    origin: 'user', kind: 'message', text: '日记不可复活标记：银杏象限。', at: now.toISOString(),
  })
  const forgottenClaim = await core.remember({
    kind: 'fact', statement: '银杏象限是已忘记的旧内容。', sourceIds: [forgottenSource.sourceId],
    disclosure: 'public',
  })
  const beforeForgetDiary = await generate(personal)
  const beforeForget = readDiary(db, beforeForgetDiary.diaryId, beforeForgetDiary.version, personal)
  assert.match(beforeForget.version.body, /银杏象限是已忘记的旧内容/u)
  await core.forget({ artifactId: forgottenClaim.artifactId })
  assert.ok(!trace().some(item => item.resultDiaryId === beforeForgetDiary.diaryId))
  assert.equal(readDiary(db, beforeForgetDiary.diaryId, beforeForgetDiary.version, personal), null)
  assert.equal(searchDiaryFts(db, '银杏象限', personal).length, 0)

  console.log('[diary-inherited-access] development checks passed')
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}

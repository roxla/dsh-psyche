// P6-3：五类关注源接到账本的 provider 契约。
//
// 只验证只读派生与三态判定；Host 行为另做隔离验收。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import {
  deferIntention,
  getIntention,
  listIntentionEvents,
  listIntentions,
} from '../packages/core/dist/intention-store.js'
import { readLatestIntentionLine } from '../dist/lib/intention-context.js'
import {
  affectEpisodes,
  idleWindow,
  moodEpisodes,
  openCommitments,
  recurringThemes,
} from '../dist/lib/intention-providers.js'
import { runIntentionTick } from '../dist/lib/intention-tick.js'
import { sessionProjectBranch } from '../dist/lib/project-brief.js'
import { intentionGrant, readOpenProjectPlans, readProjectPlanIntention } from '../dist/lib/project-plan-intention.js'
import { bindSession, ensureProject, saveCheckpoint, unbindSession } from '../packages/core/dist/project-handoff-store.js'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const NOW = '2026-01-10T12:00:00.000Z'
const NOW_MS = Date.parse(NOW)
const HOUR = 60 * 60 * 1000
const personaId = 'main'

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

interface Fixture {
  dir: string
  db: Awaited<ReturnType<typeof openDatabase>>['db']
  close: () => void
}

async function setup(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'psyche-intention-providers-'))
  const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: { debug() {}, info() {}, warn() {}, error() {} } })
  migrate(opened.db, { debug() {}, info() {}, warn() {}, error() {} })
  opened.db.run(
    `INSERT OR IGNORE INTO persona_config (persona_id, type, persona_json, created_at, updated_at)
     VALUES (?, 'preset', '{}', ?, ?)`,
    [personaId, NOW, NOW],
  )
  return {
    dir,
    db: opened.db,
    close: () => {
      opened.db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function addSource(db: Fixture['db'], id: string, capturedAt: string, independenceKey = id, metadata = '{}', personal = false): void {
  db.run(
    `INSERT INTO sources
       (source_id, persona_id, platform, channel, origin, kind, text, independence_key, metadata, captured_at, created_at)
     VALUES (?, ?, ?, ?, 'user', 'message', ?, ?, ?, ?, ?)`,
    [id, personaId, personal ? 'dsh-session' : 'qq', personal ? 'desktop' : 'private', `记录 ${id}`, independenceKey, metadata, capturedAt, capturedAt],
  )
}

function addEvent(
  db: Fixture['db'],
  id: string,
  type: string,
  at: string,
  text: string,
  causedBy: string | null = null,
): void {
  db.run(
    `INSERT INTO events (event_id, persona_id, kind, type, at, text, caused_by, confidence, created_at)
     VALUES (?, ?, 'interaction', ?, ?, ?, ?, 'medium', ?)`,
    [id, personaId, type, at, text, causedBy, at],
  )
}

function linkEventSource(db: Fixture['db'], eventId: string, sourceId: string): void {
  db.run(`INSERT INTO event_sources (event_id, source_id) VALUES (?, ?)`, [eventId, sourceId])
}

function addMood(db: Fixture['db'], dim: string, value: number, at: string, reason: string): void {
  db.run(
    `INSERT INTO global_mood_history (persona_id, dimension, value, reason, at) VALUES (?, ?, ?, ?, ?)`,
    [personaId, dim, value, reason, at],
  )
}

function addContact(db: Fixture['db'], contactId: string): void {
  db.run(
    `INSERT OR IGNORE INTO contacts
       (contact_id, persona_id, platform, stable_user_id, display_name, created_at, updated_at)
     VALUES (?, ?, 'qq', ?, ?, ?, ?)`,
    [contactId, personaId, contactId.replace(/^qq:/, ''), contactId, NOW, NOW],
  )
}

function addAffect(db: Fixture['db'], contactId: string, dim: string, value: number, at: string): void {
  addContact(db, contactId)
  db.run(
    `INSERT INTO contact_affect_history (persona_id, contact_id, dimension, value, at) VALUES (?, ?, ?, ?, ?)`,
    [personaId, contactId, dim, value, at],
  )
}

function addTheme(db: Fixture['db'], artifactId: string, sourceIds: string[], disclosure = 'public'): void {
  const at = iso(NOW_MS - HOUR)
  db.run(
    `INSERT INTO artifacts (artifact_id, persona_id, kind, created_at, updated_at) VALUES (?, ?, 'fact', ?, ?)`,
    [artifactId, personaId, at, at],
  )
  db.run(
    `INSERT INTO artifact_revisions
       (artifact_id, revision, state, statement, payload, confidence, basis_count, independent_evidence_count,
        salience, temporal, created_at, updated_at, disclosure)
     VALUES (?, 1, 'active', ?, ?, 'medium', ?, ?, 0.5, '{}', ?, ?, ?)`,
    [
      artifactId,
      '对夜里散步这件事反复提起',
      JSON.stringify({ scope: { kind: 'personal' }, disclosure }),
      sourceIds.length,
      sourceIds.length,
      at,
      at,
      disclosure,
    ],
  )
  for (const sourceId of sourceIds) {
    db.run(
      `INSERT INTO artifact_evidence (artifact_id, revision, source_id, relation, independence_key, created_at)
       VALUES (?, 1, ?, 'supports', ?, ?)`,
      [artifactId, sourceId, `ind:${sourceId}`, at],
    )
  }
}

async function run(): Promise<void> {
  let fixture = await setup()
  try {
    addSource(fixture.db, 'src_c1', iso(NOW_MS - 30 * HOUR))
    addEvent(fixture.db, 'evt_c1', 'commitment', iso(NOW_MS - 30 * HOUR), '答应整理房间')
    linkEventSource(fixture.db, 'evt_c1', 'src_c1')
    const open = openCommitments(fixture.db, personaId, NOW)
    await test('开放承诺被识别', () => {
      assert.equal(open.length, 1)
      assert.equal(open[0]?.id, 'evt_c1')
      assert.deepEqual(open[0]?.evidenceIds, ['src_c1'])
    })

    addEvent(fixture.db, 'evt_c2', 'refusal', iso(NOW_MS - 20 * HOUR), '这件事不做了', 'evt_c1')
    await test('取消/撤销把承诺归为 closed', () => {
      assert.equal(openCommitments(fixture.db, personaId, NOW).length, 0)
    })

    addEvent(fixture.db, 'evt_c3', 'action_result', iso(NOW_MS - 10 * HOUR), '执行失败', 'evt_c1')
    await test('失败结果归为 unknown，不生成', () => {
      assert.equal(openCommitments(fixture.db, personaId, NOW).length, 0)
    })
  } finally {
    fixture.close()
  }

  fixture = await setup()
  try {
    addSource(fixture.db, 'src_t1', iso(NOW_MS - 6 * HOUR))
    addSource(fixture.db, 'src_t2', iso(NOW_MS - 5 * HOUR))
    addSource(fixture.db, 'src_t3', iso(NOW_MS - 4 * HOUR))
    addTheme(fixture.db, 'art_t1', ['src_t1', 'src_t2', 'src_t3'])
    assert.equal(recurringThemes(fixture.db, personaId, NOW).length, 0, '私聊来源不能建立个人主题')
    const personal = ['src_d1', 'src_d2', 'src_d3']
    for (const id of personal) addSource(fixture.db, id, iso(NOW_MS - HOUR), id, '{}', true)
    addTheme(fixture.db, 'art_desktop', personal)
    addTheme(fixture.db, 'art_restricted', personal, 'restricted')
    const themes = recurringThemes(fixture.db, personaId, NOW)
    await test('反复主题需要三个独立来源', () => {
      assert.equal(themes.length, 1)
      assert.equal(themes[0]?.count, 3)
      assert.ok(themes[0]?.evidenceIds.includes('theme:1:art_desktop'))
      assert.equal(runIntentionTick({ db: fixture.db, now: NOW, personaId }).created, 1)
      const read = () => readLatestIntentionLine(fixture.db, { personaId, personalOnly: true, now: NOW_MS })
      assert.ok(read()?.includes('夜里散步'))
      fixture.db.run(`INSERT INTO artifact_revisions
        (artifact_id,revision,state,statement,confidence,basis_count,independent_evidence_count,disclosure,created_at,updated_at)
        VALUES ('art_desktop',2,'active','已更正','medium',0,0,'public',?,?)`, [NOW, NOW])
      assert.equal(read(), null)
    })

    addSource(fixture.db, 'src_s1', iso(NOW_MS - 3 * HOUR), 'ind:same', JSON.stringify({ disclosure: 'secret' }))
    addSource(fixture.db, 'src_s2', iso(NOW_MS - 2 * HOUR), 'ind:same', JSON.stringify({ disclosure: 'secret' }))
    addSource(fixture.db, 'src_s3', iso(NOW_MS - 1 * HOUR), 'ind:same', JSON.stringify({ disclosure: 'secret' }))
    addTheme(fixture.db, 'art_t2', ['src_s1', 'src_s2', 'src_s3'])
    await test('secret 主题被跳过', () => {
      const next = recurringThemes(fixture.db, personaId, NOW)
      assert.equal(next.some((item) => item.key === 'art_t2'), false)
    })
  } finally {
    fixture.close()
  }

  fixture = await setup()
  try {
    addSource(fixture.db, 'src_i1', iso(NOW_MS - 13 * HOUR))
    await test('13 小时无活动产生空闲关注', () => {
      const idle = idleWindow(fixture.db, personaId, NOW)
      assert.ok(idle)
      assert.deepEqual(idle?.evidenceIds, ['src_i1'])
    })

    addSource(fixture.db, 'src_i2', iso(NOW_MS - 1 * HOUR))
    await test('1 小时前的活动不产生空闲关注', () => {
      assert.equal(idleWindow(fixture.db, personaId, NOW), undefined)
    })
  } finally {
    fixture.close()
  }

  fixture = await setup()
  try {
    const base = iso(NOW_MS - 3 * HOUR)
    addMood(fixture.db, 'happy', 62, iso(NOW_MS - 3 * HOUR), `turn:qq-private-77:${1}`)
    addMood(fixture.db, 'happy', 64, iso(NOW_MS - 2 * HOUR), `turn:qq-private-77:${2}`)
    addMood(fixture.db, 'happy', 66, iso(NOW_MS - 1 * HOUR), `turn:qq-private-77:${3}`)
    const moods = moodEpisodes(fixture.db, personaId, NOW)
    await test('连续三轮同向偏离形成情绪 episode', () => {
      assert.equal(moods.length, 1)
      assert.equal(moods[0]?.sustainedTurns, 3)
      assert.match(moods[0]?.evidenceIds[0] ?? '', /^moodhist:\d+$/)
    })
    void base

    addMood(fixture.db, 'calm', 20, iso(NOW_MS - 3 * HOUR), 'turn:qq-private-77:1')
    addMood(fixture.db, 'calm', 30, iso(NOW_MS - 2 * HOUR), 'turn:qq-private-77:2')
    await test('不足三轮不形成 episode', () => {
      const next = moodEpisodes(fixture.db, personaId, NOW)
      assert.equal(next.some((item) => item.evidenceIds[0]?.startsWith('moodhist:') && next.length > 0 && item.sustainedTurns < 3), false)
    })

    addAffect(fixture.db, 'ct_test', 'tension', 50, iso(NOW_MS - 3 * HOUR))
    addAffect(fixture.db, 'ct_test', 'tension', 55, iso(NOW_MS - 2 * HOUR))
    addAffect(fixture.db, 'ct_test', 'tension', 60, iso(NOW_MS - 1 * HOUR))
    await test('同向高张力形成 Affect episode', () => {
      const affects = affectEpisodes(fixture.db, personaId, NOW)
      assert.equal(affects.length, 1)
      assert.equal(affects[0]?.contactId, 'ct_test')
      assert.equal(affects[0]?.dim, 'tension')
    })
  } finally {
    fixture.close()
  }

  fixture = await setup()
  try {
    addSource(fixture.db, 'src_d1', iso(NOW_MS - 30 * HOUR))
    addSource(fixture.db, 'src_d2', iso(NOW_MS - 1 * HOUR))
    addEvent(fixture.db, 'evt_d1', 'commitment', iso(NOW_MS - 30 * HOUR), '答应整理房间')
    linkEventSource(fixture.db, 'evt_d1', 'src_d1')
    const tick = runIntentionTick({ db: fixture.db, now: NOW, personaId })
    await test('tick 由承诺生成内部意愿', () => {
      assert.equal(tick.created, 1)
      const rows = listIntentions(fixture.db, { personaId })
      assert.equal(rows.length, 1)
      assert.equal(rows[0]?.status, 'internal')
    })

    const intentionId = listIntentions(fixture.db, { personaId })[0]?.intentionId ?? ''
    const revisitAt = iso(NOW_MS + 2 * HOUR)
    await test('defer 事务更新状态并追加事件', () => {
      assert.equal(
        deferIntention(fixture.db, {
          now: NOW,
          intentionId,
          reason: 'timing',
          revisitAt,
          condition: 'baseline-recovered',
        }),
        true,
      )
      const row = getIntention(fixture.db, intentionId)
      assert.equal(row?.status, 'deferred')
      assert.equal(row?.reevaluateAt, Date.parse(revisitAt))
      assert.equal(row?.reevaluateCondition, 'baseline-recovered')
      assert.equal(listIntentionEvents(fixture.db, intentionId).at(-1)?.action, 'deferred')
    })

    await test('重复 defer 不重复记账', () => {
      const before = listIntentionEvents(fixture.db, intentionId).length
      const row = getIntention(fixture.db, intentionId)
      deferIntention(fixture.db, {
        now: NOW,
        intentionId,
        reason: 'timing',
        revisitAt,
        condition: 'baseline-recovered',
      })
      assert.equal(getIntention(fixture.db, intentionId)?.revision, row?.revision)
      assert.equal(listIntentionEvents(fixture.db, intentionId).length, before)
    })

    await test('revisitAt 晚于 TTL 被拒绝', () => {
      const row = getIntention(fixture.db, intentionId)
      const ok = deferIntention(fixture.db, {
        now: NOW,
        intentionId,
        reason: 'late',
        revisitAt: iso((row?.expiresAt ?? NOW_MS) + HOUR),
        condition: 'new-evidence',
      })
      assert.equal(ok, false)
    })

    const line = readLatestIntentionLine(fixture.db, { now: NOW_MS, personaId })
    await test('deferred 不投影为「此刻的念头」', () => {
      assert.equal(line, null)
    })
  } finally {
    fixture.close()
  }

  fixture = await setup()
  try {
    const { db } = fixture
    const projectId = 'plan-project'
    const sessionId = 'plan-session'
    const bindingId = 'plan-binding'
    const generation = 'plan-generation'
    const checkpointAt = iso(NOW_MS - 26 * HOUR)
    const deps = { now: () => checkpointAt }
    ensureProject(db, { projectId, canonicalName: '有据项目', deps })
    bindSession(db, { projectId, bindingId, sessionRef: sessionId, grantGeneration: generation, platform: 'desktop', deps })
    bindSession(db, { projectId, bindingId: 'other-binding', sessionRef: 'other-session', grantGeneration: generation,
      platform: 'desktop', deps })
    const sourceId = 'plan-source'
    const captured = iso(NOW_MS - 27 * HOUR)
    db.run(`INSERT INTO sources
      (source_id, persona_id, platform, channel, origin, kind, text, session_ref, captured_at, created_at)
      VALUES (?, 'main', 'desktop', 'desktop', 'user', 'message', '迁移讨论', ?, ?, ?)`,
    [sourceId, sessionId, captured, captured])
    let trusted = true
    const access = { sessionId, bindingId, generation, isCurrent: () => trusted }
    const revision = (requestId: string, nextSteps: string[], expectedRevision: number, generator = 'manual-v1', branchKey = '') => saveCheckpoint(db, {
      projectId, bindingId, branchKey, mode: 'manual', requestId, payloadHash: requestId, fromSeq: 1, toSeq: 1, expectedRevision,
      algorithmVersion: 'manual-v1', digest: { bodyJson: '{}', sourceIds: [sourceId] },
      revision: { generator, nextSteps, completed: ['已校验'] }, references: [{ itemKey: 'task', sourceId }],
      now: new Date(checkpointAt),
    })
    const checkpoint = revision('first', ['核对迁移回执', '已校验'], 0)
    const planNow = Date.now() + 26 * HOUR
    await test('受信手动项目 Checkpoint 产生尚未完成的项目专属意愿', () => {
      assert.deepEqual(readOpenProjectPlans(db, access).map(plan => plan.statement), ['核对迁移回执'])
      const tick = runIntentionTick({ db, now: iso(planNow), personaId, project: access })
      assert.equal(tick.error, undefined)
      assert.ok(tick.created > 0)
      const item = listIntentions(db, { personaId }).find(row => row.scope === `project:${checkpoint.checkpointId}`)
      assert.equal(item?.type, 'open-plan')
      assert.equal(item?.status, 'internal')
      assert.equal(readProjectPlanIntention(db, access, planNow), '本项目待跟进：核对迁移回执')
      assert.equal(readLatestIntentionLine(db, { now: planNow, personaId, personalOnly: true }), null)
    })
    await test('换会话、过期绑定和当前权限失效均无法读回', () => {
      assert.equal(readProjectPlanIntention(db, { ...access, sessionId: 'other-session', bindingId: 'other-binding' }, planNow), null)
      assert.equal(readProjectPlanIntention(db, { ...access, generation: 'not-current' }, planNow), null)
      trusted = false
      assert.deepEqual(readOpenProjectPlans(db, access), [])
      assert.equal(readProjectPlanIntention(db, access, planNow), null)
      trusted = true
    })
    await test('来源隔离后立即停止使用已保存的计划意愿', () => {
      const grant = intentionGrant(db, access, () => trusted, () => planNow)
      assert.ok(grant?.current() && grant.section.includes('本项目待跟进：核对迁移回执'))
      db.run('INSERT INTO quarantined_sources (source_id,reason,quarantined_at) VALUES (?,?,?)',
        [sourceId, 'fixture revocation', iso(planNow)])
      assert.deepEqual(readOpenProjectPlans(db, access), [])
      assert.equal(readProjectPlanIntention(db, access, planNow), null)
      assert.equal(grant.current(), false)
      db.run('DELETE FROM quarantined_sources WHERE source_id=?', [sourceId])
      assert.equal(readProjectPlanIntention(db, access, planNow), '本项目待跟进：核对迁移回执')
    })
    await test('保存具名分支立即切换计划，隔离同项目其他会话，自动摘要不切换分支', () => {
      const branch = revision('branch', ['核对上线说明'], 0, 'manual-v1', 'release')
      assert.equal(sessionProjectBranch(db, { bindingId, projectId }), 'release')
      assert.equal(sessionProjectBranch(db, { bindingId: 'other-binding', projectId }), '')
      assert.equal(readProjectPlanIntention(db, access, planNow), null)
      assert.deepEqual(readOpenProjectPlans(db, access).map(row => row.statement), ['核对上线说明'])
      runIntentionTick({ db, now: iso(planNow), personaId, project: access })
      assert.equal(readProjectPlanIntention(db, access, planNow), '本项目待跟进：核对上线说明')
      revision('automatic', ['后台摘要'], 0, 'auto', 'third')
      assert.equal(sessionProjectBranch(db, { bindingId, projectId }), 'release')
      revision('finished', [], branch.revision, 'manual-v1', 'release')
      assert.deepEqual(readOpenProjectPlans(db, access), [])
      assert.equal(readProjectPlanIntention(db, access, planNow), null)
    })
    await test('更新 Checkpoint 先隐藏旧意愿，真实新证据再更新', () => {
      revision('second', ['整理验收清单'], checkpoint.revision)
      assert.equal(readProjectPlanIntention(db, access, planNow), null)
      runIntentionTick({ db, now: iso(planNow), personaId, project: access })
      assert.equal(readProjectPlanIntention(db, access, planNow), '本项目待跟进：整理验收清单')
      const retired = listIntentions(db, { personaId, statuses: ['abandoned'] })
      assert.equal(retired.filter(item => item.reasonCode === 'checkpoint-superseded').length, 2)
      assert.equal(unbindSession(db, { bindingId }), true)
      assert.equal(readProjectPlanIntention(db, access, planNow), null)
    })
  } finally {
    fixture.close()
  }
  console.log(`intention-providers: ${passed} 通过`)
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

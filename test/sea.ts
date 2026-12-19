// 意识海场景与下钻的回归测试。
//
// 覆盖四件事：
// 1. 分簇（subject 优先、无 subject 回退 kind）——决定星的落点；
// 2. 新鲜度（recency）——决定星的亮度，只影响观感，不影响排序；
// 3. 弱连（topic 边）——只在跨簇、共享低频词、且该词命中 2–5 个点时连；
// 4. 下钻（buildNodeDetail）——结论的 head/版本/证据/触发事件，事件的来源/触发结论。
//
// 这条测试不打真实 HTTP：路由只是把 buildNodeDetail 的返回值包一层，
// 把纯函数测住，比起一个宿主去点星便宜得多。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, migrate } from '../dist/lib/adapter.js'
import { buildSeaScene, buildSeaSceneV4, seaLayout, resolveSeaWindow } from '../dist/lib/sea.js'
import { buildNodeDetail } from '../dist/lib/node-detail.js'

const tag = 'sea'
let passed = 0
let failed = 0

/** 断言：条件为真才通过；失败时打一行带标签的详情，方便直接定位。 */
function ok(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed += 1
    return
  }
  failed += 1
  console.log(`  FAIL ${label}${detail ? `：${detail}` : ''}`)
}

/** 断言：两个值严格相等（对象先 JSON 化，避免引用比较误判）。 */
function eq(label: string, actual: unknown, expected: unknown): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(label, same, same ? undefined : `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`)
}

/** 断言：调用会抛错（只关心是否抛，不关心消息）。 */
function throws(label: string, fn: () => unknown): void {
  try {
    fn()
    failed += 1
    console.log(`  FAIL ${label}：没有抛错`)
  } catch {
    passed += 1
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-sea-'))
const file = join(dir, 'memory.sqlite3')

let closeDb: (() => void) | null = null
try {
  const opened = await openDatabase({ file, driverPreference: 'auto' })
  const db = opened.db
  closeDb = () => db.close()
  migrate(db, () => undefined)

  // 四个人格结论 + 一条经历：足够同时测分簇、回退、弱连、下钻。
  // 时间跨度故意拉开（11 月 vs 6 月），好让 recency 的差异看得见。
  db.run(
    `INSERT INTO artifacts (artifact_id, persona_id, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`,
    [
      'art_a', 'main', 'fact', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
      'art_b', 'main', 'belief', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z',
      'art_c', 'main', 'belief', '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z',
      'art_d', 'main', 'impression', '2026-11-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z',
    ],
  )
  db.run(
    `INSERT INTO artifact_revisions
       (artifact_id, revision, state, statement, subject_refs, confidence, basis_count,
        independent_evidence_count, disclosure, created_at, updated_at)
     VALUES (?, 1, 'active', ?, ?, 'high', 1, 1, 'public', ?, ?),
            (?, 1, 'active', ?, ?, 'medium', 1, 1, 'public', ?, ?),
            (?, 1, 'active', ?, ?, 'medium', 1, 1, 'public', ?, ?),
            (?, 1, 'active', ?, ?, 'low', 1, 1, 'public', ?, ?)`,
    [
      'art_a', '用户喜欢猫猫', '["user"]', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
      'art_b', '用户最近在学做饭', '["user"]', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z',
      'art_c', '猫猫是很好的谈资', '["topic:猫猫笔记","topic:猫","contact:withheld"]', '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z',
      'art_d', '用户说话很直接', '[]', '2026-11-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z',
    ],
  )

  // 来源与事件：给 art_a 挂一条证据和一个触发事件，供下钻断言。
  db.run(
    `INSERT INTO sources (source_id, persona_id, platform, channel, session_ref, origin, kind, text, captured_at, created_at)
     VALUES ('src_1', 'main', 'dsh-session', 'desktop', 'session-1', 'user', 'message', '我喜欢猫', ?, ?)`,
    ['2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'],
  )
  db.run(
    `INSERT INTO events (event_id, persona_id, kind, type, at, subject_refs, text, confidence, created_at)
     VALUES ('evt_1', 'main', 'interaction', 'conversation', ?, '["user"]', '用户说喜欢猫', 'high', ?)`,
    ['2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'],
  )
  db.run(`INSERT INTO event_sources (event_id, source_id) VALUES ('evt_1', 'src_1')`)
  db.run(
    `INSERT INTO artifact_evidence
       (artifact_id, revision, source_id, relation, quote, confidence, independence_key, created_at)
     VALUES ('art_a', 1, 'src_1', 'supports', '我喜欢猫', 'high', 'session-1:1', ?)`,
    ['2026-11-01T00:00:00.000Z'],
  )
  db.run(
    `INSERT INTO artifact_trigger_events (artifact_id, revision, event_id) VALUES ('art_a', 1, 'evt_1')`,
  )

  const now = Date.parse('2026-11-06T00:00:00.000Z')
  const scene = buildSeaScene(db, { now, artifactLimit: 50, eventLimit: 50 })
  const byId = new Map(scene.nodes.map((node: any) => [node.id, node]))

  // 1. 分簇：同 subject 同簇、名字用 subject 原文；空 subject 回退 kind。
  eq('场景里有四个结论点加一个经历点', scene.nodes.length, 5)
  eq('art_a 落在 user 簇', byId.get('art_a')?.cluster, 'user')
  eq('art_a 的簇名显示为「用户」', byId.get('art_a')?.clusterName, '用户')
  eq('art_c 用 topic:猫 建簇', byId.get('art_c')?.cluster, 'topic:猫')
  eq('art_c 的簇名去掉 topic: 前缀', byId.get('art_c')?.clusterName, '猫')
  eq('主海域确定性选取，保留其余获准主题', byId.get('art_c')?.subjects, ['topic:猫', 'topic:猫猫笔记'])
  eq('art_d 无 subject 进入未分类海域', byId.get('art_d')?.cluster, 'unclassified')
  eq('事件落在 user 簇（事件也认 subject）', byId.get('evt_1')?.cluster, 'user')
  ok('stats 里带 byCluster 计数', (scene.stats.byCluster?.user ?? 0) >= 2, JSON.stringify(scene.stats.byCluster))

  // 1.5 时间与差异元数据：createdAt/revisedAt 只做标记；窗口只过滤当前可读记录。
  eq('结论 createdAt 来自 artifact 首次写入', byId.get('art_a')?.createdAt, '2026-11-01T00:00:00.000Z')
  eq('结论 revisedAt 来自 head revision', byId.get('art_a')?.revisedAt, '2026-11-01T00:00:00.000Z')
  const windowed = buildSeaScene(db, {
    now,
    from: '2026-10-31T00:00:00.000Z',
    to: '2026-11-02T12:00:00.000Z',
    artifactLimit: 50,
    eventLimit: 50,
  })
  eq('窗口只留 11 月 1–2 日的两条结论', windowed.stats.artifacts, 2)
  ok('窗口排除 6 月的旧结论', !windowed.nodes.some((node: any) => node.id === 'art_b'))
  eq('窗口内总数按窗口统计', windowed.stats.totalArtifacts, 2)
  eq('观察窗口不改海域和节点坐标', windowed.nodes.map((node) => [node.id, node.x, node.y, node.z]),
    scene.nodes.filter((node) => windowed.nodes.some((current) => current.id === node.id)).map((node) => [node.id, node.x, node.y, node.z]))
  eq('窗口查询保留同一潮汐范围', windowed.bounds, scene.bounds)
  ok('结论浮于水面，经历沉入水下', (byId.get('art_a')?.y ?? 0) > 0 && (byId.get('evt_1')?.y ?? 0) < 0)
  ok('经历使用类型标签并隐藏原文', byId.get('evt_1')?.label === '交流' && !JSON.stringify(scene).includes('用户说喜欢猫'))
  eq('证据数量以现存独立支持为准', byId.get('art_d')?.weight, 0)
  eq('来源筛选只收到渠道元数据', byId.get('evt_1')?.channels, ['desktop'])
  eq('空窗口参数视为未提供', resolveSeaWindow(new URLSearchParams()), {})
  eq(
    '合法窗口原样返回',
    resolveSeaWindow(new URLSearchParams('from=2026-10-31T00%3A00%3A00.000Z&to=2026-11-02T12%3A00%3A00.000Z')),
    { from: '2026-10-31T00:00:00.000Z', to: '2026-11-02T12:00:00.000Z' },
  )
  throws('非法 from 抛错', () => resolveSeaWindow(new URLSearchParams('from=not-a-date')))
  throws('非法日历值抛错', () => resolveSeaWindow(new URLSearchParams({ from: '2026-02-30T00:00:00Z' })))
  throws('没有显式时区抛错', () => resolveSeaWindow(new URLSearchParams({ from: '2026-11-01T00:00:00' })))
  throws('from 晚于 to 抛错', () =>
    resolveSeaWindow(new URLSearchParams('from=2026-11-03T00%3A00%3A00.000Z&to=2026-11-02T00%3A00%3A00.000Z')),
  )
  const capped = buildSeaScene(db, { now, artifactLimit: 1, eventLimit: 1 })
  eq('截断时显示数=limit', capped.stats.displayedArtifacts, 1)
  eq('截断时总数仍是全量', capped.stats.totalArtifacts, 4)
  ok('显示数小于总数时标 truncated', capped.stats.truncated)
  eq('没有 persona.json 时 instanceKey 为 null', scene.instanceKey, null)
  eq('没有 instanceKey 时关闭差异', scene.diffAvailable, false)
  writeFileSync(
    join(dir, 'persona.json'),
    JSON.stringify({ initialization: { identityHash: 'a'.repeat(64) } }),
  )
  const keyed = buildSeaScene(db, { now })
  ok(
    '有身份哈希时 instanceKey 为 16 位',
    typeof keyed.instanceKey === 'string' && keyed.instanceKey.length === 16,
    String(keyed.instanceKey),
  )
  eq('同一数据实例 key 稳定', keyed.instanceKey, buildSeaScene(db, { now }).instanceKey)
  eq('同一数据实例可做差异', keyed.diffAvailable, true)

  // 2. 新鲜度：新点接近 1，旧点明显更暗，但都留底盘 0.35。
  const fresh = Number(byId.get('art_a')?.recency)
  const old = Number(byId.get('art_b')?.recency)
  ok('新点 recency 接近 1', fresh > 0.9 && fresh <= 1, String(fresh))
  ok('旧点 recency 明显更低', old < 0.55 && old >= 0.35, String(old))
  ok('recency 永远不低于底盘', old >= 0.35, String(old))

  // 3. 弱连：art_a 与 art_c 跨簇共享「猫」，应该有一条 topic 边；
  //    同簇的两颗星不靠 topic 连（那是真关系该干的事）。
  const topicEdges = scene.edges.filter((edge: any) => edge.kind === 'topic')
  const crosses = topicEdges.some(
    (edge: any) => (edge.a === 'art_a' && edge.b === 'art_c') || (edge.a === 'art_c' && edge.b === 'art_a'),
  )
  ok('跨簇共享「猫」连出一条 topic 边', crosses, JSON.stringify(topicEdges))
  const sameCluster = topicEdges.some((edge: any) => {
    const a = byId.get(edge.a)
    const b = byId.get(edge.b)
    return a && b && a.cluster === b.cluster
  })
  ok('topic 边不连同簇的点', !sameCluster)

  // 4. 下钻：结论带 head/版本/证据元数据/触发事件；事件不返回正文与 Source。
  const artifactDetail = buildNodeDetail(db, 'art_a')
  eq('下钻结论返回 artifact 类型', artifactDetail?.kind, 'artifact')
  if (artifactDetail && artifactDetail.kind === 'artifact') {
    eq('head 是最新版本', artifactDetail.head?.revision, 1)
    eq('head 正文可读', artifactDetail.head?.statement, '用户喜欢猫猫')
    eq('版本列表有 1 条', artifactDetail.revisions.length, 1)
    eq('证据只给关系元数据', artifactDetail.evidence[0]?.relation, 'supports')
    eq('证据不返回 Source 正文', (artifactDetail.evidence[0] as unknown as { text?: unknown }).text, undefined)
    eq('触发事件有 1 条', artifactDetail.triggers[0]?.eventId, 'evt_1')
    eq('证据上限不越过 5', artifactDetail.evidence.length <= 5, true)
  }

  const eventDetail = buildNodeDetail(db, 'evt_1')
  eq('下钻事件返回 event 类型', eventDetail?.kind, 'event')
  if (eventDetail && eventDetail.kind === 'event') {
    eq('事件不返回正文', (eventDetail as unknown as { text?: unknown }).text, undefined)
    eq('事件只报来源计数', eventDetail.sources.count, 1)
    eq('事件来源被撤回展示', eventDetail.sources.withheld, true)
    const firstTriggered = eventDetail.triggered[0]
    eq('事件触发结论可读（public）', firstTriggered?.withheld === false && firstTriggered.artifactId, 'art_a')
  }

  // 5. 确定性截断：同一时间的并列项按 artifact_id 升序保留，截断集合可复现。
  db.run(
    `INSERT INTO artifacts (artifact_id, persona_id, kind, created_at, updated_at)
     VALUES ('art_tie_b', 'main', 'fact', ?, ?), ('art_tie_a', 'main', 'fact', ?, ?)`,
    ['2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z'],
  )
  db.run(
    `INSERT INTO artifact_revisions
       (artifact_id, revision, state, statement, subject_refs, confidence, basis_count,
        independent_evidence_count, disclosure, created_at, updated_at)
     VALUES ('art_tie_b', 1, 'active', '并列 b', '[]', 'low', 1, 1, 'public', ?, ?),
            ('art_tie_a', 1, 'active', '并列 a', '[]', 'low', 1, 1, 'public', ?, ?)`,
    ['2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z'],
  )
  const tie = buildSeaScene(db, { artifactLimit: 2, eventLimit: 0 })
  eq(
    '同一时间截断按 artifact_id 升序',
    tie.nodes.map((node: any) => node.id),
    ['art_tie_a', 'art_tie_b'],
  )
  const expanded = buildSeaScene(db)
  eq('旧布局默认兼容，V4 需显式协商', ['', 'layout=3', 'layout=4'].map(q => seaLayout(new URLSearchParams(q))), [3, 3, 4])
  throws('未知布局拒绝', () => seaLayout(new URLSearchParams('layout=5')))
  throws('重复布局拒绝', () => seaLayout(new URLSearchParams('layout=3&layout=4')))
  const current = buildSeaSceneV4(db, { now }, 'one')
  const limited = buildSeaSceneV4(db, { now, artifactLimit: 2 }, 'one')
  eq('同一授权集合含修订与可见边', current.nodes.map(n => n.id), expanded.nodes.map(n => n.id))
  // V5.5 changes topic eligibility only. Check every structural edge and the other stats independently.
  eq('结构关系方向与标签兼容 V3', current.edges.filter(e => e.kind !== 'topic').map(({ why, ...e }) => e),
    expanded.edges.filter(e => e.kind !== 'topic'))
  eq('V4 独立统计实际可见边，其他统计不变', current.stats, { ...expanded.stats, edges: current.edges.length })
  eq('V4 单一共享词不连边', current.edges.some(e => e.kind === 'topic'), false)
  eq('触发事件与结论版本绑定', current.edges.find(e => e.kind === 'trigger')?.why, { aRevision: null, bRevision: 1 })
  ok('仅 V4 具备意识簇与结构化修订', current.layout === 4 && !('islands' in current)
    && current.nodes.every(n => n.kind === 'event' ? n.revision === null : Number.isInteger(n.revision)))
  ok('未分类簇避开中心', current.clusters.some(c => c.key === 'unclassified' && Math.hypot(c.x, c.z) > 200))
  eq('截断保持锚点', limited.nodes, current.nodes.filter(n => limited.nodes.some(item => item.id === n.id)))
  ok('指纹绑定布局与人格', !!current.fingerprint && current.fingerprint.startsWith('sea-v4:')
    && current.fingerprint !== buildSeaSceneV4(db, {}, 'two').fingerprint && limited.fingerprint === current.fingerprint)
  const times = [...new Set(current.nodes.map(node => node.at).filter((at): at is string => !!at))].sort()
  const cursor = times[1]!
  const frame = buildSeaSceneV4(db, { from: cursor, to: cursor }, 'one')
  eq('回溯只有该时刻已授权的记录', frame.nodes.map(node => node.id),
    current.nodes.filter(node => node.at === cursor).map(node => node.id))
  eq('单步前后时刻按当前披露范围计算', frame.adjacent, { previous: times[0], next: times[2] })
  eq('全域无需重查时间邻点', current.adjacent, null)
  eq('人格状态未知时无差异基线', buildSeaSceneV4(db, {}, null).fingerprint, null)
  eq('新增节点不重排旧海域', expanded.islands.filter((island) => scene.islands.some((old) => old.key === island.key))
    .map(({ key, x, z }) => [key, x, z]).sort(),
  scene.islands.map(({ key, x, z }) => [key, x, z]).sort())
  const T = '2026-11-05T01:00:00.000Z'
  for (const [id, kind, state, stanceKey] of [
    ['art_lighthouse', 'stance', 'active', 'stable-stance'], ['art_beacon', 'fact', 'active', null],
    ['art_duplicate', 'stance', 'active', 'duplicate-evidence'], ['art_disputed', 'stance', 'challenged', 'challenged'],
  ]) {
    db.run("INSERT INTO artifacts (artifact_id, persona_id, kind, created_at, updated_at, stance_key) VALUES (?,'main',?,?,?,?)", [id, kind, T, T, stanceKey])
    db.run("INSERT INTO artifact_revisions (artifact_id,revision,state,statement,confidence,disclosure,created_at,updated_at) VALUES (?,1,?,'测试记忆','high','public',?,?)", [id, state, T, T])
    for (const j of [0, 1, 2]) {
      const source = id + '_source_' + j
      db.run("INSERT INTO sources (source_id,persona_id,platform,channel,origin,kind,captured_at,created_at) VALUES (?,'main','dsh-session','desktop','user','message',?,?)", [source, T, T])
      db.run("INSERT INTO artifact_evidence (artifact_id,revision,source_id,relation,independence_key,created_at) VALUES (?,1,?,'supports',?,?)", [id, source, id === 'art_duplicate' ? 'same' : source, T])
    }
  }
  const markers = new Map(buildSeaScene(db).nodes.map((node) => [node.id, node]))
  eq('可信生效的立场带灯塔及三条支持证据', [markers.get('art_lighthouse')?.marker, markers.get('art_lighthouse')?.weight], ['lighthouse', 3])
  eq('有三条独立支持的普通结论带信标', markers.get('art_beacon')?.marker, 'beacon')
  eq('重复来源键只能支持一次', [markers.get('art_duplicate')?.marker, markers.get('art_duplicate')?.weight], ['memory', 1])
  eq('争议立场不会获得灯塔', [markers.get('art_disputed')?.marker, markers.get('art_disputed')?.disputed], ['memory', true])

  db.exec(`
    INSERT INTO sources(source_id,persona_id,platform,channel,origin,kind,text,quoted_source_refs,captured_at,created_at)
      VALUES ('src_private','main','qq','private','user','message','hidden','[]','${T}','${T}'),
             ('src_quoted','main','dsh-session','desktop','user','message','quoted','["src_private"]','${T}','${T}');
    INSERT INTO events(event_id,persona_id,kind,type,at,text,created_at)
      VALUES ('evt_quote','main','interaction','conversation','${T}','引用','${T}'),
             ('evt_blocked','main','interaction','conversation','${T}','触发','${T}');
    INSERT INTO event_sources VALUES ('evt_quote','src_quoted'),('evt_blocked','src_1');
    INSERT INTO artifact_evidence(artifact_id,revision,source_id,relation,independence_key,created_at)
      VALUES ('art_b',1,'src_quoted','supports','quoted','${T}');
    INSERT INTO artifact_trigger_events VALUES ('art_b',1,'evt_blocked');
  `)
  const guarded = buildSeaScene(db, { now })
  for (const id of ['art_b', 'evt_quote', 'evt_blocked']) {
    eq('引用私聊及受限结论关联事件从场景排除 ' + id, guarded.nodes.some(node => node.id === id), false)
    eq('深潜同步排除 ' + id, buildNodeDetail(db, id), null)
  }
  for (const [id, text, disclosure] of [
    ['primary', '核桃 花生 2026', 'public'], ['second', '花生 核桃 2026', 'public'],
    ['repeated', '核桃 核桃 2026', 'public'], ['secret', '核桃 花生 2026', 'restricted'],
    ['single', '图书馆', 'public'], ['single2', '图书馆', 'public'],
  ]) {
    db.run("INSERT INTO artifacts (artifact_id,persona_id,kind,created_at,updated_at) VALUES (?,'main','fact',?,?)",
      [id, T, T])
    db.run("INSERT INTO artifact_revisions (artifact_id,revision,state,statement,subject_refs,disclosure,created_at,updated_at) VALUES (?,1,'active',?,?,?,?,?)",
      [id, text, JSON.stringify(['topic:' + id]), disclosure, T, T])
  }
  const topics = buildSeaSceneV4(db, { now }, 'one').edges.filter(e => e.kind === 'topic')
  const related = topics.filter(e => ['primary', 'second', 'repeated', 'secret'].includes(e.a) ||
    ['primary', 'second', 'repeated', 'secret'].includes(e.b))
  eq('仅两个共同实词形成弱关联，过滤数字、重复与受限节点', related.map(e => [e.a, e.b].sort()), [['primary', 'second']])
  eq('理由可定位两个端点的修订', related[0]?.why, { aRevision: 1, bRevision: 1, terms: ['花生', '核桃'] })
  eq('中文单词不能按相邻双字窗凑两次', topics.some(e => [e.a, e.b].includes('single')), false)
  eq('未知 id 返回 null（路由转 404）', buildNodeDetail(db, 'art_missing'), null)
  eq('空 id 返回 null', buildNodeDetail(db, ''), null)
} catch (error) {
  failed += 1
  console.log(`  FAIL 抛异常：${error instanceof Error ? error.stack : String(error)}`)
} finally {
  try {
    closeDb?.()
  } catch {
    // 已关闭或连接失效：不影响断言结果。
  }
  rmSync(dir, { recursive: true, force: true })
}

console.log(`[${tag}] ${passed} 通过 ${failed} 失败`)
if (failed > 0) process.exitCode = 1

// Diary v1 存储层（P2 Completion Batch 阶段 5，schema v18）。
//
// 验收口径：
// - 一条日记一个稳定身份：(persona, scope_key, local_date) 唯一；
// - 版本 append-only：同 content_hash 重跑不新增，变更才追加 version+1；
// - 时区换算不依赖机器本地时区；
// - head 正文写进 fts_index（kind='diary'），且与 fts_rowids 一一对应；
// - 壳/版本/FTS 同事务：失败一起回滚。
//
// 跑法：node test/diary-store.ts（需要先 npm run build）
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, migrate } from '../dist/lib/adapter.js'
import { Core } from '../dist/lib/store.js'
import { SCOPED_DIARY_ALGORITHM } from '../packages/core/dist/diary-visibility.js'
import { attachDiaryEvidence } from './helpers/diary-evidence.ts'
import {
  deleteDiary,
  diaryScopeKey,
  listDiaries,
  loadDiaryByKey,
  readDiary,
  resolveDiaryDate,
  upsertDiary,
} from '../dist/lib/diary-store.js'

let passed = 0
let failed = 0
function ok(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
  }
}
function eq(label: string, actual: unknown, expected: unknown): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(label, same, same ? undefined : { actual, expected })
}
function throws(label: string, fn: () => unknown, code?: string): void {
  try {
    fn()
    ok(label, false, { threw: false })
  } catch (error) {
    const actual = (error as { code?: string }).code
    ok(label, code === undefined || actual === code, { actual, expected: code })
  }
}

const dir = mkdtempSync(join(tmpdir(), 'psyche-diary-store-'))
const log = { info() {}, debug() {}, warn() {}, error() {} }
const opened = await openDatabase({ file: join(dir, 'memory.sqlite3'), driverPreference: 'auto', logger: log })
const db = opened.db
migrate(db, log)

console.log('\n[Diary Store] schema v18')

eq('schema 版本是 66', Number((db.get('PRAGMA user_version') as { user_version?: number }).user_version ?? 0), 66)
const tables = db.all<{ name: string }>(
  `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'fts_index%' AND name NOT LIKE 'sqlite_%'`,
)
eq('当前 101 张业务表齐全，包含网页预约', tables.length, 101)

const now = '2026-11-09T12:00:00.000Z'
const scope = { contactId: 'ct_diary_a', platform: 'desktop', surface: 'personal' } as const
const core = new Core({ db, dataDir: dir, logger: log })
db.run(`INSERT INTO events(event_id,persona_id,kind,type,at,text,subject_refs,created_at)
  VALUES ('evt_a','main','interaction','conversation',?,'今天喝了乌龙茶','["ct_diary_a"]',?)`, [now, now])
await attachDiaryEvidence(core, db, { eventId: 'evt_a', text: '今天喝了乌龙茶', at: now })
for (const id of ['art_left', 'art_right']) {
  db.run("INSERT INTO artifacts(artifact_id,persona_id,kind,created_at,updated_at) VALUES (?,'main','fact',?,?)", [id, now, now])
  db.run(`INSERT INTO artifact_revisions(artifact_id,revision,statement,state,disclosure,subject_refs,confidence,basis_count,independent_evidence_count,created_at,updated_at)
    VALUES (?,1,?,'active','public','["ct_diary_a"]','medium',1,1,?,?)`, [id, id, now, now])
  await attachDiaryEvidence(core, db, { artifactId: id, text: id, at: now })
}
db.run(`INSERT INTO tension_versions
  (tension_id,version,pair_key,left_artifact_id,left_revision,left_kind,left_state,left_statement,left_subjects,
    right_artifact_id,right_revision,right_kind,right_state,right_statement,right_subjects,kind,origin,status,severity,basis,opened_at,opened_by,changed_at,changed_by,algorithm_version)
  VALUES ('ten_a',1,'art_left#1|art_right#1','art_left',1,'fact','active','左','["ct_diary_a"]',
    'art_right',1,'fact','active','右','["ct_diary_a"]','normative','clash','open','medium','{}',?,'core',?,'core','tension-v1')`, [now, now])

const first = upsertDiary(db, {
  scope,
  localDate: '2026-11-09',
  periodStart: Date.parse('2026-11-08T16:00:00.000Z'),
  periodEnd: Date.parse('2026-11-09T16:00:00.000Z'),
  timezone: 'Asia/Shanghai',
  body: '2026-11-09 · 你和 ct_diary_a\n\n【这一天】\n- 09:12 你说：「今天喝了乌龙茶」 [evt_a]',
  sourceRefs: [{ refType: 'event', refId: 'evt_a', refRevision: null }],
  algorithmVersion: SCOPED_DIARY_ALGORITHM,
  contentHash: 'hash-1',
  sourceDigest: 'digest-1',
  now,
})
ok('首次写入 created=true', first.created === true && first.updated === false)
eq('首次版本是 1', first.version, 1)

const head = readDiary(db, first.diaryId, null, scope)
ok('读回 head 有正文', head?.version?.body.includes('乌龙茶') === true)
eq('head_version 是 1', head?.diary.headVersion, 1)
eq('来源引用被保存', head?.version?.sourceRefs[0]?.refId, 'evt_a')

const again = upsertDiary(db, {
  scope,
  localDate: '2026-11-09',
  periodStart: Date.parse('2026-11-08T16:00:00.000Z'),
  periodEnd: Date.parse('2026-11-09T16:00:00.000Z'),
  timezone: 'Asia/Shanghai',
  body: '正文变了但 hash 没变不该新增',
  sourceRefs: [{ refType: 'event', refId: 'evt_a', refRevision: null }],
  algorithmVersion: SCOPED_DIARY_ALGORITHM,
  contentHash: 'hash-1',
  sourceDigest: 'digest-1',
  now,
})
ok('同 hash 重跑不新增版本', again.updated === false && again.version === 1)
eq('同 hash 重跑仍只有一条壳', listDiaries(db, { contactId: 'ct_diary_a', access: scope }).length, 1)

const second = upsertDiary(db, {
  scope,
  localDate: '2026-11-09',
  periodStart: Date.parse('2026-11-08T16:00:00.000Z'),
  periodEnd: Date.parse('2026-11-09T16:00:00.000Z'),
  timezone: 'Asia/Shanghai',
  body: '2026-11-09 · 你和 ct_diary_a\n\n【这一天】\n- 09:12 你说：「今天喝了乌龙茶」 [evt_a]\n\n【还没落定】\n- 一件事没对上 [ten_a]',
  sourceRefs: [{ refType: 'event', refId: 'evt_a', refRevision: null }, { refType: 'tension', refId: 'ten_a', refRevision: 1 }],
  tensionRefs: ['ten_a'],
  algorithmVersion: SCOPED_DIARY_ALGORITHM,
  contentHash: 'hash-2',
  sourceDigest: 'digest-2',
  now,
})
ok('内容变化追加版本 2', second.updated === true && second.version === 2)
eq('head 指向版本 2', readDiary(db, first.diaryId, null, scope)?.diary.headVersion, 2)
eq('仍具证据权限的旧版本正文可读', readDiary(db, first.diaryId, 1, scope)?.version?.contentHash, 'hash-1')
eq('tension_refs 被保存', readDiary(db, first.diaryId, null, scope)?.version?.tensionRefs, ['ten_a'])
eq('没有受众授权时不读取正版本', readDiary(db, first.diaryId), null)

console.log('\n[Diary Store] Scope 与唯一键')

eq('Contact scope key', diaryScopeKey({ contactId: 'ct_a' }), 'contact:ct_a')
eq('Room scope key', diaryScopeKey({ roomId: 'rm_a' }), 'room:rm_a')
eq('Global scope key', diaryScopeKey({}), 'global')
throws('Contact 与 Room 同时给 → 拒绝', () => diaryScopeKey({ contactId: 'ct_a', roomId: 'rm_a' }), 'E_VALIDATION')

const globalFirst = upsertDiary(db, {
  scope: {},
  localDate: '2026-11-09',
  periodStart: 0,
  periodEnd: 1,
  timezone: 'Asia/Shanghai',
  body: '全局日记',
  sourceRefs: [],
  algorithmVersion: 'diary-v1',
  contentHash: 'g-1',
  sourceDigest: 'g-1',
  now,
})
const globalAgain = upsertDiary(db, {
  scope: {},
  localDate: '2026-11-09',
  periodStart: 0,
  periodEnd: 1,
  timezone: 'Asia/Shanghai',
  body: '全局日记（改了）',
  sourceRefs: [],
  algorithmVersion: 'diary-v1',
  contentHash: 'g-2',
  sourceDigest: 'g-2',
  now,
})
ok('同日期同 scope 复用同一条壳', globalFirst.diaryId === globalAgain.diaryId)
eq('不同 scope 各自独立', loadDiaryByKey(db, 'global', '2026-11-09')?.diaryId, globalFirst.diaryId)

console.log('\n[Diary Store] 时区换算')

const shanghai = resolveDiaryDate(new Date('2026-11-09T15:59:59.000Z'), 'Asia/Shanghai')
eq('15:59Z 仍是 11-09（东八区 23:59）', shanghai.localDate, '2026-11-09')
const shanghaiLate = resolveDiaryDate(new Date('2026-11-09T16:00:00.000Z'), 'Asia/Shanghai')
eq('16:00Z 变成 11-10（东八区 00:00）', shanghaiLate.localDate, '2026-11-10')
eq('11-09 的区间起点是 11-08T16:00Z', shanghai.periodStart, Date.parse('2026-11-08T16:00:00.000Z'))
eq('11-09 的区间长度约 24 小时', Math.round((shanghai.periodEnd - shanghai.periodStart) / 3_600_000), 24)
const utc = resolveDiaryDate(new Date('2026-11-09T23:30:00.000Z'), 'UTC')
eq('UTC 时区仍是 11-09', utc.localDate, '2026-11-09')

console.log('\n[Diary Store] FTS 映射与删除')

const ftsRows = db.all<{ kind: string; ref_id: string }>(
  `SELECT kind, ref_id FROM fts_index WHERE kind = 'diary'`,
)
ok('diary 正文进了 fts_index', ftsRows.some((row) => row.ref_id === first.diaryId))
const mapRows = db.all<{ kind: string; ref_id: string }>(
  `SELECT kind, ref_id FROM fts_rowids WHERE kind = 'diary'`,
)
ok('fts_rowids 有对应映射', mapRows.some((row) => row.ref_id === first.diaryId))

ok('删除日记返回 true', deleteDiary(db, first.diaryId) === true)
ok('删除后读不回', readDiary(db, first.diaryId, null, scope) === null)
eq('删除后 FTS 行也没了', db.all(`SELECT rowid FROM fts_index WHERE kind = 'diary' AND ref_id = ?`, [first.diaryId]).length, 0)

db.close()
rmSync(dir, { recursive: true, force: true })
console.log(`\n[Diary Store] ${passed} 通过 ${failed} 失败`)
if (failed > 0) process.exit(1)

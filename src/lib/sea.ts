import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Db } from './adapter.js'
import { parseIsoInstant } from './store.js'
import { seaEventVisible, seaHeadJoin, seaHeadVisible, seaIndependentEvidence, seaSubjects } from './sea-visibility.js'
import { fingerprint } from './sea-diff.js'

/** 七种节点：六种结论（与 salience 的 kind 一致）+ 经历（event）。 */
export type SeaNodeKind = 'fact' | 'belief' | 'impression' | 'stance' | 'relationship' | 'procedure' | 'event'

/**
 * 海里的一个点。
 *
 * `x/y/z` 是**世界坐标**，由 `anchorOf` 按 id 哈希算出：同一个 id 永远同一处，
 * 所以两次请求的位置可以直接比较（新增点才是真新增）。`weight` 决定前端亮度/半径。
 */
export interface SeaNode {
  revision?: number | null
  recallStage?: import('./injection-routes.js').SeaRecallStage
  id: string
  kind: SeaNodeKind
  label: string
  at: string | null
  /** 独立证据数（事件恒为 1），决定点的半径。 */
  weight: number
  /** 世界坐标（三维，量级 ±500），同一 id 永远同一处。 */
  x: number
  y: number
  z: number
  /**
   * 所属簇的 key：优先是 `subject_refs` 的第一个值（关于谁/什么），
   * 没有 subject 时退回 kind（事实/看法/经历…），簇数超限时归 'other'。
   */
  cluster: string
  /** 簇的显示名（subject 原值截断、kind 的中文名、或「其他」）。 */
  clusterName: string
  /** 这个点具体关于谁/什么（无 subject 时为空）。 */
  subject: string | null
  subjects: string[]
  channels: string[]
  marker: 'lighthouse' | 'beacon' | 'memory' | 'event'
  reason: string
  state: string
  disputed: boolean
  /** 首次写入时间；用于“新增”判断，不参与坐标。 */
  createdAt: string | null
  /** 最近一次修订时间；用于“更新”判断，不参与坐标。 */
  revisedAt: string | null
  /**
   * 新鲜度 0–1：`0.35 + 0.65·exp(-days/90)`，按 `at` 距现在算。
   * 越新越亮；没有时间戳时给 0.35（最暗但可见）。前端直接拿它乘亮度。
   */
  recency: number
  /** 事件节点带类型，结论节点带状态，前端做图例用。 */
  meta: string
}

/**
 * 五种边，前四种各对应库里的一张真关系表（不是相似度猜的），最后一种是弱连：
 * - `trigger`：events ──▶ artifacts（artifact_trigger_events，事件触发了结论）
 * - `relation`：artifacts ──▶ artifacts（artifact_relations：supersedes / contradicts / tensionWith / relatedTo）
 * - `lineage`：artifacts ──▶ artifacts（artifact_lineage：derivedFrom / revisedFrom / splitFrom）
 * - `caused`：events ──▶ events（event_relations）
 * - `topic`：任意两个点（跨簇共享少见词，`TOPIC_*` 有上限，见 `buildTopicEdges`）
 */
export type SeaEdgeKind = 'trigger' | 'relation' | 'lineage' | 'caused' | 'topic'

/** 一条边。`a` / `b` 都是节点 id，方向按上表；`score` 是固定权重（见 `EDGE_SCORE`）。 */
export interface SeaEdge {
  a: string
  b: string
  kind: SeaEdgeKind
  label: string
  why?: { aRevision: number | null; bRevision: number | null; terms?: [string, string] }
  /** 0–1，前端换算成线的透明度。 */
  score: number
}

/**
 * 一次海景渲染的全部数据。
 *
 * 只返回能画的那一屏：超限的节点不返回，但 `stats.truncated` 与 `note` 会说明
 * 「库里还有更早的记忆没画」，避免用户以为记忆真的只有这些。
 */
export interface SeaScene {
  ok: true
  /** 不透明数据实例标识；无法可靠识别时为 null。 */
  instanceKey: string | null
  /** 为 false 时客户端不得显示“新增/更新”标记。 */
  diffAvailable: boolean
  fingerprint: string | null
  layout: 3
  islands: SeaIsland[]
  nodes: SeaNode[]
  edges: SeaEdge[]
  stats: {
    artifacts: number
    events: number
    edges: number
    byKind: Record<string, number>
    /** 每个簇（subject / kind / other）有多少点，前端画图例用。 */
    byCluster: Record<string, number>
    truncated: boolean
    /** 权限与时间窗口内、截断前的总数。 */
    totalArtifacts: number
    totalEvents: number
    displayedArtifacts: number
    displayedEvents: number
    /** 最早/最晚记忆的时间戳，前端算跨度天数。 */
    span: { from: string | null; to: string | null }
  }
  bounds: SeaSpan
  note: string
}

/**
 * 渲染参数（全部可选，默认值见下面三个常量）。
 *
 * 三个值都是**上限**：`artifactLimit` / `eventLimit` 控制这一屏画多少点，
 * `labelChars` 控制标签截断长度（事件标签再乘 0.7，因为事件多、字要更短）。
 */
export interface SeaOptions {
  artifactLimit?: number
  eventLimit?: number
  labelChars?: number
  /** 可选观察窗口（ISO）；按 revisedAt/at 过滤当前可读记录，不是历史快照。 */
  from?: string
  to?: string
  /** 算新鲜度用的「现在」（毫秒）；不传取 Date.now()，测试可注入固定时钟。 */
  now?: number
}

/** 默认最多画多少条结论（head 版本）。再多前端就糊成一片，且查询本身开始变慢。 */
const DEFAULT_ARTIFACT_LIMIT = 420
/** 默认最多画多少条经历。事件比结论多得多，所以给的数量更大。 */
const DEFAULT_EVENT_LIMIT = 600
/** 结论标签默认截断到多少字符（按显示宽度算的近似值，不是字节数）。 */
const DEFAULT_LABEL_CHARS = 90

/** 一整圈（2π），方位角取样时用。 */
const TAU = Math.PI * 2

/**
 * 各类边的固定权重（0–1），前端换算成线的不透明度。
 *
 * 值只表达「这条关系有多确定」：`relation`（明确写下的关系）最实，`trigger` 次之，
 * `caused` 最虚（事件因果常是推断出来的）。改这些数字会直接改变画面观感，别随手调。
 */
const EDGE_SCORE: Record<SeaEdgeKind, number> = {
  trigger: 0.42,
  relation: 0.6,
  lineage: 0.5,
  caused: 0.34,
  // 弱连：只表示「两段记忆共享一个少见词」，比任何真关系都虚，所以给最低的分数。
  topic: 0.26,
}

/** 弱连的数量上限：再多线就会盖住点本身。 */
const TOPIC_EDGE_LIMIT = 300

/** 一个词最多出现在几个点上才算「少见」；超过它说明太常见（如「用户」「今天」），连了没意义。 */
const TOPIC_TOKEN_MAX_NODES = 5

/** 最少出现在几个点上才连（只出现一次的词连不出边）。 */
const TOPIC_TOKEN_MIN_NODES = 2

/** 中文里几乎每句都出现、不该当主题词的双字组合。 */
const TOPIC_STOPWORDS = new Set([
  '今天', '现在', '这个', '那个', '什么', '一个', '我们', '他们', '你们', '自己',
  '可以', '就是', '因为', '所以', '但是', '如果', '没有', '已经', '还是', '这样',
  '那样', '时候', '东西', '事情', '一样', '知道', '觉得', '应该', '需要', '用户',
  '的话', '不要', '不是', '一样', '可能', '喜欢', '有点', '真的', '开始', '一下',
])

/** 新鲜度衰减的半衰期（天）：90 天后约剩 0.35 + 0.65·e^-1 ≈ 0.59。 */
const RECENCY_HALF_LIFE_DAYS = 90

/** 没有时间戳的点给这个值：可见但明显偏暗。 */
const RECENCY_FLOOR = 0.35

/**
 * FNV-1a 32 位哈希。
 *
 * 用它给坐标定位：稳定（同串永远同值）、够快、不需要加密强度。
 * `Math.imul` 保证 32 位乘法不丢精度；最后 `>>> 0` 转成无符号数，避免负数影响取模。
 */
function hash32(text: string): number {
  let h = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    h ^= text.charCodeAt(index)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * 把任意 key 映射成 [0, 1) 的确定性伪随机数。
 *
 * 取模 100000 是为了让低位的相关性不那么明显；这里**不是**密码学随机，
 * 但足以让不同 id 的落点看起来自然散开。
 */
function rand(key: string): number {
  return (hash32(key) % 100000) / 100000
}

/** 内建 subject 的中文名（`user` / `self` 这类由 Core 生成，不是业务中文）。 */
const SUBJECT_LABELS = new Map([['user', '用户'], ['self', '自己'], ['unclassified', '未分类海域']])

/**
 * 把 `subject_refs` 的 JSON 串解析成字符串数组。
 * 坏数据（null / 非数组 / 元素不是字符串）一律当空，不抛：一个脏字段不该让整片海空掉。
 */
function subjectName(key: string): string {
  const known = SUBJECT_LABELS.get(key)
  if (known) return known
  const clean = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
  return clip(clean, 16) || key
}

/**
 * 新鲜度：`0.35 + 0.65·exp(-days/90)`。
 * 没有时间戳（或时间戳坏了）时给 0.35——可见，但一眼能看出「不知道多久以前」。
 */
function recencyOf(at: string | null, now: number): number {
  if (!at) return RECENCY_FLOOR
  const time = Date.parse(at)
  if (!Number.isFinite(time)) return RECENCY_FLOOR
  const days = Math.max(0, (now - time) / 86400000)
  return round3(RECENCY_FLOOR + (1 - RECENCY_FLOOR) * Math.exp(-days / RECENCY_HALF_LIFE_DAYS))
}

/**
 * 把一句话切成「主题词」：中文按 2 字滑窗，英文/数字按整词（≥3 字符）。
 * 为什么不用分词：没有词典依赖，2 字组合对中文够用；太常见的组合由 `TOPIC_STOPWORDS`
 * 和「最多出现在 5 个点」两道闸挡掉。
 */
function topicTokens(label: string): string[] {
  const cleaned = label.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')
  const out = new Set<string>()
  for (const piece of cleaned.split(' ')) {
    if (!piece) continue
    if (/^[a-z0-9]+$/.test(piece)) {
      if (piece.length >= 3) out.add(piece)
      continue
    }
    for (let index = 0; index + 2 <= piece.length; index += 1) out.add(piece.slice(index, index + 2))
  }
  return [...out]
}

// V4 uses disjoint word segments. Sliding windows of one phrase are not
// independent signals. Only inspect the already-visible clipped label.
function visibleTopicWords(label: string, tokenizer: Intl.Segmenter): string[] {
  const words = new Set<string>()
  for (const part of tokenizer.segment(label.slice(0, DEFAULT_LABEL_CHARS).toLowerCase())) {
    const word = part.segment
    if (!part.isWordLike || !/^[\p{L}\p{N}]+$/u.test(word) || !/\p{L}/u.test(word)) continue
    if (Array.from(word).length < (/\p{Script=Han}/u.test(word) ? 2 : 3) || word.length > 24) continue
    words.add(word)
  }
  return [...words]
}

/**
 * 跨簇联想。V3 保留单个少见词，V4 要求至少两个不同的共同词。
 *
 * 三条闸（照 3d-memory-sea / 星汐的经验）：
 * 1. 词必须出现在 2–5 个点之间——只出现一次连不出边，出现太多次说明是口头禅；
 * 2. 只在**不同簇**之间连——同簇已经有真关系边，再连一遍只会缠成一团；
 * 3. 全图最多 300 条，且频次低的词先连（低频词才真有区分度）。
 *
 * 参数 `clusterOf` 按节点 id 反查簇 key；`pushEdge` 负责去重与两端都在屏上的校验。
 */
function buildTopicEdges(
  nodes: readonly SeaNode[],
  clusterOf: (id: string) => string,
  pushEdge: (a: string, b: string, kind: SeaEdgeKind, label: string, terms?: [string, string]) => void,
  layout: 3 | 4,
): void {
  if (layout === 4 && typeof Intl.Segmenter !== 'function') return
  const tokenizer = layout === 4 ? new Intl.Segmenter('zh-CN', { granularity: 'word' }) : null
  const tokenNodes = new Map<string, string[]>()
  for (const node of nodes) {
    for (const token of tokenizer ? visibleTopicWords(node.label, tokenizer) : topicTokens(node.label)) {
      if (TOPIC_STOPWORDS.has(token)) continue
      const list = tokenNodes.get(token)
      if (list) list.push(node.id)
      else tokenNodes.set(token, [node.id])
    }
  }
  const entries = [...tokenNodes.entries()]
    .filter(([, ids]) => ids.length >= TOPIC_TOKEN_MIN_NODES && ids.length <= TOPIC_TOKEN_MAX_NODES)
    .sort((a, b) => a[1].length - b[1].length || a[0].localeCompare(b[0]))
  const pairs = new Set<string>()
  const firstWord = new Map<string, string>()
  let made = 0
  for (const [token, ids] of entries) {
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        if (made >= TOPIC_EDGE_LIMIT) return
        const a = ids[i]
        const b = ids[j]
        // 同簇不画：真正的结构关系已经由 trigger/relation/lineage 表达了。
        if (clusterOf(a) === clusterOf(b)) continue
        const key = JSON.stringify(a < b ? [a, b] : [b, a])
        if (pairs.has(key)) continue
        if (layout === 4) {
          const first = firstWord.get(key)
          if (!first) { firstWord.set(key, token); continue }
          pushEdge(a, b, 'topic', first + '、' + token, [first, token])
        } else pushEdge(a, b, 'topic', token)
        pairs.add(key)
        made += 1
      }
    }
  }
}

/**
 * 簇心：所有簇 key 按斐波那契球面均匀铺开（簇与簇之间在三维里分开）。
 *
 * 顺序必须**稳定**：固定 kind（KIND_ORDER）先排，其余（subject / other）按字典序，
 * 这样同一张库重复请求得到完全一样的形状；新增一个 subject 只会多一个球面方向，
 * 不会让已有簇的位置整体洗牌。参数 `keys`：库里出现过的簇 key；返回：key → 簇心坐标。
 */
function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/**
 * 标签截断：先把换行/连续空白压成一个空格，再按**字符数**截断（不是字节）。
 *
 * 参数：`text` 原文；`chars` 上限。返回：不超限的原样，超限的加「…」。
 * 注意是 `slice` 字符而非按宽度折行：中文宽度差不影响「够不够短」这个用途。
 */
function clip(text: string, chars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > chars ? `${flat.slice(0, chars)}…` : flat
}

/** 结论查询的行形状（`revision` 是 head 版本，不是全部历史）。 */
interface SeaSpan {
  from: string | null
  to: string | null
}

interface SeaIsland {
  key: string
  name: string
  x: number
  z: number
  memories: number
  events: number
}

interface ArtifactRow {
  artifact_id: string
  kind: SeaNodeKind
  revision: number
  state: string
  statement: string
  subject_refs: string
  independent: number
  created_at: string
  artifact_created_at: string
  trusted_stance: number
  contradicted: number
  channels: string | null
}

interface EventRow {
  event_id: string
  type: string
  subject_refs: string
  at: string
  channels: string | null
}

export function resolveSeaWindow(params: URLSearchParams): { from?: string; to?: string } {
  const read = (key: string): string | undefined => {
    const values = params.getAll(key)
    if (values.length > 1) throw new Error('时间参数重复')
    if (!values[0]) return undefined
    const time = parseIsoInstant(values[0])
    if (time === null) throw new Error((key === 'from' ? '开始' : '结束') + '时间无效')
    return new Date(time).toISOString()
  }
  const from = read('from')
  const to = read('to')
  if (from && to && from > to) throw new Error('开始时间晚于结束时间')
  return { from, to }
}

export function dataInstanceKey(db: Db): string | null {
  try {
    const real = realpathSync(db.file)
    const stat = statSync(real, { bigint: true })
    if (stat.ino === 0n || stat.dev === 0n) return null
    const personaFile = join(dirname(real), 'persona.json')
    if (!existsSync(personaFile)) return null
    const persona = JSON.parse(readFileSync(personaFile, 'utf8')) as {
      initialization?: { identityHash?: unknown }
    }
    const identityHash = persona.initialization?.identityHash
    if (typeof identityHash !== 'string' || identityHash.length === 0) return null
    return createHash('sha256')
      .update(`sea-v3-personal\n${real}\n${stat.dev}\n${stat.ino}\n${stat.birthtimeMs}\n${identityHash}`)
      .digest('hex')
      .slice(0, 16)
  } catch {
    return null
  }
}


const EVENT_LABEL: Record<string, string> = {
  conversation: '交流', agreement: '达成共识', commitment: '承诺事件', conflict: '冲突',
  correction: '修正', refusal: '拒绝', action_result: '行动结果', contradiction_detected: '发现矛盾',
  stance_revised: '立场修订', review_result: '复核结果', fact_learned: '习得事实',
}

export function seaLayout(params: URLSearchParams): 3 | 4 {
  const layouts = params.getAll('layout')
  if (!layouts.length) return 3
  if (layouts.length !== 1 || !['3', '4'].includes(layouts[0]!)) throw new Error('未知的意识海布局，请更新插件')
  return layouts[0] === '4' ? 4 : 3
}

export interface SeaSceneV4 extends Omit<SeaScene, 'layout' | 'islands'> {
  layout: 4
  clusters: SeaIsland[]
  core: 'locked' | 'unknown'
  adjacent: { previous: string | null; next: string | null } | null
}

function islandOf(key: string, layout: 3 | 4): SeaIsland {
  const angle = rand('sea/azimuth/' + key) * TAU
  const distance = layout === 3 && key === 'unclassified' ? 0 : 220 + rand('sea/radius/' + key) * 490
  const name = layout === 4 && key === 'unclassified' ? '未分类' : subjectName(key)
  return { key, name, x: round3(Math.cos(angle) * distance),
    z: round3(Math.sin(angle) * distance), memories: 0, events: 0 }
}

function anchorOf(id: string, island: SeaIsland, event: boolean): Pick<SeaNode, 'x' | 'y' | 'z'> {
  const azimuth = rand(id + '/angle') * TAU
  const distance = event ? 76 + rand(id + '/distance') * 120 : 16 + Math.sqrt(rand(id + '/distance')) * 57
  return {
    x: round3(island.x + Math.cos(azimuth) * distance),
    y: round3(event ? -30 - rand(id + '/depth') * 100 : 5 + rand(id + '/height') * 15),
    z: round3(island.z + Math.sin(azimuth) * distance),
  }
}

export function buildSeaScene(db: Db, options: SeaOptions = {}): SeaScene {
  return readSeaScene(db, options, 3)
}

export function buildSeaSceneV4(db: Db, options: SeaOptions, persona: string | null): SeaSceneV4 {
  const { islands, ...scene } = readSeaScene(db, options, 4)
  const identity = persona && scene.instanceKey
    ? createHash('sha256').update(JSON.stringify([scene.instanceKey, persona])).digest('hex') : null
  const adjacent = options.from && options.from === options.to ? seaAdjacent(db, options.from) : null
  return { ...scene, layout: 4, clusters: islands, adjacent, core: persona ? 'locked' : 'unknown',
    fingerprint: identity ? 'sea-v4:' + identity : null, diffAvailable: identity !== null }
}

// A replay cursor is a time, never a saved list of historical IDs or evidence.
function seaAdjacent(db: Db, cursor: string): { previous: string | null; next: string | null } {
  const row = db.get<{ previous: number | null; next: number | null }>(
    `WITH visible(t) AS (
        SELECT julianday(r.created_at) FROM artifacts a ${seaHeadJoin('a', 'r')} WHERE ${seaHeadVisible('a', 'r')}
        UNION ALL
        SELECT julianday(e.at) FROM events e WHERE ${seaEventVisible('e')}
      )
      SELECT MAX(CASE WHEN t < julianday(?) THEN t END) AS previous,
             MIN(CASE WHEN t > julianday(?) THEN t END) AS next FROM visible`, [cursor, cursor])
  const iso = (day: number | null | undefined) => day == null ? null
    : new Date(Math.round((day - 2440587.5) * 86_400_000)).toISOString()
  return { previous: iso(row?.previous), next: iso(row?.next) }
}

function readSeaScene(db: Db, options: SeaOptions, layout: 3 | 4): SeaScene {
  const artifactLimit = options.artifactLimit ?? DEFAULT_ARTIFACT_LIMIT
  const eventLimit = options.eventLimit ?? DEFAULT_EVENT_LIMIT
  const now = options.now ?? Date.now()
  const from = options.from ?? null
  const to = options.to ?? null
  const windowParams = [from, from, to, to]
  const artifactSql = `FROM artifacts a ${seaHeadJoin('a', 'r')} WHERE ${seaHeadVisible('a', 'r')}`
  const eventSql = `FROM events e WHERE ${seaEventVisible('e')}`
  const windowSql = (column: string): string =>
    ` AND (? IS NULL OR julianday(${column}) >= julianday(?)) AND (? IS NULL OR julianday(${column}) <= julianday(?))`
  const aggregate = (sql: string, col: string, windowed: boolean) => db.get<SeaSpan & { n: number }>(
    `SELECT COUNT(*) AS n, MIN(${col}) AS 'from', MAX(${col}) AS 'to' ${sql}${windowed ? windowSql(col) : ''}`,
    windowed ? windowParams : [],
  ) ?? { n: 0, from: null, to: null }
  const combineSpan = (first: SeaSpan, second: SeaSpan): SeaSpan => ({
    from: [first.from, second.from].filter((value): value is string => value !== null).sort()[0] ?? null,
    to: [first.to, second.to].filter((value): value is string => value !== null).sort().at(-1) ?? null,
  })
  const artifactStats = aggregate(artifactSql, 'r.created_at', true)
  const eventStats = aggregate(eventSql, 'e.at', true)
  const bounds = from || to
    ? combineSpan(aggregate(artifactSql, 'r.created_at', false), aggregate(eventSql, 'e.at', false))
    : combineSpan(artifactStats, eventStats)
  const artifactRows = db.all<ArtifactRow>(
    `SELECT a.artifact_id, a.kind, a.created_at AS artifact_created_at, r.revision, r.state,
            r.statement, r.subject_refs, r.created_at, ${seaIndependentEvidence('r')} AS independent,
            (SELECT group_concat(DISTINCT s.channel) FROM artifact_evidence ae JOIN sources s ON s.source_id = ae.source_id
              WHERE ae.artifact_id = r.artifact_id AND ae.revision = r.revision) AS channels,
            (a.stance_key IS NOT NULL AND r.confidence = 'high') AS trusted_stance,
            EXISTS (SELECT 1 FROM artifact_evidence ae WHERE ae.artifact_id = a.artifact_id
              AND ae.revision = r.revision AND ae.relation = 'contradicts') AS contradicted
       ${artifactSql}${windowSql('r.created_at')}
      ORDER BY r.created_at DESC, a.artifact_id ASC LIMIT ?`,
    [...windowParams, artifactLimit],
  )
  const eventRows = db.all<EventRow>(
    `SELECT e.event_id, e.type, e.subject_refs, e.at,
            (SELECT group_concat(DISTINCT s.channel) FROM event_sources es JOIN sources s ON s.source_id = es.source_id
              WHERE es.event_id = e.event_id) AS channels ${eventSql}${windowSql('e.at')}
      ORDER BY e.at DESC, e.event_id ASC LIMIT ?`,
    [...windowParams, eventLimit],
  )
  const nodes: SeaNode[] = []
  const islands = new Map<string, SeaIsland>()
  const byKind: Record<string, number> = Object.create(null)
  const byCluster: Record<string, number> = Object.create(null)
  const add = (node: Omit<SeaNode, 'cluster' | 'clusterName' | 'subject' | 'x' | 'y' | 'z' | 'recency'>) => {
    const cluster = node.subjects[0] ?? 'unclassified'
    const island = islands.get(cluster) ?? islandOf(cluster, layout)
    const event = node.kind === 'event'
    if (event) island.events += 1
    else island.memories += 1
    islands.set(cluster, island)
    byKind[node.kind] = (byKind[node.kind] ?? 0) + 1
    byCluster[cluster] = (byCluster[cluster] ?? 0) + 1
    const seed = layout === 4 ? node.kind + '/' + node.id : node.id
    const version = layout === 4 ? { revision: revisions.get(node.id) ?? null } : {}
    nodes.push({ ...node, ...version, ...anchorOf(seed, island, event), cluster, clusterName: island.name,
      subject: node.subjects[0] ?? null, recency: recencyOf(node.at, now) })
  }
  const revisions = new Map<string, number>()
  for (const row of artifactRows) {
    revisions.set(row.artifact_id, row.revision)
    const disputed = row.state === 'challenged' || Boolean(row.contradicted)
    const established = row.state === 'active' && !disputed && row.independent >= 3
    const lighthouse = established && row.kind === 'stance' && row.trusted_stance === 1
    add({
      id: row.artifact_id, kind: row.kind, label: clip(row.statement, options.labelChars ?? DEFAULT_LABEL_CHARS),
      at: row.created_at, createdAt: row.artifact_created_at, revisedAt: row.created_at, state: row.state,
      weight: row.independent, subjects: seaSubjects(row.subject_refs), disputed, channels: row.channels?.split(',').sort() ?? [],
      marker: lighthouse ? 'lighthouse' : established ? 'beacon' : 'memory',
      reason: lighthouse ? `有稳定身份的高置信立场，${row.independent} 项独立支持证据`
        : row.independent ? `${row.independent} 项独立支持证据` : '暂无独立支持证据',
      meta: `${row.state} · r${row.revision}`,
    })
  }
  for (const row of eventRows) {
    add({ id: row.event_id, kind: 'event', label: EVENT_LABEL[row.type] ?? '经历',
      at: row.at, createdAt: row.at, revisedAt: row.at, weight: 1, subjects: seaSubjects(row.subject_refs),
      channels: row.channels?.split(',').sort() ?? [],
      marker: 'event', reason: '可披露的经历元数据', state: 'event', disputed: row.type === 'contradiction_detected',
      meta: row.type })
  }

  const known = new Map(nodes.map((node) => [node.id, node]))
  const ids = JSON.stringify([...known.keys()])
  const edges: SeaEdge[] = []
  const seen = new Set<string>()
  const pushEdge = (a: string, b: string, kind: SeaEdgeKind, label: string, terms?: [string, string]): void => {
    if (!known.has(a) || !known.has(b) || a === b) return
    const key = JSON.stringify([a, b, kind, label])
    if (seen.has(key)) return
    seen.add(key)
    const why = { aRevision: revisions.get(a) ?? null, bRevision: revisions.get(b) ?? null, ...(terms ? { terms } : {}) }
    edges.push({ a, b, kind, label, score: EDGE_SCORE[kind], ...(layout === 4 ? { why } : {}) })
  }
  for (const row of db.all<{ a: string; b: string; revision: number }>(
    'SELECT event_id AS a, artifact_id AS b, revision FROM artifact_trigger_events WHERE artifact_id IN (SELECT value FROM json_each(?)) ORDER BY b, a', [ids],
  )) {
    if (revisions.get(row.b) === row.revision) pushEdge(row.a, row.b, 'trigger', '触发')
  }
  const edgeRows = (sql: string) => db.all<{ a: string; b: string; relation: string; revision: number; target: number | null }>(sql, [ids])
  for (const row of edgeRows('SELECT artifact_id AS a, target_artifact_id AS b, relation, revision, target_revision AS target FROM artifact_relations WHERE artifact_id IN (SELECT value FROM json_each(?)) ORDER BY a, b, relation')) {
    if (revisions.get(row.a) !== row.revision || row.target !== null && revisions.get(row.b) !== row.target) continue
    pushEdge(row.a, row.b, 'relation', row.relation)
    if (known.has(row.b) && ['contradicts', 'tensionWith'].includes(row.relation)) {
      for (const id of [row.a, row.b]) {
        const node = known.get(id)
        if (node) {
          node.disputed = true
          node.marker = 'memory'
          node.reason = '存在可见的认知争议 · ' + node.weight + ' 项独立支持证据'
        }
      }
    }
  }
  for (const row of edgeRows('SELECT from_artifact_id AS a, artifact_id AS b, relation, revision, from_revision AS target FROM artifact_lineage WHERE artifact_id IN (SELECT value FROM json_each(?)) ORDER BY a, b, relation')) {
    if (revisions.get(row.b) !== row.revision || row.target !== null && revisions.get(row.a) !== row.target) continue
    pushEdge(row.a, row.b, 'lineage', row.relation)
  }
  for (const row of edgeRows('SELECT event_id AS a, target_event_id AS b, relation FROM event_relations WHERE event_id IN (SELECT value FROM json_each(?)) ORDER BY a, b, relation')) {
    if (row.relation === 'respondsTo') pushEdge(row.b, row.a, 'caused', row.relation)
    else pushEdge(row.a, row.b, row.relation === 'resultedIn' ? 'caused' : 'relation', row.relation)
  }
  buildTopicEdges(nodes.filter((node) => node.kind !== 'event'), (id) => known.get(id)?.cluster ?? 'unclassified', pushEdge, layout)

  const artifacts = artifactRows.length
  const events = eventRows.length
  const totalArtifacts = artifactStats.n
  const totalEvents = eventStats.n
  const truncated = totalArtifacts > artifacts || totalEvents > events
  const instanceKey = dataInstanceKey(db)
  return {
    ok: true, layout: 3, instanceKey, diffAvailable: instanceKey !== null, fingerprint: fingerprint(instanceKey), nodes, edges, bounds,
    islands: [...islands.values()].sort((a, b) => b.memories + b.events - a.memories - a.events || a.key.localeCompare(b.key)),
    stats: {
      artifacts, events, edges: edges.length, byKind, byCluster, truncated, totalArtifacts, totalEvents,
      displayedArtifacts: artifacts, displayedEvents: events, span: combineSpan(artifactStats, eventStats),
    },
    note: truncated ? `显示 ${artifacts} / ${totalArtifacts} 条记忆，${events} / ${totalEvents} 条经历。` : '',
  }
}

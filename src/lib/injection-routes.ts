// C2-C：本轮「记忆上下文」的只读回执接口。
//
// 用途：客户端 turnTail 标签展开时，按「会话 + 轮次」读回本轮 pre-step 注入的
// 实际内容。只读，不写任何东西。
//
// 边界（本文件最重要的约束）：
//   - 只接受 session + turn 两个参数，按它们查 query_mode='pre-step' 的回执；
//     不接受 runId 参数——回执里有受限 Artifact 的 id 与拒绝原因，
//     能按 runId 任意读就等于开了诊断口子。
//   - 只返回 composition_status='completed' 且 returned_count>0 且 abstained=0
//     的回执；pending/interrupted/failed/abstained 一律 found:false。
//   - 条目只取 recall_candidates 里 selected=1 AND composed=1 的行（真正写进
//     注入文本的那些），再回库读当前 head；head 已变、已非 public、已非
//     active/challenged 的条目不返回（披露/状态在注入后可能变化）。
//   - 不返回 rejectReason、rawRank、queryHash、scope、原文 Source 等内部字段。
//   - 历史无回执（旧会话）返回 found:false，不补造数量。
import type { HttpRequest, HttpRoute, HttpResponse } from '@deepseek-ai/cordis'
import type { Db } from 'dsh-psyche-core'
import {
  RECALL_RETENTION_DAYS, derivedArtifactVisible, findPreStepRun, hashRecallScope, listRecallCandidates, readRecallKey,
  resolveRoomId, type RecallScope,
} from 'dsh-psyche-core'
import { isQqSessionId } from './qq-tool-scope.js'
import type { MemoryAccess } from './qq-memory-access.js'
import type { HandoffResult } from './transport-admission.js'

type DeliveryCounts = Record<HandoffResult, number>
type Delivery = 'local' | DeliveryCounts

/** A run can be recomposed under a new request id. Keep only short-lived,
 * content-free evidence for the precise request that reached the adapter. */
export class RecallDeliveries {
  readonly #recent = new Map<string, { requestId: string; delivery: Delivery }>()

  begin(runId: string, requestId: string, local: boolean) {
    this.#recent.delete(runId)
    this.#recent.set(runId, { requestId, delivery: local ? 'local' : { accepted: 0, rejected: 0, unknown: 0 } })
    if (this.#recent.size > 200) this.#recent.delete(this.#recent.keys().next().value!)
  }

  get(runId: string, requestId: string): Delivery | undefined {
    const item = this.#recent.get(runId)
    return item?.requestId === requestId ? item.delivery : undefined
  }

  record(runId: string, requestId: string, result: HandoffResult) {
    const delivery = this.get(runId, requestId)
    if (delivery && delivery !== 'local') delivery[result]++
  }
}

function deliveryStage(delivery?: Delivery): InjectionItem['useStage'] {
  if (delivery === 'local') return 'local'
  if (delivery?.accepted) return 'sent'
  if (delivery?.unknown) return 'unknown'
  if (delivery?.rejected) return 'denied'
  return undefined
}

/** 单条展示项：只放 UI 需要的字段。 */
export interface InjectionItem {
  artifactId: string
  kind: string
  revision: number
  statement: string
  state: 'active' | 'challenged'
  statusNote: string | null
  confidence: number | null
  supportEvidenceCount: number
  useStage?: 'response' | 'confirmed' | 'local' | 'sent' | 'unknown' | 'denied'
}

export interface InjectionView {
  runId: string
  turn: number
  returnedCount: number
  items: InjectionItem[]
  delivery?: DeliveryCounts
}

export interface InjectionRouteDeps {
  ready: Promise<unknown>
  db: () => Db | null
  unavailable: () => string | null
  send: (response: HttpResponse, statusCode: number, body: unknown) => void
  sendJson: (response: HttpResponse, body: unknown) => void
  logger: { warn?: (message: string) => void }
  onReadError?: (error: unknown) => void
  deliveries?: RecallDeliveries
  hostLocalRecallOnly?: () => boolean
  channelAccess?: (session: string) => { access: MemoryAccess; dataDir: string } | null
}

const MAX_ITEMS = 8
const STATUS_NOTE = '该观点存在争议，不能作为确定事实'

function queryOf(request: HttpRequest): URLSearchParams {
  try {
    return new URL(request.url ?? '/', 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

/** 读 head 且仍可展示时返回展示项；否则返回 null。 */
function readItem(db: Db, artifactId: string, revision: number, scope: RecallScope): InjectionItem | null {
  const visible = derivedArtifactVisible('r.artifact_id', 'r.revision', scope)
  const row = db.get(
    `SELECT a.kind AS kind, r.revision AS revision, r.statement AS statement, r.state AS state,
            r.disclosure AS disclosure, r.confidence AS confidence,
            r.independent_evidence_count AS evidence
       FROM artifact_revisions r
       JOIN artifacts a ON a.artifact_id = r.artifact_id
      WHERE r.artifact_id = ? AND r.revision = ?
        AND r.revision = (SELECT MAX(h.revision) FROM artifact_revisions h WHERE h.artifact_id = r.artifact_id)
        AND (${visible.sql})`,
    [artifactId, revision, ...visible.params],
  )
  if (row === undefined) return null
  if (String(row.disclosure) !== 'public') return null
  const state = String(row.state)
  if (state !== 'active' && state !== 'challenged') return null
  return {
    artifactId,
    kind: String(row.kind),
    revision: Number(row.revision),
    statement: String(row.statement),
    state: state as 'active' | 'challenged',
    statusNote: state === 'challenged' ? STATUS_NOTE : null,
    confidence: row.confidence === null ? null : Number(row.confidence),
    supportEvidenceCount: Number(row.evidence ?? 0),
  }
}

/** 构建一条只读路由：GET /api/psyche/injection?session=<ref>&turn=<n>。 */
export function buildInjectionRoutes(deps: InjectionRouteDeps): HttpRoute[] {
  return [
    {
      kind: 'exact',
      path: '/api/psyche/injection',
      handler: async (request, response) => {
        response.setHeader?.('Cache-Control', 'no-store')
        if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
          deps.send(response, 405, { ok: false, error: '只接受 GET' })
          return
        }
        await deps.ready
        const db = deps.db()
        if (db === null) {
          deps.send(response, 503, { ok: false, error: deps.unavailable() ?? '心灵还没准备好' })
          return
        }
        const params = queryOf(request)
        const session = (params.get('session') ?? '').trim()
        const turnText = (params.get('turn') ?? '').trim()
        const turn = Number(turnText)
        if (!session || turnText === '' || !Number.isInteger(turn) || turn < 0) {
          deps.send(response, 400, { ok: false, error: '需要 session 与合法的 turn' })
          return
        }

        let view: InjectionView | null
        try {
          view = db.transaction(() => readReceipt(db, session, turn, deps.channelAccess, deps.deliveries), { deferred: true })
        } catch (error) {
          if (deps.onReadError) deps.onReadError(error)
          else deps.logger.warn?.('[psyche] 记忆回执读取失败')
          deps.send(response, 503, { ok: false, error: '记忆回执暂时无法读取' })
          return
        }
        if (!view) {
          deps.sendJson(response, { ok: true, found: false })
          return
        }
        deps.sendJson(response, { ok: true, found: true, injection: view,
          hostLocalRecallOnly: deps.hostLocalRecallOnly?.() || undefined })
      },
    },
  ]
}

export type SeaRecallStage = 'candidate' | 'selected' | 'composed' | 'verified' | NonNullable<InjectionItem['useStage']>

// Call only after the current revision and its disclosure scope have passed readItem.
function useStage(db: Db, runId: string, item: InjectionItem, scope: RecallScope): InjectionItem['useStage'] {
  const now = Date.now()
  const events = db.get<{ kind: string }>(`SELECT latest.kind FROM recall_use_events seen
    JOIN recall_use_events latest ON latest.run_id=seen.run_id AND latest.artifact_id=seen.artifact_id
      AND latest.revision=seen.revision AND latest.id>=seen.id
    WHERE seen.run_id=? AND seen.artifact_id=? AND seen.revision=? AND seen.kind='response'
      AND seen.recorded_at BETWEEN ? AND ?
    ORDER BY latest.id DESC LIMIT 1`,
    [runId, item.artifactId, item.revision, now - RECALL_RETENTION_DAYS * 86_400_000, now])
  if (!events) return undefined
  return events.kind === 'confirmed' && scope.surface === 'personal' && item.state === 'active' ? 'confirmed' : 'response'
}

export interface SeaRecallBinding {
  delivery?: Delivery
  manifest: import('./injection-manifest.js').InjectionManifest
  current(): boolean
  scope: RecallScope
}

/** Only intersect the live personal turn with the already-authorized scene. */
export function seaRecallStages(db: Db, binding: SeaRecallBinding,
  nodes: readonly { id: string; revision?: number | null }[]): Map<string, SeaRecallStage> {
  const visible = new Map<string, SeaRecallStage>()
  const { manifest, current, scope } = binding
  const { sessionId, runId, requestId, turn } = manifest
  if (!current() || !sessionId || !runId || !requestId || isQqSessionId(sessionId) ||
      manifest.surface !== 'personal' || manifest.access || manifest.groupId || manifest.roomId ||
      scope.surface !== 'personal' || scope.platform !== 'desktop' || scope.qqAccountId ||
      (manifest.contactId ?? null) !== (scope.contactId ?? null) ||
      (manifest.purpose !== null && manifest.purpose !== 'chat')) return visible
  const run = findPreStepRun(db, sessionId, turn)
  if (run?.runId !== runId || run.abstained || run.compositionStatus !== 'completed') return visible
  if (!db.get(`SELECT 1 FROM recall_runs WHERE run_id=? AND request_id=? AND persona_id='main'
      AND scope_type='personal' AND query_mode='pre-step' AND session_ref=? AND turn=?`, [runId, requestId, sessionId, turn])) {
    return visible
  }
  const revisions = new Map(nodes.map(node => [node.id, node.revision]))
  const composed = new Map(manifest.items.map(item => [item.artifactId, item.revision]))
  for (const candidate of listRecallCandidates(db, runId)) {
    const { artifactId, revision } = candidate
    if (!candidate.eligible || revisions.get(artifactId) !== revision) continue
    const item = readItem(db, artifactId, revision, scope)
    if (!item) continue
    let stage: SeaRecallStage = candidate.selected ? 'selected' : 'candidate'
    if (candidate.selected && candidate.composed && composed.get(artifactId) === revision) {
      stage = 'composed'
      if (manifest.verifiedAt) {
        stage = useStage(db, runId, item, scope) ?? deliveryStage(binding.delivery) ?? 'verified'
      }
    }
    visible.set(artifactId, stage)
  }
  if (!current()) visible.clear()
  return visible
}

// This Owner endpoint reads desktop receipts. A QQ session needs its own current channel grant.
function readReceipt(db: Db, session: string, turn: number,
  channelAccess: InjectionRouteDeps['channelAccess'], deliveries?: RecallDeliveries): InjectionView | null {
  const run = findPreStepRun(db, session, turn)
  if (!run || run.compositionStatus !== 'completed' || run.abstained || run.returnedCount <= 0) return null
  const receipt = db.get(
    `SELECT request_id, scope_type, scope_hash, key_version FROM recall_runs WHERE run_id = ? AND persona_id = 'main'`,
    [run.runId],
  )
  if (!receipt) return null
  let scope: RecallScope = { surface: 'personal', platform: 'desktop' }
  if (isQqSessionId(session)) {
    const channel = channelAccess?.(session)
    if (!channel || channel.access.kind !== 'qq' || !channel.access.isCurrent()) return null
    const { access } = channel
    const surface = access.scope.surface
    if ((surface !== 'private' && surface !== 'group') || receipt.scope_type !== surface ||
        access.scope.sessionRef !== session || access.scope.qqAccountId !== access.accountId) return null
    const roomId = resolveRoomId(db, access.scope.platform, access.scope.groupId)
    if (surface === 'group' ? !roomId : !access.scope.contactId) return null
    const key = readRecallKey(channel.dataDir)
    if (key.keyVersion !== receipt.key_version || receipt.scope_hash !== hashRecallScope(key.key, {
      scopeType: surface, contactId: access.scope.contactId, roomId,
    })) return null
    scope = { ...access.scope, roomId, isCurrent: access.isCurrent }
  } else if (receipt.scope_type !== 'personal') return null
  const delivery = deliveries?.get(run.runId, String(receipt.request_id))
  const transport = deliveryStage(delivery) ?? (deliveries ? 'unknown' : undefined)
  const items: InjectionItem[] = []
  for (const candidate of listRecallCandidates(db, run.runId)) {
    if (!candidate.eligible || !candidate.selected || !candidate.composed) continue
    const item = readItem(db, candidate.artifactId, candidate.revision, scope)
    if (item) {
      const stage = useStage(db, run.runId, item, scope) ?? transport
      if (stage) item.useStage = stage
      items.push(item)
    }
    if (items.length >= MAX_ITEMS) break
  }
  if (scope.isCurrent && !scope.isCurrent()) return null
  if (!items.length) return null
  const view: InjectionView = { runId: run.runId, turn, returnedCount: items.length, items }
  if (delivery && delivery !== 'local') view.delivery = { ...delivery }
  return view
}

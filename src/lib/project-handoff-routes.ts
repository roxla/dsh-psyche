// G1-A 手动交接的三条 Owner 路由。
//
// 闭环（模型调用为零）：
//   预览 POST /preview  —— 读当前会话的候选证据与既有修订，生成草稿，**不写库**；
//   保存 POST /save     —— 用草稿里的区间与证据写一条 Checkpoint 修订；
//   读取 GET  /         —— 按项目+分支读 head，或按 checkpointId+revision 定点读回。
//
// 三条不变量（对应验收三点）：
//   1. 取消 = 客户端不调 /save，因此整条链路不产生任何行；
//   2. 同一 draftKey 重复提交走 Core 的 job 重放（唯一索引命中），第二次不新增行；
//   3. /save 返回的 checkpointId + revision 可用 GET 定点读回，重启后同样成立。
//
// 需要 Owner 证明和宿主确认的桌面会话，草稿绑定会话身份与项目。
import type { HttpRequest, HttpRoute, HttpResponse } from '@deepseek-ai/cordis'
import { desktopContinuation, type ContinuationAccess } from './desktop-continuation.js'
import { authenticatedOwner } from './owner-http.js'
import { buildProjectBrief, sessionProjectBranch } from './project-brief.js'
import { hasUnresolvedDigestDispatch, sourceCanBeDerived } from 'dsh-psyche-core'
import { checkpointEvidenceVisible } from './checkpoint-evidence.js'

import type { Db } from './adapter.js'
import {
  bindSession,
  ensureProject,
  readCheckpoint,
  readCheckpointRevision,
  saveCheckpoint,
  type CheckpointReferenceInput,
} from './project-handoff-store.js'

const PERSONA_ID = 'main'
const PLATFORM = 'desktop'
const ALGORITHM_VERSION = 'manual-v1'
/** 草稿只活在进程内：预览本来就不该持久化，重启后必须重新预览。 */
const DRAFT_TTL_MS = 30 * 60 * 1000
// 同时存活的草稿上限。到期清理管时间，这个管容量——只有时间维度时，
// 一次快速点很多次预览就能把内存推到不受控。
const MAX_DRAFTS = 32
const MAX_CANDIDATES = 20

interface Draft {
  sessionId: string
  sessionIdentity: object
  ownerIsCurrent: () => boolean
  bindingId: string | null
  savedBindingId?: string
  base?: { checkpointId: string; revision: number }
  fromSeq: number
  toSeq: number
  sourceIds: string[]
  // 草稿绑定「预览时看到的那条分支」。保存时若请求体没给 branchKey 就用它，
  // 避免预览 main、保存却落到最近更新的 feature 上。
  branchKey: string
  createdAt: number
}

export interface ProjectHandoffRouteDeps {
  ready: Promise<unknown>
  /** 每次请求现取：boot 未完成或引擎失败时返回 null。 */
  db: () => Db | null
  desktopIdentity(sessionId: string): object | null
  continuationAccess?(sessionId: string, ownerId: string): ContinuationAccess | null
  continuationPeers?(sessionId: string): Promise<readonly string[]>
  unavailable: () => string | null
  logger: { warn?: (message: string, detail?: unknown) => void }
  send: (response: HttpResponse, statusCode: number, body: unknown) => void
  sendJson: (response: HttpResponse, body: unknown) => void
  readJsonBody: (request: HttpRequest) => Promise<Record<string, unknown>>
}

interface SourceRow {
  sourceId: string
  kind: string
  text: string | null
  capturedAt: string
}

// Identifiers must match exactly. Truncating them can select another session or branch.
function exactKey(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value)
}

// Validate before computing the replay fingerprint. A missing final line could
// change a user constraint while still appearing to match the previous save.
function draftError(body: Record<string, unknown>): string | null {
  for (const [field, label, max] of [
    ['canonicalName', '项目名', 200], ['workspaceKey', '工作区标识', 200],
    ['currentGoal', '当前目标', 2000], ['itemKey', '事项标识', 120],
  ] as const) {
    const value = body[field]
    if (value != null && (typeof value !== 'string' || value.trim().length > max)) {
      return `${label}应为不超过 ${max} 个字符的文本，请修改后再保存。`
    }
  }
  for (const [field, label] of [
    ['completed', '已完成'], ['blockers', '阻塞'], ['nextSteps', '下一步'], ['decisions', '项目决策'],
  ] as const) {
    const lines = body[field]
    if (lines === undefined) continue
    if (!Array.isArray(lines) || lines.length > 20 ||
        lines.some(line => typeof line !== 'string' || line.trim().length > 500 || /[\r\n]/u.test(line))) {
      return `${label}最多 20 条，每条一行、最多 500 个字符，请修改后再保存。`
    }
  }
  return null
}

function draftText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.map(draftText).filter(Boolean))] : []
}

function newId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  const raw = typeof uuid === 'string' ? uuid.replaceAll('-', '') : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
  return `${prefix}${raw.slice(0, 24)}`
}

/**
 * 内容指纹：目标分支 + 规范正文 + 去重后的证据引用。
 *
 * 它只用来回答「同一个 requestId 前后两次的内容是不是同一份」，不承担去重职责——
 * 去重靠 requestId。反过来也不行：用内容哈希当唯一键时，两次独立提交只要内容相同就会被
 * 误判成重放，而同一个请求因为前端错误带上不同内容时又会被当成新任务。
 */
function digestOf(payload: {
  branchKey: string
  currentGoal: string
  completed: string[]
  blockers: string[]
  nextSteps: string[]
  decisions: string[]
  itemKey: string
  sourceIds: string[]
}): string {
  const canonical = JSON.stringify([
    payload.branchKey,
    payload.currentGoal,
    payload.completed,
    payload.blockers,
    payload.nextSteps,
    ...(payload.decisions.length ? [payload.decisions] : []),
    payload.itemKey,
    [...payload.sourceIds].sort(),
  ])
  let hash = 0x811c9dc5
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `h${hash.toString(16).padStart(8, '0')}`
}

/** 草稿仓库：只存映射，不存正文；过期自动清。 */
const drafts = new Map<string, Draft>()

// 第 37 轮外部评审 P2（09）：清理此前只在新建预览时发生。
// 后果有两个：①草稿进了内存就再没人回收，只要不再预览就一直留着；
// ②过期判定只发生在 prunDrafts，保存时只查「在不在 Map 里」——
// 于是超过 TTL、期间又没有任何其他请求的草稿，仍然能被保存成功。
// 现在改成：每次交接请求入口都先 prune，保存时再对目标草稿单判一次 TTL。
function pruneDrafts(now: number): void {
  for (const [key, draft] of drafts) {
    if (now - draft.createdAt > DRAFT_TTL_MS) drafts.delete(key)
  }
  // 时间上还有效、但数量超限时，从最旧的开始淘汰（Map 保持插入顺序）。
  // 这是纯内存上限，不写库：草稿本来就随进程生灭，够用即可。
  while (drafts.size > MAX_DRAFTS) {
    const oldest = drafts.keys().next()
    if (oldest.done === true) break
    drafts.delete(oldest.value)
  }
}

function candidatesFor(db: Db, sessionId: string, projectId: string | null): SourceRow[] {
  // 第 37 轮外部评审 P1（07）：绑定键（规范值 desktop）与来源平台别名是两件事。
  // 真实 Desktop 会话的 Source 记的是 `dsh-session`（实测 486+301 条），只有
  // 少数是 `desktop`。此前这里也用 `platform='desktop'` 查证据，于是出现
  // 「项目已经绑定、聊天也落库了，预览却找不到证据」——用户会以为插件没记住。
  const aliases = ['dsh-session', 'dsh', 'desktop']
  return db.all<SourceRow>(
    `SELECT s.source_id AS sourceId, s.kind, s.text, s.captured_at AS capturedAt FROM sources s
     WHERE s.persona_id = ? AND s.platform IN (${aliases.map(() => '?').join(', ')}) AND s.session_ref = ?
       AND s.channel = 'desktop' AND s.origin = 'user' AND s.room_id IS NULL
       AND ${sourceCanBeDerived('s', 'handoff')}
       AND json_valid(s.quoted_source_refs) AND json_array_length(s.quoted_source_refs) = 0
       AND substr(ltrim(s.quoted_source_refs),1,1) = '['
       AND NOT EXISTS (SELECT 1 FROM quarantined_sources q WHERE q.source_id = s.source_id)
       AND NOT EXISTS (SELECT 1 FROM external_sources x WHERE x.source_id = s.source_id)
       AND NOT EXISTS (SELECT 1 FROM project_session_bindings b WHERE b.persona_id = s.persona_id
         AND b.platform = 'desktop' AND b.session_ref = s.session_ref
         AND b.bound_at <= s.captured_at AND (b.unbound_at IS NULL OR b.unbound_at > s.captured_at)
         AND b.project_id IS NOT ?)
     ORDER BY s.created_at DESC, s.source_id ASC LIMIT ?`,
    [PERSONA_ID, ...aliases, sessionId, projectId, MAX_CANDIDATES],
  )
}

function activeBinding(db: Db, sessionId: string): { bindingId: string; projectId: string; committedToSeq: number } | null {
  const row = db.get<{ bindingId: string; projectId: string; committedToSeq: number }>(
    'SELECT binding_id AS bindingId, project_id AS projectId, committed_to_seq AS committedToSeq ' +
      'FROM project_session_bindings ' +
      'WHERE persona_id = ? AND platform = ? AND session_ref = ? AND unbound_at IS NULL',
    [PERSONA_ID, PLATFORM, sessionId],
  )
  return row ?? null
}

function projectRow(db: Db, projectId: string): { canonicalName: string; workspaceKey: string | null } | null {
  const row = db.get<{ canonicalName: string; workspaceKey: string | null }>(
    'SELECT canonical_name AS canonicalName, workspace_key AS workspaceKey FROM projects ' +
      'WHERE persona_id = ? AND project_id = ?',
    [PERSONA_ID, projectId],
  )
  return row ?? null
}

function errorStatus(code: string | null): number {
  if (code === 'E_VALIDATION' || code === 'E_EMPTY_STATEMENT' || code === 'E_ARGUMENT') return 400
  if (code === 'E_NOT_FOUND') return 404
  if (code === 'E_REVISION_CONFLICT' || code === 'E_STATE' || code === 'E_IDEMPOTENT') return 409
  return 500
}

export function registerProjectHandoffRoutes(deps: ProjectHandoffRouteDeps): HttpRoute[] {
  const deny = (response: HttpResponse) => deps.send(response, 403, {
    ok: false, code: 'E_PROJECT_SCOPE', error: '当前 Owner 会话没有这项交接操作的权限',
  })
  const invalidKey = (response: HttpResponse) => deps.send(response, 400, {
    ok: false, code: 'E_VALIDATION', error: '请核对完整会话和项目标识，分支名最多 240 个字符',
  })
  const preview: HttpRoute = {
    kind: 'exact',
    path: '/api/psyche/project-handoff/preview',
    async handler(request: HttpRequest, response: HttpResponse) {
      if (request.method !== 'POST') {
        deps.send(response, 405, { ok: false, code: 'E_METHOD', error: '只接受 POST' })
        return
      }
      await deps.ready
      const unavailable = deps.unavailable()
      const db = deps.db()
      if (unavailable !== null || db === null) {
        deps.send(response, 503, { ok: false, code: 'E_UNAVAILABLE', error: unavailable ?? '记忆引擎还没就绪' })
        return
      }
      const body = await deps.readJsonBody(request)
      const { sessionId, branchKey } = body
      if (!exactKey(sessionId, 200) || !sessionId || (branchKey !== undefined && !exactKey(branchKey, 240))) {
        return invalidKey(response)
      }
      if (deps.db() !== db) return deny(response)
      response.setHeader?.('Cache-Control', 'no-store')
      const owner = authenticatedOwner(request)
      const sessionIdentity = deps.desktopIdentity(sessionId)
      if (!owner?.isCurrent() || !sessionIdentity) { deny(response); return }

      const now = Date.now()
      pruneDrafts(now)
      // 第 37 轮外部评审 P2（09）边界修正：容量满了要拒绝新预览，不能淘汰仍有效的草稿。
      // 淘汰会让另一个窗口里正在编辑的那份凭空消失（用户点保存才发现草稿没了）。
      if (drafts.size >= MAX_DRAFTS) {
        deps.send(response, 429, {
          ok: false,
          code: 'E_DRAFT_FULL',
          error: `草稿已达上限 ${MAX_DRAFTS} 份，请先保存或取消其中一份`,
        })
        return
      }

      const binding = activeBinding(db, sessionId)
      const sources = candidatesFor(db, sessionId, binding?.projectId ?? null)
      const sourceIds = sources.map((row) => row.sourceId)
      // 手动保存没有可重放的区间：fromSeq/toSeq 只记录保存时刻的水位位置，
      // 不推进 committed_to_seq。用「证据条数」推算区间会在零证据、重复选同一来源、
      // 跳选非连续来源三种情况下都得出错误的位置（见 docs/audit/g1a-manual-range-semantics.md）。
      const anchor = (binding?.committedToSeq ?? 0) + 1
      const fromSeq = anchor
      const toSeq = anchor

      const project = binding ? projectRow(db, binding.projectId) : null
      const effectiveBranch = branchKey ?? (binding ? sessionProjectBranch(db, binding) : '')
      const draftKey = newId('drf_')
      drafts.set(draftKey, { sessionId, sessionIdentity, ownerIsCurrent: owner.isCurrent, bindingId: binding?.bindingId ?? null,
        fromSeq, toSeq, sourceIds, branchKey: effectiveBranch, createdAt: now })
      const previous =
        binding !== null && project !== null
          ? readCheckpoint(db, { projectId: binding.projectId, branchKey: effectiveBranch })
          : null
      const checkpoint = previous && checkpointEvidenceVisible(db, previous, sessionId) ? previous : null
      if (checkpoint) drafts.get(draftKey)!.base = { checkpointId: checkpoint.checkpointId, revision: checkpoint.headRevision }
      // 上一版真实用过的事项标识。客户端此前把它写死成 'u-017'，
      // 结果每次保存都把证据挂到一个跟本次工作无关的事项上。
      // 这里只作默认值回传，用户仍然可以改。
      const lastItemKey =
        checkpoint === null
          ? ''
          : (db.get<{ itemKey: string }>(
              'SELECT item_key AS itemKey FROM checkpoint_references ' +
                'WHERE checkpoint_id = ? AND revision = ? ORDER BY rowid DESC LIMIT 1',
              [checkpoint.checkpointId, checkpoint.headRevision],
            )?.itemKey ?? '')

      let suggestion: string | null = null
      try {
        const access = deps.continuationAccess?.(sessionId, owner.id)
        if (access?.sessionId === sessionId && owner.isCurrent() && body.branchKey === undefined) {
          const result = desktopContinuation(db, access, { action: 'suggest' })
          if ('suggestion' in result) suggestion = result.suggestion ?? null
        }
      } catch {
        deps.logger.warn?.('[psyche] 暂时无法读取接续提示')
      }
      // A dispatch without an attributable response may already have cost money.
      // This preview is read-only; expose neither job identity nor usage details.
      const unresolved = binding && hasUnresolvedDigestDispatch(db, binding.bindingId)
      if (!owner.isCurrent() || deps.db() !== db || deps.desktopIdentity(sessionId) !== sessionIdentity ||
          activeBinding(db, sessionId)?.bindingId !== binding?.bindingId) {
        drafts.delete(draftKey)
        deny(response)
        return
      }
      deps.sendJson(response, {
        ok: true,
        ...(binding ? { digestDispatchUnresolved: !!unresolved } : {}),
        suggestion,
        draftKey,
        bound: binding !== null,
        project: binding && project
          ? { projectId: binding.projectId, canonicalName: project.canonicalName, workspaceKey: project.workspaceKey }
          : null,
        branchKey: effectiveBranch,
        candidates: sources.map((row) => ({
          sourceId: row.sourceId,
          kind: row.kind,
          capturedAt: row.capturedAt,
          preview: (row.text ?? '').slice(0, 80),
        })),
        base: checkpoint
          ? {
              checkpointId: checkpoint.checkpointId,
              headRevision: checkpoint.headRevision,
              updatedAt: checkpoint.updatedAt,
              currentGoal: checkpoint.revision?.currentGoal ?? null,
              completed: checkpoint.revision?.completed ?? [],
              blockers: checkpoint.revision?.blockers ?? [],
              nextSteps: checkpoint.revision?.nextSteps ?? [],
              decisions: checkpoint.revision?.decisions ?? [],
              // 第 37 轮外部评审 P1（06）：此前客户端把事项标识写死成 'u-017'，
              // 于是每次保存都把证据挂到一个跟本次工作无关的事项上。
              // 这里回传上一版真实用过的事项标识，客户端只做默认值，用户可改。
              itemKey: lastItemKey,
            }
          : null,
        range: { fromSeq, toSeq },
        algorithmVersion: ALGORITHM_VERSION,
      })
    },
  }

  const save: HttpRoute = {
    kind: 'exact',
    path: '/api/psyche/project-handoff/save',
    async handler(request: HttpRequest, response: HttpResponse) {
      if (request.method !== 'POST') {
        deps.send(response, 405, { ok: false, code: 'E_METHOD', error: '只接受 POST' })
        return
      }
      await deps.ready
      const unavailable = deps.unavailable()
      const db = deps.db()
      if (unavailable !== null || db === null) {
        deps.send(response, 503, { ok: false, code: 'E_UNAVAILABLE', error: unavailable ?? '记忆引擎还没就绪' })
        return
      }
      const body = await deps.readJsonBody(request)
      if (deps.db() !== db) return deny(response)
      const { draftKey, projectId = '' } = body
      if (!exactKey(draftKey, 120) || !exactKey(projectId, 120)) return invalidKey(response)
      const saveNow = Date.now()
      pruneDrafts(saveNow)
      const draft = drafts.get(draftKey)
      if (!draft) {
        deps.send(response, 409, { ok: false, code: 'E_STATE', error: '草稿已过期，请重新预览' })
        return
      }
      const owner = authenticatedOwner(request)
      const currentBinding = activeBinding(db, draft.sessionId)
      if (!owner?.isCurrent() || !draft.ownerIsCurrent() || deps.desktopIdentity(draft.sessionId) !== draft.sessionIdentity ||
          (currentBinding?.bindingId ?? null) !== (draft.savedBindingId ?? draft.bindingId) ||
          (projectId !== '' && currentBinding?.projectId !== projectId)) { deny(response); return }
      // 期间没有任何其他请求时，pruneDrafts 不会替这里判过期。
      // 保存是唯一的落库入口，TTL 必须在这里再确认一次。
      if (saveNow - draft.createdAt > DRAFT_TTL_MS) {
        drafts.delete(draftKey)
        deps.send(response, 409, { ok: false, code: 'E_STATE', error: '草稿已过期，请重新预览' })
        return
      }

      const error = draftError(body)
      if (error) {
        deps.send(response, 400, { ok: false, code: 'E_VALIDATION', error })
        return
      }
      const canonicalName = draftText(body.canonicalName)
      const workspaceKey = draftText(body.workspaceKey)
      // 请求体没给分支时用预览时看到的那条：否则「预览 main、保存落到 feature」。
      const branchKey = body.branchKey === undefined ? draft.branchKey : body.branchKey
      if (!exactKey(branchKey, 240)) return invalidKey(response)
      if (draft.base && branchKey !== draft.branchKey) {
        deps.send(response, 409, { ok: false, code: 'E_REVISION_CONFLICT', error: '请先载入目标分支，再保存进度。' })
        return
      }
      const currentGoal = draftText(body.currentGoal)
      const completed = stringList(body.completed)
      const blockers = stringList(body.blockers)
      const nextSteps = stringList(body.nextSteps)
      const decisions = stringList(body.decisions)
      const itemKey = draftText(body.itemKey) || 'manual'
      const expectedRevision = draft.base?.revision ?? 0
      if (typeof body.expectedRevision === 'number' && body.expectedRevision !== expectedRevision) {
        deps.send(response, 409, { ok: false, code: 'E_REVISION_CONFLICT', error: '版本与预览不一致，请重新载入。' })
        return
      }
      const references: CheckpointReferenceInput[] = draft.sourceIds.map((sourceId) => ({ itemKey, sourceId }))

      // 正文与证据都空：没有可保存的东西，直接拒绝（避免造一条空修订）。
      const bodyJson = JSON.stringify({ goal: currentGoal, completed, blockers, nextSteps, decisions, itemKey })
      if (currentGoal === '' && completed.length === 0 && blockers.length === 0 && nextSteps.length === 0 && decisions.length === 0) {
        deps.send(response, 400, {
          ok: false,
          code: 'E_VALIDATION',
          error: '至少填一项内容再保存（目标 / 已完成 / 阻塞 / 下一步 / 决策）',
        })
        return
      }
      // 同一 requestId 的重复提交必须给出同一份内容，否则拒绝——不能悄悄写第二条。
      try {
        const resolvedProjectId = currentBinding?.projectId ?? newId('prj_')
        const saved = db.transaction(() => {
          // Match the draft and collect dependencies after acquiring the write
          // lock, before creating either the project or its first binding.
          if (deps.db() !== db || !owner.isCurrent() || !draft.ownerIsCurrent() ||
              deps.desktopIdentity(draft.sessionId) !== draft.sessionIdentity ||
              activeBinding(db, draft.sessionId)?.bindingId !== currentBinding?.bindingId) return null
          const visible = new Set(candidatesFor(db, draft.sessionId, currentBinding?.projectId ?? null).map(row => row.sourceId))
          if (draft.sourceIds.some(id => !visible.has(id))) return null
          const evidence = new Set(draft.sourceIds)
          if (draft.base) {
            const base = readCheckpointRevision(db, draft.base)
            if (!base || base.projectId !== currentBinding?.projectId || base.branchKey !== draft.branchKey ||
                !checkpointEvidenceVisible(db, base, draft.sessionId, evidence)) return null
          }
          const sourceIds = [...evidence]
          const payloadHash = digestOf({ branchKey, currentGoal, completed, blockers, nextSteps, decisions, itemKey, sourceIds })
          if (!currentBinding) {
            ensureProject(db, {
              projectId: resolvedProjectId,
              canonicalName: canonicalName !== '' ? canonicalName : '未命名项目',
              workspaceKey: workspaceKey !== '' ? workspaceKey : null,
            })
          }

          const binding = currentBinding ?? bindSession(db, {
            bindingId: newId('bdg_'),
            projectId: resolvedProjectId,
            platform: PLATFORM,
            sessionRef: draft.sessionId,
            // G1-A 手动保存不校验授权代次；接 Host 权限模型时换成真实 generation。
            grantGeneration: 'manual',
          })

          const result = saveCheckpoint(db, {
            projectId: resolvedProjectId,
            branchKey,
            bindingId: binding.bindingId,
            // 手动任务：唯一性按 requestId，区间只记水位位置，不推进水位。
            mode: 'manual',
            requestId: draftKey,
            payloadHash,
            fromSeq: draft.fromSeq,
            toSeq: draft.toSeq,
            algorithmVersion: ALGORITHM_VERSION,
            digest: {
              bodyJson,
              sourceIds,
            },
            revision: {
              currentGoal: currentGoal !== '' ? currentGoal : null,
              completed,
              blockers,
              nextSteps,
              decisions,
              confidence: 'medium',
              generator: ALGORITHM_VERSION,
            },
            references,
            expectedRevision,
          })
          return { binding, result }
        }, { important: true })
        if (!saved) { deny(response); return }
        const { binding, result } = saved
        draft.savedBindingId = binding.bindingId

        // 双击场景里客户端两次请求共用一个 draftKey，第一次成功后若立刻删除，
        // 第二次会拿到 E_STATE 而不是原结果，因此这里**不删**，只保留到 TTL。
        deps.sendJson(response, {
          ok: true,
          saved: result.saved,
          branchKey,
          replayed: result.replayed,
          noChange: result.noChange,
          projectId: resolvedProjectId,
          bindingId: binding.bindingId,
          jobId: result.jobId,
          digestId: result.digestId,
          checkpointId: result.checkpointId,
          revision: result.revision,
          committedToSeq: result.committedToSeq,
        })
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        const message = error instanceof Error ? error.message : String(error)
        const status = errorStatus(typeof code === 'string' ? code : null)
        if (status >= 500) {
          deps.logger.warn?.('[psyche] 保存开发进度失败', { code: String(code ?? 'unknown'), message })
        }
        deps.send(response, status, {
          ok: false,
          code: typeof code === 'string' ? code : 'E_INTERNAL',
          error: message,
        })
      }
    },
  }

  const read: HttpRoute = {
    kind: 'exact',
    path: '/api/psyche/project-handoff',
    async handler(request: HttpRequest, response: HttpResponse) {
      if (request.method !== 'GET') {
        deps.send(response, 405, { ok: false, code: 'E_METHOD', error: '只接受 GET' })
        return
      }
      await deps.ready
      const unavailable = deps.unavailable()
      const db = deps.db()
      if (unavailable !== null || db === null) {
        deps.send(response, 503, { ok: false, code: 'E_UNAVAILABLE', error: unavailable ?? '记忆引擎还没就绪' })
        return
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      // 读路由也过一遍清理：它是频率最高的一条（面板每次刷新都会打），
      // 让它顺带回收过期草稿，比另起定时器便宜。
      pruneDrafts(Date.now())
      response.setHeader?.('Cache-Control', 'no-store')
      const checkpointId = url.searchParams.get('checkpointId') ?? ''
      const revisionRaw = url.searchParams.get('revision')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const branchKey = url.searchParams.get('branchKey') ?? ''
      if (!exactKey(sessionId, 200) || !exactKey(branchKey, 240) ||
          (url.searchParams.has('checkpointId') && !checkpointId.trim())) return invalidKey(response)
      const owner = authenticatedOwner(request)
      const identity = deps.desktopIdentity(sessionId)
      if (!owner?.isCurrent() || !identity) { deny(response); return }
      const unavailableRead = () => deps.send(response, 503, {
        ok: false, code: 'E_UNAVAILABLE', error: '项目状态暂时无法读取，请稍后重试。',
      })
      let binding: ReturnType<typeof activeBinding>
      try { binding = activeBinding(db, sessionId) } catch { return unavailableRead() }
      if (url.searchParams.has('export')) {
        const revision = Number(revisionRaw)
        if (url.searchParams.get('export') !== 'brief' || !checkpointId || !Number.isSafeInteger(revision) || revision < 1 ||
            !url.searchParams.has('branchKey')) {
          deps.send(response, 400, { ok: false, code: 'E_VALIDATION', error: '需要明确的分支和检查点版本' })
          return
        }
        const current = () => owner.isCurrent() && deps.desktopIdentity(sessionId) === identity &&
          deps.db() === db && !!binding && activeBinding(db, sessionId)?.bindingId === binding.bindingId
        const brief = db.transaction(() => buildProjectBrief({ db, sessionId, branchKey, revision,
          isCurrentPersonalAccess: current, allowSameSessionManualEvidence: true, softLimit: 64_000 }))
        if (!current() || !brief.text || brief.checkpointId !== checkpointId || brief.revision !== revision ||
            brief.branchKey !== branchKey || brief.dropped.length) { deny(response); return }
        deps.sendJson(response, { ok: true, filename: 'project-brief.md',
          content: '# 项目简报\n\n' + brief.text.replace(/\r\n?/gu, '\n').split('\n').map(line => '    ' + line).join('\n') + '\n' })
        return
      }

      // 定点读取优先：验收要求「重启后按原 Checkpoint ID 和 revision 读回」。
      if (checkpointId !== '') {
        const revision = Number(revisionRaw)
        if (!Number.isInteger(revision) || revision < 1) {
          deps.send(response, 400, { ok: false, code: 'E_VALIDATION', error: 'revision 必须是 >= 1 的整数' })
          return
        }
        const view = readCheckpointRevision(db, { checkpointId, revision })
        if (!view || view.projectId !== binding?.projectId || (url.searchParams.has('branchKey') && view.branchKey !== branchKey) ||
            !checkpointEvidenceVisible(db, view, sessionId)) {
          deps.send(response, 404, { ok: false, code: 'E_NOT_FOUND', error: '找不到该修订' })
          return
        }
        deps.sendJson(response, { ok: true, view })
        return
      }

      if (!binding) {
        deps.sendJson(response, { ok: true, bound: false, view: null })
        return
      }
      // The flag describes this binding now, never a historical revision or the whole project.
      let view, digestDispatchUnresolved: boolean
      try {
        const head = readCheckpoint(db, { projectId: binding.projectId, branchKey })
        view = head && checkpointEvidenceVisible(db, head, sessionId) ? head : null
        digestDispatchUnresolved = hasUnresolvedDigestDispatch(db, binding.bindingId)
        const current = activeBinding(db, sessionId)
        if (current?.bindingId !== binding.bindingId || current.projectId !== binding.projectId ||
            !owner.isCurrent() || deps.db() !== db || deps.desktopIdentity(sessionId) !== identity) return deny(response)
      } catch { return unavailableRead() }
      deps.sendJson(response, { ok: true, bound: true, projectId: binding.projectId, view, digestDispatchUnresolved })
    },
  }

  const continuation: HttpRoute = {
    kind: 'exact',
    path: '/api/psyche/project-handoff/continue',
    async handler(request, response) {
      response.setHeader?.('Cache-Control', 'no-store')
      if (request.method !== 'POST') return deps.send(response, 405, { ok: false })
      await deps.ready
      const body = await deps.readJsonBody(request)
      const owner = authenticatedOwner(request)
      const sessionId = body.sessionId
      const db = deps.db()
      if (!db || deps.unavailable() || !owner?.isCurrent() || !exactKey(sessionId, 200) || !sessionId) return deny(response)
      try {
        const access = deps.continuationAccess?.(sessionId, owner.id)
        if (!access || access.sessionId !== sessionId || !owner.isCurrent()) return deny(response)
        if (body.action === 'receiver') {
          const identity = deps.desktopIdentity(sessionId)
          if (!identity || !deps.continuationPeers) return deny(response)
          const ids = await deps.continuationPeers(sessionId)
          const live = deps.continuationAccess?.(sessionId, owner.id)
          if (!live || live.sessionId !== sessionId || identity !== deps.desktopIdentity(sessionId) ||
              db !== deps.db() || deps.unavailable() || !owner.isCurrent()) return deny(response)
          const peers = { ids, access: (id: string) => deps.continuationAccess?.(id, owner.id) ?? null }
          const result = desktopContinuation(db, { ...live, peers }, body)
          if (!owner.isCurrent()) return deny(response)
          return deps.sendJson(response, { ok: true, ...result })
        }
        const result = desktopContinuation(db, access, body)
        deps.sendJson(response, { ok: true, ...result })
      } catch (error) {
        if (error instanceof Error && error.message === 'E_CONTINUATION_INCOMPLETE') {
          return deps.send(response, 409, { ok: false, error: '原消息可能已被截断。请在原会话重新写明目标和限制后再保存。' })
        }
        const denied = error instanceof Error && error.message === 'E_CONTINUATION_UNAVAILABLE'
        if (!denied) deps.logger.warn?.('[psyche] 接续点读写失败，请检查本地存储')
        deps.send(response, denied ? 409 : 503, { ok: false, error: denied
          ? '没有可用的接续内容。请检查会话、分支、证据权限和接续状态。'
          : '接续点暂时无法读写，请稍后重试。' })
      }
    },
  }
  return [preview, save, read, continuation]
}

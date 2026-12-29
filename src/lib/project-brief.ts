/**
 * G1-B：同一项目的只读 Brief。
 *
 * 口径（第 19 轮外部评审 Q4–Q6 冻结）：
 * - 只做读取与拼接，**零模型调用、不写库**。
 * - 解析顺序：当前会话的活动绑定 → Checkpoint（指定分支或 head）→ 生成文本。
 * - 保留顺序（空间不足时从后往前删）：当前任务 → 阻塞/下一步 →
 *   已确认的冻结决策 → 最近摘要 → 背景。本函数只产出前四段的正文，
 *   背景不进入 Brief（由调用方的 Recall 负责）。
 * - 软预算 300–500 中文字是**本函数自己**的裁剪目标；整个投影还要服从
 *   composer 的 8000 字符 / 6000 token 上限，所以这里先裁到软预算，
 *   再由 composer 统一计量。
 * - 按完整事项裁剪：一条「下一步」如果被压到无法执行，就整条省略并把
 *   原因写进 warnings，不产出半截句子。
 */
import { readCheckpoint, readCheckpointRevision, type CheckpointView, type Db } from 'dsh-psyche-core'
import { checkpointEvidenceVisible } from './checkpoint-evidence.js'

export const PROJECT_BRIEF_SOFT_CHARS = 500
export const PROJECT_BRIEF_MIN_CHARS = 300

export type ProjectBriefSkipReason =
  | 'no-db'
  | 'no-session'
  | 'no-binding'
  | 'no-checkpoint'
  | 'source-unavailable'
  | 'empty'

export interface ProjectBriefResult {
  /** 可直接拼进投影的正文；skip 时为 null。 */
  text: string | null
  /** 跳过原因；生成成功时为 null。 */
  skipped: ProjectBriefSkipReason | null
  projectId: string | null
  branchKey: string | null
  checkpointId: string | null
  revision: number | null
  /** 被裁掉的条目，供审计看到「为什么这一轮没看到某条下一步」。 */
  dropped: string[]
  /** 选中了但来源不可读的引用数（披露检查结果）。 */
  hiddenReferences: number
}

export interface ActiveProjectBinding {
  readonly projectId: string
  readonly bindingId: string
  readonly generation: string
}

/** Brief 只读，不持有连接；这里只要 get/all 两个方法。 */
type BriefDatabase = Pick<Db, 'get' | 'all'>

/** Only a successful manual handoff in this binding selects a desktop branch.
 * Use insertion order so equal timestamps or clock adjustments cannot switch it back.
 * Evidence checks apply to the selected head. Never fall through to another branch on denial. */
function branchSelection(db: BriefDatabase, binding: Pick<ActiveProjectBinding, 'bindingId' | 'projectId'>) {
  return db.get<{ branchKey: string; digestId: string }>(
    `SELECT c.branch_key AS branchKey, d.digest_id AS digestId FROM digest_jobs j
      JOIN session_digests d ON d.job_id=j.job_id
      JOIN checkpoint_revisions r ON r.origin_digest_id=d.digest_id
      JOIN project_checkpoints c ON c.checkpoint_id=r.checkpoint_id
      WHERE j.binding_id=? AND c.project_id=? AND j.mode='manual' AND j.status='succeeded'
        AND r.generator='manual-v1' ORDER BY r.rowid DESC LIMIT 1`,
    [binding.bindingId, binding.projectId],
  )
}

export function sessionProjectBranch(db: BriefDatabase, binding: Pick<ActiveProjectBinding, 'bindingId' | 'projectId'>): string {
  return branchSelection(db, binding)?.branchKey ?? ''
}

// A session that returns to ordinary chat has a new authorization boundary.
// Binding rows survive unbind and archive. Timestamps can coincide or move backwards.
export function lastProjectExit(db: BriefDatabase, sessionId: string, platform: string) {
  return db.get<{ bindingId: string; endedAt: string }>(
    `SELECT binding_id AS bindingId, unbound_at AS endedAt FROM project_session_bindings
      WHERE persona_id='main' AND platform=? AND session_ref=? AND unbound_at IS NOT NULL
      ORDER BY rowid DESC LIMIT 1`, [platform, sessionId]) ?? null
}

/** Capture the project scope even when no brief fits in this step. */
export function captureStepProject(db: Db, sessionId: string, platform: string): () => boolean {
  const read = () => readActiveProjectBinding(db, sessionId, 'main', platform)
  const { binding, branch, exit } = db.transaction(() => {
    const binding = read()
    return { binding, branch: binding ? branchSelection(db, binding) : undefined,
      exit: binding ? null : lastProjectExit(db, sessionId, platform) }
  }, { deferred: true })
  return () => {
    const current = read()
    if (!binding) return !current && lastProjectExit(db, sessionId, platform)?.bindingId === exit?.bindingId
    if (!current) return false
    if (current.projectId !== binding.projectId || current.bindingId !== binding.bindingId ||
        current.generation !== binding.generation) return false
    const selected = branchSelection(db, current)
    return selected?.branchKey === branch?.branchKey && selected?.digestId === branch?.digestId
  }
}

function skipped(reason: ProjectBriefSkipReason): ProjectBriefResult {
  return {
    text: null,
    skipped: reason,
    projectId: null,
    branchKey: null,
    checkpointId: null,
    revision: null,
    dropped: [],
    hiddenReferences: 0,
  }
}

/**
 * 找出这个会话当前绑定的项目。同一 (persona, platform, session_ref) 只会
 * 有一条 `unbound_at IS NULL` 的行（库里有唯一索引兜着）。
 */
export function readActiveProjectBinding(
  db: BriefDatabase,
  sessionId: string,
  personaId: string,
  platform: string,
): ActiveProjectBinding | null {
  return db.get<ActiveProjectBinding>(
    'SELECT project_id AS projectId, binding_id AS bindingId, grant_generation AS generation FROM project_session_bindings ' +
      'WHERE persona_id = ? AND platform = ? AND session_ref = ? AND unbound_at IS NULL',
    [personaId, platform, sessionId],
  ) ?? null
}

/**
 * 来源披露检查：Brief 里点到的每个 Source 都必须仍然可读。
 * 这里只做「行是否存在、是否被 hard delete」这一层；更细的可见性由
 * Recall 自己的披露链路负责，本函数不重复实现。
 */
function countHiddenReferences(db: BriefDatabase, references: CheckpointView['references']): number {
  const sourceIds = references
    .map((item) => item.sourceId)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
  if (sourceIds.length === 0) return 0
  // 占位符按数量拼，避免把 id 拼进 SQL 字符串。
  const placeholders = sourceIds.map(() => '?').join(', ')
  const row = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM sources WHERE source_id IN (${placeholders})`,
    sourceIds,
  )
  const visible = Number(row?.n ?? 0)
  return sourceIds.length - visible
}

interface Section {
  label: string
  lines: string[]
}

function renderSections(sections: Section[], limit: number): { text: string; dropped: string[] } {
  const dropped: string[] = []
  const selected = sections.map(() => [] as string[])
  let used = 0
  // 先各保留一个可放入的目标、阻塞、下一步和决策，再补充明细。已完成项最后使用余量。
  // 同一段按顺序选择，过长的整条跳过，不占用后面较短事项的机会。
  const take = (index: number, count: number) => {
    const section = sections[index]
    const lines = selected[index]
    while (count > 0 && section.lines.length) {
      const line = section.lines.shift()!
      const heading = lines.length ? 0 : section.label.length + 1 + (used ? 1 : 0)
      const cost = heading + 3 + line.length
      if (used + cost > limit) {
        dropped.push(section.label + '/' + line)
        continue
      }
      used += cost
      lines.push(line)
      count--
    }
  }
  for (const i of [0, 1, 2, 3]) take(i, 1)
  for (let i = 0; i < sections.length; i++) take(i, Infinity)
  const text = selected.flatMap((lines, i) => lines.length
    ? [sections[i].label + '：', ...lines.map(line => '- ' + line)] : []).join('\n')
  return { text, dropped }
}

/**
 * 生成 Brief。任何一步缺失都返回 `skipped`，调用方据此保持沉默而不是抛出。
 */
export function buildProjectBrief(options: {
  db: Db | null
  sessionId: string | null
  projectId?: string | null
  branchKey?: string | null
  revision?: number
  personaId?: string
  platform?: string
  softLimit?: number
  isCurrentPersonalAccess?: () => boolean
  allowSameSessionManualEvidence?: boolean
}): ProjectBriefResult {
  const { db, sessionId } = options
  if (db === null) return skipped('no-db')
  const isCurrent = options.isCurrentPersonalAccess
  if (isCurrent?.() === false) return skipped('no-binding')
  const personaId = options.personaId ?? 'main'
  const platform = options.platform ?? 'desktop'

  // 1) 绑定优先级最高：显式传了 projectId 就用它，否则按会话查绑定。
  let projectId = options.projectId ?? null
  let branchKey = options.branchKey ?? null
  if (projectId === null) {
    if (sessionId === null || sessionId.length === 0) return skipped('no-session')
    const binding = readActiveProjectBinding(db, sessionId, personaId, platform)
    if (binding === null) return skipped('no-binding')
    projectId = binding.projectId
  }

  // 2) 读 Checkpoint（head 或指定分支）。
  let view: CheckpointView | null = null
  try {
    const head = readCheckpoint(db, branchKey === null ? { projectId } : { projectId, branchKey })
    view = options.revision === undefined ? head : head && options.revision <= head.headRevision
      ? readCheckpointRevision(db, { checkpointId: head.checkpointId, revision: options.revision }) : null
  } catch {
    return skipped('no-checkpoint')
  }
  if (view === null || view.revision === null) return skipped('no-checkpoint')
  if (branchKey === null) branchKey = view.branchKey

  const revision = view.revision
  if (isCurrent) {
    const manualSession = platform === 'desktop' && options.allowSameSessionManualEvidence ? sessionId ?? undefined : undefined
    if (!checkpointEvidenceVisible(db, view, manualSession)) return skipped('source-unavailable')
    if (!isCurrent() || sessionId === null || readActiveProjectBinding(db, sessionId, personaId, platform)?.projectId !== projectId) {
      return skipped('no-binding')
    }
  }
  const hiddenReferences = countHiddenReferences(db, view.references)

  // 3) 按目标、阻塞、下一步、决策、已完成组装。
  const sections: Section[] = [
    {
      label: '当前任务',
      lines: revision.currentGoal === null || revision.currentGoal.trim().length === 0
        ? []
        : [revision.currentGoal.trim()],
    },
    {
      label: '还卡在哪',
      lines: revision.blockers.map((item) => item.trim()).filter((item) => item.length > 0),
    },
    {
      label: '接下来',
      lines: revision.nextSteps.map((item, index) => `${index + 1}. ${item.trim()}`).filter((item) => item.length > 3),
    },
    {
      label: '已冻结的决策',
      lines: revision.decisions.map((item) => item.trim()).filter(Boolean),
    },
    {
      label: '已经完成',
      lines: revision.completed.map((item) => item.trim()).filter(Boolean),
    },
  ]

  const limit = options.softLimit ?? PROJECT_BRIEF_SOFT_CHARS
  if (!Number.isSafeInteger(limit) || limit <= 0) return skipped('empty')
  const header = `项目 ${projectId}${branchKey === null || branchKey.length === 0 ? '' : ` / 分支 ${branchKey}`}` +
    `（Checkpoint ${view.checkpointId} r${revision.revision}）`
  const footer = hiddenReferences > 0
    ? `\n（有 ${hiddenReferences} 条引用的来源当前不可读，相关结论按未核实处理）`
    : ''

  const { text: body, dropped } = renderSections(sections, limit - header.length - 1 - footer.length)
  if (!body) return { ...skipped('empty'), dropped }

  return {
    text: `${header}\n${body}${footer}`,
    skipped: null,
    projectId,
    branchKey,
    checkpointId: view.checkpointId,
    revision: revision.revision,
    dropped,
    hiddenReferences,
  }
}

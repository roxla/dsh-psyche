/**
 * QQ 覆盖配置热重载的判定内核（QQ-CONFIG-RELOAD）。
 *
 * 背景：主人手工改 `qq-overrides.json` 之后，运行期每秒一次的 recheck 只在
 * 「桥不可信」时才重新应用；桥一旦可信就直接 return，于是「文件合法但内容变了」
 * 永远不会生效。控制中心「保存」又是另一条独立入口，两条路各写一套。
 *
 * 这里把判定抽成纯函数，`src/index.ts` 只有一个应用入口，三处（boot / recheck /
 * control）共用，判定里不含来源。
 *
 * 两类签名必须分开（第 60/8 轮评审第 1 条）：
 * - **文件签名**：只覆盖「文件里写了什么」——有没有 access 覆盖、覆盖值、有没有
 *   model 覆盖、回复时段。用于判断「同一个 revision 的内容是不是变了」。
 * - **生效签名**：文件 + 宿主兜底之后的最终配置，外加覆盖状态。用于判断「这次
 *   要不要重新应用」。宿主名单变了、生效值变了，即使文件一个字没动也要重算。
 *
 * 如果把两者合成一个，「清空覆盖后宿主改名单」会被误判成同 revision 内容冲突；
 * 只留生效签名，则「无覆盖」与「覆盖值恰好等于宿主值」会被去重，跳过
 * `applyAccess(null)`，旧覆盖继续生效。
 */

import type { QqOverlaySnapshot } from './qq-settings-overlay.js'

/** 上一次成功应用之后记住的东西。`revision` 是回滚水位，只抬不降。 */
export interface AppliedOverlayState {
  readonly revision: number
  readonly fileSignature: string | null
  readonly effectiveSignature: string | null
}

export const EMPTY_OVERLAY_STATE: AppliedOverlayState = {
  revision: -1,
  fileSignature: null,
  effectiveSignature: null,
}

/**
 * 判定结果：
 * - `apply`：应用这份快照；
 * - `record-revision`：内容没变、只是修订号更高，抬水位即可；
 * - `skip-unchanged`：内容与修订号都没变；
 * - `conflict-revision`：同一个修订号下文件内容变了，配置层已经冲突；
 * - `stale-revision`：修订号比已接受的更小，是旧配置回滚。
 */
export type OverlayApplyDecision =
  | 'apply'
  | 'record-revision'
  | 'skip-unchanged'
  | 'conflict-revision'
  | 'stale-revision'

/** 判定上下文。**故意不含 origin**：同一份快照不分来源。 */
export interface OverlayApplyContext {
  readonly trusted: boolean
}

/** 键序无关的规范化：同一份配置，字段顺序不同也算同一个签名。 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) sorted[key] = canonical(record[key])
    return sorted
  }
  return value
}

function normalizedSchedules(snapshot: QqOverlaySnapshot): Record<string, unknown> {
  const schedules: Record<string, unknown> = {}
  for (const key of Object.keys(snapshot.replySchedules).sort()) {
    schedules[key] = snapshot.replySchedules[key]
  }
  return schedules
}

/**
 * 文件签名：只看文件里写了什么，不含宿主兜底。
 *
 * 覆盖被清空时，覆盖值本身不再参与（`null`），这样「文件没改」就不会被误判成
 * 「同 revision 内容变了」。
 */
export function overlayFileSignature(snapshot: QqOverlaySnapshot): string {
  const access = snapshot.hasAccessOverride
    ? {
        owner: snapshot.access.owner,
        extra: [...snapshot.access.extra].sort(),
        groups: [...snapshot.access.groups].sort(),
      }
    : null
  const model = snapshot.hasModelOverride
    ? {
        provider: snapshot.modelSelection.provider,
        model: snapshot.modelSelection.model,
        reasoningEffort: snapshot.modelSelection.reasoningEffort ?? '',
      }
    : null
  return JSON.stringify(
    canonical({ access, model, schedules: normalizedSchedules(snapshot) }),
  )
}

/**
 * 生效签名：最终会改变行为的配置，外加「是否处于覆盖状态」。
 *
 * 覆盖状态必须进来：「没有覆盖」与「覆盖值恰好等于宿主值」此刻行为一样，但宿主
 * 名单一变就分道扬镳；只看值会跳过 `applyAccess(null)`，让旧覆盖残留。
 *
 * `revision`、`accessSource`/`modelSource` 这类元信息不进签名。
 */
export function overlaySignature(snapshot: QqOverlaySnapshot): string {
  const overlay = {
    access: snapshot.hasAccessOverride,
    model: snapshot.hasModelOverride,
  }
  const access = {
    owner: snapshot.access.owner,
    extra: [...snapshot.access.extra].sort(),
    groups: [...snapshot.access.groups].sort(),
  }
  const model = {
    provider: snapshot.modelSelection.provider,
    model: snapshot.modelSelection.model,
    reasoningEffort: snapshot.modelSelection.reasoningEffort ?? '',
  }
  return JSON.stringify(
    canonical({ overlay, access, model, schedules: normalizedSchedules(snapshot) }),
  )
}

/**
 * 判定这一次要不要应用。
 *
 * 顺序有讲究：回滚与冲突都在「可信恢复」之前判，否则损坏期间把文件改回旧版本
 * 就能绕过防回滚；内容去重放在最后，避免把「需要重新校验」误判成「没变」。
 */
export function decideOverlayApply(
  applied: AppliedOverlayState,
  snapshot: QqOverlaySnapshot,
  context: OverlayApplyContext,
): OverlayApplyDecision {
  if (applied.fileSignature === null) return 'apply'
  if (snapshot.revision < applied.revision) return 'stale-revision'
  const fileSignature = overlayFileSignature(snapshot)
  if (snapshot.revision === applied.revision && fileSignature !== applied.fileSignature) {
    return 'conflict-revision'
  }
  if (!context.trusted) return 'apply'
  if (overlaySignature(snapshot) === applied.effectiveSignature) {
    return snapshot.revision > applied.revision ? 'record-revision' : 'skip-unchanged'
  }
  return 'apply'
}

/** 记账：修订号只抬不降，两个签名取本次应用的那份。 */
export function rememberApplied(
  applied: AppliedOverlayState,
  snapshot: QqOverlaySnapshot,
): AppliedOverlayState {
  return {
    revision: Math.max(applied.revision, snapshot.revision),
    fileSignature: overlayFileSignature(snapshot),
    effectiveSignature: overlaySignature(snapshot),
  }
}

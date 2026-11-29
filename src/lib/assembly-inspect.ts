/**
 * 组装回执检查器：插件自己的只读出口。
 *
 * 现状与为什么要搬：回执以前只有一个出口——QQ 控制中心 iframe 的
 * `GET /api/diagnostics/assemblies`（`qq-control-center.ts`），它要 `x-control-token`
 * 且只在 QQ 页内嵌页里能取到。控制中心按冻结后的顺序要退役，而「这一轮到底往提示里
 * 放了什么」是诊断层的东西，不该绑在 QQ 通道上。所以这里把同一份数据搬到插件路由
 * `/api/psyche/assemblies`，由「运维」页的一张卡消费。
 *
 * 口径：
 * - 只读、无副作用，不落库、不 await 宿主 ready、不碰数据库；
 * - 单次最多 50 条（第 141 轮裁定回到 50；内存表容量 200 是另一回事，不影响查询上限）；
 * - 输出走 `AssemblyReceiptView`，不吐内部结构、不含任何可能承载原文的字段；
 * - 走管理令牌（`x-psyche-admin`）闸门，与 QQ 管理入口同一套授权。
 */

import {
  ASSEMBLY_BLOCK_NAMES,
  assemblyReceiptView,
  type AssemblyReceiptStore,
  type AssemblyReceiptView,
} from './assembly-receipt.js'

/** 默认取多少条。和诊断层的「首次展开」对齐：够看清最近几轮，又不至于拖慢首屏。 */
export const ASSEMBLY_INSPECT_DEFAULT_LIMIT = 20

/** 单次查询上限（第 141 轮裁定：50 条；与内存表全局容量 200 条不是同一件事）。 */
export const ASSEMBLY_INSPECT_MAX_LIMIT = 50

/** sessionId 只做等值筛选，超过这个长度一定是误用（会话 id 是宿主短标识）。 */
export const ASSEMBLY_INSPECT_MAX_SESSION_ID = 200

export interface AssemblyInspectQuery {
  /** 只看这一侧的回执；null = 全部会话。 */
  sessionId: string | null
  limit: number
  /** 参数不合法时的可读原因；非空时路由应回 400 而不是静默改写用户的选择。 */
  error: string | null
}

/**
 * 解析查询参数。
 *
 * `limit` 的非法值（空、非数、0、负数）落到默认值而不是报错——这类是「没填」，
 * 与「填了但填错」不同。`sessionId` 过长、或**填了但为空**都报错：静默忽略筛选
 * 会让人以为看的是某个会话，实际拿到的是全局，诊断时最怕这种。
 */
export function parseAssemblyInspectQuery(get: (name: string) => string | null): AssemblyInspectQuery {
  const rawSessionId = get('sessionId')
  const sessionId = (rawSessionId ?? '').trim()
  if (rawSessionId !== null && sessionId.length === 0) {
    return {
      sessionId: null,
      limit: ASSEMBLY_INSPECT_DEFAULT_LIMIT,
      error: 'sessionId 不能为空（要看全局请省略该参数）',
    }
  }
  if (sessionId.length > ASSEMBLY_INSPECT_MAX_SESSION_ID) {
    return {
      sessionId: null,
      limit: ASSEMBLY_INSPECT_DEFAULT_LIMIT,
      error: `sessionId 过长（上限 ${ASSEMBLY_INSPECT_MAX_SESSION_ID} 字符）`,
    }
  }
  const rawLimit = Number((get('limit') ?? '').trim())
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), ASSEMBLY_INSPECT_MAX_LIMIT)
      : ASSEMBLY_INSPECT_DEFAULT_LIMIT
  return { sessionId: sessionId.length > 0 ? sessionId : null, limit, error: null }
}

export interface AssemblyInspectBody {
  ok: true
  /** 回执表没接进来时 false（宿主刚起、或这个部署没接线），界面据此说「未接线」而不是「没有数据」。 */
  available: boolean
  /** 内存里现存的回执总数（不受 limit 影响）。 */
  size: number
  limit: number
  sessionId: string | null
  /** 块名清单：界面按它渲染固定顺序，不靠回执里出现的顺序。 */
  blockNames: readonly string[]
  items: AssemblyReceiptView[]
}

/**
 * 组装响应体。
 *
 * 顺序统一为**时间倒序**：`recent()` 给全局时已经是倒序，但给 sessionId 时返回的是
 * 「该会话最近 N 条」的升序切片——同一个接口两种顺序会让界面时正时倒，所以这里显式排。
 */
export function buildAssemblyInspectBody(
  store: AssemblyReceiptStore | null | undefined,
  query: AssemblyInspectQuery,
): AssemblyInspectBody {
  if (store === null || store === undefined) {
    return {
      ok: true,
      available: false,
      size: 0,
      limit: query.limit,
      sessionId: query.sessionId,
      blockNames: ASSEMBLY_BLOCK_NAMES,
      items: [],
    }
  }
  const items = store
    .recent(query.sessionId, query.limit)
    .slice()
    .sort((left, right) => {
      if (left.at !== right.at) return left.at < right.at ? 1 : -1
      return left.assemblyId < right.assemblyId ? 1 : -1
    })
    .map(assemblyReceiptView)
  return {
    ok: true,
    available: true,
    size: store.size,
    limit: query.limit,
    sessionId: query.sessionId,
    blockNames: ASSEMBLY_BLOCK_NAMES,
    items,
  }
}

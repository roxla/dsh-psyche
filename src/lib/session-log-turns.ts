/**
 * 从宿主会话日志恢复轮次身份（第 96/8 轮 S2 采集侧的修正版 A）。
 *
 * 为什么要它：`CaptureHost` 的轮次身份只存在内存 Map（`#turns` / `#turnSeqs`），插件重启就丢；
 * 宿主也不把 turn 号写进 `user/message`。但宿主**提供正式的会话历史读取接口**
 * （`ctx.get('sessionPersistence')`：`list()` + `open(id,'read')` + 分页 `read(offset,length)`），
 * 所以这里优先走这个接口，而不是直接读压缩日志文件。
 *
 * 关联规则不做时间邻近猜测、也不用「最近一次 turn/start」兜底：一条事件只属于它**所在的那个
 * turn 区间**——`turn/start` 的 seq 严格小于事件 seq，且在该轮 `turn/end` 的 seq 之前。
 *
 * 第 97/8 轮起收紧：只接受**完整闭合**的区间。缺 `turn/end`（开放到日志末尾）、`turn` 号不为正、
 * 起止倒序、与前一个区间重叠，一律丢弃；事件命中多个区间同样判为无法证明。这样做的代价是
 * 「日志截断或宿主不写 turn/end 时拿不到身份」，收益是绝不会把一条消息错绑到相邻轮次——
 * 错绑比漏绑更贵，因为后续封存、哈希、消费序号和水位会一起把错误素材固化下来。
 *
 * 第 98/8 轮再收紧两处：
 * ① **重叠要整体拒绝**。只丢后出现的区间、保留前一个，重叠区里的消息仍会命中前一轮，
 *    等于「过滤后只剩一个候选」把歧义洗成唯一——所以重叠的两段一起作废；轮号不增同样两段作废。
 * ② **读取有界超时**。宿主历史读取长期不返回时，到点即降级为 `unproven` 并清掉单飞记录，
 *    让后续消息继续走，不把采集队列吊死在一个读取上。
 */

export interface TurnSpan {
  readonly turn: number
  readonly startSeq: number
  readonly endSeq: number | null
}

/** 解析轮次区间。纯函数，便于单测；入参是宿主日志里的原始事件对象。 */
export function turnSpansOf(events: readonly unknown[]): TurnSpan[] {
  const raw: { turn: number; startSeq: number; endSeq: number | null }[] = []
  let current: { turn: number; startSeq: number; endSeq: number | null } | null = null
  for (const event of events) {
    if (typeof event !== 'object' || event === null) continue
    const row = event as Record<string, unknown>
    const type = typeof row.type === 'string' ? row.type : ''
    const seq = typeof row.seq === 'number' && Number.isFinite(row.seq) ? row.seq : null
    if (seq === null) continue
    if (type === 'turn/start') {
      if (current !== null) raw.push(current)
      const turnValue = (row.data as Record<string, unknown> | undefined)?.turn
      const turn = typeof turnValue === 'number' && Number.isFinite(turnValue) ? turnValue : -1
      current = { turn, startSeq: seq, endSeq: null }
      continue
    }
    if (type === 'turn/end' && current !== null) {
      current.endSeq = seq
      raw.push(current)
      current = null
    }
  }
  if (current !== null) raw.push(current)

  // 第 97/8 轮第 1 条：只接受**完整、可证明**的闭合区间。
  // 缺 turn/end（开放区间延伸到日志末尾）、turn 号不为正、起止倒序，一律丢弃。
  const closed: { turn: number; startSeq: number; endSeq: number }[] = []
  for (const span of raw) {
    if (span.endSeq === null) continue
    if (!Number.isInteger(span.turn) || span.turn <= 0) continue
    if (span.endSeq <= span.startSeq) continue
    closed.push({ turn: span.turn, startSeq: span.startSeq, endSeq: span.endSeq })
  }

  // 第 98/8 轮第 1 条 + 第 99/8 轮：重叠（以及轮号不增）必须**冲突双方一起作废**，
  // 而且必须能识别**嵌套**重叠。
  //
  // 只看相邻两段是不够的：A[1,100] / B[10,20] / C[30,40] 里 A 与 B 冲突双双作废后，
  // C 与 B 不冲突就被留下了 —— 但 C 仍然落在 A 的范围内，归属依旧无法证明。
  // 这里改成对所有配对做冲突判定：任何一对重叠（或轮号不增）就把两者都标作废，
  // 于是整条嵌套链一起作废，剩下的区间必然两两不相交。
  const dropped = new Set<number>()
  for (let i = 0; i < closed.length; i += 1) {
    for (let j = i + 1; j < closed.length; j += 1) {
      const left = closed[i]!
      const right = closed[j]!
      const overlaps = left.startSeq < right.endSeq && right.startSeq < left.endSeq
      if (overlaps || right.turn <= left.turn) {
        dropped.add(i)
        dropped.add(j)
      }
    }
  }
  return closed.filter((_, index) => !dropped.has(index))
}

/**
 * 事件 seq 落在哪个 turn 区间里；返回该轮 `turn/start` 的 seq。
 *
 * 严格要求 `startSeq < eventSeq` 且 `eventSeq < endSeq`（区间必须闭合），并且**只能命中一个**
 * 区间：零个或两个以上就是无法证明，返回 null。与 turn/start 或 turn/end 同号同样不归属。
 */
export function resolveTurnForSeq(spans: readonly TurnSpan[], eventSeq: number): number | null {
  let hit: number | null = null
  for (const span of spans) {
    if (eventSeq <= span.startSeq) continue
    if (span.endSeq === null || eventSeq >= span.endSeq) continue
    if (hit !== null) return null
    hit = span.startSeq
  }
  return hit
}

export interface SessionLogTurnSource {
  /** 返回该事件所属轮次的 `turn/start` seq；无法证明时返回 null。 */
  resolve(sessionId: string, eventSeq: number): Promise<number | null>
}

export interface PersistenceReadLike {
  read(offset: number, length: number): unknown | Promise<unknown>
  close(): unknown | Promise<unknown>
}

export interface SessionPersistenceLike {
  list(): unknown | Promise<unknown>
  open(id: string, mode: 'read'): unknown | Promise<unknown>
}

export interface SessionLogTurnIndexOptions {
  /** 每次读多少条；覆盖最近若干轮即可，不必读整份历史。 */
  readonly maxScan?: number
  /** 单次历史读取的硬超时（毫秒）；到点按「无法证明」处理，不阻塞采集队列。 */
  readonly readTimeoutMs?: number
  readonly logger?: { warn?: (message: string) => void }
  /** 直接注入服务（测试用）；优先级高于 `serviceProvider`。 */
  readonly service?: SessionPersistenceLike | null
  /** 宿主服务是懒挂载的，所以每次读都问一次（没挂载就返回 null）。 */
  readonly serviceProvider?: () => SessionPersistenceLike | null
}

interface CacheEntry {
  readonly key: string
  readonly spans: TurnSpan[]
}

/** 单次读取的请求身份：一旦等待方超时，它立刻失去缓存写权。 */
interface ReadToken {
  allowed: boolean
}

interface InflightRead {
  readonly task: Promise<CacheEntry | null>
  readonly token: ReadToken
}

function eventsOf(page: unknown): unknown[] {
  if (Array.isArray(page)) return page
  if (typeof page === 'object' && page !== null) {
    for (const key of ['events', 'entries', 'rows', 'items']) {
      const value = (page as Record<string, unknown>)[key]
      if (Array.isArray(value)) return value
    }
  }
  return []
}

/**
 * 读一次会话日志、缓存轮次区间；同一会话并发只读一次。
 *
 * 缓存键是「本次读到的最大 seq」，文件追加后自然失效；读失败或服务不可用一律返回 null，
 * 让调用方退回 `unproven`，绝不用猜测补齐。
 */
export class SessionLogTurnIndex implements SessionLogTurnSource {
  readonly #options: SessionLogTurnIndexOptions
  readonly #cache = new Map<string, CacheEntry>()
  readonly #inflight = new Map<string, InflightRead>()
  readonly #maxEntries = 8
  #service: SessionPersistenceLike | null | undefined

  constructor(options: SessionLogTurnIndexOptions = {}) {
    this.#options = options
    this.#service = options.service
  }

  /** 宿主上下文在插件生命周期里可能才可用，所以允许后置注入。 */
  attachService(service: SessionPersistenceLike | null): void {
    this.#service = service
    this.#cache.clear()
  }

  async resolve(sessionId: string, eventSeq: number): Promise<number | null> {
    if (!sessionId || !Number.isFinite(eventSeq)) return null
    const entry = await this.#loadWithinDeadline(sessionId)
    if (entry === null) return null
    return resolveTurnForSeq(entry.spans, eventSeq)
  }

  /**
   * 第 98/8 轮第 2 条：读取必须有界超时。
   *
   * 宿主读接口卡住时，`#load` 的 Promise 永远不 settle；这里到点就返回 null（= unproven），
   * 并且把该会话的单飞记录清掉，让下一次读取重新开始 —— 否则一条卡死的读取会把这个会话的
   * 后续所有补采一起吊死，采集队列就再也推不动了。
   */
  async #loadWithinDeadline(sessionId: string): Promise<CacheEntry | null> {
    const timeoutMs = this.#options.readTimeoutMs ?? 1500
    let timer: ReturnType<typeof setTimeout> | null = null
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
      // 定时器不应把宿主进程拖住
      ;(timer as { unref?: () => void }).unref?.()
    })
    const raced = this.#load(sessionId)
    try {
      const entry = await Promise.race([raced.task, deadline])
      if (entry === null) {
        // 第 100/8 轮：超时即**失去缓存写权**。哪怕它随后成功返回、哪怕它读到的 maxSeq
        // 更大更新，也不允许再写缓存 —— 「更旧」不能只靠 maxSeq 大小来判断（截断、轮转、
        // 分区重写都可能让旧快照的 maxSeq 反而更大）。
        raced.token.allowed = false
        if (this.#inflight.get(sessionId) === raced) {
          // 只清「本次真正在读的那一个」：否则慢读取返回时会把新一轮的单飞记录一起删掉。
          this.#inflight.delete(sessionId)
          this.#options.logger?.warn?.(
            `[psyche] 会话历史读取超时（${timeoutMs}ms），本轮标为无法证明，不阻塞后续采集`,
          )
        }
      }
      return entry
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  #load(sessionId: string): InflightRead {
    const service = this.#options.service === undefined ? this.#service : this.#options.service
    if (!service || typeof service.open !== 'function') {
      return { task: Promise.resolve(null), token: { allowed: true } }
    }
    const running = this.#inflight.get(sessionId)
    if (running !== undefined) return running
    // 自引用：finally 里要判断「还是不是当前那一个」，用 holder 绕开「先用后赋值」。
    const holder: { read: InflightRead | null } = { read: null }
    const token: ReadToken = { allowed: true }
    const task: Promise<CacheEntry | null> = (async (): Promise<CacheEntry | null> => {
      let handle: PersistenceReadLike | null = null
      try {
        handle = (await Promise.resolve(service.open(sessionId, 'read'))) as PersistenceReadLike | null
        if (!handle || typeof handle.read !== 'function') return null
        const page = await Promise.resolve(handle.read(0, this.#options.maxScan ?? 4096))
        const events = eventsOf(page)
        if (events.length === 0) return null
        let maxSeq = 0
        for (const event of events) {
          const seq = (event as Record<string, unknown>)?.seq
          if (typeof seq === 'number' && seq > maxSeq) maxSeq = seq
        }
        const entry: CacheEntry = { key: String(maxSeq), spans: turnSpansOf(events) }
        // 写权令牌已作废（等待方超时）时只把结果交给这一次调用，不落缓存。
        if (token.allowed) this.#remember(sessionId, entry)
        return entry
      } catch (error) {
        this.#options.logger?.warn?.(
          `[psyche] 会话历史读取失败，本轮标为无法证明：${error instanceof Error ? error.message : String(error)}`,
        )
        return null
      } finally {
        if (handle !== null) {
          try {
            await Promise.resolve(handle.close())
          } catch {
            // 关闭失败不影响本次结论
          }
        }
        // 只在「自己还是当前那一个」时清记录：超时分支可能已经把记录删掉并换了新的一轮。
        if (holder.read !== null && this.#inflight.get(sessionId) === holder.read) {
          this.#inflight.delete(sessionId)
        }
      }
    })()
    const read: InflightRead = { task, token }
    holder.read = read
    this.#inflight.set(sessionId, read)
    return read
  }

  /** 当前缓存的快照序号；只供测试与诊断（缓存本身不参与归属判定）。 */
  cachedSnapshotKey(sessionId: string): string | null {
    return this.#cache.get(sessionId)?.key ?? null
  }

  #remember(sessionId: string, entry: CacheEntry): void {
    // 过期读取迟到返回时不得倒灌旧缓存：只有读到的 maxSeq 更大（或还没有缓存）才写。
    const existing = this.#cache.get(sessionId)
    if (existing !== undefined && Number(entry.key) < Number(existing.key)) return
    this.#cache.set(sessionId, entry)
    while (this.#cache.size > this.#maxEntries) {
      const oldest = this.#cache.keys().next()
      if (oldest.done) break
      this.#cache.delete(oldest.value)
    }
  }
}

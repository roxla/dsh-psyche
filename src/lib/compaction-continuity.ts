import { dataRecord } from './ecosystem-manifest.js'

export interface ContinuityPoint {
  readonly projectId: string
  readonly bindingId: string
  readonly generation: string
  readonly checkpointId: string
  readonly revision: number
}

export interface CompactionProof {
  point: ContinuityPoint
  compactionId: string
  startSeq: number
  endSeq: number
  shadowFirst: number
  shadowLast: number
  shadowCount: number
  ownerTurn: number | null
  wakeStartSeq: number | null
  expiresAt: number
}

export interface CompactionProofStore {
  save(sessionId: string, proof: CompactionProof): void
  turn(sessionId: string, type: 'turn/start' | 'turn/end', seq: number, turn: number): void
  read(sessionId: string, point: ContinuityPoint, wakeStartSeq: number): number | null
}

interface Replacement {
  summarySeq: number
  first: number
  last: number
  shadowed: number[]
  committed: boolean
}

interface Tracked {
  authority: object
  deadline: number
  id: string
  startSeq: number
  lastSeq: number
  before: ContinuityPoint | null
  ownerTurn: number | null
  replacement: Replacement | null
  ready: boolean
  closed: boolean
  wakeTurn: number | null
  wakeStartSeq: number | null
}

const TRACK_LIMIT = 64
const SHADOW_LIMIT = 8192
const MAX_LIFETIME = 60 * 60_000

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function turnOf(input: unknown): number | null | undefined {
  return input === null || (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0) ? input : undefined
}

function turnSequence(id: string | null | undefined): number | null {
  const match = typeof id === 'string' ? /^turn@(\d+)$/u.exec(id) : null
  const sequence = match ? Number(match[1]) : null
  return positive(sequence) ? sequence : null
}

function sameScope(before: ContinuityPoint, current: ContinuityPoint | null): boolean {
  return current !== null && current.projectId === before.projectId && current.bindingId === before.bindingId &&
    current.generation === before.generation && current.checkpointId === before.checkpointId && current.revision >= before.revision
}

/** Tracks only durable host compaction facts. No message text enters this tracker. */
export class CompactionContinuity {
  readonly #sessions = new Map<string, Tracked>()
  readonly #proofs: CompactionProofStore | undefined
  #desktopTurns = new WeakMap<object, string>()
  #initialTurns = new WeakMap<object, { turnId: string; bindingId: string; generation: string }>()

  constructor(proofs?: CompactionProofStore) { this.#proofs = proofs }

  observe(sessionId: string, authority: object, input: unknown, before: () => ContinuityPoint | null, turnId?: string | null): true | void {
    try {
      const event = dataRecord(input)
      if (!positive(event.seq)) return
      const turnFact = event.type === 'turn/start' || event.type === 'turn/end' ? event.type : null
      const turn = turnFact ? turnOf(dataRecord(event.data).turn) : null
      if (turnFact === 'turn/start' && turnId !== undefined && turnSequence(turnId) !== event.seq) return
      if (turnFact && turn != null && this.#proofs) {
        try { this.#proofs.turn(sessionId, turnFact, event.seq, turn) } catch { /* Existing live state can still settle. */ }
      }
      const found = this.#sessions.get(sessionId)
      const tracked = found && found.authority === authority && found.deadline > Date.now() ? found : undefined
      if (found && !tracked) this.#sessions.delete(sessionId)
      if (tracked && event.seq <= tracked.lastSeq) return
      if (event.type === 'compaction/start') {
        const { compactionId, turn } = dataRecord(event.data)
        const ownerTurn = turnOf(turn)
        if (typeof compactionId !== 'string' || !compactionId || compactionId.length > 120 || ownerTurn === undefined) return
        this.#sessions.delete(sessionId)
        if (this.#sessions.size >= TRACK_LIMIT) this.#sessions.delete(this.#sessions.keys().next().value!)
        this.#sessions.set(sessionId, { authority, deadline: Date.now() + MAX_LIFETIME, id: compactionId, startSeq: event.seq,
          lastSeq: event.seq, before: before(), ownerTurn, replacement: null, ready: false, closed: false, wakeTurn: null, wakeStartSeq: null })
        return
      }
      if (!tracked) return
      tracked.lastSeq = event.seq
      if (turnFact) {
        if (!tracked.ready || turn == null) return
        if (event.type === 'turn/start' && tracked.wakeTurn === null) {
          tracked.wakeTurn = turn
          tracked.wakeStartSeq = event.seq
        }
        if (event.type === 'turn/end' && tracked.wakeTurn === turn) this.#discard(tracked)
      } else if (tracked.closed) return
      else if (event.type === 'compaction/summary') this.#readReplacement(tracked, event)
      else if (event.type === 'user/message') this.#confirmReplacement(tracked, event)
      else if (event.type === 'compaction/end') {
        const data = dataRecord(event.data)
        if (data.compactionId !== tracked.id) return
        tracked.closed = true
        if (data.error !== undefined || data.turn !== tracked.ownerTurn || !tracked.replacement?.committed ||
            event.seq <= tracked.replacement.summarySeq + 1) {
          this.#discard(tracked)
          return
        }
        tracked.ready = true
        tracked.wakeTurn = tracked.ownerTurn
        tracked.wakeStartSeq = tracked.ownerTurn === null ? null : turnSequence(turnId)
        if (tracked.before && this.#proofs && (tracked.ownerTurn === null || tracked.wakeStartSeq !== null)) {
          try {
            if (sameScope(tracked.before, before())) this.#proofs.save(sessionId, { point: tracked.before,
              compactionId: tracked.id, startSeq: tracked.startSeq, endSeq: event.seq,
              // The receipt stores numeric bounds. Surface endpoints can be interior sequence numbers.
              shadowFirst: Math.min(...tracked.replacement.shadowed), shadowLast: Math.max(...tracked.replacement.shadowed),
              shadowCount: tracked.replacement.shadowed.length,
              ownerTurn: tracked.ownerTurn, wakeStartSeq: tracked.wakeStartSeq, expiresAt: tracked.deadline })
          } catch { /* The bound project stays on its normal checkpoint brief if proof storage is unavailable. */ }
        }
        return true
      }
    } catch { /* Malformed facts produce no continuity hint. */ }
  }

  hint(sessionId: string, authority: object, current: ContinuityPoint | null, turnId?: string | null): string {
    const tracked = this.#sessions.get(sessionId)
    const sequence = turnSequence(turnId)
    let count = null
    if (this.#proofs && current && sequence !== null) {
      try { count = this.#proofs.read(sessionId, current, sequence) } catch { return '' }
    } else if (tracked && tracked.authority === authority && tracked.deadline > Date.now() && tracked.ready &&
        tracked.wakeTurn !== null && (tracked.before ? sameScope(tracked.before, current) : current === null) &&
        (turnId === undefined || (sequence !== null && sequence === tracked.wakeStartSeq))) {
      count = tracked.replacement?.shadowed.length ?? null
    }
    if (count === null) return ''
    const checkpoint = current ? `继续以当前项目检查点 r${current.revision} 为准。` : ''
    return `宿主已将较早的 ${count} 个上下文节点替换为摘要。沿用当前身份和会话。${checkpoint}需要旧细节时查询记忆，缺少证据就保持未知。`
  }

  /** Record the first trusted desktop turn even when a checkpoint takes priority. */
  desktopHint(authority: object, turnId: string | null): string {
    if (turnSequence(turnId) === null || !turnId) return ''
    const first = this.#desktopTurns.get(authority)
    if (first && first !== turnId) return ''
    this.#desktopTurns.set(authority, turnId)
    return '沿用当前身份，与本次桌面会话的用户交流。当前没有可用的项目检查点。需要旧细节时按权限查询记忆，缺少证据就保持未知。'
  }

  /** The same durable checkpoint can ground a newly active desktop session after startup. */
  initialHint(authority: object, turnId: string | null, checkpoint: ContinuityPoint | null): string {
    if (!turnId || !checkpoint) return ''
    const first = this.#initialTurns.get(authority)
    if (first?.bindingId === checkpoint.bindingId && first.generation === checkpoint.generation) {
      if (first.turnId !== turnId) return ''
    } else {
      this.#initialTurns.set(authority, { turnId, bindingId: checkpoint.bindingId, generation: checkpoint.generation })
    }
    return `沿用当前身份，与本次桌面会话的用户继续处理项目检查点 r${checkpoint.revision}。需要旧细节时查阅已有项目记录，缺少证据时保留未知项。`
  }

  clear(): void {
    this.#sessions.clear()
    this.#desktopTurns = new WeakMap()
    this.#initialTurns = new WeakMap()
  }

  #discard(tracked: Tracked): void {
    tracked.before = null
    tracked.replacement = null
    tracked.ready = false
    tracked.closed = true
  }

  #readReplacement(tracked: Tracked, event: Record<string, unknown>): void {
    const data = dataRecord(event.data)
    if (tracked.replacement || data.compactionId !== tracked.id || !positive(event.seq)) return
    const { start, end } = dataRecord(data.shadowedRange)
    const list = data.shadowedSeqs
    // DSH orders the span by surface position, including nodes replaced by newer events.
    // Validate every reference before matching the exact sequence against the replacement.
    if (!positive(start) || !positive(end) || !Array.isArray(list) || list.length < 1 || list.length > SHADOW_LIMIT ||
        list[0] !== start || list.at(-1) !== end) return
    const seen = new Set<number>()
    for (const seq of list) {
      if (!positive(seq) || seq >= tracked.startSeq || seen.has(seq)) return
      seen.add(seq)
    }
    tracked.replacement = { summarySeq: event.seq, first: start, last: end, shadowed: [...list] as number[], committed: false }
  }

  #confirmReplacement(tracked: Tracked, event: Record<string, unknown>): void {
    const replacement = tracked.replacement
    if (!replacement || replacement.committed || event.seq !== replacement.summarySeq + 1 || !event.surfaceOp) return
    const op = dataRecord(event.surfaceOp)
    const seqs = event.sourceEventSeqs
    if (op.op !== 'replace' || op.startSeq !== replacement.first || op.endSeq !== replacement.last || !Array.isArray(seqs) ||
        seqs.length !== replacement.shadowed.length + 2 || seqs[0] !== tracked.startSeq || seqs[1] !== replacement.summarySeq ||
        !replacement.shadowed.every((seq, index) => seq === seqs[index + 2])) return
    replacement.committed = true
  }
}

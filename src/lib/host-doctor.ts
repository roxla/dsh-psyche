import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { HttpRequest, HttpResponse, HttpRoute } from '@deepseek-ai/cordis'
import { DesktopRegionComparison, type RegionCall } from './desktop-region.js'
import type { ContextPressure } from './context-pressure.js'
import { sendJson } from './bootstrap-http.js'

// Resolve from the running host entry, never from the plugin's dependency tree.
export function hostRuntimeVersion(): string | null {
  try {
    const entry = createRequire(process.argv[1]!).resolve('@deepseek-ai/dsh-app-boot')
    const manifest = JSON.parse(readFileSync(join(dirname(entry), '../package.json'), 'utf8'))
    if (manifest.name === '@deepseek-ai/dsh-app-boot' && typeof manifest.version === 'string' &&
        /^\d+\.\d+\.\d+[\w.+-]*$/u.test(manifest.version)) return manifest.version
  } catch { /* The host can run without a resolvable app-boot entry. */ }
  return null
}

// 在模块加载时取证。只返回摘要，安装包清单还需由宿主外部与原始归档逐项比对。
export function loadedBuild(entry: string, schemaVersion: number) {
  const digest = (url: URL) => createHash('sha256').update(readFileSync(url)).digest('hex')
  let entrySha256: string | null = null
  let clientSha256: string | null = null
  try {
    entrySha256 = digest(new URL(entry))
    clientSha256 = digest(new URL('./client/index.js', entry))
    const manifest = JSON.parse(readFileSync(new URL('../development-artifact.json', entry), 'utf8'))
    if (typeof manifest.sourceCommit === 'string' && /^[a-f0-9]{40}$/u.test(manifest.sourceCommit) &&
        manifest.schemaVersion === schemaVersion && manifest.files?.['dist/index.js'] === entrySha256 &&
        manifest.files?.['dist/client/index.js'] === clientSha256) {
      return { entrySha256, clientSha256, schemaVersion, sourceCommit: manifest.sourceCommit }
    }
  } catch { /* 从源码加载或缺少可信的构建记录 */ }
  return { entrySha256, clientSha256, schemaVersion, sourceCommit: null }
}

const CHECKS = {
  agents: ['Agent 生命周期', '已观察同一会话的创建和释放'],
  compaction: ['上下文压缩', '已核对同一压缩的区间、替换和成功结果'],
  tools: ['工具守卫', '宿主已接受 QQ 工具守卫注册'],
  crossPlugin: ['跨插件能力调用', '已通过能力代理读取 Provider 的实际返回'],
  ipc: ['本机插件通信', '独立本机参与者已鉴权并激活'],
  facet: ['插件构件生命周期', '当前业务作用域已通过启动门禁'],
  ui: ['设置页连接', '已由宿主管理会话读取当前插件诊断'],
  groupProof: ['群输入证明', '已绑定宿主提供的最终输入证明边界'],
  model: ['模型流', '已观察宿主发出的助理流事件'],
  selection: ['会话实际选中', '已读回宿主选中的会话'],
  removal: ['移除与归档', '已核对宿主会话移除和归档的实际状态'],
  scheduler: ['调度', '已观察本业务实例的摘要定时回调'],
  artifact: ['当前产物', '已计算当前宿主入口文件的 SHA-256'],
} as const

type Check = keyof typeof CHECKS

// Global registration is a diagnostic hint only. Never call a tool or infer
// session access from a name supplied by a plugin.
export function observationInventory(tools:unknown, registry:()=>unknown) {
  let slot:'occupied'|'vacant'|'unknown' = 'unknown'
  let official = false
  try {
    const control = registry()
    if (control && typeof control === 'object' && 'providerName' in control) {
      const name = control.providerName
      official = name === 'dsh-cua'
      if (name === undefined) slot = 'vacant'
      else if (typeof name === 'string' && name.length) slot = 'occupied'
    }
  } catch { /* The optional service may be unloading. */ }
  const inventory = toolInventory(tools)
  return { slot, registered: inventory?.registered ?? null, overlap: !!inventory && (inventory.overlap || (official && (inventory.controls || inventory.vision))) }
}

const CUWIN_PREFIX = 'mcp__wincu__windows_computer_use_'
const observationTools = ['snapshot', 'accessibility_tree', 'list_windows', 'find', 'element_info', 'ocr', 'screenshot']
const readOnlyCuWin = new Set([...observationTools, 'health', 'wait', 'wait_for'])
const controlTools = ['click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'keypress', 'focus', 'invoke',
  'set_value', 'activate_window', 'close_window', 'move_window', 'batch', 'launch_app']

// Vision Control 3.0.2 has both action-only and mixed read/write tools.
const visionActions = new Set(['computer_click', 'computer_key', 'computer_type', 'computer_paste',
  'computer_scroll', 'computer_drag', 'computer_actions', 'computer_ui_action', 'computer_launch',
  'browser_actions', 'app_launch'])
const visionReads = ['computer_screenshot', 'computer_windows', 'computer_ui', 'computer_digest',
  'computer_watch', 'realtime_snapshot', 'browser_state']

const desktopReads = new Set([...visionReads, 'computer_clipboard', 'realtime_run', 'realtime_targets',
  'realtime_calibrate', 'realtime_status', 'realtime_replay', 'realtime_trace_read', 'app_env_audit',
  ...[...readOnlyCuWin].map(name => CUWIN_PREFIX + name)])

function visionWrite(name: string, args: unknown): boolean {
  if (visionActions.has(name)) return true
  if (name !== 'computer_clipboard' && name !== 'computer_windows' && name !== 'realtime_run') return false
  if (!args || typeof args !== 'object' || Array.isArray(args)) return true
  if (name === 'computer_windows') return 'focus_hwnd' in args
  if (name === 'computer_clipboard') return !('op' in args) || args.op !== 'get'
  return 'mode' in args && args.mode !== 'shadow' && args.mode !== 'replay'
}

function toolInventory(tools: unknown, agent?: object) {
  const registry = tools as { getAll?(scope?: object): readonly { name: string }[] } | undefined
  try {
    const definitions = agent ? registry?.getAll?.(agent) : registry?.getAll?.()
    if (!Array.isArray(definitions)) return null
    const names = new Set<string>()
    for (const item of definitions) {
      const name = item?.name
      if (typeof name !== 'string' || !name.trim() || name !== name.trim()) return null
      names.add(name)
    }
    const cuWin = (suffix: string) => names.has(CUWIN_PREFIX + suffix)
    const observes = observationTools.some(cuWin)
    const controls = controlTools.some(cuWin)
    const native = names.has('cua') || names.has('cua_run_code')
    const vision = [...visionActions].some(name => names.has(name))
    const overlap = Number(controls) + Number(native) + Number(vision) > 1
    const registered: string[] = []
    if (observes) registered.push('CUWin 窗口观察')
    if (controls) registered.push('CUWin 操作')
    if (native) registered.push('DSH 电脑控制')
    if (visionReads.some(name => names.has(name))) registered.push('Vision Control 观察')
    if (vision) registered.push('Vision Control 操作')
    if (names.has('computer_digest')) registered.push('区域指纹')
    if (names.has('watch_together')) registered.push('同步陪看')
    if (names.has('vision_ocr')) registered.push('视觉文字识别')
    if (names.has('video_storyboard')) registered.push('视频分镜')
    if (names.has('video_zoom')) registered.push('视频局部放大')
    const regionTool = definitions.find(tool => tool.name === 'computer_digest')
    return { registered, controls, native, vision, overlap, regionTool }
  } catch { return null }
}

const videoObservation = new Set(['watch_together', 'video_storyboard', 'video_zoom'])
const screenObservation = new Set(['computer_digest', 'computer_screenshot', 'computer_watch', 'realtime_snapshot',
  CUWIN_PREFIX + 'screenshot', CUWIN_PREFIX + 'snapshot', CUWIN_PREFIX + 'ocr'])

type DesktopChange = {
  revision: string; watchOnly: boolean; current(): boolean
  compareRegion?: boolean; ownerSignal?: AbortSignal; blockObservation?: boolean; stopRevision?: string
}

// Scope the restriction to the live session. A replacement agent must read
// the restriction again before it can change it, even when the ID is reused.
export class DesktopObservationPolicy {
  readonly #sessions = new WeakMap<object, {
    agent: object; binding: object; revision: string; watchOnly: boolean; blockObservation: boolean
  }>()

  readonly #agentSessions = new WeakMap<object, object>()
  readonly #regions = new Map<object, DesktopRegionComparison>()
  readonly #jobs = new Map<object, Set<{
    video: boolean; agent: object; definition?: object; controller: AbortController
  }>>()

  readonly #jobRevision = new WeakMap<object, string>()

  private progress(session: object, agent: object) {
    const jobs = Array.from(this.#jobs.get(session) ?? []).filter(job => job.agent === agent)
    if (!jobs.length) return undefined
    return { source: jobs[0]!.video ? 'video' : 'screen', total: jobs.length,
      stopping: jobs.filter(job => job.controller.signal.aborted).length, revision: this.#jobRevision.get(session) }
  }

  // Keep the source reserved until the host finishes draining a cancelled call.
  async dispatch(call: RegionCall, next: () => Promise<unknown>) {
    const video = videoObservation.has(call.name)
    if (!video && !screenObservation.has(call.name)) return next()
    const agent = call.agent
    const session = agent?.session
    if (!agent || !session) return next()
    this.bindSession(agent, session)
    if (!video && this.observationBlocked(session)) throw new Error('本会话已关闭桌面观察。')
    const jobs = this.#jobs.get(session) ?? new Set()
    for (const job of jobs) {
      if (job.video !== video) throw new Error('本会话正在使用另一种画面来源，请先结束当前观察。')
    }
    const original = call.signal
    const controller = new AbortController()
    const job = { video, agent, definition: call.definition, controller }
    const signal = original ? AbortSignal.any([original, controller.signal]) : controller.signal
    call.signal = signal
    this.#jobs.set(session, jobs)
    jobs.add(job)
    this.#jobRevision.set(session, randomUUID())
    try {
      if (signal.aborted) throw new Error('观察已结束。')
      const result = await next()
      if (signal.aborted || agent.session !== session) throw new Error('观察已结束。')
      return result
    } finally {
      jobs.delete(job)
      this.#jobRevision.set(session, randomUUID())
      if (!jobs.size) this.#jobs.delete(session)
      call.signal = original
    }
  }

  refreshSources(tools: unknown) {
    const registry = tools as { getAll?(agent: object): readonly object[] } | undefined
    const seen = new Map<object, Set<object>>()
    const visible = (agent: object, definition: object) => {
      let definitions = seen.get(agent)
      if (!definitions) {
        try { definitions = new Set(registry?.getAll?.(agent)) }
        catch { definitions = new Set<object>() }
        seen.set(agent, definitions)
      }
      return definitions.has(definition)
    }
    for (const [agent, comparison] of this.#regions) {
      if (!comparison.status() || !visible(agent, comparison.definition)) this.stopComparison(agent)
    }
    for (const jobs of this.#jobs.values()) {
      for (const job of jobs) {
        if (job.definition && !visible(job.agent, job.definition)) job.controller.abort()
      }
    }
  }

  private cancelJobs(session: object, desktopOnly = false) {
    for (const job of this.#jobs.get(session) ?? []) {
      if (!desktopOnly || !job.video) job.controller.abort()
    }
  }

  readonly #currentBinding?: (agent: object) => object | null

  constructor(currentBinding?: (agent: object) => object | null) {
    this.#currentBinding = currentBinding
  }

  stopComparison(agent: object) {
    this.#regions.get(agent)?.close()
    this.#regions.delete(agent)
  }

  observe(call: RegionCall, result?: { isError?: boolean; value?: unknown }) {
    if (call?.name !== 'computer_digest' || !call.agent) return
    const agent = call.agent
    if (agent.session) this.bindSession(agent, agent.session)
    const comparison = this.#regions.get(agent)
    if (!comparison) return
    try {
      const state = agent.session && this.#sessions.get(agent.session)
      if (call.definition !== comparison.definition || !state?.watchOnly || state.agent !== agent ||
          this.#currentBinding?.(agent) !== state.binding ||
          !comparison.status()) return this.stopComparison(agent)
      if (result === undefined) comparison.begin(call)
      else comparison.finish(call, result)
    } catch { this.stopComparison(agent) }
  }

  readonly #filters = new Map<object, () => void>()

  // A reused Agent can outlive a Session, including one with the same public id.
  private bindSession(agent: object, session: object) {
    const previous = this.#agentSessions.get(agent)
    if (previous === session) return
    if (previous) this.release(agent)
    this.#agentSessions.set(agent, session)
  }

  release(agent: object) {
    this.#agentSessions.delete(agent)
    for (const jobs of this.#jobs.values()) {
      for (const job of jobs) if (job.agent === agent) job.controller.abort()
    }
    this.clearFilter(agent)
  }

  private clearFilter(agent: object) {
    this.stopComparison(agent)
    const dispose = this.#filters.get(agent)
    this.#filters.delete(agent)
    try { dispose?.() } catch { /* Agent scope may already be disposed. */ }
  }

  endSession(session: object) {
    this.cancelJobs(session)
    const state = this.#sessions.get(session)
    this.#sessions.delete(session)
    if (state && this.#agentSessions.get(state.agent) === session) this.release(state.agent)
  }

  dispose() {
    for (const session of this.#jobs.keys()) this.cancelJobs(session)
    for (const agent of this.#regions.keys()) this.stopComparison(agent)
    for (const agent of this.#filters.keys()) this.release(agent)
  }

  present(agent: object) {
    try {
      const { ctx, session } = agent as {
        session?: object
        ctx?: { tools?: { restrict?(filter: { deny: string[] }): () => void } }
      }
      if (session) this.bindSession(agent, session)
      if (!session || !this.restricted(session)) {
        this.clearFilter(agent)
        return
      }
      if (this.#filters.has(agent)) return
      const deny = ['cua', 'cua_run_code', ...visionActions, ...[...controlTools, 'tools'].map(name => CUWIN_PREFIX + name)]
      if (this.observationBlocked(session)) deny.push(...desktopReads)
      const dispose = ctx?.tools?.restrict?.({ deny })
      if (typeof dispose === 'function') this.#filters.set(agent, dispose)
    } catch { /* The dispatch guard remains authoritative on hosts without scoped filters. */ }
  }

  observationBlocked(session: object): boolean {
    return this.#sessions.get(session)?.blockObservation === true
  }

  restricted(session: object): boolean {
    return this.#sessions.get(session)?.watchOnly === true
  }

  inspect(session: object, agent: object, binding: object, change?: DesktopChange, regionTool?: object) {
    let state = this.#sessions.get(session)
    if (!state || state.agent !== agent || state.binding !== binding) {
      if (state && this.#agentSessions.get(state.agent) === session) this.release(state.agent)
      state = { agent, binding, revision: randomUUID(), watchOnly: state?.watchOnly ?? false,
        blockObservation: state?.blockObservation ?? false }
      this.#sessions.set(session, state)
    }
    this.bindSession(agent, session)
    if (this.#regions.get(agent)?.definition !== regionTool) this.stopComparison(agent)
    if (change && (change.revision !== state.revision || !change.current())) return null
    if (change?.stopRevision !== undefined) {
      if (change.stopRevision !== this.#jobRevision.get(session) || !this.progress(session, agent)) return null
      this.#jobRevision.set(session, randomUUID())
      for (const job of Array.from(this.#jobs.get(session) ?? [])) {
        if (job.agent === agent) job.controller.abort()
      }
    } else if (change) {
      if (change.blockObservation && !change.watchOnly) return null
      if (state.blockObservation && change.compareRegion !== undefined) return null
      if (change.compareRegion && (state.blockObservation || change.blockObservation || !state.watchOnly || !change.watchOnly || !change.ownerSignal ||
          change.ownerSignal.aborted || !this.#currentBinding || !regionTool)) return null
      this.stopComparison(agent)
      if (change.compareRegion && change.ownerSignal && regionTool) {
        this.#regions.set(agent, new DesktopRegionComparison(change.ownerSignal, regionTool))
      }
      state.revision = randomUUID()
      state.watchOnly = change.watchOnly
      if (state.blockObservation !== !!change.blockObservation) {
        state.blockObservation = !!change.blockObservation
        if (state.blockObservation) this.cancelJobs(session, true)
        this.clearFilter(agent)
      }
    }
    this.present(agent)
    const comparison = this.#regions.get(agent)
    const region = comparison?.status()
    if (!region) this.stopComparison(agent)
    return { revision: state.revision, watchOnly: state.watchOnly, blockObservation: state.blockObservation,
      activity: this.progress(session, agent),
      ...(region ? { region, remainingMs: comparison?.remainingMs() } : {}) }
  }
}

interface SessionInventory {
  contextPressure?: ContextPressure
  registered: string[]
  overlap: boolean
  policy?: NonNullable<ReturnType<DesktopObservationPolicy['inspect']>>
}

export function sessionInventory(id: unknown, options: {
  agent(id: string): { session?: { id?: string } } | undefined
  session(id: string): unknown
  desktopBinding(agent: object): object | null
  pressure?(session: object): ContextPressure | undefined
  tools: unknown
  policy?: DesktopObservationPolicy
}, change?: DesktopChange): SessionInventory | null {
  if (typeof id !== 'string' || !id || id.length > 256 || id.trim() !== id) return null
  try {
    const agent = options.agent(id)
    const session = agent?.session
    if (!agent || !session || session.id !== id || options.session(id) !== session) return null
    const binding = options.desktopBinding(agent)
    if (!binding) return null
    // Registry reads and scoped restrictions can synchronously replace the agent.
    const current = () => options.agent(id) === agent && agent.session === session &&
      session.id === id && options.session(id) === session && options.desktopBinding(agent) === binding
    let inventory = toolInventory(options.tools, agent)
    if (!inventory || !current()) return null
    const regionTool = inventory.regionTool
    const policy = options.policy?.inspect(session, agent, binding, change, regionTool)
    if (!policy && (change || options.policy)) return null
    if (change || policy?.watchOnly) {
      if (!current()) return null
      inventory = toolInventory(options.tools, agent)
      if (!inventory || !current() || (change && !change.current())) return null
      if (policy?.region && regionTool !== inventory.regionTool) {
        options.policy?.stopComparison(agent)
        return null
      }
    }
    const result: SessionInventory = { registered: inventory.registered, overlap: inventory.overlap }
    if (policy) result.policy = policy
    const pressure = options.pressure?.(session)
    if (pressure) result.contextPressure = pressure
    return result
  } catch { return null }
}

// The host evaluates this after its own approvals. A denial is local to one
// tool call. All other tools still go through the normal permission pipeline.
export function installDesktopControlGuard(tools: unknown, active: (value: boolean) => void,
  policy?: DesktopObservationPolicy) {
  type Call = RegionCall
  const host = tools as { guard?(check: (call: Call) => string | undefined): () => void } | undefined
  try {
    const dispose = host?.guard?.(call => {
      try {
        const { name, agent } = call
        if (policy && desktopReads.has(name)) {
          const session = agent?.session
          if (!session) return '暂时无法核对当前会话的观察权限。'
          if (policy.observationBlocked(session)) return '已关闭本会话的桌面观察和操作。'
        }
        if (name === 'computer_digest') {
          policy?.observe(call)
          return
        }
        const native = name === 'cua' || name === 'cua_run_code'
        const vision = visionWrite(name, call.arguments)
        if (!native && !vision && (!policy || typeof name !== 'string' || !name.startsWith(CUWIN_PREFIX) ||
            readOnlyCuWin.has(name.slice(CUWIN_PREFIX.length)))) return
        const session = agent?.session
        if (!session) return '暂时无法核对当前会话的电脑操作端。'
        if (policy?.restricted(session)) return '本会话的电脑工具处于仅观看模式，已拒绝操作。'
        if (!native && !vision) return
        const inventory = toolInventory(tools, agent)
        if (!inventory || agent.session !== session) return '暂时无法读取当前会话的电脑操作端。'
        if (policy?.restricted(session)) return '本会话的电脑工具处于仅观看模式，已拒绝操作。'
        if (inventory.controls) return '本会话已有 CUWin 操作入口。请使用已授权的 CUWin，或先在此会话停用其操作工具。'
        if (vision && inventory.native) return '本会话已有 DSH 电脑控制入口，请先停用该操作端。'
      } catch { return '暂时无法核对当前会话的电脑操作端。' }
    })
    if (typeof dispose === 'function') {
      active(true)
      return () => {
        active(false)
        dispose()
      }
    }
  } catch { /* The optional guard service may be absent or unloading. */ }
  active(false)
  return () => {}
}

export class HostDoctor {
  readonly #observed = new Map<Check, string>()
  readonly #seenAgents = new Set<string>()
  readonly #artifactSha256: string | null

  constructor(artifactUrl: string) {
    try { this.#artifactSha256 = createHash('sha256').update(readFileSync(new URL(artifactUrl))).digest('hex') }
    catch { this.#artifactSha256 = null }
    if (this.#artifactSha256) this.observe('artifact')
  }

  observe(check: Check): void {
    this.#observed.set(check, new Date().toISOString())
  }

  agentCreated(sessionId: string): void {
    if (this.#seenAgents.size >= 256) this.#seenAgents.delete(this.#seenAgents.values().next().value!)
    this.#seenAgents.add(sessionId)
  }

  agentDisposed(sessionId: string): void {
    if (this.#seenAgents.delete(sessionId)) this.observe('agents')
  }

  status(current: { ready: boolean; guardInstalled: boolean; guardAvailable: boolean; connectedPeers: boolean; groupProofBound: boolean }) {
    const live = { facet: current.ready, tools: current.ready && current.guardInstalled,
      ipc: current.ready && current.connectedPeers, groupProof: current.ready && current.groupProofBound }
    const checks = Object.entries(CHECKS).map(([key, [label, evidence]]) => {
      const id = key as Check
      const at = this.#observed.get(id) ?? null
      const active = Object.hasOwn(live, key) ? live[key as keyof typeof live] : at !== null
      const unsupported = id === 'tools' && current.ready && !current.guardAvailable
      return { id, label, status: active ? 'SUPPORTED' : unsupported ? 'UNSUPPORTED' : 'UNVERIFIED',
        evidence: active ? evidence : unsupported ? '当前宿主未提供 tools.guard' : '当前业务实例尚无运行证据', at }
    })
    return { artifactSha256: this.#artifactSha256, checks }
  }
}

export function hostDoctorRoute(options: {
  guard(request: HttpRequest, response: HttpResponse): boolean
  status(): ReturnType<HostDoctor['status']>
  session?(id: unknown): ReturnType<typeof sessionInventory>
  desktopGuard?(): boolean
}): HttpRoute {
  return {
    kind: 'exact', path: '/api/psyche/host-doctor',
    handler(request, response) {
      if (!options.guard(request, response)) return
      response.setHeader?.('Cache-Control', 'no-store')
      if (request.body && Object.hasOwn(request.body, 'sessionId')) {
        const { sessionId } = request.body as Record<string, unknown>
        sendJson(response, 200, { ok: true, session: options.session?.(sessionId) ?? null,
          desktopGuard: options.desktopGuard?.() === true })
        return
      }
      sendJson(response, 200, { ok: true, ...options.status() })
    },
  }
}

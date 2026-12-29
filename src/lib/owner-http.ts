import type { HttpRequest, HttpResponse, HttpRoute } from '@deepseek-ai/cordis'
import { readManagementBody, sendJson } from './bootstrap-http.js'
import { OwnerProofBusyError, type EcosystemOwner, type OwnerPrincipal } from './ecosystem-owner.js'
import { ecosystemWire } from './ecosystem-manifest.js'
import { AdminTokenHolder, checkAdminRequest } from './qq-admin-auth.js'

const SESSION_PATH = '/api/psyche/qq/admin/session'
const BOOTSTRAP_SESSION_PATH = '/api/psyche/owner/bootstrap-session'
const PROOF_HEADER = 'x-psyche-owner-proof'
const requestOwners = new WeakMap<HttpRequest, OwnerPrincipal & { isCurrent(): boolean; signal: AbortSignal }>()

export function authenticatedOwner(request: HttpRequest) {
  return requestOwners.get(request) ?? null
}

type Authority = 'public' | 'public-asset' | 'owner' | 'bootstrap' | 'session' | 'bootstrap-session'
type Method = 'GET' | 'POST'

const policies: readonly { authority: Authority; methods: readonly Method[]; paths: readonly string[] }[] = [
  { authority: 'public', methods: ['GET'], paths: ['/status'] },
  { authority: 'public-asset', methods: ['GET'], paths: ['/assets/echarts.js'] },
  { authority: 'public', methods: ['POST'], paths: ['/owner/challenge'] },
  { authority: 'session', methods: ['POST'], paths: ['/qq/admin/session'] },
  { authority: 'bootstrap-session', methods: ['POST'], paths: ['/owner/bootstrap-session'] },
  { authority: 'bootstrap', methods: ['GET'], paths: ['/init', '/restore/status'] },
  { authority: 'bootstrap', methods: ['POST'], paths: [
    '/init/preset', '/init/custom', '/init/accept-drift', '/init/adopt-existing', '/init/finish',
    '/restore/prepare', '/restore/confirm', '/restore/cancel',
  ] },
  { authority: 'owner', methods: ['GET'], paths: [
    '/panel', '/assemblies', '/mood', '/qq', '/qq/workspace', '/qq/admin/model/efforts', '/qq/admin/session-history',
    '/qq/admin/reply-status', '/qq/admin/diagnostics', '/qq/diagnostics', '/qq/diagnostics/export', '/sea', '/node',
    '/usage', '/archives', '/injection', '/disclosure/grants', '/project-handoff',
  ] },
  { authority: 'owner', methods: ['POST'], paths: [
    '/owner/logout', '/ecosystem', '/host-doctor', '/desktop-policy', '/qq/admin/provider', '/qq/admin/access/clear',
    '/qq/admin/access/reapply', '/qq/admin/access/regrant', '/qq/admin/model/clear', '/qq/admin/blocked/clear',
    '/prefs', '/proposals/decide', '/disclosure/grant', '/disclosure/revoke', '/remember-message',
    '/project-handoff/preview', '/project-handoff/save', '/project-handoff/continue',
  ] },
  { authority: 'owner', methods: ['GET', 'POST'], paths: [
    '/ops', '/qq/admin/access', '/qq/admin/model', '/qq/admin/workspace', '/qq/admin/bridge', '/qq/admin/snowluma',
    '/qq/admin/blocked', '/qq/admin/reply-schedules', '/qq/admin/contact-limits', '/qq/admin/quota', '/qq/admin/slang',
  ] },
]

export const OWNER_HTTP_POLICIES = Object.freeze(policies.flatMap(({ authority, methods, paths }) =>
  paths.map(path => Object.freeze({ path: `/api/psyche${path}`, authority, methods }))))
const policyByPath = new Map<string, (typeof OWNER_HTTP_POLICIES)[number]>(OWNER_HTTP_POLICIES.map(policy => [policy.path, policy]))

export class OwnerHttpAuthority {
  readonly bootstrap = new AdminTokenHolder()
  readonly owner: EcosystemOwner
  readonly admin: AdminTokenHolder
  readonly #routes = new Map<string, HttpRoute>()
  readonly #logout = new Set<(owner: string) => void>()
  readonly #expires = { owner: 0, bootstrap: 0 }
  #generation = 0
  #lifetime = new AbortController()
  #closed = false

  constructor(owner: EcosystemOwner, admin: AdminTokenHolder) {
    this.owner = owner
    this.admin = admin
    this.register(ownerChallengeRoute(owner))
    for (const [path, scope] of [[SESSION_PATH, 'owner'], [BOOTSTRAP_SESSION_PATH, 'bootstrap']] as const) {
      this.register({ kind: 'exact', path, handler: (_request, response) => {
        const holder = scope === 'owner' ? this.admin : this.bootstrap
        if (this.#expires[scope] <= performance.now()) {
          holder.rotate()
          this.#expires[scope] = performance.now() + (scope === 'owner' ? 600_000 : 300_000)
        }
        sendJson(response, 200, { ok: true, token: holder.token, scope,
          expiresInMs: Math.max(0, Math.floor(this.#expires[scope] - performance.now())) })
      } })
    }
    this.register({ kind: 'exact', path: '/api/psyche/owner/logout', handler: (request, response) => {
      const owner = authenticatedOwner(request)
      // Retire both sessions even if a durable activity cannot be cancelled.
      const revocations = [...this.#logout]
      this.rotate()
      let failed = false
      if (owner) {
        for (const revoke of revocations) {
          try { revoke(owner.id) } catch { failed = true }
        }
      }
      if (failed) {
        sendJson(response, 503, { ok: false, error: { code: 'E_OWNER_LOGOUT_UNAVAILABLE', message: '管理会话已失效，部分活动未确认撤销，请重新验证后重试锁定' } })
        return
      }
      sendJson(response, 200, { ok: true })
    } })
  }

  rotate(): void {
    this.#generation++
    const previous = this.#lifetime
    this.#lifetime = new AbortController()
    this.#expires.owner = 0
    this.#expires.bootstrap = 0
    this.admin.rotate()
    this.bootstrap.rotate()
    this.owner.rotate()
    previous.abort()
  }

  currentToken(scope: 'owner' | 'bootstrap'): string | null {
    return this.#expires[scope] > performance.now() ? (scope === 'owner' ? this.admin : this.bootstrap).token : null
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#routes.clear()
    this.#logout.clear()
    this.rotate()
  }

  onLogout(revoke: (owner: string) => void): () => void {
    this.#logout.add(revoke)
    return () => { this.#logout.delete(revoke) }
  }

  register(route: HttpRoute): () => void {
    // Only the gateway is registered with the host. This table accepts explicit, exact paths.
    if (this.#closed || route.kind !== 'exact' || !policyByPath.has(route.path)) return () => {}
    if (this.#routes.has(route.path)) throw new Error(`Psyche duplicate HTTP route ${route.path}`)
    const lifetime = new AbortController()
    const protectedRoute = ownerProtectedRoute(route, this, lifetime.signal)
    this.#routes.set(route.path, protectedRoute)
    return () => {
      if (this.#routes.get(route.path) !== protectedRoute) return
      this.#routes.delete(route.path)
      lifetime.abort()
    }
  }

  gateway(): HttpRoute {
    // DSH 0.3.0 起 WebRoute 的前缀匹配是 `pathname === prefix || pathname.startsWith(prefix + '/')`，
    // 所以注册路径**不能带尾斜杠**（旧的 `/api/psyche/` 会让所有 `/api/psyche/*` 落空、被宿主回 404）。
    // 宿主 Peer 验证通过后，再由内部精确路由执行 Owner 证明及管理会话检查。
    return { kind: 'prefix', path: '/api/psyche', auth: 'required', handler: async (request, response, peer) => {
      let path: string | null = null
      try { path = new URL(request.url ?? '', 'http://127.0.0.1').pathname } catch { /* malformed path */ }
      const route = path === null ? undefined : this.#routes.get(path)
      if (!route) { deny(response, 'E_OWNER_ROUTE', '此入口未获得授权'); return }
      await route.handler(request, response, peer)
    } }
  }

  generation(): number { return this.#generation }
  signal(): AbortSignal { return this.#lifetime.signal }
}

function deny(response: HttpResponse, code: string, message: string): void {
  sendJson(response, 403, { ok: false, error: { code, message } })
}

function isAdminRequest(request: HttpRequest, response: HttpResponse, method: Method, token: string | null, session = false): boolean {
  if (!session && token === null) {
    deny(response, 'E_OWNER_SESSION_EXPIRED', '本机管理会话已到期')
    return false
  }
  const decision = checkAdminRequest(request, { method, token: token ?? '', requireToken: !session, requireSessionHeader: session })
  if (decision.ok) return true
  sendJson(response, 403, { ok: false, error: { code: `E_ADMIN_${decision.code}`, message: decision.message } })
  return false
}

function keyFault(owner: EcosystemOwner, response: HttpResponse): boolean {
  const code = owner.keyFault
  if (!code) return false
  deny(response, code, {
    E_OWNER_KEY_CONFLICT: '宿主设置与启动环境中的 Owner 公钥不一致，请统一配置并重载',
    E_OWNER_KEY_INVALID: 'Owner 公钥格式无效，请使用 Ed25519 SPKI Base64URL',
    E_OWNER_KEY_REQUIRED: '请先在宿主绑定 Owner 公钥',
  }[code])
  return true
}

export function ownerChallengeRoute(owner: EcosystemOwner): HttpRoute {
  return { kind: 'exact', path: '/api/psyche/owner/challenge', handler(request, response) {
    if (!isAdminRequest(request, response, 'POST', null, true)) return
    if (keyFault(owner, response)) return
    sendJson(response, 200, { ok: true, ...owner.challenge(), fingerprint: owner.principalId?.slice('host:owner:'.length) })
  } }
}

/** The router supplies the route and scope. A request cannot assert its own authority. */
function ownerProtectedRoute(route: HttpRoute, auth: OwnerHttpAuthority, lifetime: AbortSignal): HttpRoute {
  // Persona、语音和技能在同一路由的多次请求间用 signal 识别同一个授权代次。
  const operations = new WeakMap<AbortSignal, AbortSignal>()
  const policy = policyByPath.get(route.path)
  return { ...route, async handler(request, response, peer) {
    if (peer && (!peer.signal || peer.signal.aborted)) {
      deny(response, 'E_OWNER_PEER_EXPIRED', '宿主登录已失效')
      return
    }
    const method = request.method?.toUpperCase()
    if (!policy || (method !== 'GET' && method !== 'POST') || !policy.methods.includes(method) || lifetime.aborted) {
      deny(response, 'E_OWNER_ROUTE', '此入口或方法未获得授权')
      return
    }
    if (policy.authority === 'public' || policy.authority === 'public-asset') { await route.handler(request, response); return }
    const session = policy.authority === 'session' || policy.authority === 'bootstrap-session'
    const scope = policy.authority === 'bootstrap' || policy.authority === 'bootstrap-session' ? 'bootstrap' : 'owner'
    if (keyFault(auth.owner, response)) return
    // Request proof is checked before the token so a fresh client can discover Owner sign-in.
    const proofHeader = Object.entries(request.headers ?? {}).find(([name]) => name.toLowerCase() === PROOF_HEADER)?.[1]
    if (typeof proofHeader !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/u.test(proofHeader)) {
      deny(response, 'E_OWNER_PROOF_REQUIRED', '请验证本机 Owner')
      return
    }
    const token = auth.currentToken(scope)
    if (!isAdminRequest(request, response, method, token, session)) return
    const generation = auth.generation()
    // 宿主 Peer 仅用于撤销，授权仍需逐请求核验 Owner 证明。旧宿主没有第三参数。
    const connection = peer?.signal ?? lifetime
    let signal = operations.get(connection)
    if (!signal || signal.aborted) {
      signal = AbortSignal.any(peer ? [auth.signal(), lifetime, connection] : [auth.signal(), lifetime])
      operations.set(connection, signal)
    }
    const isCurrent = () => !signal.aborted && auth.generation() === generation && (session || auth.currentToken(scope) === token)
    let principal: OwnerPrincipal
    try {
      const url = new URL(request.url ?? route.path, 'http://127.0.0.1')
      if (url.pathname !== route.path || url.hash) throw new Error('E_OWNER_SCOPE')
      if (method === 'POST' && request.body !== undefined &&
          (request.body === null || typeof request.body !== 'object' || Array.isArray(request.body))) throw new Error('E_OWNER_BODY')
      const body = method === 'POST' ? ecosystemWire(await readManagementBody(request), 64 * 1024) : null
      const proof: unknown = JSON.parse(Buffer.from(proofHeader, 'base64url').toString('utf8'))
      principal = auth.owner.verify({ method, target: url.pathname + url.search,
        scope: `${scope}:${session ? 'session' : method === 'GET' ? 'read' : 'write'}`, body }, proof)
      if (!isCurrent()) throw new Error('E_OWNER_SCOPE')
      if (method === 'POST') request.body = body
    } catch (error) {
      if (error instanceof OwnerProofBusyError) {
        response.setHeader?.('Retry-After', String(error.retryAfterSeconds))
        sendJson(response, 429, { ok: false, error: { code: 'E_OWNER_BUSY', message: '本机会话请求较多，请稍后重试' } })
        return
      }
      deny(response, 'E_OWNER_PROOF_REJECTED', 'Owner 请求证明无效或已过期')
      return
    }
    requestOwners.set(request, { ...principal, isCurrent, signal })
    const headers = new Map<string, string>()
    let ended = false
    const guarded: HttpResponse = {
      statusCode: 200,
      once: response.once?.bind(response),
      off: response.off?.bind(response),
      setHeader: (name, value) => { headers.set(name, value) },
      end(body) {
        if (ended) return
        ended = true
        if (route.path !== '/api/psyche/owner/logout' && !isCurrent()) {
          deny(response, 'E_OWNER_RESULT_EXPIRED', 'Owner 会话已失效')
          return
        }
        response.statusCode = guarded.statusCode
        for (const [name, value] of headers) response.setHeader?.(name, value)
        response.end?.(body)
      },
    }
    try { await route.handler(request, guarded) }
    finally { requestOwners.delete(request) }
  } }
}

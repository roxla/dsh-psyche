// QQ 管理写入口的授权中间件（QQ-UI-0a，GPT 第 107/108 轮 A3）。
//
// 背景（实测证据见 docs/audit/v2972-qq-ui-0-host-auth-probe.md）：
// DSH 宿主对 `/api/psyche/*` **没有**调用者鉴权，未携带凭证的 GET 直接 200。
// 所以「同源 + Origin」是本机管理接口唯一的浏览器侧防线，它挡得住跨站请求，
// 但挡不住同机同用户的任意进程——这是本机插件形态的固有边界，显式声明、不假装解决。
//
// 本模块只做「进程级 capability token + 严格来源校验」这一层，语义明确：
// - 它是**浏览器侧访问防护**，不是调用者身份认证；
// - 令牌进程内随机生成、仅存内存、不落盘、不进日志、不展示给用户；
// - 宿主重启后旧令牌自然失效（令牌不持久化）。
//
// 拒收时的判定顺序固定：方法 → Content-Type → Host → Origin → 令牌，
// 这样测试能从错误码反推到底是哪一道把它挡下来的，而不是笼统的 403。

import { randomBytes } from 'node:crypto'

/** 写入请求必须带这个头，值就是进程级令牌。 */
export const ADMIN_TOKEN_HEADER = 'x-psyche-admin'

/** 取令牌的握手请求必须带这个头（自定义头 = 非简单请求，跨站会触发预检而被拒）。 */
export const ADMIN_SESSION_HEADER = 'x-psyche-admin-session'

/** 只接受本机回环地址；DNS rebinding 会把外部域名解析到 127.0.0.1，所以 Host 必须白名单。 */
const LOOPBACK_HOSTNAMES: readonly string[] = ['127.0.0.1', 'localhost', '::1', '[::1]']

export interface AdminAuthRequest {
  readonly method?: string | undefined
  readonly url?: string | undefined
  readonly headers?: Record<string, string | string[] | undefined> | undefined
  readonly protocol?: string | undefined
  readonly socket?: { readonly encrypted?: boolean | undefined } | undefined
}

export type AdminAuthCode =
  | 'ok'
  | 'method'
  | 'content-type'
  | 'host'
  | 'origin'
  | 'origin-null'
  | 'origin-missing'
  | 'fetch-site'
  | 'token'
  | 'session-header'

export interface AdminAuthDecision {
  readonly ok: boolean
  readonly code: AdminAuthCode
  /** 给调用方的中文说明；不含令牌本身，可以安全进日志。 */
  readonly message: string
}

export interface AdminGuardOptions {
  /** 进程级令牌。空字符串表示「本次没有可校验的令牌」，一律失败关闭。 */
  readonly token: string
  /** 该入口要求的方法，默认 POST（写入口不接受 GET）。 */
  readonly method?: string
  /** 是否要求 capability 令牌；取令牌的握手接口传 false。 */
  readonly requireToken?: boolean
  /** 是否要求握手自定义头；握手接口传 true。 */
  readonly requireSessionHeader?: boolean
}

function readHeader(request: AdminAuthRequest, name: string): string {
  const raw = request.headers?.[name]
  if (Array.isArray(raw)) return raw[0] ?? ''
  return typeof raw === 'string' ? raw : ''
}

function requestProtocol(request: AdminAuthRequest): string {
  if (typeof request.protocol === 'string' && request.protocol !== '') {
    return request.protocol.replace(/:$/, '').toLowerCase()
  }
  return request.socket?.encrypted === true ? 'https' : 'http'
}

/** `127.0.0.1:64155` / `[::1]:64155` / `localhost` → 主机名部分。 */
export function hostnameOf(hostHeader: string): string {
  const host = hostHeader.trim().toLowerCase()
  if (host === '') return ''
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? '' : host.slice(0, end + 1)
  }
  const colon = host.indexOf(':')
  return colon === -1 ? host : host.slice(0, colon)
}

export function isLoopbackHost(hostHeader: string): boolean {
  const name = hostnameOf(hostHeader)
  return name !== '' && LOOPBACK_HOSTNAMES.includes(name)
}

/** 定长比较，避免按前缀提前返回泄漏令牌长度/前缀。 */
export function tokensMatch(expected: string, actual: string): boolean {
  if (expected === '' || actual === '') return false
  if (expected.length !== actual.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i)
  }
  return diff === 0
}

/** 256 bit 安全随机令牌（64 个十六进制字符）。 */
export function createAdminToken(): string {
  return randomBytes(32).toString('hex')
}

function baseContentType(raw: string): string {
  return raw.split(';')[0]?.trim().toLowerCase() ?? ''
}

/** 只列收到的头名（小写、去重、排序），不含任何值；用于「客户端到底带了什么」的拒绝日志。 */
export function adminRequestHeaderNames(request: AdminAuthRequest): string {
  const raw = request.headers
  if (raw === undefined || raw === null) return ''
  return [...new Set(Object.keys(raw).map((name) => name.toLowerCase()))].sort().join(',')
}

export type AdminOriginClass = 'absent' | 'null' | 'self' | 'other'
export type AdminFetchSiteClass = 'same-origin' | 'same-site' | 'cross-site' | 'none'

/**
 * 只做分类、不做判定：把 Origin / Sec-Fetch-Site 归到有限的几档。
 * 用于成功路径的一次性诊断日志——记录「宿主通道到底带不带这两个头」，
 * 不含任何头值，也不含令牌。
 */
export function classifyAdminRequestOrigin(request: AdminAuthRequest): {
  origin: AdminOriginClass
  fetchSite: AdminFetchSiteClass
} {
  const origin = readHeader(request, 'origin')
  const host = readHeader(request, 'host')
  let originClass: AdminOriginClass
  if (origin === '') {
    originClass = 'absent'
  } else if (origin === 'null') {
    originClass = 'null'
  } else {
    try {
      const parsed = new URL(origin)
      const sameProtocol = parsed.protocol === `${requestProtocol(request)}:`
      const sameHost = parsed.host.toLowerCase() === host.toLowerCase()
      originClass = sameProtocol && sameHost ? 'self' : 'other'
    } catch {
      originClass = 'other'
    }
  }
  const site = readHeader(request, 'sec-fetch-site').toLowerCase()
  const fetchSite: AdminFetchSiteClass =
    site === 'same-origin' || site === 'same-site' || site === 'cross-site' ? site : 'none'
  return { origin: originClass, fetchSite }
}

export function checkAdminRequest(
  request: AdminAuthRequest,
  options: AdminGuardOptions,
): AdminAuthDecision {
  const expectMethod = (options.method ?? 'POST').toUpperCase()
  const method = (request.method ?? 'GET').toUpperCase()
  if (method !== expectMethod) {
    return { ok: false, code: 'method', message: `只接受 ${expectMethod}` }
  }
  if (baseContentType(readHeader(request, 'content-type')) !== 'application/json') {
    return { ok: false, code: 'content-type', message: '只接受 application/json' }
  }
  const host = readHeader(request, 'host')
  if (!isLoopbackHost(host)) {
    // Host 不是回环地址：可能是 DNS rebinding，也可能是外部访问；两种都拒。
    return { ok: false, code: 'host', message: '只接受本机回环地址的请求' }
  }
  // QQ-UI-0a 修订（2026-12-02）：DSH 客户端插件页通过宿主提供的 `browser.fetch`
  // 发管理请求，实测到达服务端时没有 Origin（同一请求的 方法 / Content-Type / Host
  // 三道都通过，见探针 .tmp-accept/origin-probe.mjs 与 docs/audit/c2-2d-admin-origin-gate.md）。
  // 所以「缺 Origin」不再直接拒，改用「非简单请求」证据兜底：
  //   · Content-Type 已必须是 application/json —— 跨站表单发不出这种请求；
  //   · 自定义头 x-psyche-admin-session / x-psyche-admin 仍必须带 —— 跨站 fetch
  //     会先预检，而本服务从不回 CORS 允许头，跨站页面既发不出也读不回。
  // Origin 只要出现（含 null）就仍然严格校验，浏览器跨站场景照旧被挡在下面两道。
  const origin = readHeader(request, 'origin')
  if (origin === 'null') {
    return { ok: false, code: 'origin-null', message: '不接受 Origin: null' }
  }
  if (origin !== '') {
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      return { ok: false, code: 'origin', message: 'Origin 无法解析' }
    }
    // 精确匹配：协议 + 主机 + 端口都要和请求自身一致。
    if (parsed.protocol !== `${requestProtocol(request)}:` || parsed.host.toLowerCase() !== host.toLowerCase()) {
      return { ok: false, code: 'origin', message: 'Origin 与请求自身不一致' }
    }
  }
  // 浏览器一定带 Sec-Fetch-Site：明写跨站/同站就拒。缺 Origin 的那条路径也走这里，
  // 避免「宿主代理吞了 Origin」被跨站页面借用。
  const fetchSite = readHeader(request, 'sec-fetch-site').toLowerCase()
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
    return { ok: false, code: 'fetch-site', message: '拒绝跨站请求' }
  }
  if (options.requireSessionHeader === true) {
    if (readHeader(request, ADMIN_SESSION_HEADER) === '') {
      return { ok: false, code: 'session-header', message: `缺少 ${ADMIN_SESSION_HEADER}` }
    }
  }
  if (options.requireToken !== false) {
    if (!tokensMatch(options.token, readHeader(request, ADMIN_TOKEN_HEADER))) {
      return { ok: false, code: 'token', message: '管理令牌缺失或不匹配' }
    }
  }
  return { ok: true, code: 'ok', message: '' }
}

/** 令牌生命周期：进程内单例，宿主重启即失效（不持久化、不写入任何配置）。 */
export class AdminTokenHolder {
  #token: string
  readonly #rotate: () => string

  constructor(rotate: () => string = createAdminToken) {
    this.#rotate = rotate
    this.#token = rotate()
  }

  get token(): string {
    return this.#token
  }

  /**
   * 进程内轮换。只在测试与「怀疑泄漏」时使用；
   * 用户界面不提供这个能力（GPT 第 108 轮：用户查看/复制/重新生成令牌全部取消）。
   */
  rotate(): string {
    this.#token = this.#rotate()
    return this.#token
  }
}

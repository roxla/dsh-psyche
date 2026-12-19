/**
 * QQ-UI-0a：管理写入口授权闸门的单元断言（GPT 第 108/8 轮 AUTH-01…AUTH-13）。
 *
 * 这里只验纯函数：方法 / Content-Type / 回环 Host / 精确 Origin / capability token
 * 五道闸门的判定与顺序，以及令牌生命周期（轮换后旧令牌立即失效）。
 * 真实 HTTP 层的「响应不带 CORS 头」「被拒请求不产生副作用」由宿主集成测试覆盖。
 */
import { AdminTokenHolder, checkAdminRequest, createAdminToken, hostnameOf, isLoopbackHost, tokensMatch } from '../dist/lib/qq-admin-auth.js'

let passed = 0
let failed = 0

function ok(name: string, condition: boolean): void {
  if (condition) {
    passed += 1
    return
  }
  failed += 1
  console.error(`FAIL ${name}`)
}

function eq<T>(name: string, actual: T, expected: T): void {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  if (!same) console.error(`  实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}`)
  ok(name, same)
}

const TOKEN = 'a'.repeat(64)

interface Req {
  method?: string
  headers?: Record<string, string>
  protocol?: string
}

const GOOD: Req = {
  method: 'POST',
  protocol: 'http',
  headers: {
    host: '127.0.0.1:64155',
    origin: 'http://127.0.0.1:64155',
    'content-type': 'application/json',
    'x-psyche-admin': TOKEN,
  },
}

function withHeaders(patch: Record<string, string>): Req {
  return { ...GOOD, headers: { ...GOOD.headers, ...patch } }
}

function withoutHeader(name: string): Req {
  const headers: Record<string, string> = { ...GOOD.headers }
  delete headers[name]
  return { ...GOOD, headers }
}

function withoutOrigin(extra: Record<string, string> = {}): Req {
  const headers: Record<string, string> = { ...GOOD.headers }
  delete headers.origin
  return { ...GOOD, headers: { ...headers, ...extra } }
}

function decide(request: Req, options: Record<string, unknown> = {}): string {
  return checkAdminRequest(request, { token: TOKEN, ...options } as never).code
}

// ── 令牌基本性质 ─────────────────────────────────────────────
const t1 = createAdminToken()
const t2 = createAdminToken()
eq('令牌是 256 bit（64 个十六进制字符）', t1.length, 64)
ok('令牌十六进制字符', /^[0-9a-f]{64}$/.test(t1))
ok('两次生成不相同', t1 !== t2)
ok('定长比较：相同为真', tokensMatch(t1, t1))
ok('定长比较：不同为假', tokensMatch(t1, t2) === false)
ok('定长比较：长度不同为假', tokensMatch(t1, t1.slice(1)) === false)
ok('定长比较：空令牌为假', tokensMatch('', '') === false && tokensMatch(t1, '') === false)

// ── Host 解析 ───────────────────────────────────────────────
eq('hostnameOf ipv4 带端口', hostnameOf('127.0.0.1:64155'), '127.0.0.1')
eq('hostnameOf localhost', hostnameOf('LOCALHOST:3000'), 'localhost')
eq('hostnameOf ipv6 带端口', hostnameOf('[::1]:64155'), '[::1]')
eq('hostnameOf 空串', hostnameOf('   '), '')
ok('回环：127.0.0.1', isLoopbackHost('127.0.0.1:64155'))
ok('回环：localhost', isLoopbackHost('localhost:3000'))
ok('回环：[::1]', isLoopbackHost('[::1]:3000'))
ok('非回环：外部域名', isLoopbackHost('evil.com:64155') === false)
ok('非回环：前缀伪装', isLoopbackHost('127.0.0.1.evil.com') === false)

// ── 五道闸门（AUTH-01…AUTH-07）────────────────────────────
eq('AUTH-06 合法准备：全部满足才放行', decide(GOOD), 'ok')
eq('AUTH-06 GET 不能改状态', decide({ ...GOOD, method: 'GET' }), 'method')
eq('AUTH-07 不接受 text/plain', decide(withHeaders({ 'content-type': 'text/plain' })), 'content-type')
eq('AUTH-07 接受带 charset 的 json', decide(withHeaders({ 'content-type': 'application/json; charset=utf-8' })), 'ok')
eq('AUTH-05 Host 非回环被拒', decide(withHeaders({ host: 'evil.com:64155' })), 'host')
eq('AUTH-05 Host 为空被拒', decide(withoutHeader('host')), 'host')
eq('AUTH-04 缺 Origin 但带令牌与 json 放行（宿主 browser.fetch 实测无 Origin）', decide(withoutOrigin()), 'ok')
eq('AUTH-04 缺 Origin 且无令牌仍被拒', decide(withoutOrigin({ 'x-psyche-admin': '' })), 'token')
eq('AUTH-04 缺 Origin 且非 json 仍被拒', decide(withoutOrigin({ 'content-type': 'text/plain' })), 'content-type')
eq('AUTH-04 Origin: null 被拒', decide(withHeaders({ origin: 'null' })), 'origin-null')
eq('AUTH-04b 跨站 Sec-Fetch-Site 被拒', decide(withHeaders({ 'sec-fetch-site': 'cross-site' })), 'fetch-site')
eq('AUTH-04b 同站 Sec-Fetch-Site 被拒', decide(withHeaders({ 'sec-fetch-site': 'same-site' })), 'fetch-site')
eq('AUTH-04b 缺 Origin 但 Sec-Fetch-Site 跨站仍被拒', decide(withoutOrigin({ 'sec-fetch-site': 'cross-site' })), 'fetch-site')
eq('AUTH-04b 同源 Sec-Fetch-Site 不影响放行', decide(withHeaders({ 'sec-fetch-site': 'same-origin' })), 'ok')
eq('AUTH-04 Origin: null 被拒', decide(withHeaders({ origin: 'null' })), 'origin-null')
eq('AUTH-04b 跨站 Sec-Fetch-Site 被拒', decide(withHeaders({ 'sec-fetch-site': 'cross-site' })), 'fetch-site')
eq('AUTH-04b 同站 Sec-Fetch-Site 被拒', decide(withHeaders({ 'sec-fetch-site': 'same-site' })), 'fetch-site')
eq('AUTH-04b 缺 Origin 但 Sec-Fetch-Site 跨站仍被拒', decide(withoutOrigin({ 'sec-fetch-site': 'cross-site' })), 'fetch-site')
eq('AUTH-04b 同源 Sec-Fetch-Site 不影响放行', decide(withHeaders({ 'sec-fetch-site': 'same-origin' })), 'ok')
eq('AUTH-03 协议不一致被拒', decide(withHeaders({ origin: 'https://127.0.0.1:64155' })), 'origin')
eq('AUTH-03 端口不一致被拒', decide(withHeaders({ origin: 'http://127.0.0.1:9999' })), 'origin')
eq('AUTH-03 跨源被拒', decide(withHeaders({ origin: 'http://evil.com' })), 'origin')
eq('AUTH-03 Origin 无法解析被拒', decide(withHeaders({ origin: 'http://[bad' })), 'origin')
eq('AUTH-01 无令牌被拒', decide(withoutHeader('x-psyche-admin')), 'token')
eq('AUTH-02 错令牌被拒', decide(withHeaders({ 'x-psyche-admin': 'b'.repeat(64) })), 'token')
eq('AUTH-02 长度不同的令牌被拒', decide(withHeaders({ 'x-psyche-admin': 'abc' })), 'token')

// ── 握手接口（取令牌本身也要过闸）─────────────────────────
eq('握手：缺自定义头被拒', decide(GOOD, { requireToken: false, requireSessionHeader: true }), 'session-header')
eq(
  '握手：带自定义头放行',
  decide(withHeaders({ 'x-psyche-admin-session': '1' }), { requireToken: false, requireSessionHeader: true }),
  'ok',
)
eq(
  '握手：仍需回环 Host',
  decide(withHeaders({ host: 'evil.com:64155', 'x-psyche-admin-session': '1' }), { requireToken: false, requireSessionHeader: true }),
  'host',
)
eq(
  '握手：缺 Origin 但带自定义头放行（宿主 browser.fetch 实测无 Origin）',
  decide(withoutOrigin({ 'x-psyche-admin-session': '1' }), { requireToken: false, requireSessionHeader: true }),
  'ok',
)
eq(
  '握手：缺 Origin 且缺自定义头仍被拒',
  decide(withoutOrigin(), { requireToken: false, requireSessionHeader: true }),
  'session-header',
)

// ── 令牌生命周期（AUTH-09：重启即失效）────────────────────
let seq = 0
const holder = new AdminTokenHolder(() => 'c'.repeat(63) + String(seq++))
const first = holder.token
eq('未轮换时：首令牌之外一律被拒', checkAdminRequest(GOOD, { token: holder.token }).code, 'token')
eq('未轮换时：首令牌可放行', checkAdminRequest(withHeaders({ 'x-psyche-admin': first }), { token: holder.token }).code, 'ok')
const rotated = holder.rotate()
eq('轮换后得到新令牌', rotated !== first, true)
eq('轮换后旧令牌失效', checkAdminRequest(withHeaders({ 'x-psyche-admin': first }), { token: holder.token }).code, 'token')
eq('轮换后新令牌可用', checkAdminRequest(withHeaders({ 'x-psyche-admin': rotated }), { token: holder.token }).code, 'ok')

// ── AUTH-13：令牌不得出现在任何判定说明里 ─────────────────
const codes = ['method', 'content-type', 'host', 'origin', 'token']
const leaked = codes.some((code) => {
  const request = code === 'method'
    ? { ...GOOD, method: 'GET' }
    : code === 'content-type'
      ? withHeaders({ 'content-type': 'text/plain' })
      : code === 'host'
        ? withHeaders({ host: 'evil.com:1' })
        : code === 'origin'
          ? withHeaders({ origin: 'http://evil.com' })
          : withHeaders({ 'x-psyche-admin': 'b'.repeat(64) })
  return checkAdminRequest(request, { token: TOKEN }).message.includes(TOKEN)
})
ok('AUTH-13 说明里不含令牌', leaked === false)

// ── 成功路径诊断：只分类、不判定 ──────────────────────────
import { classifyAdminRequestOrigin } from '../dist/lib/qq-admin-auth.js'

eq('诊断：同源归到 self', classifyAdminRequestOrigin(GOOD), { origin: 'self', fetchSite: 'none' })
eq('诊断：缺 Origin 归到 absent', classifyAdminRequestOrigin(withoutOrigin()), { origin: 'absent', fetchSite: 'none' })
eq('诊断：Origin: null 单列一档', classifyAdminRequestOrigin(withHeaders({ origin: 'null' })), { origin: 'null', fetchSite: 'none' })
eq('诊断：别的主机归到 other', classifyAdminRequestOrigin(withHeaders({ origin: 'http://evil.com' })), { origin: 'other', fetchSite: 'none' })
eq(
  '诊断：Sec-Fetch-Site 原样分档',
  classifyAdminRequestOrigin(withoutOrigin({ 'sec-fetch-site': 'same-origin' })),
  { origin: 'absent', fetchSite: 'same-origin' },
)
eq(
  '诊断：未知 Sec-Fetch-Site 归到 none',
  classifyAdminRequestOrigin(withoutOrigin({ 'sec-fetch-site': 'weird' })),
  { origin: 'absent', fetchSite: 'none' },
)

// ── 汇总 ───────────────────────────────────────────────────
if (failed > 0) {
  console.error(`qq-admin-auth: ${passed} 通过 / ${failed} 失败`)
  process.exitCode = 1
} else {
  console.log(`qq-admin-auth: ${passed} 条全部通过`)
}

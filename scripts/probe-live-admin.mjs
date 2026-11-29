/**
 * QQ-UI-6b 前置验收 · 6B-P02：打**真实宿主**的管理路由，复核 AUTH-01…13。
 *
 * 与 `test/qq-admin-http.ts` 的区别：那个自己起 `node:http` 服务、验的是路由形状；
 * 这个打的是正在运行的那个宿主进程注册的路由（GPT 第 144 轮要求「真实宿主管路由」）。
 *
 * 用法：
 *   node scripts/probe-live-admin.mjs                        # 默认 http://127.0.0.1:64155
 *   node scripts/probe-live-admin.mjs http://127.0.0.1:64155
 *
 * 只读性质：除 AUTH-10 的「合法取令牌 + 合法只读请求」外，其余全是被拒请求；
 * AUTH-12 在全部被拒请求前后对比覆盖层文件字节，证明拒绝路径没有写副作用。
 * 不修改任何配置文件，不写数据库。
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'

const BASE = (process.argv[2] ?? 'http://127.0.0.1:64155').replace(/\/+$/, '')
const OVERLAY = process.env.PSYCHE_OVERLAY ?? 'C:\\Users\\roxla\\.dsh\\psyche\\qq-overrides.json'

let passed = 0
let failed = 0
let blocked = 0

function ok(name, body) {
  passed += 1
  console.log(`  PASS ${name}${body ? ` — ${body}` : ''}`)
}
function bad(name, body) {
  failed += 1
  console.log(`  FAIL ${name}${body ? ` — ${body}` : ''}`)
}
function miss(name, body) {
  blocked += 1
  console.log(`  BLOCKED ${name}${body ? ` — ${body}` : ''}`)
}

function call(path, { method = 'GET', headers = {}, body = null, url = BASE } = {}) {
  const target = new URL(path, url)
  return new Promise((resolve) => {
    const request = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers: { accept: 'application/json', ...headers },
      },
      (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => (text += chunk))
        response.on('end', () => {
          let json = null
          try { json = JSON.parse(text) } catch { json = null }
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text, json })
        })
      },
    )
    request.on('error', (error) => resolve({ status: 0, headers: {}, text: String(error), json: null }))
    request.setTimeout(8000, () => request.destroy(new Error('timeout')))
    if (body !== null) request.write(body)
    request.end()
  })
}

const codeOf = (response) => response.json?.error?.code ?? null
const jsonHeaders = { 'content-type': 'application/json' }

function overlayFingerprint() {
  try {
    const bytes = readFileSync(OVERLAY)
    return `${bytes.length}/${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}/${statSync(OVERLAY).mtimeMs}`
  } catch (error) {
    return `unreadable:${error.message}`
  }
}

async function main() {
  console.log(`[probe-admin] base=${BASE}`)
  console.log(`[probe-admin] overlay=${OVERLAY}`)

  // 路由存在性：宿主对未注册的 /api/psyche/* 回 401 纯文本，对注册过的回 JSON。
  const discovery = await call('/api/psyche/qq/admin/session', {
    method: 'POST',
    headers: { ...jsonHeaders, 'x-psyche-admin-session': '1' },
    body: '{}',
  })
  const discovered = discovery.json !== null
  if (!discovered) {
    miss('6B-P01 宿主加载最新构建（路由存在）', `POST /api/psyche/qq/admin/session -> ${discovery.status} ${discovery.text.trim().slice(0, 40)}`)
    console.log('[probe-admin] 路由不存在，后面的 AUTH 逐项登记 BLOCKED（不是 FAIL）')
  } else {
    ok('6B-P01 宿主加载最新构建（路由存在）', `POST /api/psyche/qq/admin/session -> ${discovery.status}`)
  }

  const origin = new URL(BASE).origin
  const before = overlayFingerprint()

  // AUTH-01 无令牌写被拒
  {
    const response = await call('/api/psyche/qq/admin/access', {
      method: 'POST',
      headers: { ...jsonHeaders, origin },
      body: '{}',
    })
    if (!discovered) miss('AUTH-01 无令牌写被拒', `-> ${response.status}`)
    else if (response.status === 403 && String(codeOf(response)).includes('token')) ok('AUTH-01 无令牌写被拒', codeOf(response))
    else bad('AUTH-01 无令牌写被拒', `${response.status} ${codeOf(response)}`)
  }

  // AUTH-02 错令牌写被拒
  {
    const response = await call('/api/psyche/qq/admin/access', {
      method: 'POST',
      headers: { ...jsonHeaders, origin, 'x-psyche-admin': 'deadbeef'.repeat(8) },
      body: '{}',
    })
    if (!discovered) miss('AUTH-02 错令牌写被拒', `-> ${response.status}`)
    else if (response.status === 403) ok('AUTH-02 错令牌写被拒', codeOf(response))
    else bad('AUTH-02 错令牌写被拒', `${response.status} ${codeOf(response)}`)
  }

  // AUTH-03 Origin 错
  {
    const response = await call('/api/psyche/qq/admin/access', {
      method: 'POST',
      headers: { ...jsonHeaders, origin: 'http://evil.example' },
      body: '{}',
    })
    if (!discovered) miss('AUTH-03 Origin 错被拒', `-> ${response.status}`)
    else if (response.status === 403 && String(codeOf(response)).includes('origin')) ok('AUTH-03 Origin 错被拒', codeOf(response))
    else bad('AUTH-03 Origin 错被拒', `${response.status} ${codeOf(response)}`)
  }

  // AUTH-04 缺 Origin / Origin: null
  {
    const absent = await call('/api/psyche/qq/admin/access', { method: 'POST', headers: jsonHeaders, body: '{}' })
    const nullOrigin = await call('/api/psyche/qq/admin/access', {
      method: 'POST',
      headers: { ...jsonHeaders, origin: 'null' },
      body: '{}',
    })
    if (!discovered) miss('AUTH-04 缺 Origin / null 被拒', `-> ${absent.status}/${nullOrigin.status}`)
    else if (absent.status === 403 && nullOrigin.status === 403) ok('AUTH-04 缺 Origin / null 被拒', `${codeOf(absent)} / ${codeOf(nullOrigin)}`)
    else bad('AUTH-04 缺 Origin / null 被拒', `${absent.status}/${nullOrigin.status}`)
  }

  // AUTH-05 非回环 Host
  {
    const response = await call('/api/psyche/qq/admin/access', {
      method: 'POST',
      headers: { ...jsonHeaders, origin, host: 'evil.example' },
      body: '{}',
    })
    if (!discovered) miss('AUTH-05 非回环 Host 被拒', `-> ${response.status}`)
    else if (response.status === 403 && String(codeOf(response)).includes('host')) ok('AUTH-05 非回环 Host 被拒', codeOf(response))
    else bad('AUTH-05 非回环 Host 被拒', `${response.status} ${codeOf(response)}`)
  }

  // AUTH-06 GET 打写路由
  {
    const response = await call('/api/psyche/qq/admin/access/clear', { method: 'GET', headers: { ...jsonHeaders, origin } })
    if (!discovered) miss('AUTH-06 GET 打写路由被拒', `-> ${response.status}`)
    else if (response.status === 403 && String(codeOf(response)).includes('method')) ok('AUTH-06 GET 打写路由被拒', codeOf(response))
    else bad('AUTH-06 GET 打写路由被拒', `${response.status} ${codeOf(response)}`)
  }

  // AUTH-07 非 application/json
  {
    const response = await call('/api/psyche/qq/admin/access', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin },
      body: '{}',
    })
    if (!discovered) miss('AUTH-07 非 JSON 被拒', `-> ${response.status}`)
    else if (response.status === 403 && String(codeOf(response)).includes('content-type')) ok('AUTH-07 非 JSON 被拒', codeOf(response))
    else bad('AUTH-07 非 JSON 被拒', `${response.status} ${codeOf(response)}`)
  }

  // AUTH-10 合法取令牌 + 合法只读（放在被拒请求之后、AUTH-12 之前取令牌）
  let token = null
  {
    const session = await call('/api/psyche/qq/admin/session', {
      method: 'POST',
      headers: { ...jsonHeaders, origin, 'x-psyche-admin-session': '1' },
      body: '{}',
    })
    token = session.json?.token ?? null
    const read = token
      ? await call('/api/psyche/qq/admin/access', { method: 'GET', headers: { ...jsonHeaders, origin, 'x-psyche-admin': token } })
      : { status: 0, json: null, headers: {} }
    if (!discovered) miss('AUTH-10 合法取令牌与只读 200', '-> 路由不存在')
    else if (session.status === 200 && typeof token === 'string' && token.length >= 64 && read.status === 200) {
      ok('AUTH-10 合法取令牌与只读 200', `token=${token.length} 字符，GET access=${read.status}`)
    } else bad('AUTH-10 合法取令牌与只读 200', `session=${session.status} read=${read.status}`)
  }

  // AUTH-08 取令牌响应不带跨源许可头
  {
    const session = await call('/api/psyche/qq/admin/session', {
      method: 'POST',
      headers: { ...jsonHeaders, origin, 'x-psyche-admin-session': '1' },
      body: '{}',
    })
    const allowOrigin = session.headers['access-control-allow-origin']
    const allowCredentials = session.headers['access-control-allow-credentials']
    if (!discovered) miss('AUTH-08 取令牌不带跨源许可头', '-> 路由不存在')
    else if (!allowOrigin && !allowCredentials) ok('AUTH-08 取令牌不带跨源许可头', 'no ACAO/ACAC')
    else bad('AUTH-08 取令牌不带跨源许可头', `ACAO=${allowOrigin} ACAC=${allowCredentials}`)
  }

  // AUTH-09 旧令牌失效：拿一个必然错误的令牌再打只读
  if (token) {
    const forged = 'f'.repeat(token.length)
    const response = await call('/api/psyche/qq/admin/access', {
      method: 'GET',
      headers: { ...jsonHeaders, origin, 'x-psyche-admin': forged },
    })
    if (response.status === 403) ok('AUTH-09 伪造/过期令牌被拒', codeOf(response))
    else bad('AUTH-09 伪造/过期令牌被拒', `${response.status} ${codeOf(response)}`)
  } else {
    miss('AUTH-09 伪造/过期令牌被拒', '没有拿到合法令牌可比对')
  }

  // 被拒请求之后再补一发（确保拒绝发生在 AUTH-12 计数区间内）
  await call('/api/psyche/qq/admin/access', { method: 'POST', headers: { ...jsonHeaders, origin }, body: '{}' })

  // AUTH-12 拒绝路径零副作用
  {
    const after = overlayFingerprint()
    if (!discovered) miss('AUTH-12 被拒请求零副作用', '-> 路由不存在，无从判定')
    else if (before === after) ok('AUTH-12 被拒请求零副作用', `覆盖层未变 ${after}`)
    else bad('AUTH-12 被拒请求零副作用', `${before} -> ${after}`)
  }

  // AUTH-13 令牌不回显进无关响应体
  {
    const response = await call('/api/psyche/qq/admin/access', {
      method: 'POST',
      headers: { ...jsonHeaders, origin, 'x-psyche-admin': 'deadbeef'.repeat(8) },
      body: '{}',
    })
    const leaked = token ? response.text.includes(token) : false
    if (!discovered) miss('AUTH-13 令牌不回显', '-> 路由不存在')
    else if (!leaked) ok('AUTH-13 令牌不回显', '拒绝响应体不含合法令牌')
    else bad('AUTH-13 令牌不回显', '拒绝响应体里出现了合法令牌')
  }

  // 旧入口旁路检查（6b 核心风险）：控制中心内嵌入口在未授权时不得直接发令牌。
  // QQ-UI-6b 退役后这条路由已删除：404/「路由不存在」算旁路已封闭，403 也算（万一跑在旧构建上）。
  {
    const response = await call('/api/psyche/qq/control/embed', {
      method: 'POST',
      headers: { ...jsonHeaders, origin },
      body: '{}',
    })
    const urlish = typeof response.json?.url === 'string' ? response.json.url : ''
    const hasToken = /[#&]t=[0-9a-f]{32,}/i.test(urlish)
    if (response.status === 200 && hasToken) bad('旧入口无授权旁路', 'embed 未授权即返回带令牌 URL（旁路）')
    else if (response.status === 404) ok('旧入口无授权旁路', 'embed 已随控制中心退役（404）')
    else if (response.status === 403) ok('旧入口无授权旁路', `embed -> 403 ${codeOf(response)}`)
    else bad('旧入口无授权旁路', `embed -> ${response.status}`)
  }

  console.log(`[probe-admin] ${passed} 通过 / ${failed} 失败 / ${blocked} 待宿主就绪`)
  if (failed > 0) process.exitCode = 1
}

await main()

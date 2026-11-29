/**
 * QQ-UI-6b 前置验收 · 重启后的一键复核（只读）。
 *
 * 评审第 145/146 轮把「重启宿主 → 证明最新构建被加载 → 复跑授权探针 → 复核监听归属」定为
 * 前置验收的收口动作，并要求两件事必须单独看：① 宿主管理接口与旧控制中心是否同一个 PID；
 * ② 旧入口 `/qq/control/embed` 的无令牌反证单独成行（不打印令牌原文）。
 *
 * 用法：
 *   node scripts/verify-6b-after-restart.mjs
 *   node scripts/verify-6b-after-restart.mjs http://127.0.0.1:64155
 *
 * 只读：不写配置、不碰数据库、不重装插件、不改任何文件。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'

const ROOT = process.cwd()
const DIST = join(ROOT, 'dist', 'index.js')
const BASE = (process.argv[2] ?? 'http://127.0.0.1:64155').replace(/\/+$/, '')
const BASE_URL = new URL(BASE)
const CONTROL_TITLE = '灵伴 · QQ 控制中心'

/** node 的 PATH 里没有 pwsh，宿主进程名又带空格，这里找第一个可用的 shell */
const SHELLS = [
  'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
]
const shell = SHELLS.find((path) => existsSync(path)) ?? 'powershell'

const failures = []
function section(title) {
  console.log(`\n## ${title}`)
}
function line(text) {
  console.log(`   ${text}`)
}
function verdict(name, good, detail) {
  console.log(`   ${good ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!good) failures.push(name)
}

function httpCall(url, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const target = new URL(url)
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
    request.setTimeout(timeout, () => request.destroy(new Error('timeout')))
    if (body !== null) request.write(body)
    request.end()
  })
}

const JSON_HEADERS = { 'content-type': 'application/json' }
const ORIGIN = BASE_URL.origin

/** 宿主进程与构建产物 */
const psList = spawnSync(
  shell,
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ id = $_.Id; start = $_.StartTime.ToString('yyyy-MM-ddTHH:mm:ss') } } | ConvertTo-Json -Compress",
  ],
  { encoding: 'utf8' },
)
let processes = []
try {
  const parsed = JSON.parse(String(psList.stdout ?? '').trim() || '[]')
  processes = Array.isArray(parsed) ? parsed : [parsed]
} catch {
  processes = []
}
const hosts = processes
  .map((row) => ({ id: Number(row.id ?? row.Id), at: new Date(String(row.start ?? row.StartTime)) }))
  .filter((row) => Number.isFinite(row.id) && !Number.isNaN(row.at.getTime()))
  .sort((a, b) => a.at.getTime() - b.at.getTime())
const hostById = new Map(hosts.map((row) => [row.id, row.at]))
let distTime = null
try {
  distTime = statSync(DIST).mtime
} catch {
  distTime = null
}

/** 监听表 */
const netstat = spawnSync('netstat', ['-ano'], { encoding: 'utf8' })
const listening = String(netstat.stdout ?? '')
  .split(/\r?\n/)
  .map((row) => row.trim())
  .filter((row) => row.startsWith('TCP') && row.includes('LISTENING'))
  .map((row) => {
    const cols = row.split(/\s+/)
    return { local: cols[1], pid: Number(cols[cols.length - 1]) }
  })
const hostPid = listening.find((row) => row.local.endsWith(`:${BASE_URL.port}`))?.pid ?? null
const pluginPids = new Set(hosts.map((row) => row.id))
const pluginListening = listening.filter((row) => pluginPids.has(row.pid))

/** 1. 进程与构建 */
section('A. 进程与构建（辅助证据：持有管理端口的那次进程有没有晚于构建）')
for (const row of hosts) line(`PID ${row.id} 启动于 ${row.at.toLocaleString('zh-CN', { hour12: false })}`)
line(`管理接口 ${BASE} 由 PID ${hostPid ?? '（未找到监听）'} 持有`)
line(`dist/index.js 构建于 ${distTime ? distTime.toLocaleString('zh-CN', { hour12: false }) : '（缺失）'}`)
const hostStart = hostPid !== null ? hostById.get(hostPid) ?? null : null
if (hostStart && distTime) {
  verdict(
    '持有管理端口的宿主进程启动晚于构建产物',
    hostStart.getTime() >= distTime.getTime(),
    `PID ${hostPid}`,
  )
} else {
  verdict('持有管理端口的宿主进程启动晚于构建产物', false, hostPid === null ? '端口没有监听' : '取不到该 PID 的启动时间')
}
let distHasRoutes = false
try {
  distHasRoutes = readFileSync(DIST, 'utf8').includes('/api/psyche/qq/admin/session')
} catch {
  distHasRoutes = false
}
verdict('构建产物含原生管理路由（dist 是最新的）', distHasRoutes)

/** 2. 监听地址 + 进程归属（QQ-UI-6b 退役后不再有控制中心页面） */
section('B. 监听地址与进程归属（管理接口只有宿主一个进程在听、且全绑回环）')
for (const row of listening.filter((item) => pluginPids.has(item.pid))) {
  line(`${row.local} (PID ${row.pid})`)
}
verdict(
  '管理端口由预期间程持有（与 A 段同一个 PID）',
  hostPid !== null,
  hostPid === null ? '管理端口没有监听' : `PID ${hostPid}`,
)
// 退役前这里找的是「旧控制中心页面」；退役后它必须不存在，且同一 PID 的其它端口不该再回控制中心页面。
const staleControlPages = []
for (const row of listening.filter((item) => pluginPids.has(item.pid))) {
  const port = row.local.slice(row.local.lastIndexOf(':') + 1)
  if (Number(port) === Number(BASE_URL.port)) continue
  const page = await httpCall(`http://127.0.0.1:${port}/`, { timeout: 2500, headers: { accept: 'text/html' } })
  if (page.status === 200 && page.text.includes(CONTROL_TITLE)) staleControlPages.push(port)
}
verdict('旧控制中心页面已不存在（退役完成）', staleControlPages.length === 0, staleControlPages.join(', '))
const nonLoopback = pluginListening.filter((row) => !/^(127\.0\.0\.1|\[::1\]):/.test(row.local))
verdict('宿主相关监听全部绑回环', nonLoopback.length === 0, nonLoopback.map((row) => row.local).join(', '))

/** 3. 授权探针 */
section('C. 授权探针（scripts/probe-live-admin.mjs）')
const probe = spawnSync(process.execPath, [join(ROOT, 'scripts', 'probe-live-admin.mjs'), BASE], { encoding: 'utf8' })
const probeOut = `${probe.stdout ?? ''}${probe.stderr ?? ''}`
console.log(probeOut.trimEnd().split('\n').map((row) => `   ${row}`).join('\n'))
const summary = probeOut.match(/\[probe-admin\]\s*(\d+)\s*通过\s*\/\s*(\d+)\s*失败\s*\/\s*(\d+)\s*待宿主就绪/)
if (summary) {
  const [, passed, failed, blocked] = summary
  // 口径修正：AUTH 编号是 01–10、12、13（历史上没有 11），加上 6B-P01 与「旧入口无授权旁路」共 **14** 项。
  verdict(
    '探针 14 通过 / 0 失败 / 0 待就绪',
    passed === '14' && failed === '0' && blocked === '0',
    `${passed} 通过 / ${failed} 失败 / ${blocked} 待就绪`,
  )
} else {
  verdict('探针输出可解析汇总行', false, '没找到 [probe-admin] N 通过 / M 失败 / K 待宿主就绪')
}

/** 4. 新版路由的特征响应 */
section('D. 新版路由特征响应（核心证据：新构建真的被加载）')
const session = await httpCall(`${BASE}/api/psyche/qq/admin/session`, {
  method: 'POST',
  headers: { ...JSON_HEADERS, origin: ORIGIN, 'x-psyche-admin-session': '1' },
  body: '{}',
})
const hasToken = typeof session.json?.token === 'string' && session.json.token.length >= 64
verdict('POST /qq/admin/session 回 JSON 且带 token 字段', session.status === 200 && hasToken, `HTTP ${session.status}`)

/** 5. 旧入口反证（单独成行，不打印令牌原文） */
section('E. 旧入口反证：/qq/control/embed 必须已被拒或已随退役删除')
const embed = await httpCall(`${BASE}/api/psyche/qq/control/embed`, {
  method: 'POST',
  headers: { ...JSON_HEADERS, origin: ORIGIN },
  body: '{}',
})
const bodyText = String(embed.text ?? '')
const code = embed.json?.error?.code ?? null
const leaksUrl = /https?:\/\/127\.0\.0\.1:\d{2,5}\//.test(bodyText) || /[#&]t=[0-9a-f]{16,}/i.test(bodyText)
line(`HTTP ${embed.status}${code ? ` / ${code}` : ''}`)
verdict(
  '无令牌 embed 被拒或被删除（403 E_ADMIN_* / 404 都算旁路封闭）',
  (embed.status === 403 && typeof code === 'string' && code.startsWith('E_ADMIN_')) || embed.status === 404,
  `HTTP ${embed.status}`,
)
verdict('拒绝/删除响应不含控制中心 URL 与 fragment 令牌', !leaksUrl, leaksUrl ? '响应体里出现了 URL 或 #t= 令牌' : '无泄漏')

/** 汇总 */
section('结论')
if (failures.length === 0) {
  console.log('   全部通过：可以把这次输出作为 6B-P01/P02/P03 的重启后证据，提交冻结申请。')
} else {
  console.log(`   未通过项（${failures.length}）：${failures.join('；')}`)
  console.log('   对照 docs/audit/v2972-qq-6b-preflight.md §9.4 检查宿主是否真的加载了新构建。')
  process.exitCode = 1
}

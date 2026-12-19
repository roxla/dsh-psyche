#!/usr/bin/env node
import { readDoctorKey, readDoctorSession } from './lib/doctor-credentials.mjs'
import { createOwnerHttpClient } from './lib/owner-http-client.mjs'

const endpoint = process.argv[2]
if (!endpoint || endpoint === '--help') {
  console.log('用法：node tools/psyche-host-doctor.mjs http://127.0.0.1:端口 [--session-stdin]')
  console.log('从 PSYCHE_HOST_DOCTOR_OWNER_KEY 指定的 .psyche-owner 或 PEM 文件读取签名密钥。')
  console.log('DSH 0.3 使用 --session-stdin 从私有管道读取 JSON，字段为 origin、cookie 和加密文件的 passphrase。')
  process.exit(endpoint ? 0 : 1)
}

try {
  if (process.argv.length > 4 || process.argv[3] && process.argv[3] !== '--session-stdin') throw new Error('未知参数')
  const server = new URL(endpoint)
  if (!['http:', 'https:'].includes(server.protocol) || !['127.0.0.1', '[::1]'].includes(server.hostname) ||
      !server.port || server.username || server.password || server.pathname !== '/' || server.search || server.hash) {
    throw new Error('请填写本机 DSH 的回环地址和端口')
  }
  const keyFile = process.env.PSYCHE_HOST_DOCTOR_OWNER_KEY
  if (!keyFile) throw new Error('请指定与 DSH 配置的 Owner 公钥对应的凭据文件')
  const session = process.argv[3] ? await readDoctorSession(process.stdin, server.origin) : null
  const key = await readDoctorKey(keyFile, session?.passphrase)
  const peer = session ? { origin: server.origin, cookie: session.cookie } : {}
  const client = createOwnerHttpClient(key, async (path, method, body, headers) => {
    const response = await fetch(new URL(path, server), { method, headers: { ...headers, ...peer }, redirect: 'manual', signal: AbortSignal.timeout(5000),
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) })
    if (response.status === 401) throw new Error('HTTP 401，DSH 宿主会话缺失或过期，请检查 --session-stdin')
    if (response.status === 404) throw new Error('HTTP 404，未找到心灵接口，请检查插件加载与宿主路由')
    if (response.status === 403) throw new Error('HTTP 403，授权被拒，请检查宿主会话及 Owner 公钥指纹')
    if (!response.ok) throw new Error('宿主自检返回 HTTP ' + response.status)
    const result = await response.json().catch(() => null)
    if (!result) throw new Error('宿主未返回可读取的 JSON')
    return { status: response.status, body: result }
  })
  const response = await client.call('/api/psyche/host-doctor', { method: 'POST', body: {}, token: await client.session() })
  if (response.status !== 200) throw new Error(`宿主自检返回 HTTP ${response.status}`)
  const view = response.body
  if (view?.ok !== true || !Array.isArray(view.checks)) throw new Error('宿主自检返回了无法读取的结果')
  console.log(JSON.stringify(view, null, 2))
} catch (error) {
  console.error(error instanceof Error ? error.message : '宿主自检未完成')
  process.exitCode = 1
}

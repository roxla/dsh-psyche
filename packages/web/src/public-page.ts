import { lookup } from 'node:dns/promises'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type TcpNetConnectOpts } from 'node:net'
import { parse, type DefaultTreeAdapterTypes } from 'parse5'

const maxBytes = 512 * 1024
const maxCharacters = 18_000
const blockedV4 = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blockedV4.addSubnet(address, prefix)
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const blockedV6 = new BlockList()
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) blockedV6.addSubnet(address, prefix, 'ipv6')

function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !blockedV4.check(address)
  return isIP(address) === 6 && globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6')
}

export interface PublicPage {
  url: string
  title: string
  text: string
  fetchedAt: string
  publishedAt: string | null
  extraction: 'text/plain' | 'text/html'
}

interface Address { address: string; family: number }
interface Reply { status: number; location?: string; contentType?: string; body?: Uint8Array }
interface PublicPageTransport {
  resolve(host: string): Promise<Address[]>
  request(target: URL, address: Address, signal: AbortSignal): Promise<Reply>
}

function validateUrl(value: string, base?: URL): URL {
  let url: URL
  try { url = new URL(value, base) } catch { throw new Error('网页 URL 无效') }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.port || url.href.length > 2048) {
    throw new Error('网页地址必须使用公开 HTTP(S) 默认端口且不含凭据')
  }
  url.hash = ''
  return url
}

const transport: PublicPageTransport = {
  resolve: (host) => lookup(host, { all: true }),
  request(url, address, signal) {
    return new Promise((resolve, reject) => {
      const request = url.protocol === 'https:' ? httpsRequest : httpRequest
      const options: RequestOptions & Pick<TcpNetConnectOpts, 'autoSelectFamily'> = {
        agent: false, family: address.family, autoSelectFamily: false, signal,
        lookup: (_name, _options, callback) => callback(null, address.address, address.family),
        headers: { accept: 'text/html, text/plain', 'accept-encoding': 'identity', 'user-agent': 'DSH-Psyche Web Import' },
      }
      const pending = request(url, options, (response) => {
        const status = response.statusCode ?? 0
        const location = response.headers.location
        const contentType = response.headers['content-type']
        if (status < 200 || status >= 300) {
          response.destroy()
          resolve({ status, location })
          return
        }
        if (Number(response.headers['content-length']) > maxBytes ||
          (response.headers['content-encoding'] ?? 'identity').toLowerCase() !== 'identity') {
          response.destroy()
          reject(new Error('网页响应超过大小限制或使用了不支持的压缩'))
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxBytes) response.destroy(new Error('网页响应超过大小限制'))
          else chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('aborted', () => reject(new Error('网页响应提前关闭')))
        response.on('end', () => resolve({ status, contentType, body: Buffer.concat(chunks) }))
      })
      pending.on('error', reject)
      pending.end()
    })
  },
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('网页读取已取消或超时'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

type Node = DefaultTreeAdapterTypes.Node
type Element = DefaultTreeAdapterTypes.Element
const omit = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'nav', 'footer', 'form', 'button'])
const block = new Set(['article', 'main', 'section', 'div', 'p', 'li', 'br', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'tr'])

function htmlContent(input: string): { title: string; text: string; publishedAt: string | null } {
  const tree = parse(input)
  const chunks: string[] = []
  let remaining = maxCharacters + 1
  let title = ''
  let publishedAt: string | null = null
  const stack: (Node | '\n')[] = [tree]
  while (stack.length > 0 && remaining > 0) {
    const node = stack.pop()!
    if (node === '\n') { chunks.push(node); remaining -= 1; continue }
    if (node.nodeName === '#text' && 'value' in node) {
      const value = node.value.replace(/[\t\r\n ]+/g, ' ').slice(0, remaining)
      chunks.push(value)
      remaining -= value.length
      continue
    }
    const element = node as Partial<Element>
    const tag = element.tagName ?? ''
    if (omit.has(tag) || element.attrs?.some((a) => a.name === 'hidden')) continue
    if (tag === 'title' && 'childNodes' in node) {
      title = node.childNodes.map((child) => 'value' in child ? child.value : '').join('').trim().slice(0, 300)
      continue
    }
    if (tag === 'meta' && element.attrs?.some((a) => a.name === 'property' && a.value === 'article:published_time')) {
      const value = element.attrs.find((a) => a.name === 'content')?.value ?? ''
      if (/^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))) publishedAt = new Date(value).toISOString()
    }
    if (block.has(tag)) { chunks.push('\n'); remaining -= 1; stack.push('\n') }
    if ('childNodes' in node) for (let index = node.childNodes.length - 1; index >= 0; index -= 1) stack.push(node.childNodes[index]!)
  }
  if (remaining <= 0) throw new Error('网页正文超过可导入长度')
  return { title, text: chunks.join(''), publishedAt }
}

async function publicTarget(url: URL, signal: AbortSignal, resolve: PublicPageTransport['resolve']): Promise<Address> {
  signal.throwIfAborted()
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  const addresses = family ? [{ address: host, family }] : await abortable(resolve(host), signal)
  if (addresses.length === 0 || addresses.some(entry => !publicAddress(entry.address) || isIP(entry.address) !== entry.family)) {
    throw new Error('网页地址未解析为可公开访问的 IP')
  }
  return addresses[0]!
}

export async function validatePublicPageTarget(value: string, signal: AbortSignal): Promise<string> {
  const url = validateUrl(value)
  await publicTarget(url, signal, transport.resolve)
  return url.href
}

async function load(url: URL, signal: AbortSignal, io: PublicPageTransport): Promise<PublicPage> {
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    const address = await publicTarget(url, signal, host => io.resolve(host))
    const reply = await abortable(io.request(url, address, signal), signal)
    if ([301, 302, 303, 307, 308].includes(reply.status) && reply.location) {
      const next = validateUrl(reply.location, url)
      if (url.protocol === 'https:' && next.protocol !== 'https:') throw new Error('网页重定向降级到 HTTP')
      url = next
      continue
    }
    if (reply.status !== 200) throw new Error(`网页返回 HTTP ${reply.status}`)
    const [media, ...parameters] = (reply.contentType ?? '').toLowerCase().split(';').map((part) => part.trim())
    if (media !== 'text/html' && media !== 'text/plain') throw new Error('网页响应类型不受支持')
    if (parameters.some((part) => part.startsWith('charset=') && !/^charset="?utf-?8"?$/.test(part))) {
      throw new Error('网页字符编码不受支持')
    }
    if (!reply.body || reply.body.length > maxBytes) throw new Error('网页响应为空或超过大小限制')
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(reply.body)
    const extracted = media === 'text/html' ? htmlContent(decoded) : { title: '', text: decoded, publishedAt: null }
    const text = extracted.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .split('\n').map((line) => line.trim()).filter(Boolean).join('\n')
    if (!text || text.length > maxCharacters) throw new Error('网页正文为空或超过可导入长度')
    return { url: url.href, title: extracted.title, text, fetchedAt: new Date().toISOString(), publishedAt: extracted.publishedAt, extraction: media }
  }
  throw new Error('网页重定向超过允许次数')
}

export function createPublicPageReader(io: PublicPageTransport = transport) {
  const inFlight = new Set<AbortController>()
  let closed = false
  return {
    async read(value: string, signal?: AbortSignal): Promise<PublicPage> {
      if (closed || inFlight.size >= 2) throw new Error('网页读取不可用或并发已满')
      const url = validateUrl(value)
      const task = new AbortController()
      inFlight.add(task)
      try {
        return await load(url, AbortSignal.any([task.signal, AbortSignal.timeout(12_000), ...(signal ? [signal] : [])]), io)
      } finally { inFlight.delete(task) }
    },
    async close(): Promise<void> {
      closed = true
      for (const task of inFlight) task.abort()
    },
  }
}

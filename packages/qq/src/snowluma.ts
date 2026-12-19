import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { OneBotEndpoint } from './onebot11.js'

/** Read only SnowLuma's account configs. The generic OneBot profile does not call this. */
export function discoverSnowLumaWs(snowlumaHome: string, account?: string | null, wsUrl = ''): OneBotEndpoint | null {
  const dir = join(snowlumaHome, 'config')
  let entries: string[]
  try { entries = readdirSync(dir) } catch { return null }
  const candidates = entries.filter((name) => /^onebot_\d+\.json$/i.test(name)).sort()
  const target = wsUrl && URL.canParse(wsUrl) ? new URL(wsUrl).href : ''
  if (wsUrl && !target) return null
  let match: OneBotEndpoint | null = null
  for (const name of candidates) {
    if (account && name.toLowerCase() !== `onebot_${account}.json`) continue
    try {
      const raw = readFileSync(join(dir, name), 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw) as {
        networks?: { wsServers?: Array<{ host?: string; port?: number; accessToken?: string }> }
      }
      const ws = parsed.networks?.wsServers?.[0]
      if (ws === undefined) continue
      const host = !ws.host || ws.host === '0.0.0.0' || ws.host === '::' ? '127.0.0.1' : String(ws.host)
      const endpoint = { wsUrl: `ws://${host}:${Number(ws.port) || 3001}`, token: String(ws.accessToken ?? '') }
      if (target && new URL(endpoint.wsUrl).href !== target) continue
      if (match) return null
      match = endpoint
    } catch {
      // An invalid account config does not hide the next available config.
    }
  }
  return match
}

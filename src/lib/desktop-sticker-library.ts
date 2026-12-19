import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import { type PsycheDesktopSticker } from 'dsh-psyche-contract'
import type { NativeTools } from './ecosystem-dsh-tools.js'

const TOOL = 'meme_list'
const imageLimit = 1024 * 1024
const maximumSide = 2048
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const formats = new Set(['.png', '.jpg', '.jpeg', '.gif'])

export interface DesktopStickerLibrary {
  current(): boolean
  preview(signal: AbortSignal): Promise<PsycheDesktopSticker | null>
}

export function desktopStickerRoots(): string[] {
  const home = join(homedir(), '.dsh')
  const libraryHome = process.env.DSH_MEME_HOME
  const profile = process.env.DSH_PROFILE
  const profileName = profile && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(profile) ? profile : 'desktop'
  const dshHome = process.env.DSH_HOME
  return [
    join(libraryHome && isAbsolute(libraryHome) ? join(libraryHome, '.dsh') : home, 'meme-packs'),
    join(dshHome && isAbsolute(dshHome) ? dshHome : home, 'profiles', profileName, 'node_modules', 'dsh-meme', 'memes'),
  ]
}

function nativeMemeList(tools: NativeTools) {
  const definition = tools.executable?.(TOOL)
  const schema = definition?.output?.schema
  // DSH rc.5 compiles the author's {type: 'json'} declaration to an empty JSON Schema.
  if (!tools.execute || definition?.name !== TOOL || !schema ||
      (schema.type !== 'json' && Object.keys(schema).length !== 0)) return null
  const parameters = definition.parameters
  const names = parameters?.type === 'object' ? parameters.properties : parameters as Record<string, { type?: unknown }> | undefined
  if (!names || Object.keys(names).length !== 4 || names.q?.type !== 'string' || names.limit?.type !== 'number' ||
      names.packId?.type !== 'string' || names.tag?.type !== 'string' ||
      (Array.isArray(parameters?.required) && parameters.required.length)) return null
  return definition
}

function allowedPath(path: string, roots: readonly string[]): boolean {
  return roots.some(root => {
    const fromRoot = relative(root, path)
    return fromRoot !== '' && fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot) &&
      !fromRoot.includes(':')
  })
}

function fits(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= maximumSide && height <= maximumSide
}

function jpegFits(bytes: Buffer): boolean {
  if (bytes.readUInt16BE(0) !== 0xffd8) return false
  let offset = 2
  while (offset + 4 < bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break
    const size = bytes.readUInt16BE(offset)
    if (size < 2 || offset + size > bytes.length) break
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return size >= 8 && fits(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3))
    }
    offset += size
  }
  return false
}

function gifFits(bytes: Buffer): boolean {
  const canvasWidth = bytes.readUInt16LE(6)
  const canvasHeight = bytes.readUInt16LE(8)
  if (!/^(GIF87a|GIF89a)$/.test(bytes.toString('ascii', 0, 6)) || !fits(canvasWidth, canvasHeight)) return false
  const tableSize = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0
  let offset = 13 + tableSize(bytes[10])
  let frames = 0
  let pixels = 0
  const skipBlocks = () => {
    while (offset < bytes.length) {
      const length = bytes[offset++]
      if (!length) return true
      offset += length
    }
    return false
  }
  while (offset < bytes.length) {
    switch (bytes[offset++]) {
      case 0x3b: return frames > 0
      case 0x21: offset++; break
      case 0x2c: {
        if (offset + 9 >= bytes.length || ++frames > 128) return false
        const width = bytes.readUInt16LE(offset + 4)
        const height = bytes.readUInt16LE(offset + 6)
        pixels += width * height
        if (!width || !height || pixels > 16_777_216 || bytes.readUInt16LE(offset) + width > canvasWidth ||
            bytes.readUInt16LE(offset + 2) + height > canvasHeight) return false
        offset += 10 + tableSize(bytes[offset + 8])
        break
      }
      default: return false
    }
    if (!skipBlocks()) return false
  }
  return false
}

function imageFits(bytes: Buffer, extension: string): boolean {
  if (bytes.length < 24) return false
  if (extension === '.png') {
    return bytes.subarray(0, 8).equals(pngSignature) && bytes.readUInt32BE(8) === 13 &&
      bytes.toString('ascii', 12, 16) === 'IHDR' && fits(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  }
  if (extension === '.gif') return gifFits(bytes)
  return jpegFits(bytes)
}

async function loadCandidate(path: string, roots: readonly string[], aliases: readonly string[], signal: AbortSignal): Promise<Buffer | null> {
  if (path.length > 1024 || !isAbsolute(path) || path.includes('\0') || !allowedPath(path, aliases)) return null
  const extension = extname(path).toLowerCase()
  if (!formats.has(extension)) return null
  try {
    const target = await realpath(path)
    if (!allowedPath(target, roots) || !(await stat(target)).isFile()) return null
    signal.throwIfAborted()
    const file = await open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const opened = await file.stat()
      if (!opened.isFile() || opened.size < 24 || opened.size > imageLimit) return null
      const confirmed = await realpath(path)
      const actual = await stat(confirmed)
      if (confirmed !== target || opened.dev !== actual.dev || opened.ino !== actual.ino) return null
      const bytes = Buffer.alloc(opened.size)
      let offset = 0
      while (offset < bytes.length) {
        signal.throwIfAborted()
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) return null
        offset += bytesRead
      }
      const after = await file.stat()
      return after.mtimeMs === opened.mtimeMs && after.size === opened.size && imageFits(bytes, extension) ? bytes : null
    } finally { await file.close() }
  } catch {
    signal.throwIfAborted()
    return null
  }
}

/** Pin the checked, globally executable DSH tool for one explicitly granted desktop session. */
export function openDesktopStickerLibrary(toolService: unknown, roots: readonly string[]): DesktopStickerLibrary | null {
  if (!toolService || typeof toolService !== 'object') return null
  const tools = toolService as NativeTools
  const definition = nativeMemeList(tools)
  if (!definition) return null
  let last = ''
  const current = () => nativeMemeList(tools) === definition
  return {
    current,
    async preview(signal) {
      signal.throwIfAborted()
      if (!current()) throw new Error('ECOSYSTEM_STICKER_UNAVAILABLE')
      const id = randomUUID()
      const { results } = await tools.execute!({
        calls: [{ type: 'tool-call', id, name: TOOL, arguments: JSON.stringify({ limit: 12 }) }], signal,
      })
      signal.throwIfAborted()
      if (!current()) throw new Error('ECOSYSTEM_STICKER_UNAVAILABLE')
      const value = results[0]?.result.value as { ok?: unknown; rows?: unknown[] } | null
      if (results.length !== 1 || results[0].callId !== id || results[0].result.isError || value?.ok !== true ||
          !Array.isArray(value.rows) || value.rows.length > 12) throw new Error('ECOSYSTEM_STICKER_UNAVAILABLE')
      const resolvedRoots = (await Promise.all(roots.map(async root => {
        if (!isAbsolute(root) || (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(root))) return null
        try { return (await lstat(root)).isDirectory() ? { root, canonical: await realpath(root) } : null }
        catch { return null }
      })))
        .filter((root): root is { root: string; canonical: string } => root !== null)
      const allowedRoots = resolvedRoots.map(root => root.canonical)
      const aliases = [...allowedRoots, ...resolvedRoots.map(root => root.root)]
      const rows = value.rows.filter((row): row is { path: string; caption?: unknown } =>
        row !== null && typeof row === 'object' && 'path' in row && typeof row.path === 'string')
      const start = (rows.findIndex(row => row.path === last) + 1) % (rows.length || 1)
      for (const row of [...rows.slice(start), ...rows.slice(0, start)]) {
        signal.throwIfAborted()
        const bytes = await loadCandidate(row.path, allowedRoots, aliases, signal)
        if (!bytes) continue
        signal.throwIfAborted()
        if (!current()) throw new Error('ECOSYSTEM_STICKER_UNAVAILABLE')
        last = row.path
        const caption = typeof row.caption === 'string' ? [...row.caption.slice(0, 512).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()]
          .slice(0, 80).join('') : ''
        return { base64: bytes.toString('base64'), caption }
      }
      return null
    },
  }
}

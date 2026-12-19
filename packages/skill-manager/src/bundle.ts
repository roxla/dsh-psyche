import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs'
import { join, parse, resolve, sep } from 'node:path'

type FileInfo = { path: string, bytes: number, sha256: string, executable: boolean }
export type Manifest = { format: 'dsh-skill-bundle/1', files: FileInfo[], sha256: string }
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const fail = (reason: string): never => { throw new Error('skill-bundle:' + reason) }
const maxBytes = 8 * 1024 * 1024

function safeSegment(name: string) {
  if (!name || name.length > 180 || name !== name.normalize('NFC') ||
      /[. ]$|[\p{Cc}\p{Cf}<>:"/\\|?*\uFFFD]/u.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) fail('unsafe-name')
}

function inspect(path: string) {
  const stat = lstatSync(path, { bigint:true })
  if (stat.isSymbolicLink() || realpathSync.native(path) !== path) fail('link-or-alias')
  if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n)) fail('not-regular')
  return stat
}

type Stat = ReturnType<typeof inspect>
function unchanged(a: Stat, b: Stat) {
  if (a.dev !== b.dev || a.ino !== b.ino || a.ctimeNs !== b.ctimeNs || a.mtimeNs !== b.mtimeNs ||
      a.size !== b.size || a.mode !== b.mode || a.nlink !== b.nlink) fail('changed')
}

function readFile(path: string, stat: Stat) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    unchanged(stat, fstatSync(fd,{bigint:true}))
    unchanged(stat, inspect(path))
    const bytes = Buffer.alloc(Number(stat.size))
    for (let pos = 0; pos < bytes.length;) {
      const read = readSync(fd, bytes, pos, bytes.length-pos, pos)
      if (!read) fail('changed')
      pos += read
    }
    unchanged(stat, fstatSync(fd,{bigint:true}))
    unchanged(stat, inspect(path))
    return bytes
  } finally { closeSync(fd) }
}

// Called only on directories selected locally. Never follow links, unpack archives,
// invoke a package manager, load a script, or treat YAML as executable config.
function scan(input: string) {
  const root = resolve(input)
  if (!input || root === parse(root).root || /^[\\/]{2}/.test(input) || root.startsWith('\\\\')) fail('invalid-root')
  let ancestor = parse(root).root
  for (const part of root.slice(ancestor.length).split(sep)) {
    safeSegment(part)
    ancestor = join(ancestor,part)
    if (!inspect(ancestor).isDirectory()) fail('invalid-root')
  }
  const executable = new Set<string>()
  const contents = new Map<string,Buffer>()
  let count = 0, size = 0
  function walk(dir: string, prefix: string, depth: number, before: Stat) {
    if (depth > 12) fail('depth')
    const names = new Set<string>()
    const handle = opendirSync(dir)
    try {
      unchanged(before,inspect(dir))
      for (let entry; (entry = handle.readSync());) {
        if (++count > 512) fail('too-many-entries')
        safeSegment(entry.name)
        const key = entry.name.toUpperCase()
        if (names.has(key)) fail('ambiguous-name')
        names.add(key)
        const path = join(dir,entry.name)
        const relative = prefix + entry.name
        const info = inspect(path)
        if (info.isDirectory()) walk(path,relative+'/',depth+1,info)
        else {
          if (info.size > BigInt(maxBytes-size)) fail('too-large')
          const bytes = readFile(path,info)
          size += bytes.length
          contents.set(relative,bytes)
          if ((info.mode & 0o111n)!==0n) executable.add(relative)
        }
      }
    } finally { handle.closeSync() }
    unchanged(before,inspect(dir))
  }
  walk(root,'',0,inspect(root))
  if (!contents.has('SKILL.md')) fail('missing-definition')
  return {manifest:digestManifest(contents,executable),contents}
}

export function digestManifest(contents: Map<string,Buffer>, executable: Set<string>): Manifest {
  const files = [...contents].map(([path,bytes])=>({path,bytes:bytes.length,sha256:digest(bytes),executable:executable.has(path)}))
  files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)
  const format = 'dsh-skill-bundle/1' as const
  const manifest: Manifest = {format,files,sha256:digest(JSON.stringify({format,files}))}
  return manifest
}

export function snapshot(input: string, expected?: string) {
  const first = scan(input).manifest.sha256
  if (expected !== undefined && first !== expected) fail('digest-mismatch')
  const second = scan(input)
  if (first !== second.manifest.sha256) fail('changed')
  return second
}

export function compare(before: Manifest, after: Manifest) {
  const left = new Map(before.files.map(file=>[file.path,file]))
  const right = new Map(after.files.map(file=>[file.path,file]))
  const paths = [...new Set([...left.keys(),...right.keys()])].sort()
  return paths.flatMap(path=>{
    const a = left.get(path), b = right.get(path)
    if (a && b && a.sha256 === b.sha256 && a.executable === b.executable) return []
    return [{ path, change: !a ? 'added' : !b ? 'removed' : 'modified', before:a, after:b }]
  })
}

/** Pass these fields to one SDK participant. This never installs or approves the skill. */
export function reviewBundle(directory: string, key: string, source: string, version: string) {
  if (!directory) fail('invalid-root')
  const root = resolve(directory)
  const sha256 = snapshot(root).manifest.sha256
  return {
    bundle: Object.freeze({ key, source, version, sha256 }),
    readSkillBundle() {
      const { manifest, contents } = snapshot(root, sha256)
      return manifest.files.map(({ path, executable }) => ({ path, executable, bytes: contents.get(path)! }))
    },
  }
}

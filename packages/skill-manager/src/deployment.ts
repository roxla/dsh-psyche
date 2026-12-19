import { createPublicKey, verify } from 'node:crypto'
import { digestManifest, snapshot } from './bundle.js'

export type Version = {
  name: string, source: string, version: string, sha256: string,
  document: string, signature: string, evaluation?: string
}
export type Deployment = {
  ownerPublicKey: string, instance: string, versions: Version[],
  active: Array<{ name: string, source: string, sha256: string }>, revoked: string[], recycled?: string[]
}

const token = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(s)
const hash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const provider = 'roxla-managed-instructions'

export function parseDocument(bytes: Buffer) {
  if (bytes.length > 65536) throw Error('skill-bundle:instruction-size')
  const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes).replaceAll('\r\n','\n')
  // Closed standalone format. Never reinterpret Psyche manifests or script metadata.
  const parsed = /^---\nname: (managed-[a-z0-9]+(?:-[a-z0-9]+)*)\ndescription: ([^\n]{1,256})\n---\n([\s\S]+)$/.exec(text)
  if (!parsed || parsed[1].length > 64 || !parsed[2].trim() || !parsed[3].trim() || text.includes('\0')) {
    throw Error('skill-bundle:unsupported-instructions')
  }
  return { name:parsed[1], description:parsed[2], content:parsed[3] }
}

// The owner signs the UTF-8 encoding of this exact array, independently per version.
// A deployment cannot grant a tool, access to files, or a Psyche participant binding.
export function approvalMessage(instance: string, v: Omit<Version,'signature'|'document'>) {
  if (!token(instance) || !token(v.source) || !token(v.version) || !hash(v.sha256)) throw Error('skill-bundle:bad-approval')
  const scope = [instance,'standalone',v.source,v.name,v.version,v.sha256,'explicit-only',[]]
  if (v.evaluation === undefined) return JSON.stringify(['dsh-managed-instructions/1',...scope])
  if (!hash(v.evaluation)) throw Error('skill-bundle:bad-approval')
  return JSON.stringify(['dsh-managed-instructions/2',...scope,v.evaluation])
}

export function instructionSnapshot(path: string, expected?: string) {
  const { manifest, contents } = snapshot(path, expected)
  if (manifest.files.length !== 1 || manifest.files[0].executable) throw Error('skill-bundle:instructions-only')
  const bytes = contents.get('SKILL.md')!
  return { ...parseDocument(bytes), sha256:manifest.sha256, bytes }
}

export function prepare(path: string, instance: string, source: string, version: string) {
  const { name, sha256, bytes } = instructionSnapshot(path)
  const candidate = { name, source, version, sha256, document:bytes.toString('base64url') }
  return { candidate, message:approvalMessage(instance,candidate) }
}

function unambiguous(versions: Version[], v: Version) {
  const same = versions.filter(row => row?.name === v.name)
  return same.every(row => row.source === v.source) &&
    same.filter(row => row.version === v.version).length === 1 &&
    same.filter(row => row.sha256 === v.sha256).length === 1
}

export function approved(d: Deployment) {
  if (!d || !Array.isArray(d.active) || d.active.length > 64 || !Array.isArray(d.versions) ||
      d.versions.length > 128 || !Array.isArray(d.revoked) || !d.revoked.every(hash) ||
      (d.recycled !== undefined && (!Array.isArray(d.recycled) || !d.recycled.every(hash))) ||
      typeof d.ownerPublicKey !== 'string' || d.ownerPublicKey.length > 128) return []
  const key = createPublicKey({key:Buffer.from(d.ownerPublicKey,'base64url'), type:'spki', format:'der'})
  if (key.asymmetricKeyType !== 'ed25519') return []
  const results = []
  for (const selected of d.active) {
    if (!selected || !hash(selected.sha256) || d.revoked.includes(selected.sha256) ||
        d.active.filter(x=>x?.name === selected.name).length !== 1) continue
    const matches = d.versions.filter(v=>v?.name === selected.name && v.source === selected.source && v.sha256 === selected.sha256)
    if (matches.length !== 1) continue
    const v = matches[0]
    if (d.recycled?.includes(v.sha256) || !unambiguous(d.versions,v)) continue
    try {
      if (typeof v.document !== 'string' || v.document.length > 88000 || typeof v.signature !== 'string' ||
          !/^[\w-]{86}$/.test(v.signature) || !token(v.name)) continue
      const bytes = Buffer.from(v.document,'base64url')
      if (bytes.toString('base64url') !== v.document || digestManifest(new Map([['SKILL.md',bytes]]),new Set()).sha256 !== v.sha256) continue
      const parsed = parseDocument(bytes)
      if (v.name !== parsed.name || !verify(null, Buffer.from(approvalMessage(d.instance,v)),key,Buffer.from(v.signature,'base64url'))) continue
      results.push({ ...parsed, description: '版本 ' + v.version + '  ·  SHA-256 ' + v.sha256.slice(0,12) + '  ·  ' + parsed.description,
        provider, source:'standalone', invocation:{ userInvocable:true, modelInvocable:false },
        metadata:{ version:v.version, sha256:v.sha256, origin:v.source } })
    } catch { /* isolate a damaged version without enabling a fallback */ }
  }
  return results
}

export function canSelect(d: Deployment, v: Version) {
  const { name, source, sha256 } = v
  return approved({...d,active:[{name,source,sha256}]}).length === 1
}

export type Control = { signal: AbortSignal; invalidate?():void }
export function createProvider(control: Control, deployment: Deployment,
  onRead?: (item: {name:string, provider:string, content:string, metadata:{sha256:string,version:string}}) => void,
  observeDeployment?: () => void) {
  let entries: ReturnType<typeof approved> = []
  try { entries = approved(deployment) } catch { /* invalid key or deployment */ }
  const definitions = new Map(entries.map(item=>[item.name,item]))
  const instance = deployment?.instance
  const owner = deployment?.ownerPublicKey
  control.signal.addEventListener('abort',()=>definitions.clear(),{once:true})
  // The registry may retain a locator after discovery. Retire stale pins permanently
  // for this registration, even if the deployment object is later rolled back.
  function refresh() {
    if (control.signal.aborted) return
    observeDeployment?.()
    if (!definitions.size) return
    const live = new Map<string,string>()
    try {
      if (deployment.instance===instance && deployment.ownerPublicKey===owner) {
        for (const item of approved(deployment)) live.set(item.name,JSON.stringify(item.metadata))
      }
    } catch { /* a broken configuration retires the old pins */ }
    const prior = definitions.size
    for (const [name,item] of definitions) {
      if (live.get(name)!==JSON.stringify(item.metadata)) definitions.delete(name)
    }
    if (definitions.size!==prior) {
      try { control.invalidate?.() } catch { /* stale locators still fail locally */ }
    }
  }
  return {
    name:provider,
    async list() {
      if (control.signal.aborted) return []
      refresh()
      return [...definitions.values()].map(({content,...summary})=>({
        ...structuredClone(summary),rank:1000,locator:summary.metadata.sha256
      }))
    },
    async get(candidate: {name:string,locator:string}, options: {signal?: AbortSignal} = {}) {
      if (control.signal.aborted || options.signal?.aborted) return undefined
      refresh()
      const item = definitions.get(candidate.name)
      if (item && item.metadata.sha256 === candidate.locator) {
        const result = structuredClone(item)
        try { onRead?.(structuredClone(item)) } catch { /* observation cannot block a load */ }
        if (control.signal.aborted || options.signal?.aborted) return undefined
        return result
      }
    },
  }
}

import { createHash } from 'node:crypto'
import { canSelect, prepare, type Deployment, type Version } from './deployment.js'

type Request = {
  deployment: Deployment, base?: string,
  action: 'inspect'|'import'|'enable'|'disable'|'recycle'|'restore'|'revoke'|'export',
  sha256?: string, source?: string, version?: string, signature?: string
}

function check(value: unknown, code: string): asserts value {
  if (!value) throw Error('skill-bundle:' + code)
}

function appendVersion(d:Deployment, v:Version) {
  check(d.versions.length < 128 && !d.versions.some(old => old.sha256 === v.sha256 ||
    (old.name === v.name && (old.source !== v.source || old.version === v.version))), 'version-conflict')
  check(!d.active.some(row => row.sha256 === v.sha256 || (row.name === v.name && row.source !== v.source)), 'stale-selector')
  d.versions.push(v)
  check(canSelect(d,v),'not-approved')
}

export function deploymentDigest(deployment:Deployment) {
  return createHash('sha256').update(JSON.stringify(deployment)).digest('hex')
}

export function stageApprovedVersion(deployment:Deployment, base:string, version:Version) {
  const d = structuredClone(deployment)
  check(manage({action:'inspect',deployment:d}).base === base,'stale-deployment')
  appendVersion(d,version)
  return {base, deployment:d}
}

// Show the smallest contiguous replacement, with positions in the original SKILL.md.
export function versionDifference(deployment:Deployment, current:string, target:string) {
  const {versions} = manage({action:'inspect',deployment})
  const from = versions!.find(row=>row.sha256===current)
  const to = versions!.find(row=>row.sha256===target)
  check(from?.state==='selected' && to?.state==='disabled' && from.name===to.name &&
    from.source===to.source,'unavailable')
  const lines = (sha256:string) => {
    const record = deployment.versions.find(row=>row.sha256===sha256)!
    return Buffer.from(record.document,'base64url').toString('utf8').split('\n')
  }
  const before = lines(current)
  const after = lines(target)
  const limit = Math.min(before.length,after.length)
  let start = 0
  let end = 0
  while (start < limit && before[start] === after[start]) start++
  while (end < limit-start && before.at(-1-end) === after.at(-1-end)) end++
  return {line:start+1,before:before.slice(start,before.length-end),after:after.slice(start,after.length-end)}
}

export function previewChange(deployment:Deployment, base:string, action:string, sha256:string) {
  check(action==='enable' || action==='disable' || action==='restore' || action==='recycle' || action==='revoke','usage')
  const proposed = manage({deployment,base,action,sha256}).deployment!
  const before = manage({deployment,action:'inspect'}).versions!
  const after = manage({deployment:proposed,action:'inspect'}).versions!
  const changes = before.flatMap((row,index)=>{
    const state = after[index].state
    if (state===row.state) return []
    check(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(row.version),'invalid-version')
    return [{version:row.version,sha256:row.sha256,from:row.state,to:state}]
  })
  check(changes.length>0,'no-change')
  return {base,action,sha256,changes}
}

// Only propose changes to an administrator-supplied snapshot. Never write a host
// file, acquire an approval key or select a new version implicitly.
export function manage(request: Request, directory?: string) {
  const d = structuredClone(request.deployment)
  const { action, sha256 } = request
  const base = deploymentDigest(d)
  check(Array.isArray(d.versions) && d.versions.length <= 128 &&
    Array.isArray(d.active) && d.active.length <= 64 &&
    Array.isArray(d.revoked) && (d.recycled === undefined || Array.isArray(d.recycled)), 'invalid-deployment')
  check(new Set(d.versions.map(v=>v.sha256)).size === d.versions.length, 'duplicate-version')
  check((directory !== undefined) === (action === 'import'), 'usage')
  const active = (v: Version) => d.active.some(row => row.name === v.name &&
    row.source === v.source && row.sha256 === v.sha256)
  if (action === 'inspect') {
    return { base, versions:d.versions.map(v=>{
      const state = d.revoked.includes(v.sha256) ? 'revoked' : d.recycled?.includes(v.sha256) ? 'recycled'
        : !canSelect(d,v) || d.active.filter(row=>row.name === v.name).length > 1 ? 'quarantined'
        : active(v) ? 'selected' : 'disabled'
      return {name:v.name, source:v.source, version:v.version, sha256:v.sha256, state}
    }) }
  }
  check(request.base === base, 'stale-deployment')
  check(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256),'bad-digest')
  if (action === 'import') {
    check(directory && request.source && request.version && request.signature,'usage')
    const { candidate } = prepare(directory,d.instance,request.source,request.version)
    check(sha256 === candidate.sha256,'changed')
    appendVersion(d,{...candidate, signature:request.signature})
  } else {
    const v = d.versions.find(row=>row.sha256 === sha256)
    check(v, 'unknown-version')
    // Removing one of two conflicting selectors must never activate its sibling.
    const remove = () => {
      if (d.active.some(row=>row.sha256 === sha256)) {
        d.active = d.active.filter(row=>row.sha256 !== sha256 && row.name !== v.name)
      }
    }
    switch (action) {
      case 'disable': remove(); break
      case 'revoke':
        remove()
        if (!d.revoked.includes(sha256)) d.revoked.push(sha256)
        break
      case 'recycle':
        remove()
        if (!d.recycled?.includes(sha256)) (d.recycled ??= []).push(sha256)
        break
      case 'restore':
        check(d.recycled?.includes(sha256),'not-recycled')
        remove()
        d.recycled = d.recycled!.filter(value=>value !== sha256)
        check(canSelect(d,v),'not-approved')
        break
      case 'enable':
        check(canSelect(d,v),'not-approved')
        d.active = d.active.filter(row=>row.name !== v.name)
        check(d.active.length < 64,'active-limit')
        d.active.push({name:v.name,source:v.source,sha256})
        break
      case 'export':
        check(canSelect(d,v),'not-approved')
        return {base,instance:d.instance,version:v}
      default: throw Error('skill-bundle:usage')
    }
  }
  return {base, deployment:d}
}

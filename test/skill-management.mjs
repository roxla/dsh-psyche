import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createProvider, prepare } from '../packages/skill-manager/dist/deployment.js'
import { manage, versionDifference, previewChange } from '../packages/skill-manager/dist/management.js'

const root = mkdtempSync(join(tmpdir(),'skill-ver-'))
const pair = generateKeyPairSync('ed25519')
const ownerPublicKey = pair.publicKey.export({format:'der',type:'spki'}).toString('base64url')
let deployment = {ownerPublicKey,instance:'local',active:[],versions:[],revoked:[]}
const inspect = () => manage({deployment,action:'inspect'})
const propose = (action,v) => ({deployment,base:inspect().base,action,sha256:v.sha256})
const change = (action,v) => { deployment = manage(propose(action,v)).deployment }
function cli(args,input) {
  return spawnSync(process.execPath,['packages/skill-manager/dist/cli.js',...args],{encoding:'utf8',input:JSON.stringify(input)})
}
function signVersion(version,text,source='local-origin') {
  writeFileSync(join(root,'SKILL.md'),'---\nname: managed-demo\ndescription: demo\n---\n'+text)
  const {candidate,message} = prepare(root,'local',source,version)
  return {...candidate,signature:sign(null,Buffer.from(message),pair.privateKey).toString('base64url')}
}
function install(v) {
  const {source,version,signature} = v
  const res = cli(['import',root],{...propose('import',v),source,version,signature})
  assert.equal(res.status,0,res.stderr)
  deployment = JSON.parse(res.stdout).deployment
}
const pin = ({name,source,sha256})=>({name,source,sha256})
async function loaded(patch={}) {
  const provider = createProvider(new AbortController(),structuredClone({...deployment,...patch}))
  const rows = await provider.list()
  return rows.length ? (await provider.get(rows[0])).content : null
}
try {
  const a = signVersion('v1','BEFORE')
  install(a)
  assert.equal(await loaded(),null)
  change('enable',a)
  const stale = propose('disable',a)
  const b = signVersion('v2','AFTER')
  install(b)
  assert.equal(await loaded(),'BEFORE')
  assert.throws(()=>manage({...stale,deployment}),/stale-deployment/)
  change('enable',b)
  assert.equal(await loaded(),'AFTER')
  assert.deepEqual(manage(propose('export',b)).version,b)
  const compare = () => versionDifference(deployment,b.sha256,a.sha256)
  assert.deepEqual(compare(),{line:5,before:['AFTER'],after:['BEFORE']})
  assert.throws(()=>versionDifference(deployment,a.sha256,b.sha256),/unavailable/)
  assert.throws(()=>versionDifference({...deployment,versions:[a,{...b,signature:a.signature}]},b.sha256,a.sha256),/unavailable/)
  assert.throws(()=>versionDifference({...deployment,revoked:[a.sha256]},b.sha256,a.sha256),/unavailable/)
  assert.throws(()=>versionDifference({...deployment,recycled:[a.sha256]},b.sha256,a.sha256),/unavailable/)
  const base = inspect().base
  const proposed = previewChange(deployment,base,'enable',a.sha256)
  assert.deepEqual(proposed.changes.map(row=>[row.version,row.from,row.to]),[
    ['v1','disabled','selected'],['v2','selected','disabled']])
  assert.equal(inspect().base,base)
  assert.equal(await loaded(),'AFTER')
  assert.throws(()=>previewChange(deployment,stale.base,'enable',a.sha256),/stale-deployment/)
  assert.throws(()=>previewChange(deployment,base,'export',a.sha256),/usage/)
  assert.throws(()=>previewChange(deployment,base,'disable',a.sha256),/no-change/)
  assert.equal(previewChange(deployment,base,'revoke',b.sha256).changes[0].to,'revoked')
  const mixed = signVersion('v3','OTHER','different-source')
  const duplicate = signVersion('v2','REPLACE')
  for(const v of [mixed,duplicate]){
    assert.equal(await loaded({versions:[a,b,v]}),null)
    const {source,version,signature} = v
    signVersion(version,v === mixed ? 'OTHER':'REPLACE',source)
    assert.throws(()=>manage({...propose('import',v),source,version,signature},root),/version-conflict/)
  }
  const third = signVersion('v3','NEW')
  const request = {...propose('import',third),source:third.source,version:third.version,signature:a.signature}
  assert.throws(()=>manage(request,root),/not-approved/)
  signVersion('v3','CHANGED')
  assert.throws(()=>manage({...request,signature:third.signature},root),/changed/)
  change('recycle',b)
  assert.equal(await loaded({active:[pin(b)]}),null)
  assert.throws(()=>change('enable',b),/not-approved/)
  assert.throws(()=>manage(propose('export',b)),/not-approved/)
  change('enable',a)
  change('restore',b)
  assert.equal(await loaded(),'BEFORE')
  assert.deepEqual(inspect().versions.map(v=>v.state),['selected','disabled'])
  const report = cli(['manage'],{action:'inspect',deployment})
  assert.equal(report.status,0)
  assert.equal(report.stdout.includes(a.document),false)
  assert.equal(report.stdout.includes('signature'),false)
  deployment.active.push(pin(b))
  assert.equal(await loaded(),null)
  change('disable',a)
  assert.equal(await loaded(),null)
  change('enable',b)
  change('recycle',b)
  change('revoke',b)
  assert.throws(()=>change('restore',b),/not-approved/)
  assert.throws(()=>change('enable',b),/not-approved/)
  assert.equal(await loaded({recycled:[],active:[pin(b)]}),null)
  assert.equal(await loaded({recycled:'bad',active:[pin(a)]}),null)
  console.log('offline signed import, conflict isolation, stale review, rollback, recycle, restore and revocation passed')
} finally {rmSync(root,{recursive:true,force:true})}

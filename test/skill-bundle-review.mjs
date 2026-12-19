import assert from 'node:assert/strict'
import { mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from 'dsh-psyche-core'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { defineParticipant } from '../packages/sdk/dist/index.js'
import { reviewBundle } from '../packages/skill-manager/dist/bundle.js'

const dir=mkdtempSync(join(tmpdir(),'bundle-review-'))
const {db}=await openDatabase({file:join(dir,'test.db')})
const runtime=new EcosystemRuntime({ready:()=>true,permits:()=>true,skillDatabase:()=>db})
const owner={id:'host:owner:'+'e'.repeat(64),signal:new AbortController().signal}
const started=Promise.withResolvers()
const pending=Promise.withResolvers()
let calls=0
function create(key){
  const folder=join(dir,key)
  mkdirSync(folder)
  writeFileSync(join(folder,'SKILL.md'),'---\nname: '+key+'\ndescription: example\n---\nfixture')
  const change=text=>writeFileSync(join(folder,'words.txt'),text)
  change('v1')
  const pin=reviewBundle(folder,key,'local-source','rev-1')
  const options={id:'example.'+key,name:key,version:'1.0.0',entry:'skill.mjs',
    operations:{skill:['run']}, readSkillBundle:pin.readSkillBundle,
    skill:{purpose:'example',risk:'echo',evidence:'fixture',sample:'a',expected:'a',bundle:pin.bundle},
    activate:()=>({skill:{run:({input,signal})=>{
      calls++
      if(input==='wait'){started.resolve(signal);return pending.promise}
      return input
    }}})}
  return {options,change,participant:defineParticipant(options)}
}

async function register(participant){
  const reg=runtime.register(participant)
  await runtime.authorize(reg.registrationId,1)
  const item=runtime.list().find(i=>i.id===reg.registrationId)
  return (operation,review={},input)=>runtime.reviewSkill({id:item.id,instanceId:item.instanceId,
    revision:item.revision,operation,eventId:review.eventId,declarationHash:review.declarationHash,input},owner,()=>true)
}

try {
  const one=create('one'),two=create('two'),three=create('three')
  assert.throws(()=>defineParticipant({...one.options,readSkillBundle:undefined}),/SDK_INVALID_SKILL_BUNDLE/)
  await assert.rejects(one.participant.activate({signal:owner.signal}),/SDK_SKILL_BUNDLE_REQUIRED/)
  assert.throws(()=>runtime.register({...one.participant,readSkillBundle:undefined}),/BUNDLE_UNAVAILABLE/)
  const a=await register(one.participant),b=await register(two.participant),c=await register(three.participant)
  const passA=await a('test',await a('status'))
  const passB=await b('test',await b('status'))
  assert.notEqual(passA.declarationHash,passB.declarationHash)
  await assert.rejects(b('approve',passA),/CONFLICT/)
  const approvedA=await a('approve',passA)
  const approvedB=await b('approve',passB)
  const passC=await c('test',await c('status'))
  three.change('unreviewed')
  await assert.rejects(c('approve',passC),/BUNDLE_CHANGED/)
  one.change('altered')
  await assert.rejects(a('run',approvedA,'do not run'),/BUNDLE_CHANGED/)
  assert.equal(calls,3)
  assert.equal((await a('status')).bundleIntact,false)
  one.change('v1')
  await assert.rejects(a('run',approvedA,'do not resurrect'),/BUNDLE_CHANGED/)
  assert.equal((await a('revoke',approvedA)).state,'revoked')
  const returned=await b('run',approvedB,'unaffected')
  assert.equal(returned.output,'unaffected')
  const late=b('run',returned,'wait')
  const signal=await started.promise
  two.change('drift')
  const status=await b('status')
  assert.equal(status.bundleIntact,false)
  assert.equal(signal.aborted,true)
  pending.resolve('discard')
  await assert.rejects(late,/SKILL_RESULT_UNAVAILABLE/)
  assert.equal((await b('status')).state,'unknown')
  console.log('Two approved bundles isolated, pre-approval and later drift denied, stale approval cannot revive, late result discarded')
} finally {
  pending.resolve('discard')
  await runtime.dispose()
  db.close()
  rmSync(dir,{recursive:true,force:true})
}

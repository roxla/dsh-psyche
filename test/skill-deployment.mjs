import assert from 'node:assert/strict'
import { propose } from '../packages/skill-manager/dist/proposal.js'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProvider, prepare } from '../packages/skill-manager/dist/deployment.js'

const dir = mkdtempSync(join(tmpdir(),'instruction-'))
const pair=generateKeyPairSync('ed25519')
const key=pair.publicKey.export({format:'der',type:'spki'}).toString('base64url')
const pin = ({name,source,sha256})=>({name,source,sha256})
function signed(name, version){
  writeFileSync(join(dir,'SKILL.md'),'---\nname: managed-'+name+'\ndescription: Test\n---\ntext-'+version)
  const {candidate,message}=prepare(dir,'profile-a','local-a',version)
  return {...candidate,signature:sign(null,Buffer.from(message),pair.privateKey).toString('base64url')}
}
try {
  const first=signed('alpha','v1'), second=signed('alpha','v2'), beta=signed('beta','v1')
  const d={ownerPublicKey:key,instance:'profile-a',versions:[first,second,beta],active:[pin(second),pin(beta)],revoked:[]}
  const step = createHash('sha256').update('text-v2').digest('hex')
  const suggestion = {name:second.name,version:second.version,sha256:second.sha256,step,aspect:'order'}
  const before = structuredClone(d)
  const hashes = new Set()
  for (const aspect of ['trigger','order','precondition','recovery','acceptance']) {
    const draft = propose(d,{...suggestion,aspect})
    assert.ok(draft.counterexample)
    assert.equal(draft.state,'review-only')
    const bytes = Buffer.from(draft.document,'base64url')
    assert.ok(bytes.toString().endsWith(draft.insert + '\ntext-v2'))
    writeFileSync(join(dir,'SKILL.md'),bytes)
    assert.equal(prepare(dir,'profile-a','local-a','v3').candidate.sha256,draft.candidate)
    assert.equal(propose({...d,revoked:[draft.candidate]},{...suggestion,aspect}),undefined)
    hashes.add(draft.candidate)
  }
  assert.equal(hashes.size,5)
  assert.deepEqual(d,before)
  assert.equal(propose(d,{...suggestion,step:'0'.repeat(64)}),undefined)
  assert.equal(propose({...d,active:[pin(first)]},suggestion),undefined)
  assert.equal(propose({...d,revoked:[second.sha256]},suggestion),undefined)
  for (const content of ['text-v2\ntext-v2','~~~\ntext-v2\n~~~','    text-v2']) {
    const doc = '---\r\nname: managed-alpha\r\ndescription: Test\r\n---\r\n' + content
    writeFileSync(join(dir,'SKILL.md'),doc)
    const {candidate,message}=prepare(dir,'profile-a','local-a','v2')
    const entry={...candidate,signature:sign(null,Buffer.from(message),pair.privateKey).toString('base64url')}
    assert.equal(propose({...d,active:[pin(entry)],versions:[entry]},{...suggestion,sha256:entry.sha256}),undefined)
  }
  const controller=new AbortController()
  const provider=patch=>createProvider(controller,{...d,...patch})
  const list=patch=>provider(patch).list()
  const a=provider()
  const [one,two]=await a.list()
  assert.equal(one.content,undefined)
  assert.equal(one.invocation.modelInvocable,false)
  assert.equal((await a.get(one)).content,'text-v2')
  assert.equal(await a.get({...two,locator:one.locator}),undefined)
  assert.equal(await a.get(one,{signal:AbortSignal.abort()}),undefined)
  const rollback=provider({active:[pin(first)]})
  assert.equal((await rollback.get((await rollback.list())[0])).content,'text-v1')
  assert.equal(await rollback.get(one),undefined)
  assert.deepEqual(await list({active:[pin(first)],revoked:[first.sha256]}),[])
  assert.deepEqual(await list({ownerPublicKey:'not-a-key'}),[])
  assert.deepEqual(await list({instance:'profile-b'}),[])
  assert.deepEqual(await list({active:[]}),[])
  assert.deepEqual(await list({active:[pin(first),pin(second)]}),[])
  for(const patch of [{version:'v77'},{document:first.document},{signature:first.signature},{source:'another-source'}]){
    const changed={...second,...patch}
    assert.deepEqual((await list({versions:[changed,beta],active:[pin(changed),pin(beta)]})).map(s=>s.name),['managed-beta'])
  }
  one.invocation.modelInvocable=true
  assert.equal((await a.get(one)).invocation.modelInvocable,false)
  for (const mutate of [
    live=>live.revoked.push(second.sha256),
    live=>live.recycled=[second.sha256],
    live=>live.active[0]=pin(first),
    live=>live.versions[1].signature=first.signature,
    live=>live.active.push(pin(first))
  ]) {
    const live = structuredClone(d)
    let invalidations = 0
    const checked = createProvider({signal:controller.signal,invalidate(){invalidations++}},live)
    const [cached] = await checked.list()
    mutate(live)
    assert.equal(await checked.get(cached),undefined)
    assert.equal(invalidations,1)
    Object.assign(live,structuredClone(d),{recycled:[]})
    assert.equal(await checked.get(cached),undefined)
    assert.deepEqual((await checked.list()).map(row=>row.name),['managed-beta'])
    assert.equal(invalidations,1)
  }
  const cancelled = new AbortController()
  const interrupted = createProvider(cancelled,d,()=>cancelled.abort())
  assert.equal(await interrupted.get(one),undefined)
  controller.abort()
  assert.equal(await a.get(one),undefined)
  assert.deepEqual(await a.list(),[])
  writeFileSync(join(dir,'script.js'),'throw Error()')
  assert.throws(()=>prepare(dir,'a','b','c'),/instructions-only/)
  console.log('independent pins, tamper, source, explicit-only, rollback, revoke, stale selector, abort and script refusal passed')
} finally {rmSync(dir,{recursive:true,force:true})}

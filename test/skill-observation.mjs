import assert from 'node:assert/strict'
import { createLoadObserver } from '../packages/skill-manager/dist/observation.js'

const life = new AbortController()
const {read,step,recent,release} = createLoadObserver(life.signal)
const session = {}, a = {session}, b = {session}
const item = {provider:'roxla-managed-instructions',name:'managed-demo',content:'PRIVATE INSTRUCTION',
  metadata:{sha256:'f'.repeat(64),version:'v1'}}
const rendered = [
  '<skill_content name="managed-demo">','<skill_resources>',
  'Resources for this skill are managed by provider "roxla-managed-instructions".',
  'Load referenced resources only as needed.','</skill_resources>','',
  '<skill_instructions>',item.content,'</skill_instructions>','</skill_content>'
].join('\n')
const message = () => ({source:{kind:'skill-invocation',form:'instructions',name:item.name},
  content:[{type:'text',text:rendered}]})
const decision = (...messages) => ({kind:'accept',messages})
const inject = (agent,response,fn=()=>read(item),extra={}) => step({agent,...extra},async()=>{
  await fn()
  return response
})
const msg = message()
read(item)
await inject(a,decision(msg),()=>{})
await inject(a,{...decision(message()),kind:'reject'})
const altered = message()
altered.content[0].text += '!'
await inject(a,decision(altered))
await inject(a,decision(message()),()=>{
  read(item)
  read({...item,metadata:{...item.metadata,version:'v2'}})
})
await inject(a,decision({...msg,id:'history'}),()=>read(item),{messages:[{...msg,id:'history'}]})
for (const conflict of [{provider:'different-source'}, {content:'different instruction'}]) {
  await inject(a,decision(message()),()=>{
    read({...item,...conflict})
    read(item)
  })
  assert.deepEqual(recent(a), [])
}
const cancel = new AbortController()
await inject(a,decision(message()),()=>{read(item);cancel.abort()},{signal:cancel.signal})
await assert.rejects(step({agent:a},async()=>{throw Error('host-error')}),/host-error/)
assert.deepEqual(recent(a),[])
const wait = Promise.withResolvers()
const first = decision(message(),{source:{...msg.source,name:'other'}})
const pending = inject(a,first,async()=>{read(item);await wait.promise})
await inject(b,decision(message()),()=>{})
wait.resolve()
assert.equal(await pending,first)
assert.deepEqual(recent(b),[])
await inject(a,first)
const rows = recent(a)
assert.equal(rows.length,1)
assert.equal(rows[0].sha256,item.metadata.sha256)
assert.equal(rows[0].stage,'injected')
assert.equal(rows[0].contribution,'unknown')
assert.equal(rows[0].coLoaded,true)
assert(!JSON.stringify(rows).includes('PRIVATE'))
rows[0].version = 'altered'
assert.equal(recent(a)[0].version,'v1')
await inject(b,decision(message()),()=>{read(item);b.session={}})
b.session=session
assert.deepEqual(recent(b),[])
for (let i=0;i<35;i++) await inject(a,decision(message()))
assert.equal(recent(a).length,32)
assert.equal(new Set(recent(a).map(row=>row.invocationId)).size,32)
assert(recent(a).every(row=>!row.coLoaded))
const late = Promise.withResolvers()
const afterRelease = inject(a, decision(message()), async () => {read(item); await late.promise})
release(a)
late.resolve()
await afterRelease
await inject(a, decision(message()))
assert.deepEqual(recent(a),[])
await inject(b, decision(message()))
assert.equal(recent(b).length,1)
life.abort()
assert.throws(()=>recent(a),{name:'AbortError'})
console.log('verified loads, historical and forged messages, concurrent steps, co-loading, session change, abort and expiry passed')

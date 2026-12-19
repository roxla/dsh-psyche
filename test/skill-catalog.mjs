import assert from 'node:assert/strict'
import { apply, createCatalog } from '../packages/skill-manager/dist/index.js'
import { registerVersions } from '../packages/skill-manager/dist/review-view.js'
const skills = { snapshot: async () => ({ complete:false, skills: [
  { name:'alpha', provider:'files', source:'user-dsh', path:'private', content:'private', invocation:{modelInvocable:false} },
  { name:'beta', provider:'runtime', source:'third-party' },
] }) }
let hook, dispose, api, release
const ctx = { skills, get(){return undefined}, provide(k,s){ api = s }, effect(fn){ dispose = fn() }, on(e,h){
  if (e === 'agent/disposed') release = h
  else hook = h
} }
apply(ctx)
assert.equal(hook, undefined)
const released = {session:{}}
release({agent:released})
await assert.rejects(api.list({},released),{name:'AbortError'})
await assert.rejects(api.list({}, {session:{}}),/directory/)
const first = api
dispose()
await assert.rejects(first.list(), {name:'AbortError'})
apply(ctx,{observeLoads:true})
const view = await api.list({search:'Alp',provider:'files',source:'user-dsh'})
assert.equal(view.complete,false)
assert.deepEqual(view.skills,[{name:'alpha',provider:'files',source:'user-dsh',userInvocable:true,modelInvocable:false}])
const decision = {kind:'accept',messages:[{source:{kind:'user',name:'alpha'}},{source:{kind:'skill-invocation',name:'alpha',form:'instructions'}}]}
assert.strictEqual(await hook({},async()=>decision),decision)
await hook({},async()=>decision)
await hook({},async()=>({...decision,kind:'reject'}))
assert.equal(api.explicitLoads(),1)
await assert.rejects(hook({},async()=>{throw Error('host')}), /host/)
dispose()
assert.throws(()=>api.explicitLoads(), {name:'AbortError'})
let finish
const pending=createCatalog({snapshot:()=>new Promise(resolve=>{finish=resolve})})
const late=pending.service.list()
pending.dispose()
finish({complete:true,skills:[]})
await assert.rejects(late,{name:'AbortError'})
const agent = {session:{}}
const upstream = {id:'original',cwd:'scope'}
let resolveRemote
let running
const scoped = createCatalog({snapshot:({signal}) => {
  running = signal
  return new Promise(resolve => { resolveRemote = resolve })
}}, () => ({host:() => upstream}))
const moved = scoped.service.list({},agent)
upstream.cwd = 'changed'
resolveRemote(await skills.snapshot())
await assert.rejects(moved,/session-changed/)
const switched = scoped.service.list({},agent)
agent.session = {}
resolveRemote(await skills.snapshot())
await assert.rejects(switched,/session-changed/)
const resumedSession = agent.session
const previous = scoped.service.list({},agent)
const previousSignal = running
const completePrevious = resolveRemote
agent.session = {}
const newer = scoped.service.list({},agent)
resolveRemote(await skills.snapshot())
await newer
agent.session = resumedSession
completePrevious(await skills.snapshot())
await assert.rejects(previous,{name:'AbortError'})
assert.equal(previousSignal.aborted,true)
const detached = scoped.service.list({},agent)
scoped.release(agent)
assert.equal(running.aborted,true)
resolveRemote(await skills.snapshot())
await assert.rejects(detached,{name:'AbortError'})
await assert.rejects(scoped.service.list({},agent),{name:'AbortError'})
scoped.dispose()
const deployment = {versions:[],active:[],revoked:[]}
const deployed = createCatalog({snapshot:({signal})=>{
  running = signal
  return new Promise(resolve => { resolveRemote = resolve })
}},undefined,undefined,deployment)
const oldList = deployed.service.list()
deployment.revoked.push('a'.repeat(64))
deployed.observeDeployment()
deployment.revoked.pop()
resolveRemote(await skills.snapshot())
await assert.rejects(oldList,{name:'AbortError'})
assert.equal(running.aborted,true)
const changedList = deployed.service.list()
deployment.revoked.push('b'.repeat(64))
resolveRemote(await skills.snapshot())
await assert.rejects(changedList,{name:'AbortError'})
deployed.dispose()
for (const phase of ['directory','snapshot']) {
  const blocked = Promise.withResolvers()
  const controller = new AbortController()
  const stalled = createCatalog({ snapshot:()=>blocked.promise }, () => ({
    host:()=>phase === 'directory' ? undefined : upstream,
    ensure:()=>blocked.promise,
  }))
  const pendingList = stalled.service.list({},agent,controller.signal)
  controller.abort()
  await assert.rejects(pendingList,{name:'AbortError'})
  blocked.reject(Error('ignored late result'))
  stalled.dispose()
}
for (const interrupted of ['peer','request','unload']) {
  const page = new AbortController()
  const owner = new AbortController()
  const cleanups = []
  let versions
  let lookup
  const catalog = createCatalog({ snapshot:({signal})=>{
    lookup = signal
    return new Promise(()=>{})
  }},()=>({host:()=>upstream}),undefined,deployment)
  registerVersions({
    webServer:{register(route){versions = route}},
    agents:{get:()=>agent},sessions:{get:()=>agent.session},
    effect(fn){cleanups.push(fn())},
  },(scope,request,signal)=>catalog.versions(scope,false,signal))
  const request = new Request('https://localhost/',{signal:page.signal,
    headers:{'Sec-Fetch-Site':'same-origin','X-DSH-Skill-Session':'fixture'}})
  const reading = versions.resource(request,{principal:{kind:'owner'},signal:owner.signal})
  if (interrupted === 'peer') owner.abort()
  else if (interrupted === 'request') page.abort()
  else for (const cleanup of cleanups) cleanup?.()
  assert.equal(lookup.aborted,true)
  assert.equal((await reading).status,403)
  catalog.dispose()
}
console.log('skill catalog filters, lifecycle and opt-in observation passed')

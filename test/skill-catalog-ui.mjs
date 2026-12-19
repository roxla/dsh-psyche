import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { JSDOM } from 'jsdom'

const {window} = new JSDOM('<main></main>',{runScripts:'outside-only'})
globalThis.window=window
globalThis.document=window.document
globalThis.IS_REACT_ACT_ENVIRONMENT=true
const { createRoot } = await import('react-dom/client')
const root=createRoot(document.querySelector('main'))
const listeners=new Map()
let trigger, inject, request, count=0
const late=Promise.withResolvers()
const ctx={
  sessions:{binding:id=>id==='a'||id==='b',subagentAddress:()=>undefined,
    using:(_id,_opts,fn)=>fn({binding:{session:{getSnapshot:()=>({openState:'open'})}}})},
  slots:{inject:(_key,fn)=>fn(), register:(spec,component)=>{trigger=component; inject=spec.inject}},
  remote:{
    $on:(key,fn)=>{listeners.set(key,fn);return ()=>listeners.delete(key)},
    skills:{list:async({sessionId},signal)=>{
      count++
      if(sessionId==='a'){request=signal;return late.promise}
      return {ok:true,value:{skills:[{name:'beta',description:'<img onerror=bad>'+'abc'.repeat(60),path:'private-path',modelInvocable:false}]}}
    }}
  }
}
window.HTMLDialogElement.prototype.showModal=function(){this.open=true}
window.HTMLDialogElement.prototype.close=function(){this.open=false}
window.__ModuleLoader__={load:spec=>spec.factory(()=>React).apply(ctx)}
window.eval(readFileSync(new URL('../packages/skill-manager/client/index.js',import.meta.url),'utf8'))
const render=id=>React.act(async()=>root.render(React.createElement(trigger,inject(id))))
const open=()=>React.act(async()=>document.querySelector('button').click())
try{
  await render('a')
  assert.equal(count,0)
  await open()
  assert.equal(count,1)
  await render('b')
  assert.equal(request.aborted,true)
  assert.equal(listeners.size,0)
  await open()
  await React.act(async()=>late.resolve({ok:true,value:{skills:[{name:'previous-session'}]}}))
  assert.doesNotMatch(document.body.textContent,/private-path|previous-session/)
  assert.match(document.body.textContent,/\/beta/)
  assert.equal(document.querySelector('img'),null)
  await React.act(async()=>document.querySelector('[aria-expanded]').click())
  assert.ok(document.body.textContent.includes('abc'.repeat(60)))
  await React.act(async()=>listeners.get('agent-preset/selected')())
  assert.equal(count,3)
  await React.act(async()=>document.querySelector('dialog').dispatchEvent(new window.Event('cancel')))
  assert.equal(listeners.size,0)
  assert.equal(document.querySelector('dialog'),null)
  await open()
  await React.act(async()=>document.dispatchEvent(new window.Event('visibilitychange')))
  assert.equal(document.querySelector('dialog'),null)
  assert.equal(listeners.size,0)
  await open()
  let versionSignal
  const versions=Promise.withResolvers()
  window.fetch=(_path,options)=>{versionSignal=options.signal;return versions.promise}
  await React.act(async()=>[...document.querySelectorAll('button')].find(item=>item.textContent==='自管版本').click())
  assert.equal(versionSignal.aborted,false)
  await React.act(async()=>window.dispatchEvent(new window.Event('pagehide')))
  assert.equal(versionSignal.aborted,true)
  await React.act(async()=>versions.resolve({ok:true,json:async()=>[{name:'stale-version'}]}))
  assert.equal(document.querySelector('dialog'),null)
  assert.equal(listeners.size,0)
  await open()
  assert.doesNotMatch(document.body.textContent,/stale-version/)
  assert.match(document.body.textContent,/\/beta/)
  console.log('Skill UI session fencing, safe text, path omission, reload, background and Escape disposal passed')
} finally { await React.act(async()=>root.unmount());window.close() }

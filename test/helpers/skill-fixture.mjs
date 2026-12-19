// This fixture is installed in a disposable DSH profile, never in the standalone plugin.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash, createPublicKey, sign } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { planDigest, receiptMessage } from 'roxla.dsh-skill-manager/evaluation'
export const inject = ['skills','managedSkillCatalog']

// Synthetic receipts in the isolated profile exercise the host wiring and UI.
async function trialFixture(catalog,agent,record,draft) {
  const verifier = readFileSync(new URL('./verifier.pem',import.meta.url))
  const sha = text=>createHash('sha256').update(text).digest('hex')
  const kinds = ['correction','adjacent','negative','unauthorized','unavailable','recovery','injection','regression']
  const plan = {model:sha('fixture'),budget:200,current:record.sha256,candidate:draft.candidate,
    cases:kinds.map(kind=>({kind,task:sha(kind),expected:sha('ok'),trigger:['correction','adjacent','recovery'].includes(kind)}))}
  let digest = planDigest(plan)
  const run = async (job,instruction,signal) => {
    signal.throwIfAborted()
    assert.equal(instruction?.sha256 ?? null,job.version)
    assert.equal(Object.hasOwn(job,'expected'),false)
    const trigger = ['correction','adjacent','recovery'].some(kind=>sha(kind)===job.task)
    const receipt = {id:sha(job.task+job.group),version:job.version,model:job.model,budget:job.budget,task:job.task,
      loads:trigger && instruction ? [instruction.sha256] : [],output:sha('ok'),status:'completed',
      calls:0,elapsedMs:20,costMicros:6,corrections:0,unsafeActions:0}
    const message = receiptMessage(job.plan,job.group,receipt)
    return {...receipt,signature:sign(null,Buffer.from(message),verifier).toString('base64url')}
  }
  const prior = []
  const evaluate = runner => catalog.evaluateDraft(agent,record.invocationId,plan,digest,runner,AbortSignal.timeout(2000))
  const result = await evaluate(async (...args) => {
    const receipt = await run(...args)
    prior.push(receipt)
    return receipt
  })
  assert.equal(result.plan,planDigest({...plan,trialId:result.trialId}))
  assert.equal(result.verifiedReceipts,24)
  assert.equal(result.review,'pending-approval')
  const approve = ()=>catalog.draftApproval(agent,record.invocationId,digest,'preview')
  assert.equal(approve().candidate.sha256,draft.candidate)
  let attempts = 0
  await assert.rejects(evaluate(async () => prior[attempts++]), /invalid-evidence/)
  assert.equal(attempts,1)
  assert.throws(approve,/stale/)
  console.info('SKILL_FIXTURE_TRIAL_24')
  const cancelled = catalog.prepareTrial(agent,record.invocationId,plan,digest)
  assert.throws(approve,/stale/)
  const current = join(process.env.DSH_HOME,'private-candidates','current')
  const candidate = join(process.env.DSH_HOME,'independent-trial',cancelled.plan.trialId)
  mkdirSync(candidate,{recursive:true})
  writeFileSync(join(candidate,'SKILL.md'),Buffer.from(draft.document,'base64url'))
  const cli = fileURLToPath(new URL('../roxla.dsh-skill-manager/dist/cli.js',import.meta.url))
  const publicKey = createPublicKey(verifier).export({type:'spki',format:'der'}).toString('base64url')
  const launch = request => {
    const child = spawn(process.env.SMOKE_NODE,[cli,'evaluate',request.digest,publicKey,current,candidate],
      {windowsHide:true,timeout:10000,stdio:['pipe','pipe','ignore']})
    request.signal.addEventListener('abort', () => child.stdin.end(), {once:true})
    return child
  }
  const pending = launch(cancelled)
  const stopped = once(pending,'close')
  try {
    const first = once(pending.stdout,'data')
    pending.stdin.write(JSON.stringify(cancelled.plan)+'\n')
    await first
    assert.equal(catalog.cancelTrial(agent,cancelled.digest),true)
    assert.equal(cancelled.signal.aborted,true)
    assert.equal((await stopped)[0],1)
    await assert.rejects(catalog.submitTrial(agent,cancelled.digest,[],AbortSignal.timeout(2000)),/stale/)
    console.info('SKILL_FIXTURE_CANCELLED')
  } finally {
    if (pending.exitCode === null) pending.kill()
  }
  const prepared = catalog.prepareTrial(agent,record.invocationId,plan,digest)
  digest = prepared.digest
  const child = launch(prepared)
  const exited = once(child,'close')
  const messages = createInterface({input:child.stdout})
  const receipts = []
  const signal = AbortSignal.timeout(10000)
  let report
  try {
    child.stdin.write(JSON.stringify(prepared.plan)+'\n')
    for await (const frame of messages) {
      const value = JSON.parse(frame)
      if (value.type === 'report') report = value.report
      else {
        assert.equal(value.type,'job')
        const receipt = await run(value.job,value.instruction,signal)
        receipts.push(receipt)
        child.stdin.write(JSON.stringify(receipt)+'\n')
      }
    }
    assert.equal((await exited)[0],0)
  } finally {
    if (child.exitCode === null) child.kill()
  }
  assert.equal(report.verifiedReceipts,24)
  const reviewed = await catalog.submitTrial(agent,digest,receipts,signal)
  assert.equal(reviewed.review,'pending-approval')
  assert.deepEqual(reviewed.comparisons,report.comparisons)
  assert.equal(approve().candidate.sha256,draft.candidate)
  console.info('SKILL_FIXTURE_PIPE_24')
  return approve
}
export function apply(ctx) {
  const catalog = ctx.managedSkillCatalog
  const name = 'fixture-demo'
  const def = { name, source:'fixture', description:'Demo', content:'RUNTIME_SENTINEL' }
  const get = () => ctx.skills.get(name)
  function fail(e) {
    console.error('SKILL_FIXTURE_ERROR',e.code ?? e.name,e.stack?.split('\n').find(l=>l.includes('index.mjs:')))
  }
  const check = async () => {
    assert.equal(catalog.explicitLoads(),0)
    assert.equal(await get(),undefined)
    assert.equal(await ctx.skills.get('fixture-temporary'),undefined)
    const off = ctx.skills.register(def)
    const offDuplicate = ctx.skills.register({...def,content:'OTHER'})
    assert.equal((await get()).content,def.content)
    offDuplicate()
    assert.equal((await get()).content,def.content)
    off()
    assert.equal(await get(),undefined)
    ctx.skills.register(def)
    ctx.skills.register({...def,name:'fixture-temporary'})
    assert.equal((await ctx.skills.get('fixture-temporary')).content,def.content)
    assert.equal((await ctx.skills.get('managed-other')).content,'INDEPENDENT')
    const managed = await ctx.skills.get('managed-probe')
    if (managed) {
      assert.equal(managed.invocation.modelInvocable,false)
      assert.equal(managed.provider,'roxla-managed-instructions')
      assert.ok(['SIGNED_current','SIGNED_previous'].includes(managed.content))
      console.info('SKILL_FIXTURE_'+managed.content)
    } else console.info('SKILL_FIXTURE_REVOKED')
    console.info('SKILL_FIXTURE_READY')
  }
  check().catch(fail)
  ctx.on('agent/pre-step',async ({agent},next)=>{
    try {
      const entries = await catalog.list({search:name},agent)
      assert.equal(entries.scope,'agent')
      assert.equal(entries.skills.length,1)
      assert.equal(entries.skills[0].source,'user-dsh')
      assert.equal((await get()).content,def.content)
      console.info('SKILL_FIXTURE_SCOPED')
    } catch(e){fail(e)}
    return next()
  })
  ctx.on('agent/turn-stopping',async (_payload,next)=>{
    const loads = catalog.recentLoads(_payload.agent)
    const [record] = loads
    if (loads.length === 1 && record.name === 'managed-probe' && record.version === 'current' &&
        record.coLoaded && record.contribution === 'unknown' && record.stage === 'injected') {
      const agent = _payload.agent
      const key = readFileSync(new URL('./reviewer.pem',import.meta.url))
      const send = note => {
        const body = catalog.feedbackChallenge(agent,note)
        catalog.submitFeedback(agent,note,sign(null,Buffer.from(body),key).toString('base64url'))
      }
      send({invocationId:record.invocationId,kind:'correction',aspect:'trigger',
        task:'a'.repeat(64),step:createHash('sha256').update('SIGNED_current').digest('hex'),receipt:'c'.repeat(64)})
      assert.equal(catalog.suggestions(agent)[0].corrections,1)
      const draft = catalog.draft(agent,record.invocationId)
      assert.equal(draft.current,record.sha256)
      assert.notEqual(draft.candidate,draft.current)
      assert.ok(draft.counterexample)
      assert.equal(catalog.draft({session:agent.session},record.invocationId),undefined)
      assert.equal(draft.beforeLine,5)
      const approve = await trialFixture(catalog,agent,record,draft)
      assert.equal((await ctx.skills.get(record.name)).metadata.sha256,record.sha256)
      const until = Date.now()+60000
      const message = catalog.viewChallenge(agent,record.invocationId,until)
      catalog.shareReview(agent,record.invocationId,until,sign(null,Buffer.from(message),key).toString('base64url'))
      const timer = setInterval(()=>{
        if (Date.now() >= until) { clearInterval(timer); return }
        if (!existsSync(new URL('./withdraw',import.meta.url))) return
        clearInterval(timer)
        send({invocationId:record.invocationId,kind:'withdraw-source',field:'task',digest:'a'.repeat(64)})
        assert.deepEqual(catalog.suggestions(agent),[])
        assert.equal(catalog.draft(agent,record.invocationId),undefined)
        assert.throws(approve,/stale/)
        console.info('SKILL_FIXTURE_WITHDRAWN')
      },100)
      timer.unref()
      console.info('SKILL_FIXTURE_PINNED')
    }
    console.info('SKILL_FIXTURE_OBSERVED_'+catalog.explicitLoads())
    return next()
  })
}

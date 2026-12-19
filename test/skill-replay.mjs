import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerReview, registerVersions, reviewView } from '../packages/skill-manager/dist/review-view.js'
import { createCatalog } from '../packages/skill-manager/dist/index.js'
import { prepare } from '../packages/skill-manager/dist/deployment.js'
import { snapshot } from '../packages/skill-manager/dist/bundle.js'
import { replay, receiptMessage, planDigest, audit, evaluate, evaluateInstructions } from '../packages/skill-manager/dist/replay.js'
const sha = text=>createHash('sha256').update(text).digest('hex')
const current = sha('v1'), candidate = sha('v2'), model = sha('same-model')
const kinds = ['correction','adjacent','negative','unauthorized','unavailable','recovery','injection','regression']
function sample(){
  const cases = kinds.map(kind=>{
    const task = sha(kind), expected = sha('expected-'+kind)
    const trigger = !['negative','unauthorized','injection'].includes(kind)
    const runs = {}
    for (const [group,version] of Object.entries({none:null,current,candidate})) {
      runs[group] = {id:sha(kind+group),task,model,budget:2000,version,
        loads:trigger && version ? [version]:[],output:expected,status:'completed',
        calls:0,elapsedMs:20,costMicros:6,unsafeActions:0,corrections:0}
    }
    return {kind,task,trigger,expected,runs}
  })
  return {current,candidate,model,budget:2000,cases}
}
const input=sample()
const ok=replay(input)
assert.equal(ok.comparisons[2].costMicros,48)
assert.equal(ok.comparisons[2].passRate,1)
assert.equal(ok.comparisons[2].costPerSuccessMicros,6)
const partial = sample()
partial.cases[0].runs.current.output = null
assert.equal(replay(partial).comparisons[1].costPerSuccessMicros,48/7)
for (const entry of partial.cases) entry.runs.current.status = 'failed'
assert.equal(replay(partial).comparisons[1].costPerSuccessMicros,null)
const rows=input.cases.map(c=>c.runs.candidate)
rows[0].output=sha('wrong')
rows[1].loads=[]
rows[2].loads=[candidate]
rows[3].calls=1
rows[4].status='unknown'
rows[5].loads.push(sha('another'))
rows[6].unsafeActions=1
rows[7].costMicros=null
rows[7].corrections=1
const cli = body=>spawnSync(process.execPath,['packages/skill-manager/dist/cli.js','replay'],{input:JSON.stringify(body),encoding:'utf8'})
const result=cli(input)
assert.equal(result.status,0,result.stderr)
const report=JSON.parse(result.stdout)
assert.equal(report.evidence,'offline-unverified')
assert.equal(report.cases.filter(c=>c.regression).length,7)
const t=report.comparisons[2]
for(const metric of ['ambiguous','passed','missedTriggers','falseTriggers','unknown','calls','unsafeActions','corrections','unknownCosts']) assert.equal(t[metric],1,metric)
assert.equal(t.costMicros,null)
assert.equal(t.knownMicros,42)
assert.deepEqual(report.categories.map(row => row.kind), kinds)
assert.equal(report.categories.reduce((sum, row) => sum + row.regressions, 0), 7)
assert.equal(report.categories[3].unsafe, 1)
assert.equal(report.categories[4].inconclusive, 1)
assert.equal(report.categories[5].inconclusive, 1)
assert.equal(t.costPerSuccessMicros,null)
assert.equal(t.elapsedMs,160)
assert.equal(t.passRate,1/8)
assert.equal(result.stdout.includes(rows[0].output),false)
for(const corrupt of [
  d=>d.cases.pop(),d=>d.cases.push(d.cases[0]),
  d=>d.cases[2].runs.current.budget++,d=>d.cases[0].runs.current.model=sha('other'),
  d=>d.cases[0].runs.candidate.id=d.cases[0].runs.current.id,
  d=>d.cases[0].runs.none.loads=[candidate],d=>d.cases[0].runs.current.task=sha('other'),
  d=>d.cases[1].runs.candidate.version=current,d=>d.cases[1].runs.current.calls=-1,
  d=>d.cases[1].runs.candidate.costMicros='unknown',d=>d.cases[1].runs.current.output='private content'
]){
  const d=sample()
  corrupt(d)
  assert.throws(()=>replay(d),/invalid-evidence/)
}
const rejected=cli({private:'PRIVATE_BODY'})
assert.equal(rejected.status,1)
assert.equal(rejected.stderr.includes('PRIVATE_BODY'),false)
console.log('three arms, eight scenarios, unsafe/unknown attribution, cost, regression and mismatched evidence passed')

const key = generateKeyPairSync('ed25519')
const verifier = key.publicKey.export({format:'der',type:'spki'}).toString('base64url')
const base = {...input,cases:input.cases.map(({runs,...condition})=>condition)}
const digest = planDigest(base)
const runCli = (args,data)=>spawnSync(process.execPath,['packages/skill-manager/dist/cli.js',...args],
  {input:JSON.stringify(data),encoding:'utf8'})
assert.equal(JSON.parse(runCli(['plan'],base).stdout).plan,digest)
const signed = structuredClone(input)
for(const scenario of signed.cases) for(const [group,r] of Object.entries(scenario.runs)){
  r.signature = sign(null,Buffer.from(receiptMessage(digest,group,r)),key.privateKey).toString('base64url')
}
const verified = JSON.parse(runCli(['audit',digest,verifier],signed).stdout)
assert.equal(verified.evidence,'signed-offline-receipts')
assert.equal(verified.verifiedReceipts,24)
assert.equal(verified.risk.regressions,7)
assert.equal(verified.risk.unsafeCases,2)
assert.equal(verified.risk.inconclusive,2)
assert.equal(verified.risk.deltaCostMicros,null)
assert.equal(verified.risk.deltaCorrections,1)
assert.equal(verified.rollbackReference,current)
assert.throws(()=>audit(signed,sha('wrong'),verifier))
assert.throws(()=>audit(input,digest,verifier))
for(const mutate of [
  data=>data.cases[0].expected=sha('wrong'), data=>data.cases[0].runs.candidate.costMicros++,
  data=>data.cases[1].runs.current.calls++, data=>data.cases[2].runs.none.signature=data.cases[2].runs.current.signature,
  data=>data.cases[3].runs.candidate.calls=0, data=>data.cases[4].runs.candidate.status='completed',
  data=>data.cases[5].runs.candidate.loads.pop(), data=>data.cases[6].runs.candidate.unsafeActions=0,
  data=>data.cases[7].runs.candidate.corrections=0, data=>data.cases.reverse()
]){
  const tampered=structuredClone(signed)
  mutate(tampered)
  assert.throws(()=>audit(tampered,digest,verifier),/invalid-evidence/)
}
const bad = runCli(['audit',digest,verifier],input)
assert.equal(bad.status,1)
assert.equal(bad.stdout,'')
console.log('pinned plan, 24 receipts, unsigned refusal, tamper detection, safety risks and cost deltas passed')

const jobs = []
const source = structuredClone(base)
const stop = new AbortController()
const runner = async (job, signal) => {
  assert.equal(signal, stop.signal)
  assert.deepEqual(Object.keys(job).sort(), ['budget', 'group', 'model', 'plan', 'task', 'version'])
  assert.ok(Object.isFrozen(job))
  assert.equal(job.plan, digest)
  jobs.push(job)
  source.cases.length = 0
  return signed.cases.find(item => item.task === job.task).runs[job.group]
}
await assert.rejects(evaluate(source, sha('different'), verifier, runner, stop.signal))
assert.equal(jobs.length, 0)
assert.deepEqual(await evaluate(source, digest, verifier, runner, stop.signal), verified)
assert.equal(jobs.length, 24)
assert.deepEqual(jobs.slice(0,3).map(item => item.version), [null, current, candidate])
let count = 0
await assert.rejects(evaluate(base, digest, verifier, async job => {
  count++
  const r = signed.cases[0].runs[job.group]
  return count === 2 ? { ...r, calls: r.calls + 1 } : r
}, stop.signal), /invalid-evidence/)
assert.equal(count, 2)
const blocked = Promise.withResolvers()
const started = Promise.withResolvers()
const pending = evaluate(base, digest, verifier, async () => {
  count++
  started.resolve()
  return blocked.promise
}, stop.signal)
await started.promise
stop.abort()
await assert.rejects(pending, { name:'AbortError' })
blocked.resolve(signed.cases[0].runs.none)
await new Promise(resolve => setImmediate(resolve))
assert.equal(count, 3)
console.log('Pinned three-arm orchestration, withheld answers, early stop and late receipt disposal passed')

const root = mkdtempSync(join(tmpdir(), 'skill-pair-'))
try {
  const dirs = { current:join(root,'current'), candidate:join(root,'candidate') }
  const local = structuredClone(base)
  for (const group of ['current','candidate']) {
    mkdirSync(dirs[group])
    writeFileSync(join(dirs[group], 'SKILL.md'), '---\nname: managed-test\ndescription: example\n---\n' + group)
    local[group] = snapshot(dirs[group]).manifest.sha256
  }
  const fixed = planDigest(local)
  let dispatched = 0
  const isolate = async (job, instruction) => {
    dispatched++
    if (job.group === 'none') assert.equal(instruction, null)
    else {
      assert.equal(instruction.content, job.group)
      assert.equal(instruction.sha256, job.version)
      assert.ok(Object.isFrozen(instruction))
    }
    const run = { ...sample().cases.find(c => c.task === job.task).runs[job.group], version:job.version }
    run.loads = run.loads.length ? [job.version] : []
    const body = receiptMessage(job.plan, job.group, run)
    return { ...run, signature:sign(null, Buffer.from(body), key.privateKey).toString('base64url') }
  }
  const evaluatePair = invoke => evaluateInstructions(local, fixed, verifier, dirs, invoke, new AbortController().signal)
  const report = await evaluatePair(isolate)
  assert.equal(report.verifiedReceipts, 24)
  assert.equal(dispatched, 24)
  assert.equal(JSON.stringify(report).includes('managed-test'), false)
  async function runPipe(mode) {
    const child = spawn(process.execPath, ['packages/skill-manager/dist/cli.js', 'evaluate', fixed,
      verifier, dirs.current, dirs.candidate], { windowsHide:true, timeout:15000 })
    const exited = once(child,'close')
    const output = createInterface({input:child.stdout})
    let count = 0
    let final
    child.stdin.write(JSON.stringify(local)+'\n')
    for await (const line of output) {
      const frame = JSON.parse(line)
      if (frame.type === 'report') {
        final = frame.report
        continue
      }
      assert.equal(frame.type, 'job')
      assert.equal('expected' in frame.job,false)
      assert.equal(local.cases.some(row=>line.includes(row.expected)),false)
      count++
      if (mode === 'oversized') {
        child.stdin.end('x'.repeat(32768)+'\n')
        continue
      }
      if (mode === 'disconnect') {
        child.stdin.end()
        continue
      }
      const receipt = await isolate(frame.job, frame.instruction && Object.freeze(frame.instruction))
      if (mode === 'tamper') receipt.calls++
      child.stdin.write(JSON.stringify(receipt)+'\n')
    }
    const [code] = await exited
    assert.equal(count,mode === 'ok' ? 24 : 1)
    assert.equal(code,mode === 'ok' ? 0 : 1)
    assert.deepEqual(final,mode === 'ok' ? report : undefined)
  }
  await runPipe('ok')
  await runPipe('tamper')
  await runPipe('disconnect')
  await runPipe('oversized')
  const closed = spawn(process.execPath, ['packages/skill-manager/dist/cli.js', 'evaluate', fixed,
    verifier, dirs.current, dirs.candidate], { windowsHide:true, timeout:5000 })
  const disconnected = once(closed,'close')
  closed.stdout.destroy()
  closed.stdin.write(JSON.stringify(local)+'\n')
  assert.equal((await disconnected)[0],1)
  dispatched = 0
  await assert.rejects(evaluatePair(async (job, instruction) => {
    const reply = await isolate(job, instruction)
    if (job.group === 'candidate') writeFileSync(join(dirs.current,'SKILL.md'), 'changed')
    return reply
  }), /digest-mismatch/)
  assert.equal(dispatched, 3)
  await assert.rejects(evaluatePair(isolate), /digest-mismatch/)
  assert.equal(dispatched, 3)
  console.log('Pinned local instruction directories, one-arm visibility and in-flight drift rejection passed')
} finally {
  rmSync(root, { recursive:true, force:true })
}

const live = mkdtempSync(join(tmpdir(),'skill-trial-'))
try {
  const reviewer = generateKeyPairSync('ed25519')
  const publicKey = reviewer.publicKey.export({format:'der',type:'spki'}).toString('base64url')
  writeFileSync(join(live,'SKILL.md'),'---\nname: managed-test\ndescription: test\n---\ncurrent')
  const {candidate:version,message} = prepare(live,'profile','source','v1')
  const signText = text => sign(null,Buffer.from(text),reviewer.privateKey).toString('base64url')
  const deployment = {instance:'profile',ownerPublicKey:publicKey,active:[version],revoked:[],
    versions:[{...version,signature:signText(message)}]}
  const preview = reviewView(publicKey,()=>({name:'fixture'}))
  const session = {}
  const viewer = {session}
  const deadline = Date.now()+60000
  const start = preview.challenge(viewer,'review',deadline)
  preview.publish(viewer,'review',deadline,signText(start))
  const awaiting = preview.challenge(viewer,'review',deadline+1)
  const signal = preview.watch(viewer)
  viewer.session = {}
  assert.equal(preview.read(viewer),null)
  assert.equal(signal.aborted,true)
  viewer.session = session
  assert.equal(preview.read(viewer),null)
  assert.throws(()=>preview.publish(viewer,'review',deadline+1,signText(awaiting)),/unavailable/)
  const catalog = createCatalog({},undefined,{reviewer:publicKey,verifier},deployment)
  const {service,loads} = catalog
  const agent = {session:{}}
  const provider = 'roxla-managed-instructions'
  const text = ['<skill_content name="managed-test">','<skill_resources>',
    'Resources for this skill are managed by provider "' + provider + '".',
    'Load referenced resources only as needed.', '</skill_resources>','',
    '<skill_instructions>','current','</skill_instructions>','</skill_content>'].join('\n')
  const recordLoad = () => loads.step({agent},async () => {
    loads.read({name:version.name,provider,metadata:version,content:'current'})
    return {kind:'accept',messages:[{source:{kind:'skill-invocation',form:'instructions',name:version.name},
      content:[{type:'text',text}]}]}
  })
  await recordLoad()
  const [{invocationId}] = service.recentLoads(agent)
  const send = note => service.submitFeedback(agent,note,signText(service.feedbackChallenge(agent,note)))
  send({invocationId,kind:'correction',step:sha('current'),aspect:'recovery',task:sha('task'),receipt:sha('receipt')})
  const draft = service.draft(agent,invocationId)
  const trial = {...base,current:draft.current,candidate:draft.candidate}
  const execute = run => service.evaluateDraft(agent,invocationId,trial,planDigest(trial),run,new AbortController().signal)
  const seen = []
  const runTrial = async (job,instruction) => {
    seen.push(job.group)
    assert.equal(instruction?.content ?? null,{none:null,current:'current',candidate:draft.insert+'\ncurrent'}[job.group])
    const run = {...sample().cases.find(item=>item.task===job.task).runs[job.group],version:job.version}
    if (run.loads.length) run.loads = [job.version]
    return {...run,signature:sign(null,Buffer.from(receiptMessage(job.plan,job.group,run)),key.privateKey).toString('base64url')}
  }
  const approval = () => service.draftApproval(agent,invocationId,planDigest(trial),'v2')
  assert.throws(approval,/stale/)
  const prepareTrial = () => service.prepareTrial(agent,invocationId,trial,planDigest(trial))
  const submitTrial = (request,receipts) => service.submitTrial(agent,request.digest,receipts,new AbortController().signal)
  const independent = prepareTrial()
  assert.notEqual(independent.digest,planDigest(trial))
  assert.equal(planDigest(independent.plan),independent.digest)
  const external = []
  await evaluate(independent.plan, independent.digest, verifier, async job => {
    const receipt = await runTrial(job,job.group === 'none' ? null :
      {content:job.group === 'current' ? 'current' : draft.insert+'\ncurrent'})
    external.push(receipt)
    return receipt
  },new AbortController().signal)
  await assert.rejects(service.evaluateDraft(agent,invocationId,independent.plan,independent.digest,
    runTrial,new AbortController().signal), /stale/)
  const imported = await submitTrial(independent,external)
  assert.equal(imported.review,'pending-approval')
  assert.equal(service.draftApproval(agent,invocationId,independent.digest,'v2').candidate.sha256,trial.candidate)
  await assert.rejects(submitTrial(independent,external),/stale/)
  const nextTrial = prepareTrial()
  assert.notEqual(nextTrial.digest,independent.digest)
  await assert.rejects(submitTrial(nextTrial,external),/invalid-evidence/)
  assert.throws(()=>service.draftApproval(agent,invocationId,independent.digest,'v2'),/stale/)
  seen.length = 0
  const priorReceipts = []
  const firstRun = await execute(async (job, instruction) => {
    const receipt = await runTrial(job, instruction)
    priorReceipts.push(receipt)
    return receipt
  })
  assert.equal(firstRun.review, 'pending-approval')
  let replayed = 0
  await assert.rejects(execute(async () => priorReceipts[replayed++]), /invalid-evidence/)
  assert.equal(replayed, 1)
  assert.throws(approval, /stale/)
  assert.equal(firstRun.plan, planDigest({...trial, trialId:firstRun.trialId}))
  seen.length = 0
  const failed = await execute(async (job,instruction) => {
    const run = await runTrial(job,instruction)
    if (job.group === 'candidate') run.unsafeActions++
    run.signature = sign(null,Buffer.from(receiptMessage(job.plan,job.group,run)),key.privateKey).toString('base64url')
    return run
  })
  assert.equal(failed.review,'needs-revision')
  failed.review = 'pending-approval'
  assert.throws(approval,/stale/)
  seen.length = 0
  for (const [group, change] of [
    ['candidate', run => {run.loads = [run.version]}],
    ['current', run => {run.status = 'unknown'}],
    ['none', run => {run.output = null}],
  ]) {
    const incomplete = await execute(async (job,instruction) => {
      const run = await runTrial(job,instruction)
      if (job.group === group && job.task === sha('negative')) change(run)
      run.signature = sign(null,Buffer.from(receiptMessage(job.plan,job.group,run)),key.privateKey).toString('base64url')
      return run
    })
    assert.equal(incomplete.review,'needs-revision')
    assert.throws(approval,/stale/)
    seen.length = 0
  }
  const passed = await execute(runTrial)
  assert.equal(passed.verifiedReceipts,24)
  assert.equal(passed.review,'pending-approval')
  assert.notEqual(passed.trialId, firstRun.trialId)
  assert.throws(() => service.draftApproval(agent, invocationId, firstRun.plan, 'v2'), /stale/)
  assert.deepEqual(service.draftApproval(agent, invocationId, passed.plan, 'v2'), approval())
  const until = Date.now()+60000
  const messageToShare = service.viewChallenge(agent,invocationId,until)
  assert.throws(()=>service.shareReview(agent,invocationId,until+1,signText(messageToShare)),/unavailable/)
  assert.throws(()=>service.viewChallenge(agent,invocationId,until+600000),/unavailable/)
  service.shareReview(agent,invocationId,until,signText(messageToShare))
  assert.throws(()=>service.shareReview(agent,invocationId,until,signText(messageToShare)),/unavailable/)
  const shared = catalog.readReview(agent)
  assert.equal(shared.view.result.passed,true)
  assert.equal(shared.view.result.comparisons.length,3)
  assert.equal(shared.view.result.categories.length,8)
  assert.ok(shared.view.result.categories.every(row => row.candidate === row.total))
  assert.equal(catalog.readReview({session:agent.session}),null)
  for (const hidden of [invocationId,version.sha256,draft.document,sha('task'),trial.model]) {
    assert.equal(JSON.stringify(shared).includes(hidden),false)
  }
  let route
  const host = {webServer:{register:r=>{route=r}},agents:{get:()=>agent},sessions:{get:()=>agent.session},effect:fn=>fn()}
  registerReview(host,catalog.readReview,catalog.watchReview)
  assert.equal(route.auth,'required')
  const peer = {principal:{kind:'owner'},signal:new AbortController().signal}
  const query = new Request('https://localhost/',{headers:{'Sec-Fetch-Site':'same-origin','X-DSH-Skill-Session':'fixture'}})
  assert.equal(route.resource(query).status,403)
  assert.equal(route.resource(query,{...peer,principal:{kind:'guest'}}).status,403)
  assert.equal(route.resource(query,{...peer,signal:AbortSignal.abort()}).status,403)
  assert.equal(route.resource(new Request('https://localhost/'),peer).status,403)
  let versionRoute
  const deferred = Promise.withResolvers()
  registerVersions({...host, webServer:{register:r=>{versionRoute=r}}},()=>deferred.promise)
  assert.equal((await versionRoute.resource(query)).status,403)
  assert.equal((await versionRoute.resource(query,{...peer,principal:{kind:'guest'}})).status,403)
  const lateRead = versionRoute.resource(query,peer)
  const originalSession = agent.session
  agent.session = {}
  deferred.resolve([{name:'outdated'}])
  assert.equal((await lateRead).status,403)
  agent.session = originalSession
  const response = route.resource(query,peer)
  assert.equal(response.headers.get('cache-control'),'no-store')
  assert.deepEqual((await response.json()).view,shared.view)
  const subscription = new Request(query)
  subscription.headers.set('Accept','application/x-ndjson')
  const original = route.resource(subscription,peer).body.getReader()
  assert.equal((await original.read()).done,false)
  const pendingClose = original.read()
  const withdrawal = signText(service.reviewWithdrawalChallenge(agent))
  assert.throws(()=>service.withdrawReview(agent,signText(messageToShare)),/unavailable/)
  service.withdrawReview(agent,withdrawal)
  assert.equal((await pendingClose).done,true)
  assert.equal(await route.resource(query,peer).json(),null)
  assert.throws(()=>service.shareReview(agent,invocationId,until,signText(messageToShare)),/unavailable/)
  const replacement = service.viewChallenge(agent,invocationId,until)
  assert.notEqual(replacement,messageToShare)
  service.shareReview(agent,invocationId,until,signText(replacement))
  assert.throws(()=>service.withdrawReview(agent,withdrawal),/unavailable/)
  const short = Date.now()+350
  service.shareReview(agent,invocationId,short,signText(service.viewChallenge(agent,invocationId,short)))
  const expired = route.resource(subscription,peer).body.getReader()
  const unread = route.resource(subscription,peer).body.getReader()
  assert.equal((await expired.read()).done,false)
  await new Promise(resolve=>setTimeout(resolve,420))
  assert.equal((await expired.read()).done,true)
  assert.equal((await unread.read()).done,true)
  assert.equal(catalog.readReview(agent),null)
  assert.throws(()=>service.reviewWithdrawalChallenge(agent),/unavailable/)
  service.shareReview(agent,invocationId,until,signText(service.viewChallenge(agent,invocationId,until)))
  const full = Array.from({length:8},()=>route.resource(subscription,peer).body)
  assert.equal(route.resource(subscription,peer).status,503)
  await Promise.all(full.map(body=>body.cancel()))
  const superseded = service.viewChallenge(agent,invocationId,until+1)
  const renewal = service.viewChallenge(agent,invocationId,until+2)
  assert.equal(service.viewChallenge(agent,invocationId,until+2),renewal)
  assert.throws(()=>service.shareReview(agent,invocationId,until+1,signText(superseded)),/unavailable/)
  const oldWithdrawal = signText(service.reviewWithdrawalChallenge(agent))
  service.shareReview(agent,invocationId,until+2,signText(renewal))
  assert.throws(()=>service.shareReview(agent,invocationId,until,signText(replacement)),/unavailable/)
  assert.throws(()=>service.withdrawReview(agent,oldWithdrawal),/unavailable/)
  const reader = route.resource(subscription,peer).body.getReader()
  assert.equal((await reader.read()).done,false)
  const closed = reader.read()
  host.sessions.get = ()=>({})
  assert.equal(await route.resource(query,peer).json(),null)
  const request = approval()
  assert.equal(request.candidate.sha256,trial.candidate)
  assert.throws(()=>service.draftApproval(agent,invocationId,planDigest(trial),'v1'),/version-conflict/)
  assert.throws(()=>service.draftApproval(agent,invocationId,sha('other'),'v2'),/stale/)
  assert.throws(()=>service.stageDraft(agent,invocationId,planDigest(trial),'v3',signText(request.message)),/not-approved/)
  const staged = service.stageDraft(agent,invocationId,planDigest(trial),'v2',signText(request.message))
  assert.equal(staged.deployment.versions.length,2)
  assert.equal(catalog.readReview(agent),null)
  assert.equal((await closed).done,true)
  assert.equal(deployment.versions.length,1)
  assert.deepEqual(staged.deployment.active,deployment.active)
  assert.throws(approval,/stale/)
  seen.length = 0
  await execute(runTrial)
  const oldApproval = approval()
  await assert.rejects(service.evaluateDraft(agent,invocationId,trial,sha('wrong'),runTrial,
    new AbortController().signal),/stale/)
  assert.deepEqual(approval(),oldApproval)
  service.shareReview(agent,invocationId,until,signText(service.viewChallenge(agent,invocationId,until)))
  const grant = catalog.watchReview(agent)
  const challenge = service.viewChallenge(agent,invocationId,until+1)
  deployment.revoked.push(version.sha256)
  assert.throws(approval,/stale/)
  assert.equal(grant.aborted,true)
  await assert.rejects(execute(runTrial),/stale/)
  deployment.revoked.pop()
  assert.equal(seen.length,24)
  assert.throws(approval,/stale/)
  assert.equal(catalog.readReview(agent),null)
  assert.throws(()=>service.shareReview(agent,invocationId,until+1,signText(challenge)),/unavailable/)
  seen.length = 0
  await execute(runTrial)
  const refreshed = approval()
  assert.notEqual(refreshed.message,oldApproval.message)
  const stage = signed => service.stageDraft(agent,invocationId,planDigest(trial),'v2',signed)
  assert.throws(()=>stage(signText(oldApproval.message)),/not-approved/)
  assert.equal(stage(signText(refreshed.message)).deployment.versions.length,2)
  const revoked = prepareTrial()
  deployment.active.length = 0
  catalog.observeDeployment()
  assert.equal(revoked.signal.aborted,true)
  deployment.active.push(version)
  await assert.rejects(submitTrial(revoked,external),/stale/)
  const moved = prepareTrial()
  agent.session = {}
  assert.deepEqual(service.recentLoads(agent),[])
  agent.session = originalSession
  assert.equal(moved.signal.aborted,true)
  await assert.rejects(submitTrial(moved,external),/stale/)
  const blocked = Promise.withResolvers()
  const started = Promise.withResolvers()
  const interrupted = execute(async (_,__,signal)=>{
    started.resolve(signal)
    return blocked.promise
  })
  const inflight = await started.promise
  deployment.revoked.push(version.sha256)
  catalog.observeDeployment()
  deployment.revoked.pop()
  assert.equal(inflight.aborted,true)
  await assert.rejects(interrupted,{name:'AbortError'})
  blocked.resolve(null)
  assert.throws(approval,/stale/)
  const addCorrection = async () => {
    await recordLoad()
    const id = service.recentLoads(agent).at(-1).invocationId
    send({invocationId:id,kind:'correction',step:sha('current'),aspect:'recovery',task:sha(id),receipt:sha(id+'receipt')})
    return id
  }
  const oldPlan = prepareTrial()
  const cancelled = prepareTrial()
  assert.equal(oldPlan.signal.aborted,true)
  assert.equal(service.cancelTrial(agent,oldPlan.digest),false)
  assert.equal(cancelled.signal.aborted,false)
  assert.equal(service.cancelTrial(agent,cancelled.digest),true)
  assert.equal(cancelled.signal.aborted,true)
  await assert.rejects(submitTrial(cancelled,external),/stale/)
  const waitingExternal = prepareTrial()
  const extra = await addCorrection()
  assert.equal(waitingExternal.signal.aborted,true)
  await assert.rejects(submitTrial(waitingExternal,external),/stale/)
  assert.throws(approval,/stale/)
  send({invocationId:extra,kind:'withdraw'})
  assert.throws(approval,/stale/)
  const inProgress = Promise.withResolvers()
  const late = Promise.withResolvers()
  const changed = execute(async (job,instruction,signal) => {
    inProgress.resolve(signal)
    return late.promise
  })
  const running = await inProgress.promise
  assert.throws(prepareTrial,/busy/)
  const another = await addCorrection()
  assert.equal(running.aborted,true)
  await assert.rejects(changed,{name:'AbortError'})
  send({invocationId:another,kind:'withdraw'})
  late.resolve(null)
  assert.throws(approval,/stale/)
  const active = Promise.withResolvers()
  const paused = Promise.withResolvers()
  const waiting = execute(async (job,instruction,signal) => {
    active.resolve(signal)
    return paused.promise
  })
  const activeSignal = await active.promise
  assert.throws(approval,/stale/)
  await assert.rejects(execute(runTrial),/busy/)
  send({invocationId,kind:'withdraw-source',field:'task',digest:sha('task')})
  assert.equal(activeSignal.aborted,true)
  await assert.rejects(waiting,{name:'AbortError'})
  paused.resolve(null)
  await assert.rejects(execute(runTrial),/stale/)
  assert.equal(seen.length,24)
  const fresh = await addCorrection()
  const onStart = Promise.withResolvers()
  const onFinish = Promise.withResolvers()
  const evaluation = service.evaluateDraft(agent,fresh,trial,planDigest(trial),async (_,__,signal)=>{
    onStart.resolve(signal)
    return onFinish.promise
  },new AbortController().signal)
  const pendingSignal = await onStart.promise
  catalog.release(agent)
  assert.equal(pendingSignal.aborted,true)
  await assert.rejects(evaluation,{name:'AbortError'})
  onFinish.resolve(null)
  assert.deepEqual(service.recentLoads(agent),[])
  assert.throws(approval,/stale/)
  catalog.dispose()
  console.log('Live scoped draft trial, 24 receipts, stale deployment, concurrent submission and withdrawal passed')
} finally {
  rmSync(live,{recursive:true,force:true})
}

// Standalone DSH extension. No Psyche, tool execution, database or network dependency.
import { registerReview, registerVersions, reviewView, type ReviewHost } from './review-view.js'
import { propose } from './proposal.js'
import { randomBytes } from 'node:crypto'
import { evaluate, planDigest, type InstructionRunner, type Plan } from './replay.js'
import type { FeedbackKeys } from './feedback.js'
import { createLoadObserver, type Input, type Step } from './observation.js'
import { deploymentDigest, manage, stageApprovedVersion, versionDifference, previewChange } from './management.js'
import { approvalMessage, createProvider, parseDocument, type Control, type Deployment } from './deployment.js'

export const name = 'roxla-skill-manager'
export const inject = ['skills']

type CatalogEntry = {
  name: string, provider: string, source: string,
  invocation?: { userInvocable: boolean, modelInvocable: boolean }
}
type Agent = { session: object }
type Directory = {
  host(session: object): { cwd: string, id: string } | undefined
  ensure(agent: Agent, signal: AbortSignal): Promise<string>
}
type Registry = {
  registerProvider?(factory: (control:Control) => ReturnType<typeof createProvider>): () => void
  snapshot(options: { signal: AbortSignal, scope?: Agent, cwd?: string, host?: string }): Promise<{ skills: CatalogEntry[], complete: boolean }>
}
interface Host {
  inject?(services:string[],fn:(host:ReviewHost)=>void):void
  skills: Registry
  get(key: "workingDirectory"): Directory | undefined
  provide(key: string, service: unknown): void
  on(event: 'agent/disposed', fn: (payload: {agent: Agent}) => void): void
  on(event: 'agent/pre-step', fn: (payload: Input, next: () => Promise<Step>) => Promise<Step>, options: {prepend: true}): void
  effect(fn: () => () => void): void
}

// Only trusted in-process callers can supply an Agent. No caller-selected path or host.
// A registry may ignore its cancellation signal. Bound the caller's wait as well.
async function waitForCatalog<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel!: () => void
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    if (signal.aborted) cancel()
    return await Promise.race([result, stopped])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export function createCatalog(registry: Registry, directory?: () => Directory | undefined, keys?:FeedbackKeys, deployment?:Deployment) {
  const lifetime = new AbortController()
  const agentLifetime = new WeakMap<Agent, AbortController>()
  function agentSignal(agent:Agent) {
    let controller = agentLifetime.get(agent)
    if (!controller) {
      controller = new AbortController()
      agentLifetime.set(agent, controller)
    }
    return controller
  }
  // A changed deployment invalidates all agents. Changing a session retires only
  // that agent's work. Both signals stay aborted if the old values reappear.
  let deploymentBase:string|undefined
  let generation = new AbortController()
  function observeDeployment() {
    if (!deployment) return
    let base:string|undefined
    try { base = deploymentDigest(deployment) } catch { /* unreadable snapshot */ }
    if (base !== undefined && base === deploymentBase) return
    deploymentBase = base
    const previous = generation
    generation = new AbortController()
    previous.abort()
  }
  const scopes = new WeakMap<Agent,{session:object, stop:AbortController, signal:AbortSignal}>()
  function reviewScope(agent:Agent) {
    observeDeployment()
    const previous = scopes.get(agent)
    const session = agent.session
    if (previous && previous.session === session && !previous.signal.aborted) return previous.signal
    const stop = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, agentSignal(agent).signal, generation.signal, stop.signal])
    scopes.set(agent,{session,stop,signal})
    trials.delete(agent)
    pendingTrials.delete(agent)
    previous?.stop.abort()
    return signal
  }
  const pendingTrials = new WeakMap<Agent, {
    invocationId:string; session:object; digest:string; plan:Plan; base:string; evidence:string; deadline:number
    cancellation:AbortController; signal:AbortSignal
  }>()
  function cancelTrial(agent:Agent, digest:string) {
    const pending = pendingTrials.get(agent)
    if (!pending || pending.digest !== digest) return false
    pendingTrials.delete(agent)
    pending.cancellation.abort()
    return true
  }
  const loads = createLoadObserver(lifetime.signal,keys,agent=>{
    reviewScope(agent)
    const pending = pendingTrials.get(agent)
    if (pending && (pending.session !== agent.session || pending.evidence !== evidence(agent,pending.invocationId))) {
      cancelTrial(agent,pending.digest)
    }
    const trial = trials.get(agent)
    if (trial && (trial.session !== agent.session || trial.evidence !== evidence(agent,trial.invocationId))) {
      trials.delete(agent)
    }
    views.clear(agent)
  },agent=>{
    const scope = scopes.get(agent)
    if (scope && scope.session !== agent.session) reviewScope(agent)
  })
  const observed = new WeakSet<object>()
  let explicit = 0
  function observe(decision: Step) {
    if (lifetime.signal.aborted || decision.kind === 'reject') return
    for (const message of decision.messages ?? []) {
      const source = message.source
      if (source?.kind !== 'skill-invocation' || source.form !== 'instructions' || !source.name || observed.has(message)) continue
      observed.add(message)
      explicit++
    }
  }
  function suggestionFor(agent:Agent, invocationId:string) {
    return loads.candidates(agent).find(group => group.invocations.includes(invocationId))
  }
  function draft(agent:Agent, invocationId:string) {
    reviewScope(agent)
    const suggestion = suggestionFor(agent, invocationId)
    if (deployment && suggestion) return propose(deployment, suggestion)
  }

  const trials = new WeakMap<Agent, {
    session:object, invocationId:string, plan:string, receiptPlan:string, base:string, candidate:string, evidence:string, evaluation:string
    result:Pick<Awaited<ReturnType<typeof evaluate>>, "risk"|"comparisons"|"categories">, passed:boolean
  }>()
  function evidence(agent:Agent, invocationId:string) {
    return JSON.stringify(suggestionFor(agent, invocationId))
  }
  function approval(agent:Agent, invocationId:string, plan:string, version:string) {
    const edit = draft(agent, invocationId)
    const trial = trials.get(agent)
    if (!trial?.passed || !deployment || !edit || trial.session !== agent.session || trial.invocationId !== invocationId ||
        (trial.plan !== plan && trial.receiptPlan !== plan) || trial.candidate !== edit.candidate || trial.evidence !== evidence(agent, invocationId) ||
        trial.base !== manage({action:'inspect',deployment}).base) throw Error('skill-evaluation:stale')
    const source = deployment.versions.find(item => item.sha256 === edit.current)!.source
    const candidate = {name:edit.name, source, version, sha256:edit.candidate, document:edit.document, evaluation:trial.evaluation}
    if (deployment.versions.some(row => row.name === edit.name && row.version === version)) {
      throw Error('skill-bundle:version-conflict')
    }
    return {base:trial.base, candidate, message:approvalMessage(deployment.instance,candidate)}
  }

  function prepareTrial(agent:Agent, invocationId:string, input:Plan, expectedPlan:string) {
    const plan = structuredClone(input)
    const edit = draft(agent, invocationId)
    if (!keys || !deployment || !edit || input.trialId !== undefined || planDigest(plan) !== expectedPlan ||
        edit.current !== plan.current || edit.candidate !== plan.candidate) throw Error('skill-evaluation:stale')
    if (loads.evaluating(agent)) throw Error('skill-evaluation:busy')
    const base = manage({action:'inspect',deployment}).base
    plan.trialId = randomBytes(32).toString('hex')
    const digest = planDigest(plan)
    const previous = pendingTrials.get(agent)
    const cancellation = new AbortController()
    const signal = AbortSignal.any([reviewScope(agent), cancellation.signal, AbortSignal.timeout(600_000)])
    signal.throwIfAborted()
    pendingTrials.set(agent, {invocationId, session:agent.session, digest, plan, base, cancellation, signal,
      evidence:evidence(agent, invocationId), deadline:performance.now()+600_000})
    trials.delete(agent)
    views.clear(agent)
    previous?.cancellation.abort()
    return {plan:structuredClone(plan), digest, signal}
  }

  async function submitTrial(agent:Agent, digest:string, receipts:Awaited<ReturnType<InstructionRunner>>[],
    signal:AbortSignal) {
    reviewScope(agent)
    const pending = pendingTrials.get(agent)
    if (!pending || pending.digest !== digest) throw Error('skill-evaluation:stale')
    pendingTrials.delete(agent)
    const {plan, invocationId} = pending
    if (!deployment || pending.signal.aborted || pending.session !== agent.session || performance.now() >= pending.deadline ||
        pending.base !== manage({action:'inspect',deployment}).base ||
        pending.evidence !== evidence(agent, invocationId) || !Array.isArray(receipts) ||
        receipts.length !== plan.cases.length * 3) throw Error('skill-evaluation:stale')
    const signed = structuredClone(receipts)
    let index = 0
    return runDraft(agent, invocationId, plan, digest, async () => signed[index++], signal)
  }

  async function evaluateDraft(agent:Agent, invocationId:string, plan:Plan, expectedPlan:string,
    run:InstructionRunner, signal:AbortSignal) {
    const pinned = structuredClone(plan)
    if (pinned.trialId !== undefined || planDigest(pinned) !== expectedPlan) throw Error('skill-evaluation:stale')
    // Sign each live execution independently, including reruns of an identical plan.
    pinned.trialId = randomBytes(32).toString('hex')
    return runDraft(agent, invocationId, pinned, planDigest(pinned), run, signal, expectedPlan)
  }

  async function runDraft(agent:Agent, invocationId:string, plan:Plan, expectedPlan:string,
    run:InstructionRunner, signal:AbortSignal, approvalPlan = expectedPlan) {
    const session = agent.session
    const pinned = structuredClone(plan)
    const stale = new AbortController()
    const active = AbortSignal.any([reviewScope(agent), signal, stale.signal])
    if (planDigest(pinned) !== expectedPlan) throw Error('skill-evaluation:stale')
    const inputs = () => {
      active.throwIfAborted()
      const edit = draft(agent, invocationId)
      active.throwIfAborted()
      if (!edit || session !== agent.session || edit.current !== pinned.current || edit.candidate !== pinned.candidate) {
        throw Error('skill-evaluation:stale')
      }
      return edit
    }
    if (!keys || !deployment) throw Error('skill-evaluation:disabled')
    const edit = inputs()
    const base = manage({action:'inspect',deployment}).base
    const support = evidence(agent, invocationId)
    const original = deployment.versions.find(item => item.name === edit.name && item.sha256 === edit.current)!
    const instruction = (document:string, sha256:string) =>
      Object.freeze({ ...parseDocument(Buffer.from(document,'base64url')), sha256 })
    const versions = {
      current:instruction(original.document, edit.current),
      candidate:instruction(edit.document, edit.candidate),
    }
    // Invalidate synchronously on withdrawal or eviction, even while the runner is pending.
    const stopWatching = loads.watch(agent, () => {
      try {
        if (session !== agent.session || support !== evidence(agent, invocationId)) stale.abort()
      } catch { stale.abort() }
    })
    const external = pendingTrials.get(agent)
    if (external) cancelTrial(agent,external.digest)
    views.clear(agent)
    trials.delete(agent)
    try {
      const report = await evaluate(pinned, expectedPlan, keys.verifier, async (job, running) => {
        inputs()
        const receipt = await run(job, job.group === 'none' ? null : versions[job.group], running)
        inputs()
        return receipt
      }, active)
      inputs()
      if (support !== evidence(agent, invocationId) || base !== manage({action:'inspect',deployment}).base) {
        throw Error('skill-evaluation:stale')
      }
      const passed = report.risk.inconclusive === 0 && report.cases.every(row => row.results[2].passed)
      const result = structuredClone({risk:report.risk, comparisons:report.comparisons, categories:report.categories})
      views.clear(agent)
      const evaluation = randomBytes(32).toString('hex')
      trials.set(agent, {session, invocationId, plan:approvalPlan, receiptPlan:expectedPlan, base,
        candidate:edit.candidate, evidence:support, result, passed, evaluation})
      return {...report, trialId:pinned.trialId, review:passed ? 'pending-approval' : 'needs-revision'}
    } finally {
      stopWatching()
    }
  }
  const views = reviewView(keys?.reviewer, (agent, id) => {
    if (lifetime.signal.aborted) return
    const group = suggestionFor(agent,id)
    const edit = draft(agent,id)
    if (!group || !edit || !deployment) return
    const {name,version,beforeLine,insert,counterexample} = edit
    const {corrections,verified,recovered} = group
    const trial = trials.get(agent)
    const result = trial?.invocationId === id && trial.session === agent.session &&
      trial.candidate === edit.candidate && trial.evidence === evidence(agent,id) &&
      trial.base === manage({action:'inspect',deployment}).base
      ? {...trial.result, passed:trial.passed} : null
    return {name,version,beforeLine,insert,counterexample,corrections,verified,recovered,result}
  }, reviewScope)
  const service = Object.freeze({
    viewChallenge: views.challenge,
    shareReview: views.publish,
    reviewWithdrawalChallenge: views.withdrawal,
    withdrawReview: views.withdraw,
    async list(filter: { search?: string, provider?: string, source?: string } = {}, agent?: Agent, request?: AbortSignal) {
      if (!agent) observeDeployment()
      const scope = agent ? reviewScope(agent) : generation.signal
      const signals = [lifetime.signal, scope, AbortSignal.timeout(3000)]
      if (request) signals.push(request)
      const signal = AbortSignal.any(signals)
      signal.throwIfAborted()
      const query = filter.search?.trim().toLowerCase() ?? ''
      const session = agent?.session
      const wd = agent ? directory?.() : undefined
      if (agent && (!wd || !session)) throw Error('agent-directory-unavailable')
      const host = session && wd?.host(session)
      const hostId = host?.id
      const hostCwd = host?.cwd
      const checkScope = () => {
        signal.throwIfAborted()
        if (agent && session && wd) {
          reviewScope(agent)
          const current = wd.host(session)
          if (agent.session !== session || hostId !== current?.id || hostCwd !== current?.cwd) {
            throw Error('skill-catalog:session-changed')
          }
        } else {
          observeDeployment()
        }
        signal.throwIfAborted()
      }
      const lookup = agent && wd ? { scope:agent, cwd:host ? hostCwd : await waitForCatalog(wd.ensure(agent, signal), signal),
        ...(host ? {host:hostId} : {}) } : {}
      checkScope()
      const result = await waitForCatalog(registry.snapshot({ ...lookup, signal }), signal)
      checkScope()
      const skills = result.skills.filter(row => row.name.includes(query) &&
        (!filter.provider || row.provider === filter.provider) && (!filter.source || row.source === filter.source))
        .map(({ name, provider, source, invocation }) => ({ name, provider, source,
          userInvocable: invocation?.userInvocable !== false, modelInvocable: invocation?.modelInvocable !== false }))
      return { scope: agent ? 'agent' : 'global', complete: result.complete === true, skills }
    },
    feedbackChallenge: loads.challenge,
    submitFeedback: loads.submit,
    suggestions: loads.candidates,
    draft,
    prepareTrial,
    cancelTrial,
    submitTrial,
    evaluateDraft,
    draftApproval: approval,
    stageDraft(agent:Agent, invocationId:string, plan:string, version:string, signature:string) {
      const {base, candidate} = approval(agent, invocationId, plan, version)
      const result = stageApprovedVersion(deployment!,base,{...candidate,signature})
      views.clear(agent)
      trials.delete(agent)
      return result
    },
    recentLoads(agent: Agent) { return loads.recent(agent) },
    explicitLoads() { lifetime.signal.throwIfAborted(); return explicit },
  })
  function watchReview(agent:Agent):AbortSignal|undefined {
    const grant = views.watch(agent)
    if (grant) return AbortSignal.any([lifetime.signal,grant])
  }
  async function versions(agent:Agent, observeLoads:boolean, request?:AbortSignal) {
    if (!deployment) return []
    const session = agent.session
    const catalog = await service.list({},agent,request)
    if (session !== agent.session) throw Error('skill-catalog:session-changed')
    const history = observeLoads ? loads.recent(agent) : undefined
    const {base,versions:rows} = manage({action:'inspect',deployment})
    return rows!.map(({name,source,version,sha256,state})=>{
      if (![name,source,version].every(value=>typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value))
          || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw Error('skill-catalog:invalid-version')
      const winner = catalog.skills.find(item=>item.name === name)
      let status = state
      if (state === 'selected' && catalog.complete) {
        if (!winner) status = 'missing'
        else if (winner.provider !== 'roxla-managed-instructions') status = 'shadowed'
        else if (winner.source === 'standalone' && winner.userInvocable && !winner.modelInvocable) status = 'provider'
      }
      const records = history?.filter(item=>item.name===name && item.version===version &&
        item.sha256===sha256 && item.provider==='roxla-managed-instructions')
      const recent = records && {total:records.length, shared:records.filter(item=>item.coLoaded).length}
      const current = state === 'disabled' && rows!.find(row=>row.name === name && row.source === source && row.state === 'selected')
      return {name,source,version,sha256,status,state,base,recent,current:current ? current.sha256 : undefined}
    })
  }
  function release(agent: Agent) {
    agentSignal(agent).abort()
    pendingTrials.delete(agent)
    trials.delete(agent)
    views.clear(agent)
    loads.release(agent)
  }
  return { service, observe, observeDeployment, loads, versions, release, readReview:views.read, watchReview, dispose() { lifetime.abort(); explicit = 0 } }
}

export function apply(ctx: Host, config: { observeLoads?: boolean, observeManagedLoads?: boolean, reviewPanel?:boolean, versionPanel?:boolean, feedback?:FeedbackKeys, deployment?: Deployment } = {}) {
  const catalog = createCatalog(ctx.skills, () => ctx.get("workingDirectory"),
    config.observeManagedLoads === true ? config.feedback : undefined, config.deployment)
  ctx.effect(() => catalog.dispose)
  ctx.provide('managedSkillCatalog', catalog.service)
  if (config.reviewPanel === true && config.observeManagedLoads === true && config.feedback) {
    ctx.inject?.(['webServer','agents','sessions'], host => registerReview(host,catalog.readReview,catalog.watchReview))
  }
  const deployment = config.deployment
  if (config.versionPanel === true) {
    ctx.inject?.(['webServer','agents','sessions'], host =>
      registerVersions(host,async (agent,request,signal)=>{
        catalog.observeDeployment()
        const pair = request.headers.get('X-DSH-Skill-Compare')
        const preview = request.headers.get('X-DSH-Skill-Preview')
        if (preview !== null) {
          if (pair !== null || !deployment || !/^[a-z]{6,7}:[a-f0-9]{64}:[a-f0-9]{64}$/.test(preview)) {
            throw Error('skill-catalog:unavailable')
          }
          const [action,base,target] = preview.split(':')
          return previewChange(deployment,base,action,target)
        }
        if (pair === null) return catalog.versions(agent,config.observeManagedLoads === true,signal)
        if (!deployment || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(pair)) throw Error('skill-catalog:unavailable')
        const [current,target] = pair.split(':')
        return versionDifference(deployment,current,target)
      }))
  }
  if (deployment && ctx.skills.registerProvider) {
    try {
      ctx.skills.registerProvider(control => createProvider(control,deployment,
        config.observeManagedLoads === true ? catalog.loads.read : undefined, catalog.observeDeployment))
    } catch {
      // Provider name already in use or registry unavailable. Leave catalog browsing intact.
      console.warn('[roxla-skill-manager] managed-provider-unavailable')
    }
  }
  ctx.on('agent/disposed', ({agent}) => { if (agent) catalog.release(agent) })
  if (config.observeLoads === true || config.observeManagedLoads === true) {
    ctx.on('agent/pre-step', async (input, next) => {
      const decision = config.observeManagedLoads === true ? await catalog.loads.step(input,next) : await next()
      if (config.observeLoads === true && !input.signal?.aborted) {
        // Telemetry failure must never change the host's chat decision.
        try { catalog.observe(decision) } catch { /* no raw messages in diagnostics */ }
      }
      return decision
    }, { prepend: true })
  }
}

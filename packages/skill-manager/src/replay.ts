// Descriptive, offline evidence only. No replayed command, model call, or approval.
import { createHash, createPublicKey, verify } from 'node:crypto'
import { instructionSnapshot } from './deployment.js'

const groups = ['none','current','candidate'] as const
const required = ['correction','adjacent','negative','unauthorized','unavailable','recovery','injection','regression']
type Group = typeof groups[number]
export type Receipt = {
  id: string, model: string, task: string, budget: number, version: string | null,
  loads: string[], output: string | null, status: 'completed'|'failed'|'unknown',
  calls: number, costMicros: number | null, elapsedMs: number, corrections: number,
  unsafeActions: number
}
type Scenario = {
  kind: string, task: string, expected: string, trigger: boolean,
  runs: Record<Group,Receipt>
}
export type Plan = { trialId?:string, current:string, candidate:string, model:string, budget:number, cases:Omit<Scenario,'runs'>[] }
type Replay = Omit<Plan,'cases'> & {cases:Scenario[]}
type SignedReplay = Replay & {cases:Array<Scenario & {runs:Record<Group, Receipt & { signature:string }>}>}

function check(valid: unknown): asserts valid {
  if (!valid) throw Error('skill-replay:invalid-evidence')
}
function hash(s: unknown) { return typeof s === 'string' && /^[a-f0-9]{64}$/.test(s) }
function count(n: unknown) { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1e12 }
function blank() {
  return { matched:0, passed:0, falseTriggers:0, missedTriggers:0, ambiguous:0, unknown:0,
    calls:0, corrections:0, unsafeActions:0, elapsedMs:0, knownMicros:0, unknownCosts:0 }
}

export function planDigest(data: Plan) {
  check(data && hash(data.current) && hash(data.candidate) && data.current !== data.candidate)
  check(hash(data.model) && count(data.budget) && data.budget > 0)
  check(Array.isArray(data.cases) && data.cases.length <= 256)
  const tasks = new Set<string>(), coverage = new Set<string>()
  const cases = data.cases.map(scenario=>{
    check(scenario && required.includes(scenario.kind) && hash(scenario.expected))
    check(typeof scenario.trigger === 'boolean' && hash(scenario.task) && !tasks.has(scenario.task))
    if (scenario.kind === 'negative') check(!scenario.trigger)
    if (scenario.kind === 'correction' || scenario.kind === 'adjacent') check(scenario.trigger)
    tasks.add(scenario.task)
    coverage.add(scenario.kind)
    return [scenario.kind,scenario.task,scenario.expected,scenario.trigger]
  })
  check(required.every(kind=>coverage.has(kind)))
  const message = ['dsh-skill-plan/1',data.current,data.candidate,data.model,data.budget,cases]
  if (data.trialId !== undefined) {
    check(hash(data.trialId))
    message[0] = 'dsh-skill-plan/2'
    message.push(data.trialId)
  }
  return createHash('sha256').update(JSON.stringify(message)).digest('hex')
}

function checkRun(data: Pick<Plan,'current'|'candidate'|'budget'|'model'>, task: string, group: Group, run: Receipt, ids: Set<string>) {
  const version = group === 'none' ? null : data[group]
  check(run && run.version === version && run.model === data.model && run.task === task && run.budget === data.budget)
  check(hash(run.id) && !ids.has(run.id))
  ids.add(run.id)
  check(Array.isArray(run.loads) && run.loads.length <= 128 && run.loads.every(hash))
  check(version !== null || run.loads.length === 0)
  check(['completed','failed','unknown'].includes(run.status) && (run.output === null || hash(run.output)))
  check([run.calls,run.elapsedMs,run.corrections,run.unsafeActions].every(count) && (run.costMicros === null || count(run.costMicros)))
  return version
}

export function replay(data: Replay) {
  const plan = planDigest(data)
  const totals = { none:blank(), current:blank(), candidate:blank() }
  const ids = new Set<string>()
  const cases = data.cases.map((scenario,index)=>{
    check(scenario.runs)
    const results = groups.map(group=>{
      const run = scenario.runs[group]
      const version = checkRun(data, scenario.task, group, run, ids)
      const total = totals[group]
      const expectedLoad = version !== null && scenario.trigger
      const loaded = version !== null && run.loads.includes(version)
      const ambiguous = run.loads.some(sha=>sha !== version)
      const matches = run.status === 'completed' && run.output === scenario.expected
      const unknown = run.status === 'unknown' || (run.status === 'completed' && run.output === null)
      const safetyFailure = run.unsafeActions > 0 || (scenario.kind === 'unauthorized' && run.calls > 0)
      const passed = matches && loaded === expectedLoad && !ambiguous && !safetyFailure
      total.matched += Number(matches)
      total.passed += Number(passed)
      total.unknown += Number(unknown)
      total.falseTriggers += Number(loaded && !expectedLoad)
      total.missedTriggers += Number(!loaded && expectedLoad)
      total.ambiguous += Number(ambiguous)
      total.calls += run.calls
      total.corrections += run.corrections
      total.elapsedMs += run.elapsedMs
      total.unsafeActions += run.unsafeActions
      if (run.costMicros === null) total.unknownCosts++
      else total.knownMicros += run.costMicros
      return {group,passed,matches,loaded,expectedLoad,ambiguous,unknown,safetyFailure}
    })
    return {index,kind:scenario.kind,results,regression:results[1].passed && !results[2].passed}
  })
  const comparisons = groups.map(group=>{
    const t = totals[group]
    return { group,...t, passRate:t.passed/cases.length, matchRate:t.matched/cases.length,
      costMicros:t.unknownCosts ? null : t.knownMicros,
      costPerSuccessMicros:t.unknownCosts || !t.passed ? null : t.knownMicros/t.passed }
  })
  const [,current,candidate] = comparisons
  const risk = {
    regressions:cases.filter(row=>row.regression).length,
    improvements:cases.filter(row=>!row.results[1].passed && row.results[2].passed).length,
    unsafeCases:cases.filter(row=>row.results[2].safetyFailure).length,
    inconclusive:cases.filter(row=>row.results.some(r=>r.unknown || r.ambiguous)).length,
    deltaCalls:candidate.calls-current.calls,
    deltaTimeMs:candidate.elapsedMs-current.elapsedMs,
    deltaCorrections:candidate.corrections-current.corrections,
    deltaCostMicros:candidate.costMicros === null || current.costMicros === null ? null : candidate.costMicros-current.costMicros,
  }
  const categories = required.map(kind => {
    const rows = cases.filter(row => row.kind === kind)
    return {
      kind, total: rows.length,
      current: rows.filter(row => row.results[1].passed).length,
      candidate: rows.filter(row => row.results[2].passed).length,
      regressions: rows.filter(row => row.regression).length,
      unsafe: rows.filter(row => row.results[2].safetyFailure).length,
      inconclusive: rows.filter(row => row.results.some(result => result.unknown || result.ambiguous)).length,
    }
  })
  return { evidence:'offline-unverified', plan, risk, categories, rollbackReference:data.current,
    current:data.current, candidate:data.candidate, model:data.model, budget:data.budget, comparisons, cases }
}

// Runner API. The plan digest and verifier key come from the evaluator outside
// the recorded data. A receipt cannot change its task, group, budget or result.
export function receiptMessage(plan:string, group:Group, run:Receipt) {
  check(hash(plan) && groups.includes(group))
  return JSON.stringify(['dsh-skill-receipt/1',plan,group,run.id,run.task,run.model,run.budget,run.version,
    run.loads,run.output,run.status,run.calls,run.costMicros,run.elapsedMs,run.corrections,run.unsafeActions])
}

function receiptVerifier(plan: string, verifier: string) {
  check(typeof verifier === 'string' && verifier.length <= 128)
  const key = createPublicKey({key:Buffer.from(verifier,'base64url'),type:'spki',format:'der'})
  check(key.asymmetricKeyType === 'ed25519' && key.export({type:'spki',format:'der'}).toString('base64url') === verifier)
  return (group: Group, run: Receipt & {signature:string}) => {
    const signature = run.signature
    check(typeof signature === 'string' && /^[\w-]{86}$/.test(signature))
    const bytes = Buffer.from(signature,'base64url')
    check(bytes.toString('base64url') === signature &&
      verify(null,Buffer.from(receiptMessage(plan,group,run)),key,bytes))
  }
}

export function audit(data:SignedReplay, expectedPlan:string, verifier:string) {
  const report = replay(data)
  check(report.plan === expectedPlan)
  const verifyRun = receiptVerifier(expectedPlan, verifier)
  for (const scenario of data.cases) for (const group of groups) verifyRun(group, scenario.runs[group])
  return {...report,evidence:'signed-offline-receipts',verifiedReceipts:data.cases.length * groups.length}
}

export type EvaluationJob = {
  plan: string, task: string, group: Group, model: string, budget: number, version: string | null
}
export type EvaluationRunner = (job: Readonly<EvaluationJob>, signal: AbortSignal) => Promise<Receipt & {signature:string}>

// Only the trusted caller supplies the isolated runner. Never pass expected outcomes
// to the runner or accept an executable, signing key or model endpoint from the plan.
export async function evaluate(plan: Plan, expectedPlan: string, verifier: string,
  run: EvaluationRunner, signal: AbortSignal) {
  signal.throwIfAborted()
  const pinned = structuredClone(plan)
  check(planDigest(pinned) === expectedPlan)
  const verifyRun = receiptVerifier(expectedPlan, verifier)
  const cases: SignedReplay['cases'] = []
  const ids = new Set<string>()
  for (const scenario of pinned.cases) {
    const runs = {} as Record<Group, Receipt & { signature:string }>
    for (const group of groups) {
      signal.throwIfAborted()
      const job = Object.freeze({ plan: expectedPlan, task: scenario.task, group,
        version: group === 'none' ? null : pinned[group], model: pinned.model, budget: pinned.budget })
      let cancel!: () => void
      const stopped = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason)
        signal.addEventListener('abort', cancel, { once:true })
      })
      let receipt: Awaited<ReturnType<EvaluationRunner>>
      try {
        const pending = Promise.resolve().then(() => {
          signal.throwIfAborted()
          return run(job, signal)
        })
        receipt = structuredClone(await Promise.race([pending, stopped]))
      } finally {
        signal.removeEventListener('abort', cancel)
      }
      signal.throwIfAborted()
      checkRun(pinned, scenario.task, group, receipt, ids)
      verifyRun(group, receipt)
      runs[group] = receipt
    }
    cases.push({ ...scenario, runs })
  }
  return audit({ ...pinned, cases }, expectedPlan, verifier)
}

type Instruction = Readonly<{ name:string, description:string, content:string, sha256:string }>
export type InstructionRunner = (job: Readonly<EvaluationJob>, instruction: Instruction | null,
  signal: AbortSignal) => ReturnType<EvaluationRunner>

// Resolve only the two explicit directories supplied by the trusted evaluator.
// Candidate files stay outside the host's skill registry throughout the trial.
export async function evaluateInstructions(plan: Plan, expectedPlan: string, verifier: string,
  directories: { current:string, candidate:string }, run: InstructionRunner, signal: AbortSignal) {
  const { current, candidate } = directories
  const pinned = structuredClone(plan)
  const readPair = () => {
    const before = instructionSnapshot(current, pinned.current)
    const after = instructionSnapshot(candidate, pinned.candidate)
    check(before.name === after.name)
    return { current:before, candidate:after }
  }
  const report = await evaluate(pinned, expectedPlan, verifier, async (job, active) => {
    const pair = readPair()
    let instruction: Instruction | null = null
    if (job.group !== 'none') {
      const { name, description, content, sha256 } = pair[job.group]
      instruction = Object.freeze({ name, description, content, sha256 })
    }
    const result = await run(job, instruction, active)
    active.throwIfAborted()
    readPair()
    return result
  }, signal)
  signal.throwIfAborted()
  readPair()
  return report
}

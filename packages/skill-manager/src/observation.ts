import { createFeedback, type FeedbackKeys, type Feedback } from './feedback.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'

type Agent = {session:object}
type Message = {
  id?: string, source?: {kind?: string, form?: string, name?: string},
  content?: Array<{type?:string, text?:string}>
}
export type Input = { agent?: {session:object}, messages?: Message[], signal?: AbortSignal }
export type Step = {kind:string, messages?:Message[]}
export type Load = {invocationId:string, name:string, provider:string, version:string, sha256:string,
  coLoaded:boolean, stage:'injected', contribution:'unknown'}
type Read = Pick<Load,'name'|'provider'|'version'|'sha256'> & {rendered:string}
type Window = { closed:boolean, reads:Map<string,Read|null> }
const hash = (text:string) => createHash('sha256').update(text).digest('hex')

// The host only attributes the explicit injection by name. Join it to a read
// inside this call chain and the exact DSH 0.3 rendered text, never a later lookup.
export function createLoadObserver(lifetime:AbortSignal, keys?: FeedbackKeys, changed?:(agent:Agent)=>void,
  checkSession?:(agent:Agent)=>void) {
  const feedback = createFeedback(keys)
  const context = new AsyncLocalStorage<Window>()
  let sessions = new WeakMap<object,WeakMap<object,Load[]>>()
  const seen = new WeakSet<Message>()
  const disposed = new WeakSet<Agent>()
  const listeners = new WeakMap<Agent, () => void>()
  lifetime.addEventListener('abort',()=>{
    sessions = new WeakMap()
    context.disable()
  },{once:true})
  function read(item: {name:string, provider:string, content:string, metadata:{sha256:string,version:string}}) {
    const current = context.getStore()
    if (!current || current.closed || lifetime.aborted) return
    const {name,provider,content,metadata:{sha256,version}} = item
    const rendered = hash([
      '<skill_content name="' + name + '">','<skill_resources>',
      'Resources for this skill are managed by provider "' + provider + '".',
      'Load referenced resources only as needed.', '</skill_resources>','',
      '<skill_instructions>',content,'</skill_instructions>','</skill_content>'
    ].join('\n'))
    const prior = current.reads.get(name)
    if (prior === null || (prior && (prior.provider !== provider || prior.rendered !== rendered ||
        prior.sha256 !== sha256 || prior.version !== version))) {
      current.reads.set(name,null)
    } else current.reads.set(name,{name,provider,version,sha256,rendered})
  }
  async function step(input: Input, next:()=>Promise<Step>) {
    const agent = input.agent
    const session = agent?.session
    if (!agent || !session || disposed.has(agent) || lifetime.aborted || input.signal?.aborted) return next()
    const before = new Set<unknown>()
    try {
      checkSession?.(agent)
      for (const m of input.messages ?? []) {
        before.add(m)
        if (m.id) before.add(m.id)
      }
    } catch { return next() }
    const current: Window = {closed:false, reads:new Map()}
    let decision:Step
    try { decision = await context.run(current,next) }
    finally { current.closed = true }
    try {
      checkSession?.(agent)
      if (lifetime.aborted || disposed.has(agent) || input.signal?.aborted || agent.session !== session ||
          decision.kind === 'reject' || !current.reads.size) return decision
      const injected = (decision.messages ?? []).filter(m=>m.source?.kind === 'skill-invocation' &&
        m.source.form === 'instructions' && !before.has(m) && !(m.id && before.has(m.id)))
      for (const m of injected) {
        if (seen.has(m) || !m.source?.name) continue
        seen.add(m)
        const match = current.reads.get(m.source.name)
        if (!match || m.content?.length !== 1 || m.content[0].type !== 'text') continue
        const text = m.content[0].text
        if (!text || text.length > 67000 || hash(text) !== match.rendered) continue
        const byAgent = sessions.get(session) ?? new WeakMap<object,Load[]>()
        const history = byAgent.get(agent) ?? []
        history.push({invocationId:randomUUID(), name:match.name, provider:match.provider,
          version:match.version,sha256:match.sha256,coLoaded:injected.length > 1,stage:'injected',contribution:'unknown'})
        if (history.length > 32) history.shift()
        byAgent.set(agent,history)
        sessions.set(session,byAgent)
        changed?.(agent)
        listeners.get(agent)?.()
      }
    } catch { /* diagnostics must not affect the chat decision */ }
    return decision
  }
  function history(agent:Agent): Load[] {
    lifetime.throwIfAborted()
    if (disposed.has(agent)) return []
    checkSession?.(agent)
    return sessions.get(agent.session)?.get(agent) ?? []
  }
  function release(agent: Agent) {
    if (disposed.has(agent) || lifetime.aborted) return
    disposed.add(agent)
    try { sessions.get(agent.session)?.delete(agent) } catch { /* detached session */ }
    listeners.get(agent)?.()
    listeners.delete(agent)
  }
  return { read,step,release,recent:(agent:Agent)=>structuredClone(history(agent)),
    challenge:(agent:Agent,input:Feedback)=>feedback.challenge(history(agent),input),
    submit(agent:Agent,input:Feedback,signature:string) {
      feedback.submit(history(agent),input,signature)
      changed?.(agent)
      listeners.get(agent)?.()
    },
    evaluating: (agent:Agent) => listeners.has(agent),
    watch(agent:Agent, listener:()=>void) {
      if (listeners.has(agent)) throw Error('skill-evaluation:busy')
      listeners.set(agent,listener)
      return () => listeners.delete(agent)
    },
    candidates:(agent:Agent)=>feedback.candidates(history(agent)) }

}

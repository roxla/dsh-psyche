import { createPublicKey, verify } from 'node:crypto'
import type { Load } from './observation.js'

export type FeedbackKeys = { reviewer:string, verifier:string }
const aspects = ['trigger','precondition','order','recovery','acceptance'] as const
type SourceWithdrawal = { invocationId:string, kind:'withdraw-source', field:'task'|'receipt', digest:string }
type RecordNote = {
  invocationId:string, kind:'correction'|'verified'|'recovered',
  aspect:typeof aspects[number], step:string, task:string, receipt:string
} | {invocationId:string,kind:'withdraw'}
export type Feedback = RecordNote | SourceWithdrawal

function check(value:unknown): asserts value {
  if (!value) throw Error('skill-feedback:unavailable')
}

function decode(key:string) {
  check(typeof key === 'string' && key.length <= 128)
  const parsed = createPublicKey({key:Buffer.from(key,'base64url'),format:'der',type:'spki'})
  check(parsed.asymmetricKeyType === 'ed25519' && parsed.export({format:'der',type:'spki'}).toString('base64url') === key)
  return parsed
}

// This optional, in-memory record is evidence for review only. Neither signer
// can use this format to approve a deployment or change an instruction.
export function createFeedback(keys?:FeedbackKeys) {
  const records = new WeakMap<Load,RecordNote>()
  // The observer owns a stable history array per Agent/session. Deny late
  // submissions even when the original invocation has left the 32-row window.
  const withdrawn = new WeakMap<Load[], Set<string>>()
  const sourceLimit = 256
  // The recent list drops old invocations. Retain only their task and receipt digests
  // for the lifetime of this history, declining new votes if the bounded set fills.
  const outcomes = new WeakMap<Load[], Set<string>>()
  const duplicates = new WeakSet<Load>()
  let signers: {reviewer:ReturnType<typeof decode>,verifier:ReturnType<typeof decode>} | undefined
  try {
    if (keys && keys.reviewer !== keys.verifier) signers = {reviewer:decode(keys.reviewer),verifier:decode(keys.verifier)}
  } catch { /* malformed configuration disables intake, never chat */ }

  function prepare(history:Load[], input:Feedback) {
    check(signers)
    const {invocationId,kind} = input
    const load = history.find(item=>item.invocationId === invocationId)
    check(load)
    const head = ['dsh-managed-feedback/1',invocationId,load.provider,load.name,load.version,load.sha256,kind]
    if (kind === 'withdraw-source') {
      const {field, digest} = input
      check((field === 'task' || field === 'receipt') && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
      return {load,key:signers.reviewer,body:JSON.stringify([...head,field,digest]),
        note:{invocationId,kind,field,digest} as SourceWithdrawal}
    }
    const previous = records.get(load)
    check(!previous || (kind === 'withdraw' && previous.kind !== 'withdraw'))
    if (kind === 'withdraw') return {load,key:signers.reviewer,body:JSON.stringify(head),note:{invocationId,kind} as RecordNote}
    check(kind === 'correction' || (!load.coLoaded && (kind === 'verified' || kind === 'recovered')))
    const {aspect,step,task,receipt} = input
    check(aspects.includes(aspect) && [step,task,receipt].every(s=>typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)))
    const removed = withdrawn.get(history)
    check(!removed || (removed.size < sourceLimit && !removed.has('task/' + task) && !removed.has('receipt/' + receipt)))
    return {load,key:kind === 'correction' ? signers.reviewer : signers.verifier,
      body:JSON.stringify([...head,aspect,step,task,receipt]),note:{invocationId,kind,aspect,step,task,receipt}}
  }

  function submit(history:Load[], input:Feedback, signature:string) {
    const {load,key,body,note} = prepare(history,input)
    check(typeof signature === 'string' && /^[\w-]{86}$/.test(signature) &&
      verify(null,Buffer.from(body),key,Buffer.from(signature,'base64url')))
    if (note.kind === 'withdraw-source') {
      const removed = withdrawn.get(history) ?? new Set<string>()
      if (removed.size < sourceLimit) removed.add(note.field + '/' + note.digest)
      withdrawn.set(history, removed)
      // At capacity retire the session's feedback instead of forgetting a denial.
      for (const item of history) {
        const entry = records.get(item)
        if (!entry || entry.kind === 'withdraw') continue
        if (removed.size === sourceLimit || entry[note.field] === note.digest) {
          records.set(item, {invocationId:item.invocationId,kind:'withdraw'})
        }
      }
      return
    }
    if (note.kind === 'verified' || note.kind === 'recovered') {
      const { task, receipt } = note
      const seen = outcomes.get(history) ?? new Set<string>()
      check(seen.size <= sourceLimit * 2 - 2)
      const taskKey = 'task/' + task
      const receiptKey = 'receipt/' + receipt
      if (seen.has(taskKey) || seen.has(receiptKey)) duplicates.add(load)
      seen.add(taskKey)
      seen.add(receiptKey)
      outcomes.set(history, seen)
    }
    records.set(load,note)
  }

  function candidates(history:Load[]) {
    const groups = new Map<string,{name:string,sha256:string,version:string,step:string,
      aspect:typeof aspects[number],corrections:number,verified:number,recovered:number,invocations:string[]}>()
    for (const load of history) {
      const note = records.get(load)
      if (!note || note.kind === 'withdraw' || duplicates.has(load)) continue
      const {aspect,step,kind} = note
      const {name,version,sha256,invocationId} = load
      const key = JSON.stringify([load.provider, name, version, sha256, aspect, step])
      const group = groups.get(key) ?? {name,sha256,version,aspect,step,corrections:0,verified:0,recovered:0,invocations:[]}
      if (kind === 'correction') group.corrections++
      else group[kind]++
      group.invocations.push(invocationId)
      groups.set(key,group)
    }
    return [...groups.values()].filter(g=>g.corrections || g.verified + g.recovered >= 3)
      .map(g=>({...g,state:'review-only' as const}))
  }
  return {challenge:(history:Load[],input:Feedback)=>prepare(history,input).body,submit,candidates}
}

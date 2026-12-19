import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createFeedback } from '../packages/skill-manager/dist/feedback.js'

const a = generateKeyPairSync('ed25519')
const b = generateKeyPairSync('ed25519')
const pub = pair=>pair.publicKey.export({format:'der',type:'spki'}).toString('base64url')
const keys = {reviewer:pub(a),verifier:pub(b)}
const feedback = createFeedback(keys)
const hash = s=>createHash('sha256').update(s).digest('hex')
const rows = Array.from({length:12},(_,i)=>({
  name:'managed-demo',provider:'local',version:'v1',sha256:hash('content'),coLoaded:i===5,invocationId:'id-'+i
}))
const note = (i,patch={})=>({invocationId:rows[i].invocationId,kind:'verified',
  task:hash('task'+i),receipt:hash('receipt'+i),step:hash('step'),aspect:'order',...patch})
const signed = (input,key=b)=>sign(null,Buffer.from(feedback.challenge(rows,input)),key.privateKey).toString('base64url')
const submit = (input,key)=>feedback.submit(rows,input,signed(input,key))
for(const config of [undefined,{reviewer:'invalid',verifier:pub(b)},{reviewer:pub(a),verifier:pub(a)}]){
  assert.throws(()=>createFeedback(config).challenge(rows,note(0)),/unavailable/)
}
assert.throws(()=>submit(note(0),a),/unavailable/)
assert.throws(()=>feedback.submit(rows,note(0,{aspect:'order'}),signed(note(1))),/unavailable/)
assert.throws(()=>feedback.submit(rows.slice(1),note(0),signed(note(0))),/unavailable/)
assert.throws(()=>feedback.submit(rows,note(0,{task:hash('other')}),signed(note(0))),/unavailable/)
assert.throws(()=>signed(note(0,{task:'PRIVATE'})),/unavailable/)
assert.throws(()=>signed(note(5)),/unavailable/)
submit(note(0))
assert.throws(()=>submit(note(0)),/unavailable/)
submit(note(1,{task:note(0).task}))
submit(note(2,{receipt:note(1).receipt}))
submit(note(3))
assert.deepEqual(feedback.candidates(rows),[])
submit(note(4,{kind:'recovered'}))
const [proposal] = feedback.candidates(rows)
const separate = createFeedback(keys)
const mixed = rows.slice(0, 3).map((row, index) => ({ ...row, provider: index ? 'local' : 'other' }))
for (const [index] of mixed.entries()) {
  const data = note(index)
  const signature = sign(null, Buffer.from(separate.challenge(mixed, data)), b.privateKey).toString('base64url')
  separate.submit(mixed, data, signature)
}
assert.deepEqual(separate.candidates(mixed), [])
assert.deepEqual([proposal.verified,proposal.recovered,proposal.state],[2,1,'review-only'])
assert.equal(JSON.stringify(proposal).includes(note(0).task),false)
assert.deepEqual(feedback.candidates(rows.slice(3)),[])
const withdraw = i=>({invocationId:rows[i].invocationId,kind:'withdraw'})
assert.throws(()=>submit(withdraw(4)),/unavailable/)
submit(withdraw(4),a)
assert.deepEqual(feedback.candidates(rows),[])
assert.throws(()=>submit(note(4)),/unavailable/)
const correction = note(5,{kind:'correction',aspect:'trigger'})
assert.throws(()=>submit(correction),/unavailable/)
submit(correction,a)
assert.equal(feedback.candidates(rows)[0].corrections,1)
assert.deepEqual(feedback.candidates(rows.map(r=>({...r}))),[])
submit(withdraw(5),a)
assert.deepEqual(feedback.candidates(rows),[])
rows[6].version='v2'
submit(note(6))
submit(note(7,{step:hash('unrelated')}))
assert.deepEqual(feedback.candidates(rows),[])
// A retry must never acquire a vote after its original disappears.
const repeated = createFeedback(keys)
function record(input, signer = b) {
  const body = repeated.challenge(rows, input)
  repeated.submit(rows, input, sign(null, Buffer.from(body), signer.privateKey).toString('base64url'))
}
record(note(0))
record(note(1, { task: note(0).task }))
record(note(2, { receipt: note(1).receipt }))
record(note(3))
record(note(4))
assert.deepEqual(repeated.candidates(rows)[0].invocations, ['id-0', 'id-3', 'id-4'])
assert.deepEqual(repeated.candidates(rows.slice(1)), [])
record(withdraw(0), a)
assert.deepEqual(repeated.candidates(rows), [])
record(note(7, { receipt: note(0).receipt }))
assert.deepEqual(repeated.candidates(rows), [])
record(note(8))
assert.deepEqual(repeated.candidates(rows)[0].invocations, ['id-3', 'id-4', 'id-8'])

const rotating = createFeedback(keys)
const windowRows = []
function rotate(index, patch) {
  const row = { ...rows[0], invocationId: 'window-' + index }
  windowRows.push(row)
  if (windowRows.length > 32) windowRows.shift()
  const input = note(0, {invocationId: row.invocationId, task: hash('case-' + index), receipt: hash('proof-' + index), ...patch})
  const signature = sign(null, Buffer.from(rotating.challenge(windowRows, input)), b.privateKey).toString('base64url')
  rotating.submit(windowRows, input, signature)
}
for (let i = 0; i < 32; i++) rotate(i, { step: hash('prior-' + i) })
rotate(32, {task: hash('case-0')})
rotate(33, {receipt: hash('proof-1')})
rotate(34)
assert.deepEqual(rotating.candidates(windowRows), [])
rotate(35)
rotate(36)
assert.deepEqual(rotating.candidates(windowRows)[0].invocations, ['window-34','window-35','window-36'])

for (let i = 37; i < 256; i++) rotate(i, {step: hash('next-' + i)})
// Two duplicates used only one new digest each, leaving space for one more pair.
rotate(256)
assert.throws(() => rotate(257), /unavailable/)

const removal = { invocationId: rows[0].invocationId, kind: 'withdraw-source', field: 'task', digest: note(3).task }
const late = note(9, { task: note(3).task, kind: 'correction' })
const lateSignature = sign(null, Buffer.from(repeated.challenge(rows, late)), a.privateKey).toString('base64url')
record(note(10, { kind: 'correction', task: removal.digest, aspect: 'acceptance' }), a)
assert.equal(repeated.candidates(rows).length, 2)
assert.throws(() => record(removal, b), /unavailable/)
assert.throws(() => record({ ...removal, digest: 'private' }, a), /unavailable/)
const proof = sign(null, Buffer.from(repeated.challenge(rows, removal)), a.privateKey).toString('base64url')
assert.throws(() => repeated.submit(rows, { ...removal, field: 'receipt' }, proof), /unavailable/)
repeated.submit(rows, removal, proof)
repeated.submit(rows, removal, proof)
assert.deepEqual(repeated.candidates(rows), [])
assert.throws(() => repeated.submit(rows, late, lateSignature), /unavailable/)
const otherSession = rows.map((row, i) => ({ ...row, invocationId: 'other-' + i }))
assert.throws(() => repeated.submit(otherSession, removal, proof), /unavailable/)
assert.ok(repeated.challenge(otherSession, { ...late, invocationId: 'other-9' }))
record(note(11, { kind: 'correction' }), a)
assert.equal(repeated.candidates(rows)[0].corrections, 1)
record({ ...removal, field: 'receipt', digest: note(11).receipt }, a)
assert.deepEqual(repeated.candidates(rows), [])
for (let i = 0; i < 254; i++) record({ ...removal, digest: hash('removed-' + i) }, a)
assert.throws(() => record(note(9)), /unavailable/)
assert.deepEqual(repeated.candidates(rows), [])

console.log('opt-in signatures, task and receipt independence, version grouping, correction, expiry, withdrawal and replay passed')

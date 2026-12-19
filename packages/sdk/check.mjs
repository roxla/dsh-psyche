import assert from 'node:assert/strict'
import { defineParticipant, PSYCHE_PROTOCOLS as protocols } from 'dsh-psyche-sdk'
import { participant } from './examples/channel.mjs'
import { participant as skillParticipant } from './examples/skill.mjs'
import { videoParticipant } from './examples/video.mjs'

const owner = new AbortController()
const available = new Map()
const context = { participantId: 'isolated', instanceId: 'run', signal: owner.signal,
  setAvailable(protocol, value) { available.set(protocol.kind, value) } }
const channel = await participant().activate(context)
const request = (protocol, operation, input = null) => ({ taskId: 'check', protocol, operation,
  input, signal: new AbortController().signal })
const skill = await skillParticipant().activate(context)
assert.equal(await skill.invoke(request(protocols.skill, 'run', '梨,苹果,梨')), '梨、苹果')
assert.equal(await skill.invoke(request(protocols.skill, 'run', '乙，甲\n 乙')), '乙、甲')
assert.equal(available.get('Channel'), false)
await channel.invoke(request(protocols.settings, 'write', { key: 'enabled', value: true }))
assert.equal(available.get('Channel'), true)
const status = await channel.invoke(request(protocols.channel, 'status'))
assert.deepEqual(status, { online: true, account: 'local-board', generation: 'run.1' })
const recent = await channel.invoke(request(protocols.channel, 'recent', { ...status, limit: 5 }))
assert.equal(recent.messages[0].text, '公告栏已启用')
await assert.rejects(channel.invoke(request(protocols.channel, 'recent', { ...status, generation: 'old', limit: 5 })), /CHANNEL_CHANGED/)
assert.throws(() => defineParticipant({ channelPreview: true, operations: { channel: ['send'] } }), /INVALID_CHANNEL_PREVIEW/)
await assert.rejects(channel.invoke(request(protocols.channel, 'write')), /UNDECLARED/)
await assert.rejects(channel.invoke(request({ ...protocols.channel, kind: 'Memory' }, 'status')), /UNDECLARED/)
assert.throws(() => defineParticipant({ operations: { media: ['duration', 'duration'] } }), /INVALID_OPERATION/)
const intake = defineParticipant({
  id: 'example.notes', name: 'Notes', version: '1.0.0', entry: 'notes.mjs',
  intakeReview: true, operations: { intake: ['preview-source'] },
  activate: () => ({ intake: { 'preview-source': () => ({ source: 'note', version: '1', text: '本地笔记' }) } }),
})
assert.ok(intake.manifest.permissions.some(item => item.name === 'intake.review' && item.scope === 'personal-source'))
assert.throws(() => defineParticipant({ intakeReview: true, operations: { intake: ['read-public-page'] } }), /INVALID_INTAKE_REVIEW/)
const consumer = { id: 'example.timeline', name: 'Timeline', entry: 'timeline.mjs', version: '1.0.0',
  operations: { state: ['report'] }, requires: [{ domain: 'media', operations: ['video-coverage'] }] }
const dependencies = defineParticipant(consumer).manifest.contributes['x-psyche.dependencies']
assert.deepEqual(dependencies[0].spec.operations, ['video-coverage'])
assert.throws(() => defineParticipant({ ...consumer, requires: [{ domain: 'media', operations: [] }] }), /INVALID_OPERATION/)
assert.throws(() => defineParticipant({ ...consumer, requires: [...consumer.requires, ...consumer.requires] }), /DUPLICATE_DEPENDENCY/)
let finish
const media = await videoParticipant(id => id === 'late' ? new Promise(resolve => { finish = resolve }) : 1200).activate(context)
assert.deepEqual(await media.invoke(request(protocols.media, 'duration', { id: 'clip' })), { durationMs: 1200 })
const late = media.invoke(request(protocols.media, 'duration', { id: 'late' }))
owner.abort()
finish(3100)
await assert.rejects(late, { name: 'AbortError' })
await assert.rejects(channel.invoke(request(protocols.settings, 'read')), { name: 'AbortError' })
console.log('SDK checks passed: settings, channel, media, operation declarations, cancellation and revocation')

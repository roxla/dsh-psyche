import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import * as React from 'react'

const dom = new JSDOM('<main id="target"></main>', { runScripts: 'outside-only', url: 'http://localhost/' })
const { window } = dom
globalThis.window = window
globalThis.document = window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createRoot } = await import('react-dom/client')
window.HTMLMediaElement.prototype.pause = () => {}
window.HTMLMediaElement.prototype.load = () => {}
window.__ModuleLoader__ = { load(spec) { spec.factory(() => React) } }
const requests = []
let turnState = 'completed'
const turnId = 'completed-turn'
const voiceKey = 'voice/current'
window.testPost = (_path, body) => {
  if (body.action === 'persona-view') return Promise.resolve({ available: true, voiceKey,
    turn: { id: turnId, state: turnState, text: '这条回复由本机语音朗读。' } })
  const reply = Promise.withResolvers()
  requests.push({ body, reply })
  if (body.action === 'persona-voice-cancel') reply.resolve({ cancelled: true })
  return reply.promise
}
window.eval(readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8') + `\n
  psycheOwnerKey = {};
  postLocalAdminJson = window.testPost;
  window.PersonaPlaybackFixture = PersonaConversationSection;
  window.refreshOwner = notifyOwnerChange;
`)
const root = createRoot(window.document.querySelector('#target'))
const button = (label) => [...window.document.querySelectorAll('button')].find(item => item.textContent === label)
const click = async (label) => {
  const target = button(label)
  assert.ok(target, label)
  await React.act(async () => { target.click() })
}
const resolve = (entry, count) => entry.reply.resolve({ wave: 'UklGRgAAAABXQVZF', turnId, voiceKey, count, index: entry.body.index })
try {
  await React.act(async () => { root.render(React.createElement(window.PersonaPlaybackFixture)) })
  assert.equal(button('朗读回复'), undefined)
  await React.act(async () => {
    const details = window.document.querySelector('details')
    details.open = true
    details.dispatchEvent(new window.Event('toggle'))
  })
  await click('朗读回复')
  const cancelled = requests.at(-1)
  assert.equal(cancelled.body.turnId, turnId)
  await click('停止朗读')
  assert.equal(requests.at(-1).body.action, 'persona-voice-cancel')
  assert.equal(requests.at(-1).body.requestId, cancelled.body.requestId)
  await React.act(async () => resolve(cancelled, 2))
  assert.equal(window.document.querySelector('audio'), null)

  await click('朗读回复')
  await React.act(async () => resolve(requests.at(-1), 2))
  const initialAudio = window.document.querySelector('audio')
  assert.ok(initialAudio.controls)
  await React.act(async () => initialAudio.dispatchEvent(new window.Event('ended')))
  assert.equal(requests.at(-1).body.index, 1)
  await React.act(async () => resolve(requests.at(-1), 2))
  const secondAudio = window.document.querySelector('audio')
  assert.match(secondAudio.getAttribute('aria-label'), /第 2 段/u)
  assert.equal(initialAudio.hasAttribute('src'), false)
  await React.act(async () => initialAudio.dispatchEvent(new window.Event('error')))
  assert.equal(window.document.querySelector('audio'), secondAudio)
  await React.act(async () => secondAudio.dispatchEvent(new window.Event('error')))
  assert.equal(secondAudio.hasAttribute('src'), false)
  await click('重试此段')
  const retrySegment = requests.at(-1)
  assert.equal(retrySegment.body.index, 1)
  await React.act(async () => resolve(retrySegment, 2))
  await React.act(async () => secondAudio.dispatchEvent(new window.Event('ended')))
  assert.match(window.document.querySelector('audio').getAttribute('aria-label'), /第 2 段/u)

  await React.act(async () => window.dispatchEvent(new window.Event('pagehide')))
  assert.equal(window.document.querySelector('audio'), null)
  await click('朗读回复')
  const pendingPage = requests.at(-1)
  await React.act(async () => window.dispatchEvent(new window.Event('pagehide')))
  assert.equal(requests.at(-1).body.action, 'persona-voice-cancel')
  assert.equal(requests.at(-1).body.requestId, pendingPage.body.requestId)
  await React.act(async () => resolve(pendingPage, 1))
  assert.equal(window.document.querySelector('audio'), null)
  const starts = []
  let closed = 0
  let context
  window.AudioContext = class {
    constructor() { context = this }
    currentTime = 0
    state = 'running'
    async resume() {}
    async decodeAudioData() { return { duration: .11 } }
    createBufferSource() { return { connect() {}, start(time) { starts.push(time) } } }
    async close() { closed++ }
  }
  await click('朗读回复')
  const stream = requests.at(-1)
  assert.equal(stream.body.frame, 0)
  await React.act(async () => stream.reply.resolve({ frame: 0, done: false, wave: 'YWJj', turnId, voiceKey, index: 0, count: 1 }))
  assert.equal(starts.length, 1)
  const tail = requests.at(-1)
  assert.equal(tail.body.frame, 1)
  assert.equal(tail.body.requestId, stream.body.requestId)
  await React.act(async () => window.refreshOwner())
  assert.equal(requests.at(-1).body.action, 'persona-voice-cancel')
  await React.act(async () => tail.reply.resolve({ frame: 1, done: false, wave: 'YWJj', turnId, voiceKey, index: 0, count: 1 }))
  assert.equal(starts.length, 1)
  assert.equal(closed, 1)
  await click('朗读回复')
  const push = async (index, frame, done = false) => {
    const entry = requests.at(-1)
    assert.equal(entry.body.index, index)
    assert.equal(entry.body.frame, frame)
    await React.act(async () => entry.reply.resolve({ frame, done, wave: done ? undefined : 'YWJj',
      turnId, voiceKey, index, count: 2 }))
  }
  await push(0, 0)
  const firstContext = context
  await push(0, 1, true)
  await push(1, 0)
  assert.equal(context, firstContext)
  assert.equal(starts.at(-1), starts.at(-2) + .11)
  context.currentTime = .32
  await push(1, 1)
  assert.match(document.body.textContent, /预排空隙 1 次，共 100 ms/)
  context.currentTime = 1
  await push(1, 2, true)
  assert.ok(button('朗读回复'))
  assert.equal(closed, 2)
  const details = window.document.querySelector('details')
  const toggle = async open => React.act(async () => {
    details.open = open
    details.dispatchEvent(new window.Event('toggle'))
  })
  await toggle(false)
  turnState = 'running'
  await toggle(true)
  await click('边生成边朗读')
  const staleSegment = requests.at(-1)
  await React.act(async () => staleSegment.reply.resolve({ turnId,voiceKey,index:0,count:1,prefix:'d'.repeat(64),
    following:true,frame:0,done:false,wave:'YWJj' }))
  const queuedBeforeChange = starts.length
  await React.act(async () => requests.at(-1).reply.resolve({ turnId,voiceKey,index:0,count:2,prefix:'e'.repeat(64),
    following:true,frame:1,done:false,wave:'YWJj' }))
  assert.equal(starts.length,queuedBeforeChange)
  assert.equal(requests.at(-1).body.action,'persona-voice-cancel')
  assert.equal(requests.at(-1).body.requestId,staleSegment.body.requestId)
  await click('边生成边朗读')
  const live = requests.at(-1)
  assert.equal(live.body.followPrefix, '')
  const prefix = 'a'.repeat(64)
  const beforeLive = starts.length
  await React.act(async () => live.reply.resolve({ turnId, voiceKey, index: 0, count: 1, prefix, following: true,
    frame: 0, done: true, wave: 'YWJj' }))
  assert.equal(starts.length, beforeLive + 1)
  const waiting = requests.at(-1)
  assert.equal(waiting.body.index, 1)
  assert.equal(waiting.body.followPrefix, prefix)
  await React.act(async () => waiting.reply.resolve({ turnId, voiceKey, index: 1, waiting: true }))
  turnState = 'completed'
  await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 380)) })
  const tailRequest = requests.at(-1)
  assert.equal(tailRequest.body.requestId, waiting.body.requestId)
  assert.ok(button('停止朗读'))
  await React.act(async () => tailRequest.reply.resolve({ turnId, voiceKey, index: 1, count: 2, prefix: 'b'.repeat(64),
    following: false, frame: 0, done: false, wave: 'YWJj' }))
  assert.equal(starts.length, beforeLive + 2)
  assert.equal(starts.at(-1), starts.at(-2) + .11)
  context.currentTime = 1
  await React.act(async () => requests.at(-1).reply.resolve({ turnId, voiceKey, index: 1, count: 2, prefix: 'b'.repeat(64),
    following: false, frame: 1, done: true }))
  assert.ok(button('朗读回复'))
  const nativeTimer = window.setTimeout.bind(window)
  const deadlines = new Map()
  window.setTimeout = (callback, delay, ...args) => {
    if (delay === 8000 || delay === 85000) deadlines.set(delay, callback)
    return nativeTimer(callback, delay, ...args)
  }
  const suspended = Promise.withResolvers()
  const resume = window.AudioContext.prototype.resume
  window.AudioContext.prototype.resume = () => suspended.promise
  await click('朗读回复')
  await React.act(async () => deadlines.get(8000)())
  assert.ok(button('重新朗读'))
  assert.equal(requests.at(-1).body.action, 'persona-voice-cancel')
  window.AudioContext.prototype.resume = resume
  await click('重新朗读')
  const stalled = requests.at(-1)
  await React.act(async () => deadlines.get(85000)())
  assert.equal(requests.at(-1).body.requestId, stalled.body.requestId)
  assert.equal(requests.at(-1).body.action, 'persona-voice-cancel')
  await click('重新朗读')
  const retry = requests.at(-1)
  const countBefore = starts.length
  await React.act(async () => {
    suspended.resolve()
    stalled.reply.resolve({ turnId, voiceKey, index: 0, count: 1, frame: 0, done: false, wave: 'YWJj' })
  })
  assert.equal(requests.at(-1), retry)
  assert.equal(starts.length, countBefore)
  assert.ok(button('停止朗读'))
  window.setTimeout = nativeTimer
  await click('停止朗读')
  await click('结束此会话')
  assert.equal(requests.at(-1).body.action, 'persona-reset')
  assert.equal(window.document.querySelector('audio'), null)
  await React.act(async () => requests.at(-1).reply.resolve({ reset: true }))
  console.log('Desktop Persona playback UI PASS: explicit request, cancel, stale output suppression, segment advance and reset')
} finally {
  await React.act(async () => root.unmount())
  window.close()
}

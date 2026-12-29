import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import * as React from 'react'

const { window } = new JSDOM('<main></main>', { runScripts: 'outside-only', url: 'http://localhost/' })
globalThis.window = window
globalThis.document = window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createRoot } = await import('react-dom/client')
window.__ModuleLoader__ = { load(spec) { spec.factory(() => React) } }
const requested = []
const storyboard = []
const late = Promise.withResolvers()
let playbackFrame
const backgroundFrame = Promise.withResolvers()
const delayedDetail = Promise.withResolvers()
let playedSpeech
const delayedSpeech = Promise.withResolvers()
let holdSpeech = true
const revisionSpeech = Promise.withResolvers()
let holdRevision = false
let revisionSent
let holdDetail = true
let batchSignal, stoppedBatch, activeBatch
const channelLate = Promise.withResolvers()
let holdChannel = false
let withdrawn = 0
let channelSignal
let cancelled = false
let durationMs = 24000
const intervals = []
const released = []
const delayedClip = Promise.withResolvers()
const blurredClip = Promise.withResolvers()
const lateAnswer = Promise.withResolvers()
let asks = 0, answerSignal
let previewSignal
let lastPreviewId
let stoppedPreviewId
let savedAudio
let savedFrames
let expiredSpeech = false
let recognizer = 'ready'
let expiredReview = false
window.URL.createObjectURL = () => 'blob:clip-' + intervals.length
window.URL.revokeObjectURL = url => released.push(url)
window.postVideo = async (_path, { action, atMs, playback, operation, account, generation, voiceRevision, digest, confirm, sourceId, batchId, fromMs, toMs, previewId, startMs, transcriptId, transcriptIds, frameRefs, text }, signal) => {
  switch (action) {
    case 'source-withdraw':
      assert.equal(confirm, true)
      assert.equal(digest, 'bound')
      assert.equal(sourceId, 'source-1')
      withdrawn++
      // Fall through to return the updated history.
    case 'source-history': return { items: [{ sourceId: 'source-1', digest: 'bound', component: 'fixture', provider: 'provider',
      version: '2', source: 'note', createdAt: 123, withdrawn }] }
    case 'source-preview': return { preview: { source: 'note', version: '2', text: '本地笔记', risks: ['role_override'], digest: 'bound' } }
    case 'source-import':
      assert.equal(digest, 'bound')
      return { imported: true, sourceId: 'source-1' }
    case 'channel-preview': {
      channelSignal = signal
      if (holdChannel) return channelLate.promise
      const status = { account: 'local', generation: 'a', online: true }
      if (operation === 'status') return { preview: status }
      assert.equal(account, status.account)
      assert.equal(generation, status.generation)
      return { preview: { ...status, messages: [{ id: '1', sender: 'board', text: '<b>本地公告</b>', at: 123 }] } }
    }
    case 'video-local-status': return { available: true, discussion:{ provider:'fixture',model:'local' } }
    case 'voice-recognizers':
      if (recognizer === 'denied') throw new window.Error('ECOSYSTEM_VOICE_UNAVAILABLE')
      return {voiceRevision,recognizers:recognizer === 'empty' ? [] : [{ name:'fixture', culture:'zh-CN' }]}
    case 'video-local-save':
      assert.ok(Array.isArray(frameRefs))
      for (const ref of frameRefs) assert.deepEqual(Object.keys(ref).sort(), ['atMs', 'requestedMs'])
      if (expiredReview) throw new window.Error('ECOSYSTEM_VIDEO_REVIEW_EXPIRED')
      if (expiredSpeech) throw new window.Error('ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE')
      savedFrames = Array.from(frameRefs, frame => frame.requestedMs)
      savedAudio = Array.from(transcriptIds)
      return { imported:true, sourceId:'chosen-audio' }
    case 'video-local-speech-stop':
      stoppedBatch = batchId
      return { stopped:true }
    case 'video-local-transcribe':
      activeBatch = batchId
      batchSignal = signal
      if (recognizer === 'revoked') throw new window.Error('ECOSYSTEM_VOICE_UNAVAILABLE')
      if (playedSpeech) {
        assert.deepEqual([fromMs,toMs],[14020,17020])
        return playedSpeech.promise
      }
      revisionSent = voiceRevision
      if (holdRevision) return revisionSpeech.promise
      if (holdSpeech) return delayedSpeech.promise
      return {transcript:{transcriptId:'audio-1',fromMs:0,toMs:15000,
      text:'旧语音片段',segments:[{startMs:0,durationMs:1000,text:'旧语音片段'}],recognizer:{culture:'zh-CN'}}}
    case 'video-local-correct':
      assert.equal(confirm,true)
      assert.equal(startMs,0)
      assert.equal(transcriptId,text ? 'audio-1':'audio-2')
      return {transcript:{transcriptId:text?'audio-2':'audio-3',fromMs:0,toMs:15000,text:'旧语音片段',
        segments:[{startMs:0,durationMs:1000,text:'旧语音片段',confidence:0.42}],recognizer:{culture:'zh-CN'},
        corrections:text?[{startMs,text}]:undefined}}
    case 'video-local-discuss-stop':
      stoppedBatch = batchId
      return { stopped:true }
    case 'video-local-discuss':
      if (transcriptIds) {
        assert.deepEqual(Array.from(transcriptIds),['audio-3'])
        assert.equal(transcriptId,undefined)
        return {answer:{fromMs:0,toMs:15000,text:'已选片段回答',model:'local',usage:{
          ranges:[{fromMs:0,toMs:1000},{fromMs:2000,toMs:15000}],coveredMs:14000,tokens:12,estimatedMicroCny:null}}}
      }
      activeBatch = batchId
      answerSignal = signal
      asks++
      if (asks > 2) return {answer:{fromMs:0,toMs:15000,text:'新的回答',model:'local',usage:{
        coveredMs:15000,tokens:asks===3?53:null,estimatedMicroCny:asks===3?2500:null,
      }}}
      return lateAnswer.promise
    case 'video-local-pick': return { token: 'chosen' }
    case 'video-local-poll': return { state: 'ready', expiresAt: Date.now() + 60000,
      source: { label: 'fixture.mp4' }, metadata: { durationMs, width: 960, height: 540, videoCodec: 'mpeg4', audioCodec:'aac' } }
    case 'video-local-preview-stop':
      stoppedPreviewId = previewId
      return { stopped: true }
    case 'video-local-preview':
      lastPreviewId = previewId
      intervals.push([fromMs, toMs])
      previewSignal = signal
      if (intervals.length === 3) return delayedClip.promise
      if (intervals.length === 5) return blurredClip.promise
      return { clip: { fromMs: fromMs + 20, untilMs: toMs, video: 'AA==', format: 'video/webm' } }
    case 'video-local-detail':
      activeBatch = batchId
      batchSignal = signal
      if (holdDetail) return delayedDetail.promise
      return { frame: { atMs, image: 'AAA=' } }
    case 'video-local-frame-stop':
      stoppedBatch = batchId
      return { stopped:true }
    case 'video-local-frame':
      activeBatch = batchId
      batchSignal = signal
      if (playback) {
        storyboard.push([atMs,playback.fromMs,playback.untilMs])
        return { frame:{ requestedMs:atMs,atMs:atMs+20,format:'image/jpeg',image:'AA==' } }
      }
      if (playbackFrame) return playbackFrame.promise
      requested.push(atMs)
      if (requested.length === 2) throw new window.Error('ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET')
      if (requested.length === 5) return backgroundFrame.promise
      if (requested.length === 6) return late.promise
      return { frame: { requestedMs: atMs, atMs: atMs + 20, format: 'image/jpeg', image: 'AA==' } }
    case 'video-local-cancel': cancelled = true; return {}
    default: throw new Error(action)
  }
}
window.eval(readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8') +
  '\npostLocalAdminJson = window.postVideo; window.VideoFixture = LocalVideoSection; window.audioSelection = audioReceiptSelection; window.ProviderFixture = ProviderPicker; window.ChannelFixture = ChannelPreviewPanel; window.SourceFixture = ParticipantSourcePanel; window.HistoryFixture = ParticipantSourceHistory;')
const selection = window.audioSelection([[3000, 4500], [0, 2000], [1200, 2500], [3200, 3400], [2000, 6000]]
  .map(([fromMs, toMs], i) => ({ item:{ fromMs, toMs, transcriptId:String(i) }, include:i !== 4 })))
assert.equal(selection.durationMs, 4000)
assert.deepEqual(Array.from(selection.transcriptIds), ['1', '2', '0', '3'])
const root = createRoot(document.querySelector('main'))
const button = label => [...document.querySelectorAll('button')].find(element => element.textContent === label)
const click = async label => {
  assert.ok(button(label), label)
  await React.act(async () => { button(label).click() })
}
try {
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  await React.act(async () => root.render(React.createElement(window.SourceFixture, {
    item: { component: 'fixture', id: 'id', instanceId: 'current', revision: 1 },
  })))
  await click('预览插件来源')
  assert.match(document.body.textContent, /疑似指令/)
  assert.match(document.body.textContent, /本地笔记/)
  await click('保存为个人私有来源')
  assert.match(document.body.textContent, /source-1/)
  assert.doesNotMatch(document.body.textContent, /本地笔记/)
  await React.act(async () => root.render(React.createElement(window.HistoryFixture)))
  await click('已保存的插件来源')
  await click('撤回来源')
  await click('取消')
  assert.equal(withdrawn, 0)
  await click('撤回来源')
  await click('确认撤回')
  assert.equal(withdrawn, 1)
  assert.match(document.body.textContent, /已撤回/)
  await React.act(async () => root.render(React.createElement(window.ChannelFixture, {
    item: { component: 'fixture', id: 'id', instanceId: 'current', revision: 1,
      capabilities: [{ kind: 'Channel', available: true, operations: ['status', 'recent'] }] },
  })))
  await click('读取通道状态')
  await click('预览最近 5 条消息')
  assert.match(document.body.textContent, /<b>本地公告<\/b>/)
  assert.equal(document.querySelector('b'), null)
  holdChannel = true
  await click('读取通道状态')
  await click('关闭预览')
  assert.equal(channelSignal.aborted, true)
  await React.act(async () => channelLate.resolve({ preview: { online: true, account: 'late' } }))
  assert.doesNotMatch(document.body.textContent, /late|本地公告/)
  const media = { apiVersion: 'media.psyche/v1alpha1', kind: 'Media' }
  const provider = (id, operations, dependencyOperations) => ({
    id, instanceId: id, status: 'active', revision: 2, label: id, version: '1', component: id,
    capabilities: [{ ...media, available: true, operations, dependencyOperations }],
  })
  const peers = [provider('private', ['voice-list'], []), provider('video', ['video-coverage'], ['video-coverage']),
    provider('web', ['normalize-subtitles'], ['normalize-subtitles'])]
  let approved
  const renderPicker = (operations, allowedOperations) => React.act(async () => root.render(React.createElement(window.ProviderFixture,
    { item: { id: 'consumer', requires: [{ ...media, operations, allowedOperations }] }, peers, authorize: choices => { approved = choices } })))
  await renderPicker()
  assert.equal(document.querySelectorAll('option').length, 3)
  assert.doesNotMatch(document.body.textContent, /private/)
  await renderPicker(undefined, ['normalize-subtitles'])
  assert.equal(document.querySelectorAll('option').length, 2)
  await click('授权并启用')
  assert.equal(approved[0].providerId, 'web')
  await renderPicker(['video-coverage'], ['normalize-subtitles'])
  assert.equal(button('授权并启用').disabled, true)
  await renderPicker(['video-coverage'])
  assert.equal(document.querySelectorAll('option').length, 2)
  await click('授权并启用')
  assert.equal(approved[0].providerId, 'video')
  await renderPicker(['voice-list'])
  assert.equal(button('授权并启用').disabled, true)
  const renderVoice = (instanceId, voiceRevision = 1) => React.act(async()=>root.render(React.createElement(window.VideoFixture,
    {voice:instanceId ? {id:'voice',instanceId,voiceRevision} : null})))
  await renderVoice('initial')
  await click('检查视频工具')
  await click('选择视频')
  await click('读取识别语言')
  await click('转写选定范围（最多 15 秒）')
  await React.act(async()=>window.dispatchEvent(new window.Event('blur')))
  assert.ok(batchSignal.aborted)
  assert.equal(stoppedBatch,activeBatch)
  await React.act(async()=>window.dispatchEvent(new window.Event('focus')))
  await React.act(async()=>delayedSpeech.resolve({transcript:{text:'迟到转写',segments:[]}}))
  assert.doesNotMatch(document.body.textContent,/迟到转写/)
  holdSpeech = false
  holdRevision = true
  await click('转写选定范围（最多 15 秒）')
  assert.equal(revisionSent,1)
  assert.equal(batchSignal.aborted,false)
  await renderVoice('initial',2)
  assert.equal(batchSignal.aborted,true)
  assert.equal(stoppedBatch,activeBatch)
  assert.equal(button('转写选定范围（最多 15 秒）'),undefined)
  await React.act(async()=>revisionSpeech.resolve({transcript:{text:'过期版本转写',segments:[]}}))
  assert.doesNotMatch(document.body.textContent,/过期版本转写/)
  holdRevision = false
  await click('读取识别语言')
  await click('转写选定范围（最多 15 秒）')
  assert.match(document.body.textContent,/旧语音片段/)
  assert.equal(revisionSent,2)
  await click('校正这句')
  const correction = button('确认校正').closest('form').querySelector('input')
  await React.act(async()=>{
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(correction,'正确的专名')
    correction.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  await click('确认校正')
  assert.match(document.body.textContent,/正确的专名/)
  assert.match(document.body.textContent,/置信度 42%/)
  await click('保存观察为记忆来源')
  assert.deepEqual(savedAudio, ['audio-2'])
  assert.match(document.body.textContent,/已选 1 段，实际覆盖 15 秒/)
  const inclusion = () => button('查看转写').parentElement.querySelector('input')
  await React.act(async () => inclusion().click())
  await click('恢复原句')
  assert.equal(inclusion().checked,false)
  await click('保存观察为记忆来源')
  assert.deepEqual(savedAudio, [])
  assert.match(document.body.textContent,/排除全部音轨转写/)
  await React.act(async () => inclusion().click())
  await click('保存观察为记忆来源')
  assert.deepEqual(savedAudio, ['audio-3'])
  assert.doesNotMatch(document.body.textContent,/正确的专名/)
  const question = button('发送转写并提问').closest('form').querySelector('textarea')
  await React.act(async()=>{
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set.call(question,'请概括转写')
    question.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  const basis = document.querySelector('option[value="selected-audio"]').parentElement
  const swap = value=>React.act(async()=>{
    basis.value = value
    basis.dispatchEvent(new window.Event('change',{bubbles:true}))
  })
  await swap('selected-audio')
  await click('发送勾选的转写并提问')
  assert.match(document.body.textContent,/已选片段回答/)
  assert.match(document.body.textContent,/实际覆盖 2 个时段/)
  assert.match(document.body.textContent,/0–1 秒、2–15 秒/)
  await React.act(async () => inclusion().click())
  assert.doesNotMatch(document.body.textContent,/已选片段回答/)
  assert.equal(button('发送勾选的转写并提问'),undefined)
  await swap('asr')
  await click('发送转写并提问')
  assert.equal(asks,1)
  assert.equal(answerSignal.aborted,false)
  await React.act(async()=>window.dispatchEvent(new window.Event('blur')))
  assert.equal(answerSignal.aborted,true)
  assert.equal(stoppedBatch,activeBatch)
  await React.act(async()=>window.dispatchEvent(new window.Event('focus')))
  await click('发送转写并提问')
  assert.equal(asks,2)
  assert.equal(answerSignal.aborted,false)
  await renderVoice('replacement')
  assert.equal(button('查看转写'),undefined)
  assert.equal(stoppedBatch,activeBatch)
  assert.equal(answerSignal.aborted,true)
  assert.doesNotMatch(document.body.textContent,/旧语音片段/)
  assert.equal(button('发送转写并提问'),undefined)
  await React.act(async()=>lateAnswer.resolve({answer:{fromMs:0,toMs:15000,text:'失效回答',model:'local'}}))
  assert.doesNotMatch(document.body.textContent,/失效回答/)
  assert.equal(button('读取识别语言').disabled,false)
  await click('读取识别语言')
  await click('转写选定范围（最多 15 秒）')
  assert.doesNotMatch(document.body.textContent,/失效回答/)
  const replacementQuestion = button('发送转写并提问').closest('form').querySelector('textarea')
  await React.act(async()=>{
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set.call(replacementQuestion,'请说明')
    replacementQuestion.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  await click('发送转写并提问')
  assert.match(document.body.textContent,/53 token · 参考费用 ¥0\.002500 · 覆盖 15 秒 · 折合 ¥0\.010000/)
  await click('发送转写并提问')
  assert.match(document.body.textContent,/用量未知 · 费用未知 · 覆盖 15 秒/)
  assert.doesNotMatch(document.body.textContent,/折合 ¥/)
  expiredSpeech = true
  await click('保存观察为记忆来源')
  assert.equal(button('查看转写'),undefined)
  assert.doesNotMatch(document.body.textContent,/旧语音片段|新的回答|覆盖 15 秒/)
  assert.match(document.body.textContent,/转写版本或授权已变化/)
  expiredSpeech = false
  await renderVoice(null)
  assert.doesNotMatch(document.body.textContent,/新的回答|覆盖 15 秒/)
  assert.equal(button('发送转写并提问'),undefined)
  assert.match(document.body.textContent,/fixture\.mp4/)
  await click('从此处连续预览')
  const ended = async () => React.act(async () => document.querySelector('video').dispatchEvent(new window.Event('ended')))
  assert.deepEqual(intervals, [[0, 10000]])
  assert.ok(document.querySelector('video').autoplay)
  await ended()
  assert.equal(document.querySelector('input[type="number"]').value, '10.020')
  assert.deepEqual(released, ['blob:clip-1'])
  const video = document.querySelector('video')
  const mediaEvent = type => React.act(async () => video.dispatchEvent(new window.Event(type)))
  assert.equal(button('从播放位置抽帧').disabled, true)
  Object.defineProperty(video, 'readyState', { value: 2 })
  Object.defineProperty(video, 'seeking', { value: false, writable: true })
  await mediaEvent('loadeddata')
  assert.equal(button('从播放位置抽帧').disabled, false)
  video.seeking = true
  await mediaEvent('seeking')
  assert.equal(button('从播放位置抽帧').disabled, true)
  video.currentTime = 0.75
  video.seeking = false
  await mediaEvent('seeked')
  assert.match(document.body.textContent, /原视频 10\.770 秒/)
  for (const event of ['pause','seeking']) {
    playbackFrame = Promise.withResolvers()
    await click('从播放位置抽帧')
    assert.equal(batchSignal.aborted,false)
    await mediaEvent(event)
    assert.equal(batchSignal.aborted,true)
    assert.equal(stoppedBatch,activeBatch)
    await React.act(async()=>playbackFrame.resolve({frame:{requestedMs:10770,atMs:10790}}))
    assert.doesNotMatch(document.body.textContent,/实际帧 10\.790/)
    await mediaEvent('seeked')
  }
  playbackFrame = undefined
  video.currentTime = 1.5
  await click('从播放位置抽帧')
  assert.deepEqual(requested, [11520])
  Object.defineProperty(video,'played',{value:{
    length:3,start:i=>[0,4,9][i],end:i=>[2,7,9.1][i]
  }})
  await mediaEvent('timeupdate')
  assert.match(document.body.textContent,/本段已播放 10\.020–12\.020 秒、14\.020–17\.020 秒/)
  await click('提取已播放片段的分镜')
  assert.deepEqual(storyboard,[[15020,14020,16020],[16520,16020,17020]])
  assert.equal(button('提取已播放片段的分镜').disabled,true)
  const transcribePlayed = '转写已播放的 14.020–17.020 秒'
  assert.equal(button(transcribePlayed),undefined)
  await renderVoice('player')
  await click('读取识别语言')
  assert.equal(button('转写已播放的 19.020–19.120 秒'),undefined)
  playedSpeech = Promise.withResolvers()
  await click(transcribePlayed)
  assert.equal(batchSignal.aborted,false)
  await mediaEvent('seeking')
  assert.equal(batchSignal.aborted,true)
  assert.equal(stoppedBatch,activeBatch)
  await React.act(async()=>playedSpeech.resolve({transcript:{text:'过期片段',segments:[]}}))
  assert.doesNotMatch(document.body.textContent,/过期片段/)
  await mediaEvent('seeked')
  playedSpeech = Promise.withResolvers()
  await click(transcribePlayed)
  await React.act(async()=>playedSpeech.resolve({transcript:{transcriptId:'part',fromMs:14020,toMs:17020,
    text:'有效片段',segments:[{startMs:14020,durationMs:1000,text:'有效片段'}],recognizer:{culture:'zh-CN'}}}))
  assert.match(document.body.textContent,/有效片段/)
  for (const failure of ['denied','empty','revoked']) {
    recognizer = failure
    await click(failure === 'revoked' ? transcribePlayed : '读取识别语言')
    assert.doesNotMatch(document.body.textContent,/有效片段|查看转写/)
    assert.match(document.body.textContent,/本机识别器不可用/)
    assert.equal(button(transcribePlayed),undefined)
    assert.ok(document.querySelector('video'))
    recognizer = 'ready'
    await click('读取识别语言')
    await click(transcribePlayed)
    assert.match(document.body.textContent,/有效片段/)
  }
  await renderVoice(null)
  assert.doesNotMatch(document.body.textContent,/有效片段/)
  playedSpeech = undefined
  requested.length = 0
  Object.defineProperty(video, 'paused', { value: false })
  let paused = false
  video.pause = () => { paused = true }
  Object.defineProperty(document, 'hidden', { value: true, configurable: true })
  await React.act(async () => document.dispatchEvent(new window.Event('visibilitychange')))
  assert.equal(paused, true)
  await ended()
  assert.equal(intervals.length, 2)
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  await ended()
  assert.equal(intervals.length,2,'a queued ended event cannot restart hidden playback')
  await mediaEvent('play')
  paused = false
  await React.act(async()=>window.dispatchEvent(new window.Event('blur')))
  assert.equal(paused,true)
  await React.act(async()=>window.dispatchEvent(new window.Event('focus')))
  await ended()
  assert.equal(intervals.length,2,'focus alone must not restart playback')
  await mediaEvent('play')
  await mediaEvent('pause')
  await ended()
  assert.equal(intervals.length,2,'no extra clip while paused')
  await mediaEvent('play')
  await ended()
  assert.deepEqual(intervals, [[0, 10000], [10000, 20000], [20000, 24000]])
  await click('停止预览')
  assert.equal(previewSignal.aborted, true)
  assert.ok(stoppedPreviewId)
  assert.equal(stoppedPreviewId, lastPreviewId)
  await React.act(async () => delayedClip.resolve({ clip: { fromMs: 20000, untilMs: 24000, video: 'AA==', format: 'video/webm' } }))
  assert.equal(document.querySelector('video'), null)
  assert.deepEqual(released, ['blob:clip-1', 'blob:clip-2'])
  await click('从此处连续预览')
  const offsetControl = document.querySelector('input[type="number"]')
  await React.act(async()=>{
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(offsetControl,'5')
    offsetControl.dispatchEvent(new window.Event('input',{bubbles:true}))
  })
  assert.equal(document.querySelector('video'),null)
  assert.equal(offsetControl.value,'5')
  await click('从此处连续预览')
  assert.equal(previewSignal.aborted,false)
  await React.act(async()=>window.dispatchEvent(new window.Event('blur')))
  assert.equal(previewSignal.aborted,true)
  assert.equal(stoppedPreviewId,lastPreviewId)
  await React.act(async()=>window.dispatchEvent(new window.Event('focus')))
  await React.act(async()=>blurredClip.resolve({ clip:{ fromMs:5000,untilMs:15000,video:'AA==',format:'video/webm' } }))
  assert.equal(document.querySelector('video'),null)
  assert.equal(button('从此处连续预览').disabled,false)
  await click('结束本次检查')
  cancelled = false
  durationMs = 6000
  await click('选择视频')
  await click('抽样 3 帧')
  assert.match(document.body.textContent, /共享预算/)
  assert.deepEqual(requested, [1000, 3000])
  await click('抽样 2 帧')
  assert.deepEqual(requested, [1000, 3000, 3000, 5000])
  assert.equal(button('已取齐').disabled, true)
  const frameCheckbox = document.querySelector('input[aria-label="纳入记录，采样位置 3000 毫秒"]')
  assert.equal(frameCheckbox.checked, true)
  await React.act(async () => frameCheckbox.click())
  await click('保存观察为记忆来源')
  assert.deepEqual(savedFrames, [1000, 5000])
  await click('实际帧 3.020 秒')
  assert.equal(frameCheckbox.checked, false)
  assert.equal(button('实际帧 3.020 秒').getAttribute('aria-pressed'), 'true')
  assert.equal(document.querySelector('input[type="number"]').value, '3.020')
  assert.equal(document.querySelector('option[value="frame-3000"]').selected, true)
  await click('在本机查看画面细节')
  await React.act(async()=>window.dispatchEvent(new window.Event('blur')))
  assert.equal(batchSignal.aborted,true)
  assert.equal(stoppedBatch,activeBatch)
  await React.act(async()=>window.dispatchEvent(new window.Event('focus')))
  await React.act(async()=>delayedDetail.resolve({frame:{atMs:3020,image:'AAA='}}))
  assert.equal(document.querySelector('img[alt="仅在本机查看的画面细节"]'),null)
  holdDetail = false
  await click('在本机查看画面细节')
  assert.ok(document.querySelector('img[alt="仅在本机查看的画面细节"]'))
  await click('实际帧 5.020 秒')
  assert.equal(document.querySelector('img[alt="仅在本机查看的画面细节"]'), null)
  await React.act(async () => {
    const count = document.querySelector('select')
    count.value = '6'
    count.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await click('抽样 6 帧')
  assert.ok(activeBatch)
  await React.act(async()=>window.dispatchEvent(new window.Event('blur')))
  assert.equal(batchSignal.aborted,true)
  assert.equal(stoppedBatch,activeBatch)
  await React.act(async()=>window.dispatchEvent(new window.Event('focus')))
  await click('抽样 6 帧')
  assert.notEqual(stoppedBatch,activeBatch)
  await React.act(async()=>backgroundFrame.resolve({frame:{requestedMs:500,atMs:520}}))
  assert.equal(button('实际帧 0.520 秒'),undefined)
  assert.equal(batchSignal.aborted,false)
  await click('结束本次检查')
  assert.equal(batchSignal.aborted,true)
  assert.ok(cancelled)
  await React.act(async () => late.resolve({ frame: { requestedMs: 500, atMs: 520 } }))
  assert.equal(requested.length, 6)
  assert.equal(document.querySelector('img'), null)
  await click('选择视频')
  expiredReview = true
  await click('保存观察为记忆来源')
  assert.match(document.body.textContent,/检查授权已失效/)
  assert.equal(button('结束本次检查'),undefined)
  assert.ok(button('选择视频'))
  assert.equal(document.querySelector('img'),null)
  console.log('Video sampling UI PASS: blur, pause, seek, retired voice, late reply, partial budget, resume, selection, six samples and late cancellation')
} finally {
  await React.act(async () => root.unmount())
  window.close()
}

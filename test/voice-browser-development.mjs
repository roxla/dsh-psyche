// Isolated CPU → authorized-queue transport fixture → production React → muted Web Audio.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createMossVoiceProvider, inspectMossConfiguration } from '../packages/voice/dist/moss.js'
import { createWindowsVoiceProvider } from '../packages/voice/dist/index.js'
import { VoicePlayback } from '../dist/lib/voice-playback.js'

assert.deepEqual(inspectMossConfiguration(), [], 'Check MOSS absolute paths and both pinned model directories')
const { chromium } = await import(process.env.PSYCHE_SMOKE_PLAYWRIGHT || 'playwright-core')
const { build } = await import(process.env.PSYCHE_SMOKE_ESBUILD || 'esbuild')
const bundle = await build({
  stdin: { contents: `
    import React from 'react'
    import { createRoot } from 'react-dom/client'
    window.__ModuleLoader__ = { load(spec) { spec.factory(() => React) } }
    window.mount = () => {
      const root = createRoot(document.querySelector('main'))
      root.render(React.createElement(window.Dialogue))
      window.unmount = () => root.unmount()
    }
  `, resolveDir: process.cwd() },
  write: false, bundle: true, define: { 'process.env.NODE_ENV': '"production"' },
})
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--mute-audio'] })
const system = createWindowsVoiceProvider()
const worker = createMossVoiceProvider()
const owner = new AbortController()
try {
  assert.ok(worker)
  const voice = (await system.list()).find(item => item.culture === 'zh-CN')
  const { wave } = await system.synthesize({ text: '你好，这是开发自检使用的系统声音。', voice: voice.name })
  const text = '今天顺利完成工作，明天我们再见。'
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  let queue
  let stop
  let produced
  let interrupt
  let segments = [text]
  const requests = []
  await page.exposeFunction('fixture', async (_, request) => {
    const { action, frame, index, requestId } = request
    if (action === 'persona-view') return { available: true, voiceKey: 'local', turn: { id: 'reply', state: 'completed', text } }
    if (action === 'persona-voice-cancel') {
      if (requestId === requests.at(-1)?.id) stop?.abort()
      return {}
    }
    assert.equal(action, 'persona-voice-prepare')
    if (frame === 0) {
      requests.push({id:requestId,index})
      stop = new AbortController()
      queue = new VoicePlayback(stop, owner.signal, () => {})
      produced = queue.produce(async emit => {
        const result = await worker.clone({ text:segments[index], wave }, stop.signal,
          (chunk, index) => emit(chunk, index, stop.signal))
        return result.wave.toString('base64')
      })
    }
    const packet = await queue.pull(frame)
    if (packet.done) stop.abort()
    if (interrupt && frame===0 && index===1) {
      interrupt.ready.resolve()
      await interrupt.release.promise
    }
    return { ...packet, turnId: 'reply', voiceKey: 'local', count: segments.length, index }
  })
  await page.route('http://127.0.0.1/**', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }))
  await page.goto('http://127.0.0.1/')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.addScriptTag({ content: readFileSync('dist/client/index.js', 'utf8') + `
    psycheOwnerKey = {}
    postLocalAdminJson = async (path, body) => {
      const reply = await window.fixture(path, body)
      if (body.frame === 0) window.metrics.firstPacket = performance.now() - window.metrics.start
      if (reply.done) window.metrics.done = performance.now() - window.metrics.start
      return reply
    }
    window.Dialogue = PersonaConversationSection
    window.mount()
  ` })
  await page.evaluate(() => {
    const create = AudioContext.prototype.createBufferSource
    AudioContext.prototype.createBufferSource = function () {
      const player = create.call(this)
      window.bufferCount = (window.bufferCount ?? 0)+1
      const analyser = this.createAnalyser()
      player.connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      const current = window.metrics
      const measure = () => {
        if (current !== window.metrics || this.state === 'closed' || current.output) return
        analyser.getFloatTimeDomainData(samples)
        if (samples.some(sample => Math.abs(sample) > .001)) current.output = performance.now() - current.start
        else requestAnimationFrame(measure)
      }
      measure()
      return player
    }
  })
  await page.locator('summary').click()
  const playbackLock = () => page.evaluate(async () =>
    (await navigator.locks.query()).held.some(lock => lock.name === 'psyche:persona-audio'))
  for (const warm of [false, true]) {
    await page.evaluate(() => { window.metrics = { start: performance.now() } })
    await page.getByText('朗读回复', { exact: true }).click()
    await page.waitForFunction(() => (window.metrics.done && window.metrics.output) || document.querySelector('[role=alert]'),
      null, { timeout: 15000 }).catch(async error => {
      console.log(errors, await page.evaluate(() => window.metrics))
      throw error
    })
    assert.equal(await page.locator('[role=alert]').count(), 0)
    await produced
    const { firstPacket, output, done } = await page.evaluate(() => window.metrics)
    const { last } = worker.diagnostics()
    console.log({ warm, firstPacket: Math.round(firstPacket), output: Math.round(output), done: Math.round(done), chunks: last.chunks })
    assert.equal(last.warm, warm)
    assert.ok(firstPacket < output && output < done)
    await page.getByText('朗读回复', { exact: true }).waitFor()
    assert.equal(await playbackLock(), false)
    const stats = await page.getByText('播放诊断', { exact: true }).locator('..').textContent()
    assert.ok(stats.includes(last.chunks + ' 片'))
    console.log(stats)
  }
  segments = ['今天顺利完成工作。','明天我们再见。']
  interrupt = {ready:Promise.withResolvers(),release:Promise.withResolvers()}
  const begin = requests.length
  await page.getByText('朗读回复',{exact:true}).click()
  let timeout
  try {
    await Promise.race([interrupt.ready.promise,new Promise((_,reject)=>{
      timeout = setTimeout(()=>reject(Error('second segment timed out')),15000)
    })])
    assert.deepEqual(requests.slice(begin).map(item=>item.index),[0,1])
    assert.notEqual(requests.at(-1).id,requests.at(-2).id)
    assert.equal(await playbackLock(), true)
    const queued = await page.evaluate(()=>window.bufferCount)
    await page.getByText('停止朗读',{exact:true}).click()
    await produced
    assert.equal(stop.signal.aborted,true)
    interrupt.release.resolve()
    await page.getByText('朗读回复',{exact:true}).waitFor()
    await page.waitForTimeout(150)
    assert.equal(await playbackLock(), false)
    assert.equal(await page.evaluate(()=>window.bufferCount),queued)
    assert.equal(await page.getByText('播放诊断',{exact:true}).count(),0)
    console.log('Cross-segment cancellation suppressed delayed second segment')
  } finally {
    clearTimeout(timeout)
    interrupt.release.resolve()
  }
  assert.deepEqual(errors, [])
  await page.evaluate(() => window.unmount())
} finally {
  owner.abort()
  await browser.close()
  await worker?.close()
  await system.close()
}

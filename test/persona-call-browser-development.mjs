import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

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

const browser = await chromium.launch({ channel: 'chrome', headless: true,
  args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
try {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }))
  await page.goto('http://127.0.0.1/')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.addScriptTag({ content: readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8') + `
    window.Dialogue = PersonaConversationSection
    psycheOwnerKey = {}
    window.tracks = []
    window.constraints = []
    const listDevices = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices)
    navigator.mediaDevices.enumerateDevices = async () => (await listDevices()).filter(item => !window.unplug || item.kind !== 'audioinput')
    window.calls = []
    window.bytes = []
    const originalGet = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async constraints => {
      window.constraints.push(constraints)
      const stream = await originalGet(constraints)
      tracks.push(...stream.getTracks())
      if (window.delayGrant) await new Promise(resolve => window.grant = resolve)
      return stream
    }
    postLocalAdminJson = async (_path, body, signal) => {
      calls.push(body.action)
      switch (body.action) {
        case 'persona-view':
          if (window.offline) throw new Error('offline')
          return { available: true, turn: window.remoteTurn, microphone: { id: 'voice', instanceId: 'local', key: 'v1' } }
        case 'persona-start':
          window.sent = body
          return { available: true, turn: { id: 'sent', state: 'running', text: '' } }
        case 'voice-recognizers':
          window.probeSignal = signal
          if (window.holdLanguages) await new Promise(resolve => window.releaseLanguages = resolve)
          return { recognizers: [{ name: 'local', culture: 'zh-CN' }] }
        case 'voice-upload-begin':
          window.microphoneKey = body.microphoneKey
          window.bytes = []
          return { received: 0 }
        case 'voice-upload-cancel': return { ok: true }
        case 'voice-upload-append':
          if (body.offset !== bytes.length) throw new Error('offset')
          for (const ch of atob(body.chunk)) bytes.push(ch.charCodeAt(0))
          return { received: bytes.length }
        case 'voice-upload-finish':
          if (window.holdTranscript) await new Promise(resolve => window.releaseTranscript = resolve)
          return { text: '本机识别结果' }
        default: throw new Error('Unexpected request ' + body.action)
      }
    }
    window.rotate = () => setPsycheOwnerKey({})
    window.mount()
  ` })
  await page.locator('summary').first().click()
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const message = page.locator('form textarea')
  await message.fill('已有输入')
  const peer = await page.context().newPage()
  await peer.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }))
  await peer.goto('http://127.0.0.1/peer')
  await peer.evaluate(() => new Promise(ready => {
    void navigator.locks.request('psyche:persona-audio', () => new Promise(release => {
      window.releaseAudio = release
      ready()
    }))
  }))
  await click('麦克风听写')
  await page.getByText('另一个面板正在录音或朗读，请先停止。').waitFor()
  assert.equal(await page.evaluate(() => tracks.length), 0)
  await peer.evaluate(() => new Promise(ready => {
    void navigator.locks.request('psyche:persona-camera', () => new Promise(release => {
      window.releaseCamera = release
      ready()
    }))
  }))
  await click('开启本机摄像头')
  await page.getByText('另一个面板正在使用摄像头。').waitFor()
  assert.equal(await page.evaluate(() => tracks.length), 0)
  await peer.close()
  await page.waitForFunction(async () => !(await navigator.locks.query()).held.length)
  await page.evaluate(() => { window.holdLanguages = true })
  await click('麦克风听写')
  await page.waitForFunction(() => !!window.releaseLanguages)
  await click('取消听写')
  await click('麦克风听写')
  assert.equal(await page.evaluate(() => calls.filter(action => action === 'voice-recognizers').length), 1)
  await page.evaluate(() => { window.holdLanguages = false; window.releaseLanguages() })
  await page.getByText('完成录音').waitFor()
  await page.waitForTimeout(1050)
  await click('完成录音')
  await page.getByText('填入消息').waitFor()
  assert.equal(await message.inputValue(), '已有输入')
  const wave = Buffer.from(await page.evaluate(() => bytes))
  assert.equal(wave.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wave.readUInt16LE(22), 1)
  assert.equal(wave.readUInt32LE(24), 16000)
  assert.equal(wave.readUInt32LE(40), wave.length - 44)
  assert.ok(wave.length > 24000 && wave.length <= 384044)
  assert.equal(await page.evaluate(() => window.microphoneKey), 'v1')
  assert.deepEqual(await page.evaluate(() => tracks.map(t => [t.kind, t.readyState])), [['audio', 'ended']])
  await click('填入消息')
  assert.equal(await message.inputValue(), '已有输入\n本机识别结果')
  const mic = page.getByRole('combobox', { name: '麦克风' })
  await mic.selectOption({ index: 1 })
  const micId = await mic.inputValue()
  await page.evaluate(() => {
    window.unplug = true
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
  })
  await page.waitForFunction(() => document.querySelector('select[aria-label="麦克风"]').selectedOptions[0].disabled)
  assert.ok(await page.getByRole('button', { name: '麦克风听写' }).isDisabled())
  await page.evaluate(() => {
    window.unplug = false
    window.delayGrant = true
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
  })
  await click('麦克风听写')
  await page.waitForFunction(() => !!window.grant)
  assert.equal(await page.evaluate(() => constraints.at(-1).audio.deviceId.exact), micId)
  await click('取消听写')
  await page.evaluate(() => window.grant())
  await page.waitForFunction(() => tracks.every(t => t.readyState === 'ended'))
  assert.equal(await page.evaluate(() => calls.filter(a => a === 'voice-upload-finish').length), 1)
  assert.equal(await page.evaluate(() => calls.includes('persona-start')), false)
  await page.evaluate(() => { window.grant = null })
  await click('开启本机摄像头')
  await page.waitForFunction(() => !!window.grant)
  await click('关闭摄像头')
  await page.evaluate(() => { window.grant(); window.grant = null })
  await page.waitForFunction(() => tracks.every(track => track.readyState === 'ended'))
  await click('开启本机摄像头')
  await page.waitForFunction(() => !!window.grant)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    window.delayGrant = false
    window.grant()
  })
  await page.getByText('窗口失焦，已关闭摄像头。').waitFor({ timeout: 1800 })
  await page.waitForFunction(() => tracks.every(track => track.readyState === 'ended'))
  assert.equal(await page.locator('video').evaluate(video => video.srcObject), null)
  await click('开启本机摄像头')
  await page.getByText('附带亮度提示发送').waitFor()
  assert.deepEqual(await page.evaluate(() => tracks.filter(t => t.readyState === 'live').map(t => t.kind)), ['video'])
  await click('麦克风听写')
  await page.getByText('完成录音').waitFor()
  await page.evaluate(() => tracks.find(t => t.kind === 'video' && t.readyState === 'live').dispatchEvent(new Event('ended')))
  await page.getByText(/摄像头画面不可用/).waitFor()
  assert.deepEqual(await page.evaluate(() => tracks.filter(t => t.readyState === 'live').map(t => t.kind)), ['audio'])
  await click('取消听写')
  const camera = page.getByRole('combobox', { name: '摄像头' })
  await camera.selectOption({ index: 1 })
  const cameraId = await camera.inputValue()
  await click('开启本机摄像头')
  await page.getByText('附带亮度提示发送').waitFor()
  assert.equal(await page.evaluate(() => constraints.at(-1).video.deviceId.exact), cameraId)
  assert.ok(await camera.isDisabled())
  await page.evaluate(() => {
    document.querySelector('video').pause()
    Array.from(document.querySelectorAll('button')).find(button => button.textContent === '附带亮度提示发送').click()
  })
  assert.equal(await page.evaluate(() => calls.includes('persona-start')), false)
  await page.getByText(/画面提示已过期|摄像头画面不可用/).waitFor()
  await click('开启本机摄像头')
  await page.getByText('附带亮度提示发送').waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await page.waitForFunction(() => tracks.every(t => t.readyState === 'ended'))
  assert.equal(await page.getByText('附带亮度提示发送').count(), 0)
  await click('开启本机摄像头')
  await page.getByText('附带亮度提示发送').waitFor()
  await page.evaluate(() => document.querySelector('video').pause())
  await page.getByText(/摄像头画面不可用/).waitFor()
  assert.equal(await page.evaluate(() => tracks.every(t => t.readyState === 'ended')), true)
  assert.equal(await page.evaluate(() => calls.includes('persona-start')), false)
  await click('开启本机摄像头')
  await page.getByText('附带亮度提示发送').waitFor()
  await click('麦克风听写')
  await page.getByText('完成录音').waitFor()
  await page.evaluate(() => { window.remoteTurn = { id: 'other-panel', state: 'completed', text: '另一轮回复' } })
  await page.getByText('另一轮回复').waitFor()
  await page.waitForFunction(() => tracks.every(t => t.readyState === 'ended'))
  assert.equal(await message.inputValue(), '已有输入\n本机识别结果')
  assert.equal(await page.getByText('附带亮度提示发送').count(), 0)
  assert.equal(await page.evaluate(() => calls.filter(a => a === 'voice-upload-finish').length), 1)
  await click('开启本机摄像头')
  await page.getByText('附带亮度提示发送').waitFor()
  await page.evaluate(() => { window.offline = true })
  await page.waitForFunction(() => tracks.every(t => t.readyState === 'ended'))
  await page.evaluate(() => { window.offline = false })
  await page.getByText('开启本机摄像头').waitFor()
  assert.equal(await camera.inputValue(), cameraId)
  assert.equal(await mic.inputValue(), micId)
  await click('开启本机摄像头')
  await page.getByText('附带亮度提示发送').waitFor()
  await click('麦克风听写')
  await page.getByText('完成录音').waitFor()
  assert.equal(await page.evaluate(() => {
    window.rotate()
    return tracks.every(t => t.readyState === 'ended')
  }), true)
  await page.waitForFunction(() => [...document.querySelectorAll('select')].every(field => !field.value))
  await camera.selectOption({ value: cameraId })
  await mic.selectOption({ value: micId })
  await click('麦克风听写')
  await page.getByText('完成录音').waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await page.getByText('窗口失焦，已取消听写。').waitFor({timeout:1800})
  await page.waitForFunction(async () => tracks.every(t => t.readyState === 'ended') &&
    !(await navigator.locks.query()).held.some(lock => lock.name === 'psyche:persona-audio'))
  await page.evaluate(() => { window.delayGrant = true; window.grant = null })
  await click('麦克风听写')
  await page.waitForFunction(() => !!window.grant)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    window.delayGrant = false
    window.grant()
  })
  await page.getByText('窗口失焦，已取消听写。').waitFor({timeout:1800})
  await page.waitForFunction(() => tracks.every(t => t.readyState === 'ended'))
  await click('麦克风听写')
  await page.getByText('完成录音').waitFor()
  await page.evaluate(() => tracks.find(t => t.kind === 'audio' && t.readyState === 'live').dispatchEvent(new Event('mute')))
  await page.getByText('麦克风已静音，请重新听写。').waitFor({ timeout: 1800 })
  assert.equal(await page.evaluate(() => tracks.every(t => t.readyState === 'ended')), true)
  assert.equal(await page.evaluate(() => calls.filter(a => a === 'voice-upload-begin').length), 1)
  await page.evaluate(() => {
    window.holdLanguages = true
    window.releaseLanguages = null
    const schedule = window.setTimeout
    window.setTimeout = (fn, ms, ...args) => {
      if (ms === 25000) {
        window.expireProbe = fn
        window.setTimeout = schedule
      }
      return schedule(fn, ms, ...args)
    }
  })
  await click('麦克风听写')
  await page.waitForFunction(() => !!window.releaseLanguages)
  await page.evaluate(() => window.expireProbe())
  await page.getByText('检查本机识别语言超时，请重新听写。').waitFor({timeout:1800})
  assert.equal(await page.evaluate(() => window.probeSignal.aborted), true)
  await page.waitForFunction(async () => !(await navigator.locks.query()).held.some(lock => lock.name === 'psyche:persona-audio'))
  await page.evaluate(() => { window.holdLanguages = false; window.holdTranscript = true })
  await click('麦克风听写')
  await page.getByText('完成录音').waitFor()
  await page.waitForTimeout(750)
  await click('完成录音')
  await page.waitForFunction(() => !!window.releaseTranscript)
  await page.evaluate(() => window.releaseLanguages())
  assert.equal(await page.evaluate(() => tracks.every(t => t.readyState === 'ended')), true)
  await click('取消听写')
  await click('麦克风听写')
  await page.getByText('完成录音').waitFor()
  await page.evaluate(() => { window.holdTranscript = false; window.releaseTranscript() })
  await page.waitForFunction(() => calls.includes('voice-upload-cancel'))
  assert.equal(await page.getByText('填入消息').count(), 0)
  assert.equal(await page.evaluate(() => tracks.filter(t => t.readyState === 'live').length), 1)
  await click('取消听写')
  await page.evaluate(() => {
    const read = CanvasRenderingContext2D.prototype.getImageData
    window.level = 100
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
      const image = read.apply(this, args)
      if (image.width !== 16 || image.height !== 9) return image
      image.data.fill(window.level)
      if (window.localPatch) {
        for (let row = 6; row < 9; row++) {
          image.data.fill(0, (row * 16 + 12) * 4, (row * 16 + 16) * 4)
        }
      }
      window.sample = image.data
      return image
    }
  })
  await click('开启本机摄像头')
  await page.getByText('摄像头画面亮度适中', { exact: true }).waitFor()
  await page.evaluate(() => { window.level = 200 })
  await page.getByText('摄像头画面较亮，刚刚变亮').waitFor()
  assert.equal(await page.getByText(/变化明显|多处画面发生变化/).count(), 0)
  await page.evaluate(() => { window.localPatch = true })
  await page.getByText('本机预览中右侧下部变化明显').waitFor()
  assert.equal(await page.evaluate(() => window.sample.every(value => value === 0)), true)
  await click('附带亮度提示发送')
  const sent = await page.evaluate(() => window.sent)
  assert.deepEqual(Object.keys(sent).sort(), ['action', 'text'])
  assert.doesNotMatch(sent.text, /本机预览|变化明显|右侧下部/)
  assert.match(sent.text, /^已有输入\n本机识别结果\n〔本机光线提示，仅含亮度〕摄像头画面/u)
  assert.equal(await page.evaluate(() => tracks.every(t => t.readyState === 'ended')), true)
  await page.getByText('开启本机摄像头').waitFor()
  assert.equal(await camera.inputValue(), cameraId)
  assert.equal(await mic.inputValue(), micId)
  await page.locator('summary').first().click()
  await page.getByText('开启本机摄像头').waitFor({ state: 'detached' })
  await page.locator('summary').first().click()
  assert.equal(await camera.inputValue(), '')
  assert.equal(await mic.inputValue(), '')
  assert.deepEqual(errors, [])
  console.log('PASS simulated microphone, PCM, late grant, camera isolation, stale preview, explicit brightness text')
} finally {
  await browser.close()
}

// Optional real-canvas check for the isolated scenes in sea-scale.mjs.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

export async function measureSea(scene) {
  const { chromium } = await import(process.env.PSYCHE_SMOKE_PLAYWRIGHT || 'playwright-core')
  const { build } = await import(process.env.PSYCHE_SMOKE_ESBUILD || 'esbuild')
  const entry = await build({
    stdin: { contents: `
      import React from 'react'
      import { createRoot } from 'react-dom/client'
      window.__ModuleLoader__ = { load(spec) {
        const { __seaTab } = spec.factory(() => React)
        window.root = createRoot(document.getElementById('root'))
        root.render(React.createElement(__seaTab, { onDisabled() {} }))
      } }
    `, resolveDir: process.cwd() },
    write: false, bundle: true, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setContent('<body style="margin:0"><div id="root" style="height:100vh"></div></body>')
    await page.evaluate(data => {
      window.counts = { draws: 0, observers: 0, calls: 0, motion: [] }
      const proto = CanvasRenderingContext2D.prototype
      window.glows = new Set()
      const drawImage = proto.drawImage
      proto.drawImage = function (image, ...args) {
        if (image instanceof HTMLCanvasElement && !image.isConnected) glows.add(image)
        return drawImage.call(this, image, ...args)
      }
      const clearRect = proto.clearRect
      proto.clearRect = function (...args) {
        if (this.canvas.classList.contains('lb-sea-atmosphere')) counts.motion.push(performance.now())
        return clearRect.apply(this, args)
      }
      const translate = proto.translate
      proto.translate = function (x, y) {
        if (this.canvas.classList.contains('lb-sea-canvas') || this.canvas === document.querySelector('.lb-sea-water canvas')) {
          counts.center ??= [x, y]
        }
        return translate.call(this, x, y)
      }
      const setTransform = proto.setTransform
      proto.setTransform = function (...args) {
        if (!this.canvas.classList.contains('lb-sea-atmosphere')) {
          counts.draws++
          counts.center = null
        }
        return setTransform.apply(this, args)
      }
      window.ResizeObserver = class extends ResizeObserver {
        observe(element) {
          counts.observers++
          super.observe(element)
        }
        disconnect() {
          counts.observers--
          super.disconnect()
        }
      }
      window.fetch = async path => {
        counts.calls++
        const url = new URL(path, 'https://fixture.invalid/')
        if (url.pathname.endsWith('/session')) return Response.json({ token: 'fixture' })
        return Response.json(url.searchParams.has('state') ? { ok: true } : data)
      }
    }, scene)
    await page.addScriptTag({ content: entry.outputFiles[0].text })
    await page.addScriptTag({ path: resolve('dist/client/index.js') })
    await page.waitForFunction(() => document.querySelector('.lb-sea-entry') && counts.draws > 0, null, { timeout: 5000 })
    const motion = {}
    const sample = async (name, expected) => {
      const data = await page.evaluate(async () => {
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
        await wait(120)
        counts.motion.length = 0
        const { calls, draws } = counts
        const start = performance.now()
        await wait(660)
        const frames = counts.motion
        const intervals = frames.slice(1).map((t, i) => t - frames[i]).sort((a, b) => a - b)
        return { fps: Math.round(frames.length * 1000 / (performance.now() - start)),
          frameP95: Math.round(intervals[Math.floor(intervals.length * .95)] ?? 0),
          calls: counts.calls - calls, staticDraws: counts.draws - draws }
      })
      assert.equal(data.calls, 0)
      assert.equal(data.staticDraws, 0)
      assert.ok(expected ? data.fps > 0 && data.fps <= expected + 2 : data.fps === 0, name + JSON.stringify(data))
      motion[name] = data
    }
    await sample('reduced', 0)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await sample('standard', 30)
    await page.getByText('暂停动态', { exact: true }).click()
    await sample('paused', 0)
    await page.getByText('恢复动态', { exact: true }).click()
    await page.getByText('画面与动态', { exact: true }).click()
    const quality = page.getByLabel('意识海画质')
    await quality.selectOption('60')
    await sample('high', 60)
    await quality.selectOption('15')
    await sample('saving', 15)
    await quality.selectOption('0')
    await sample('static', 0)
    const beforeResume = await page.evaluate(() => {
      const previous = counts.calls
      dispatchEvent(new PageTransitionEvent('pagehide', { persisted:true }))
      const released = [...document.querySelectorAll('.lb-sea-water canvas'), ...glows]
        .every(canvas => canvas.width === 0 && canvas.height === 0)
      return { previous, released }
    })
    assert.equal(beforeResume.released,true)
    await page.locator('.lb-sea-entry').first().waitFor({state:'detached'})
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted:true })))
    await page.waitForFunction(previous => counts.calls > previous && document.querySelector('.lb-sea-entry') &&
      document.querySelector('.lb-sea-water canvas').width > 0, beforeResume.previous, {timeout:5000})
    const holder = page.locator('.lb-sea-water')
    const layers = () => page.locator('.lb-sea-water canvas').evaluateAll(elements => elements.map(c => [c.width, c.height]))
    await holder.evaluate(element => { element.style.display = 'none' })
    await page.waitForFunction(() => [...document.querySelectorAll('.lb-sea-water canvas')].every(c => c.width === 0 && c.height === 0),
      null, { timeout: 2500 })
    assert.deepEqual(await layers(), [[0, 0], [0, 0]])
    await holder.evaluate(element => { element.style.removeProperty('display') })
    await page.setViewportSize({ width: 390, height: 844 })
    // Restoring display can paint the previous wide layout before ResizeObserver
    // delivers the narrow viewport. Wait for both backing stores to catch up.
    await page.waitForFunction(() => {
      const layers = [...document.querySelectorAll('.lb-sea-water canvas')]
      return window.innerWidth === 390 && layers.length === 2 && layers.every((canvas, index) => {
        const rect = canvas.getBoundingClientRect()
        const scale = index === 0 ? window.devicePixelRatio : 1
        return rect.width > 0 && rect.height > 0 &&
          Math.abs(canvas.width - rect.width * scale) <= 1 && Math.abs(canvas.height - rect.height * scale) <= 1
      })
    }, null, {timeout:5000})
    const narrow = await layers()
    assert.ok(narrow[1][0] > 0 && narrow[1][0] <= 390)
    assert.ok(Math.abs(narrow[0][0] - narrow[1][0] * 2) <= 1)
    assert.ok(narrow[0][0] <= 390 * 2)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForFunction(() => document.querySelector('.lb-sea-water canvas').width > 780)
    const result = await page.evaluate(async () => {
      const canvas = document.querySelector('canvas')
      const tick = () => new Promise(resolve => requestAnimationFrame(resolve))
      const frames = async n => { for (let i = 0; i < n; i++) await tick() }
      await frames(5)
      const size = [canvas.width, canvas.height]
      const initial = counts.draws
      const startingCenter = counts.center
      const initialTiles = glows.size
      const liveTiles = [...glows].filter(canvas => canvas.width > 0).length
      const start = performance.now()
      for (let i = 0; i < 60; i++) {
        canvas.dispatchEvent(new KeyboardEvent('keydown', { key: i % 2 ? 'ArrowRight' : 'ArrowLeft', bubbles: true }))
        await tick()
      }
      const draws = counts.draws - initial
      const fps = Math.round(draws * 1000 / (performance.now() - start))
      const movingWidth = canvas.width
      await new Promise(resolve => setTimeout(resolve, 300))
      await frames(2)
      const settledWidth = canvas.width
      const samePosition = startingCenter && counts.center && Math.hypot(
        counts.center[0] - startingCenter[0], counts.center[1] - startingCenter[1]) < .01
      const idle = counts.draws
      await frames(8)
      const idleDraws = counts.draws - idle
      const overlay = document.querySelector('.lb-sea-atmosphere')
      root.unmount()
      const stopped = { ...counts }
      dispatchEvent(new Event('resize'))
      await frames(5)
      return { size, movingWidth, settledWidth, samePosition, draws, fps, idleDraws, liveTiles, newTiles: glows.size - initialTiles,
        retainedTiles: [...glows].filter(canvas => canvas.width || canvas.height).length, released: [overlay.width, overlay.height], observers: counts.observers, afterUnmount: [canvas.width, canvas.height],
        lateDraws: counts.draws - stopped.draws, lateCalls: counts.calls - stopped.calls }
    })
    assert.deepEqual(errors, [])
    assert.ok(result.size.every(n => n > 0) && result.draws > 0)
    assert.ok(result.liveTiles > 0 && result.liveTiles <= 10)
    assert.ok(Math.abs(result.movingWidth * 2 - result.size[0]) <= 1)
    assert.equal(result.settledWidth, result.size[0])
    assert.equal(result.samePosition, true)
    assert.ok(result.fps <= 63, 'navigation rate ' + result.fps)
    assert.equal(result.newTiles, 0)
    assert.equal(result.retainedTiles, 0)
    assert.deepEqual(result.released, [0, 0])
    assert.deepEqual(result.afterUnmount, [0, 0])
    for (const key of ['idleDraws', 'observers', 'lateDraws', 'lateCalls']) assert.equal(result[key], 0, key)
    return { ...result, narrow, motion }
  } finally {
    await browser.close()
  }
}

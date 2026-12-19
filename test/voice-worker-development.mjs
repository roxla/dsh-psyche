import assert from 'node:assert/strict'
import { createMossVoiceProvider, inspectMossConfiguration } from '../packages/voice/dist/moss.js'
import { createWindowsVoiceProvider, inspectPcmWave } from '../packages/voice/dist/index.js'

assert.deepEqual(inspectMossConfiguration(), [], 'Check MOSS absolute paths and both pinned model directories')
const worker = createMossVoiceProvider()
assert.ok(worker, 'Configure the pinned MOSS development environment')
const local = createWindowsVoiceProvider()
try {
  const voice = (await local.list()).find(item => item.culture === 'zh-CN')
  const { wave } = await local.synthesize({ text: '你好，这是开发自检使用的系统声音。', voice: voice.name })
  const request = { text: '今天顺利完成工作，明天我们再见。', wave }
  for (const warm of [false, true]) {
    const chunks = []
    const result = await worker.clone(request, undefined, async (chunk, index) => {
      assert.equal(index, chunks.length)
      assert.ok(inspectPcmWave(chunk).durationMs > 0)
      chunks.push(chunk.subarray(44))
      if (!index) {
        await assert.rejects(worker.clone(request), /VOICE_BUSY/)
        await assert.rejects(worker.release(), /VOICE_BUSY/)
      }
    })
    assert.ok(chunks.length > 1)
    assert.deepEqual(Buffer.concat(chunks), result.wave.subarray(44))
    const { starts, last } = worker.diagnostics()
    assert.equal(starts, 1)
    assert.equal(last.warm, warm)
    assert.ok(last.firstPcmMs > 0 && last.firstPcmMs < last.totalMs)
    assert.ok(last.firstSignalMs >= last.firstPcmMs && last.firstSignalMs < last.totalMs)
    assert.ok(last.cpuMs > 0)
    assert.ok(warm ? last.loadMs === 0 : last.loadMs > 0)
    if (process.platform === 'win32' || process.platform === 'linux') {
      assert.ok(last.rssBytes > 0 && last.peakRssBytes >= last.rssBytes)
    }
    console.log(JSON.stringify(last))
  }
  const cancel = new AbortController()
  await assert.rejects(worker.clone(request, cancel.signal, async () => { cancel.abort() }), /VOICE_CANCELLED/)
  assert.equal(worker.diagnostics().resident, false)
  assert.equal(await worker.probe(), true)
  assert.equal(worker.diagnostics().starts, 2)
  assert.equal(worker.diagnostics().loaded, false)
  await worker.preload()
  const loaded = worker.diagnostics()
  assert.equal(loaded.loaded, true)
  assert.ok(loaded.preloadMs > 0)
  assert.equal(loaded.generations, 2)
  await worker.preload()
  assert.equal(worker.diagnostics().preloadMs, loaded.preloadMs)
  await worker.clone(request)
  assert.equal(worker.diagnostics().last.warm, true)
  assert.equal(worker.diagnostics().starts, 2)
  await worker.release()
  await worker.release()
  assert.equal(worker.diagnostics().resident, false)
  assert.equal(worker.diagnostics().preloadMs, null)
  assert.equal(await worker.probe(), true)
  assert.equal(worker.diagnostics().starts, 3)
  console.log('preload', loaded.preloadMs, 'first PCM', worker.diagnostics().last.firstPcmMs)
} finally {
  await local.close()
  await worker.close()
}
assert.equal(worker.diagnostics().resident, false)
console.log('MOSS frame delivery, reuse, cancel, restart and release passed')

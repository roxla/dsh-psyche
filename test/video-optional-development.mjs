import assert from 'node:assert/strict'
import { cpSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = mkdtempSync(join(tmpdir(), 'psyche-no-video-'))
try {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    if (name === 'dsh-psyche-video') continue
    const link = join(root, 'node_modules', name)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(resolve('node_modules', name), link, 'junction')
  }
  cpSync('dist/lib', join(root, 'lib'), { recursive: true })
  cpSync('dist/index.js', join(root, 'index.js'))
  const load = file => import(pathToFileURL(join(root, file)).href)
  assert.equal(typeof (await load('index.js')).apply, 'function')
  const { createLocalVideoEngine, videoPackageAvailable } = await load('lib/local-video-engine.js')
  const { LocalVideoReview } = await load('lib/local-video-review.js')
  assert.equal(videoPackageAvailable, false)
  const review = new LocalVideoReview(null, createLocalVideoEngine(), () => 'test')
  const owner = { id: 'fixture', signal: new AbortController().signal }
  assert.equal(review.status(owner).reason, 'package-unavailable')
  assert.throws(() => review.start(owner), /ENGINE_UNAVAILABLE/)
  await review.dispose()
  console.log('Optional video PASS: host entry and unavailable status without video package')
} finally {
  rmSync(root, { recursive: true, force: true })
}

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { createPetParticipant } from '../packages/pet/dist/index.js'
import { openPetDesktopWindow } from '../packages/pet/dist/desktop-window.js'
import { startPetMicrophone } from '../packages/pet/dist/windows-microphone.js'
import { speechLevels } from '../packages/pet/dist/speech-levels.js'
import { inspectPcmWave } from '../packages/voice/dist/index.js'
import { createCoreStateParticipant } from '../dist/lib/ecosystem-state.js'
import { EcosystemRuntime } from '../dist/lib/ecosystem-runtime.js'
import { createEcosystemSettingsStore } from '../dist/lib/ecosystem-settings-store.js'

using profile = mkdtempDisposableSync(join(tmpdir(), 'psyche-pet-profile-'))
let settingsRoot = profile.path
const settings = createEcosystemSettingsStore(() => settingsRoot)
let characterOwner
const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true,
  desktopPlacementWritable: () => !writesFrozen,
  profileSettings: {
    ...settings,
    write(identity, field, value) {
      settings.write(identity, field, value)
      if (field.key === 'character') characterOwner = identity
    },
  } })
const signals = []
const dialogueModes = []
const audio = []
const mouth = []
const intervals = []
const presence = []
const characters = []
const homes = []
const motions = []
const messages = []
const previews = []
const stickers = []
const inputs = []
async function readInput() {
  const before = inputs.length
  native.probeInput()
  for (let i = 0; i < 60 && inputs.length === before; i++) await setTimeout(50)
  assert.equal(inputs.length, before + 1)
  return inputs.at(-1)
}
let native
let writesFrozen = false
const state = runtime.register(createCoreStateParticipant(() => ({ initialized: true, writesFrozen }), undefined, () => false), true)
await runtime.authorize(state.registrationId, 1)
const positions = []
let placement
const participant = createPetParticipant(options => {
  native = openPetDesktopWindow({ ...options, probe: true, observed: status => signals.push(status),
    observedDialogue: mode => dialogueModes.push(mode), observedAudio: (id, state) => audio.push({ id, state }),
    observedInterval: interval => intervals.push(interval),
    observedMouth: level => mouth.push(level), observedPresence: (mood, activity) => presence.push({ mood, activity }),
    observedHomeScene: visible => homes.push(visible),
    observedCharacter: character => characters.push(character), observedMotion: left => motions.push(left),
    observedMessages: count => messages.push(count), observedPreview: visible => previews.push(visible),
    probeScreens: true, observedPosition: (x, y) => positions.push({ x, y }),
    observedInput: value => inputs.push(value),
    observedSticker: status => stickers.push(status) })
  return native
})
const pet = runtime.service.register({ ...participant, activate(context) {
  placement = context.desktopPlacement
  return participant.activate(context)
} })
async function place(action, expected) {
  const before = positions.length
  native.probePlacement(action)
  for (let elapsed = 0; elapsed < 3000 && positions.length === before; elapsed += 50) await setTimeout(50)
  assert.equal(positions.length, before + 1)
  assert.deepEqual(positions.at(-1), expected)
}
const row = () => runtime.list().find(item => item.id === pet.registrationId)
const controls = () => runtime.settings(row().id, row().instanceId)
const change = (key, value) => runtime.writeSetting(row().id, row().instanceId, row().revision, key, value)
const show = (value) => change('visible', value)

async function waitFor(state) {
  for (let elapsed = 0; elapsed < 6500; elapsed += 50) {
    if (signals.includes(state)) return
    await setTimeout(50)
  }
  assert.fail(`Native window did not apply '${state}'`)
}

try {
  assert.equal(row().status, 'discovered')
  await runtime.authorize(pet.registrationId, row().revision)
  assert.equal((await controls()).fields.find(field => field.key === 'visible').value, false)
  assert.equal(native, undefined)
  if (process.platform === 'win32') {
    const probe = startPetMicrophone(new AbortController().signal, true)
    await probe.ready
    const captured = inspectPcmWave(await probe.finish())
    assert.equal(captured.durationMs, 250)
    assert.equal(captured.sampleRate, 16000)
    await probe.stopped
    const stop = new AbortController()
    const cancelled = startPetMicrophone(stop.signal, true)
    const rejected = assert.rejects(cancelled.recorded, /PET_MICROPHONE_CANCELLED/)
    await cancelled.ready
    stop.abort()
    await rejected
    await cancelled.stopped
    await show(true)
    assert.equal((await controls()).fields.find(field => field.key === 'visible').value, true)
    await waitFor('connected')
    assert.deepEqual(dialogueModes, ['unavailable'])
    assert.equal((await controls()).fields.find(field => field.key === 'reply-preview').value, false)
    assert.deepEqual(characters.at(-1), { name: '小芽', shape: 'sprout' })
    assert.equal((await controls()).fields.find(field => field.key === 'home-scene').value,false)
    await change('character','cloud')
    await show(false)
    await runtime.revoke(pet.registrationId,row().revision)
    await runtime.authorize(pet.registrationId,row().revision)
    assert.equal((await controls()).fields.find(field => field.key === 'character').value,'cloud')
    assert.equal((await controls()).fields.find(field => field.key === 'home-scene').value,false)
    await show(true)
    await change('home-scene',true)
    await change('home-scene',false)
    await change('home-scene',true)
    for (let elapsed = 0; elapsed < 3000 && homes.length < 5; elapsed += 50) await setTimeout(50)
    assert.deepEqual(homes,[false,false,true,false,true])
    native.probeInput({ start: 0, length: 0, text: '手输' })
    native.addDraft('语音一', 'first')
    native.addDraft('语音二', 'first')
    assert.equal((await readInput()).text, '手输\r\n语音一\r\n语音二')
    native.probeInput({ start: 5, length: 1, text: '改' })
    native.probeInput({ start: 0, length: 0, text: '前' })
    native.probeInput({ start: 13, length: 0, text: '尾' })
    native.clearVoiceDraft()
    assert.deepEqual(await readInput(), { text: '前手输改尾', undo: false })
    native.addDraft('原录音', 'old')
    native.addDraft('新录音', 'new')
    assert.equal((await readInput()).text, '前手输改尾\r\n新录音')
    native.clearVoiceDraft()
    native.clearVoiceDraft()
    assert.deepEqual(await readInput(), { text: '前手输改尾', undo: false })
    await change('character', 'cloud')
    assert.equal((await controls()).fields.find(field => field.key === 'character').value, 'cloud')
    const beforeExpired = row().revision
    const changeCharacter = (signal, current) => runtime.writeSetting(
      row().id, row().instanceId, row().revision, 'character', 'sprout', signal, current)
    const checkCloud = async () => {
      assert.equal((await controls()).fields.find(field => field.key === 'character').value, 'cloud')
      assert.equal(settings.readScalar(characterOwner, 'character'), 'cloud')
    }
    await assert.rejects(changeCharacter(AbortSignal.abort()), /ECOSYSTEM_OWNER_RESULT_EXPIRED/)
    await assert.rejects(changeCharacter(undefined, () => false), /ECOSYSTEM_OWNER_RESULT_EXPIRED/)
    assert.equal(row().revision, beforeExpired)
    await checkCloud()
    const owner = new AbortController()
    const pending = changeCharacter(owner.signal)
    assert.ok(row().revision > beforeExpired)
    owner.abort()
    await assert.rejects(pending, /ECOSYSTEM_TASK_CANCELLED/)
    await checkCloud()
    settingsRoot = join(profile.path, 'blocked')
    await writeFile(settingsRoot, 'not a directory')
    await assert.rejects(change('character', 'sprout'), /ECOSYSTEM_SETTING_PERSIST_FAILED/)
    settingsRoot = profile.path
    assert.equal((await controls()).fields.find(field => field.key === 'character').value, 'cloud')
    const example = await readFile(new URL('../packages/pet/characters/moon.psyche-pet.json', import.meta.url), 'utf8')
    native.probeCharacter(example)
    native.probeCharacter(example.replace('#282345', 'file:///etc/passwd'))
    for (let elapsed = 0; elapsed < 6500 && characters.at(-1) !== null; elapsed += 50) await setTimeout(50)
    assert.deepEqual(characters.slice(-3), [{ name: '云猫', shape: 'cat' }, { name: '月兔', shape: 'rabbit' }, null])
    assert.equal((await controls()).fields.find(field => field.key === 'roaming').value, false)
    native.probeMotion()
    await setTimeout(750)
    assert.equal(motions.length, 0)
    await change('roaming', true)
    native.probeMotion()
    for (let elapsed = 0; elapsed < 6500 && motions.length === 0; elapsed += 50) await setTimeout(50)
    assert.equal(motions.length, 1)
    native.showDialogue({ mode: 'running', history: [], note: '' })
    native.probeMotion()
    await setTimeout(750)
    assert.equal(motions.length, 1)
    await change('roaming', false)
    const previousPresence = presence.length
    native.showDialogue({ mode: 'ready', history: [], note: '', presence: { mood: 'bright', activity: 'web-activity' } })
    native.showDialogue({ mode: 'ready', history: [], note: '', presence: { mood: 'quiet', activity: 'responding' } })
    native.showDialogue({ mode: 'unavailable', history: [], note: '' })
    for (let elapsed = 0; elapsed < 6500 && presence.length < previousPresence + 3; elapsed += 50) await setTimeout(50)
    assert.deepEqual(presence.slice(-3), [
      { mood: '当前情绪：明快', activity: '网页活动进行中' },
      { mood: '当前情绪：低缓', activity: '正在回应' },
      { mood: '', activity: '' },
    ])
    native.showDialogue({ mode: 'ready', history: [{ input: '测试', text: '完成' }], note: '',
      preview: { id: randomUUID(), text: '完成' } })
    native.showDialogue({ mode: 'unavailable', history: [], note: '' })
    for (let elapsed = 0; elapsed < 6500 && previews.length < 2; elapsed += 50) await setTimeout(50)
    assert.deepEqual(messages.slice(-2), [2, 0])
    assert.deepEqual(previews, [true, false])
    const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwab8HAAKMAZrgbdgiAAAAAElFTkSuQmCC'
    native.showSticker({ base64: picture, caption: '本地图册' })
    native.showSticker(null)
    for (let elapsed = 0; elapsed < 6500 && stickers.length < 2; elapsed += 50) await setTimeout(50)
    assert.deepEqual(stickers, ['ready', 'hidden'])
    const audioId = randomUUID()
    const wave = Buffer.alloc(6444)
    wave.write('RIFF', 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8)
    wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22)
    wave.writeUInt32LE(8000, 24); wave.writeUInt32LE(16000, 28); wave.writeUInt16LE(2, 32)
    wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40)
    for (let i = 0; i < 2560; i += 2) wave.writeInt16LE(i % 4 === 0 ? 4000 : -4000, 44 + 640 + i)
    const levels = speechLevels(wave)
    assert.equal(levels[0], 0)
    assert.ok(levels[1] > 0)
    assert.equal(levels.at(-1), 0)
    assert.equal(speechLevels(wave.subarray(0, -1)).length, 0)
    native.playAudio(audioId, wave.toString('base64'))
    for (let elapsed = 0; elapsed < 6500 && audio.length === 0; elapsed += 50) await setTimeout(50)
    assert.deepEqual(audio, [{ id: audioId, state: 'loaded' }])
    for (let elapsed = 0; elapsed < 6500 && !mouth.some(level => level > 0); elapsed += 25) await setTimeout(25)
    assert.ok(mouth.some(level => level > 0))
    native.stopAudio()
    for (let elapsed = 0; elapsed < 6500 && mouth.at(-1) !== 0; elapsed += 25) await setTimeout(25)
    assert.equal(mouth.at(-1), 0)
    for (let elapsed = 0; elapsed < 3000 && intervals.at(-1) !== 160; elapsed += 25) await setTimeout(25)
    assert.equal(intervals.at(-1), 160)
    const before = intervals.length
    native.playAudio(randomUUID(), wave.toString('base64'))
    for (let elapsed = 0; elapsed < 3500 && intervals.length < before + 2; elapsed += 25) await setTimeout(25)
    assert.deepEqual(intervals.slice(before, before + 2), [40, 160])
    assert.equal(audio.length, 2)
    assert.equal(mouth.at(-1), 0)
    const home = { x: 1014, y: 900 }
    const left = { x: -900, y: -120 }
    assert.deepEqual(positions[0], home)
    await place({ x: 1400, y: 1010 }, { x: 1050, y: 936 })
    await place({ x: -99999, y: 80000 }, home)
    await place(left, left)
    assert.deepEqual(placement.read(), left)
    assert.equal(placement.save(NaN, 4), false)
    assert.equal(placement.save(0, 1000000), false)
    settingsRoot = join(profile.path, 'blocked')
    assert.equal(placement.save(4, 4), false)
    settingsRoot = join(profile.path, 'separate')
    assert.equal(placement.read(), undefined)
    settingsRoot = profile.path
    writesFrozen = true
    assert.equal(placement.save(8, 8), false)
    await waitFor('write-frozen')
    await show(false)
    await native.stopped
    assert.equal(native.live(), false)
    assert.equal((await controls()).fields.find(field => field.key === 'visible').value, false)
    await show(true)
    assert.deepEqual(positions.at(-1), left)
    await place('unplug', home)
    assert.deepEqual(placement.read(), left)
    const stalePlacement = placement
    await change('reply-preview', true)
    await runtime.revoke(pet.registrationId, row().revision)
    await native.stopped
    assert.equal(native.live(), false)
    await runtime.authorize(pet.registrationId, row().revision)
    writesFrozen = false
    assert.equal(stalePlacement.save(10, 10), false)
    assert.equal(stalePlacement.read(), undefined)
    assert.deepEqual(placement.read(), left)
    await show(true)
    assert.deepEqual(positions.at(-1), left)
    await place('home', home)
    assert.deepEqual(placement.read(), home)
    await show(false)
    assert.deepEqual(Object.fromEntries((await controls()).fields.map(field => [field.key, field.value])),
      { visible: false, character: 'cloud', roaming: false, 'home-scene': true, 'reply-preview': true })
  } else {
    await assert.rejects(show(true), /PET_UNAVAILABLE/)
  }
  console.log('PET desktop development PASS: authorization, real State broker, native window lifecycle and revocation')
} finally {
  await runtime.dispose()
  await native?.close()
}

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { PsycheActivationContext, PsycheEcosystemService, PsycheParticipant, PsychePersonaDialogue,
  PsycheWireValue } from 'dsh-psyche-contract'
import { openPetDesktopWindow, type PetCharacter, type PetDesktopCommand, type PetDialogueView } from './desktop-window.js'
import { startPetMicrophone } from './windows-microphone.js'

const state = { apiVersion: 'state.psyche/v1alpha1', kind: 'State' } as const
const persona = { apiVersion: 'persona.psyche/v1alpha1', kind: 'Persona' } as const
const settings = { apiVersion: 'settings.psyche/v1alpha1', kind: 'SettingsContribution' } as const
const component = 'roxla.psyche-pet'
type NativeWindow = ReturnType<typeof openPetDesktopWindow>
type DesktopWindow = Omit<NativeWindow, 'setHomeScene'> & Partial<Pick<NativeWindow, 'setHomeScene'>>
type DesktopSession = { window: DesktopWindow; abort: AbortController; dialogue: ReturnType<typeof attachDialogue>; timer?: NodeJS.Timeout }
type SpeechPlayback = {
  controller: AbortController
  loading?: { id: string; acknowledge: (status: 'loaded' | 'failed') => void }
}
type Recording = { controller: AbortController; microphone: ReturnType<typeof startPetMicrophone>; state: 'opening' | 'recording' | 'transcribing' }

type DialogueEntry = { input: string; text: string }

function attachDialogue(window: DesktopWindow, context: PsycheActivationContext, openMicrophone: typeof startPetMicrophone,
  recent: WeakMap<AbortSignal, DialogueEntry[]>) {
  let port: PsychePersonaDialogue | null = null
  let pending: { id: string; input: string; text: string; preview: boolean } | null = null
  let history: DialogueEntry[] = []
  let persistent = false
  let note: PetDialogueView['note'] = ''
  let timer: NodeJS.Timeout | undefined
  let closed = false
  let resetting = false
  let speakable: string | null = null
  let audioError = false
  let speech: SpeechPlayback | null = null
  let recording: Recording | null = null
  let microphoneGrant: AbortSignal | null = null
  let draftGrant: string | undefined
  let recordingIssue: 'failed' | 'empty' | null = null
  let presence: PetDialogueView['presence']
  let previewEnabled = false
  let preview: PetDialogueView['preview']
  let stickerGrant: AbortSignal | null = null
  let stickerRequest: AbortController | null = null
  let stickerShown = false
  let stickerState: PetDialogueView['sticker']
  const captureWorkers = new Set<Promise<void>>()
  let previousView = ''
  const render = (mode: PetDialogueView['mode']) => {
    const view: PetDialogueView = { mode,
      history: pending ? [...history, { input: pending.input, text: pending.text }] : history, note,
      ...(presence ? { presence } : {}),
      ...(preview ? { preview } : {}),
      ...(stickerGrant ? { sticker: stickerRequest ? 'loading' : stickerState ?? 'ready' } : {}),
      ...(speakable ? { playback: speech ? 'speaking' : audioError ? 'failed' : 'ready' } : {}),
      ...(microphoneGrant && mode === 'ready' ? { recording: recording?.state ?? recordingIssue ?? 'ready' } : {}) }
    const next = JSON.stringify(view)
    if (next !== previousView) window.showDialogue(view)
    previousView = next
  }
  const stopSpeech = () => {
    const active = speech
    if (!active) return
    speech = null
    active.controller.abort()
    window.stopAudio()
  }
  const stopRecording = () => {
    const active = recording
    recording = null
    active?.controller.abort()
    return active?.microphone.stopped
  }
  const closeSticker = () => {
    stickerRequest?.abort()
    stickerRequest = null
    stickerState = undefined
    if (stickerShown) window.showSticker(null)
    stickerShown = false
  }
  const onStickerRevoked = () => {
    stickerGrant = null
    closeSticker()
    if (!closed) refresh()
  }
  const detachStickerGrant = () => {
    stickerGrant?.removeEventListener('abort', onStickerRevoked)
    stickerGrant = null
    closeSticker()
  }
  const detachRecording = () => {
    microphoneGrant?.removeEventListener('abort', onRecordingRevoked)
    microphoneGrant = null
    void stopRecording()
    recordingIssue = null
    if (draftGrant) window.clearVoiceDraft()
    draftGrant = undefined
  }
  const onRecordingRevoked = () => {
    detachRecording()
    if (!closed) refresh()
  }
  const clear = () => {
    persistent = false
    pending = null; history = []; note = ''; speakable = null; audioError = false
    presence = undefined
    preview = undefined
    detachStickerGrant()
    stopSpeech()
    detachRecording()
  }
  const revoked = () => {
    port?.signal.removeEventListener('abort', revoked)
    port = null
    clear()
    render('unavailable')
  }
  const refresh = () => {
    if (closed) return
    const current = context.personaDialogue?.() ?? null
    if (current?.signal !== port?.signal) {
      revoked()
      port = current
      if (port && !port.signal.aborted) {
        if (!recent.has(port.signal)) {
          const { signal } = port
          recent.set(signal, [])
          signal.addEventListener('abort', () => recent.delete(signal), { once: true })
        }
        history = recent.get(port.signal) ?? []
      }
      port?.signal.addEventListener('abort', revoked, { once: true })
    }
    if (!port || port.signal.aborted) { revoked(); return }
    try {
      const view = port.view(pending?.id)
      const saved = port.recentDialogue?.()
      if (saved) {
        persistent = true
        history = saved.slice(-5)
        recent.set(port.signal, [])
      } else if (persistent) {
        persistent = false
        history = []
      }
      const allowedStickers = port.previewSticker ? port.stickerSignal?.() ?? null : null
      if (allowedStickers !== stickerGrant) {
        detachStickerGrant()
        stickerGrant = allowedStickers
        stickerGrant?.addEventListener('abort', onStickerRevoked, { once: true })
      }
      const capture = view.available && !resetting && !pending && port.transcribeRecording ? port.recordingSignal?.() ?? null : null
      if (capture !== microphoneGrant) {
        detachRecording()
        if (capture && !capture.aborted) {
          microphoneGrant = capture
          capture.addEventListener('abort', onRecordingRevoked, { once: true })
        }
      }
      const turn = view.turn
      presence = view.presence ? { mood: view.presence.mood,
        activity: turn?.state === 'running' ? 'responding' : view.presence.activity === 'web-activity' ? 'web-activity'
          : turn?.state ?? 'idle' } : undefined
      const candidate = view.available && !resetting && turn?.state === 'completed' && turn.text.trim() &&
        port.playbackAvailable?.() && port.synthesizeReply ? turn.id : null
      if (candidate !== speakable) { stopSpeech(); audioError = false; speakable = candidate }
      if (pending && turn?.id === pending.id) {
        if (turn.state === 'running') { pending.text = turn.text; render('running'); return }
        if (turn.state === 'completed') {
          if (!persistent) {
            history = [...history, { input: pending.input, text: turn.text }].slice(-5)
            recent.set(port.signal, history)
          }
          if (pending.preview && previewEnabled && turn.text.trim()) {
            const characters = [...turn.text.trim().replace(/\s+/gu, ' ')]
            preview = { id: turn.id, text: characters.slice(0, 120).join('') + (characters.length > 120 ? '…' : '') }
          }
        } else note = turn.state
        pending = null
      } else if (pending) { pending = null; note = 'failed' }
      render(view.available && !resetting ? 'ready' : 'busy')
    } catch { revoked() }
  }
  const tick = () => {
    if (closed) return
    refresh()
    timer = setTimeout(tick, pending ? 280 : 1000)
    timer.unref()
  }
  return {
    start: tick,
    setPreview(enabled: boolean) {
      previewEnabled = enabled
      if (!enabled) {
        preview = undefined
        if (pending) pending.preview = false
        refresh()
      }
    },
    audio(id: string, status: 'loaded' | 'failed') {
      const loading = speech?.loading
      if (loading?.id === id) loading.acknowledge(status)
    },
    command(command: PetDesktopCommand) {
      if (command.action === 'cancel-recording') {
        if (recording) {
          void stopRecording()
          refresh()
        }
        return
      }
      if (command.action === 'hide-sticker' || command.action === 'sticker-render-failed') {
        closeSticker()
        if (command.action === 'sticker-render-failed') stickerState = 'failed'
        refresh()
        return
      }
      if (command.action === 'hide-preview') {
        preview = undefined
        if (pending) pending.preview = false
        refresh()
        return
      }
      refresh()
      if (closed || !port || port.signal.aborted || resetting) return
      try {
        if (command.action === 'sticker') {
          if (stickerRequest || !stickerGrant || !port.previewSticker) return
          closeSticker()
          const request = new AbortController()
          stickerRequest = request
          const signal = AbortSignal.any([stickerGrant, request.signal])
          refresh()
          void port.previewSticker(signal).then(sticker => {
            if (signal.aborted || stickerRequest !== request) return
            window.showSticker(sticker)
            stickerShown = sticker !== null
            stickerState = sticker ? 'ready' : 'empty'
          }).catch(() => {
            if (stickerRequest === request && !signal.aborted) stickerState = 'failed'
          }).finally(() => {
            if (stickerRequest === request) { stickerRequest = null; refresh() }
          })
          return
        }
        if (command.action === 'stop' || command.action === 'stop-voice') {
          if (command.action === 'stop' && pending) port.cancel(pending.id)
          stopSpeech()
          void stopRecording()
          refresh()
          return
        }
        if (command.action === 'record') {
          if (recording?.state === 'recording') { void recording.microphone.finish().catch(() => {}); return }
          if (recording || captureWorkers.size || !microphoneGrant || !port.transcribeRecording) return
          stopSpeech()
          recordingIssue = null
          const controller = new AbortController()
          const signal = AbortSignal.any([microphoneGrant, controller.signal])
          const transcribe = port.transcribeRecording
          const microphone = openMicrophone(signal)
          captureWorkers.add(microphone.stopped)
          void microphone.stopped.then(() => captureWorkers.delete(microphone.stopped))
          const active: Recording = { controller, microphone, state: 'opening' }
          recording = active
          render('ready')
          signal.addEventListener('abort', () => {
            if (recording === active) { void stopRecording(); refresh() }
          }, { once: true, signal: controller.signal })
          void microphone.ready.then(() => {
            if (recording !== active || signal.aborted) return
            active.state = 'recording'
            refresh()
          }).catch(() => { /* The same worker settles its recording result. */ })
          void microphone.recorded.then(async wave => {
            try {
              if (recording !== active || signal.aborted) return
              active.state = 'transcribing'
              refresh()
              if (recording !== active || signal.aborted) return
              const text = await transcribe(wave, signal)
              if (recording !== active || signal.aborted) return
              if (text) {
                draftGrant ??= randomUUID()
                window.addDraft(text, draftGrant)
              } else recordingIssue = 'empty'
            } finally {
              wave.fill(0)
            }
          }).catch(error => {
            if (recording === active) recordingIssue = error instanceof Error && error.message === 'PET_MICROPHONE_EMPTY' ? 'empty' : 'failed'
          }).finally(() => {
            if (recording === active) { void stopRecording(); refresh() }
          })
          return
        }
        if (command.action === 'speak') {
          if (!speakable || speech || recording || captureWorkers.size || !port.synthesizeReply) return
          const turnId = speakable
          const active: SpeechPlayback = { controller: new AbortController() }
          speech = active
          audioError = false
          render('ready')
          const synthesize = port.synthesizeReply
          const { signal } = active.controller
          const revoked = () => {
            if (speech === active) { stopSpeech(); refresh() }
          }
          let watched: AbortSignal | undefined
          const watch = (grant: AbortSignal) => {
            grant.throwIfAborted()
            if (watched === grant) return
            watched?.removeEventListener('abort', revoked)
            watched = grant
            watched.addEventListener('abort', revoked, { once: true })
          }
          let playingUntil = 0
          const drain = async () => {
            const remaining = Math.ceil(playingUntil - performance.now())
            if (remaining > 0) await delay(remaining, undefined, { signal, ref: false })
            signal.throwIfAborted()
          }
          // SoundPlayer replaces its current buffer. Let synthesis prepare one
          // frame ahead, but wait for the previous frame before sending it.
          const play = async (wave: string, durationMs: number, grant: AbortSignal, streamed: boolean) => {
            watch(grant)
            await drain()
            if (speakable !== turnId || speech !== active) throw new Error('PET_AUDIO_CANCELLED')
            const id = randomUUID()
            const loaded = new Promise<'loaded' | 'failed'>(acknowledge => {
              active.loading = { id, acknowledge }
            })
            const fail = () => active.loading?.acknowledge('failed')
            const timer = setTimeout(fail, 8000)
            timer.unref()
            signal.addEventListener('abort', fail, { once: true })
            try {
              window.playAudio(id, wave)
              if (await loaded !== 'loaded') throw new Error('PET_AUDIO_UNAVAILABLE')
              signal.throwIfAborted()
              playingUntil = performance.now() + durationMs + (streamed ? 5 : 150)
            } finally {
              active.loading = undefined
              clearTimeout(timer)
              signal.removeEventListener('abort', fail)
            }
          }
          const run = async () => {
            let key: string | undefined
            for (let index = 0; ; index++) {
              let frames = 0
              const clip = await synthesize(turnId, signal, index, key, async frame => {
                if (frame.index !== frames) throw new Error('PET_AUDIO_UNAVAILABLE')
                frames++
                await play(frame.wave, frame.durationMs, frame.signal, true)
              })
              signal.throwIfAborted()
              watch(clip.signal)
              if (!frames) await play(clip.wave, clip.durationMs, clip.signal, false)
              if (index + 1 >= (clip.count ?? 1)) break
              key = clip.voiceKey
            }
            await drain()
          }
          void run().catch(() => {
            if (speech === active) audioError = true
          }).finally(() => {
            watched?.removeEventListener('abort', revoked)
            revoked()
          })
          return
        }
        if (command.action === 'reset') {
          port.clearRecentDialogue?.()
          resetting = true
          recent.set(port.signal, [])
          clear()
          render('busy')
          void port.reset().catch(() => { note = 'failed' }).finally(() => { resetting = false; refresh() })
          return
        }
        if (command.action === 'send' && !pending) {
          if (command.draftGrant !== undefined && command.draftGrant !== draftGrant) {
            // A native click can cross the revoke notification in the pipe.
            previousView = ''
            refresh()
            return
          }
          stopSpeech()
          void stopRecording()
          speakable = null
          const { turn } = port.start(command.text)
          if (!turn) return
          preview = undefined
          pending = { id: turn.id, input: command.text, text: '', preview: previewEnabled }
          note = ''
          refresh()
        }
      } catch { note = 'failed'; refresh() }
    },
    async close() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      const previous = port
      revoked()
      try { if (previous && !previous.signal.aborted) await previous.reset() }
      finally { await Promise.all(captureWorkers) }
    },
  }
}

/** The renderer reads runtime state and can open a private Persona conversation after a separate Owner grant. */
export function createPetParticipant(openWindow: (...args:Parameters<typeof openPetDesktopWindow>) => DesktopWindow = openPetDesktopWindow, openMicrophone = startPetMicrophone): PsycheParticipant {
  return {
    manifest: {
      $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
      manifestVersion: '0.15', id: component, name: '心灵桌宠', version: '0.1.12',
      facets: { host: { entry: 'dist/plugin.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }, { name: 'settings.write', scope: 'local-config' },
        { name: 'persona.dialogue', scope: 'own-conversation' }, { name: 'persona.playback', scope: 'own-reply' },
        { name: 'persona.history', scope: 'recent-dialogue' },
        { name: 'persona.recording', scope: 'own-draft' }, { name: 'persona.stickers', scope: 'local-preview' }],
      requires: { contracts: [state, persona] },
      contributes: { 'x-psyche.capabilities': [
        { ...settings, id: `${component}.settings`, name: 'settings', spec: { operations: ['read', 'write'],
          fields: [{ key: 'visible', label: '显示桌面状态窗', group: '窗口', help: '仅控制本次运行的窗口。', type: 'boolean', defaultValue: false },
            { key: 'character', label: '内置角色', group: '外观', type: 'radio', defaultValue: 'sprout', persistent: true, options: [
              { value: 'sprout', label: '小芽' }, { value: 'cloud', label: '云猫' },
            ] },
            { key: 'home-scene', label: '窗边小屋场景', group: '外观', type: 'boolean', defaultValue: false, persistent: true },
            { key: 'roaming', label: '空闲时沿桌面轻移', group: '外观', type: 'boolean', defaultValue: false, persistent: true },
            { key: 'reply-preview', label: '对话窗口聚焦时显示回复气泡', group: '窗口', type: 'boolean', defaultValue: false, persistent: true }] } },
      ] },
    },
    activate(context) {
      let desktop: DesktopSession | null = null
      const recent = new WeakMap<AbortSignal, DialogueEntry[]>()
      let character: PetCharacter = context.initialSettings?.character === 'cloud' ? 'cloud' : 'sprout'
      let homeScene = context.initialSettings?.['home-scene'] === true
      let roaming = context.initialSettings?.roaming === true
      let replyPreview = context.initialSettings?.['reply-preview'] === true
      const close = async (active = desktop) => {
        if (!active || desktop !== active) return
        desktop = null
        active.abort.abort()
        clearTimeout(active.timer)
        try { await active.dialogue.close() } finally { await active.window.close() }
      }
      context.addCleanup(close)

      const start = async (signal: AbortSignal) => {
        if (desktop) return
        if (process.platform !== 'win32') throw new Error('ECOSYSTEM_PET_UNAVAILABLE')
        const window = openWindow({ position: context.desktopPlacement?.read(),
          savePosition: (x, y) => desktop?.window === window && context.desktopPlacement?.save(x, y) === true,
          command: command => desktop?.window === window && desktop.dialogue.command(command),
          observedAudio: (id, status) => { if (desktop?.window === window) desktop.dialogue.audio(id, status) } })
        const active: DesktopSession = { window, abort: new AbortController(), dialogue: attachDialogue(window, context, openMicrophone, recent) }
        desktop = active
        void active.window.stopped.then(() => close(active)).catch(() => {})
        try {
          await active.window.ready
          signal.throwIfAborted()
          context.signal.throwIfAborted()
        } catch {
          if (desktop === active) await close()
          throw new Error('ECOSYSTEM_PET_UNAVAILABLE')
        }
        window.showCharacter(character)
        window.setHomeScene?.(homeScene)
        window.setRoaming(roaming)
        active.dialogue.setPreview(replyPreview)
        active.dialogue.start()
        const poll = async (): Promise<void> => {
          if (desktop !== active || active.abort.signal.aborted) return
          try {
            const value = await context.requestPublic(state, 'snapshot', null, active.abort.signal)
            if (desktop !== active) return
            const snapshot = value as Record<string, PsycheWireValue> | null
            active.window.showState(snapshot?.initialized !== true ? 'offline'
              : snapshot.writesFrozen === true ? 'write-frozen' : 'connected')
          } catch {
            if (desktop === active) active.window.showState('offline')
          }
          if (desktop === active && !active.abort.signal.aborted) {
            active.timer = setTimeout(() => { void poll() }, 2000)
            active.timer.unref()
          }
        }
        void poll()
      }

      return {
        async invoke(call): Promise<PsycheWireValue> {
          call.signal.throwIfAborted()
          if (call.protocol.kind !== settings.kind || call.protocol.apiVersion !== settings.apiVersion) {
            throw new Error('ECOSYSTEM_PET_INVALID_SETTING')
          }
          if (call.operation === 'read' && call.input === null) {
            return { visible: desktop?.window.live() ?? false, character, roaming, 'home-scene': homeScene, 'reply-preview': replyPreview }
          }
          const input = call.input as Record<string, unknown> | null
          if (call.operation === 'write' && input?.key === 'visible' && typeof input.value === 'boolean') {
            if (input.value) await start(call.signal)
            else await close()
            return { visible: desktop?.window.live() ?? false }
          }
          if (call.operation === 'write' && input?.key === 'character' && (input.value === 'sprout' || input.value === 'cloud')) {
            call.saveSetting?.()
            character = input.value
            desktop?.window.showCharacter(character)
            return { character }
          }
          if (call.operation === 'write' && input?.key === 'home-scene' && typeof input.value === 'boolean') {
            call.saveSetting?.()
            homeScene = input.value
            desktop?.window.setHomeScene?.(homeScene)
            return { 'home-scene': homeScene }
          }
          if (call.operation === 'write' && input?.key === 'roaming' && typeof input.value === 'boolean') {
            call.saveSetting?.()
            roaming = input.value
            desktop?.window.setRoaming(roaming)
            return { roaming }
          }
          if (call.operation === 'write' && input?.key === 'reply-preview' && typeof input.value === 'boolean') {
            call.saveSetting?.()
            replyPreview = input.value
            desktop?.dialogue.setPreview(replyPreview)
            return { 'reply-preview': replyPreview }
          }
          throw new Error('ECOSYSTEM_PET_INVALID_SETTING')
        },
      }
    },
  }
}

export const name = 'psyche-pet'
export const inject = ['psycheEcosystem'] as const

export function apply(ctx: { psycheEcosystem: PsycheEcosystemService; effect(setup: () => () => Promise<void>, label?: string): unknown }): void {
  ctx.effect(() => {
    const registration = ctx.psycheEcosystem.register(createPetParticipant())
    return () => registration.dispose()
  }, 'psyche-pet.participant')
}

export default { name, inject, apply }

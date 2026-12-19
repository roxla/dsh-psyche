interface CallVoiceInput { id: string; instanceId: string; key: string }

function callDevicesAvailable(): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(browser.location?.hostname) &&
    typeof browser.navigator?.mediaDevices?.getUserMedia === 'function'
}

// The browser releases each device lock when its tab closes.
function claimCallDevice(kind: 'audio' | 'camera', signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    void navigator.locks.request('psyche:persona-' + kind, { ifAvailable: true }, async lock => {
      signal.throwIfAborted()
      if (!lock) throw new Error('CALL_DEVICE_BUSY')
      resolve()
      await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
    }).catch(reject)
  })
}

async function callPcm(clip: Blob, signal: AbortSignal): Promise<Blob> {
  const decoder = new OfflineAudioContext(1, 1, 16000)
  const audio = await decoder.decodeAudioData(await clip.arrayBuffer())
  const samples = audio.getChannelData(0)
  const count = Math.min(samples.length, 12 * 16000)
  const wave = new Uint8Array(44 + 2 * count)
  const data = new DataView(wave.buffer)
  try {
    signal.throwIfAborted()
    if (count < 4000) throw new Error('SHORT_RECORDING')
    const label = (at: number, text: string) => wave.set(new TextEncoder().encode(text), at)
    label(0, 'RIFF')
    data.setUint32(4, wave.length - 8, true)
    label(8, 'WAVEfmt ')
    data.setUint32(16, 16, true)
    data.setUint16(20, 1, true)
    data.setUint16(22, 1, true)
    data.setUint32(24, 16000, true)
    data.setUint32(28, 32000, true)
    data.setUint16(32, 2, true)
    data.setUint16(34, 16, true)
    label(36, 'data')
    data.setUint32(40, 2 * count, true)
    for (let i = 0; i < count; i++) {
      data.setInt16(44 + i * 2, Math.round(32767 * Math.max(-1, Math.min(1, samples[i]!))), true)
    }
    return new Blob([wave], { type: 'audio/wav' })
  } finally {
    for (let channel = 0; channel < audio.numberOfChannels; channel++) audio.getChannelData(channel).fill(0)
    wave.fill(0)
  }
}

function useCallRelease(ownerKey: CryptoKey, release: () => void, dispose: () => void) {
  React.useEffect(() => {
    ownerSubscribers.add(release)
    document.addEventListener('visibilitychange', release)
    browser.addEventListener('pagehide', release)
    return () => {
      ownerSubscribers.delete(release)
      document.removeEventListener('visibilitychange', release)
      browser.removeEventListener('pagehide', release)
      dispose()
    }
  }, [ownerKey])
}

interface CallDeviceChoice { selected: string; select(id: string): void }

function useCallDevice(kind: 'audioinput' | 'videoinput', busy: boolean, { selected, select }: CallDeviceChoice) {
  const [devices, setDevices] = React.useState([] as MediaDeviceInfo[])
  const label = kind === 'audioinput' ? '麦克风' : '摄像头'
  React.useEffect(() => {
    const media = navigator.mediaDevices
    if (!media.enumerateDevices) return
    let generation = 0
    const refresh = () => {
      const request = ++generation
      void media.enumerateDevices().then(rows => {
        if (generation === request) setDevices(rows.filter(row => row.kind === kind && row.deviceId &&
          row.deviceId !== 'default' && row.deviceId !== 'communications'))
      }).catch(() => { if (generation === request) setDevices([]) })
    }
    refresh()
    media.addEventListener('devicechange', refresh)
    return () => {
      generation++
      media.removeEventListener('devicechange', refresh)
    }
  }, [kind, busy])
  const missing = !!selected && !devices.some((device: MediaDeviceInfo) => device.deviceId === selected)
  const picker = h('label', { className: 'lb-stack' }, label,
    h('select', { className: 'lb-select', value: selected, disabled: busy || (!devices.length && !missing), 'aria-label': label,
      title: devices.find((device: MediaDeviceInfo) => device.deviceId === selected)?.label,
      onChange: (event: any) => select(event.currentTarget.value) },
      h('option', { value: '' }, '系统默认' + label),
      missing ? h('option', { value: selected, disabled: true }, '设备已离线，请重新选择') : null,
      ...devices.map((device: MediaDeviceInfo, index: number) => h('option', { key: device.deviceId, value: device.deviceId },
        device.label || label + ' ' + (index + 1)))))
  return { picker, missing, constraint: selected ? { deviceId: { exact: selected } } : {},
    matches: (track: MediaStreamTrack) => !selected || track.getSettings().deviceId === selected }
}

function CallMicrophone(props: CallDeviceChoice & {
  input: CallVoiceInput; ownerKey: CryptoKey; stopSpeech(): void; setListening(value: boolean): void
  draft: string; setDraft(text: string): void
}): any {
  const [phase, setPhase] = React.useState('idle')
  const microphone = useCallDevice('audioinput', phase !== 'idle', props)
  const [message, setMessage] = React.useState('')
  const [result, setResult] = React.useState('')
  const current = React.useRef(null as AbortController | null)
  const recorder = React.useRef(null as MediaRecorder | null)
  const languages = React.useRef(null as {
    stop: AbortController
    result: Promise<{ recognizers: VoiceRecognizerView[] }>
  } | null)
  const stopProbe = () => {
    languages.current?.stop.abort()
    languages.current = null
  }
  const { id, instanceId } = props.input
  const valid = () => psycheOwnerKey === props.ownerKey && !document.hidden
  const cancel = (notice = '') => {
    current.current?.abort()
    current.current = null
    props.setListening(false)
    setPhase('idle')
    setMessage(notice)
    setResult('')
  }
  useCallRelease(props.ownerKey, () => {
    stopProbe()
    cancel()
  }, () => {
    stopProbe()
    current.current?.abort()
    current.current = null
    props.setListening(false)
  })
  if (typeof MediaRecorder !== 'function' || typeof OfflineAudioContext !== 'function') return null
  const record = async () => {
    if (current.current || !valid() || microphone.missing) return
    props.stopSpeech()
    props.setListening(true)
    setPhase('opening')
    setMessage('正在检查本机识别语言…')
    setResult('')
    const controller = new AbortController()
    current.current = controller
    const { signal } = controller
    const capture = new AbortController()
    const upload = { id: browser.crypto.randomUUID(), signal: controller }
    const check = () => {
      signal.throwIfAborted()
      if (!valid()) throw new Error('CALL_EXPIRED')
    }
    const action = (body: Record<string, unknown>) => {
      check()
      return postLocalAdminJson(ecosystemApi, { id, instanceId, ...body }, signal)
    }
    const discard = () => {
      if (psycheOwnerKey === props.ownerKey) {
        void postLocalAdminJson(ecosystemApi, { action: 'voice-upload-cancel', uploadId: upload.id }).catch(() => {})
      }
    }
    let stream: MediaStream | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const release = () => {
      clearTimeout(timer)
      stream?.getTracks().forEach(track => { track.onended = null })
      if (recorder.current?.state === 'recording') recorder.current.stop()
      recorder.current = null
      stream?.getTracks().forEach(track => track.stop())
      capture.abort()
    }
    signal.addEventListener('abort', release, { once: true })
    browser.addEventListener('blur', () => {
      if (current.current === controller) cancel('窗口失焦，已取消听写。')
    }, { signal: capture.signal })
    try {
      if (browser.navigator?.locks?.request) await claimCallDevice('audio', capture.signal)
      check()
      // A second click can arrive while the local speech worker is still enumerating
      // languages. Only share this read within the mounted Owner and provider instance.
      if (!languages.current) {
        const stop = new AbortController()
        const timeout = setTimeout(() => stop.abort(), 25000)
        const expired = new Promise<never>((_, reject) => {
          stop.signal.addEventListener('abort', () => reject(new Error('PROBE_TIMEOUT')), { once: true })
        })
        const request = postLocalAdminJson(ecosystemApi, { id, instanceId, action: 'voice-recognizers' }, stop.signal)
        const result = Promise.race([request, expired]).finally(() => {
          clearTimeout(timeout)
          if (languages.current?.stop === stop) languages.current = null
        })
        languages.current = { stop, result }
      }
      const { recognizers } = await languages.current.result
      check()
      const engine = recognizers.find((item: VoiceRecognizerView) => /^zh(?:-|$)/iu.test(item.culture)) ?? recognizers[0]
      if (!engine) throw new Error('NO_ENGINE')
      setMessage('请允许这次使用麦克风。')
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...microphone.constraint, channelCount: 1, echoCancellation: true }, video: false })
      check()
      const track = stream.getAudioTracks()[0]
      if (!track || track.readyState !== 'live' || !microphone.matches(track)) throw new Error('NO_MICROPHONE')
      const muted = () => {
        if (current.current === controller) cancel('麦克风已静音，请重新听写。')
      }
      if (track.muted || !track.enabled) return muted()
      track.addEventListener('mute', muted, { signal: capture.signal, once: true })
      track.onended = () => { if (current.current === controller) cancel('麦克风已断开。') }
      const device = new MediaRecorder(stream)
      recorder.current = device
      const clip = await new Promise<Blob>((resolve, reject) => {
        const chunks: Blob[] = []
        device.ondataavailable = event => { if (!signal.aborted) chunks.push(event.data) }
        device.onstop = () => resolve(new Blob(chunks, { type: device.mimeType }))
        device.onerror = () => reject(new Error('RECORDING_FAILED'))
        device.start()
        timer = setTimeout(() => { if (device.state === 'recording') device.stop() }, 12000)
        setPhase('recording')
        setMessage('录音中，最长 12 秒。')
      })
      check()
      if (track.readyState !== 'live' || track.muted || !track.enabled) return muted()
      release()
      setPhase('processing')
      setMessage('正在准备录音…')
      const file = await callPcm(clip, signal)
      signal.addEventListener('abort', discard, { once: true })
      const preview = await uploadVoicePreview(file, { recognizer: engine.name, microphoneKey: props.input.key }, upload, action, setMessage)
      check()
      if (!('text' in preview)) throw new Error('NO_TRANSCRIPT')
      setResult(preview.text)
      setMessage(preview.text ? '请核对识别文字。' : '这段录音中没有识别到语音。')
    } catch (error) {
      if (!signal.aborted) {
        controller.abort()
        setMessage(error instanceof Error && error.message === 'CALL_DEVICE_BUSY' ? '另一个面板正在录音或朗读，请先停止。' :
          error instanceof Error && error.message === 'PROBE_TIMEOUT' ? '检查本机识别语言超时，请重新听写。' :
          error instanceof Error && error.message === 'NO_ENGINE' ? '请先安装本机语音识别语言。' :
          '录音或转写未完成，请检查麦克风权限和本机语音组件。')
      }
    } finally {
      // A permission dialog may finish after cancellation and after the next recording started.
      if (current.current !== controller) stream?.getTracks().forEach(track => track.stop())
      if (current.current === controller) {
        release()
        current.current = null
        setPhase('idle')
        props.setListening(false)
      }
    }
  }
  const combined = props.draft ? props.draft + '\n' + result : result
  return h('div', { className: 'lb-stack' },
    microphone.picker,
    h('div', { className: 'lb-action-group' },
      phase === 'idle' ? uiButton('麦克风听写', () => { void record() }, { disabled: microphone.missing }) : null,
      phase === 'recording' ? uiButton('完成录音', () => {
        if (recorder.current?.state === 'recording') recorder.current.stop()
      }) : null,
      phase !== 'idle' ? uiButton('取消听写', () => cancel()) : null),
    message ? h('div', { className: 'lb-help', role: 'status' }, message) : null,
    result ? h('label', { className: 'lb-stack' }, '本机听写',
      h('textarea', { className: 'lb-input', rows: 2, value: result,
        onChange: (event: any) => setResult(event.currentTarget.value) })) : null,
    result ? h('div', { className: 'lb-action-group' },
      uiButton('填入消息', () => { if (valid()) props.setDraft(combined); cancel() },
        { disabled: !result.trim() || combined.length > 1200 }),
      uiButton('丢弃听写', () => cancel()),
      combined.length > 1200 ? h('span', { className: 'lb-help' }, '请将消息缩短至 1200 字以内。') : null) : null)
}

function CallCamera(props: CallDeviceChoice & { ownerKey: CryptoKey; draft: string; send(text: string): void }): any {
  const video = React.useRef(null as HTMLVideoElement | null)
  const active = React.useRef(null as AbortController | null)
  const [open, setOpen] = React.useState(false)
  const camera = useCallDevice('videoinput', open, props)
  const [notice, setNotice] = React.useState('')
  const [hint, setHint] = React.useState(null as {
    text: string; localChange: string; at: number; track: MediaStreamTrack
  } | null)
  const current = () => psycheOwnerKey === props.ownerKey && !document.hidden
  const stop = (message = '') => {
    active.current?.abort()
    active.current = null
    setHint(null)
    setOpen(false)
    setNotice(message)
  }
  useCallRelease(props.ownerKey, () => stop(), () => {
    active.current?.abort()
    active.current = null
  })
  const start = async () => {
    const preview: HTMLVideoElement | null = video.current
    if (!current() || active.current || !preview || camera.missing) return
    const controller = new AbortController()
    const { signal } = controller
    active.current = controller
    setOpen(true)
    setNotice('正在等待摄像头画面…')
    browser.addEventListener('blur', () => stop('窗口失焦，已关闭摄像头。'), { signal })
    const disconnected = () => {
      if (!signal.aborted) stop('摄像头画面不可用，仍可使用文字或已授权的听写。')
    }
    try {
      if (browser.navigator?.locks?.request) await claimCallDevice('camera', signal)
      if (signal.aborted || !current()) return disconnected()
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { ...camera.constraint, width: { ideal: 480 }, height: { ideal: 270 }, frameRate: { ideal: 10 } }, audio: false
      })
      if (signal.aborted) { stream.getTracks().forEach(track => track.stop()); return }
      const track = stream.getVideoTracks()[0]
      let timer: ReturnType<typeof setInterval> | undefined
      signal.addEventListener('abort', () => {
        clearInterval(timer)
        stream.getTracks().forEach(item => item.stop())
        preview.srcObject = null
      }, { once: true })
      if (!current() || !track || track.readyState !== 'live' || !camera.matches(track)) return disconnected()
      track.addEventListener('ended', disconnected, { once: true, signal })
      track.addEventListener('mute', disconnected, { once: true, signal })
      preview.srcObject = stream
      preview.addEventListener('pause', () => {
        if (preview.paused && preview.srcObject === stream) disconnected()
      }, { signal })
      const canvas = document.createElement('canvas')
      canvas.width = 16
      canvas.height = 9
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) return disconnected()
      let previousFrame = -1
      let last = performance.now()
      // A 4 × 3 grid of averages, kept only for the lifetime of this preview.
      const previous = new Float32Array(12)
      signal.addEventListener('abort', () => previous.fill(0), { once: true })
      let previousBrightness: number | undefined
      const measure = () => {
        if (signal.aborted) return
        const now = performance.now()
        if (!current() || preview.srcObject !== stream || track.readyState !== 'live' ||
            track.muted || now - last > 2000) return disconnected()
        const frame = preview.getVideoPlaybackQuality?.().totalVideoFrames ?? preview.currentTime
        if (preview.paused || preview.readyState < 2 || !frame || frame <= previousFrame) return
        last = now
        previousFrame = frame
        try {
          context.drawImage(preview, 0, 0, canvas.width, canvas.height)
          const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
          const { brightness, localChange } = measureCallPreview(pixels, previous, previousBrightness)
          const change = brightness - (previousBrightness ?? brightness)
          previousBrightness = brightness
          const light = brightness < 64 ? '较暗' : brightness > 185 ? '较亮' : '亮度适中'
          const trend = Math.abs(change) < 24 ? '' : change > 0 ? '，刚刚变亮' : '，刚刚变暗'
          setNotice('')
          setHint({ text: '摄像头画面' + light + trend, localChange, at: now, track })
        } catch { disconnected() }
        finally { context.clearRect(0, 0, canvas.width, canvas.height) }
      }
      timer = setInterval(measure, 500)
      await preview.play()
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof Error && error.message === 'CALL_DEVICE_BUSY') stop('另一个面板正在使用摄像头。')
      else disconnected()
    }
  }
  const combined = hint ? props.draft.trim() + '\n〔本机光线提示，仅含亮度〕' + hint.text : ''
  const share = () => {
    const preview: HTMLVideoElement | null = video.current
    if (!hint || !active.current || !current() || !preview || preview.paused || preview.readyState < 2 ||
        !(preview.srcObject instanceof MediaStream) || preview.srcObject.getVideoTracks()[0] !== hint.track ||
        hint.track.readyState !== 'live' || hint.track.muted || performance.now() - hint.at > 2000) {
      stop('画面提示已过期，请重新开启摄像头。')
      return
    }
    stop()
    props.send(combined)
  }
  return h('div', { className: 'lb-stack' },
    camera.picker,
    h('div', { className: 'lb-action-group' }, open ? uiButton('关闭摄像头', () => stop()) :
      uiButton('开启本机摄像头', () => { void start() }, { disabled: camera.missing })),
    h('video', { ref: video, muted: true, playsInline: true, disablePictureInPicture: true,
      'aria-label': '摄像头本机预览', style: { display: open ? 'block' : 'none', width: '100%', maxWidth: '360px', borderRadius: '8px' } }),
    notice ? h('div', { role: 'status', className: 'lb-help' }, notice) : null,
    hint ? h('div', { className: 'lb-stack' },
      h('div', null, hint.text),
      hint.localChange ? h('div', { className: 'lb-help' }, hint.localChange) : null,
      h('div', { className: 'lb-help' }, '画面仅在本机预览。选择附带提示时，以上亮度文字会随消息进入对话。'),
      uiButton('附带亮度提示发送', share, { disabled: !props.draft.trim() || combined.length > 1200 })) : null)
}

/** Compare 16 × 9 luminance samples after subtracting the overall exposure change. */
function measureCallPreview(pixels: Uint8ClampedArray, previous: Float32Array, previousBrightness?: number) {
  const regions = new Float32Array(12)
  let total = 0
  try {
    for (let y = 0; y < 9; y++) {
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 4
        const luminance = pixels[i]! * .2126 + pixels[i + 1]! * .7152 + pixels[i + 2]! * .0722
        const region = Math.floor(y / 3) * 4 + Math.floor(x / 4)
        regions[region] = regions[region]! + luminance / 12
        total += luminance
      }
    }
    const brightness = total / 144
    let localChange = ''
    if (previousBrightness !== undefined) {
      const exposure = brightness - previousBrightness
      let changed = 0
      let peak = 0
      let strongest = 0
      for (let i = 0; i < regions.length; i++) {
        const delta = Math.abs(regions[i]! - previous[i]! - exposure)
        if (delta < 24) continue
        changed++
        if (delta > peak) {
          peak = delta
          strongest = i
        }
      }
      if (changed >= 6) localChange = '本机预览中多处画面发生变化'
      else if (changed) {
        const row = ['上部', '中部', '下部'][Math.floor(strongest / 4)]
        const side = strongest % 4 < 2 ? '左' : '右'
        localChange = `本机预览中${side}侧${row}变化明显`
      }
    }
    previous.set(regions)
    return { brightness, localChange }
  } finally {
    regions.fill(0)
    pixels.fill(0)
  }
}

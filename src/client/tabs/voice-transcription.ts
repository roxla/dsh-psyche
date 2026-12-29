async function uploadVoicePreview(file: Blob, purpose: Record<string, unknown>,
  upload: { id: string; signal: AbortController }, action: (body: Record<string, unknown>) => Promise<any>,
  status: (message: string) => void): Promise<VoiceTranscriptionView | VoiceCloneView> {
  const { signal } = upload.signal
  signal.throwIfAborted()
  const opened = await action({ action: 'voice-upload-begin', uploadId: upload.id, ...purpose, size: file.size })
  signal.throwIfAborted()
  let offset = opened.received
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw new Error('ECOSYSTEM_VOICE_UPLOAD_CONFLICT')
  while (offset < file.size) {
    const bytes = new Uint8Array(await file.slice(offset, offset + 24_000).arrayBuffer())
    let chunk: string
    try {
      signal.throwIfAborted()
      chunk = browser.btoa(String.fromCharCode(...bytes))
    } finally { bytes.fill(0) }
    const append = await action({ action: 'voice-upload-append', uploadId: upload.id, offset, chunk })
    signal.throwIfAborted()
    if (!bytes.length || append.received !== offset + bytes.length) throw new Error('ECOSYSTEM_VOICE_UPLOAD_CONFLICT')
    offset = append.received
    status(`正在准备音频 · ${Math.round(offset * 100 / file.size)}%`)
  }
  status(purpose.purpose === 'clone' ? '正在本机生成复刻试听…' : '正在本机识别…')
  const preview: VoiceTranscriptionView | VoiceCloneView = await action({ action: 'voice-upload-finish', uploadId: upload.id })
  signal.throwIfAborted()
  return preview
}

interface VoiceRecognizerView { name: string; culture: string }
interface VoiceTranscriptionView {
  text: string
  durationMs: number
  segments: { text: string; startMs: number; durationMs: number; confidence: number }[]
}
interface VoiceCloneView { wave: string; durationMs: number }

interface VoiceProfileView {
  revision: string | null
  state: 'empty' | 'enabled' | 'disabled' | 'revoked' | 'unavailable'
  providerAvailable: boolean
  daily?: boolean
  dailyCurrent?: boolean
  modelChanged?: boolean
  sample?: 'ready' | 'missing' | 'changed' | null
  label?: string | null
  durationMs?: number | null
}

function VoiceProfileSection({ id, instanceId, voiceRevision }: { id: string; instanceId: string; voiceRevision?: number }): any {
  const [profile, setProfile]: [VoiceProfileView | null, (value: VoiceProfileView | null) => void] = React.useState(null)
  const [candidate, setCandidate] = React.useState(null as { token: string; label: string; durationMs: number } | null)
  const [authorized, setAuthorized] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [picking, setPicking] = React.useState(false)
  const [engineReady, setEngineReady] = React.useState(false)
  const [playing, setPlaying] = React.useState(false)
  const [wave, setWave] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [text, setText] = React.useState('你好，这是当前声音档案的试听。')
  const currentPick = React.useRef(null as { token: string | null } | null)
  const audio = React.useRef(null as HTMLAudioElement | null)
  const previewEpoch = React.useRef(0)
  const previewActive = React.useRef('')
  const alive = React.useRef(true)
  const post = (action: string, body: Record<string, unknown> = {}) =>
    postLocalAdminJson('/api/psyche/ecosystem', { action: `voice-profile-${action}`, id, instanceId, voiceRevision, ...body })
  const cancelPick = () => {
    const active = currentPick.current
    currentPick.current = null
    if (active?.token) void post('cancel', { token: active.token }).catch(() => {})
    if (alive.current) { setCandidate(null); setPicking(false); setAuthorized(false) }
  }
  const stopPreview = () => {
    audio.current?.pause()
    previewEpoch.current++
    const previewId = previewActive.current
    if (previewId) {
      previewActive.current = ''
      void post('stop', { previewId }).catch(() => {})
    }
    if (alive.current) { setWave(''); setPlaying(false) }
  }
  React.useLayoutEffect(() => {
    alive.current = true
    return () => { alive.current = false; cancelPick(); stopPreview() }
  }, [])
  const update = (action: string, body?: Record<string, unknown>) => {
    if (saving) return
    setSaving(true)
    setNotice('')
    stopPreview()
    const check = action === 'view' && id && instanceId
      ? postLocalAdminJson('/api/psyche/ecosystem', { action: 'voice-clone-status', id, instanceId, voiceRevision }).then(result => result.ready === true, () => false)
      : Promise.resolve(engineReady)
    void Promise.all([post(action, body), check]).then(([result, ready]) => {
      if (!alive.current) return
      setProfile(result.profile)
      setEngineReady(ready)
      if (action === 'save' || action === 'change') {
        currentPick.current = null
        setCandidate(null)
        setAuthorized(false)
        setPicking(false)
      }
    }).catch((error: unknown) => {
      if (!alive.current) return
      const code = error instanceof Error ? error.message : ''
      setNotice(code === 'ECOSYSTEM_VOICE_PROFILE_CONFLICT' ? '档案已经更新，请重新读取。' : '档案操作未完成，请检查授权和参考文件。')
    }).finally(() => { if (alive.current) setSaving(false) })
  }
  const select = () => {
    if (currentPick.current || saving || !profile || !engineReady) return
    const active = { token: null as string | null }
    currentPick.current = active
    setPicking(true)
    setAuthorized(false)
    setNotice('')
    void (async () => {
      const selected = await post('pick')
      active.token = selected.token
      const token = selected.token
      if (currentPick.current !== active) { await post('cancel', { token }).catch(() => {}); return }
      while (currentPick.current === active && alive.current) {
        const status = await post('poll', { token })
        if (currentPick.current !== active || !alive.current) return
        if (status.state === 'selected') {
          setCandidate({ token, label: status.label, durationMs: status.durationMs })
          return
        }
        if (status.state !== 'pending') {
          currentPick.current = null
          if (status.state !== 'cancelled') setNotice('无法使用该参考文件。请选择 1 至 12 秒、最多 1 MB 的 16 位 PCM WAV。')
          return
        }
        await new Promise<void>(resolve => { browser.setTimeout(resolve, 750) })
      }
    })().catch(() => {
      if (alive.current && currentPick.current === active) {
        cancelPick()
        setNotice('文件选择已过期或本机选择器不可用。')
      }
    }).finally(() => { if (alive.current && (!currentPick.current || currentPick.current === active)) setPicking(false) })
  }
  const preview = () => {
    if (previewActive.current || !profile?.revision || !text.trim()) return
    const epoch = ++previewEpoch.current
    const previewId = browser.crypto.randomUUID()
    previewActive.current = previewId
    setPlaying(true)
    setWave('')
    setNotice('')
    void post('preview', { revision: profile.revision, text, previewId }).then((result: VoiceCloneView) => {
      if (alive.current && previewEpoch.current === epoch) setWave(result.wave)
    }).catch(() => {
      if (alive.current && previewEpoch.current === epoch) setNotice('档案试听未完成，请检查参考文件和本机复刻引擎。')
    }).finally(() => {
      if (previewEpoch.current === epoch) {
        previewActive.current = ''
        if (alive.current) setPlaying(false)
      }
    })
  }
  const stateLabel = { empty: '尚未保存', enabled: '已启用', disabled: '已停用', revoked: '已撤回授权', unavailable: '当前身份无法使用' }
  const sampleLabel = { ready: '参考文件已核对', missing: '参考文件无法打开', changed: '参考文件已变化，请重新授权' }
  const change = (transition: string) => update('change', { revision: profile?.revision, transition })
  return h('details', { className: 'lb-details' }, h('summary', null, '声音档案'), h('div', { className: 'lb-stack' },
    h('div', { className: 'lb-action-group' }, uiButton('读取档案', () => update('view'), { disabled: saving }),
      profile && engineReady ? uiButton(profile.label ? '更换参考文件' : '选择参考文件', select, { disabled: saving || picking || Boolean(candidate) }) : null,
      picking || candidate ? uiButton('取消选择', cancelPick, { disabled: saving }) : null),
    profile ? h('p', { className: 'lb-help', role: 'status', style: { overflowWrap: 'anywhere' } },
      [stateLabel[profile.state], profile.label, profile.sample && sampleLabel[profile.sample],
        !engineReady && '本机复刻引擎未就绪'].filter(Boolean).join(' · ')) : null,
    candidate ? h('div', { className: 'lb-stack' },
      h('span', { style: { overflowWrap: 'anywhere' } }, `${candidate.label} · ${(candidate.durationMs / 1000).toFixed(1)} 秒`),
      h('label', null, h('input', { type: 'checkbox', checked: authorized, disabled: saving,
        onChange: (event: any) => setAuthorized(event.currentTarget.checked) }), ' 我授权将此参考文件用于这个声音档案的本机复刻'),
      uiButton('保存声音档案', () => update('save', { token: candidate.token, revision: profile?.revision ?? null, referenceAuthorized: authorized }),
        { disabled: !authorized || saving })) : null,
    profile?.revision ? h('div', { className: 'lb-action-group' },
      profile.state === 'enabled' ? uiButton('停用档案', () => change('disable'), { disabled: saving }) : null,
      profile.state === 'disabled' ? uiButton('启用档案', () => change('enable'), { disabled: saving || profile.sample !== 'ready' }) : null,
      profile.state === 'enabled' || profile.state === 'disabled' ? uiButton('撤回音色授权', () => change('revoke'), { disabled: saving }) : null,
      uiButton('删除档案', () => change('delete'), { disabled: saving })) : null,
    profile?.state === 'enabled' ? h('div', { className: 'lb-stack' },
      h('span', { className: 'lb-help' }, profile.daily
        ? profile.modelChanged ? '模型或引擎版本已变化，请重新授权此档案。'
          : profile.dailyCurrent && engineReady ? '日常朗读使用本机复刻档案。每个渠道仍需单独开启语音。'
          : '复刻档案暂不可用。请核对参考文件和引擎，切回系统声音后可重新授权。'
        : '档案仅供试听。日常朗读使用系统声音。'),
      profile.modelChanged ? uiButton('重新授权当前模型', () => change('use-daily'),
        { disabled: saving || !engineReady || profile.sample !== 'ready' }) : null,
      uiButton(profile.daily ? '切回系统声音' : '授权桌面、桌宠和 QQ 使用此音色',
        () => change(profile.daily ? 'preview-only' : 'use-daily'),
        { disabled: saving || (!profile.daily && (!engineReady || profile.sample !== 'ready')) })) : null,
    profile?.state === 'enabled' && profile.sample === 'ready' && profile.providerAvailable && engineReady ?
      h('form', { className: 'lb-stack', onSubmit: (event: any) => { event.preventDefault(); preview() } },
        h('label', { className: 'lb-stack' }, '档案试听文字', h('textarea', { className: 'lb-input', value: text,
          required: true, rows: 2, maxLength: 72, disabled: saving || playing, onChange: (event: any) => setText(event.currentTarget.value) })),
        h('div', { className: 'lb-action-group' }, h('button', { type: 'submit', className: 'lb-button lb-button-primary',
          disabled: playing || saving || !text.trim() }, '试听当前档案'),
        playing ? uiButton('停止试听', stopPreview) : null)) : null,
    wave ? h('audio', { ref: audio, src: `data:audio/wav;base64,${wave}`, controls: true, preload: 'none', style: { width: '100%' }, 'aria-label': '声音档案试听' }) : null,
    notice ? h('p', { className: 'lb-help', role: 'status' }, notice) : null))
}

function VoiceFilePreviewSection({ id, instanceId, voiceRevision, mode, canPreload, canInspect }: {
  id: string; instanceId: string; voiceRevision: number; mode: 'transcribe' | 'clone'; canPreload?: boolean; canInspect?: boolean
}): any {
  const cloning = mode === 'clone'
  const [recognizers, setRecognizers]: [VoiceRecognizerView[], (value: VoiceRecognizerView[]) => void] = React.useState([])
  const [recognizer, setRecognizer] = React.useState('')
  const [file, setFile] = React.useState(null as File | null)
  const [result, setResult]: [VoiceTranscriptionView | VoiceCloneView | null,
    (value: VoiceTranscriptionView | VoiceCloneView | null) => void] = React.useState(null)
  const [engineReady, setEngineReady] = React.useState(false)
  const [authorized, setAuthorized] = React.useState(false)
  const [performanceText, setPerformanceText] = React.useState('')
  const [cloneText, setCloneText] = React.useState('你好，这是心灵的本机语音试听。')
  const [busy, setBusy] = React.useState(false)
  const [status, setStatus] = React.useState('')
  const [error, setError] = React.useState('')
  const active = React.useRef(null as { id: string; signal: AbortController } | null)
  const alive = React.useRef(true)
  const action = (body: Record<string, unknown>) => postLocalAdminJson('/api/psyche/ecosystem', { id, instanceId, voiceRevision, ...body })
  const cancel = () => {
    const upload = active.current
    if (!upload || upload.signal.signal.aborted) return
    upload.signal.abort()
    void action({ action: 'voice-upload-cancel', uploadId: upload.id }).catch(() => {})
  }
  React.useEffect(() => {
    alive.current = true
    return () => { alive.current = false; cancel() }
  }, [])
  const load = (operation: 'probe' | 'preload' | 'state' | 'release' = 'probe') => {
    const preload = operation === 'preload'
    const inspect = operation === 'state' || operation === 'release'
    setError('')
    setBusy(true)
    setStatus(preload ? '正在校验并加载本机模型…' : '')
    setPerformanceText('')
    if (cloning && !inspect) setEngineReady(false)
    const request = operation === 'probe' ? (cloning ? 'voice-clone-status' : 'voice-recognizers') : 'voice-model-' + operation
    void action({ action: request }).then(payload => {
      if (!alive.current) return
      if (cloning) {
        if (!inspect) setEngineReady(payload.ready === true)
        const data = payload.diagnostics
        if (data) {
          const last = data.last
          const state = data.busy ? '进程忙碌' : data.loaded ? '模型已加载' : data.resident ? '进程已启动' : '进程未驻留'
          const failure = data.failure === 'timeout' ? '上次超时' : data.failure === 'cancelled' ? '上次取消'
            : data.failure ? '上次运行失败' : ''
          setPerformanceText([
            state, '进程启动 ' + data.starts + ' 次', '已生成 ' + data.generations + ' 次', failure,
            data.preloadMs != null && '预热加载 ' + data.preloadMs + ' ms',
            last && (last.warm ? '最近一次热启动' : '最近一次冷启动'),
            last?.loadMs != null && !last.warm && '模型加载 ' + last.loadMs + ' ms',
            last?.cpuMs != null && '进程 CPU 时间 ' + last.cpuMs + ' ms',
            last?.rssBytes != null && '生成后驻留 ' + (last.rssBytes / 1048576).toFixed(1) + ' MiB',
            last?.peakRssBytes != null && '进程驻留峰值 ' + (last.peakRssBytes / 1048576).toFixed(1) + ' MiB',
            last && '首个音频块 ' + last.firstPcmMs + ' ms',
            last?.firstSignalMs != null && '首个非静音块 ' + last.firstSignalMs + ' ms',
            last && '总耗时 ' + last.totalMs + ' ms',
            last && '等待消费 ' + last.consumerMs + ' ms',
            last && last.chunks + ' 片音频共 ' + last.durationMs + ' ms',
            last?.durationMs && '端到端实时率 ' + (last.totalMs / last.durationMs).toFixed(2),
          ].filter(Boolean).join(' · '))
        }
        if (inspect) return
        if (payload.ready) {
          setStatus(preload && data?.loaded ? '模型已加载，空闲 30 秒后释放。' : 'MOSS CPU 引擎已就绪。')
        } else if (payload.issues?.length) {
          setStatus('请检查以下配置的绝对路径及文件，修正后重新加载语音插件。' + payload.issues.join('、'))
        } else {
          setStatus(payload.reason === 'not-configured' ? '尚未配置 MOSS CPU 引擎。' :
            'MOSS CPU 引擎不可用，请检查 Python 环境和模型文件。')
        }
        return
      }
      setRecognizers(payload.recognizers)
      const first = payload.recognizers.find((item: VoiceRecognizerView) => item.culture === 'zh-CN') ?? payload.recognizers[0]
      setRecognizer(first?.name ?? '')
      setStatus(first ? '' : '本机没有可用的语音识别语言。')
    }).catch(() => {
      if (!alive.current) return
      setStatus('')
      if (operation === 'release') {
        setError('未确认进程已释放，请待当前任务结束后刷新状态。')
        return
      }
      setError(preload ? '预热失败，请检查引擎状态，待当前任务结束后重试。' :
        cloning ? '未能查询本机复刻引擎。' : '未能读取本机识别语言。')
    })
      .finally(() => { if (alive.current) setBusy(false) })
  }
  const preview = () => {
    if (busy || active.current || !file || (cloning ? !engineReady || !authorized || !cloneText.trim() : !recognizer)) return
    if (file.size < 44 || file.size > 1_000_000) { setError('请选择大小在 1 MB 以内的 PCM WAV 音频。'); return }
    const upload = { id: browser.crypto.randomUUID(), signal: new AbortController() }
    active.current = upload
    setResult(null)
    if (cloning) setAuthorized(false)
    setError('')
    setBusy(true)
    setStatus('正在读取音频…')
    const { signal } = upload.signal
    void (async () => {
      const purpose = cloning ? { purpose: 'clone', text: cloneText, referenceAuthorized: authorized } : { recognizer }
      const preview = await uploadVoicePreview(file, purpose, upload, action, message => {
        if (alive.current) setStatus(message)
      })
      if (!alive.current) return
      setResult(preview)
      setStatus('text' in preview && !preview.text ? '这段音频中没有识别到语音。' : '')
    })().catch((cause: unknown) => {
      const stopped = signal.aborted
      if (!stopped) cancel()
      if (!alive.current) return
      setStatus(stopped ? '已停止。' : '')
      if (stopped) return
      const code = cause instanceof Error ? cause.message : ''
      if (cloning) {
        setError(code === 'ECOSYSTEM_VOICE_INVALID_REQUEST' ? '参考音频须为 1 至 12 秒的 16 位 PCM WAV。'
          : code === 'ECOSYSTEM_VOICE_TIMEOUT' ? '复刻预览超时，请缩短试听文字。' : '复刻试听未完成，请检查引擎或缩短试听文字。')
      } else setError(code === 'ECOSYSTEM_VOICE_INVALID_REQUEST' ? '请上传时长不超过 30 秒的单声道 PCM WAV 音频。'
        : code === 'ECOSYSTEM_VOICE_TIMEOUT' ? '本机识别超时，请尝试较短的片段。' : '识别未完成，请刷新系统语言后重试。')
    }).finally(() => {
      if (signal.aborted) void action({ action: 'voice-upload-cancel', uploadId: upload.id }).catch(() => {})
      if (active.current === upload) active.current = null
      if (alive.current) setBusy(false)
    })
  }

  const transcript = result && 'segments' in result && result.text ? result : null
  return h('details', { className: 'lb-details' }, h('summary', null, cloning ? '本机声音复刻试听' : '本机语音识别'),
    h('div', { className: 'lb-stack' }, h('div', { className: 'lb-action-group' },
      uiButton(cloning ? '检查 MOSS CPU 引擎' : '读取系统识别语言', () => load(), { disabled: busy }),
      cloning && canPreload ? uiButton('预热本机模型', () => load('preload'), { disabled: busy }) : null,
      canInspect ? uiButton('刷新进程状态', () => load('state'), { disabled: busy }) : null,
      canInspect ? uiButton('释放空闲模型', () => load('release'), { disabled: busy }) : null),
    cloning && performanceText ? h('p', { className: 'lb-help' }, performanceText) : null,
    (cloning ? engineReady : recognizers.length > 0) ? h('form', { className: 'lb-stack', onSubmit: (event: any) => { event.preventDefault(); preview() } },
      cloning ? h('label', { className: 'lb-stack' }, '试听文字', h('textarea', { className: 'lb-input', value: cloneText,
        required: true, rows: 2, maxLength: 72, disabled: busy,
        onChange: (event: any) => { setCloneText(event.currentTarget.value); setResult(null) } })) :
      h('label', { className: 'lb-stack' }, '识别语言', h('select', { className: 'lb-select', value: recognizer, disabled: busy,
        onChange: (event: any) => setRecognizer(event.currentTarget.value) }, ...recognizers.map(item =>
        h('option', { key: item.name, value: item.name }, `${item.culture} · ${item.name}`)))),
      h('label', { className: 'lb-stack' }, cloning ? '参考音频（16 位 PCM WAV，1 至 12 秒，最多 1 MB）' :
        '音频（PCM WAV，最多 1 MB 和 30 秒）', h('input', { className: 'lb-input', type: 'file',
        accept: '.wav,audio/wav,audio/x-wav', disabled: busy, onChange: (event: any) => {
          setFile(event.currentTarget.files?.[0] ?? null)
          setResult(null)
          setAuthorized(false)
        } })),
      cloning ? h('label', null, h('input', { type: 'checkbox', checked: authorized, disabled: busy || !file,
        onChange: (event: any) => { setAuthorized(event.currentTarget.checked); setResult(null) } }),
      ' 我有权将这段音频用于本次本机复刻试听') : null,
      h('div', { className: 'lb-action-group' }, h('button', { type: 'submit', className: 'lb-button lb-button-primary',
        disabled: busy || !file || (cloning && (!authorized || !cloneText.trim())) }, cloning ? '生成复刻试听' : '识别音频'),
        busy && active.current ? uiButton(cloning ? '停止生成' : '停止识别', cancel) : null)) : null,
    status ? h('p', { className: 'lb-help', role: 'status' }, status) : null,
    error ? h('div', { className: 'lb-alert', role: 'alert' }, error) : null,
    transcript ? h('div', { className: 'lb-stack' }, h('label', { className: 'lb-stack' }, '识别文本',
      h('textarea', { className: 'lb-input', value: transcript.text, rows: 4, readOnly: true })),
      h('details', null, h('summary', null, '识别片段'), h('ol', null, ...transcript.segments.map(segment =>
        h('li', { key: segment.startMs }, `${(segment.startMs / 1000).toFixed(1)} 秒 · ${segment.text}`))))) : null,
    result && 'wave' in result ? h('audio', { src: `data:audio/wav;base64,${result.wave}`, controls: true,
      preload: 'none', style: { width: '100%' }, 'aria-label': '本机复刻试听' }) : null))
}

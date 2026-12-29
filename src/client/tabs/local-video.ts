interface LocalVideoInfoView {
  durationMs: number; width: number; height: number; videoCodec: string; audioCodec: string | null; averageFps: number | null
}
interface LocalVideoImageView { requestedMs: number; atMs: number; format: 'image/jpeg'; image: string }
interface LocalVideoInterest { intentionId: string; revision: number; decisionId: number; statement: string }
interface LocalVideoSelectionView { expiresAt: number; selection?: { count: number; matches: string[] }; source: { label: string }; metadata: LocalVideoInfoView }
interface AudioSelection { item: LocalVideoTranscriptView; include: boolean }
interface LocalVideoTranscriptView {
  requestedFromMs: number; requestedToMs: number
  transcriptId: string; text: string; fromMs: number; toMs: number; recognizer: VoiceRecognizerView
  segments: { startMs: number; durationMs: number; text: string; confidence: number }[]
  corrections?: { startMs: number; text: string }[]
}
function audioReceiptSelection(clips: AudioSelection[]) {
  const selected = clips.filter(row => row.include).map(row => row.item).sort((a,b) => a.fromMs - b.fromMs)
  let end = 0
  let durationMs = 0
  for (const item of selected) {
    durationMs += Math.max(0, item.toMs - Math.max(end, item.fromMs))
    end = Math.max(end, item.toMs)
  }
  return { transcriptIds: selected.map(item => item.transcriptId), durationMs }
}

interface LocalVideoDiscussionRoute { provider: string; model: string }
interface LocalVideoAnswer extends LocalVideoDiscussionRoute {
  text: string; fromMs: number; toMs: number
  usage?: { ranges?: {fromMs:number;toMs:number}[]; runKey:string | null; tokens:number | null; estimatedMicroCny:number | null; coveredMs:number | null }
}

function discussionUsage(usage: NonNullable<LocalVideoAnswer['usage']>) {
  const { tokens, estimatedMicroCny, coveredMs } = usage
  const parts = [tokens === null ? '用量未知' : tokens + ' token']
  parts.push(estimatedMicroCny === null ? '费用未知' : '参考费用 ¥' + (estimatedMicroCny / 1e6).toFixed(6))
  if (coveredMs && coveredMs > 0) {
    parts.push('覆盖 ' + coveredMs / 1000 + ' 秒')
    if (estimatedMicroCny !== null) parts.push('折合 ¥' + (estimatedMicroCny * 0.06 / coveredMs).toFixed(6) + ' / 分钟')
  }
  return parts.join(' · ')
}

function VideoTranscriptLine({ segment, correction, busy, onSave }: {
  segment: LocalVideoTranscriptView['segments'][number]; correction?: string; busy: boolean
  onSave: (startMs: number, value: string | null) => void
}): any {
  const [draft, setDraft] = React.useState(null as string | null)
  const displayed = correction ?? segment.text
  const seconds = (segment.startMs / 1000).toFixed(3)
  return h('li', { className: 'lb-stack' },
    h('span', { className: 'lb-help' }, seconds + ' 秒 · 原始识别置信度 ' +
      (Number.isFinite(segment.confidence) ? Math.round(segment.confidence * 100) + '%' : '未知')),
    h('span', { style: { overflowWrap: 'anywhere' } }, displayed),
    correction ? h('details', null, h('summary', null, '已校正，查看原句'), h('p', null, segment.text)) : null,
    draft === null ? h('div', { className: 'lb-action-group' },
      uiButton('校正这句', () => setDraft(displayed), { disabled: busy }),
      correction ? uiButton('恢复原句', () => onSave(segment.startMs, null), { disabled: busy }) : null)
      : h('form', { className: 'lb-stack', onSubmit: (e: any) => {
        e.preventDefault()
        if (!busy && draft.trim() && draft.trim() !== displayed) onSave(segment.startMs, draft.trim())
      } },
      h('label', { className: 'lb-stack' }, '校正 ' + seconds + ' 秒处的转写',
        h('input', { type: 'text', className: 'lb-input', value: draft, maxLength: 400, required: true, disabled: busy,
          onChange: (e: any) => setDraft(e.currentTarget.value) })),
      h('div', { className: 'lb-action-group' },
        h('button', { type: 'submit', className: 'lb-button lb-button-primary',
          disabled: busy || !draft.trim() || draft.trim() === displayed }, '确认校正'),
        uiButton('放弃修改', () => setDraft(null), { disabled: busy }))))
}

type PlayedWindow = { fromMs:number; untilMs:number }

// Use the player's disjoint ranges. A seek does not imply playback of the gap.
function playedWindows(player: HTMLVideoElement, clip: PlayedWindow): PlayedWindow[] {
  const spans: PlayedWindow[] = []
  const played = player.played
  for (let i = 0; i < played.length; i++) {
    const fromMs = clip.fromMs + Math.ceil(played.start(i) * 1000)
    const untilMs = Math.min(clip.untilMs, clip.fromMs + Math.floor(played.end(i) * 1000))
    if (fromMs >= clip.fromMs && fromMs < untilMs) spans.push({fromMs, untilMs})
  }
  return spans
}

function playbackSamples(spans: PlayedWindow[], frames: LocalVideoImageView[]) {
  const samples = new Map<number, PlayedWindow>()
  for (const {fromMs, untilMs} of spans) {
    for (let start = fromMs; start < untilMs && samples.size < 12 - frames.length; start += 2000) {
      const end = Math.min(start + 2000, untilMs)
      if (end - start < 250 || frames.some(frame => frame.atMs >= start && frame.atMs < end)) continue
      const atMs = Math.floor((start + end) / 2)
      if (!frames.some(frame => frame.requestedMs === atMs)) samples.set(atMs, {fromMs:start, untilMs:end})
    }
  }
  return samples
}

function LocalVideoSection({ voice }: { voice: { id: string; instanceId: string; voiceRevision: number } | null }): any {
  const [minutes, setMinutes] = React.useState(5)
  const [sampleMidpoint, setSampleMidpoint] = React.useState(false)
  const [interest, setInterest] = React.useState(null as LocalVideoInterest | null)
  const [unavailable, setUnavailable] = React.useState('')
  const [sampleCount, setSampleCount] = React.useState(3)
  const [available, setAvailable] = React.useState(null as boolean | null)
  const [busy, setBusy] = React.useState(false)
  const [view, setView]: [LocalVideoSelectionView | null, (value: LocalVideoSelectionView | null) => void] = React.useState(null)
  const [excludedFrames, setExcludedFrames] = React.useState(new Set<number>())
  const [frames, setFrames]: [LocalVideoImageView[], (value: LocalVideoImageView[]) => void] = React.useState([])
  const [detail, setDetail] = React.useState(null as LocalVideoImageView | null)
  const [offset, setOffset] = React.useState('0')
  const [clip, setClip] = React.useState(null as { url: string; fromMs: number; untilMs: number; continuous: boolean } | null)
  const [played, setPlayed] = React.useState([] as PlayedWindow[])
  const [position, setPosition] = React.useState(null as number | null)
  const [message, setMessage] = React.useState('')
  const [languages, setLanguages]: [VoiceRecognizerView[], (value: VoiceRecognizerView[]) => void] = React.useState([])
  const [language, setLanguage] = React.useState('')
  const [audioFrom, setAudioFrom] = React.useState('0')
  const [audioTo, setAudioTo] = React.useState('')
  const [transcript, setTranscript]: [LocalVideoTranscriptView | null, (value: LocalVideoTranscriptView | null) => void] = React.useState(null)
  const [clips, setClips] = React.useState([] as AudioSelection[])
  const { transcriptIds, durationMs: selectedAudioMs } = audioReceiptSelection(clips)
  const recordTranscript = (item: LocalVideoTranscriptView, previousId?: string) => {
    setTranscript(item)
    setClips((prior: AudioSelection[]) => {
      const index = prior.findIndex(({item: saved}) => saved.transcriptId === (previousId ?? item.transcriptId) ||
        (Number.isSafeInteger(item.requestedFromMs) && saved.requestedFromMs === item.requestedFromMs &&
          saved.requestedToMs === item.requestedToMs && saved.recognizer.name === item.recognizer.name))
      if (index < 0) return [...prior, { item, include: true }]
      return prior.map((row, i) => i === index ? { ...row, item } : row)
    })
  }
  const [subtitleText, setSubtitleText] = React.useState('')
  const [subtitles, setSubtitles] = React.useState(null as { subtitleId: string; text: string } | null)
  const [basis, setBasis] = React.useState('asr')
  const chosenFrame = frames.find(frame => basis === 'frame-' + frame.requestedMs)
  const useSubtitles = !!subtitles && basis === 'subtitles'
  const selectedSpeech = basis === 'selected-audio'
  const audioBasis = basis === 'asr' || selectedSpeech
  const hasEvidence = chosenFrame || useSubtitles || (selectedSpeech ? transcriptIds.length > 0 : basis === 'asr' && transcript?.text)
  const sourceLabel = chosenFrame ? '画面' : useSubtitles ? '字幕' : selectedSpeech ? '勾选的转写' : '转写'
  const [discussion, setDiscussion] = React.useState(null as LocalVideoDiscussionRoute | null)
  const [question, setQuestion] = React.useState('')
  const [answer, setAnswer] = React.useState(null as LocalVideoAnswer | null)
  const clearExpiredSpeech = () => {
    setClips([])
    setTranscript(null)
    if (audioBasis) {
      setBasis('asr')
      setQuestion('')
      setAnswer(null)
    }
    setMessage('转写版本或授权已变化，请重新读取所需片段。')
  }
  const recognizerUnavailable = () => {
    setLanguages([])
    setLanguage('')
    clearExpiredSpeech()
    setMessage('本机识别器不可用。请核对语音授权后重新读取识别语言。')
  }
  const active = React.useRef(null as { token: string | null } | null)
  const clipUrl = React.useRef(null as string | null)
  const voiceEpoch = React.useRef(0)
  const voiceRequests = React.useRef(null as AbortController | null)
  const alive = React.useRef(true)
  const post = async (operation: string, body: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const lease = active.current
    try {
      return await postLocalAdminJson('/api/psyche/ecosystem', { action: `video-local-${operation}`, ...body }, signal)
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (alive.current && lease?.token && body.token === lease.token && active.current === lease &&
          ['ECOSYSTEM_VIDEO_REVIEW_EXPIRED','ECOSYSTEM_VIDEO_UNAVAILABLE','ECOSYSTEM_VIDEO_FILE_CHANGED',
            'ECOSYSTEM_OWNER_RESULT_EXPIRED','ECOSYSTEM_VIDEO_SOURCE_WITHDRAWN'].includes(code)) {
        close()
        setMessage(code === 'ECOSYSTEM_VIDEO_FILE_CHANGED' ? '视频内容已变化，请重新选择。' :
          code === 'ECOSYSTEM_VIDEO_SOURCE_WITHDRAWN' ? '这一组观察已被撤回。' : '检查授权已失效，请重新选择视频。')
      }
      throw error
    }
  }
  const pendingClip = React.useRef(null as { controller: AbortController; previewId: string; token: string } | null)
  const sampling = React.useRef(null as { batchId:string; token:string; controller:AbortController; playback:boolean; kind:'speech' | 'frame' | 'discuss' } | null)
  const startSampling = (token: string, kind: 'speech' | 'frame' | 'discuss' = 'frame', playback = false) => {
    if (browser.document.hidden || blurred.current || sampling.current) return null
    const batch = { batchId:browser.crypto.randomUUID(), token, kind, playback, controller:new AbortController() }
    sampling.current = batch
    return batch
  }
  const stopSampling = () => {
    const batch = sampling.current
    if (!batch) return
    sampling.current = null
    batch.controller.abort()
    if (active.current?.token === batch.token) {
      void post(batch.kind + '-stop', { token:batch.token, batchId:batch.batchId }).catch(() => {})
      if (alive.current) {
        setBusy(false)
        setMessage(batch.kind === 'discuss' ? '已停止等待本次回答。' : batch.kind === 'speech' ? '已停止本次音轨转写。' : '已停止抽帧，已取得的画面可继续查看。')
      }
    }
  }
  const speechPanel = React.useRef(null as HTMLDetailsElement | null)
  const player = React.useRef(null as HTMLVideoElement | null)
  const suspended = React.useRef(true)
  const blurred = React.useRef(false)
  const stopPlaybackSampling = () => {
    if (sampling.current?.playback) stopSampling()
  }
  const stopPreview = () => {
    stopPlaybackSampling()
    suspended.current = true
    if (pendingClip.current) {
      const { controller, token, previewId } = pendingClip.current
      controller.abort()
      if (active.current?.token === token) void post('preview-stop', { token, previewId }).catch(() => {})
      pendingClip.current = null
      if (alive.current) { setBusy(false); setMessage('') }
    }
    if (clipUrl.current) browser.URL.revokeObjectURL(clipUrl.current)
    clipUrl.current = null
    if (alive.current) { setClip(null); setPosition(null); setPlayed([]) }
  }
  React.useEffect(() => {
    const suspend = () => {
      stopSampling()
      suspended.current = true
      if (pendingClip.current) stopPreview()
      else if (player.current && !player.current.paused) player.current.pause()
    }
    const visibility = () => { if (browser.document.hidden) suspend() }
    const blur = () => { blurred.current = true; suspend() }
    const focus = () => { blurred.current = false }
    browser.document.addEventListener('visibilitychange', visibility)
    browser.addEventListener('blur', blur)
    browser.addEventListener('focus', focus)
    return () => {
      browser.document.removeEventListener('visibilitychange', visibility)
      browser.removeEventListener('blur', blur)
      browser.removeEventListener('focus', focus)
    }
  }, [])
  const close = () => {
    const prior = active.current
    active.current = null
    stopSampling()
    if (prior?.token) void post('cancel', { token: prior.token }).catch(() => {})
    stopPreview()
    if (alive.current) {
      setSubtitleText(''); setSubtitles(null); setBasis('asr')
      setExcludedFrames(new Set<number>())
      setView(null); setDetail(null); setFrames([]); setTranscript(null); setClips([])
      setQuestion(''); setAnswer(null); setMessage(''); setBusy(false)
    }
  }
  React.useEffect(() => {
    alive.current = true
    return () => { alive.current = false; close() }
  }, [])
  React.useLayoutEffect(() => {
    // Retire ASR data before the replacement provider is painted. Other evidence
    // belongs to the video selection, not to this recognizer.
    const requests = new AbortController()
    voiceRequests.current = requests
    voiceEpoch.current++
    if (sampling.current?.kind === 'speech' || (sampling.current?.kind === 'discuss' && audioBasis)) stopSampling()
    setLanguages([])
    setClips([])
    setLanguage('')
    setTranscript(null)
    if (audioBasis) {
      setBasis('asr')
      setAnswer(null)
      if (transcript) {
        setQuestion('')
        setMessage('语音授权已变化。已清除本次转写和相关问答。')
      }
    }
    return () => requests.abort()
  }, [voice?.id, voice?.instanceId, voice?.voiceRevision])
  React.useEffect(() => {
    if (!view) return
    const timer = browser.setTimeout(() => {
      close()
      setMessage('本次视频检查已到期。')
    }, Math.max(0, view.expiresAt - Date.now()))
    return () => browser.clearTimeout(timer)
  }, [view])
  const check = () => {
    setBusy(true)
    setMessage('')
    setInterest(null)
    void post('status').then(result => {
      if (!alive.current) return
      setAvailable(result.available === true)
      setUnavailable(result.reason === 'package-unavailable' ? '本机视频组件未安装或无法加载。'
        : result.reason === 'picker-unavailable' ? '当前系统暂不支持本机视频选择器。'
        : '请配置本机 FFmpeg 和 FFprobe 的程序路径。')
      setInterest(result.interest ?? null)
      setDiscussion(result.discussion ?? null)
    })
      .catch(() => { if (alive.current) setMessage('无法读取本机视频工具状态。') })
      .finally(() => { if (alive.current) setBusy(false) })
  }
  const choose = (browse = false) => {
    if (active.current || !available) return
    const lease = { token: null as string | null }
    active.current = lease
    setBusy(true)
    setMessage(browse ? '请一次选择最多 8 个本机视频。' : '请在系统窗口选择视频文件。')
    void (async () => {
      const { token } = browse && interest ? await post('browse', { intentionId: interest.intentionId,
        revision: interest.revision, decisionId: interest.decisionId, minutes, sampleMidpoint }) : await post('pick')
      lease.token = token
      if (active.current !== lease) { await post('cancel', { token }).catch(() => {}); return }
      while (alive.current && active.current === lease) {
        const result = await post('poll', { token })
        if (!alive.current || active.current !== lease) return
        if (result.state === 'ready') {
          setView(result)
          setFrames(result.sample ? [result.sample] : [])
          setOffset('0')
          setAudioFrom('0')
          setAudioTo((Math.min(result.metadata.durationMs, 15_000) / 1000).toFixed(3))
          setMessage(result.sampleError === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET' ? '已取得视频信息，剩余预算不足以抽帧。'
            : result.sampleError ? '已取得视频信息，无法确认抽帧时间。' : '')
          return
        }
        if (result.state !== 'selecting') {
          active.current = null
          setMessage(result.state === 'cancelled' ? '已取消选择。' : result.error === 'ECOSYSTEM_VIDEO_NO_MATCH'
            ? '文件名没有唯一匹配的候选，请手动选择视频。' : result.error === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET'
              ? '视频检查已达到共享预算。' : '检查未完成。支持最多 256 MB 的 MP4、MOV、MKV 或 WebM。')
          return
        }
        await new Promise<void>(resolve => { browser.setTimeout(resolve, 600) })
      }
    })().catch(() => {
      if (alive.current && active.current === lease) { close(); setMessage('本机选择器不可用，或审核已过期。') }
    }).finally(() => { if (alive.current && (!active.current || active.current === lease)) setBusy(false) })
  }
  const process = (offsets: number[] | 'receipt' | 'save', includeSubtitleId?: string, playback: boolean | Map<number, PlayedWindow> = false) => {
    const lease = active.current
    if (!lease?.token || !view || busy) return
    const token = lease.token
    const epoch = voiceEpoch.current
    const batch = Array.isArray(offsets) ? startSampling(token, 'frame', !!playback) : null
    if (Array.isArray(offsets) && !batch) return
    const current = () => alive.current && active.current === lease && (!batch || sampling.current === batch)
    setBusy(true)
    setMessage('')
    void (async () => {
      const frameRefs = frames.filter(frame => !excludedFrames.has(frame.requestedMs))
        .map(({ requestedMs, atMs }) => ({ requestedMs, atMs }))
      if (offsets === 'save') {
        const saved = await post('save', { token, saveObservations: true, includeSubtitleId, frameRefs,
          transcriptIds: includeSubtitleId ? [] : transcriptIds })
        if (current()) setMessage(saved.imported ? `已保存为记忆来源 ${saved.sourceId}。` : `已存在相同来源 ${saved.sourceId}。`)
        return
      }
      if (offsets === 'receipt') {
        const { receipt } = await post('receipt', { token, includeSubtitleId, transcriptIds, frameRefs })
        if (!current() || (epoch !== voiceEpoch.current && receipt.observations?.some((o: { kind: string }) => o.kind === 'asr'))) return
        const link = browser.document.createElement('a')
        const url = browser.URL.createObjectURL(new browser.Blob([JSON.stringify(receipt, null, 2) + '\n'],
          { type: 'application/json;charset=utf-8' }))
        link.href = url
        link.download = 'psyche-video-receipt.json'
        link.click()
        browser.setTimeout(() => browser.URL.revokeObjectURL(url), 1000)
        return
      }
      if (!batch) return
      const next = new Map(frames.map(frame => [frame.requestedMs, frame]))
      for (const [index, atMs] of offsets.entries()) {
        if (offsets.length > 1) setMessage(`正在抽取画面 ${index + 1} / ${offsets.length}`)
        const window = playback instanceof Map ? playback.get(atMs) : undefined
        const { frame } = await post('frame', { token, atMs, batchId:batch.batchId, playback:window }, batch.controller.signal)
        if (!current()) return
        if (window && (frame.atMs < window.fromMs || frame.atMs >= window.untilMs)) {
          throw new Error('ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN')
        }
        next.set(atMs, frame)
        setFrames([...next.values()].sort((a, b) => a.atMs - b.atMs))
      }
      setMessage('')
    })().catch((error: unknown) => {
      if (!current()) return
      const code = error instanceof Error ? error.message : ''
      if (code === 'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE' && !includeSubtitleId) return clearExpiredSpeech()
      setMessage(code === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET' ? '本次抽帧已达到共享预算，已取得的画面可继续查看。' :
        code === 'ECOSYSTEM_VIDEO_TIMESTAMP_UNCERTAIN' ? '无法在所选时间内确认实际帧，请调整取样范围。' :
        code === 'ECOSYSTEM_VIDEO_SAMPLE_LIMIT' ? '本次可保留 12 个抽样位置。' : '处理未完成。请核对抽帧时间或重新选择文件。')
    }).finally(() => {
      if (!current()) return
      sampling.current = null
      setBusy(false)
    })
  }
  const loadLanguages = () => {
    const lease = active.current
    if (!voice || !lease || busy) return
    const epoch = voiceEpoch.current
    const current = () => alive.current && active.current === lease
    setBusy(true)
    setMessage('')
    void postLocalAdminJson('/api/psyche/ecosystem', { action: 'voice-recognizers', ...voice }, voiceRequests.current?.signal).then(result => {
      if (!current() || voiceEpoch.current !== epoch) return
      if (result.voiceRevision !== voice.voiceRevision || !result.recognizers.length) return recognizerUnavailable()
      setLanguages(result.recognizers)
      const preferred = result.recognizers.find((item: VoiceRecognizerView) => item.culture === 'zh-CN') ?? result.recognizers[0]
      setLanguage(preferred.name)
    }).catch((error: unknown) => {
      if (!current() || voiceEpoch.current !== epoch) return
      if (error instanceof Error && error.message === 'ECOSYSTEM_VOICE_UNAVAILABLE') return recognizerUnavailable()
      setMessage('无法读取本机语音识别语言。')
    })
      .finally(() => { if (current()) setBusy(false) })
  }
  const info = view?.metadata
  const samplePositions = info ? [...new Set(Array.from({ length: sampleCount }, (_, index) =>
    Math.floor(info.durationMs * (index + 0.5) / sampleCount)))] : []
  const remaining = samplePositions.filter(atMs => !frames.some(frame => frame.requestedMs === atMs))
  const availableSamples = remaining.slice(0, Math.max(0, 12 - frames.length))
  const selectedTimes = new Set(frames.map(frame => frame.atMs))
  const requested = Math.round(Number(offset) * 1000)
  const fromMs = Math.round(Number(audioFrom) * 1000)
  const toMs = Math.round(Number(audioTo) * 1000)
  const preview = (start: number, continuous: boolean) => {
    const lease = active.current
    if (!info || !lease?.token || busy || pendingClip.current || browser.document.hidden || blurred.current ||
        !Number.isSafeInteger(start) || start < 0 || info.durationMs - start < 250) return
    const controller = new AbortController()
    const previewId = browser.crypto.randomUUID()
    pendingClip.current = { controller, token: lease.token, previewId }
    const current = () => alive.current && active.current === lease && pendingClip.current?.controller === controller
    setBusy(true)
    setMessage('正在生成静音预览…')
    const end = Math.min(start + 10_000, info.durationMs)
    void post('preview', { token: lease.token, previewId, fromMs: start, toMs: end,
    }, controller.signal).then(({ clip: next }) => {
      if (!current() || browser.document.hidden) return
      if (next.format !== 'video/webm' || next.untilMs !== end || !Number.isSafeInteger(next.fromMs) ||
          next.fromMs < Math.max(0, start - 1) || next.fromMs >= end) throw new Error('ECOSYSTEM_VIDEO_PREVIEW_FORMAT')
      const bytes = Uint8Array.from(atob(next.video), byte => byte.charCodeAt(0))
      const url = browser.URL.createObjectURL(new browser.Blob([bytes], { type: next.format }))
      if (clipUrl.current) browser.URL.revokeObjectURL(clipUrl.current)
      clipUrl.current = url
      suspended.current = !continuous
      setClip({ url, fromMs: next.fromMs, untilMs: end, continuous })
      setPosition(null)
      setPlayed([])
      setOffset((next.fromMs / 1000).toFixed(3))
      setMessage('')
    }).catch((error: unknown) => {
      if (!current()) return
      stopPreview()
      setMessage(error instanceof Error && error.message === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET'
        ? '本次视频预览已达到共享预算。' : '无法生成本机播放片段，请核对选择范围及视频工具。')
    }).finally(() => {
      if (current()) {
        pendingClip.current = null
        setBusy(false)
      }
    })
  }
  const playbackPosition = (): number | null => {
    const element = player.current
    if (!clip || clipUrl.current !== clip.url || !element || element.readyState < 2 || element.seeking) return null
    const elapsed = element.currentTime
    if (!Number.isFinite(elapsed) || elapsed < 0) return null
    return Math.min(clip.untilMs - 1, clip.fromMs + Math.round(elapsed * 1000))
  }
  const syncPosition = () => {
    if (!clip || clipUrl.current !== clip.url || !player.current) return
    setPosition(playbackPosition())
    setPlayed(playedWindows(player.current, clip))
  }
  const samplePlayed = () => {
    if (!clip || clipUrl.current !== clip.url || !player.current || player.current.seeking) return
    const samples = playbackSamples(playedWindows(player.current, clip), frames)
    if (samples.size) process([...samples.keys()], undefined, samples)
  }
  const inspectFrame = () => {
    const lease = active.current
    if (!lease?.token || !chosenFrame || busy) return
    const batch = startSampling(lease.token)
    if (!batch) return
    const current = () => alive.current && active.current === lease && sampling.current === batch
    setBusy(true)
    setMessage('')
    void post('detail', {
      token:lease.token, requestedMs:chosenFrame.requestedMs, atMs:chosenFrame.atMs, batchId:batch.batchId },
      batch.controller.signal)
      .then(result => { if (current()) setDetail(result.frame) })
      .catch((error: unknown) => {
        if (!current()) return
        setMessage(error instanceof Error && error.message === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET'
          ? '共享预算不足，无法读取细节。' : '无法核对原视频或选定帧，请重新选择。')
      }).finally(() => {
        if (!current()) return
        sampling.current = null
        setBusy(false)
      })
  }
  const transcribe = (range?: PlayedWindow) => {
    const lease = active.current
    if (!voice || !lease?.token || busy || !language || !info) return
    if (range) {
      const element = player.current
      if (!clip || clip.url !== clipUrl.current || !element || element.seeking ||
          !playedWindows(element,clip).some(span => span.fromMs <= range.fromMs && span.untilMs >= range.untilMs)) return
    } else if (!audioFrom || !audioTo) return
    const start = range?.fromMs ?? fromMs
    const end = range?.untilMs ?? toMs
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
        end > info.durationMs || end - start < 250 || end - start > 15_000) return
    const batch = startSampling(lease.token, 'speech', !!range)
    if (!batch) return
    const current = () => alive.current && active.current === lease && sampling.current === batch
    const epoch = voiceEpoch.current
    setBusy(true)
    setMessage('正在提取并识别所选音轨。')
    setTranscript(null)
    setAnswer(null)
    void post('transcribe', {
      token: lease.token, ...voice, recognizer: language, fromMs:start, toMs:end, batchId:batch.batchId }, batch.controller.signal).then(result => {
      if (!current() || epoch !== voiceEpoch.current) return
      setBasis('asr')
      recordTranscript(result.transcript)
      setMessage(result.transcript.text ? '' : '选定范围没有识别到语音。')
    }).catch((error: unknown) => {
      if (!current() || voiceEpoch.current !== epoch) return
      const code = error instanceof Error ? error.message : ''
      if (code === 'ECOSYSTEM_VOICE_UNAVAILABLE') return recognizerUnavailable()
      if (code === 'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE') return clearExpiredSpeech()
      setMessage(code === 'ECOSYSTEM_VIDEO_TRANSCRIPT_LIMIT' ? '本次可保留 6 个转写范围。' :
        '音轨转写未完成，请核对范围和本机识别器。')
    }).finally(() => {
      if (current()) {
        sampling.current = null
        setBusy(false)
        if (epoch !== voiceEpoch.current) setMessage('语音授权已变化，请重新选择识别器。')
      }
    })
  }
  const correctSegment = (startMs: number, text: string | null) => {
    const lease = active.current
    if (!lease?.token || !transcript || !voice || busy) return
    const epoch = voiceEpoch.current
    const current = () => alive.current && active.current === lease
    setBusy(true)
    setMessage('')
    void post('correct', { token: lease.token,
      transcriptId: transcript.transcriptId, startMs, text, confirm: true }, voiceRequests.current?.signal).then(result => {
      if (!current() || epoch !== voiceEpoch.current) return
      recordTranscript(result.transcript, transcript.transcriptId)
      if (audioBasis) setAnswer(null)
      setMessage(text === null ? '已恢复原句。' : '已更新本次检查的转写。')
    }).catch((error: unknown) => {
      if (!current() || epoch !== voiceEpoch.current) return
      if (error instanceof Error && error.message === 'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE') return clearExpiredSpeech()
      setMessage('校正未生效，请核对授权并重新读取转写。')
    }).finally(() => { if (current()) setBusy(false) })
  }
  const previewSubtitles = () => {
    const lease = active.current
    if (!lease?.token || busy || !subtitleText.trim()) return
    const current = () => alive.current && active.current === lease
    setBusy(true)
    setAnswer(null)
    setSubtitles(null)
    setMessage('')
    void post('subtitles', { token: lease.token, text: subtitleText }).then(result => {
      if (!current()) return
      setSubtitles(result.subtitles)
      setBasis('subtitles')
    }).catch((error: unknown) => {
      if (!current()) return
      const code = error instanceof Error ? error.message : ''
      setMessage(code === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET' ? '字幕处理已达到共享预算。' :
        '请检查字幕格式和时间范围，或缩短字幕片段。')
    }).finally(() => { if (current()) setBusy(false) })
  }
  const discuss = () => {
    const lease = active.current
    const prompt = question.trim()
    if (!lease?.token || busy || !hasEvidence || !discussion || !prompt || question.length > 800) return
    const batch = startSampling(lease.token,'discuss')
    if (!batch) return
    const epoch = voiceEpoch.current
    const current = () => alive.current && active.current === lease && sampling.current === batch
    const validEvidence = () => current() && (chosenFrame || useSubtitles || epoch === voiceEpoch.current)
    setBusy(true)
    setAnswer(null)
    setMessage('正在分析' + sourceLabel + '片段。')
    const material = chosenFrame ? { requestedMs: chosenFrame.requestedMs, atMs: chosenFrame.atMs, shareFrame: true, persistFrame: true }
      : useSubtitles ? { subtitleId: subtitles.subtitleId, shareSubtitles: true }
      : selectedSpeech ? { transcriptIds, shareTranscript:true }
      : { transcriptId: transcript!.transcriptId, shareTranscript: true }
    void post('discuss', {
      token: lease.token, question: prompt, batchId:batch.batchId, ...discussion, ...material },
      batch.controller.signal).then(result => {
      if (!validEvidence()) return
      setAnswer(result.answer)
      setMessage('')
    }).catch((error: unknown) => {
      if (!validEvidence()) return
      const code = error instanceof Error ? error.message : ''
      if (code === 'ECOSYSTEM_VIDEO_TRANSCRIPT_UNAVAILABLE' && !chosenFrame && !useSubtitles) {
        clearExpiredSpeech()
        return
      }
      setMessage(code === 'ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET' ? '模型活动已达到共享预算。' :
        code === 'ECOSYSTEM_VIDEO_DISCUSSION_INPUT_LIMIT' ? '提问和所选材料合计过长，请减少片段或缩短问题。' :
        code === 'ECOSYSTEM_VIDEO_DISCUSSION_UNAVAILABLE' ? '陪看模型路由或人格不可用，请核对宿主设置。' :
        code === 'ECOSYSTEM_VIDEO_IMAGE_UNAVAILABLE' ? '请检查宿主附件服务以及当前模型的图像输入能力。' :
        '问答未完成，选定的片段仍可查看。')
    }).finally(() => {
      if (current()) { sampling.current = null; setBusy(false) }
    })
  }
  return h('details', { className: 'lb-details' }, h('summary', null, '本机视频检查'), h('div', { className: 'lb-stack' },
    h('div', { className: 'lb-action-group' }, uiButton('检查视频工具', check, { disabled: busy || Boolean(active.current) }),
      available && !active.current ? uiButton('选择视频', () => choose(), { disabled: busy }) : null,
      active.current ? uiButton('结束本次检查', close) : null),
    available && interest && !active.current ? h('div', { className: 'lb-stack' },
      uiRow('当前关注', interest.statement, '仅在这次选择的最多 8 个视频中匹配文件名，读取匹配项的媒体信息。'),
      h('div', { className: 'lb-action-group' },
        h('label', { className: 'lb-stack' }, '本次授权时长',
          h('select', { className: 'lb-select', value: minutes, disabled: busy,
            onChange: (event: any) => setMinutes(Number(event.currentTarget.value)) },
            h('option', { value: 5 }, '5 分钟'), h('option', { value: 10 }, '10 分钟'))),
        h('label', null, h('input', { type: 'checkbox', checked: sampleMidpoint, disabled: busy,
          onChange: (event: any) => setSampleMidpoint(event.currentTarget.checked) }), '选中后在本机抽取中点画面 1 帧')),
      uiButton('按关注主题选片', () => choose(true), { disabled: busy })) : null,
    available === false ? h('p', { className: 'lb-help' }, unavailable + '字幕导入仍可使用。') : null,
    message ? h('p', { className: 'lb-help', role: 'status' }, message) : null,
    info && view ? h('div', { className: 'lb-stack' },
      uiRow('视频', h('span', { style: { overflowWrap: 'anywhere' } }, view.source.label)),
      view.selection ? uiRow('选片依据', view.selection.matches.join('、'), '从本次授权的 ' + view.selection.count + ' 个文件名中匹配，授权至 ' + new Date(view.expiresAt).toLocaleTimeString()) : null,
      uiRow('时长', `${(info.durationMs / 1000).toFixed(2)} 秒`),
      uiRow('视频轨', `${info.width} × ${info.height} · ${info.videoCodec}${info.averageFps ? ` · ${info.averageFps} fps` : ''}`),
      uiRow('音轨', info.audioCodec ?? '无'),
      h('form', { className: 'lb-action-group', onSubmit: (event: any) => { event.preventDefault(); process([requested]) } },
        h('label', { className: 'lb-stack' }, '视频位置（秒）', h('input', { className: 'lb-input', type: 'number', min: 0, step: 0.001,
          max: (info.durationMs - 1) / 1000, required: true, value: offset, disabled: busy,
          onChange: (event: any) => {
            if (clipUrl.current || pendingClip.current) stopPreview()
            setOffset(event.currentTarget.value)
          } })),
        h('button', { className: 'lb-button lb-button-primary', type: 'submit',
          disabled: busy || !offset || requested < 0 || requested >= info.durationMs }, '按时间抽帧'),
        uiButton('预览此处画面', () => preview(requested, false), { disabled: busy || !offset || requested < 0 || info.durationMs - requested < 250 }),
        uiButton('从此处连续预览', () => preview(requested, true), { disabled: busy || !offset || requested < 0 || info.durationMs - requested < 250,
          title: '按最多 10 秒一段连续静音播放，每段使用共享预算' })),
      clip || pendingClip.current ? h('div', { className: 'lb-stack' },
        clip ? h('video', { key: clip.url, ref: player, src: clip.url, controls: true, muted: true,
          autoPlay: clip.continuous, preload: 'metadata', 'aria-label': '本机视频片段画面',
          style: { width: '100%', maxWidth: 640 },
          onLoadedData: syncPosition, onTimeUpdate: syncPosition,
          onPlay: (event: any) => {
            if (clipUrl.current !== clip.url) return
            if (blurred.current || browser.document.hidden) { event.currentTarget.pause(); return }
            suspended.current = false
          },
          onPause: (event: any) => {
            // A natural end also emits pause before ended.
            if (clipUrl.current !== clip.url) return
            stopPlaybackSampling()
            if (!event.currentTarget.ended) suspended.current = true
            syncPosition()
          },
          onSeeking: () => {
            if (clipUrl.current !== clip.url) return
            stopPlaybackSampling()
            if (pendingClip.current) stopPreview()
            else syncPosition()
          },
          onSeeked: syncPosition,
          onEnded: () => {
            if (clipUrl.current !== clip.url || !clip.continuous || suspended.current) return
            if (info.durationMs - clip.untilMs >= 250) preview(clip.untilMs, true)
          },
          onError: () => {
            if (clipUrl.current !== clip.url) return
            stopPreview()
            setMessage('宿主播放器无法解码这个预览片段。')
          } }) : null,
        h('div', { className: 'lb-action-group' },
          position !== null ? h('span', { className: 'lb-help' },
            `${clip?.continuous ? '连续静音预览' : '静音预览'} · 原视频 ${(position / 1000).toFixed(3)} 秒`) : null,
          clip ? uiButton('从播放位置抽帧', () => {
            const atMs = playbackPosition()
            setPosition(atMs)
            if (atMs !== null) process([atMs], undefined, true)
          }, { disabled: busy || position === null }) : null,
          clip && played.length ? uiButton('提取已播放片段的分镜', samplePlayed, {
            disabled: busy || position === null || !playbackSamples(played, frames).size,
            title: '按当前预览实际播放的区间每两秒取一帧，跳过已有画面和短于 0.25 秒的片段'
          }) : null,
          uiButton('停止预览', stopPreview)),
        played.length ? h('div', {className:'lb-help'}, '本段已播放 ',
          played.map(({fromMs, untilMs}: PlayedWindow) =>
            (fromMs / 1000).toFixed(3) + '–' + (untilMs / 1000).toFixed(3) + ' 秒').join('、')) : null) : null,
      h('div', { className: 'lb-action-group' },
        h('label', { className: 'lb-stack' }, '全片均匀取样',
          h('select', { className: 'lb-select', value: sampleCount, disabled: busy,
            onChange: (event: any) => setSampleCount(Number(event.currentTarget.value)) },
            h('option', { value: 3 }, '3 帧'), h('option', { value: 6 }, '6 帧'))),
        uiButton(!remaining.length ? '已取齐' : !availableSamples.length ? '已达到抽样上限'
          : '抽样 ' + availableSamples.length + ' 帧', () => process(availableSamples),
          { disabled: busy || !availableSamples.length })),
      frames.length ? h('p', { className: 'lb-help' },
        `已抽取 ${frames.length} / 12 个位置，取得 ${selectedTimes.size} 个实际时间点。点击画面选择讨论依据。勾选的 ${frames.length - excludedFrames.size} 个位置将随回执和记忆来源保存时间戳。`) : null,
      frames.length ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 160px),1fr))', gap: '12px' } },
        ...frames.map(frame => h('div', { key: frame.requestedMs, className: 'lb-stack' },
          h('button', { type: 'button', disabled: busy,
          className: 'lb-stack', 'aria-pressed': chosenFrame === frame,
          style: { minWidth: 0, padding: '6px', borderRadius: '8px', background: 'transparent', color: 'inherit',
            border: chosenFrame === frame ? '2px solid currentColor' : '2px solid transparent', cursor: busy ? 'wait' : 'pointer' },
          onClick: () => {
            setDetail(null)
            setBasis('frame-' + frame.requestedMs)
            setOffset((frame.atMs / 1000).toFixed(3))
            setAnswer(null)
          } },
          h('img', { src: `data:${frame.format};base64,${frame.image}`, alt: '',
            style: { width: '100%', aspectRatio: '16 / 9', objectFit: 'contain', borderRadius: '6px' } }),
          h('span', { className: 'lb-help' }, `实际帧 ${(frame.atMs / 1000).toFixed(3)} 秒`)),
          h('label', null, h('input', { type: 'checkbox', disabled: busy, checked: !excludedFrames.has(frame.requestedMs),
            'aria-label': `纳入记录，采样位置 ${frame.requestedMs} 毫秒`,
            onChange: (event: any) => {
              const excluded = new Set<number>(excludedFrames)
              if (event.target.checked) excluded.delete(frame.requestedMs)
              else excluded.add(frame.requestedMs)
              setExcludedFrames(excluded)
            } }), '纳入记录')))) : null,
      clips.length ? h('fieldset', { className: 'lb-stack', style: { minWidth: 0, margin: 0 } },
        h('legend', null, '导出回执和保存观察时包含的转写'),
        h('div', { role: 'status', className: 'lb-help' }, transcriptIds.length
          ? `已选 ${transcriptIds.length} 段，实际覆盖 ${selectedAudioMs / 1000} 秒。重叠时段只计一次。`
          : '本次导出和保存将排除全部音轨转写。'),
        ...clips.map(({ item, include }: AudioSelection) =>
          h('div', { key: item.transcriptId, className: 'lb-action-group' },
            h('label', null, h('input', { type: 'checkbox', checked: include, disabled: busy,
              onChange: () => {
                if (selectedSpeech) setAnswer(null)
                setClips(clips.map((row: AudioSelection) => row.item === item ? { ...row, include: !include } : row))
              } }),
              ` ${item.fromMs / 1000}–${item.toMs / 1000} 秒 · ${item.recognizer.culture}`,
              item.corrections?.length ? ' · 已校正' : ''),
            uiButton('查看转写', () => {
              setTranscript(item)
              setBasis('asr')
              setAnswer(null)
              setDetail(null)
              speechPanel.current?.setAttribute('open', '')
              speechPanel.current?.scrollIntoView?.({block:'nearest'})
            }, { disabled: busy || !item.text })))) : null,
      h('div', { className: 'lb-action-group' }, uiButton('导出检查回执', () => process('receipt'), { disabled: busy }),
      uiButton('保存观察为记忆来源', () => process('save'), { disabled: busy }))) : null,
    info?.audioCodec && voice ? h('details', { className: 'lb-details', ref: speechPanel }, h('summary', null, '转写选定音轨片段'),
      h('div', { className: 'lb-stack' }, uiButton('读取识别语言', loadLanguages, { disabled: busy }),
        languages.length ? h('form', { className: 'lb-stack', onSubmit: (event: any) => { event.preventDefault(); transcribe() } },
          h('div', { className: 'lb-action-group' },
            h('label', { className: 'lb-stack' }, '起始秒数', h('input', { className: 'lb-input', type: 'number',
              min: 0, step: 0.001, max: info.durationMs / 1000, value: audioFrom, required: true, disabled: busy,
              onChange: (event: any) => setAudioFrom(event.currentTarget.value) })),
            h('label', { className: 'lb-stack' }, '结束秒数', h('input', { className: 'lb-input', type: 'number',
              min: 0.25, step: 0.001, max: info.durationMs / 1000, value: audioTo, required: true, disabled: busy,
              onChange: (event: any) => setAudioTo(event.currentTarget.value) })),
            h('label', { className: 'lb-stack' }, '识别语言', h('select', { className: 'lb-select', value: language, disabled: busy,
              onChange: (event: any) => setLanguage(event.currentTarget.value) }, ...languages.map(item =>
              h('option', { key: item.name, value: item.name }, `${item.culture} · ${item.name}`))))),
          h('div', { className: 'lb-action-group' }, h('button', { type: 'submit', className: 'lb-button lb-button-primary',
            disabled: busy || !language || !audioFrom || !audioTo || toMs - fromMs < 250 || toMs - fromMs > 15_000 },
          '转写选定范围（最多 15 秒）')),
          clip && played.some((span:PlayedWindow) => span.untilMs - span.fromMs >= 250)
            ? h('div', {className:'lb-action-group'},
              ...played.filter((span:PlayedWindow) => span.untilMs - span.fromMs >= 250).map((span:PlayedWindow) =>
                h('button', {key:span.fromMs, type:'button', className:'lb-button',
                  disabled:busy || !language || position === null, onClick:() => transcribe(span)},
                '转写已播放的 ' + (span.fromMs/1000).toFixed(3) + '–' + (span.untilMs/1000).toFixed(3) + ' 秒')))
            : null) : null,
        transcript?.text ? h('div', { className: 'lb-stack' },
          h('p', { className: 'lb-help' }, `${(transcript.fromMs / 1000).toFixed(3)}–${(transcript.toMs / 1000).toFixed(3)} 秒 · ${transcript.recognizer.culture}`),
          h('p', { className: 'lb-help' }, '提问使用确认后的文字。勾选的转写会同时保留原句和校正记录。'),
          h('ol', { className: 'lb-stack' }, ...transcript.segments.map(segment => h(VideoTranscriptLine, {
            key: transcript.transcriptId + '-' + segment.startMs, segment, busy, onSave: correctSegment,
            correction: transcript.corrections?.find(c => c.startMs === segment.startMs)?.text,
          })))) : null)) : null,
    info ? h('details', { className: 'lb-details' }, h('summary', null, '使用本片字幕讨论'),
      h('div', { className: 'lb-stack' },
        h('label', { className: 'lb-stack' }, '粘贴 SRT 或 WebVTT 片段（最多 2 分钟，使用原视频时间）',
          h('textarea', { className: 'lb-input', rows: 5, maxLength: 16000, value: subtitleText, disabled: busy,
            onChange: (event: any) => {
              if (useSubtitles) setBasis('asr')
              setSubtitleText(event.currentTarget.value)
              setSubtitles(null)
              setAnswer(null)
            } })),
        h('div', { className: 'lb-action-group' }, uiButton('核对字幕和时间', previewSubtitles,
          { disabled: busy || !subtitleText.trim() })),
        subtitles ? h('div', { className: 'lb-stack' },
          h('p', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, subtitles.text),
          h('div', { className: 'lb-action-group' },
            uiButton('导出含字幕的回执', () => process('receipt', subtitles.subtitleId), { disabled: busy }),
            uiButton('单独保存当前字幕为来源', () => process('save', subtitles.subtitleId), { disabled: busy }))) : null)) : null,
    (frames.length > 0 || subtitles || transcript?.text) && info ? h('div', { className: 'lb-stack' },
      h('label', { className: 'lb-stack' }, '讨论依据',
        h('select', { className: 'lb-select', disabled: busy, value: selectedSpeech || hasEvidence ? basis : '',
          onChange: (event: any) => {
            setDetail(null)
            setBasis(event.currentTarget.value)
            setAnswer(null)
          } }, h('option', { value: '', disabled: true }, '选择画面'),
          subtitles ? h('option', { value: 'subtitles' }, '用户提供的字幕') : null,
          transcript?.text ? h('option', { value: 'asr' }, '音轨转写') : null,
          clips.length ? h('option', {value:'selected-audio'}, '勾选的转写（'+transcriptIds.length+' 段）') : null,
          ...frames.map(frame => h('option', { key: frame.requestedMs, value: 'frame-' + frame.requestedMs },
            '画面 · ' + (frame.atMs / 1000).toFixed(3) + ' 秒')))),
      chosenFrame && info && (info.width > 640 || info.height > 360) ? h('div', { className: 'lb-stack' },
        detail ? h('div', { style: { maxWidth: '100%', maxHeight: '60vh', overflow: 'auto' } },
          h('img', { src: 'data:image/jpeg;base64,' + detail.image, alt: '仅在本机查看的画面细节',
            style: { maxWidth: 'none', display: 'block' } })) : null,
        uiButton(detail ? '收起细节' : '在本机查看画面细节', () => detail ? setDetail(null) : inspectFrame(), { disabled: busy })) : null,
      chosenFrame ? h('img', { src: 'data:image/jpeg;base64,' + chosenFrame.image, alt: '将要发送的画面',
        style: { width: '100%', maxWidth: 320, borderRadius: '6px' } }) : null,
      !hasEvidence ? null : discussion ? h('form', { className: 'lb-stack', onSubmit: (event: any) => { event.preventDefault(); discuss() } },
        h('label', { className: 'lb-stack' }, '围绕' + sourceLabel + '提问',
          h('textarea', { className: 'lb-input', rows: 3, maxLength: 800, value: question, disabled: busy, required: true,
            onChange: (event: any) => setQuestion(event.currentTarget.value) })),
        h('p', { className: 'lb-help' }, chosenFrame
          ? `上方抽样小图将作为附件保存在 DSH 中，并与问题一起发送给 ${discussion.provider} / ${discussion.model}。结束检查后附件仍会保留。`
          : selectedSpeech ? `将勾选的 ${transcriptIds.length} 段文字和问题发送给 ${discussion.provider} / ${discussion.model}，覆盖 ${selectedAudioMs / 1000} 秒。`
          : `会将这一段${sourceLabel}和问题发送给 ${discussion.provider} / ${discussion.model}。问答仅在本页显示。`),
        h('div', { className: 'lb-action-group' }, h('button', { type: 'submit', className: 'lb-button lb-button-primary',
          disabled: busy || !question.trim() }, chosenFrame ? '保存此帧为附件并发送提问' : '发送' + sourceLabel + '并提问'))) :
        h('p', { className: 'lb-help' }, '陪看问答需要在宿主设置填写 Provider 和模型。'),
      answer ? h('div', { className: 'lb-stack', 'aria-live': 'polite' },
        answer.usage?.ranges?.length ? h('details', {className:'lb-details'},
          h('summary',null,`实际覆盖 ${answer.usage.ranges.length} 个时段 · ${answer.model}`),
          h('p',{className:'lb-help'},answer.usage.ranges.map((range: {fromMs:number;toMs:number})=>
            `${range.fromMs / 1000}–${range.toMs / 1000} 秒`).join('、'))) :
        h('strong', null, chosenFrame ? `画面 ${(answer.fromMs / 1000).toFixed(3)} 秒 · ${answer.model}` :
            `${(answer.fromMs / 1000).toFixed(3)}–${(answer.toMs / 1000).toFixed(3)} 秒 · ${answer.model}`),
        h('p', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, answer.text),
        answer.usage ? h('p', { className:'lb-help' }, discussionUsage(answer.usage)) : null) : null) : null))
}

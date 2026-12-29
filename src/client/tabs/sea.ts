const SEA_HUD_MOOD_DIMS: { key: string; label: string }[] = [
  { key: 'calm', label: '平静' },
  { key: 'happy', label: '开心' },
  { key: 'curious', label: '好奇' },
  { key: 'focused', label: '专注' },
  { key: 'anxious', label: '焦虑' },
  { key: 'irritated', label: '烦躁' },
  { key: 'down', label: '低落' },
  { key: 'tired', label: '疲惫' },
]

function seaRecord(value: any): any {
  return value && typeof value === 'object' ? value : null
}

function seaFinite(value: any): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Mood DTO → 八维行；缺维度少一行，不补 0。 */
function seaMoodRows(mood: any): any[] | null {
  const root = seaRecord(mood)
  const groups = seaRecord(root?.groups)
  if (!root || root.ok !== true || !groups) return null
  const all: any[] = []
  for (const group of [groups.basic, groups.compound, groups.contemporary]) {
    if (Array.isArray(group)) all.push(...group)
  }
  const rows: any[] = []
  for (const dim of SEA_HUD_MOOD_DIMS) {
    const item = all.find((entry: any) => seaRecord(entry)?.key === dim.key)
    const value = seaFinite(item?.value)
    const baseline = seaFinite(item?.baseline)
    if (value === null || baseline === null) continue
    rows.push({ key: dim.key, label: dim.label, value, baseline, delta: value - baseline })
  }
  return rows.length > 0 ? rows : null
}

/** 关系按 Contact 分行；无 displayName 用中性占位，不回显内部 id。 */
function seaRelationRows(panel: any): any[] | null {
  const root = seaRecord(panel)
  if (!root || root.ok !== true || !Array.isArray(root.contacts)) return null
  const rows: any[] = []
  for (const item of root.contacts) {
    const contact = seaRecord(item)
    if (!contact || typeof contact.contactId !== 'string' || contact.contactId === '') continue
    const displayName =
      typeof contact.displayName === 'string' && contact.displayName.trim() !== ''
        ? contact.displayName.trim()
        : '未命名联系人'
    const bandLabel =
      typeof contact.bandLabel === 'string' && contact.bandLabel.trim() !== ''
        ? contact.bandLabel.trim()
        : ''
    rows.push({ contactId: contact.contactId, displayName, bandLabel })
  }
  return rows.length > 0 ? rows : null
}

/** 成长只展示有效阶段；已确认条目列表不在现有 DTO 里，故不伪造。 */
function seaGrowth(panel: any): any | null {
  const growth = seaRecord(seaRecord(panel)?.growth)
  if (!growth) return null
  const stage = typeof growth.stage === 'string' ? growth.stage : ''
  const stageLabel = typeof growth.stageLabel === 'string' ? growth.stageLabel : ''
  if (!stage && !stageLabel) return null
  return { stage, stageLabel: stageLabel || stage }
}

/** 意愿只在 DTO 明确给出可披露文本时出现；缺字段/无授权一律隐藏。 */
function seaIntention(panel: any): any | null {
  const intention = seaRecord(seaRecord(panel)?.intention)
  if (!intention || typeof intention.text !== 'string' || intention.text.trim() === '') return null
  return { text: intention.text.trim() }
}

function buildSeaHud(input: any = {}): any {
  return {
    mood: seaMoodRows(input.mood),
    relations: seaRelationRows(input.panel),
    growth: seaGrowth(input.panel),
    intention: seaIntention(input.panel),
  }
}
function SeaTab(props: { onDisabled: () => void }): any {
  const [scene, setScene] = React.useState(null as SeaSceneView | null)
  const [sceneStatus, setSceneStatus] = React.useState('读取中')
  const [retry, setRetry] = React.useState(0)
  const [denied, setDenied] = React.useState(false)
  const [busyAttempts, setBusyAttempts] = React.useState(0)
  const [visible, setVisible] = React.useState(browser.document?.visibilityState !== 'hidden')
  const [windowRange, setWindowRange] = React.useState(null as SeaWindow | null)
  const [preset, setPreset] = React.useState('all')
  const [custom, setCustom] = React.useState({ from: '', to: '' })
  const [rangeError, setRangeError] = React.useState('')
  const [tide, setTide] = React.useState(false)
  const [playing, setPlaying] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [searchIndex, setSearchIndex] = React.useState(0)
  const [focus, setFocus] = React.useState(null as string | null)
  const [picked, setPicked] = React.useState(null as SeaDiveTarget | null)
  const [detail, setDetail] = React.useState(null as SeaNodeDetailView | null)
  const [detailRequest, setDetailRequest] = React.useState(null as SeaDetailPage | null)
  const [detailError, setDetailError] = React.useState('')
  const [drawer, setDrawer] = React.useState('' as '' | 'directory' | 'hud')
  const [dirLimit, setDirLimit] = React.useState(30)
  const [kindFilter, setKindFilter] = React.useState('')
  const [subjectFilter, setSubjectFilter] = React.useState('')
  const [sourceFilter, setSourceFilter] = React.useState('')
  const [stateFilter, setStateFilter] = React.useState('')
  const [filters, setFilters] = React.useState(new Set(SEA_FILTERS.map(([key]) => key).filter((key) => key !== 'topic')) as Set<string>)
  const [quality, setQuality] = React.useState(30)
  const [frameLimit, setFrameLimit] = React.useState(60)
  const [paused, setPaused] = React.useState(false)
  const [reduced, setReduced] = React.useState(() => Boolean(browser.matchMedia?.('(prefers-reduced-motion: reduce)').matches))
  const [effects, setEffects] = React.useState({ particles: true, links: true, mood: true, camera: true } as SeaEffects)
  const [tone, setTone] = React.useState(0)
  const fps = paused || reduced ? 0 : Math.min(frameLimit, quality)
  const atmosphere = React.useRef(null as HTMLCanvasElement | null)
  const glows = React.useMemo(() => new SeaGlows(), [])
  const elapsed = React.useRef(0)
  const changes = React.useRef(new Map<string, SeaChange>())
  const comparison = React.useRef({ path: '', at: 0, pulseUntil: 0 })
  const destination = React.useRef(null as SeaCamera | null)
  React.useEffect(() => {
    const media = browser.matchMedia?.('(prefers-reduced-motion: reduce)')
    const change = () => setReduced(Boolean(media?.matches))
    media?.addEventListener?.('change', change)
    return () => media?.removeEventListener?.('change', change)
  }, [])
  const canvas = React.useRef(null as HTMLCanvasElement | null)
  const main = React.useRef(null as HTMLElement | null)
  const search = React.useRef(null as HTMLInputElement | null)
  const cam = React.useRef({ ...SEA_OVERVIEW } as SeaCamera)
  const overviewCam = React.useRef(null as SeaCamera | null)
  const diveCam = React.useRef(null as SeaCamera | null)
  const diveHistory = React.useRef([] as { id: string; revision?: number; camera: SeaCamera; page: SeaDetailPage | null }[])
  const returnFocus = React.useRef(null as HTMLElement | null)
  const side = React.useRef(null as HTMLElement | null)
  const focusBack = React.useRef(false)
  React.useEffect(() => {
    if (picked) side.current?.querySelector('.lb-sea-detail')?.focus()
    else if (focusBack.current) {
      const target = returnFocus.current
      if (target?.isConnected) target.focus()
      if (browser.document.activeElement !== target) canvas.current?.focus()
      returnFocus.current = null
      focusBack.current = false
    }
  }, [picked?.id])
  const hitList = React.useRef([] as SeaHit[])
  const sceneRequest = React.useRef(null as AbortController | null)
  const renderGeneration = React.useRef(0)
  const currentRequest = React.useRef(null as AbortController | null)
  const visit = React.useRef({ loaded: false, failed: false, saved: false, instance: null as string | null, fingerprint: null as string | null, baseline: null as SeaVisit | null })
  const pointers = React.useRef(new Map<number, { x: number; y: number }>())
  const dragged = React.useRef(false)
  const drawNow = React.useRef(() => {})
  const composed = React.useRef(false)
  const searchKey = query.trim().toLocaleLowerCase()
  const diffFor = (node: SeaNodeView) => scene?.diffAvailable && scene.instanceKey === visit.current.instance
    ? changes.current.get(node.id) ?? seaDiff(visit.current.baseline, node) : null
  const groupsByLink = React.useMemo(()=>seaConnectionGroups(visible && !denied ? scene : null),[scene,visible,denied])
  const filtered = Boolean(searchKey || subjectFilter || kindFilter || sourceFilter || stateFilter)
  const matches: SeaNodeView[] = (scene?.nodes ?? []).filter((node: SeaNodeView) => {
    if (subjectFilter && !node.subjects.includes(subjectFilter)) return false
    if (kindFilter && node.kind !== kindFilter) return false
    if (sourceFilter && !node.channels?.includes(sourceFilter)) return false
    if (stateFilter === 'isolated' && !groupsByLink.isolated.has(node.id)) return false
    if (stateFilter === 'topicOnly' && !groupsByLink.topicOnly.has(node.id)) return false
    if (stateFilter === 'history' && !seaHistory(node)) return false
    if (stateFilter === 'disputed' && !node.disputed) return false
    if (stateFilter === 'unproven' && (node.kind === 'event' || node.weight !== 0)) return false
    if (stateFilter === 'active' && (node.state !== 'active' || node.disputed)) return false
    if ((stateFilter === 'new' || stateFilter === 'updated') && diffFor(node) !== stateFilter) return false
    return !searchKey || [node.label, node.clusterName, ...node.subjects].some((value) => value.toLocaleLowerCase().includes(searchKey))
  })
  const matchIds: Set<string> | null = React.useMemo(() => filtered ? new Set(matches.map((node) => node.id)) : null,
    [scene, groupsByLink, filtered, searchKey, subjectFilter, kindFilter, sourceFilter, stateFilter])

  const clearVisit = (): void => {
    visit.current = { loaded: true, failed: true, saved: false, instance: null, fingerprint: null, baseline: null }
    try { browser.localStorage.removeItem(SEA_LAST_VISIT) } catch {}
  }
  const invalidateDetail = (request: SeaDetailPage | null = null): void => {
    currentRequest.current?.abort()
    setDetailRequest(request)
    setDetail(null)
    setDetailError('')
  }
  const closeDive = (restore: boolean): void => {
    invalidateDetail()
    setPicked(null)
    if (!restore) {
      returnFocus.current = null
      focusBack.current = false
    }
    destination.current = null
    if (restore && diveCam.current) cam.current = diveCam.current
    diveCam.current = null
    diveHistory.current = []
    drawNow.current()
  }
  const releasePixels = (): void => {
    renderGeneration.current++
    glows.dispose()
    destination.current = null
    if (atmosphere.current) {
      atmosphere.current.width = 0
      atmosphere.current.height = 0
    }
    hitList.current = []
    pointers.current.clear()
    if (canvas.current) {
      canvas.current.width = 0
      canvas.current.height = 0
    }
  }
  const clearScene = (): void => {
    sceneRequest.current?.abort()
    releasePixels()
    closeDive(false)
    changes.current.clear()
    comparison.current = { path: '', at: 0, pulseUntil: 0 }
    setScene(null)
    setPlaying(false)
    setTide(false)
    setRangeError('')
    setDirLimit(30)
    setTone(0)
    setQuery('')
    setSearchIndex(0)
    setFocus(null)
    setDrawer('')
    setSubjectFilter('')
    setSourceFilter('')
    setStateFilter('')
    setKindFilter('')
    setWindowRange(null)
    setCustom({ from: '', to: '' })
    setPreset('all')
    cam.current = { ...SEA_OVERVIEW }
    overviewCam.current = null
  }
  const deny = (error: SeaReadError): void => {
    setBusyAttempts(0)
    clearVisit()
    clearScene()
    setDenied(true)
    setSceneStatus(error.message)
    if (error.code === 'E_SEA_DISABLED') props.onDisabled()
  }
  const sea = useSeaRead(deny)
  React.useEffect(() => {
    const lock = () => {
      sea.reset()
      deny(new Error('面板身份已变化，请重新打开意识海。'))
    }
    const refreshAccess = () => {
      sea.reset()
      clearVisit()
      clearScene()
      visit.current.loaded = false
      visit.current.failed = false
      setRetry((n: number) => n + 1)
    }
    ownerSubscribers.add(lock)
    memoryAccessSubscribers.add(refreshAccess)
    return () => {
      ownerSubscribers.delete(lock)
      memoryAccessSubscribers.delete(refreshAccess)
    }
  }, [])
  const retryScene = (): void => {
    if (denied) {
      sea.reset()
      setDenied(false)
      visit.current = { loaded: false, failed: false, saved: false, instance: null, fingerprint: null, baseline: null }
    }
    setRetry((n: number) => n + 1)
  }
  React.useEffect(() => {
    // A cached document can leave before visibilitychange. Clear its pixels and
    // requests immediately, then load a fresh authorized scene on return.
    let away = false
    const change = () => {
      const active = !away && browser.document.visibilityState !== 'hidden'
      setVisible(active)
      if (!active) {
        sea.reset()
        clearScene()
        setRetry((n: number) => n + 1)
      }
    }
    const hide = () => { away = true; change() }
    const show = () => { away = false; change() }
    browser.document.addEventListener('visibilitychange', change)
    browser.addEventListener('pagehide', hide)
    browser.addEventListener('pageshow', show)
    return () => {
      browser.document.removeEventListener('visibilitychange', change)
      browser.removeEventListener('pagehide', hide)
      browser.removeEventListener('pageshow', show)
    }
  }, [])
  React.useEffect(() => {
    if (!visible || denied) return
    const controller = new browser.AbortController() as AbortController
    sceneRequest.current = controller
    // Retire the old detail immediately. A refresh must not race a read of a
    // just-forgotten node against the new scene, or discard its evidence page.
    currentRequest.current?.abort()
    setDetail(null)
    setDetailError('')
    setSceneStatus('读取中')
    const timer = browser.setTimeout(() => {
      const params = new URLSearchParams({ layout: '4' })
      if (windowRange) {
        params.set('from', seaTime(windowRange.from))
        params.set('to', seaTime(windowRange.to))
      }
      const path = '/api/psyche/sea?' + params
      const timeout = browser.setTimeout(() => {
        controller.abort()
        sea.reset()
        deny(new Error('意识海权限复核超时，请重新读取。'))
      }, 8000)
      controller.signal.addEventListener('abort', () => browser.clearTimeout(timeout), { once: true })
      sea.read(path, controller.signal).then((raw) => {
        if (controller.signal.aborted) return
        const body = parseSeaScene(raw)
        setBusyAttempts(0)
        const snapshot = visit.current
        if (scene && (body.instanceKey !== scene.instanceKey || body.fingerprint !== scene.fingerprint ||
            body.layout !== scene.layout || body.core !== scene.core)) {
          clearVisit()
          clearScene()
          sea.reset()
          setRetry((n: number) => n + 1)
          return
        }
        if (scene) {
          const next = new Map(body.nodes.map(node => [node.id, node]))
          const removed = scene.nodes.some((node: SeaNodeView) => {
            const same = next.get(node.id)
            return !same || same.revision !== node.revision || same.label !== node.label
          })
          if (removed) {
            releasePixels()
            closeDive(false)
            setQuery('')
            if (focus && !body.clusters.some(cluster => cluster.key === focus)) setFocus(null)
          }
        }
        if (!body.instanceKey || !body.diffAvailable) {
          if (snapshot.instance !== null) {
            clearVisit()
            closeDive(true)
          }
        } else if (!snapshot.loaded) {
          snapshot.loaded = true
          snapshot.instance = body.instanceKey
          snapshot.fingerprint = body.fingerprint
          try {
            const previous = JSON.parse(browser.localStorage.getItem(SEA_LAST_VISIT) ?? 'null')
            snapshot.baseline = seaVisitBaseline(previous, body, Date.now())
          } catch { snapshot.failed = true }
        } else if (snapshot.instance !== body.instanceKey || snapshot.fingerprint !== body.fingerprint) {
          clearVisit()
          closeDive(true)
          visit.current = { loaded: true, failed: false, saved: false, instance: body.instanceKey, fingerprint: body.fingerprint, baseline: null }
        }
        const previous = comparison.current
        const now = Date.now()
        changes.current = seaChanges(previous.path === path ? scene : null, body, previous.at, now)
        comparison.current = { path, at: now, pulseUntil: changes.current.size && fps ? elapsed.current + 1400 : 0 }
        setSubjectFilter((current: string) => current && body.nodes.some(node => node.subjects.includes(current)) ? current : '')
        setScene(body)
        setSceneStatus('')
      }).catch((error: Error) => {
        if (controller.signal.aborted) return
        if ((error as SeaReadError).status === 429) {
          sea.reset()
          clearScene()
          setDenied(true)
          setBusyAttempts((attempts: number) => attempts + 1)
          setSceneStatus(busyAttempts < 3 ? '本机服务繁忙，稍后自动重试。' : '本机服务持续繁忙，请稍后手动重试。')
        } else if ((error as SeaReadError).status !== 403) {
          setBusyAttempts(0)
          clearScene()
          setDenied(true)
          setSceneStatus(error.message || '读取意识空间失败')
        }
      }).finally(() => browser.clearTimeout(timeout))
    }, windowRange ? 145 : 0)
    return () => { controller.abort(); browser.clearTimeout(timer) }
  }, [windowRange?.from, windowRange?.to, retry, visible, denied])

  React.useEffect(() => {
    if (!visible || !denied || !busyAttempts || busyAttempts > 3) return
    const delay = Math.max(2000 * 2 ** (busyAttempts - 1), ownerBusyUntil - Date.now())
    const timer = browser.setTimeout(retryScene, delay)
    return () => browser.clearTimeout(timer)
  }, [visible, denied, busyAttempts])

  // In the absence of a push channel, renew only a completed, foreground snapshot.
  React.useEffect(() => {
    if (!visible || denied || !scene || sceneStatus || playing) return
    const hasReceipt = scene.nodes.some((node: SeaNodeView) => !!node.recallStage)
    const timer = browser.setTimeout(() => setRetry((n: number) => n + 1), hasReceipt ? 3000 : 10_000)
    return () => browser.clearTimeout(timer)
  }, [visible, denied, scene, sceneStatus, playing])

  const instance = scene?.instanceKey ?? null
  React.useEffect(() => {
    if (!picked || !scene || sceneStatus || denied || !visible) return
    const controller = new browser.AbortController() as AbortController
    currentRequest.current = controller
    setDetail(null)
    const id = picked.id
    const params = new URLSearchParams({ id })
    const expected = detailRequest?.revision ?? picked.revision ?? (picked.node?.kind === 'event' ? null : picked.node?.revision)
    if (detailRequest) {
      if (expected != null) {
        params.set('evidencePage', String(detailRequest.evidencePage))
        params.set('historyPage', String(detailRequest.historyPage))
      }
      params.set('linkPage', String(detailRequest.linkPage))
    }
    if (expected != null) params.set('headRevision', String(expected))
    setDetailError('')
    if (instance) params.set('instance', instance)
    const current = () => !controller.signal.aborted && currentRequest.current === controller
    const timeout = browser.setTimeout(function expireSeaDetail() {
      if (!current()) return
      controller.abort()
      setDetailError('详情读取超时，请重新打开。')
    }, 8000)
    sea.read('/api/psyche/node?' + params, controller.signal).then((body: SeaNodeDetailView) => {
      if (!current()) return
      // Visibility changes can shrink the last evidence page between requests.
      const pages = body.evidencePages ?? 1
      const evidencePage = Math.min(detailRequest?.evidencePage ?? 1, pages)
      if (body.id !== id || body.instanceKey !== instance || (expected != null && body.head?.revision !== expected) ||
          !Number.isSafeInteger(pages) || pages < 1 || (body.evidencePage ?? 1) !== evidencePage ||
          (body.linkPage ?? 1) !== (detailRequest?.linkPage ?? 1) ||
          (body.historyPage ?? 1) !== (detailRequest?.historyPage ?? 1)) {
        clearVisit()
        clearScene()
        retryScene()
        return
      }
      setDetail(body)
    }).catch((error: SeaReadError) => {
      if (!current()) return
      if (error.status === 409 || error.status === 404) {
        clearScene()
        clearVisit()
        retryScene()
      } else setDetailError(error.message || '详情读取失败')
    }).finally(() => browser.clearTimeout(timeout))
    return () => {
      browser.clearTimeout(timeout)
      controller.abort()
      if (currentRequest.current === controller) currentRequest.current = null
    }
  }, [picked?.id, scene, sceneStatus, visible, denied, detailRequest])

  const focusedCluster = scene?.clusters.find((cluster: SeaClusterView) => cluster.key === focus)
  const zoomTo = (x: number, z: number, zoom: number): void => {
    const next = { ...cam.current, x, z, zoom }
    if (fps && effects.camera) destination.current = next
    else cam.current = next
    drawNow.current()
  }
  const toCluster = (key: string | null): void => {
    closeDive(true)
    setFocus(key)
    setTide(false)
    setPlaying(false)
    setDrawer('')
    setDirLimit(30)
    const cluster = scene?.clusters.find((item: SeaClusterView) => item.key === key)
    if (cluster) {
      overviewCam.current ??= { ...cam.current }
      zoomTo(cluster.x, cluster.z, 3.15)
    } else {
      cam.current = overviewCam.current ?? { ...SEA_OVERVIEW }
      overviewCam.current = null
      drawNow.current()
    }
  }
  const browseSubject = (subject: string): void => {
    toCluster(null)
    setQuery('')
    setSearchIndex(0)
    setSubjectFilter(subject)
    setDrawer('directory')
  }
  const findNode = (id: string): SeaNodeView | undefined => scene?.nodes.find((node: SeaNodeView) => node.id === id)
  const openDive = (target: SeaDiveTarget): void => {
    if (!picked) {
      diveCam.current = { ...cam.current }
      returnFocus.current = browser.document.activeElement
    } else if (picked.id !== target.id) {
      if (diveHistory.current.length >= 32) diveHistory.current.shift()
      diveHistory.current.push({ id: picked.id, revision: detail?.head?.revision ?? picked.revision,
        camera: { ...cam.current }, page: detailRequest })
    }
    if (picked?.id !== target.id) invalidateDetail()
    setPicked(target)
    setDrawer('hud')
    if (target.node) zoomTo(target.node.x, target.node.z, Math.max(cam.current.zoom, 2.5))
  }
  const beginDive = (node: SeaNodeView): void => openDive({ id: node.id, label: node.label, node })
  const followDetail = (id: string): void => {
    const node = findNode(id)
    if (!picked || !detail) return
    const revision = detail.triggered?.find((row: { artifactId: string }) => row.artifactId === id)?.revision
      ?? detail.lineage?.find((row: { fromId: string }) => row.fromId === id)?.fromRevision
      ?? detail.relations?.find((row: { targetId: string }) => row.targetId === id)?.targetRevision
    if (node && revision != null && node.revision != null && node.revision !== revision) {
      clearScene()
      retryScene()
      return
    }
    // Never reuse a previous page's statement while the new target is unverified.
    openDive({ id, node, revision, label: node?.label ?? '关联详情' })
  }
  const backDetail = (): void => {
    const entry = diveHistory.current.pop()
    if (!entry) return
    const node = findNode(entry.id)
    destination.current = null
    cam.current = entry.camera
    invalidateDetail(entry.page)
    setPicked({ id: entry.id, revision: entry.revision, label: node?.label ?? '关联详情', node })
    setDrawer('hud')
    drawNow.current()
  }
  const exitDive = (): void => {
    focusBack.current = true
    setDrawer(returnFocus.current?.closest?.('#lb-sea-directory') ? 'directory' : '')
    closeDive(true)
  }
  // Keep the backing store through camera changes, but release it when leaving the view.
  React.useEffect(() => {
    const element = canvas.current
    const layer = atmosphere.current
    if (!element || !visible || denied) return
    return () => {
      pointers.current.clear()
      hitList.current = []
      glows.dispose()
      if (layer) {
        layer.width = 0
        layer.height = 0
      }
      element.width = 0
      element.height = 0
    }
  }, [visible, denied])

  React.useEffect(() => {
    if (!visible || denied) return
    const element = canvas.current
    const holder = main.current
    if (!element || !holder) return
    let ctx: CanvasRenderingContext2D | null
    try { ctx = element.getContext('2d') } catch { ctx = null }
    if (!ctx) return
    const generation = renderGeneration.current
    const overlay = atmosphere.current
    const light = overlay?.getContext('2d')
    const flows: SeaFlowPoint[] = []
    let scheduled: number | null = null
    let disposed = false
    let dirty = true
    let settle: number | null = null
    let last = 0
    let deadline = 0
    let rate = fps
    let slow = 0
    let width = 0
    let height = 0
    let core: { x: number; y: number } | null = null
    let pulses: SeaHit[] = []
    const renderScene = () => {
      const bounds = holder.getBoundingClientRect()
      width = bounds.width
      height = bounds.height
      if (width < 1 || height < 1) {
        hitList.current = []
        pointers.current.clear()
        flows.length = 0
        pulses = []
        core = null
        last = deadline = slow = 0
        for (const target of [element, overlay]) {
          if (!target) continue
          target.width = 0
          target.height = 0
        }
        return
      }
      // Keep each RGBA layer within 32 MiB even on a high-DPI external display.
      const pixel = Math.min(browser.devicePixelRatio || 1, 2, 8192 / Math.max(width, height),
        Math.sqrt(8_388_608 / (width * height)))
      // Geometry and hit testing stay in CSS pixels on both layers.
      const motionPixel = Math.min(1, pixel)
      const scenePixel = settle !== null || destination.current ? motionPixel : pixel
      for (const target of [element, overlay]) {
        if (!target) continue
        const scale = target === element ? scenePixel : motionPixel
        const wide = Math.max(1, Math.floor(width * scale))
        const high = Math.max(1, Math.floor(height * scale))
        if (target.width !== wide) target.width = wide
        if (target.height !== high) target.height = high
      }
      ctx.setTransform(scenePixel, 0, 0, scenePixel, 0, 0)
      light?.setTransform(motionPixel, 0, 0, motionPixel, 0, 0)
      flows.length = 0
      hitList.current = paintSea(ctx, width, height, cam.current, scene, picked ? null : focus, picked?.id ?? null,
        Boolean(picked), matchIds, filters, diffFor, flows, glows)
      pulses = hitList.current.filter((hit: SeaHit) => !hit.cluster && changes.current.has(hit.id)).slice(0, 32)
      core = scene?.core === 'locked' && !picked ? seaProject(cam.current, width, height)(0, 0, 0) : null
      const record = visit.current
      if (scene?.fingerprint && scene.diffAvailable && instance && record.instance === instance && !record.failed && !record.saved && !sceneStatus) {
        record.saved = true
        try {
          browser.localStorage.setItem(SEA_LAST_VISIT, JSON.stringify({
            at: new Date().toISOString(), fingerprint: scene.fingerprint,
          }))
        } catch { record.failed = true; record.baseline = null }
      }
    }
    const request = () => {
      if (!disposed && scheduled === null && generation === renderGeneration.current &&
          browser.document.visibilityState !== 'hidden') scheduled = browser.requestAnimationFrame(draw)
    }
    const draw = (now: number) => {
      scheduled = null
      if (disposed || generation !== renderGeneration.current || browser.document.visibilityState === 'hidden') return
      // Accumulate input in cam.current, then paint the latest position once per interval.
      // Static mode still accepts explicit navigation without starting idle animation.
      if (now + .5 < deadline) { request(); return }
      const gap = last ? now - last : 0
      const step = Math.min(80, gap)
      last = now
      if (!dirty && rate && gap > 1000 / rate * 2) slow++
      else slow = Math.max(0, slow - 1)
      if (slow >= 5) {
        rate = rate > 30 ? 30 : rate > 15 ? 15 : 0
        setFrameLimit(rate)
        slow = 0
      }
      if (rate) {
        elapsed.current += step
        const interval = 1000 / rate
        deadline = Math.max(now, deadline || now) + interval - Math.min(interval / 2, Math.max(0, now - (deadline || now)))
      } else deadline = now + 1000 / 60
      const target = destination.current
      if (target) {
        const current = cam.current
        const ratio = 1 - Math.exp(-step / 75)
        if (!rate || !effects.camera || Math.hypot(target.x - current.x, target.z - current.z, (target.zoom - current.zoom) * 150) < .75) {
          cam.current = target
          destination.current = null
        } else {
          for (const axis of ['x', 'z', 'zoom'] as const) current[axis] += (target[axis] - current[axis]) * ratio
        }
        dirty = true
      }
      if (dirty) { renderScene(); dirty = false }
      if (width < 1 || height < 1) return
      if (light && scene) {
        light.clearRect(0, 0, width, height)
        seaAtmosphere(light, width, height, elapsed.current, core, flows, effects, rate, tone, glows)
        const remaining = comparison.current.pulseUntil - elapsed.current
        if (rate && remaining > 0 && pulses.length) {
          const phase = 1 - remaining / 1400
          for (const hit of pulses) {
            const change: SeaChange | undefined = changes.current.get(hit.id)
            if (!change) continue
            light.strokeStyle = SEA_INK[change]
            light.globalAlpha = 1 - phase
            light.beginPath()
            light.arc(hit.x, hit.y, 6 + phase * (change === 'new' ? 12 : 24), 0, Math.PI * 2)
            light.stroke()
          }
          light.globalAlpha = 1
          request()
        }
        if (rate && (effects.particles || effects.links && flows.length)) request()
      }
      if (destination.current) request()
    }
    const schedule = () => {
      dirty = true
      request()
    }
    drawNow.current = () => {
      if ((browser.devicePixelRatio || 1) > 1 && !destination.current) {
        if (settle !== null) browser.clearTimeout(settle)
        settle = browser.setTimeout(() => {
          settle = null
          schedule()
        }, 180)
      }
      schedule()
    }
    const observer = typeof browser.ResizeObserver === 'function' ? new browser.ResizeObserver(schedule) : null
    observer?.observe(holder)
    browser.addEventListener('resize', schedule)
    schedule()
    return () => {
      disposed = true
      hitList.current = []
      observer?.disconnect()
      browser.removeEventListener('resize', schedule)
      if (settle !== null) browser.clearTimeout(settle)
      if (scheduled !== null) browser.cancelAnimationFrame(scheduled)
      drawNow.current = () => {}
    }
  }, [scene, focus, picked?.id, visible, denied, filters, matchIds, sceneStatus, fps, effects, tone])

  const seriesStart = Date.parse(scene?.bounds.from ?? '')
  const seriesEnd = Date.parse(scene?.bounds.to ?? '')
  const validSeries = Number.isFinite(seriesStart) && Number.isFinite(seriesEnd) && seriesEnd > seriesStart
  const updateRange = (next: SeaWindow, mode: string): void => {
    setPreset(mode)
    setWindowRange(next)
    setCustom({ from: seaDateInput(next.from), to: seaDateInput(next.to) })
  }
  const applyPreset = (key: string): void => {
    setPlaying(false)
    setRangeError('')
    if (key === 'all') {
      setPreset('all')
      setWindowRange(null)
      setCustom({ from: '', to: '' })
      return
    }
    const end = Date.now()
    updateRange({ from: end - Number(key) * SEA_DAY, to: end }, key)
  }
  const cursor = preset === 'cursor' && windowRange ? windowRange.to : null
  const stepRecord = (direction: 'next' | 'previous', autoplay = false): void => {
    if (!validSeries || sceneStatus || denied) return
    const time = cursor === null
      ? direction === 'next' ? seriesStart : seriesEnd
      : Date.parse(scene?.adjacent?.[direction] ?? '')
    if (!Number.isFinite(time)) {
      setPlaying(false)
      return
    }
    closeDive(true)
    setRangeError('')
    setPlaying(autoplay)
    updateRange({ from: time, to: time }, 'cursor')
  }
  const play = (): void => {
    if (playing) { setPlaying(false); return }
    if (cursor !== null && !scene?.adjacent?.next) {
      updateRange({ from: seriesStart, to: seriesStart }, 'cursor')
      setPlaying(true)
    } else stepRecord('next', true)
  }
  React.useEffect(() => {
    if (!playing || !visible || !tide || denied || sceneStatus) return
    if (!validSeries || !scene?.adjacent?.next) {
      setPlaying(false)
      return
    }
    const tick = browser.setTimeout(() => stepRecord('next', true), 850)
    return () => browser.clearTimeout(tick)
  }, [playing, visible, tide, denied, sceneStatus, validSeries, scene, cursor])
  const adjust = (side: 'from' | 'to', value: number): void => {
    setPlaying(false)
    setRangeError('')
    const from = Math.max(seriesStart, Math.min(seriesEnd, windowRange?.from ?? seriesStart))
    const to = Math.max(from, Math.min(seriesEnd, windowRange?.to ?? seriesEnd))
    updateRange(side === 'from' ? { from: Math.min(value, to), to } : { from, to: Math.max(value, from) }, 'custom')
  }
  const applyCustom = (): void => {
    const from = Date.parse(custom.from)
    const to = Date.parse(custom.to)
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      setRangeError('请选择有效的起点和终点，起点应早于或等于终点。')
      return
    }
    setRangeError('')
    setPlaying(false)
    updateRange({ from, to }, 'custom')
  }

  const moveCamera = (dx: number, dy: number, rotate: boolean): void => {
    destination.current = null
    const camera = cam.current
    if (rotate) {
      camera.yaw += dx * .006
      camera.tilt = Math.max(.26, Math.min(.94, camera.tilt + dy * .003))
    } else {
      const rect = main.current?.getBoundingClientRect()
      const zoom = Math.max(.06, Math.min((rect?.width ?? 500) / 1570, (rect?.height ?? 450) / 790) * camera.zoom)
      const x = -dx / zoom
      const z = -dy / (zoom * camera.tilt)
      camera.x = Math.max(-2000, Math.min(2000, camera.x + x * Math.cos(camera.yaw) - z * Math.sin(camera.yaw)))
      camera.z = Math.max(-2000, Math.min(2000, camera.z + x * Math.sin(camera.yaw) + z * Math.cos(camera.yaw)))
    }
    drawNow.current()
  }
  const zoom = (factor: number): void => {
    destination.current = null
    cam.current.zoom = Math.max(.65, Math.min(6, cam.current.zoom * factor))
    drawNow.current()
  }
  const gesture = (factor: number, x: number, y: number, dx = 0, dy = 0): void => {
    const rect = canvas.current?.getBoundingClientRect()
    if (!rect?.width || !rect.height) return
    destination.current = null
    const camera = cam.current
    const point = (left: number, top: number) =>
      seaPlanePoint(camera, rect.width, rect.height, left - rect.left, top - rect.top)
    const anchor = point(x - dx, y - dy)
    camera.zoom = Math.max(.65, Math.min(6, camera.zoom * factor))
    const next = point(x, y)
    camera.x = Math.max(-2000, Math.min(2000, camera.x + anchor.x - next.x))
    camera.z = Math.max(-2000, Math.min(2000, camera.z + anchor.z - next.z))
    drawNow.current()
  }
  const pickHit = (x: number, y: number): void => {
    const targets = hitList.current.map((hit: SeaHit) => ({ hit, distance: Math.hypot(hit.x - x, hit.y - y) }))
      .filter(({ hit, distance }: { hit: SeaHit; distance: number }) => distance <= hit.radius)
      .sort((a: any, b: any) => Number(Boolean(a.hit.cluster)) - Number(Boolean(b.hit.cluster)) || a.distance - b.distance)
    const target = targets[0]?.hit
    if (target?.cluster) toCluster(target.id)
    else if (target) {
      const node = findNode(target.id)
      if (node) { beginDive(node); setDrawer('hud') }
    }
  }
  const searchKeys = (event: any): void => {
    if (composed.current || event.nativeEvent?.isComposing || event.keyCode === 229) return
    const count = Math.min(matches.length, 30)
    if (event.key === 'Escape') { setQuery(''); return }
    if (!count) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setSearchIndex((index: number) => (index + count + step) % count)
    } else if (event.key === 'Enter' && matches[searchIndex]) {
      event.preventDefault()
      beginDive(matches[searchIndex])
      setDrawer('hud')
    }
  }
  const keyCanvas = (event: any): void => {
    const moves: Record<string, number[]> = { ArrowLeft: [-32, 0], ArrowRight: [32, 0], ArrowUp: [0, -32], ArrowDown: [0, 32] }
    const move = moves[event.key]
    if (move) moveCamera(move[0], move[1], event.shiftKey)
    else if (event.key === '+' || event.key === '=') zoom(1.2)
    else if (event.key === '-') zoom(1 / 1.2)
    else if (event.key === 'Home') toCluster(null)
    else return
    event.preventDefault()
  }
  const closeOverlay = (event: any): void => {
    if (event.key !== 'Escape' || event.nativeEvent?.isComposing || composed.current || event.target === search.current) return
    if (picked && diveHistory.current.length) backDetail()
    else if (picked) exitDive()
    else if (drawer) { setDrawer(''); canvas.current?.focus() }
    else if (focus) toCluster(null)
  }

  const toggleLayer = (key:string, enabled:boolean) => {
    const next = new Set<string>(filters)
    if (enabled) next.add(key)
    else next.delete(key)
    setFilters(next)
  }
  const select = (node: SeaNodeView) => { beginDive(node); setDrawer('hud') }
  const entries = searchKey ? matches : matches.filter((node: SeaNodeView) => !focus || node.cluster === focus)
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '') || a.id.localeCompare(b.id))
  const listNodes = entries.slice(0, searchKey ? 30 : dirLimit)
  const startLabel = windowRange ? fmtTime(seaTime(windowRange.from)) : '不限'
  const endLabel = windowRange ? fmtTime(seaTime(windowRange.to)) : '不限'
  const markerKey = (name: string, details: string) => h('li', { key: name }, h('strong', null, name), ' · ', details)
  const activeScene = scene && !denied
  const connections = React.useMemo(() => activeScene && !detailError && picked?.id === detail?.id
    ? seaEdgeReasons(scene, detail, filters) : [], [scene, denied, detailError, picked?.id, detail, filters])
  const currentNode = picked && findNode(picked.id)
  const detailTarget = currentNode ? { id: currentNode.id, node: currentNode, label: currentNode.label } : picked
  const receipts = (scene?.nodes ?? []).filter((node: SeaNodeView) => node.recallStage) as SeaNodeView[]
  return h('div', { className: 'lb-sea-root', 'data-dsh-part': 'sea', onKeyDown: closeOverlay },
    h('style', null, SEA_CSS),
    h('div', { className: 'lb-sea-toolbar' },
      h('div', { className: 'lb-sea-views', 'aria-label': '意识海视角' },
        uiButton('全域', () => toCluster(null), { 'aria-pressed': !focus && !picked && !tide }),
        focus ? uiButton('聚焦意识簇', () => toCluster(focus), { 'aria-pressed': !picked && !tide }) : null,
        picked ? uiButton('意识深潜', () => { setTide(false); setDrawer('hud') }, { 'aria-pressed': !tide }) : null,
        uiButton('潮汐观察', () => { setTide(!tide); setPlaying(false) }, { 'aria-pressed': tide, 'aria-controls': 'lb-sea-tide' })),
      h('input', { ref: search, className: 'lb-input lb-sea-search', type: 'search', value: query, role: 'combobox',
        'aria-label': '搜索当前已加载记忆', placeholder: '搜索当前已加载记忆', 'data-dsh-part': 'sea-search',
        'aria-expanded': listNodes.length > 0 && !!searchKey, 'aria-controls': 'lb-sea-search-results',
        'aria-activedescendant': listNodes.length && searchKey && searchIndex < listNodes.length ? 'lb-sea-match-' + searchIndex : undefined,
        onFocus: () => { if (query) setDrawer('directory') }, onChange: (event: any) => { setQuery(event.target.value); setSearchIndex(0); setDrawer('directory') },
        onKeyDown: searchKeys, onCompositionStart: () => { composed.current = true }, onCompositionEnd: () => { composed.current = false } }),
      h('div', { className: 'lb-sea-tools' },
        uiButton('−', () => zoom(1 / 1.2), { 'aria-label': '缩小意识空间' }),
        uiButton('+', () => zoom(1.2), { 'aria-label': '放大意识空间' }),
        uiButton('复位', () => {
          const point = picked?.node ?? focusedCluster
          cam.current = { ...SEA_OVERVIEW }
          if (point) zoomTo(point.x, point.z, 3.15)
          else drawNow.current()
        }, { 'aria-label': '复位视角' }),
        uiButton(paused ? '恢复动态' : '暂停动态', () => setPaused(!paused), { disabled: reduced || !quality, 'aria-pressed': paused }),
        uiButton('刷新', retryScene, { 'aria-label': '刷新意识空间' }))),
    h('div', { className: 'lb-sea-drawer-buttons' },
      uiButton('意识簇目录', () => setDrawer(drawer === 'directory' ? '' : 'directory'), { 'aria-expanded': drawer === 'directory', 'aria-controls': 'lb-sea-directory' }),
      uiButton(picked ? '深潜详情' : '当前状态', () => setDrawer(drawer === 'hud' ? '' : 'hud'), { 'aria-expanded': drawer === 'hud', 'aria-controls': 'lb-sea-side' })),
    h('div', { className: 'lb-sea-layout' },
      h('aside', { id: 'lb-sea-directory', className: 'lb-sea-side lb-sea-directory', 'data-open': drawer === 'directory', 'aria-label': '意识簇目录' },
        h('details', { open: true }, h('summary', null, '意识簇目录'),
          scene?.clusters.length ? h('ul', { className: 'lb-sea-clusters' }, scene.clusters.map((cluster: SeaClusterView) => h('li', { key: cluster.key },
            uiButton(cluster.name + ' · ' + (cluster.memories + cluster.events), () => toCluster(cluster.key), { 'aria-pressed': focus === cluster.key, className: 'lb-sea-link' }))))
            : h('p', { className: 'lb-help' }, '暂无可见意识簇')),
        h('details', { open: true }, h('summary', null, searchKey ? '搜索结果 · ' + matches.length : '记忆航海日志'),
          subjectFilter ? uiButton(subjectFilter + ' · ' + entries.length + ' ×', () => setSubjectFilter(''), {
            'aria-label': '清除主题筛选 ' + subjectFilter, className: 'lb-button lb-sea-subject',
            autoFocus: true,
          }) : null,
          h('div', { className: 'lb-sea-list-filters' },
            h('select', { 'aria-label': '记忆类型', value: kindFilter, onChange: (event: any) => { setKindFilter(event.target.value); setSearchIndex(0) } },
              h('option', { value: '' }, '全部类型'), Object.entries(SEA_KIND).map(([key, label]) => h('option', { key, value: key }, label))),
            h('select', { 'aria-label': '记忆来源', value: sourceFilter, onChange: (event: any) => { setSourceFilter(event.target.value); setSearchIndex(0) } },
              h('option', { value: '' }, '全部来源'), Object.entries(SEA_CHANNELS).map(([key, label]) => h('option', { key, value: key }, label))),
            h('select', { 'aria-label': '记忆状态', value: stateFilter, onChange: (event: any) => { setStateFilter(event.target.value); setSearchIndex(0) } },
              [['', '全部状态'], ['active', '生效'], ['new', '新增'], ['updated', '更新'], ['disputed', '争议'], ['history', '历史'], ['unproven', '暂无独立支持'],
                ...(activeScene && visible && scene.layout===4 ? [
                  ['isolated', '本图无连线 · '+groupsByLink.isolated.size],
                  ['topicOnly', '仅主题联想 · '+groupsByLink.topicOnly.size],
                ] : [])]
                .map(([key, label]) => h('option', { key, value: key }, label)))),
          stateFilter === 'topicOnly' && groupsByLink.topicOnly.size > 0
            ? uiButton(filters.has('topic') ? '隐藏主题连线' : '显示主题连线', () => toggleLayer('topic',!filters.has('topic')),
                { 'aria-pressed': filters.has('topic'), disabled: !filters.has('memory') })
            : null,
          h('ul', { id: 'lb-sea-search-results', 'data-dsh-part': 'sea-search-results', role: searchKey ? 'listbox' : undefined },
            listNodes.map((node: SeaNodeView, index: number) => h('li', { key: node.id, role: searchKey ? 'presentation' : undefined },
              h('button', { type: 'button', className: 'lb-sea-entry', onClick: () => select(node), id: searchKey ? 'lb-sea-match-' + index : undefined,
                role: searchKey ? 'option' : undefined, 'aria-selected': searchKey ? searchIndex === index : undefined, 'data-active': picked?.id === node.id },
                h('span', null, node.label), h('small', null, seaLabels(node, diffFor(node))),
                h('small', null, node.clusterName, node.at ? ' · ' + fmtTime(node.at) : ' · 时间未知'))))),
          entries.length === 0 ? h('p', { className: 'lb-help' }, filtered ? '没有匹配的可见记忆' : '没有可见记忆') : null,
          !searchKey && entries.length > dirLimit ? uiButton('显示更多', () => setDirLimit((n: number) => n + 30)) : null),
        activeScene ? h('details', { open: receipts.length > 0 },
          h('summary', null, receipts.length ? '本轮回执 · ' + receipts.length : '暂无本轮回执'),
          receipts.map(node => uiButton(SEA_RECEIPTS[node.recallStage!] + ' · ' + node.label, () => select(node),
            { key: node.id, className: 'lb-sea-link' }))) : null,
        h('details', null, h('summary', null, '画面与动态'),
          h('label', { className: 'lb-sea-quality' }, '画质',
            h('select', { value: quality, 'aria-label': '意识海画质', onChange: (event: any) => {
              setQuality(Number(event.target.value))
              setFrameLimit(60)
            } },
              [[0, '静态'], [15, '节能'], [30, '标准'], [60, '高质量']].map(([value, label]) => h('option', { key: value, value }, label)))),
          reduced ? h('p', { className: 'lb-help' }, '已跟随系统减弱动态') : null,
          !reduced && !paused && frameLimit < quality ? h('div', { className: 'lb-row' },
            h('span', { className: 'lb-help', role: 'status' }, frameLimit ? '已自动降至 ' + frameLimit + ' 帧/秒' : '已自动切换为静态'),
            uiButton('重试所选画质', () => setFrameLimit(60))) : null,
          ([['particles', '环境光流'], ['links', '动态关系'], ['mood', '情绪光效'], ['camera', '镜头动画']] as const)
            .map(([key, label]) => h('label', { key, className: 'lb-sea-check' },
              h('input', { type: 'checkbox', checked: effects[key], onChange: () => setEffects({ ...effects, [key]: !effects[key] }) }), label))),
        h('details', null, h('summary', null, '图例与筛选'),
          SEA_FILTERS.map(([key, label]) => h('label', { key, className: 'lb-sea-check' },
            h('input', { type: 'checkbox', checked: filters.has(key),
              onChange: (event: any) => toggleLayer(key,event.target.checked) }), label)),
          h('ul', { className: 'lb-help' }, [
            markerKey('方框', '本轮可核实的记忆回执'), markerKey('金色双环', '稳定信标 · 高置信立场且至少三项独立支持'), markerKey('实心菱形', '至少三项独立支持证据'),
            markerKey('空心菱形', '深层经历'), markerKey('三角形', '争议'), markerKey('细环', '新增'),
            markerKey('虚环', '更新'), markerKey('空心圆', '历史或暂无独立支持'),
            markerKey('箭头', '有方向的触发、演化或因果'), markerKey('点线', '普通关系或弱主题联想'),
          ]))),
      h('main', { ref: main, className: 'lb-sea-water', 'aria-label': '意识空间' },
        h('canvas', { ref: canvas, tabIndex: 0, 'data-dsh-part': 'sea-canvas', 'aria-label': '意识空间图，方向键移动，加号减号缩放，Shift 加方向键旋转',
          onKeyDown: keyCanvas, onWheel: (event: any) => {
            if (event.deltaY) gesture(event.deltaY < 0 ? 1.13 : 1 / 1.13, event.clientX, event.clientY)
          },
          onPointerDown: (event: any) => {
            if (!pointers.current.size) dragged.current = false
            else dragged.current = true
            pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
            event.currentTarget.setPointerCapture?.(event.pointerId)
          },
          onPointerMove: (event: any) => {
            const previous = pointers.current.get(event.pointerId)
            if (!previous) return
            const dx = event.clientX - previous.x
            const dy = event.clientY - previous.y
            const other = [...pointers.current.entries()].find(([key]) => key !== event.pointerId)?.[1]
            if (other) {
              const before = Math.hypot(previous.x - other.x, previous.y - other.y)
              const after = Math.hypot(event.clientX - other.x, event.clientY - other.y)
              if (before > 6 && after > 6) {
                gesture(after / before, (event.clientX + other.x) / 2, (event.clientY + other.y) / 2, dx / 2, dy / 2)
              }
            } else {
              if (!dragged.current && Math.hypot(dx, dy) <= 3) return
              dragged.current = true
              if (event.shiftKey) moveCamera(dx, dy, true)
              else gesture(1, event.clientX, event.clientY, dx, dy)
            }
            pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
          },
          onPointerUp: (event: any) => {
            const previous = pointers.current.get(event.pointerId)
            pointers.current.delete(event.pointerId)
            if (previous && !dragged.current && Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= 3) {
              const rect = event.currentTarget.getBoundingClientRect()
              pickHit(event.clientX - rect.left, event.clientY - rect.top)
            }
          },
          onPointerCancel: (event: any) => pointers.current.delete(event.pointerId),
          onLostPointerCapture: (event: any) => pointers.current.delete(event.pointerId),
        }),
        h('canvas', { ref: atmosphere, className: 'lb-sea-atmosphere', 'aria-hidden': true }),
        h('div', { className: 'lb-sea-caption', role: 'status' },
          h('strong', null, picked ? '意识深潜' : focusedCluster?.name ?? '意识空间'),
          h('span', null, activeScene ? scene.stats.artifacts + ' 条记忆 · ' + scene.stats.events + ' 条经历' : ''),
          activeScene ? h('span', null, scene.core === 'locked' ? '人格核心 · 已锁定' : '人格状态未知') : null,
          activeScene && scene.note ? h('span', null, scene.note) : null),
        sceneStatus || activeScene && scene.nodes.length === 0 ? h('div', { className: 'lb-sea-message', role: 'status' },
          sceneStatus || (windowRange ? '这个时间窗口没有可披露的记忆或经历。' : '暂无可披露的记忆或经历。'),
          sceneStatus === SEA_LAYOUT_ERROR ? uiButton('返回记忆页', props.onDisabled) : null,
          sceneStatus && sceneStatus !== '读取中' ? uiButton('重试', retryScene) : null) : null),
      h('aside', { ref: side, id: 'lb-sea-side', className: 'lb-sea-side lb-sea-right', 'data-open': drawer === 'hud' },
        detailTarget ? h(SeaDetail, {
          key: JSON.stringify([detailTarget.id, detailTarget.node?.revision, ...filters]),
          target: detailTarget, detail, error: detailError,
          connections, onSubject: browseSubject, onLink: followDetail, canBack: diveHistory.current.length > 0,
          onPage: (change: Partial<Omit<SeaDetailPage, 'revision'>>) => {
            if (detail) invalidateDetail({
              evidencePage: detail.evidencePage ?? 1, linkPage: detail.linkPage ?? 1,
              historyPage: detail.historyPage ?? 1, revision: detail.head?.revision ?? null, ...change,
            })
          },
          onBack: backDetail, onClose: exitDive }) : null,
        denied ? h('p', { className: 'lb-help' }, '当前状态不可用') : visible && scene ? h(SeaHud, { read: sea.read, visible, stamp: retry, onTone: setTone }) : null)),
    tide ? h('section', { className: 'lb-sea-tide', id: 'lb-sea-tide', 'data-dsh-part': 'sea-window', 'aria-label': '潮汐时间轴' },
      h('div', { className: 'lb-sea-boxhead' }, h('h2', null, '潮汐观察'), h('span', { className: 'lb-help' }, startLabel + ' — ' + endLabel)),
      h('div', { className: 'lb-sea-tide-row' },
        ['all', '1', '7', '30', '90', '365'].map((key) => uiButton(key === 'all' ? '全部' : key + ' 天', () => applyPreset(key),
          { key, 'aria-pressed': preset === key })),
        scene?.layout === 4 ? h('div', { className: 'lb-sea-tide-row' },
          uiButton('上一时刻', () => stepRecord('previous'), { disabled: !validSeries || !!sceneStatus || (cursor !== null && !scene.adjacent?.previous) }),
          uiButton(playing ? '暂停' : '播放 / 继续', play, { disabled: !playing && (!validSeries || !!sceneStatus || denied) }),
          uiButton('下一时刻', () => stepRecord('next'), { disabled: !validSeries || !!sceneStatus || (cursor !== null && !scene.adjacent?.next) })) : null,
        uiButton('返回当前', () => { applyPreset('all'); retryScene() })),
      cursor !== null && validSeries ? h('div', { className: 'lb-sea-tide-row', role: 'status' },
        h('span', null, '记录时间 ' + fmtTime(seaTime(cursor))),
        h('progress', { 'aria-label': '时间进度', max: seriesEnd - seriesStart, value: cursor - seriesStart }),
        h('span', null, '当前状态栏显示实时值')) : null,
      validSeries ? h('div', { className: 'lb-sea-tide-row' },
        (['from', 'to'] as const).map((side) => h('label', { key: side },
          side === 'from' ? '起始时间' : '结束时间',
          h('input', { type: 'range', min: seriesStart, max: seriesEnd, step: 'any',
            value: Math.max(seriesStart, Math.min(seriesEnd, windowRange?.[side] ?? (side === 'from' ? seriesStart : seriesEnd))),
            onChange: (event: any) => adjust(side, Number(event.target.value)), 'aria-valuetext': side === 'from' ? startLabel : endLabel })))) : null,
      h('div', { className: 'lb-sea-tide-row' },
        (['from', 'to'] as const).map((side) => h('label', { key: side }, side === 'from' ? '开始时间' : '结束时间',
          h('input', { className: 'lb-input', type: 'datetime-local', value: custom[side],
            onChange: (event: any) => setCustom({ ...custom, [side]: event.target.value }) }))),
        uiButton('应用自定义窗口', applyCustom)),
      rangeError ? h('p', { role: 'alert' }, rangeError) : null) : null)
}


// 上次访问快照只存在浏览器；instanceKey 不可靠时不读不写，宁可不标差异。

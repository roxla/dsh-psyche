
const SEA_DAY = 86_400_000
const SEA_LAST_VISIT = 'dsh.psyche.sea.lastVisit.v4'
const SEA_LAYOUT_ERROR = '无法识别意识海布局，请更新宿主中的心灵插件。'

const SEA_RECEIPTS = {
  candidate: '本轮候选', selected: '本轮选中', composed: '本轮已组装',
  verified: '已复核，等待交付', local: '仅本地组装', sent: '已交付，响应待核',
  unknown: '发送结果未知', denied: '已拒绝发送', response: '模型有响应', confirmed: '用户已确认使用',
} as const

function parseSeaScene(body: any): SeaSceneView {
  const legacy = body?.layout === 3
  const clusters = legacy ? body.islands : body?.clusters
  if ((!legacy && body?.layout !== 4) || body.ok !== true || !Array.isArray(clusters) ||
      !Array.isArray(body.nodes) || !Array.isArray(body.edges) || !body.stats || !body.bounds ||
      !clusters.every((item: SeaClusterView) => item && typeof item.key === 'string' && typeof item.name === 'string'
        && Number.isFinite(item.x) && Number.isFinite(item.z) && Number.isInteger(item.memories) && Number.isInteger(item.events))) {
    throw new Error(SEA_LAYOUT_ERROR)
  }
  const nodes: SeaNodeView[] = body.nodes.map((node: SeaNodeView) => {
    if (!node || typeof node.id !== 'string' || typeof node.label !== 'string' ||
        ![node.x, node.y, node.z].every(Number.isFinite)) throw new Error(SEA_LAYOUT_ERROR)
    const recallStage = !legacy && node.recallStage && Object.hasOwn(SEA_RECEIPTS, node.recallStage)
      && Number.isInteger(node.revision) ? node.recallStage : undefined
    const subjects = Array.isArray(node.subjects)
      ? [...new Set(node.subjects.filter(subject => typeof subject === 'string' && subject.trim()))] : []
    return { ...node, subjects, recallStage, revision: legacy ? null : node.revision ?? null, channels: node.channels ?? [] }
  })
  const diffAvailable = !legacy && body.diffAvailable === true && Boolean(body.instanceKey)
    && /^sea-v4:[a-f0-9]{64}$/.test(body.fingerprint)
  // Both the painter and the detail sidebar consume this same checked set.
  const endpoints = new Map(nodes.map(node => [node.id, node]))
  if (endpoints.size !== nodes.length) throw new Error(SEA_LAYOUT_ERROR)
  const validRevision = (node: SeaNodeView) => node.kind === 'event'
    ? node.revision === null
    : node.revision !== null && Number.isSafeInteger(node.revision) && node.revision > 0
  const edges = body.edges.filter((edge: SeaEdgeView) => {
    if (!edge || edge.a === edge.b) return false
    const first = endpoints.get(edge.a)
    const last = endpoints.get(edge.b)
    if (!first || !last) return false
    if (legacy) return true
    const why = edge.why
    if (!why || first.revision !== why.aRevision || last.revision !== why.bRevision) return false
    if (!validRevision(first) || !validRevision(last)) return false
    const fromEvent = first.kind === 'event'
    const toEvent = last.kind === 'event'
    if (edge.kind === 'trigger') return fromEvent && !toEvent
    if (edge.kind === 'caused') return fromEvent && toEvent && ['respondsTo', 'resultedIn'].includes(edge.label)
    if (edge.kind === 'relation') {
      if (fromEvent || toEvent) return fromEvent && toEvent && edge.label === 'relatedTo'
      return ['relatedTo', 'contradicts', 'tensionWith', 'supersedes'].includes(edge.label)
    }
    if (fromEvent || toEvent) return false
    if (edge.kind === 'lineage') return ['derivedFrom', 'revisedFrom', 'splitFrom'].includes(edge.label)
    if (edge.kind !== 'topic' || first.cluster === last.cluster) return false
    const terms = why.terms
    return Array.isArray(terms) && terms.length === 2 && terms[0] !== terms[1] &&
      terms.every(term => typeof term === 'string' && term.length >= 2 && term.length <= 24 &&
        term === term.toLowerCase() && /^[\p{L}\p{N}]+$/u.test(term) &&
        first.label.toLowerCase().includes(term) && last.label.toLowerCase().includes(term))
  })
  return { ...body, clusters, nodes, edges, core: !legacy && body.core === 'locked' ? 'locked' : 'unknown',
    diffAvailable, fingerprint: diffAvailable ? body.fingerprint : null }
}
function seaConnectionGroups(scene:SeaSceneView | null) {
  const isolated = new Set<string>()
  const topicOnly = new Set<string>()
  if (scene?.layout === 4) {
    const topics = new Set<string>()
    const linked = new Set<string>()
    for (const edge of scene.edges) {
      const group = edge.kind === 'topic' ? topics : linked
      group.add(edge.a)
      group.add(edge.b)
    }
    for (const node of scene.nodes) {
      if (node.kind === 'event' || linked.has(node.id)) continue
      if (topics.has(node.id)) topicOnly.add(node.id)
      else isolated.add(node.id)
    }
  }
  return {isolated,topicOnly}
}

const SEA_FILTERS = [
  ['memory', '记忆光点'], ['event', '深层经历'], ['trigger', '触发'], ['lineage', '演化'],
  ['caused', '因果'], ['relation', '关联与争议'], ['topic', '主题联想'],
] as const
const SEA_SECTIONS = [
  ['mood', '情绪'], ['relations', '关系'], ['growth', '成长'], ['intention', '意愿'],
] as const
const SEA_KIND: Record<string, string> = {
  event: '经历', fact: '事实', belief: '看法', impression: '印象', stance: '立场', relationship: '关系', procedure: '做法',
}
const SEA_REASON: Record<string, string> = {
  respondsTo: '由此引发', resultedIn: '导致', relatedTo: '相关', contrastsWith: '相对',
  contradicts: '矛盾', tensionWith: '张力', supersedes: '取代', derivedFrom: '派生',
  revisedFrom: '修订', splitFrom: '拆分', supports: '支持', qualifies: '限定', contextualizes: '提供背景',
}
const SEA_STATES: Record<string, string> = {
  active: '生效', challenged: '存疑', superseded: '已取代', retracted: '已撤回',
  deprecated: '已停用', draft: '草稿', testing: '试行',
}
const SEA_CHANNELS: Record<string, string> = { desktop: '桌面', web: '网页', system: '系统' }

interface SeaWindow {
  from: number
  to: number
}
interface SeaVisit {
  at: string
  instanceKey?: string
  fingerprint: string
}
interface SeaDetailPage {
  evidencePage: number
  historyPage: number
  linkPage: number
  revision: number | null
}
interface SeaDiveTarget {
  id: string
  label: string
  node?: SeaNodeView
  revision?: number
}
interface SeaReadError extends Error { status?: number; code?: string }
type SeaRead = (path: string, signal: AbortSignal) => Promise<any>

function seaTime(value: number): string {
  return new Date(value).toISOString()
}

function seaDateInput(value: number): string {
  return new Date(value - new Date(value).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

function seaVisitBaseline(value: any, scene: Pick<SeaSceneView, 'diffAvailable' | 'instanceKey' | 'fingerprint'>, now: number): SeaVisit | null {
  if (!scene.diffAvailable || !scene.instanceKey || !value) return null
  if (value.instanceKey !== scene.instanceKey && (value.instanceKey !== undefined || !scene.fingerprint?.startsWith('sea-v4:'))) return null
  if (!scene.fingerprint || value.fingerprint !== scene.fingerprint || typeof value.at !== 'string') return null
  const at = Date.parse(value.at)
  return Number.isFinite(at) && at <= now ? value : null
}

function seaDiff(prev: SeaVisit | null, node: Pick<SeaNodeView, 'createdAt' | 'revisedAt'>): 'new' | 'updated' | null {
  if (!prev) return null
  const seen = Date.parse(prev.at)
  if (node.createdAt && Date.parse(node.createdAt) > seen) return 'new'
  if (node.revisedAt && Date.parse(node.revisedAt) > seen) return 'updated'
  return null
}

type SeaChange = 'new' | 'updated'

// Compare consecutive reads of the same window. Entering a window is not a creation event.
function seaChanges(previous: SeaSceneView | null, next: SeaSceneView, since: number, now: number): Map<string, SeaChange> {
  const result = new Map<string, SeaChange>()
  if (!previous || !next.diffAvailable || !next.fingerprint || previous.fingerprint !== next.fingerprint ||
      next.instanceKey !== previous.instanceKey || !since || now < since) return result
  const versions = new Map(previous.nodes.map(node => [node.id, node]))
  for (const node of next.nodes) {
    const old = versions.get(node.id)
    const created = Date.parse(node.createdAt ?? '')
    const revised = Date.parse(node.revisedAt ?? '')
    if (!old && created > since && created <= now) result.set(node.id, 'new')
    else if (old && old.kind === node.kind && node.kind !== 'event' && old.revision !== null &&
      node.revision !== null && node.revision > old.revision && revised > since && revised <= now) {
      result.set(node.id, 'updated')
    }
  }
  return result
}

function seaLabels(node: SeaNodeView, change: string | null): string {
  return [
    SEA_KIND[node.kind] ?? '记忆',
    node.recallStage ? SEA_RECEIPTS[node.recallStage] : '',
    node.marker === 'lighthouse' ? '稳定信标' : node.marker === 'beacon' ? '证据信标' : '',
    node.disputed ? '争议' : seaHistory(node) ? '历史' : SEA_STATES[node.state],
    node.kind !== 'event' && node.weight === 0 ? '暂无独立支持' : '',
    change === 'new' ? '新增' : change === 'updated' ? '最近更新' : '',
  ].filter(Boolean).join(' · ')
}

function seaReadError(status: number, body: any): SeaReadError {
  const error: SeaReadError = new Error(status === 403 ? '本机管理访问未获授权' : errorMessageOf(body, '读取失败（' + status + '）'))
  error.status = status
  error.code = body?.error?.code
  return error
}

function useSeaRead(onDenied: (error: SeaReadError) => void): { read: SeaRead; reset: () => void } {
  const session = React.useRef({ token: '', request: null as Promise<string> | null, controller: null as AbortController | null, generation: 0, active: new Set<AbortController>() })
  const reset = (): void => {
    session.current.generation++
    for (const controller of session.current.active) controller.abort()
    session.current.active.clear()
    session.current.token = ''
    session.current.request = null
    session.current.controller?.abort()
    session.current.controller = null
  }
  React.useEffect(() => reset, [])
  const read: SeaRead = async (path, signal) => {
    const state = session.current
    const generation = state.generation
    const operation = new browser.AbortController() as AbortController
    const cancel = () => operation.abort()
    if (signal.aborted) throw new Error('请求已结束')
    signal.addEventListener('abort', cancel, { once: true })
    state.active.add(operation)
    const current = () => !operation.signal.aborted && state.generation === generation
    try {
      if (!state.token && !state.request) {
        const controller = new browser.AbortController() as AbortController
        state.controller = controller
        state.request = (async () => {
          const response = await ownerHttpFetch('/api/psyche/qq/admin/session', {
            method: 'POST', cache: 'no-store', signal: controller.signal,
            headers: { 'content-type': 'application/json', 'x-psyche-admin-session': '1' }, body: '{}',
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || !body?.token) throw seaReadError(response.status, body)
          if (state.generation === generation) state.token = body.token
          return String(body.token)
        })().finally(() => {
          if (state.generation === generation) state.request = null
        })
      }
      const token = state.token || await state.request
      if (!current() || !token) throw new Error('请求已结束')
      const response = await ownerHttpFetch(path, {
        method: 'GET', cache: 'no-store', signal: operation.signal,
        headers: { accept: 'application/json', 'content-type': 'application/json', 'x-psyche-admin': token },
      })
      const body = await response.json().catch(() => null)
      if (!current()) throw new Error('请求已结束')
      if (!response.ok || body?.ok !== true) throw seaReadError(response.status, body)
      return body
    } catch (error) {
      const failure = error as SeaReadError
      if (current() && (failure.status === 429 || failure.message === 'E_OWNER_BUSY')) {
        failure.status = 429
        failure.message = '本机服务繁忙，请稍后重试。'
      } else if (current() && (failure.status === 403 || failure.status === 401 ||
        failure.message === 'HTTP 401' || failure.message?.startsWith('E_OWNER_'))) {
        reset()
        onDenied(failure)
      }
      throw error
    } finally {
      state.active.delete(operation)
      signal.removeEventListener('abort', cancel)
    }
  }
  return { read, reset }
}

function SeaHud(props: { read: SeaRead; visible: boolean; stamp: number; onTone: (value: number) => void }): any {
  const [refresh, setRefresh] = React.useState(0)
  const [state, setState] = React.useState({} as Record<string, { body?: any; error?: boolean }>)
  React.useEffect(() => {
    if (!props.visible) return
    const controller = new browser.AbortController() as AbortController
    setState({})
    props.onTone(0)
    for (const [section] of SEA_SECTIONS) {
      const publish = (value: { body?: any; error?: boolean }) => {
        if (controller.signal.aborted) return
        if (section === 'mood') {
          const rows = seaMoodRows(value.body)
          if (rows?.length === 8) {
            const total = rows.reduce((sum, row) => sum + (['calm', 'happy', 'curious', 'focused'].includes(row.key) ? row.delta : -row.delta), 0)
            props.onTone(Math.max(-1, Math.min(1, total / 8)))
          }
        }
        setState((old: Record<string, any>) => ({ ...old, [section]: value }))
      }
      props.read('/api/psyche/sea?state=' + section, controller.signal).then(
        (body) => publish({ body }), () => publish({ error: true }),
      )
    }
    return () => controller.abort()
  }, [props.visible, props.stamp, refresh])
  const content = (section: typeof SEA_SECTIONS[number][0]) => {
    const status = state[section]
    if (!status) return h('p', { className: 'lb-help' }, '读取中…')
    if (status.error) return h('p', { className: 'lb-help' }, '读取失败，可以刷新状态。')
    const body = status.body
    if (section === 'mood') {
      const rows = seaMoodRows(body)
      return rows ? h('dl', { className: 'lb-sea-mood' }, rows.map((row) => h('div', { key: row.key },
        h('dt', null, row.label), h('dd', null, row.value.toFixed(2), ' / ', row.baseline.toFixed(2),
          h('span', { className: 'lb-help' }, ' · ', row.delta >= 0 ? '+' : '', row.delta.toFixed(2))))))
        : h('p', { className: 'lb-help' }, '暂无情绪状态')
    }
    if (section === 'relations') {
      return body.contacts?.length ? h('ul', null, body.contacts.map((contact: any, index: number) =>
        h('li', { key: index }, contact.displayName || '未命名联系人', contact.bandLabel ? ' · ' + contact.bandLabel : ' · 暂无关系档位')))
        : h('p', { className: 'lb-help' }, '暂无联系人状态')
    }
    if (section === 'growth') {
      const growth = body.growth
      return growth ? h('div', null, h('p', null, growth.stageLabel || growth.stage),
        growth.confirmed?.length ? h('ul', null, growth.confirmed.slice(0, 3).map((entry: any, index: number) =>
          h('li', { key: index }, entry.statement))) : h('p', { className: 'lb-help' }, '暂无已确认成长'))
        : h('p', { className: 'lb-help' }, '暂无成长阶段')
    }
    const intention = seaIntention(body)
    return h('p', { className: intention ? '' : 'lb-help' }, intention?.text ?? '暂无可显示的当前意愿')
  }
  return h('section', { 'data-dsh-part': 'sea-state-hud', 'aria-label': '当前状态' },
    h('div', { className: 'lb-sea-boxhead' }, h('h2', null, '当前状态'), uiButton('刷新', () => setRefresh((n: number) => n + 1), { 'aria-label': '刷新当前状态' })),
    SEA_SECTIONS.map(([key, label]) => h('section', { key, className: 'lb-sea-hud-section' },
      h('h3', null, label, key === 'mood' ? h('small', null, ' 当前 / 基线') : null), content(key))))
}

function SeaEvidence(props: { detail: SeaNodeDetailView; onPage: (page: number) => void }): any {
  const { detail, onPage } = props
  const page = detail.evidencePage ?? 1
  const pages = detail.evidencePages ?? 1
  const total = detail.evidenceTotal ?? detail.evidence?.length ?? 0
  return h('section', { className: 'lb-sea-hud-section lb-sea-evidence' },
    h('h3', null, '证据 · ' + total + ' 条'),
    total ? h('ul', null, detail.evidence?.map((row, index) => {
      const preview = row.preview
      const cue = preview?.subtitle
      return h('li', { key: index },
        h('strong', null, SEA_REASON[row.relation] ?? row.relation),
        ' · ' + (cue ? '视频字幕' : SEA_CHANNELS[row.channel] ?? row.channel) + ' · 第 ' + row.revision + ' 版',
        h('div', { className: 'lb-help' }, fmtTime(row.createdAt)),
        preview?.title ? h('div', null, preview.title) : null,
        preview ? h('div', { className: 'lb-help' }, preview.url) : null,
        cue ? h('div', null, '首段预览（共 ' + cue.count + ' 段）', h('div', null, cue.from + ' – ' + cue.to),
          h('div', null, cue.excerpt)) : null)
    })) : null,
    pages > 1 ? h('div', { className: 'lb-sea-boxhead' },
      uiButton('上一页', () => onPage(page - 1), { disabled: page <= 1, 'aria-label': '上一页证据' }),
      h('span', { role: 'status' }, page + ' / ' + pages),
      uiButton('下一页', () => onPage(page + 1), { disabled: page >= pages, 'aria-label': '下一页证据' })) : null)
}

function seaEdgeReasons(scene: SeaSceneView | null, detail: SeaNodeDetailView | null, filters: Set<string>) {
  if (scene?.layout !== 4 || !detail || !scene.instanceKey || scene.instanceKey !== detail.instanceKey) return []
  const nodes = new Map(scene.nodes.map(node => [node.id, node]))
  const current = nodes.get(detail.id)
  if (!current || current.revision !== (detail.head?.revision ?? null)) return []
  const rows: { id: string; reason: string; label: string }[] = []
  for (const edge of scene.edges) {
    const why = edge.why
    if (!why || !filters.has(edge.kind) || (edge.a !== current.id && edge.b !== current.id)) continue
    const a = nodes.get(edge.a)
    const b = nodes.get(edge.b)
    if (!a || !b || a.revision !== why.aRevision || b.revision !== why.bRevision) continue
    const target = a === current ? b : a
    if (![a, b].every(node => filters.has(node.kind === 'event' ? 'event' : 'memory'))) continue
    const label = target.label + (target.revision ? ' · 第 ' + target.revision + ' 版' : ' · ' + fmtTime(target.at))
    if (edge.kind === 'topic') {
      if (why.terms?.length !== 2 || why.terms[0] === why.terms[1]) continue
      rows.push({ id: target.id, label, reason: '主题联想 · 共同词「' + why.terms.join('」「') + '」 · 仅供浏览' })
    } else {
      const relation = edge.kind === 'trigger' ? '触发' : SEA_REASON[edge.label] ?? edge.label
      const direction = a === current ? '当前 → 对方' : '对方 → 当前'
      rows.push({ id: target.id, label, reason: relation + ' · ' + direction })
    }
  }
  return rows
}

function SeaDetail(props: { onSubject: (subject: string) => void; connections?: ReturnType<typeof seaEdgeReasons>; onPage: (change: Partial<Omit<SeaDetailPage, 'revision'>>) => void; target: SeaDiveTarget; detail: SeaNodeDetailView | null; error: string; onClose: () => void; onBack: () => void; canBack: boolean; onLink: (id: string) => void }): any {
  const { target, detail } = props
  const { node } = target
  const [connectionPage, setConnectionPage] = React.useState(1)
  const [connectionsOpen, setConnectionsOpen] = React.useState(false)
  const connectionLimit = 8
  const connections = props.connections ?? []
  const pages = Math.max(1, Math.ceil(connections.length / connectionLimit))
  const current = Math.min(connectionPage, pages)
  const offset = (current - 1) * connectionLimit
  const linkPage = detail?.linkPage ?? 1
  const historyPage = detail?.historyPage ?? 1
  const navigation = (name: string, page: number, more: boolean | undefined, select: (page: number) => void) =>
    page > 1 || more ? h('nav', { className: 'lb-sea-boxhead', 'aria-label': name + '分页' },
      uiButton('上一页', () => select(page - 1), { disabled: page <= 1, 'aria-label': '上一页' + name }),
      h('span', { role: 'status' }, name + ' · 第 ' + page + ' 页'),
      uiButton('下一页', () => select(page + 1), { disabled: !more, 'aria-label': '下一页' + name })) : null
  const items = (name: string, rows: any[] | undefined) =>
    rows?.length ? h('section', { className: 'lb-sea-hud-section' }, h('h3', null, name), h('ul', null, rows)) : null
  const link = (id: string, label: string, key: string) =>
    h('li', { key }, uiButton(label, () => props.onLink(id), { className: 'lb-sea-link' }))
  return h('section', { 'data-dsh-part': 'sea-detail', tabIndex: -1, className: 'lb-sea-detail', 'aria-label': '深潜详情' },
    h('div', { className: 'lb-sea-boxhead' }, h('h2', null, '深潜详情'),
      props.canBack ? uiButton('上一级', props.onBack) : null, uiButton('退出', props.onClose, { 'aria-label': '退出深潜' })),
    h('h3', null, detail?.head?.statement ?? target.label),
    node ? h('p', { className: 'lb-help' }, node.reason) : null,
    node ? h('p', { className: 'lb-help' }, seaLabels(node, null), node.at ? ' · ' + fmtTime(node.at) : '') : null,
    node?.subjects.length ? h('div', { className: 'lb-sea-boxhead', role: 'group', 'aria-label': '按主题浏览' },
      h('span', { className: 'lb-help' }, '主题'),
      node.subjects.map(subject => uiButton(subject, () => props.onSubject(subject), {
        key: subject, 'aria-label': '查看同主题记忆 ' + subject, className: 'lb-button lb-sea-subject',
      }))) : null,
    props.error ? h('p', { role: 'alert' }, props.error) : !detail ? h('p', { role: 'status' }, '正在读取可披露详情…') :
    h('div', null,
      detail.kind === 'event' ? h('p', { className: 'lb-help' }, '可披露来源 · ' + (detail.sources?.count ?? 0) + ' 条') : null,
      connections.length ? h('details', { className: 'lb-sea-hud-section', open: connectionsOpen,
        onToggle: (event: any) => setConnectionsOpen(event.currentTarget.open) },
        h('summary', null, '图中连线 · ' + connections.length + ' 条'),
        navigation('连线', current, current < pages, setConnectionPage),
        h('ul', null, connections.slice(offset, offset + connectionLimit).map((row, index) => h('li', { key: offset + index },
          h('div', { className: 'lb-help' }, row.reason),
          uiButton(row.label, () => props.onLink(row.id), { className: 'lb-sea-link',
            'aria-label': row.reason + ' · 查看' + row.label }))))) : null,
      navigation('修订', historyPage, detail.moreHistory, page => props.onPage({ historyPage: page })),
      items('修订', detail.revisions?.slice(1).map((row) => h('li', { key: row.revision },
        '第 ' + row.revision + ' 版 · ' + fmtTime(row.createdAt), h('div', null, row.statement)))),
      detail.kind === 'artifact' ? h(SeaEvidence, { detail, onPage: (evidencePage: number) => props.onPage({ evidencePage }) }) : null,
      navigation('关联', linkPage, detail.moreLinks, page => props.onPage({ linkPage: page })),
      linkPage > 1 && ![detail.triggers,detail.triggered,detail.relations,detail.lineage].some(rows=>rows?.length)
        ? h('p', { className: 'lb-help' }, '本页已无可见关联，可返回上一页。') : null,
      items('触发经历', detail.triggers?.map((row) => link(row.eventId, '经历 · ' + fmtTime(row.at), row.eventId))),
      items('由此形成', detail.triggered?.map((row) => link(row.artifactId, row.statement, row.artifactId))),
      items('相关记忆与经历', detail.relations?.map((row, index) => link(row.targetId,
        (SEA_REASON[row.relation] ?? row.relation) + ' · ' + (row.targetStatement || '经历'), String(index)))),
      items('演化来源', detail.lineage?.map((row, index) => link(row.fromId,
        (SEA_REASON[row.relation] ?? row.relation) + ' · ' + row.fromStatement, String(index))))))
}

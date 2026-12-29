// 心灵 · 浏览器半侧：记忆页（记忆条目、成长候选、联系人）




// ── 提案 / 关系 ───────────────────────────────────────────────
/**
 * 提案页：列出心灵排队等批的改设定建议（分区 / 目标 / 改成什么 / 为什么）。
 * @param props.data 面板快照；proposals 缺省时按空列表处理
 * 纯展示、无副作用——批准只在宿主或命令侧做，面板不提供「通过」按钮（权限边界）。
 */
/**
 * 提案页：待批的在这里决定。
 * @param props.data 面板快照；`props.onDecided` 由页面传入，决定成功后触发重取
 *
 * 为什么批准按钮只对 `pending` 出现：`decideProposal()` 对已处理过的提案会抛 `E_STATE`，
 * 界面上就不该给出一个必然失败的按钮。`life` 的批准不会改配置——文案里写清楚，
 * 免得以为点完参数就变了（真正的机制见 `src/lib/proposals.ts` 文件头）。
 */
/**
 * 记忆页（UI-2b）：最近的高显著度结论 + 待批提案 + 意识海入口。
 * 默认筛选面板快照。主动检索经 Owner 签名，仅展示当前个人可见结论。
 */
function MemoryTab(props: { data: PanelData; stamp: number; onNavigate: (tab: string) => void; onDecided?: () => void }): any {
  const revision = useOwnerRevision()
  const [epoch, setEpoch] = React.useState(memoryEpoch)
  React.useEffect(() => {
    const clear = () => setEpoch(memoryEpoch)
    memoryAccessSubscribers.add(clear)
    clear()
    return () => { memoryAccessSubscribers.delete(clear) }
  }, [])
  const access = revision + '-' + epoch
  type Hit = { artifactId: string; statement: string; revision: number }
  type Search = { access: string; query: string; busy?: boolean; error?: string; hits?: Hit[] }
  const [search, setSearch] = React.useState({ access, query: '' } as Search)
  const request = React.useRef(null as AbortController | null)
  const openPriority = React.useRef(null as ((id: string) => boolean) | null)
  const view: Search = search.access === access ? search : { access, query: '' }
  const query = view.query
  const keyword = query.trim()
  React.useEffect(() => () => {
    request.current?.abort()
    request.current = null
  }, [access])
  const edit = (value: string) => {
    request.current?.abort()
    request.current = null
    setSearch({ access, query: value })
  }
  const lookup = async () => {
    if (!keyword || request.current || revision !== ownerRevision || epoch !== memoryEpoch) return
    if (!psycheOwnerKey) {
      setSearch({ access, query, error: '请先解锁本机 Owner，再搜索本地记忆。' })
      return
    }
    const controller = new browser.AbortController() as AbortController
    request.current = controller
    const current = () => request.current === controller && revision === ownerRevision && epoch === memoryEpoch
    setSearch({ access, query, busy: true })
    try {
      const response = await ownerHttpFetch('/api/psyche/ecosystem', { method: 'POST', signal: controller.signal,
        body: JSON.stringify({ action: 'search-personal-memories', query: keyword }) })
      if (!response.ok) throw new Error()
      const data = await response.json()
      if (!Array.isArray(data.items)) throw new Error()
      if (current()) setSearch({ access, query, hits: data.items })
    } catch {
      if (current()) setSearch({ access, query, error: '搜索未完成，请检查本机授权后再试。' })
    } finally {
      if (request.current === controller) request.current = null
    }
  }
  const mode = props.data.behavior?.injection === false
    ? '自动召回已关闭。仍可手动搜索本地记忆。'
    : props.data.memoryTransport === 'local-only'
      ? '仅本地召回。可搜索和设置优先级，当前宿主不会把受管召回记忆发送给模型。'
      : props.data.memoryTransport === 'per-attempt'
        ? '宿主支持逐次核验。记忆是否实际发送，以本轮记忆回执为准。'
        : '尚未确认宿主的记忆发送能力。可在设置中查看宿主诊断。'
  const all = props.data.salience ?? []
  const matched = keyword
    ? all.filter((item) => item.statement.includes(keyword) || item.kind.includes(keyword))
    : all
  const shown = matched.slice(0, 5)
  const sea = props.data.prefs && props.data.prefs.sea
    ? uiButton('打开意识海', () => props.onNavigate('sea'), { 'aria-label': '打开意识海' })
    : null
  const list = shown.length === 0
    ? empty(keyword ? '没有匹配的结论。' : '还没有可展示的记忆结论。')
    : h('div', null, shown.map((item) =>
        h('div', { key: item.artifactId, className: 'lb-memory-item' },
          h('div', { className: 'lb-memory-head' },
            pill(item.kind, MUTED),
            h('span', { className: 'lb-memory-statement' }, item.statement)),
          h('div', { className: 'lb-help' },
            item.solid ? '候选证据已成型' : '候选证据尚不完整',
            item.reasons.length ? ' · ' + item.reasons.join(' / ') : ''))))
  return h(React.Fragment, null,
    card('记忆结论', h('div', null,
      h('p', { className: 'lb-help', 'data-dsh-part': 'memory-mode', role: 'status' },
        mode + (props.data.behavior?.capture === false ? ' 自动采集已关闭。' : '')),
      h('input', {
        className: 'lb-input lb-memory-search', type: 'search', value: query,
        placeholder: '输入结论关键词或类型', 'aria-label': '搜索记忆结论', maxLength: 80, autoComplete: 'off',
        onChange: (event: any) => edit(String(event.target.value || '')),
        onKeyDown: (event: any) => {
          if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return
          event.preventDefault()
          void lookup()
        },
      }),
      h('div', { className: 'lb-action-group' },
        uiButton(view.busy ? '搜索中…' : '搜索本地记忆', () => void lookup(), { disabled: !keyword || view.busy }),
        query ? uiButton('清空搜索', () => edit('')) : null),
      view.error ? h('p', { role: 'alert' }, view.error) : null,
      view.busy ? h('p', { role: 'status' }, '正在查找个人记忆…') : view.hits ?
        h('div', { 'data-dsh-part': 'personal-memory-hits' },
          h('p', { className: 'lb-help', role: 'status' }, view.hits.length
            ? '本地匹配 ' + view.hits.length + ' 条，按更新时间显示，最多 20 条。'
            : '未找到匹配的个人记忆。试试更短的关键词。'),
          ...view.hits.map(row => h('div', { key: row.artifactId, className: 'lb-memory-item' },
            h('div', { className: 'lb-memory-statement' }, row.statement),
            h('div', { className: 'lb-action-group' },
              h('span', { className: 'lb-help' }, '第 ' + row.revision + ' 版'),
              uiButton('查看与设置优先级', () => {
                if (revision !== ownerRevision || epoch !== memoryEpoch) return
                if (openPriority.current?.(row.artifactId)) edit('')
                else setSearch({ ...view, error: '请等待上一次操作结束后再试。' })
              }))))) :
        h(React.Fragment, null,
          h('div', { className: 'lb-help' }, '默认筛选近期结论，显示前 5 条。按回车搜索本机可见的个人记忆正文，不调用模型。'),
          list)), sea),
    h(MemoryPrioritySection, { recent: all, openPriority, key: 'priority-' + access }),
    h(RecallUseSection, { key: 'use-' + access }),
    h(ExpressionPreferences, { key: 'expression-' + access }),
    h(MemoryHistorySection, { recent: all.slice(0, 5), key: 'history-' + access }),
    h(DiaryReviewSection, { key: 'diary-' + access }),
    h(ProposalsTab, { data: props.data, onDecided: props.onDecided }))
}

interface ExpressionItem {
  candidateId: string
  paused: boolean
  hash: string
  status: 'proposed' | 'confirmed'
  hint: string
  evidence: number
  updatedAt: string
}

function ExpressionPreferences(): any {
  const [view, setView] = React.useState(null as { available: boolean; enabled: boolean; items: ExpressionItem[] } | null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const work = React.useRef(null as AbortController | null)
  React.useEffect(() => () => { work.current?.abort(); work.current = null }, [])
  const run = async (body: Record<string, unknown>) => {
    if (work.current) return
    const controller = new browser.AbortController() as AbortController
    work.current = controller
    setBusy(true)
    setError('')
    try {
      const response = await ownerHttpFetch('/api/psyche/ecosystem', {
        method: 'POST', body: JSON.stringify(body), signal: controller.signal,
      })
      if (!response.ok) throw new Error()
      const result = await response.json()
      if (work.current === controller) setView(result)
    } catch {
      if (work.current === controller) {
        setView(null)
        setError('操作未确认。请检查授权并重新读取偏好。')
      }
    } finally {
      if (work.current === controller) { work.current = null; setBusy(false) }
    }
  }
  const decide = (item: ExpressionItem, decision: 'confirm' | 'withdraw' | 'reject') =>
    void run({ action: 'expression-decision', candidateId: item.candidateId, hash: item.hash, decision })
  return h('details', { className: 'lb-details', 'data-dsh-part': 'expression-preferences' },
    h('summary', null, '长期表达偏好'),
    h('div', { className: 'lb-stack' },
      h('p', { className: 'lb-help' }, '仅用于本人的桌面对话。成长反思从已有记忆中找到明确的长期要求后，你可以在这里确认。当前要求优先，暂停会保留已确认的规则。'),
      h('div', { className: 'lb-action-group' },
        uiButton(busy ? '处理中…' : '读取偏好', () => void run({ action: 'expression-list' }), { disabled: busy }),
        view ? uiButton(view.enabled ? '暂停偏好' : '启用偏好',
          () => void run({ action: 'expression-mode', enabled: !view.enabled }),
          { disabled: busy || (!view.enabled && !view.available) }) : null),
      error ? h('p', { role: 'alert' }, error) : null,
      view ? h('p', { role: 'status' }, !view.available ? '请先开启人格、表达约束和统一投影。'
        : view.enabled ? '已启用，每轮最多使用两条已确认的偏好。' : '已暂停长期表达偏好。') : null,
      view?.items.length === 0 ? empty('还没有来源可核对的表达偏好。') : null,
      ...(view?.items ?? []).map((item: ExpressionItem) => h('div', { key: item.candidateId, className: 'lb-memory-item' },
        h('div', { className: 'lb-memory-statement' }, item.hint),
        h('p', { className: 'lb-help' }, [item.status === 'confirmed' ? '已确认' : '待确认',
          ...(item.paused ? ['此类已暂停'] : []),
          item.evidence + ' 条桌面原话', new Date(item.updatedAt).toLocaleString()].join(' · ')),
        h('div', { className: 'lb-action-group' },
        item.status === 'confirmed' ? uiButton(item.paused ? '恢复此类' : '暂停此类',
          () => void run({ action: 'expression-pause', candidateId: item.candidateId, hash: item.hash, paused: !item.paused }),
          { disabled: busy || (item.paused && !view.available) }) : null,
        item.status === 'confirmed'
          ? uiButton('撤回偏好', () => decide(item, 'withdraw'), { disabled: busy })
          : uiButton('确认偏好', () => decide(item, 'confirm'), { disabled: busy }),
        item.status === 'proposed' ? uiButton('拒绝偏好', () => decide(item, 'reject'), { disabled: busy }) : null)))))
}

interface RecallUseView {
  eventId: number
  turn: number
  recordedAt: number
  statement: string
  kind: 'response' | 'confirmed' | 'withdrawn'
}

function RecallUseSection(): any {
  const [items, setItems] = React.useState(null as RecallUseView[] | null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const work = React.useRef(null as AbortController | null)
  React.useEffect(() => () => { work.current?.abort(); work.current = null }, [])
  const run = async (item?: RecallUseView) => {
    if (work.current) return
    const controller = new browser.AbortController() as AbortController
    work.current = controller
    setBusy(true)
    setError('')
    try {
      const body = item ? { action: 'set-recall-use', eventId: item.eventId, confirmed: item.kind !== 'confirmed' }
        : { action: 'recent-recall-use' }
      const response = await ownerHttpFetch('/api/psyche/ecosystem', { method: 'POST', body: JSON.stringify(body), signal: controller.signal })
      if (!response.ok) throw new Error()
      const result = await response.json()
      if (work.current === controller) setItems(result.items)
    } catch {
      if (work.current === controller) {
        setItems(null)
        setError('请检查授权，重新读取后再试。')
      }
    } finally {
      if (work.current === controller) { work.current = null; setBusy(false) }
    }
  }
  const labels = { response: '待确认', confirmed: '已确认使用', withdrawn: '已撤销' }
  return h('details', { className: 'lb-details', 'data-dsh-part': 'recall-use' },
    h('summary', null, '记忆使用反馈'),
    h('div', { className: 'lb-stack' },
      h('p', { className: 'lb-help' }, '查看个人会话中随模型请求发出并收到回复的记忆。如果回复确实用到了某条记忆，可以确认使用。确认后，同一版本在相关问题中的排序会短期提升，30 天内逐渐恢复。'),
      h('div', { className: 'lb-action-group' }, uiButton(busy ? '处理中…' : '读取近期记录', () => void run(), { disabled: busy })),
      error ? h('p', { role: 'alert' }, error) : null,
      items?.length === 0 ? empty('近期没有可确认的记录。') : null,
      ...(items ?? []).map((item: RecallUseView) => h('div', { key: item.eventId, className: 'lb-memory-item' },
        h('div', { className: 'lb-memory-statement' }, item.statement),
        h('p', { className: 'lb-help', role: 'status' },
          new Date(item.recordedAt).toLocaleString() + ' · 第 ' + item.turn + ' 轮 · ' + labels[item.kind]),
        h('div', { className: 'lb-action-group' }, uiButton(item.kind === 'confirmed' ? '撤销确认' : '确认使用',
          () => void run(item), { disabled: busy })))) ))
}

interface MemoryPriorityView {
  artifactId: string
  revision: number
  statement: string
  category: string | null
  eventId: number
  eligible: boolean
}

function MemoryPrioritySection(props: { recent: { artifactId: string; statement: string }[]
  openPriority: { current: ((id: string) => boolean) | null } }): any {
  const panel = React.useRef(null as HTMLDetailsElement | null)
  const [id, setId] = React.useState('')
  const [items, setItems] = React.useState(null as MemoryPriorityView[] | null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const work = React.useRef(null as AbortController | null)
  React.useEffect(() => () => { work.current?.abort(); work.current = null }, [])
  const labels: Record<string, string> = { requirement: '用户要求', decision: '关键决策', constraint: '项目约束' }
  const run = async (artifactId?: string, item?: MemoryPriorityView, category?: string) => {
    if (work.current) return
    const controller = new browser.AbortController() as AbortController
    work.current = controller
    setBusy(true)
    setError('')
    try {
      const body = item ? { action: 'set-memory-priority', artifactId: item.artifactId,
        revision: item.revision, eventId: item.eventId, category } : { action: 'memory-priorities', artifactId }
      const response = await ownerHttpFetch('/api/psyche/ecosystem', { method: 'POST', body: JSON.stringify(body), signal: controller.signal })
      if (!response.ok) throw new Error()
      const result = await response.json()
      if (work.current === controller) setItems(result.items)
    } catch {
      if (work.current === controller) {
        setItems(null)
        setError('操作未完成，请检查授权并重新读取当前版本。')
      }
    } finally {
      if (work.current === controller) { work.current = null; setBusy(false) }
    }
  }
  const choose = (value: string) => { setId(value); setItems(null); setError('') }
  React.useEffect(() => {
    props.openPriority.current = artifactId => {
      if (work.current || !panel.current) return false
      choose(artifactId)
      panel.current.open = true
      panel.current.querySelector('summary')?.focus()
      // Re-read the live version before allowing an explicit priority decision.
      void run(artifactId)
      return true
    }
    return () => { props.openPriority.current = null }
  }, [props.openPriority])
  return h('details', { ref: panel, className: 'lb-details', 'data-dsh-part': 'memory-priority' },
    h('summary', null, '优先召回的记忆'),
    h('div', { className: 'lb-stack' },
      h('p', { className: 'lb-help' }, '个人会话中，问题命中已确认的短记忆时，最多优先选入一条。含标记在内最多 240 字，且不超过本轮记忆字数预算的三分之一。修订后需重新确认。撤销优先级保留普通检索资格。'),
      props.recent.length ? h('select', { className: 'lb-select', 'aria-label': '选择近期结论', disabled: busy,
        value: props.recent.some(row => row.artifactId === id) ? id : '',
        onChange: (event: any) => choose(event.currentTarget.value) },
      h('option', { value: '' }, '选择近期结论'), ...props.recent.map(row =>
        h('option', { key: row.artifactId, value: row.artifactId }, row.statement.slice(0, 72)))) : null,
      h('input', { className: 'lb-input', placeholder: '记忆 ID', 'aria-label': '优先召回的记忆 ID', value: id, disabled: busy,
        onChange: (event: any) => choose(event.currentTarget.value) }),
      h('div', { className: 'lb-action-group' },
        uiButton('读取当前版本', () => void run(id.trim()), { disabled: busy || !id.trim() }),
        uiButton('最近确认的 20 条', () => { choose(''); void run() }, { disabled: busy })),
      error ? h('p', { role: 'alert' }, error) : null,
      items?.length === 0 ? h('p', { role: 'status' }, '没有符合条件的记忆。') : null,
      ...(items ?? []).map((item: MemoryPriorityView) => {
        const label = item.category ? labels[item.category] : null
        return h('div', { key: item.artifactId, className: 'lb-memory-item' },
          h('div', { className: 'lb-memory-statement' }, item.statement),
          h('p', { className: 'lb-help', role: 'status' }, '第 ' + item.revision + ' 版 · ' +
            (label || '普通召回') + (item.eligible ? '' : ' · 暂不可优先召回')),
          h('div', { className: 'lb-action-group' },
            ...Object.entries(labels).map(([key, text]) => uiButton('确认为' + text,
              () => void run(undefined, item, key), { key, disabled: busy || !item.eligible || key === item.category })),
            label ? uiButton('撤销优先级', () => void run(undefined, item, 'withdraw'), { disabled: busy }) : null))
      })))
}

interface MemoryHistoryView {
  artifactId: string
  revision: number
  statement: string
  statusNote?: string
  history: { recordedAt: string; knownAt: string; validFrom: string | null; validTo: string | null;
    evidence: { relation: string; count: number; firstKnownAt: string }[];
    events?: { type: string; at: string; recordedAt: string }[] }
}

const historyEventLabels: Record<string, string> = {
  conversation: '对话', agreement: '约定', commitment: '承诺', conflict: '冲突', correction: '更正', refusal: '拒绝',
  action_result: '行动结果', contradiction_detected: '发现矛盾', stance_revised: '立场修订', review_result: '复核', fact_learned: '习得事实',
}

function MemoryHistorySection(props: { recent: { artifactId: string; statement: string }[] }): any {
  const [artifactId, setArtifactId] = React.useState('')
  const [knownAt, setKnownAt] = React.useState('')
  const [validAt, setValidAt] = React.useState('')
  const [result, setResult]: [MemoryHistoryView[] | undefined,
    (value: MemoryHistoryView[] | undefined) => void] = React.useState(undefined)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const work = React.useRef(null as AbortController | null)
  React.useEffect(() => () => { work.current?.abort(); work.current = null }, [])
  const changed = () => { setResult(undefined); setError('') }
  const id = artifactId.trim()
  const eligible = (!id || /^art_[a-z0-9]{4,116}$/u.test(id)) && Boolean(knownAt || validAt)
  const submit = async () => {
    if (!eligible || work.current || !psycheOwnerKey) return
    const controller = new browser.AbortController() as AbortController
    work.current = controller
    setBusy(true)
    changed()
    try {
      const body = { action: 'memory-history', ...(id ? { artifactId: id } : { browse: true, limit: 20 }),
        ...(knownAt ? { knownAt: new Date(knownAt).toISOString() } : {}),
        ...(validAt ? { validAt: new Date(validAt).toISOString() } : {}) }
      const response = await ownerHttpFetch('/api/psyche/ecosystem', { method: 'POST', body: JSON.stringify(body), signal: controller.signal })
      if (!response.ok) throw new Error('历史查询失败')
      const { item, items } = await response.json()
      if (work.current === controller) setResult(id ? (item ? [item] : []) : items)
    } catch {
      if (work.current === controller) setError('无法读取历史，请核对时间和 Owner 会话。')
    } finally {
      if (work.current === controller) { work.current = null; setBusy(false) }
    }
  }
  const field = (label: string, type: string, value: string, onChange: (value: string) => void) =>
    h('label', { className: 'lb-stack' }, label, h('input', { className: 'lb-input', type, value, disabled: busy,
      onChange: (event: any) => { onChange(event.currentTarget.value); changed() } }))
  const relationLabels: Record<string, string> = { supports: '支持', contradicts: '反对', qualifies: '限定', contextualizes: '背景' }
  return h('details', { className: 'lb-details' },
    h('summary', null, '按时点查询记忆'),
    h('form', { className: 'lb-stack', onSubmit: (event: any) => { event.preventDefault(); void submit() } },
      props.recent.length ? h('label', { className: 'lb-stack' }, '近期记忆', h('select', { className: 'lb-select', disabled: busy,
        value: props.recent.some(item => item.artifactId === id) ? id : '',
        onChange: (event: any) => { setArtifactId(event.currentTarget.value); changed() } },
      h('option', { value: '' }, '浏览该时点的记忆'), ...props.recent.map(item =>
        h('option', { key: item.artifactId, value: item.artifactId }, item.statement.slice(0, 72))))) : null,
      field('记忆 ID（选填）', 'text', artifactId, setArtifactId),
      h('p', { className: 'lb-help' }, '填写至少一个时间。记忆 ID 留空时，按记录时间从新到旧显示最多 20 条。'),
      h('div', { className: 'lb-history-times' },
        field('当时已知时间（本机时间）', 'datetime-local', knownAt, setKnownAt),
        field('事实有效时间（本机时间）', 'datetime-local', validAt, setValidAt)),
      h('div', null, h('button', { type: 'submit', className: 'lb-button lb-button-primary',
        disabled: busy || !eligible || !psycheOwnerKey }, busy ? '查询中…' : id ? '查询历史' : '浏览历史'))),
    error ? h('p', { className: 'lb-alert', role: 'alert' }, error) : null,
    result?.length === 0 ? h('p', { className: 'lb-help', role: 'status' }, '该时点没有可读取的记忆。') : null,
    result?.length ? h('div', { className: 'lb-stack', role: 'status' },
      ...result.map(item => h('details', { key: `${item.artifactId}-${item.revision}`, className: 'lb-memory-item', open: result.length === 1 },
        h('summary', { className: 'lb-memory-statement' }, item.statement, item.statusNote ? '（有争议）' : ''),
        item.statusNote ? h('p', { className: 'lb-help' }, item.statusNote) : null,
        uiRow('记忆与版本', `${item.artifactId} · 第 ${item.revision} 版`),
        uiRow('记录时间', fmtTime(item.history.recordedAt)),
        uiRow('当时已知时间', fmtTime(item.history.knownAt)),
        uiRow('有效期间', item.history.validFrom
          ? `${fmtTime(item.history.validFrom)} 至 ${fmtTime(item.history.validTo, '未设结束时间')}` : '未记录'),
        ...item.history.evidence.map(entry => h('div', { key: entry.relation },
          uiRow(relationLabels[entry.relation] ?? entry.relation, `${entry.count} 项 · 最早 ${fmtTime(entry.firstKnownAt)}`))),
        ...(item.history.events ?? []).map((entry, index) => h('div', { key: `event-${index}` },
          uiRow(historyEventLabels[entry.type] ?? '关联事件', `发生于 ${fmtTime(entry.at)} · 记录于 ${fmtTime(entry.recordedAt)}`)))))) : null)
}

interface DiaryReviewItem { text: string; ref: { refId: string; refRevision?: number } }
interface DiaryReviewView {
  currentUnderstanding?: { statement: string; decidedAt: string }[]
  selected: string
  start: string
  end: string
  days: { date: string; oneLine: string | null; experiences: DiaryReviewItem[]; decisions: DiaryReviewItem[];
    activities?: { id: string; startedAt: number; executionMode: LifeActivityMode | null;
      evidence: { result: string; domain: string; title: string | null }; rating: LifeActivityRating | null }[];
    pending: DiaryReviewItem[]; saved: { revision: number; body: string } | null }[]
}

function DiaryReviewSection(): any {
  const [date, setDate] = React.useState('')
  const [period, setPeriod] = React.useState('day' as 'day' | 'week')
  const [review, setReview]: [DiaryReviewView | null, (value: DiaryReviewView | null) => void] = React.useState(null)
  const [status, setStatus] = React.useState('')
  const [error, setError] = React.useState('')
  const [pending, setPending] = React.useState(false)
  const busy = React.useRef(false)
  const mounted = React.useRef(true)
  React.useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const request = (action: 'diary-review' | 'diary-save' | 'diary-export') => {
    if (busy.current || !psycheOwnerKey) return
    const owner = psycheOwnerKey
    const epoch = memoryEpoch
    busy.current = true
    setPending(true)
    setStatus(action === 'diary-save' ? '正在保存…' : '正在读取…')
    setError('')
    void postLocalAdminJson('/api/psyche/ecosystem', { action, period, ...(date ? { date } : {}) }).then(result => {
      if (!mounted.current || owner !== psycheOwnerKey || epoch !== memoryEpoch) return
      setReview(result.review)
      setDate(result.review.selected)
      if (action === 'diary-export') {
        const content = result.artifact?.content
        if (result.artifact?.filename !== 'daily-journal.md' || typeof content !== 'string') throw new Error('E_DIARY_EXPORT')
        if (content) saveLedgerDownload('daily-journal.md', content)
        setStatus(content ? '已生成当日日记文件。' : '当天没有可导出的记录。')
        return
      }
      setStatus(action === 'diary-save' ? result.skipped ? '当天没有可以保存的经历。' : '已保存。' : '')
    }).catch(() => {
      if (!mounted.current) return
      setReview(null)
      setStatus('')
      setError('日记操作失败，请确认日期和 Owner 会话。')
    }).finally(() => { busy.current = false; if (mounted.current) setPending(false) })
  }
  const change = () => { setReview(null); setStatus(''); setError('') }
  const items = (label: string, entries: DiaryReviewItem[]): any => entries.length ? h('div', null,
    h('strong', null, label), h('ul', null, ...entries.map(item => h('li', { key: item.ref.refId }, item.text)))) : null
  return h('details', { className: 'lb-details', onToggle: (event: any) => {
    if (!event.currentTarget.open && !busy.current) change()
  } }, h('summary', null, '日记与周结'), psycheOwnerKey ? h('div', { className: 'lb-stack' },
    h('form', { className: 'lb-action-group', onSubmit: (event: any) => { event.preventDefault(); request('diary-review') } },
      h('label', { className: 'lb-stack' }, '日期（北京时间）', h('input', { type: 'date', className: 'lb-input', value: date,
        disabled: pending, onChange: (event: any) => { setDate(event.currentTarget.value); change() } })),
      h('label', { className: 'lb-stack' }, '查看范围', h('select', { className: 'lb-select', value: period,
        disabled: pending, onChange: (event: any) => { setPeriod(event.currentTarget.value); change() } },
        h('option', { value: 'day' }, '当天'), h('option', { value: 'week' }, '所在周（周一至周日）'))),
      h('button', { type: 'submit', className: 'lb-button lb-button-primary', disabled: pending }, '读取回顾'),
      period === 'day' && review?.days.length
        ? uiButton('导出当日日记', () => request('diary-export'), { disabled: pending }) : null,
      period === 'day' && review?.days.some(day => day.oneLine)
        ? uiButton('保存当天日记', () => request('diary-save'), { disabled: pending }) : null),
    status ? h('p', { role: 'status', className: 'lb-help' }, status) : null,
    error ? h('div', { role: 'alert', className: 'lb-alert' }, error) : null,
    review ? h('div', { className: 'lb-stack' },
      review.currentUnderstanding?.length ? h('section', { className: 'lb-card-body lb-stack', style: { overflowWrap: 'anywhere' } },
        h('h3', null, '当前自我认知'),
        h('p', { className: 'lb-help' }, '来自最近确认的成长记录，随确认和撤回更新。'),
        ...review.currentUnderstanding.map((item, index) => h('div', { key: index },
          h('p', null, item.statement),
          h('time', { className: 'lb-help', dateTime: item.decidedAt },
            new Date(item.decidedAt).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' }) + ' 确认')))) : null,
      period === 'week' ? h('p', { className: 'lb-help' }, `${review.start} 至 ${review.end}`) : null,
      review.days.length === 0 ? h('p', { className: 'lb-help' }, '这个时段没有可以回顾的经历。') : null,
      ...review.days.map(day => h('section', { key: day.date, className: 'lb-card-body lb-stack', style: { overflowWrap: 'anywhere' } },
        h('h3', null, day.date), day.oneLine ? h('p', null, day.oneLine) : null,
        day.activities?.length ? h('details', null, h('summary', null, `网页读取记录（${day.activities.length}）`),
          ...day.activities.map(activity => h('div', { key: activity.id, className: 'lb-stack' },
            h('p', null, activity.evidence.title || activity.evidence.domain),
            h('p', { className: 'lb-help' }, [fmtTime(new Date(activity.startedAt).toISOString()),
              activity.executionMode && lifeActivityModes[activity.executionMode], activity.evidence.domain,
              activity.rating && lifeActivityRatings[activity.rating]].filter(Boolean).join(' · ')),
            h('code', null, activity.id)))) : null,
        items('经历', day.experiences.filter(item => item.text !== day.oneLine)), items('决定', day.decisions),
        items('待解决', day.pending), day.saved ? h('details', null, h('summary', null, `已保存日记（版本 ${day.saved.revision}）`),
          h('p', { style: { whiteSpace: 'pre-wrap' } }, day.saved.body)) : null))) : null)
    : h('p', { className: 'lb-help' }, '请在设置中验证 Owner 身份后查看。'))
}

function ProposalsTab(props: { data: PanelData; onDecided?: () => void }): any {
  const items = props.data.proposals ?? []
  const [busy, setBusy] = React.useState('')
  const [note, setNote] = React.useState(null as string | null)
  const [failure, setFailure] = React.useState(null as string | null)

  const decide = (proposalId: string, accept: boolean): void => {
    setBusy(proposalId)
    setFailure(null)
    setNote(null)
    postJson('/api/psyche/proposals/decide', { proposalId, accept })
      .then((payload: any) => {
        setNote(payload && payload.note ? String(payload.note) : '已记录你的决定。')
        if (props.onDecided) props.onDecided()
      })
      .catch((cause: any) => {
        setFailure(`${accept ? '批准' : '驳回'}失败：${cause && cause.message ? cause.message : String(cause)}`)
      })
      .finally(() => setBusy(''))
  }

  const actionButton = (label: string, onClick: () => void, tone: string, disabled: boolean): any =>
    h(
      'button',
      {
        type: 'button',
        onClick,
        disabled,
        style: {
          padding: '3px 10px',
          borderRadius: 5,
          border: `1px solid ${tone}`,
          background: 'transparent',
          color: disabled ? FAINT : tone,
          cursor: disabled ? 'default' : 'pointer',
          fontSize: 12,
        },
      },
      label,
    )

  return card(
    '待批提案',
    items.length === 0
      ? empty('没有提案。心灵想改自己的设定时会先在这里排队等你批。')
      : h(
          'div',
          null,
          items.map((item) =>
            h(
              'div',
              { key: item.proposalId, style: { padding: '8px 0', borderTop: '1px dashed rgba(127,127,127,0.2)' } },
              h(
                'div',
                { style: { display: 'flex', gap: 8, justifyContent: 'space-between', fontSize: 13 } },
                h('span', null, `${item.partition} · ${item.target}`),
                pill(item.status, item.status === 'pending' ? '#c08a2e' : FAINT),
              ),
              h('div', { style: { fontSize: 12, color: MUTED, marginTop: 2 } }, item.change),
              item.rationale
                ? h('div', { style: { fontSize: 12, color: FAINT, marginTop: 2 } }, item.rationale)
                : null,
              h('div', { style: { fontSize: 12, color: FAINT, marginTop: 2 } }, fmtTime(item.createdAt, '时间未知')),
              item.status === 'pending'
                ? h(
                    'div',
                    { style: { display: 'flex', gap: 8, marginTop: 6, alignItems: 'center' } },
                    actionButton('批准', () => decide(item.proposalId, true), OK, busy === item.proposalId),
                    actionButton('驳回', () => decide(item.proposalId, false), BAD, busy === item.proposalId),
                    busy === item.proposalId
                      ? h('span', { style: { fontSize: 12, color: FAINT } }, '正在写入…')
                      : null,
                  )
                : null,
            ),
          ),
          note ? h('div', { style: { fontSize: 12, color: OK, marginTop: 8 } }, note) : null,
          failure ? h('div', { style: { fontSize: 12, color: BAD, marginTop: 8 } }, failure) : null,
        ),
  )
}

function ContactsTab(props: { data: PanelData }): any {
  const items = props.data.contacts ?? []
  return card(
    '认识的人',
    items.length === 0
      ? empty('还没有记下的人。第一次有互动时会自动建档。')
      : h(
          'div',
          null,
          // 没有 displayName 时退回 contactId（不暴露平台原始身份标识）。
          items.map((item) =>
            h(
              'div',
              {
                key: item.contactId,
                style: {
                  display: 'flex',
                  gap: 8,
                  justifyContent: 'space-between',
                  alignItems: 'baseline',
                  padding: '6px 0',
                  borderTop: '1px dashed rgba(127,127,127,0.2)',
                  fontSize: 13,
                },
              },
              h(
                'span',
                null,
                item.displayName ?? item.contactId,
                h('span', { style: { color: FAINT, fontSize: 12, marginLeft: 6 } }, item.platform),
              ),
              h('span', { style: { color: MUTED, fontSize: 12 } }, item.bandLabel ?? '未建档'),
            ),
          ),
        ),
    // 只给档位不给分数：好感是主观量，报出数字就变成考核指标了。
    h('div', { style: { fontSize: 11, color: FAINT, marginTop: 8 } }, '好感只显示档位，不显示分数。'),
  )
}

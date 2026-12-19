type LifeActivityStatus = 'dispatched' | 'succeeded' | 'unknown'
type LifeActivityRating = 'helpful' | 'unhelpful' | 'uncertain' | 'withdrawn'
type LifeActivityMode = 'immediate' | 'scheduled'
type LifeActivityOutcomes = Record<Exclude<LifeActivityRating, 'withdrawn'>, number>
interface LifeActivityPolicy { id: string; revision: number; preferredMode: LifeActivityMode | null; state: string }
type LifeActivityMutation = { action: 'activity-intention'; intentionId: string; revision: number; decision: 'defer' | 'abandon' } |
  { action: 'activity-topic'; key: string; revision: number; decisionId: number; following: boolean } |
  { action: 'activity-feedback'; activityId: string; revision: number; rating: LifeActivityRating } |
  { action: 'activity-reading-policy'; intentionId: string; provider: string; revision: number;
    preferredMode: LifeActivityMode | null; reviewHash?: string }
const intentionDecisionLabels: Record<string, string> = {
  'owner-deferred': '手动延后一小时', 'owner-abandoned': '手动放弃本次意愿', 'topic-stopped': '已停止关注',
  'duplicate-evidence': '同一证据已有意愿', 'lower-priority': '优先处理其他意愿',
}

interface LifeActivityTraceView {
  activity: { scheduled?: WebActivityStatus['scheduled']; providerAvailable?: boolean; budgetAvailableAt?: number | null
    used: number; limit: number; active: boolean; foregroundBusy: boolean; writesFrozen: boolean;
    topics: { key: string; revision: number; decisionId: number; followed: boolean; stopped: boolean
      statement: string; count: number; lastSeenAt: string; update?: LearningSource }[]
    decisions: { statement: string; status: 'deferred' | 'abandoned'; reason: string; updatedAt: number; reevaluateAt: number | null }[]
    intentions: { intentionId: string; statement: string; expiresAt: number; revision: number }[] }
  items: { id: string; provider: string; status: LifeActivityStatus; startedAt: number; finishedAt: number | null;
    executionMode: LifeActivityMode | null; feedback: { revision: number; rating: LifeActivityRating | null } | null;
    policyAdoption: 'applied' | 'overridden' | null;
    evidence: { result: string; title: string | null; domain: string } | null }[]
  reflections: { provider: string; intentionId: string; status: string; outcomes: Record<LifeActivityMode, LifeActivityOutcomes>;
    review: { hash: string } | null; policy: LifeActivityPolicy | null; statement: string | null;
    samples: { id: string; result: string; startedAt: number; executionMode: LifeActivityMode; rating: LifeActivityRating;
      policyAdoption: 'applied' | 'overridden' | null; policyRevision: number | null }[] }[]
  policies: (LifeActivityPolicy & { intentionId: string; provider: string; statement: string | null })[]
  next: string | null
}

const lifeActivityLabels: Record<LifeActivityStatus, string> = {
  dispatched: '进行中', succeeded: '已完成', unknown: '结果未知',
}
const lifeActivityRatings: Record<LifeActivityRating, string> = { helpful: '有帮助', unhelpful: '帮助不大', uncertain: '继续观察', withdrawn: '已撤回' }
const lifeActivityModes: Record<LifeActivityMode, string> = { immediate: '立即读取', scheduled: '预约读取' }

type LedgerFilename = 'activity-trace.jsonl' | 'reflection-trace.jsonl' | 'daily-journal.md' | 'project-brief.md' | 'runtime-snapshot.json'
  | 'decision-trace.jsonl' | 'persona-brief.md' | `erase-proof-${number}.json`

function saveLedgerDownload(filename: LedgerFilename, text: string): void {
  if (!text) return
  const type = filename.endsWith('.md') ? 'text/markdown' : filename.endsWith('.json') ? 'application/json' : 'application/x-ndjson'
  const url = browser.URL.createObjectURL(new browser.Blob([text], { type: type + ';charset=utf-8' }))
  const link = browser.document.createElement('a')
  link.href = url
  link.download = filename
  try { link.click() } finally { browser.setTimeout(() => browser.URL.revokeObjectURL(url), 1000) }
}

function LedgerExport(props: { kind: 'persona-brief' | 'decision-trace'; range?: string }): any {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [next, setNext] = React.useState(null as string | null)
  const request = React.useRef(null as AbortController | null)
  React.useEffect(() => () => request.current?.abort(), [])
  const persona = props.kind === 'persona-brief'
  const filename = persona ? 'persona-brief.md' : 'decision-trace.jsonl'
  const download = async (before?: string) => {
    if (request.current || !psycheOwnerKey) return
    const revision = ownerRevision
    const controller = new browser.AbortController() as AbortController
    request.current = controller
    setBusy(true)
    setError('')
    try {
      const body = persona ? { action: props.kind } : { action: props.kind, before,
        range: props.range === 'all' ? 'all' : Number(props.range) }
      const response = await ownerHttpFetch('/api/psyche/ecosystem', { method: 'POST', signal: controller.signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const { artifact } = await response.json()
      if (controller.signal.aborted || revision !== ownerRevision) return
      if (!response.ok || artifact?.filename !== filename || typeof artifact.content !== 'string') throw new Error()
      setNext(artifact.next ?? null)
      if (artifact.content) saveLedgerDownload(filename, artifact.content)
      else setError('所选时间内没有可导出的记录。')
    } catch {
      if (!controller.signal.aborted && revision === ownerRevision) setError('导出失败，请检查 Owner 会话与当前授权。')
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return psycheOwnerKey ? h('div', { className: 'lb-action-group' },
    uiButton(persona ? '导出人格简报' : '导出决策记录', () => void download(), { disabled: busy }),
    next ? uiButton('导出下一页决策', () => void download(next), { disabled: busy }) : null,
    error ? h('span', { role: 'status', className: 'lb-help' }, error) : null) : null
}

function LifeActivitySection({ onNavigate }: { onNavigate: (page: string) => void }): any {
  const ownerKey = useOwnerRevision()
  const [range, setRange] = React.useState('7')
  const [status, setStatus] = React.useState('all')
  const [before, setBefore] = React.useState(null as string | null)
  const [trace, setTrace]: [LifeActivityTraceView | null, (value: LifeActivityTraceView | null) => void] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const epoch = React.useRef(0)
  const pending = React.useRef(false)
  React.useEffect(() => () => { epoch.current++ }, [])

  const request = (cursor: string | null, download?: 'activities' | 'reflections', mutation?: LifeActivityMutation) => {
    const owner = psycheOwnerKey
    if (pending.current || !owner) return
    const revision = ++epoch.current
    pending.current = true
    setBusy(true)
    setError('')
    void (async () => {
      if (mutation) await postLocalAdminJson('/api/psyche/ecosystem', mutation)
      if (download === 'reflections') return postLocalAdminJson('/api/psyche/ecosystem', ownerActivityCommand('reflection-export', null))
      return postLocalAdminJson('/api/psyche/ecosystem', ownerActivityCommand('trace', { status, range: range === 'all' ? range : Number(range),
        ...(cursor ? { before: cursor } : {}) }))
    })().then(payload => {
      if (revision !== epoch.current || owner !== psycheOwnerKey) return
      if (download === 'reflections') {
        const artifact = payload.artifact
        if (artifact?.filename !== 'reflection-trace.jsonl' || typeof artifact.content !== 'string') throw new Error('E_REFLECTION_EXPORT')
        if (artifact.content) saveLedgerDownload('reflection-trace.jsonl', artifact.content)
        else setError('当前没有可导出的反思记录。')
        return
      }
      const current: LifeActivityTraceView = payload.trace
      setTrace(current)
      setBefore(cursor)
      if (download !== 'activities' || !current.items.length) return
      const text = current.items.map(item => JSON.stringify(item)).join('\n') + '\n'
      saveLedgerDownload('activity-trace.jsonl', text)
    }).catch(() => {
      if (revision !== epoch.current || owner !== psycheOwnerKey) return
      if (download === 'reflections') { setError('未能导出当前反思，请重新验证 Owner 后重试。'); return }
      setTrace(null)
      setError(mutation ? '操作未能确认，请重新读取活动和证据后核对。' : '未能读取活动记录，请重新验证 Owner 后重试。')
    }).finally(() => {
      pending.current = false
      if (revision === epoch.current) setBusy(false)
    })
  }
  const clear = () => { setTrace(null); setBefore(null); setError('') }
  const feedbackControl = (item: LifeActivityTraceView['items'][number], frozen: boolean) => {
    const feedback = item.feedback
    if (!feedback) return null
    const rate = (rating: LifeActivityRating) => request(before, undefined,
      { action: 'activity-feedback', activityId: item.id, revision: feedback.revision, rating })
    return h('details', null, h('summary', null, feedback.rating ? `反馈 · ${lifeActivityRatings[feedback.rating]}` : '评价这次读取'),
      h('div', { className: 'lb-action-group' }, ...(['helpful', 'unhelpful', 'uncertain'] as const).map(rating =>
        uiButton(lifeActivityRatings[rating], () => rate(rating), { key: rating, disabled: busy || frozen || feedback.rating === rating })),
      feedback.rating && feedback.rating !== 'withdrawn'
        ? uiButton('撤回反馈', () => rate('withdrawn'), { disabled: busy || frozen }) : null))
  }
  const reflections = (items: LifeActivityTraceView['reflections'], frozen: boolean) => items.length
    ? h('details', null, h('summary', null, '近 90 天行为反思'),
    ...items.map(item => h('section', { className: 'lb-stack', key: `${item.provider}/${item.intentionId}` },
      uiRow(item.statement || '同一网页意愿的读取方式', item.review ? '可人工评估' :
        item.status === 'ready-for-review' ? '意愿或依据已变化' : '样本不足，继续观察', item.provider),
      ...Object.entries(item.outcomes).map(([mode, results]) => uiRow(lifeActivityModes[mode as LifeActivityMode],
        `有帮助 ${results.helpful} · 帮助不大 ${results.unhelpful} · 继续观察 ${results.uncertain}`)),
      h('ul', { className: 'lb-help' }, ...item.samples.map(sample => h('li', { key: sample.id },
        `${fmtTime(new Date(sample.startedAt).toISOString())} · ${lifeActivityModes[sample.executionMode]} · ${lifeActivityRatings[sample.rating]} · ${sample.result}`,
        sample.policyAdoption ? ` · ${sample.policyAdoption === 'applied' ? '采用规则' : '经确认覆盖规则'}` +
          (sample.policyRevision === null || sample.policyRevision === undefined ? '' : ` v${sample.policyRevision}`) : null))),
      item.review ? h('div', { className: 'lb-action-group' }, ...(['immediate', 'scheduled'] as const).map(mode =>
        uiButton(`确认优先${lifeActivityModes[mode]}`, () => request(before, undefined, { action: 'activity-reading-policy',
          intentionId: item.intentionId, provider: item.provider, revision: item.policy?.revision ?? 0,
          preferredMode: mode, reviewHash: item.review?.hash }),
        { key: mode, disabled: busy || frozen || (item.policy?.preferredMode === mode && item.policy.state === 'active') }))) : null))) : null
  const activeRules = (items: LifeActivityTraceView['policies'], frozen: boolean) => items.length
    ? h('details', null, h('summary', null, '已确认读取规则'), ...items.map(item => h('div', { key: item.id },
      uiRow(item.preferredMode ? `优先${lifeActivityModes[item.preferredMode]}` : '读取规则',
        uiButton('撤回规则', () => request(before, undefined, { action: 'activity-reading-policy', intentionId: item.intentionId,
          provider: item.provider, revision: item.revision, preferredMode: null }), { disabled: busy || frozen }),
        item.state === 'active' ? item.statement ?? item.provider : '依据或意愿已变化，规则已停用。')))) : null
  return h('details', { className: 'lb-details' }, h('summary', null, '生活与活动'),
    psycheOwnerKey ? h('div', { className: 'lb-stack' },
      h('form', { className: 'lb-action-group', onSubmit: (event: any) => { event.preventDefault(); request(null) } },
        h('label', { className: 'lb-stack' }, '时间范围', h('select', { className: 'lb-select', value: range, disabled: busy,
          onChange: (event: any) => { setRange(event.currentTarget.value); clear() } },
        h('option', { value: '1' }, '最近 24 小时'), h('option', { value: '7' }, '最近 7 天'),
        h('option', { value: '30' }, '最近 30 天'), h('option', { value: 'all' }, '全部'))),
        h('label', { className: 'lb-stack' }, '执行状态', h('select', { className: 'lb-select', value: status, disabled: busy,
          onChange: (event: any) => { setStatus(event.currentTarget.value); clear() } },
        h('option', { value: 'all' }, '全部状态'), ...Object.entries(lifeActivityLabels).map(([key, label]) =>
          h('option', { key, value: key }, label)))),
        h('button', { type: 'submit', className: 'lb-button lb-button-primary', disabled: busy }, '读取记录'),
        trace?.items.length ? uiButton('导出本页', () => request(before, 'activities'), { disabled: busy }) : null,
        trace && (trace.reflections.length || trace.policies.length)
          ? uiButton('导出行为反思', () => request(before, 'reflections'), { disabled: busy }) : null),
      h('div', { className: 'lb-action-group' },
        h(LedgerExport, { key: ownerKey + '/' + range, kind: 'decision-trace', range }),
        h('span', { className: 'lb-help' }, '按所选时间范围导出，每页最多 100 条。')),
      busy ? h('p', { className: 'lb-help', role: 'status' }, '正在读取活动记录…') : null,
      error ? h('div', { className: 'lb-alert', role: 'alert' }, error) : null,
      trace ? h('div', { className: 'lb-stack' },
        uiRow('网页活动预算（滚动 24 小时）', `${trace.activity.used} / ${trace.activity.limit}`,
          trace.activity.limit === 0 ? '网页活动额度已关闭' : trace.activity.budgetAvailableAt
            ? '下一个名额预计释放于 ' + fmtTime(new Date(trace.activity.budgetAvailableAt).toISOString()) : undefined),
        trace.activity.providerAvailable === false ? uiRow('网页读取能力', '当前不可用') : null,
        trace.activity.scheduled ? uiRow(activeWebSchedule(trace.activity.scheduled.state) ? '下一次网页预约' : '最近网页预约',
          webScheduleLabels[trace.activity.scheduled.state] ?? '状态待核对',
          [fmtTime(new Date(trace.activity.scheduled.dueAt).toISOString()),
            trace.activity.scheduled.repeatCount ? `第 ${trace.activity.scheduled.occurrence} / ${trace.activity.scheduled.repeatCount} 次` : '',
            trace.activity.scheduled.durable && activeWebSchedule(trace.activity.scheduled.state) ? '重启后继续' : '',
            trace.activity.scheduled.reason ? ecosystemReasons[trace.activity.scheduled.reason] : ''].filter(Boolean).join(' · ')) : null,
        uiRow('当前任务', trace.activity.active ? '网页活动进行中' : '暂无活动',
          trace.activity.foregroundBusy ? '前台任务执行中' : trace.activity.writesFrozen ? '记忆写入已暂停' : undefined),
        trace.activity.topics?.length ? h('details', null, h('summary', null, '长期关注与近 14 天反复出现的主题'),
          h('p', { className: 'lb-help' }, '长期关注会保留当前版本的主题。停止关注会结束相关意愿。网页回访须单独确认。'),
          ...trace.activity.topics.map(item => h('section', { key: item.key, className: 'lb-stack' },
            uiRow(item.statement, item.followed ? '长期关注中' : item.stopped ? '已停止' : '近期出现',
              item.count + ' 项独立支持依据 · 最近一次 ' + fmtTime(item.lastSeenAt)),
            item.update ? h(WebLearningSection, { key: item.update.sourceId, source: item.update }) : null,
            h('div', { className: 'lb-action-group' }, uiButton(item.followed ? '停止关注' : '长期关注',
              () => request(before, undefined, { action: 'activity-topic', key: item.key, revision: item.revision,
                decisionId: item.decisionId, following: !item.followed }),
              { disabled: busy || trace.activity.writesFrozen }))))) : null,
        trace.activity.intentions.length ? h('div', null, h('strong', null, '当前意愿'),
          h('ul', null, ...trace.activity.intentions.map(item => h('li', { key: item.intentionId }, item.statement,
            item.expiresAt ? h('div', { className: 'lb-help' }, '有效至 ' + fmtTime(new Date(item.expiresAt).toISOString())) : null,
            h('div', { className: 'lb-action-group' },
              uiButton('延后一小时', () => request(before, undefined, { action: 'activity-intention',
                intentionId: item.intentionId, revision: item.revision, decision: 'defer' }),
              { disabled: busy || trace.activity.writesFrozen || item.expiresAt <= Date.now() + 3600000 }),
              uiButton('放弃本次意愿', () => {
                if (browser.confirm('放弃本次意愿并使关联预约失效？')) request(before, undefined, { action: 'activity-intention',
                  intentionId: item.intentionId, revision: item.revision, decision: 'abandon' })
              }, { disabled: busy || trace.activity.writesFrozen })))))) : null,
        trace.activity.decisions?.length ? h('details', null, h('summary', null, '延后及近七天放弃的意愿'),
          ...trace.activity.decisions.map((item, index) => h('div', { key: index },
            uiRow(item.statement, intentionDecisionLabels[item.reason] ?? (item.status === 'deferred' ? '已延后' : '已放弃'),
              fmtTime(new Date(item.updatedAt).toISOString()) + (item.reevaluateAt
                ? ' · 可重新评估 ' + fmtTime(new Date(item.reevaluateAt).toISOString()) : ''))))) : null,
        trace.items.length ? h('div', { className: 'lb-stack' }, ...trace.items.map(item => h('div', { key: item.id },
          uiRow(item.evidence?.title || '读取公开网页', uiBadge(lifeActivityLabels[item.status], item.status === 'succeeded' ? 'ok' : 'warn'),
            `${fmtTime(new Date(item.startedAt).toISOString())} · ${item.evidence
              ? item.evidence.domain + ' · ' + item.evidence.result
              : item.status === 'succeeded' ? '结果依据已不可读取' : item.status === 'unknown' ? '未取得可确认结果' : item.provider}`),
          item.policyAdoption ? h('p', { className: 'lb-help' }, item.policyAdoption === 'applied' ? '已采用读取规则。' : '本次经确认改用另一种读取方式。') : null,
          feedbackControl(item, trace.activity.writesFrozen))))
          : h('p', { className: 'lb-help' }, '所选范围没有活动记录。'),
        trace.next || before ? h('div', { className: 'lb-action-group' },
          before ? uiButton('回到第一页', () => request(null), { disabled: busy }) : null,
          trace.next ? uiButton('下一页', () => request(trace.next), { disabled: busy }) : null) : null,
        reflections(trace.reflections, trace.activity.writesFrozen),
        activeRules(trace.policies, trace.activity.writesFrozen),
        uiButton('查看日记与周结', () => onNavigate('memory'))) : null)
      : h('p', { className: 'lb-help' }, '验证 Owner 身份后可查看。'))
}

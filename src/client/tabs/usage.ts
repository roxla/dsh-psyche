// 心灵 · 浏览器半侧：花费页


// ── 花费页（v29.67 起为一级页签） ─────────────────────────────
/**
 * 花费页（2026-11 需求：合并原「用量」「花费」两页；v29.67 从「设置」下的隐藏路由升为一级页签）。
 *
 * 两页原本共用一个接口，只是回答的问题不同——用量答「这一轮花了多少」，
 * 花费答「钱花在哪些小时、哪些会话」。合并后页头切区间与刻度，同屏给：
 * KPI → 逐时走势 → 会话十列明细 → 价目表；一个接口、一次请求。
 * @param props.stamp 父级刷新计数器；变了就重新统计
 * 状态：本地 hours / metric；副作用只有一次 fetch。
 */
function UsageSpendTab(props: { stamp: number }): any {
  const RANGES: { hours: number; label: string }[] = [
    { hours: -1, label: '今天' },
    { hours: 24, label: '24 小时' },
    { hours: 72, label: '3 天' },
    { hours: 168, label: '7 天' },
    { hours: 720, label: '30 天' },
    { hours: 0, label: '全部' },
    { hours: -2, label: '自定义' },
  ]
  const [hours, setHours] = React.useState(72)
  const [from, setFrom] = React.useState('')
  const [to, setTo] = React.useState('')
  const [filters, setFilters] = React.useState({} as Record<string, string>)
  const names: Record<string, string> = { internal: '插件内部', desktop: '桌面对话', 'qq-private': 'QQ 私聊', 'qq-group': 'QQ 群聊', pet: '桌宠对话' }
  // React 在这里是 any，泛型参数会报「Untyped function calls may not accept type arguments」，
  // 所以状态类型用 `as` 收窄，而不是给 useState 传类型实参。
  // 图表 / 数字 两个出口；图表是默认（一张图里 token 与花费并排）。
  const [view, setView] = React.useState('chart' as 'chart' | 'number')
  const query = new URLSearchParams({ hours: String(Math.max(0, hours)) })
  if (hours === -1) query.set('from', String(new Date().setHours(0, 0, 0, 0)))
  if (hours === -2) {
    if (from) query.set('from', String(new Date(`${from}T00:00:00`).getTime()))
    if (to) query.set('to', String(new Date(`${to}T23:59:59.999`).getTime()))
  }
  for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value as string)
  const { data, error } = useEndpoint<UsageView>(`/api/psyche/usage?${query}`, props.stamp)
  // 先判 error 再判 !data：两者都没有才是真的「还在统计」。
  if (error) {
    return h(
      'div',
      { style: { gridColumn: '1 / -1' } },
      card('花费', h('div', { style: { color: BAD, fontSize: 13 } }, `读取失败：${error}`)),
    )
  }
  if (!data) {
    return h(
      'div',
      { style: { gridColumn: '1 / -1' } },
      card('花费', h('div', { style: { color: MUTED, fontSize: 13 } }, '正在统计…')),
    )
  }

  const totals = data.totals
  const symbol = totals.cost.symbol || data.priceTable.symbol
  const categoryRows = data.ledger?.categories ?? []
  const retention = data.ledger?.retention
  const historyNote = retention?.possiblyIncomplete && retention.earliest !== null
    ? `账本已达 ${retention.limit.toLocaleString()} 笔上限，最早保留至 ${new Date(retention.earliest).toLocaleString()}。本次区间的历史可能不完整。` : ''
  const invalidRange = hours === -2 && from && to && from > to
  const costs = data.ledger?.pricedTotals ?? []
  const recordedCalls = totals.calls + (data.unavailableCalls ?? 0)
  const unverifiedZeros = data.ledger?.unverifiedZeros ?? 0
  const missingReceipts = (data.unavailableCalls ?? 0) - unverifiedZeros
  const costText = (amount: number, count: number | undefined) => count === 0 ? (costs.length > 1 ? '—' : '未知') : moneyText(amount, symbol)
  const priceTotals = data.ledger ? costs.map(entry => `${moneyText(entry.total, entry.symbol)} ${entry.currency}`).join(' · ') || (recordedCalls ? '未知' : '—')
    : moneyText(totals.cost.total, symbol)
  const buckets = data.byHour
  // 两个系列各自按自身最大值归一（token 与钱不能加在一起算），图例里注明口径。
  const maxTokens = buckets.reduce((max, bucket) => Math.max(max, bucket.tokens), 0)
  const maxCost = buckets.reduce((max, bucket) => Math.max(max, bucket.cost), 0)
  const shownTokens = buckets.reduce((sum, bucket) => sum + bucket.tokens, 0)
  const shownCost = buckets.reduce((sum, bucket) => sum + bucket.cost, 0)
  const shownPriced = buckets.reduce((sum, bucket) => sum + (bucket.pricedCalls ?? bucket.calls), 0)

  const legendDot = (color: string, label: string): any =>
    h(
      'span',
      { style: { display: 'flex', alignItems: 'center', gap: 4 } },
      h('span', { style: { width: 8, height: 8, background: color, borderRadius: 2 } }),
      label,
    )

  const header = h(
    'div',
    { style: { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' } },
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
      h('span', { style: { color: MUTED, fontSize: 12 } }, '区间'),
      RANGES.map((item) => tagButton(item.label, hours === item.hours, () => setHours(item.hours))),
    ),
    viewSwitch('usage-view', view, setView),
    costs.length > 1 ? h('label', { className: 'lb-stack' }, '走势与用途金额币种',
      h('select', { className: 'lb-select', value: totals.cost.currency,
        onChange: (event: any) => setFilters({ ...filters, detailCurrency: event.currentTarget.value }) },
        ...costs.map(entry => h('option', { key: entry.currency, value: entry.currency }, entry.currency)))) : null,
    h(
      'span',
      { style: { marginLeft: 'auto', color: MUTED, fontSize: 12 } },
      `图内 token ${tokensText(shownTokens)} · 已知金额 ${costText(shownCost, shownPriced)}`,
    ),
  )

  const choices = data.ledger?.choices
  const selectFilter = (key: string, label: string, values: readonly string[], name: (id: string) => string = id => id): any =>
    h('label', { key, className: 'lb-stack' }, label,
      h('select', { className: 'lb-input', value: filters[key] ?? '',
        onChange: (event: any) => setFilters({ ...filters, [key]: event.currentTarget.value }) },
      h('option', { value: '' }, '全部'), ...values.map(value => h('option', { key: value, value }, name(value)))))
  const filtersPanel = h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 } },
    hours === -2 ? h('label', { className: 'lb-stack' }, '开始日期（本地时区）', h('input', { className: 'lb-input', type: 'date',
      value: from, max: to || undefined, onChange: (event: any) => setFrom(event.currentTarget.value) })) : null,
    hours === -2 ? h('label', { className: 'lb-stack' }, '结束日期（含当天）', h('input', { className: 'lb-input', type: 'date',
      value: to, min: from || undefined, onChange: (event: any) => setTo(event.currentTarget.value) })) : null,
    selectFilter('category', '调用分类', Object.keys(names), id => names[id] ?? id),
    selectFilter('provider', 'Provider', choices?.providers ?? []),
    selectFilter('model', '模型', choices?.models ?? []),
    selectFilter('session', '会话', choices?.sessions ?? [], id => id.slice(0, 12)),
    choices?.jobs?.length || filters.job ? selectFilter('job', '摘要作业', choices?.jobs ?? [], id => id.slice(0, 12)) : null,
    choices?.runs?.length || filters.run ? selectFilter('run', '模型活动', choices?.runs ?? [], id => id.slice(0, 12)) : null,
    selectFilter('account', 'QQ 账号标识', choices?.accounts ?? [], id => id.slice(0, 12)))
  const overview = h(
    'div',
    { style: { display: 'flex', flexWrap: 'wrap', gap: 14, color: MUTED, fontSize: 12 } },
    h('span', null, `归属于心灵的模型调用 ${recordedCalls} 次`),
    missingReceipts > 0 ? h('span', null, `${missingReceipts} 次缺少用量回执`) : null,
    unverifiedZeros ? h('span', null, `${unverifiedZeros} 次宿主 0/0 待核实`) : null,
    costs.length > 1 ? h('span', null, `分时和用途金额仅统计 ${totals.cost.currency}，分类金额按币种列出。`) : null,
    data.unpricedCalls ? h('span', null, `${data.unpricedCalls} 次价格未知`) : null,
    data.ledger?.pendingReceipts ? h('span', null, `${data.ledger.pendingReceipts} 笔用量待结算，未计入合计`) : null,
    data.ledger?.unconfirmedDispatches ? h('span', null, `${data.ledger.unconfirmedDispatches} 次派发待核实，已从调用及费用合计中排除`) : null,
    data.ledger?.legacyCachedCalls ? h('span', null, `${data.ledger.legacyCachedCalls} 次历史缓存计量待核对`) : null,
  )

  const emptyState =
    totals.calls === 0
      ? card(
          unverifiedZeros ? '已有模型调用，用量待核实'
            : data.unavailableCalls ? '已有模型调用，缺少用量回执'
            : data.ledger?.pendingReceipts ? '用量回执尚未结算'
            : data.ledger?.unconfirmedDispatches ? '等待确认模型调用' : '还没有心灵自己的消耗',
          h(
            'div',
            { style: { color: MUTED, fontSize: 13, lineHeight: 1.7 } },
            data.unavailableCalls ? '这个区间没有可统计的 token 回执。'
              : data.ledger?.pendingReceipts ? '请求仍在进行或结算写入中断，费用暂时未知。'
              : data.ledger?.unconfirmedDispatches ? '宿主在返回有效数据前结束了请求，无法确认模型服务是否收到。'
                : '这个筛选范围内没有已记录的模型调用。',
          ),
        )
      : null

  // 四张 metric 卡：参考控制台的第一屏，大小两档信息分开（数字给人看，脚注解释口径）。
  const metrics = h(
    'div',
    { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 } },
    metricTile(
      '已知花费估算',
      priceTotals,
      '按请求当时的参考价目计算',
    ),
    metricTile(
      '心灵 token',
      totals.calls ? tokensText(totals.tokens) : recordedCalls ? '未知' : '—',
      totals.calls ? `命中 ${tokensText(totals.buckets.cacheHit)} · 未命中 ${tokensText(totals.buckets.cacheMiss)}` : '等待用量回执',
    ),
    metricTile('缓存命中率', totals.calls ? percentText(totals.hitRate) : '—', '命中的输入占总输入的比例'),
    metricTile(
      '推理 token',
      totals.calls ? tokensText(totals.buckets.reasoning) : '—',
      '含在输出 token 内',
    ),
  )

  // 数字视图只列最近 48 个桶：30 天区间的 720 个桶全铺出来反而难读，
  // 图内合计已经给了整段总量，这里给「最近发生了什么」。
  const chartRows = buckets
    .slice(-48)
    .reverse()
    .map((bucket) => [
      fmtTime(bucket.at),
      tokensText(bucket.tokens),
      costText(bucket.cost, bucket.pricedCalls),
      `${bucket.calls}`,
      bucket.tier === 'peak' ? '高峰' : '空闲',
    ])

  const chart = card(
    '消耗走势',
    view === 'number'
      ? chartRows.length === 0
        ? h('div', { style: { color: MUTED, fontSize: 13 } }, '这个区间还没有用量')
        : table(['时间', 'token', '花费', '调用', '时段'], chartRows)
      : buckets.length === 0
        ? h('div', { style: { color: MUTED, fontSize: 13 } }, '这个区间还没有用量')
        : h(
            React.Fragment,
            null,
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'flex-end',
                  gap: 2,
                  height: 140,
                  paddingTop: 6,
                  overflowX: 'auto',
                },
              },
              buckets.map((bucket) => {
                // 两个系列各自归一：token 按本区间最大 token，花费按本区间最大花费。
                // 钱和 token 不能加在一起算，所以并排两根柱，图例里写明口径。
                const tokenH =
                  maxTokens > 0 ? Math.max(2, Math.round((bucket.tokens / maxTokens) * 104)) : 2
                const costH = bucket.pricedCalls === 0 ? 0 : maxCost > 0 ? Math.max(2, Math.round((bucket.cost / maxCost) * 104)) : 2
                return h(
                  'div',
                  {
                    key: `${bucket.at}`,
                    title: `${fmtTime(bucket.at)} · ${tokensText(bucket.tokens)} · ${costText(bucket.cost, bucket.pricedCalls)} · ${bucket.calls} 次调用 · ${bucket.tier === 'peak' ? '高峰' : '空闲'}`,
                    style: {
                      display: 'flex',
                      alignItems: 'flex-end',
                      gap: 1,
                      flex: '1 0 16px',
                      minWidth: 16,
                      height: '100%',
                    },
                  },
                  h('div', { style: { flex: '1 1 0', height: tokenH, background: OK, opacity: 0.8, borderRadius: 1 } }),
                  h('div', { style: { flex: '1 1 0', height: costH, background: BAD, opacity: 0.6, borderRadius: 1 } }),
                )
              }),
            ),
            h(
              'div',
              { style: { display: 'flex', gap: 14, color: MUTED, fontSize: 11, marginTop: 6, flexWrap: 'wrap' } },
              legendDot(OK, 'token（按区间最大 token 归一）'),
              legendDot(BAD, '花费（按区间最大花费归一）'),
              h('span', null, '悬停看该小时的具体数字与时段'),
            ),
          ),
    view === 'number'
      ? pill(`最近 ${chartRows.length} 个桶`, MUTED)
      : pill(RANGES.find(item => item.hours === hours)?.label ?? '全部', MUTED),
  )

  // 按用途：花费占比用总量算，命中率用该用途自己的桶算（两者口径不同，不互相换算）。
  // 插件的自用调用全挂在同一个逻辑会话上，所以这里分的是「哪件事花了钱」，不是会话。
  const sessionRows = data.bySession.slice(0, 10).map((item) => [
    item.label,
    `${item.calls}`,
    tokensText(item.buckets.cacheWrite),
    tokensText(item.buckets.cacheMiss),
    tokensText(item.buckets.cacheHit),
    percentText(item.hitRate),
    tokensText(item.buckets.output),
    tokensText(item.tokens),
    costText(item.cost.total, item.cost.pricedCalls),
    item.cost.pricedCalls === 0 || totals.cost.total === 0 ? '—' : percentText(item.cost.total / totals.cost.total),
  ])
  const sessionCard = card(
    '按用途',
    sessionRows.length === 0
      ? h('div', { style: { color: MUTED, fontSize: 13 } }, '还没有数据')
      : table(
          ['用途', '有回执调用', '缓存写入', '未命中输入', '命中输入', '命中率', '输出', 'token', '已知花费', '占比'],
          sessionRows,
        ),
    pill(`${data.bySession.length} 类`, MUTED),
  )
  const categoryCard = card('按调用分类', table(
    ['分类', '调用', '已记录 token', '已知费用估算', '缺少用量', '价格未知', '待结算', '派发待核实'],
    categoryRows.map(item => {
      const pending = data.ledger?.outstanding?.find(row => row.category === item.category)
      const amounts = item.pricedTotals?.map(entry => h('div', { key: entry.currency },
        moneyText(entry.total, entry.symbol), ' ', entry.currency))
      return [
        names[item.category] ?? item.category, item.calls, item.calls > item.unavailable ? tokensText(item.tokens) : '—',
        amounts?.length ? amounts : item.calls ? '未知' : '—', item.unavailable, item.unpriced,
        pending?.pendingReceipts ?? '—', pending?.unconfirmedDispatches ?? '—',
      ]
    }),
  ))

  const priceCard = card(
    '价目表',
    h(
      React.Fragment,
      null,
      row('模型', data.priceTable.modelLabel, data.priceTable.estimated ? '估算' : undefined),
      row('当前档位', data.priceTable.tierLabel, `高峰 ×${data.priceTable.peakMultiplier}`),
      row('命中缓存', `${data.priceTable.cacheHit} / 百万 token`),
      row('未命中', `${data.priceTable.cacheMiss} / 百万 token`),
      row('输出', `${data.priceTable.output} / 百万 token`),
      notesBlock(data.notes),
    ),
    pill(`${data.priceTable.currency} · v${data.priceTable.version}`, MUTED),
  )

  // 整页铺满：外框跨满网格，内部自己排（否则 tables 会被挤在 320px 的格子里）。
  return h(
    'div',
    { style: { gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 12 } },
    header,
    filtersPanel,
    invalidRange ? h('p', { role: 'alert', style: { color: BAD } }, '开始日期应早于或等于结束日期。')
      : h(React.Fragment, null,
          historyNote ? h('p', { className: 'lb-help', role: 'status' }, historyNote) : null,
          overview, metrics, emptyState, chart, categoryCard, sessionCard, priceCard),
  )
}

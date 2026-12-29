// 心灵 · 浏览器半侧：运维页


function OpsTab(props: { stamp: number }): any {
  return h(OwnerOpsTab, { ...props, key: useOwnerRevision() })
}

async function verifyEraseDownload(receipt: any, sourceId: string, completedAt: string): Promise<boolean> {
  const proof = receipt?.proof
  const hash = /^[0-9a-f]{64}$/u
  if (receipt?.sourceId !== sourceId || proof?.sourceId !== sourceId || receipt.at !== completedAt ||
      !Number.isSafeInteger(receipt.eraseEventId) || receipt.eraseEventId < 1 ||
      !hash.test(proof.contentSha256) || !hash.test(proof.triggerDdlHash) ||
      proof.placeholder !== '[erased]' || proof.verification !== 'source-and-linked-rows-v2' ||
      !Number.isSafeInteger(proof.checkedVersions) || proof.checkedVersions < 0 ||
      !Number.isSafeInteger(proof.ftsSamples) || proof.ftsSamples < 0 ||
      proof.ftsHits !== 0 || proof.ftsIntegrity !== true || !Number.isFinite(Date.parse(proof.at)) ||
      !Number.isFinite(Date.parse(completedAt))) return false
  // Match Core's eraseProofDigest order. The completion event has its own timestamp.
  const payload = JSON.stringify([sourceId, proof.contentSha256, proof.triggerDdlHash, proof.placeholder,
    proof.verification, proof.checkedVersions, proof.ftsSamples, proof.ftsHits, proof.ftsIntegrity, proof.at])
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === receipt.proofDigest
}

function GrowthSourceCard(): any {
  const [source, setSource] = React.useState('')
  const [confirm, setConfirm] = React.useState('')
  const [message, setMessage] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const id = source.trim()
  const revoke = async () => {
    if (!id || busy) return
    if (confirm !== id) {
      setConfirm(id)
      setMessage('永久停止使用该来源及其引用进行成长反思。原始记忆仍按原权限保留。')
      return
    }
    const revision = ownerRevision
    setBusy(true)
    try {
      await postJson('/api/psyche/ops', { action: 'revoke-growth-source', sourceId: id, confirm })
      if (revision === ownerRevision) {
        setSource('')
        setMessage('已撤销该来源的成长授权。')
      }
    } catch (error) {
      if (revision === ownerRevision) setMessage(error instanceof Error ? error.message : '撤销失败，请重试。')
    } finally {
      setBusy(false)
      setConfirm('')
    }
  }
  return consoleCard('成长素材授权', h(React.Fragment, null,
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
      h('input', { 'aria-label': '成长素材来源 ID', placeholder: '来源 ID', value: source, disabled: busy,
        maxLength: 256, style: { flex: '1 1 180px', minWidth: 0, maxWidth: '100%' },
        onChange: (e: any) => { setSource(e.target.value); setMessage(''); setConfirm('') } }),
      uiButton(busy ? '正在撤销…' : confirm ? '确认撤销' : '撤销成长授权', () => void revoke(), { disabled: busy || !id }),
      confirm && !busy ? uiButton('取消', () => { setConfirm(''); setMessage('') }) : null),
    h('div', { className: 'lb-help', role: 'status' }, message)))
}

function EraseProofCard(): any {
  const [source, setSource] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [message, setMessage] = React.useState('')
  const [exportable, setExportable] = React.useState(false)
  const request = React.useRef(null as AbortController | null)
  React.useEffect(() => () => request.current?.abort(), [])

  const read = async (download: boolean) => {
    const sourceId = source.trim()
    if (!sourceId || request.current) return
    const revision = ownerRevision
    const controller = new browser.AbortController() as AbortController
    request.current = controller
    setBusy(true)
    const timer = browser.setTimeout(() => {
      if (controller.signal.aborted || request.current !== controller) return
      controller.abort()
      request.current = null
      if (revision === ownerRevision) {
        setBusy(false)
        setMessage('核对超时，请重试。')
      }
    }, 15000)
    setMessage('正在核对来源和派生记录…')
    setExportable(false)
    try {
      const action = download ? 'erase-proof' : 'erase-status'
      const result = await postJson('/api/psyche/ops', { action, sourceId }, {}, controller.signal)
      if (controller.signal.aborted || revision !== ownerRevision) return
      const states: Record<string, string> = {
        not_logically_deleted: '来源仍在使用', logical_deleted: '已逻辑删除，尚未物理擦除',
        erase_pending: '擦除处理中', erase_failed: '上次擦除失败',
        erased: '主库擦除已核验', needs_verification: '现有证明待核验',
      }
      const verified = result.status === 'erased' && result.exportable === true
      const at = result.completedAt ? ' · ' + fmtTime(result.completedAt) : ''
      setMessage((states[result.status] ?? '无法确认当前状态') + at)
      if (download && verified) {
        const receipt = result.receipt
        if (!await verifyEraseDownload(receipt, sourceId, result.completedAt)) throw new Error('证明内容或摘要不匹配，请重新查询。')
        if (controller.signal.aborted || revision !== ownerRevision) return
        saveLedgerDownload(`erase-proof-${receipt.eraseEventId}.json`, JSON.stringify(receipt, null, 2))
        setMessage('证明摘要已核对，已请求下载' + at)
      }
      setExportable(verified)
    } catch (error) {
      if (!controller.signal.aborted && revision === ownerRevision) {
        setMessage(error instanceof Error ? error.message : '读取擦除状态失败')
      }
    } finally {
      browser.clearTimeout(timer)
      if (request.current === controller) request.current = null
      if (!controller.signal.aborted && revision === ownerRevision) setBusy(false)
    }
  }
  return consoleCard('外部来源擦除', h(React.Fragment, null,
    h('form', {
      style: { display: 'flex', flexWrap: 'wrap', gap: 8 },
      onSubmit: (event: any) => { event.preventDefault(); void read(false) },
    },
      h('input', {
        'aria-label': '外部来源 ID', placeholder: '来源 ID', value: source, disabled: busy, maxLength: 256,
        style: { flex: '1 1 180px', minWidth: 0, maxWidth: '100%' },
        onChange: (event: any) => { setSource(event.target.value); setMessage(''); setExportable(false) },
      }),
      h('button', { className: 'lb-button', type: 'submit', disabled: busy || !source.trim() }, '查询状态'),
      exportable ? uiButton('导出证明', () => void read(true)) : null,
    ),
    h('div', { role: 'status', className: 'lb-help' }, message),
    exportable ? h('div', { className: 'lb-help' }, '证明仅覆盖主库。早期备份可能保留原文。') : null,
  ))
}

function OwnerOpsTab(props: { stamp: number }): any {
  // 与状态页同一套观感：函数作用域内遮蔽浅色卡片/颜色，不动任何取数或动作逻辑。
  const BAD = '#f0a0a0'
  const OK = SET_GREEN
  const MUTED = SET_FAINT
  const FAINT = SET_FAINT
  const LINE = SET_LINE_SOFT
  const card = consoleCard
  const row = consoleRow
  const pill = darkPill
  const table = consoleTable

  // bump 让本页在动作完成后立即重读，不用等父级 20 秒轮询。
  const [bump, setBump] = React.useState(0)
  const [busy, setBusy] = React.useState(null as string | null)
  const [outcome, setOutcome] = React.useState(null as string | null)
  const [logFilter, setLogFilter] = React.useState('all')
  // stamp + bump 一起当 tick：父级刷新和本页动作共用同一条重读路径。
  const { data, error } = useEndpoint<OpsView>('/api/psyche/ops', props.stamp + bump)
  // 迁移包单独取：它要逐个解包校验 sha256，比 ops 慢，混在一个接口里会拖慢整页首屏。
  const archives = useEndpoint<ArchivesView>('/api/psyche/archives', props.stamp + bump)

  const run = (action: string, label: string) => {
    // 置忙 + 清上一条结果：避免旧的成功提示被当成这次的结果。
    setBusy(action)
    setOutcome(null)
    ownerHttpFetch('/api/psyche/ops', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ action }),
      })
      .then((response: any) => response.json().then((body: any) => ({ ok: response.ok, body })))
      .then((result: any) => {
        // 服务端用 body.ok 表达业务结果（HTTP 也可能仍是 200），所以看它不看状态码。
        if (result.body && result.body.ok) setOutcome(`${label}：好了`)
        else setOutcome(`${label}：失败（${(result.body && result.body.error) || '未知错误'}）`)
      })
      .catch((cause: any) => setOutcome(`${label}：失败（${cause && cause.message ? cause.message : cause}）`))
      .then(() => {
        // 成功失败都清忙并重读：界面要回到真实状态，而不是只改一行提示。
        setBusy(null)
        setBump((value: number) => value + 1)
      })
  }

  /**
   * 提示词装配（诊断层 · 按需加载）。
   *
   * 设计文档把「运维与诊断」移出一级导航，诊断层默认不加载大数据、首次展开再读，
   * 所以这张卡首屏只显示一句说明；点开才发那一次请求。
   * 数据来自插件自己的 `/api/psyche/assemblies`（不是 QQ 控制中心的内嵌页），
   * 控制中心退役后这里也不会断。
   */
  const [assemblyOpen, setAssemblyOpen] = React.useState(false)
  const [assemblyData, setAssemblyData] = React.useState(null as AssemblyInspectView | null)
  const [assemblyError, setAssemblyError] = React.useState(null as string | null)
  const [assemblyLoading, setAssemblyLoading] = React.useState(false)
  // 展开哪一条（assemblyId）；同一时间只展开一条，避免长列表把页面撑开。
  const [assemblyDetail, setAssemblyDetail] = React.useState(null as string | null)
  // 只在这一张卡里自增：展开后手动「刷新」用。**不跟 props.stamp 走**——
  // 那会让诊断卡跟着页面 20 秒轮询反复请求（第 141 轮 AS-04）。
  const [assemblyTick, setAssemblyTick] = React.useState(0)
  // 管理令牌只存内存，不进 URL、不落盘、不渲染上屏（与 QQ 管理页同一套握手）。
  const assemblyToken = React.useRef('' as string)
  const ensureAssemblyToken = async (): Promise<string> => {
    if (assemblyToken.current !== '') return assemblyToken.current
    const response: any = await ownerHttpFetch('/api/psyche/qq/admin/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-psyche-admin-session': '1' },
      body: '{}',
    })
    const body = await response.json().catch(() => null)
    if (!response.ok || !body || typeof body.token !== 'string' || body.token === '') {
      throw new Error(errorMessageOf(body, `HTTP ${response.status}`))
    }
    assemblyToken.current = body.token
    return body.token
  }

  React.useEffect(() => {
    if (!assemblyOpen) return
    let alive = true
    setAssemblyLoading(true)
    ensureAssemblyToken()
      .then((token) =>
        ownerHttpFetch('/api/psyche/assemblies?limit=20', {
          headers: { accept: 'application/json', 'content-type': 'application/json', 'x-psyche-admin': token },
        }),
      )
      .then(async (response: any) => {
        const body = await response.json().catch(() => null)
        if (!response.ok) {
          // 403 = 授权闸门拒了（令牌过期或没取到），和「读失败」分开说。
          const hint = response.status === 403 ? '未授权：本机访问校验没通过，刷新面板后重试。' : ''
          throw new Error(hint || errorMessageOf(body, `HTTP ${response.status}`))
        }
        return body as AssemblyInspectView
      })
      .then((body: AssemblyInspectView) => {
        if (!alive) return
        setAssemblyData(body)
        setAssemblyError(null)
      })
      .catch((cause: any) => {
        if (!alive) return
        setAssemblyError(cause && cause.message ? cause.message : String(cause))
      })
      .finally(() => {
        if (alive) setAssemblyLoading(false)
      })
    return () => {
      alive = false
    }
  }, [assemblyOpen, assemblyTick])

  const snapshotRequest = React.useRef(null as AbortController | null)
  const [snapshotError, setSnapshotError] = React.useState('')
  React.useEffect(() => {
    setSnapshotError('')
    return () => snapshotRequest.current?.abort()
  }, [assemblyOpen, assemblyDetail])

  if (error) {
    return consolePage({
      title: '运维',
      hint: '引擎、写入记录、动作与迁移包；所有动作都会写进只追加的审计。',
      badge: darkPill('读取失败', '#f0a0a0'),
      children: [card('调试与运维', h('div', { style: { color: BAD, fontSize: 13 } }, `读取失败：${error}`))],
    })
  }
  if (!data) {
    return consolePage({
      title: '运维',
      hint: '引擎、写入记录、动作与迁移包；所有动作都会写进只追加的审计。',
      badge: darkPill('读取中', SET_FAINT),
      children: [card('调试与运维', h('div', { style: { color: MUTED, fontSize: 13 } }, '正在读取…'))],
    })
  }

  // 健康块可能整块为 null（库还没起来），所以先取出来再判，避免每处都 data.health.?
  const health = data.health
  // 引擎一块放最前：真出问题时，人先看的是低层指标而不是业务计数。
  const healthCard = card(
    '引擎',
    health
      ? h(
          React.Fragment,
          null,
          row('驱动', health.driver),
          row('schema', `v${health.userVersion}`, `${health.tables} 张表`),
          row('日志模式', health.journalMode, `synchronous ${health.synchronous}`),
          row('体积', bytesText(health.bytes)),
          row('查询', `${health.queries} 次`, `慢 ${health.slowQueries} 次`),
          row('最慢一次', `${Number(health.maxQueryMs).toFixed(2)} ms`),
        )
      : h('div', { style: { color: BAD } }, '数据库还没准备好'),
    pill(health ? '在跑' : '未就绪', health ? OK : BAD),
  )

  // 计数直接查库，用来确认「刚才那次写进去了没有」，和状态页的记忆规模同源。
  const counterCard = card(
    '记下了多少',
    h(
      React.Fragment,
      null,
      row('来源', `${data.counters.sources}`),
      row('事件', `${data.counters.events}`),
      row('结论', `${data.counters.artifacts}`, `版本 ${data.counters.artifactRevisions}`),
      row('操作记录', `${data.counters.operations}`),
      row('阶段里程碑', `${data.counters.phaseMilestones}`),
    ),
  )

  // 最近操作：审计表只追加、面板删不掉，这里只截前 12 条给个近况。
  const opCard = card(
    '最近的操作',
    data.operations.recent.length === 0
      ? h('div', { style: { color: MUTED, fontSize: 13 } }, '还没有调用记录')
      : table(
          ['时间', '工具', '状态', '耗时'],
          data.operations.recent
            .slice(0, 12)
            .map((item) => [
              fmtTime(item.createdAt),
              item.tool,
              item.status === 'ok'
                ? '成功'
                : h('span', { style: { color: BAD } }, `失败 ${item.error ? `· ${item.error.slice(0, 40)}` : ''}`),
              item.durationMs === null ? '—' : `${item.durationMs} ms`,
            ]),
        ),
    pill(`${data.operations.total} 条`, MUTED),
  )

  const matchingLogs = data.logs.filter(entry => {
    if (logFilter === 'all') return true
    if (logFilter === 'error') return entry.level === 'error'
    if (entry.level !== 'warn' && entry.level !== 'error') return false
    return logFilter === 'warnings' || /^(?:记忆|人格|结构化召回|原话召回|历史清理|上下文组装)/u.test(entry.scope)
  })
  const logCard = card(
    '引擎日志',
    h('div', { className: 'lb-stack' },
      h('div', { className: 'lb-action-group' },
        h('select', { 'aria-label': '筛选引擎日志', className: 'lb-input', value: logFilter,
          onChange: (event: any) => setLogFilter(event.currentTarget.value) },
          h('option', { value: 'all' }, '全部日志'),
          h('option', { value: 'memory' }, '记忆与人格异常'),
          h('option', { value: 'warnings' }, '警告和错误'),
          h('option', { value: 'error' }, '仅错误')),
        h('span', { className: 'lb-help', role: 'status' },
          matchingLogs.length > 80 ? `共 ${matchingLogs.length} 条，显示最近 80 条` : `共 ${matchingLogs.length} 条`)),
      matchingLogs.length === 0
      ? h('div', { style: { color: MUTED, fontSize: 13 } }, data.logs.length ? '当前筛选范围内没有记录' : '还没有日志')
      : h(
          'div',
          {
            style: {
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: 12,
              maxHeight: 260,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            },
          },
          matchingLogs
            .slice(-80)
            .reverse()
            .map((entry, index) =>
              h(
                'div',
                {
                  key: `${index}`,
                  style: {
                    color:
                      entry.level === 'error' ? BAD : entry.level === 'warn' ? '#c79a3a' : 'inherit',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                  },
                },
                `${fmtTime(entry.at)} [${entry.level}] ${entry.scope} · ${entry.message}`,
              ),
            ),
        )),
    pill(`警告 ${data.logCounts.warn - data.logCounts.error} · 错误 ${data.logCounts.error}`,
      data.logCounts.error ? BAD : data.logCounts.warn ? '#c79a3a' : MUTED),
  )

  const exportSnapshot = async (item: AssemblyInspectItemView) => {
    snapshotRequest.current?.abort()
    const controller = new browser.AbortController() as AbortController
    snapshotRequest.current = controller
    const revision = ownerRevision
    setSnapshotError('')
    try {
      const query = new URLSearchParams({ snapshot: item.assemblyId, at: item.at })
      const response = await ownerHttpFetch('/api/psyche/assemblies?' + query, { signal: controller.signal, cache: 'no-store' })
      const data = await response.json()
      if (!response.ok || !data.snapshot || data.assemblyId !== item.assemblyId || data.at !== item.at) throw new Error()
      if (!controller.signal.aborted && revision === ownerRevision) {
        saveLedgerDownload('runtime-snapshot.json', JSON.stringify(data, null, 2) + '\n')
      }
    } catch {
      if (!controller.signal.aborted) setSnapshotError('快照已过期或无法读取，请刷新回执。')
    }
  }

  // 通道名只在界面上翻成人话；原始值是 desktop / owner-private / other / unknown 四种。
  const channelText = (channel: string): string =>
    channel === 'desktop'
      ? '桌面'
      : channel === 'owner-private'
        ? 'Owner 私聊'
        : channel === 'other'
          ? '其他'
          : '判不出来'

  // 没进装配的原因：空 / 预算裁掉 / 必需层超限。kept 的块不进这张表。
  const reasonText = (reason: string): string =>
    reason === 'empty'
      ? '本轮为空'
      : reason === 'budget'
        ? '预算裁掉'
        : reason === 'over-budget'
          ? '必需层超限'
          : reason

  const snapshotScopes = { personal: '个人授权', private: 'QQ 私聊授权', group: 'QQ群授权', none: '无记忆授权' }
  const activityStates = { scheduled: '活动已预约', waiting: '活动等待前台空闲', running: '活动执行中' }
  const assemblyItem = (item: AssemblyInspectItemView): any => {
    const open = assemblyDetail === item.assemblyId
    return h(
      'div',
      { key: item.assemblyId, style: { borderTop: `1px solid ${SET_LINE_SOFT}`, padding: '8px 0' } },
      h(
        'div',
        {
          onClick: () => setAssemblyDetail(open ? null : item.assemblyId),
          style: { cursor: 'pointer', display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'baseline' },
        },
        h('span', { style: { fontSize: 12, color: MUTED } }, fmtTime(item.at)),
        h('span', { style: { fontSize: 12 } }, channelText(item.channel)),
        item.delegated ? darkPill('子代理', MUTED) : null,
        h('span', { style: { fontSize: 12, color: MUTED } }, `块 ${item.keptCount}/${item.blocks.length}`),
        h('span', { style: { fontSize: 12, color: MUTED } }, `${item.usedTokens} tokens`),
        h('span', { style: { fontSize: 12, color: FAINT } }, item.sessionId ? `会话 ${item.sessionId.slice(0, 12)}` : '会话未知'),
        item.warnings.length > 0 ? darkPill(`告警 ${item.warnings.length}`, '#c79a3a') : null,
        h('span', { style: { fontSize: 12, color: FAINT, marginLeft: 'auto' } }, open ? '收起' : '展开'),
      ),
      open
        ? h(
            React.Fragment,
            null,
            table(
              ['块', '字符', '入装配', '原因'],
              item.blocks.map((block) => [
                block.name,
                `${block.chars}`,
                block.kept ? '是' : '否',
                block.kept ? '—' : reasonText(block.reason),
              ]),
            ),
            h(
              'div',
              { style: { marginTop: 8, fontSize: 12, color: MUTED, lineHeight: 1.7 } },
              `装配文本 ${item.usedChars} 字符 / ${item.usedTokens} tokens；源头合计 ${item.totalChars} 字符`,
              ` · 召回 ${item.recall.count} 条${item.recall.sessionRef ? `（${item.recall.sessionRef}）` : ''}`,
              item.recall.skipped ? ` · 召回跳过：${item.recall.skipped}` : '',
              item.project.checkpointId ? ` · 项目检查点 ${item.project.checkpointId}（v${item.project.revision ?? '?'}）` : '',
            ),
            item.snapshot ? h('div', { className: 'lb-help', style: { marginTop: 6 } },
              [snapshotScopes[item.snapshot.scope],
                `人格版本 ${item.snapshot.personaRevision}`,
                item.snapshot.moodAvailable ? '已读取 Mood' : '', item.snapshot.affectAvailable ? '已读取联系人 Affect' : '',
                item.snapshot.contactBound ? '已绑定联系人' : '', item.snapshot.projectBound ? '已绑定项目' : '',
                typeof item.snapshot.confirmedGrowthCount === 'number' ? `本轮读取成长 ${item.snapshot.confirmedGrowthCount} 条` : '',
                item.snapshot.intentionAvailable ? '有有效意愿' : '',
                item.snapshot.capabilities === null ? '' : `可用能力 ${item.snapshot.capabilities} 项`,
                item.snapshot.activity ? `网页活动 ${item.snapshot.activity.used}/${item.snapshot.activity.limit} 次` : '',
                item.snapshot.activity?.scheduled ? activityStates[item.snapshot.activity.scheduled]
                  : item.snapshot.activity?.active ? activityStates.running : '',
                item.snapshot.budget ? `投影预算 ${item.snapshot.budget.maxChars} 字符 / ${item.snapshot.budget.maxTokens} tokens` : '',
              ].filter(Boolean).join(' · '),
              h('div', { className: 'lb-action-group' }, uiButton('导出运行快照', () => void exportSnapshot(item)),
                snapshotError ? h('span', { role: 'alert' }, snapshotError) : null)) : null,
            item.warnings.length > 0
              ? h(
                  'div',
                  { style: { marginTop: 6, fontSize: 12, color: '#c79a3a', lineHeight: 1.7 } },
                  item.warnings.slice(0, 6).join('；'),
                )
              : null,
          )
        : null,
    )
  }

  const assemblyBody = (): any => {
    if (!assemblyOpen) {
      return h(
        'div',
        null,
        h(
          'div',
          { style: { color: MUTED, fontSize: 13, lineHeight: 1.7 } },
          '记的是这一轮往提示里放了哪些块、被谁接收、什么被裁掉了。只在内存里，重启清零；默认不加载。',
        ),
        h(
          'button',
          {
            type: 'button',
            onClick: () => setAssemblyOpen(true),
            style: {
              marginTop: 10,
              fontSize: 12,
              padding: '6px 12px',
              borderRadius: 8,
              border: LINE,
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
            },
          },
          '展开最近 20 条',
        ),
      )
    }
    if (assemblyLoading && !assemblyData) {
      return h('div', { style: { color: MUTED, fontSize: 13 } }, '正在读取…')
    }
    if (assemblyError) {
      return h(
        'div',
        null,
        h('div', { style: { color: BAD, fontSize: 13 } }, `读取失败：${assemblyError}`),
        h(
          'button',
          {
            type: 'button',
            onClick: () => {
              setAssemblyError(null)
              setAssemblyTick((value: number) => value + 1)
            },
            style: { marginTop: 8, fontSize: 12, padding: '6px 12px', borderRadius: 8, border: LINE, background: 'transparent', color: 'inherit', cursor: 'pointer' },
          },
          '重试',
        ),
      )
    }
    const view = assemblyData
    if (!view) return h('div', { style: { color: MUTED, fontSize: 13 } }, '正在读取…')
    if (!view.available) {
      return h('div', { style: { color: MUTED, fontSize: 13, lineHeight: 1.7 } }, '回执表没有接进来：这个部署没开组装回执采集。')
    }
    return h(
      React.Fragment,
      null,
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 } },
        h(
          'div',
          { style: { fontSize: 12, color: MUTED } },
          `内存里 ${view.size} 条 · 本次取最近 ${view.limit} 条${view.sessionId ? ` · 只看 ${view.sessionId}` : ''}`,
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8 } },
          h(
            'button',
            {
              type: 'button',
              onClick: () => setAssemblyTick((value: number) => value + 1),
              disabled: assemblyLoading,
              style: { fontSize: 12, padding: '4px 10px', borderRadius: 8, border: LINE, background: 'transparent', color: 'inherit', cursor: 'pointer' },
            },
            assemblyLoading ? '刷新中…' : '刷新',
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                setAssemblyOpen(false)
                setAssemblyDetail(null)
              },
              style: { fontSize: 12, padding: '4px 10px', borderRadius: 8, border: LINE, background: 'transparent', color: 'inherit', cursor: 'pointer' },
            },
            '收起',
          ),
        ),
      ),
      view.items.length === 0
        ? h('div', { style: { marginTop: 8, color: MUTED, fontSize: 13 } }, '还没有回执：这个宿主启动后没跑过组装。')
        : h('div', { style: { marginTop: 6 } }, view.items.map(assemblyItem)),
    )
  }

  const assemblyCard = card(
    '提示词装配',
    assemblyBody(),
    pill(assemblyOpen ? `${(assemblyData && assemblyData.items.length) || 0} 条` : '未加载', assemblyOpen ? MUTED : FAINT),
  )

  /**
   * 生成一个动作按钮。busy 非空时全部禁用，避免两个写动作同时压到库上。
   * @param action 发给服务端的动作名；@param label 按钮文案
   * @param danger true 时文字标红（不可逆的动作）
   */
  const actionButton = (action: string, label: string, danger?: boolean): any =>
    h(
      'button',
      {
        key: action,
        type: 'button',
        disabled: busy !== null,
        onClick: () => run(action, label),
        style: {
          fontSize: 12,
          padding: '6px 12px',
          borderRadius: 8,
          border: LINE,
          background: 'transparent',
          color: danger ? BAD : 'inherit',
          cursor: busy ? 'default' : 'pointer',
          opacity: busy && busy !== action ? 0.5 : 1,
        },
      },
      busy === action ? '执行中…' : label,
    )

  // 四个动作里只有「清空引擎日志」不可逆（审计表删不掉），所以唯独它标红。
  // 「导出迁移包」是这组里最重的动作（VACUUM INTO + gzip 全库），所以排在最后。
  const actionCard = card(
    '动作',
    h(
      React.Fragment,
      null,
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        actionButton('backup', '备份一份'),
        actionButton('sync-growth', '评估闸门'),
        actionButton('purge-logs', '清空引擎日志', true),
        actionButton('archive', '导出迁移包'),
      ),
      outcome
        ? h('div', { style: { marginTop: 10, fontSize: 12, color: MUTED } }, outcome)
        : null,
      h(
        'div',
        { style: { marginTop: 10, fontSize: 12, color: FAINT, lineHeight: 1.6 } },
        '备份用 VACUUM INTO 写到数据目录的 backups/ 下，不动当前库；操作记录是只追加的审计（删不掉），这里能清的只有内存里的引擎日志。',
      ),
    ),
  )

  // 备份列表只显示最近 6 个：文件名自带时间戳，看趋势够用了。
  const backupCard = card(
    '备份',
    data.backups.length === 0
      ? h('div', { style: { color: MUTED, fontSize: 13 } }, '还没有备份')
      : table(
          ['文件', '大小', '时间'],
          data.backups.slice(0, 6).map((item) => [item.file, bytesText(item.bytes), fmtTime(item.at)]),
        ),
  )

  // 迁移包：搬家用的完整包（库快照 + 人格原文 + 配置 + 偏好 + 素材 + 清单）。
  // 与上面的「备份」不同：备份只用于本机回滚，迁移包用于换电脑，所以带清单与逐文件校验。
  const archiveRows = (archives.data && archives.data.rows) || []
  const archiveCard = card(
    '迁移包',
    h(
      React.Fragment,
      null,
      archiveRows.length === 0
        ? h(
            'div',
            { style: { color: MUTED, fontSize: 13, lineHeight: 1.6 } },
            archives.error
              ? `读取失败：${archives.error}`
              : '还没有迁移包。点上面「导出迁移包」生成一个 tar.gz，拷到新电脑就能恢复人格记忆。',
          )
        : table(
            ['包', '大小', '时间', '校验'],
            archiveRows.slice(0, 6).map((item) => [
              item.name,
              bytesText(item.bytes),
              fmtTime(item.at),
              item.verified === true
                ? `通过（${item.files ?? '?'} 个文件 · v${item.schemaVersion ?? '?'}）`
                : item.verified === false
                  ? '不通过（别用它恢复）'
                  : '未校验',
            ]),
          ),
      h(
        'div',
        { style: { marginTop: 10, fontSize: 12, color: FAINT, lineHeight: 1.6 } },
        '包在数据目录的 exports/ 下，逐文件 sha256；恢复要在 DSH 关掉时做（库文件不能被占用）：' +
          'node tools/psyche-archive.mjs restore <包> --data <数据目录> --yes',
      ),
    ),
    pill(archiveRows.length > 0 ? `${archiveRows.length} 个` : '空', archiveRows.length > 0 ? OK : MUTED),
  )

  // 卡片顺序即阅读顺序：先看引擎与计数，最后才是会动手的动作、备份与恢复。
  return consolePage({
    title: '运维',
    hint: '引擎、写入记录、动作与迁移包；所有动作都会写进只追加的审计。',
    badge: health ? darkPill('引擎在线', SET_GREEN) : darkPill('未就绪', '#f0a0a0'),
    children: [
      healthCard,
      counterCard,
      opCard,
      logCard,
      assemblyCard,
      actionCard,
      backupCard,
      h(GrowthSourceCard),
      h(EraseProofCard),
      archiveCard,
      h(RestoreCard, { stamp: props.stamp, archives: archives.data }),
    ],
  })
}

// ── ECharts（状态页图表）──────────────────────────────────────
// 客户端插件没有打包器、不能 ESM import，所以 ECharts 走宿主路由的离线 UMD 脚本：
// 图表资源由统一路由的公开静态资源策略从 assets/echarts.min.js 提供。
// 仅渲染真实情绪快照；未接入的图表不展示。
let echartsLoader: Promise<any> | null = null

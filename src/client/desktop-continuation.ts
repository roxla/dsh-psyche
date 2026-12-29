type DesktopPoint = { id: string; local: boolean; claimed: boolean; created: number; project: boolean }

// Keep one short-lived return address in the current page only. It grants
// no access: the receiver must prove the claim again on the return trip.
type DesktopReturn = { source: string; receiver: string; id: string; until: number; epoch: number }
let desktopReturn: DesktopReturn | undefined
ownerSubscribers.add(() => { desktopReturn = undefined })

function returnFor(source: string): DesktopReturn | undefined {
  if (desktopReturn && (desktopReturn.epoch !== memoryEpoch || Date.now() >= desktopReturn.until)) desktopReturn = undefined
  return desktopReturn?.source === source ? desktopReturn : undefined
}

function openContinuationSession(current: string, origin: unknown): origin is string {
  if (!current || current.startsWith('qq-') || typeof origin !== 'string' || !origin || origin === current || origin.startsWith('qq-') ||
      !psycheOwnerKey || browser.document?.hidden) return false
  try {
    const sessions = hostContext?.get?.('sessions')
    const workspace = hostContext?.get?.('workspaces')?.list?.getSnapshot()
    const navigation = hostContext?.get?.('uiWorkspace')
    const byId = sessions?.list?.getSnapshot()?.byId
    const foreground = (id: string) => sessions.retainInfo(id).getSnapshot().retainedBy.mainView === 1
    if (!navigation?.openSession || byId?.[current]?.id !== current || byId?.[origin]?.id !== origin ||
        !workspace || workspace.archivedSessionIds.includes(origin) || workspace.archivedSessionIds.includes(current) ||
        !workspace.items.some((w: any) => w.sessionIds.includes(current) && w.sessionIds.includes(origin)) ||
        !foreground(current)) return false
    navigation.openSession(origin)
    return foreground(origin) && !foreground(current)
  } catch {
    return false
  }
}

function DesktopContinuationPanel(props: { sessionId: string; bound: boolean; suggestion?: string; disabled: boolean }): any {
  const [view, setView] = React.useState(null as any)
  const [busy, setBusy] = React.useState(false)
  const [suggestion, setSuggestion] = React.useState(props.suggestion)
  const current = React.useRef(null as AbortController | null)
  React.useEffect(() => {
    let epoch = memoryEpoch
    const clear = () => {
      // A feedback refresh does not change the permission epoch. A withdrawal
      // does, even if the owner and the foreground session stay the same.
      if (epoch === memoryEpoch) return
      epoch = memoryEpoch
      const pending = current.current
      current.current = null
      pending?.abort()
      setBusy(false)
      setSuggestion(null)
      setView({ note: pending
        ? '可用内容已变化，操作结果待核对。请重新查看接续点，避免重复提交。'
        : '可用内容已变化，请重新查看接续点。' })
    }
    memoryAccessSubscribers.add(clear)
    return () => {
      memoryAccessSubscribers.delete(clear)
      current.current?.abort()
    }
  }, [])
  React.useEffect(() => {
    if (!view?.text && view?.action !== 'receipts') return
    const timer = setTimeout(() => setView(null), 60000)
    return () => clearTimeout(timer)
  }, [view])

  const run = async (action: string, item?: Pick<DesktopPoint, 'id' | 'local'>, mode?: string, page?: number, history: string[] = []) => {
    if (busy || current.current || props.disabled) return
    const back = action === 'return' ? returnFor(props.sessionId) : undefined
    if (action === 'return' && (!back || back.id !== item?.id)) {
      setView({ note: '返回入口已过期，请从工作区选择会话。' })
      return
    }
    const query = new browser.AbortController() as AbortController
    current.current = query
    const revision = ownerRevision
    const epoch = memoryEpoch
    // Only retain opaque page anchors. A return must revalidate the list,
    // including after a tool inspection, claim or cancellation.
    const returnPage = item && ['preview', 'receipts', 'claim', 'cancel', 'receiver'].includes(action)
      ? (view?.action === 'list' ? view.history : view?.returnPage) : undefined
    setSuggestion(null)
    setBusy(true)
    setView(null)
    try {
      const response = await ownerHttpFetch('/api/psyche/project-handoff/continue', {
        method: 'POST', signal: query.signal, cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: back ? 'origin' : action, sessionId: back?.receiver ?? props.sessionId,
          id: item?.id, mode: action === 'receipts' ? undefined : mode, page, cursor: history.at(-1),
          filter: action === 'receipts' ? mode : undefined,
          revision: page !== undefined && view?.action === 'receipts' ? view.revision : undefined }),
      })
      const body = await response.json()
      if (query.signal.aborted || revision !== ownerRevision || epoch !== memoryEpoch) return
      if (back) {
        const live = returnFor(props.sessionId) === back
        if (live) desktopReturn = undefined
        const opened = live && response.ok && body?.ok === true && body.originSession === back.source &&
          openContinuationSession(props.sessionId, back.receiver)
        setView({ note: opened ? '已返回接续会话。' : '未能确认接续关系，请在工作区列表中核对会话。' })
      } else if (!response.ok || !body.ok) setView({ note: errorMessageOf(body, '请先验证 Owner 并确认桌面会话可用。') })
      else if (action === 'receiver') {
        const opened = item?.local && openContinuationSession(props.sessionId, body.receiverSession)
        if (opened) desktopReturn = undefined
        setView({ note: opened ? '已打开接续会话。' : '未能确认切换，请从当前工作区核对接续会话。', returnPage })
      } else if (action === 'origin') {
        const opened = item && openContinuationSession(props.sessionId, body.originSession)
        if (opened) desktopReturn = { source: body.originSession, receiver: props.sessionId, id: item.id, epoch, until: Date.now() + 300000 }
        setView({ note: opened ? '已切回原会话。' : '未能确认切换，请在工作区列表中核对原会话。' })
      } else {
        if (action === 'cancel' && item && desktopReturn?.id === item.id) desktopReturn = undefined
        setView({ ...body, action, item, history, returnPage })
      }
    } catch {
      if (!query.signal.aborted && revision === ownerRevision) setView({ note: '操作结果待核实，请查看已有接续点。' })
    } finally {
      if (current.current === query) {
        current.current = null
        if (!query.signal.aborted) setBusy(false)
      }
    }
  }
  const button = (label: string, action: string, item?: Pick<DesktopPoint, 'id' | 'local'>, page?: number, filter?: 'returned') => h('button', {
    key: label, type: 'button', disabled: busy || props.disabled, onClick: () => run(action, item, filter, page),
    style: { cursor: 'pointer', borderRadius: 6, padding: '6px 9px', color: 'inherit', fontSize: 'inherit',
      background: 'var(--dsw-alias-bg-secondary, rgba(128,128,128,.12))', border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.28))' },
  }, label)
  const actions = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }
  const lines = []
  if (suggestion) {
    lines.push(h('div', { key: 'ask', style: actions },
      h('span', null, '有其他会话保存的进度，要先查看吗？'),
      button('预览待接续进度', 'preview', { id: suggestion, local: false }),
      h('button', { type: 'button', onClick: () => setSuggestion(null) }, '稍后再看')))
  }
  const back = returnFor(props.sessionId)
  if (back) lines.push(button('返回接续会话', 'return', { id: back.id, local: false }))
  if (busy) lines.push('正在核对…')
  if (view?.note) lines.push(view.note)
  if (view?.action === 'save') lines.push('接续点已保存 30 天。在新桌面会话中打开「选择接续点」。')
  if (view?.action === 'cancel') lines.push('已取消接续点，原会话自动保存已暂停。')
  if (view?.canSave === false) {
    lines.push('当前会话的项目授权已变更，自动保存已暂停。请核对项目绑定，或在新的桌面会话中保存聊天进度。')
  } else if (view?.mode) {
    lines.push(h('label', { key: 'mode', style: actions }, '本会话进度',
      h('select', { value: view.mode, onChange: (event: any) => run('policy', undefined, event.target.value) },
        h('option', { value: 'paused' }, '暂停自动保存'),
        h('option', { value: 'save' }, '仅保存进度'),
        h('option', { value: 'ask' }, '保存进度，接续前询问'),
        h('option', { value: 'auto', disabled: true }, '自动切换（当前宿主暂不可用）'))))
    if (view.mode !== 'paused') lines.push('在工具调用、压缩前、容量偏高和轮次结束时保存引用，有效期 30 天。暂停后仅核对已登记工具的返回状态。')
  }
  if (view?.action === 'claim') lines.push('已在本会话打开。请确认下一步后自行输入，先核实尚未确认的操作。')
  if (view?.items?.length === 0) lines.push(view.history.length ? '本页已没有可用的接续点。' : '本会话范围内暂无接续点。')
  for (const item of (view?.items ?? []) as DesktopPoint[]) {
    lines.push(h('div', { key: item.id, style: actions },
      h('span', { style: { flex: '1 1 140px' } }, new Date(item.created).toLocaleString() +
        (item.local ? ' · 本会话' : '') + (item.claimed ? ' · 已接续' : '')),
      button('预览', 'preview', item),
      item.local && item.claimed ? button('打开已接续会话', 'receiver', item) : null,
      item.local || item.claimed ? button('取消接续', 'cancel', item) : null))
  }
  if (view?.action === 'list' && (view.nextCursor || view.history.length)) {
    const { history, nextCursor } = view
    const jump = (label: string, cursors: string[]) => h('button', { type: 'button', disabled: busy || props.disabled,
      onClick: () => run('list', undefined, undefined, undefined, cursors) }, label)
    lines.push(h('div', { key: 'points', style: actions },
      history.length ? jump('较新接续点', history.slice(0, -1)) : null,
      h('span', null, '第 ' + (history.length + 1) + ' 页'),
      nextCursor ? jump('更早接续点', [...history, nextCursor]) : null))
  }
  if (view?.project) {
    const { name, branch, revision, closeout } = view.project
    const rows = [name + ' · ' + (branch || '通用进度') + ' · 修订 ' + revision]
    if (closeout) {
      rows.push('收口时 ' + closeout.branch + ' · ' + (closeout.dirty ? '有未提交改动' : '工作树干净'))
      if (closeout.suites !== null) {
        rows.push(`测试 ${closeout.suites} 套 · ${closeout.passed} 项通过 · ${closeout.failed} 项失败`)
      }
      if (closeout.evidenceCount) {
        const refs = closeout.evidence.map((digest: string, i: number) => '#' + (i + 1) + ' ' + digest)
        rows.push(`收口证据共 ${closeout.evidenceCount} 份　` + refs.join('、'))
      }
    }
    lines.push(h('div', { key: 'project', style: { display: 'grid', gap: 3, overflowWrap: 'anywhere' } },
      ...rows.map((line, index) => h(index === 0 ? 'strong' : 'span', { key: index }, line))))
  }
  if ((view?.action === 'preview' || view?.action === 'claim') &&
      (!view.effects || !(view.effects.returned + view.effects.pending + view.effects.unknown))) {
    lines.push('暂无工具执行记录。重复操作前请先核对原会话。')
  } else if (view?.effects) {
    const effects = view.effects
    lines.push(`工具正常返回 ${effects.returned} 次，未收到回执 ${effects.pending} 次，结果待确认 ${effects.unknown} 次。`)
    if (effects.returned) lines.push('涉及发送或扣费的操作还需核对实际到账或送达记录。')
    if (effects.events.length) lines.push('请先核对原会话事件 ' + effects.events.join('、') + '，避免重复执行。')
    if (effects.limited) lines.push('此处仅列出最近 8 条待核对事件。')
    lines.push(h('div', { key: 'details', style: actions },
      effects.pending || effects.unknown ? button('查看待核对工具', 'receipts', view.item, 0) : null,
      effects.returned ? button('查看正常返回工具', 'receipts', view.item, 0, 'returned') : null))
  }
  if (view?.action === 'receipts') {
    const { counts, page, entries, item, filter } = view
    const returned = filter === 'returned'
    const title = returned ? '正常返回工具' : '待核对工具'
    const total = returned ? counts.returned : counts.pending + counts.unknown
    if (view.changed) lines.push('工具记录有更新，已回到第一页。')
    lines.push(h('strong', { key: 'heading' }, title + ' · ' + total + ' 条'))
    if (returned) lines.push('工具正常返回不代表已送达或扣费，请核对实际结果。')
    if (!entries.length) lines.push(returned ? '当前没有正常返回的工具记录。' : '当前没有待核对的工具记录。涉及发送或扣费时仍需核对实际结果。')
    else lines.push(h('ol', { key: 'receipts', 'aria-label': title, style: { margin: 0, paddingLeft: 20 } },
      ...entries.map((row: { seq: number | null; state: string; resultSeq?: number }, index: number) =>
        h('li', { key: index }, (row.seq === null ? '事件编号缺失' : '原会话事件 ' + row.seq) +
          (returned && row.state === 'returned' ? ' · 回执事件 ' + row.resultSeq :
            row.state === 'pending' ? ' · 未收到回执' : ' · 结果待确认')))))
    if (entries.length) lines.push('请先到原会话核实结果。刷新只读取记录，不会重新执行工具。')
    lines.push(h('div', { key: 'navigation', style: actions },
      page > 0 ? button('上一页', 'receipts', item, page - 1, filter) : null,
      page > 0 || view.more ? h('span', null, '第 ' + (page + 1) + ' 页') : null,
      view.more ? button('下一页', 'receipts', item, page + 1, filter) : null,
      button('刷新回执', 'receipts', item, page, filter), button('返回预览', 'preview', item)))
  }
  if (view?.text) {
    lines.push(h('div', { key: 'text', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
      maxHeight: '24vh', overflow: 'auto', padding: '6px 0' } },
    ...view.text.split('\n\n').map((part: string, index: number) => h('div', { key: index, style: { marginBottom: 6 } }, part))))
    if (view.action === 'draft') lines.push(button('确认保存接续点', 'save', view))
    if (view.action === 'preview' && !view.item.local && !view.replayed) lines.push(button('在本会话接续', 'claim', view.item))
    if (view.action === 'preview' && !view.item.local && view.replayed) lines.push('已在本会话打开。')
  }
  if (view?.item && !view.item.local && (view.action === 'claim' || (view.action === 'preview' && view.replayed))) {
    lines.push(button('回原会话核对', 'origin', view.item))
  }
  if (view?.returnPage) {
    lines.push(h('button', { key: 'return-points', type: 'button', disabled: busy || props.disabled,
      onClick: () => run('list', undefined, undefined, undefined, view.returnPage) }, '返回接续点列表'))
  }
  return h('section', { 'aria-label': '桌面接续', style: { paddingBottom: 12, marginBottom: 12,
    borderBottom: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.28))' } },
    h('div', { style: actions }, button(props.bound ? '预览已保存项目进度' : '保存聊天接续点', 'draft'),
      button('选择接续点', 'list'), button('自动保存设置', 'status'), view ? h('button', { type: 'button', onClick: () => setView(null) }, '收起') : null),
    h('p', { style: { margin: '6px 0', opacity: 0.8 } }, props.bound
      ? '在同项目、同分支的桌面会话中查看已保存的简报。'
      : '仅在本地查看最近的消息和最多两条相关要求或问题。接续前请核对当前仍适用的内容。'),
    h('div', { role: 'status', style: { display: 'grid', gap: 6, lineHeight: 1.6 } }, ...lines))
}

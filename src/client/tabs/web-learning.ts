interface LearningSource {
  sourceId: string
  digest: string
  url: string
  title: string
  at: string
}

interface LearningPreview {
  sourceId: string
  digest: string
  url: string
  title: string
  text: string
  accepted: { statement: string; artifactId: string }[]
}

function WebLearningSection({ source }: { source?: LearningSource } = {}): any {
  const [list, setList] = React.useState(null as { items: LearningSource[]; page: number; more: boolean } | null)
  const [preview, setPreview] = React.useState(null as LearningPreview | null)
  const [excerpt, setExcerpt] = React.useState('')
  const [pending, setPending] = React.useState(false)
  const [message, setMessage] = React.useState('')
  const sequence = React.useRef(0)
  const reset = () => {
    sequence.current++
    setList(null)
    setPreview(null)
    setExcerpt('')
    setMessage('')
    setPending(false)
  }
  React.useEffect(() => () => { sequence.current++ }, [])
  const send = async (operation: string, input: Record<string, unknown>) => {
    const request = ++sequence.current
    setPending(true)
    setMessage('')
    setPreview(null)
    setExcerpt('')
    try {
      const response = await postLocalAdminJson(ecosystemApi, { action: 'web-learning', operation, ...input })
      if (request !== sequence.current) return
      if (operation === 'list') setList(response.result)
      else if (operation === 'delete') {
        setList(null)
        setMessage('该版本已逻辑删除，依赖它的记忆将停止使用。')
      } else {
        setPreview(response.result)
        if (operation === 'learn') setMessage('已保存为受限记忆。')
        if (operation === 'withdraw') setMessage('已撤回这条记忆。')
      }
    } catch {
      if (request !== sequence.current) return
      setList(null)
      setMessage('操作未能确认，请刷新来源并核对当前版本和权限。')
    } finally {
      if (request === sequence.current) setPending(false)
    }
  }
  const refresh = (page: number) => source
    ? send('preview', { sourceId: source.sourceId, digest: source.digest })
    : send('list', { page })
  const target = preview && { sourceId: preview.sourceId, digest: preview.digest, confirmed: true }
  return h('details', { onToggle: (event: any) => {
    if (event.currentTarget.open) void refresh(1)
    else reset()
  } }, h('summary', null, source ? '查看网页新版本 · ' + fmtTime(source.at) + ' · ' + (source.title || source.url) : '网页来源与学习'),
  h('div', { className: 'lb-stack', style: { overflowWrap: 'anywhere' } },
    h('div', { className: 'lb-action-group' },
      uiButton(preview && !source ? '返回来源列表' : '刷新来源', () => refresh(list?.page ?? 1), { disabled: pending }),
      !preview && list && list.page > 1 ? uiButton('上一页', () => refresh(list.page - 1), { disabled: pending }) : null,
      !preview && list?.more ? uiButton('下一页', () => refresh(list.page + 1), { disabled: pending }) : null),
    pending || message ? h('p', { role: 'status' }, pending ? '处理中…' : message) : null,
    !pending && !preview && list ? list.items.length ? list.items.map((row: LearningSource) =>
      h('div', { key: row.sourceId, className: 'lb-stack' },
        h('strong', null, row.title || row.url),
        h('span', { className: 'lb-help' }, fmtTime(row.at) + ' · ' + row.url),
        uiButton('预览此版本', () => send('preview', { sourceId: row.sourceId, digest: row.digest }))))
      : h('p', { className: 'lb-help' }, '本页暂无可用的网页来源。') : null,
    preview ? h('div', { className: 'lb-stack' },
      h('strong', null, preview.title || preview.url),
      h('span', { className: 'lb-help' }, preview.url),
      h('label', { className: 'lb-stack' }, '选中要学习的连续原文，最多 500 字',
        h('textarea', { readOnly: true, className: 'lb-input', rows: 8, value: preview.text, onSelect: (event: any) => {
          const area = event.currentTarget
          setExcerpt(area.value.slice(area.selectionStart, area.selectionEnd).trim())
        } })),
      excerpt ? h('div', { className: 'lb-stack' },
        h('strong', null, '候选摘录'), h('div', null, excerpt),
        uiButton(excerpt.length > 500 ? '请缩短选段' : '确认学习为受限记忆',
          () => send('learn', { ...target, statement: excerpt }), { disabled: excerpt.length > 500 })) : null,
      preview.accepted.length ? h('strong', null, '已确认的摘录') : null,
      ...preview.accepted.map((row: LearningPreview['accepted'][number]) =>
        h('div', { key: row.artifactId, className: 'lb-stack' }, h('div', null, row.statement),
          uiButton('撤回这条记忆', () => {
            if (browser.confirm('撤回选定的摘录记忆？网页来源会保留。')) void send('withdraw', { ...target, artifactId: row.artifactId })
          }))),
      uiButton('逻辑删除这个网页版本', () => {
        if (browser.confirm('该版本及依赖它的记忆将停止使用。原始数据会保留以供审计。确认删除？')) void send('delete', { ...target })
      })) : null))
}

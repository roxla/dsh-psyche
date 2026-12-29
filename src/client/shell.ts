// 心灵 · 浏览器半侧：面板外壳（页签条、画布、错误边界、侧栏图标）
//
// PsychePage 决定「哪个 route 渲染哪个页签组件」，是各 tabs/* 的唯一汇合点。




// ── 页签顺序规则（v29.67：花费升为一级页签） ──────────────────
// 顶层六个面：概览 / 记忆 / 情绪 / 花费 / QQ / 设置。
// 花费原本是「设置」下的隐藏路由，2026-11-26 用户要求把它加回一级页签；
// 页面实现沿用 `tabs/usage.ts`（用量与花费合并页），只改导航位置。
// 其余旧页签（status/ops/proposals/contacts/sea）仍保留为隐藏路由。
const BASE_TABS: { id: string; label: string }[] = [
  { id: 'overview', label: '概览' },
  { id: 'memory', label: '记忆' },
  { id: 'mood', label: '情绪' },
  { id: 'usage', label: '花费' },
  { id: 'qq', label: 'QQ' },
  { id: 'settings', label: '设置' },
]
/** 隐藏路由 → 顶层父页面；父页面自身不在表里。 */
const LEGACY_ROUTE_PARENT: Record<string, string> = {
  status: 'overview',
  ops: 'settings',
  proposals: 'memory',
  contacts: 'mood',
  sea: 'memory',
}
function parentOfTab(id: string): string {
  return LEGACY_ROUTE_PARENT[id] ?? id
}
/**
 * 顶层导航固定六项，意识海和运维从各自父页进入。
 * @param data 面板快照（保留参数以兼容既有调用）
 * @returns 新数组，避免调用方改到模块级常量
 */
function tabsFor(_data: PanelData | null): { id: string; label: string }[] {
  return BASE_TABS.slice()
}

const PAD_X = 22

/**
 * 主面板：页头（固定）+ 页签条 + 可滚动画布，自己管取数与当前页签。
 * 副作用：usePanel 每 20 秒轮询一次；写偏好时 POST /api/psyche/prefs 再 reload。
 * 布局约束：根节点是 flex 列 + overflow hidden，真正滚动的只有下面那层画布。
 */
function PsychePage(): any {
  const [requestedRoute, setRoute] = React.useState('overview')
  const appearance = usePsycheTheme()
  const panel = usePanel()
  const { data, error, loading, updatedAt: stamp, reload, savePref, prefs } = panel
  const seaEnabled = data?.prefs.sea === true
  const route = requestedRoute === 'sea' && !seaEnabled ? 'memory' : requestedRoute
  const tabs = tabsFor(data)
  const canvas = React.useRef(null as any)
  const tabRefs = React.useRef({} as Record<string, any>)
  const active = parentOfTab(route)
  const hidden = active !== route
  const allowedRoutes = React.useMemo(() => {
    const ids = new Set(tabs.map((item) => item.id))
    Object.keys(LEGACY_ROUTE_PARENT).forEach((id) => ids.add(id))
    return ids
  }, [tabs])
  React.useEffect(() => {
    if (requestedRoute !== route) setRoute(route)
    else if (!allowedRoutes.has(route)) setRoute('overview')
  }, [allowedRoutes, requestedRoute, route])
  React.useEffect(() => { if (canvas.current) canvas.current.scrollTop = 0 }, [route])
  if (panel.authRequired) {
    return h('div', { className: 'lb-panel', 'data-lb-theme': appearance.theme, 'data-dsh-plugin': 'dsh-psyche' },
      h('style', { 'data-psyche-style': 'ui1' }, PANEL_CSS),
      h('style', { 'data-psyche-style': 'workbench' }, WORKBENCH_CSS),
      h(OwnerAccessPage, { loading, reload, fault: error }))
  }
  if (!data || data.bootstrap?.ready === false) {
    return h('div', { className: 'lb-panel', 'data-lb-theme': appearance.theme, 'data-dsh-plugin': 'dsh-psyche' },
      h('style', { 'data-psyche-style': 'ui1' }, PANEL_CSS),
      h('style', { 'data-psyche-style': 'workbench' }, WORKBENCH_CSS),
      h(BootstrapPage, { data, error, stamp, reload }))
  }
  const title = tabs.find((item) => item.id === active)?.label ?? '概览'
  const routeLabel = route === 'sea' ? '意识海' : route === 'ops' ? '运维' : title
  const navigate = (id: string): void => {
    if (id === 'sea' && !seaEnabled) return
    setRoute(id)
    const element = tabRefs.current[parentOfTab(id)]
    element?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }
  const keyNav = (event: any, index: number): void => {
    let next = index
    if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length
    else return
    event.preventDefault(); navigate(tabs[next]!.id); tabRefs.current[tabs[next]!.id]?.focus()
  }
  let body: any
  if (route === 'usage') body = h(UsageSpendTab, { stamp })
  else if (route === 'ops') body = h(OpsTab, { stamp })
  else if (route === 'qq') body = h(QqAdminTab, { stamp, onNavigate: navigate })
  else if (route === 'settings') body = h(SettingsTab, { data, error, loading, onPref: savePref, prefs, onReload: reload, onNavigate: navigate, appearance })
  else if (!data) body = uiSection('运行快照', h('p', { className: 'lb-help' }, error ? '暂时无法读取数据，请重试。' : '正在读取…'))
  else if (route === 'overview' || route === 'status') body = h(StatusTab, { data, stamp, stale: Boolean(error), onNavigate: navigate })
  else if (route === 'memory' || route === 'proposals') body = h(MemoryTab, { data, stamp, onNavigate: navigate, onDecided: reload })
  else if (route === 'sea') body = h(SeaTab, { onDisabled: () => { setRoute('memory'); reload() } })
  else if (route === 'mood' || route === 'contacts') body = h(MoodTab, { data, stamp })
  else body = h(ContactsTab, { data })
  const routeHeading = h('div', {
    className: 'lb-workbench-title' + (route === 'sea' ? ' lb-workbench-title-compact' : ''),
    'data-dsh-part': 'route-heading',
  },
  h('div', null,
    h('h1', null, routeLabel),
    route === 'settings' ? h('p', null, '调整面板偏好，查看运行配置和维护入口。') : null),
  hidden ? uiButton('返回' + title, () => setRoute(active), { 'aria-label': '返回' + title }) : null)
  return h('div', { className: 'lb-panel', 'data-lb-theme': appearance.theme, 'data-dsh-plugin': 'dsh-psyche', 'data-dsh-part': 'panel' },
    h('style', { 'data-psyche-style': 'ui1' }, PANEL_CSS),
    h('style', { 'data-psyche-style': 'workbench' }, WORKBENCH_CSS),
    h('header', { className: 'lb-workbench-bar', 'data-dsh-part': 'page-header' },
      h('div', { className: 'lb-workbench-brand' },
        h('div', { className: 'lb-brand-emblem' }, h(PsycheIcon, { size: 23, placement: 'brand-icon' })),
        h('div', { className: 'lb-brand-name' }, '心灵', h('span', null, 'Psyche'))),
      h('div', { className: 'lb-tabs', role: 'tablist', 'aria-label': '心灵页面', 'data-dsh-part': 'tabs' },
        tabs.map((item, index) => h('button', {
          key: item.id, id: 'lb-tab-' + item.id, type: 'button', className: 'lb-tab', role: 'tab',
          'aria-selected': active === item.id, 'aria-controls': 'lb-page-body', tabIndex: active === item.id ? 0 : -1,
          ref: (element: any) => { tabRefs.current[item.id] = element },
          onClick: () => navigate(item.id), onKeyDown: (event: any) => keyNav(event, index),
        }, item.label))),
      h('div', { className: 'lb-header-actions' },
        error ? uiBadge('读取失败', 'error') : data ? uiBadge(data.ok ? '运行中' : '启动未完成', data.ok ? 'ok' : 'warn') : uiBadge('读取中'),
        stamp ? h('time', { className: 'lb-updated', dateTime: new Date(stamp).toISOString() }, '更新于 ' + fmtTime(stamp)) : null,
        uiButton(loading ? '刷新中…' : '刷新', reload, { disabled: loading, 'aria-label': '刷新面板' }),
        psycheOwnerKey ? uiButton('锁定面板', () => void lockOwnerPanel()) : null)),
    route === 'sea' ? routeHeading : null,
    h('div', { ref: canvas, id: 'lb-page-body', role: 'tabpanel', 'aria-labelledby': 'lb-tab-' + active,
      tabIndex: 0, className: 'lb-canvas' + (route === 'sea' ? ' lb-canvas-sea' : ''),
      'data-dsh-part': 'canvas', 'data-testid': 'psyche-canvas' },
      h('div', { className: route === 'sea' ? '' : 'lb-stack lb-workbench-body', style: route === 'sea' ? { height: '100%', minHeight: 0 } : undefined },
        route === 'qq' ? h('h1', { className: 'lb-workbench-sr' }, routeLabel) : route === 'sea' ? null : routeHeading,
        error && route !== 'settings' ? h('div', { className: 'lb-alert', role: 'alert' },
          '读取面板失败：' + error + (stamp ? '；最近成功快照：' + fmtTime(stamp) : '；尚无可用快照。')) : null,
        data && active === 'overview' ? h(InitBanner, { data, onChanged: reload }) : null,
        // 页签级边界：放在主导航之下、页面组件之上——某一页炸了，上面那排页签仍可点。
        // resetKey 用 route：换到别的页签就换了一棵子树，边界自己复位。
        h(PageBoundary, { label: '「' + (hidden ? routeLabel : title) + '」页', resetKey: route }, body))))
}

function NativeOwnerSettings(): any {
  const { data, authRequired, error, loading, reload } = usePanel()
  return h('section', { 'data-dsh-part': 'psyche-native-settings', style: { padding: 16, overflowWrap: 'anywhere' } },
    h('h3', null, '心灵 · 本机授权'),
    data && !authRequired ? h('p', { role: 'status' }, '严格模式 · 已授权') : null,
    authRequired ? h(OwnerAccessPage, { loading, reload, fault: error }) :
      h('p', { role: 'status' }, error ?? (data ? (data.bootstrap?.ready ? 'Owner 验证通过，心灵已运行。' :
        'Owner 验证通过，请在心灵侧栏完成初始化。') : '正在读取本机授权状态…')),
    h('p', null, '在侧栏打开心灵，可管理记忆、QQ 连接及随时锁定面板。'))
}

function OwnerAccessPage(props: { loading: boolean; reload: () => void; fault?: string | null }): any {
  const [error, setError] = React.useState('')
  const [mode, setMode] = React.useState('unlock' as 'unlock' | 'create')
  const [busy, setBusy] = React.useState(false)
  const [file, setFile] = React.useState(null as File | null)
  const [passphrase, setPassphrase] = React.useState('')
  const [confirmation, setConfirmation] = React.useState('')
  const [fingerprint, setFingerprint] = React.useState('')
  const [importDigest, setImportDigest] = React.useState('')
  React.useEffect(() => {
    let current = true
    setImportDigest('')
    if (file && file.size <= OWNER_CREDENTIAL_FILE_LIMIT) {
      void file.text().then((text: string) => ownerFingerprint(JSON.parse(text).publicKey)).then((digest: string) => {
        if (current) setImportDigest(digest)
      }).catch(() => {})
    }
    return () => { current = false }
  }, [file])
  const [credential, setCredential] = React.useState(null as EncryptedOwnerCredential | null)
  const mounted = React.useRef(true)
  const running = React.useRef(false)
  React.useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const clearSecrets = () => { setPassphrase(''); setConfirmation('') }
  const switchMode = () => {
    if (running.current) return
    setMode(mode === 'unlock' ? 'create' : 'unlock')
    setFile(null)
    setError('')
    clearSecrets()
  }
  const submit = () => {
    if (running.current) return
    if (mode === 'unlock' && !file) return
    if (mode === 'create' && (passphrase.trim().length < OWNER_CREDENTIAL_PASSPHRASE_MIN || passphrase !== confirmation)) {
      setError('请输入至少 16 个字符的口令，两次输入需一致。')
      return
    }
    const revision = ownerRevision
    const input = passphrase
    clearSecrets()
    setError('')
    running.current = true
    setBusy(true)
    void (async () => {
      if (mode === 'create') {
        const encrypted = await createEncryptedOwnerCredential(input)
        const digest = await ownerFingerprint(encrypted.publicKey)
        if (mounted.current) { setFingerprint(digest); setCredential(encrypted) }
      } else if (file) {
        const key = await readPsycheOwnerKey(file, input)
        if (mounted.current && ownerRevision === revision) { setPsycheOwnerKey(key); props.reload() }
      }
    })().catch(() => {
      if (!mounted.current || ownerRevision !== revision) return
      if (mode === 'unlock') setPsycheOwnerKey(null, 'invalid')
      setError(mode === 'create' ? '无法创建凭据，请检查当前 DSH 页面是否支持浏览器加密。' : '无法读取凭据，请核对文件和口令。')
    }).finally(() => {
      running.current = false
      if (mounted.current) setBusy(false)
    })
  }
  const download = (overlay = false) => {
    if (!credential) return
    const contents = overlay ? ownerPublicPatch(credential.publicKey) : JSON.stringify(credential) + '\n'
    const url = browser.URL.createObjectURL(new browser.Blob([contents], { type: overlay ? 'text/yaml' : 'application/json' }))
    const link = browser.document.createElement('a')
    link.href = url
    link.download = overlay ? 'psyche-owner.yml' : 'psyche-owner' + OWNER_CREDENTIAL_EXT
    link.click()
    browser.setTimeout(() => browser.URL.revokeObjectURL(url), 1000)
  }
  const newKey = mode === 'create'
  const encryptedFile = file?.name.toLowerCase().endsWith(OWNER_CREDENTIAL_EXT)
  const password = (label: string, value: string, change: (next: string) => void, required: boolean) =>
    h('label', { className: 'lb-stack' }, label, h('input', { type: 'password', className: 'lb-input',
      autoComplete: newKey ? 'new-password' : 'current-password', maxLength: OWNER_CREDENTIAL_PASSPHRASE_MAX,
      minLength: newKey || required ? OWNER_CREDENTIAL_PASSPHRASE_MIN : undefined,
      required, disabled: busy, value, onChange: (event: any) => change(event.currentTarget.value) }))
  if (ownerLockReason === 'locking') {
    return h('main', { className: 'lb-canvas', role: 'status' }, '本地面板已锁定，正在等待宿主撤销授权…')
  }
  return h('main', { className: 'lb-canvas', 'data-dsh-part': 'owner-sign-in' },
    h('div', { className: 'lb-stack lb-workbench-body' },
      h('h1', null, '验证本机 Owner'),
      !newKey ? h('p', { className: 'lb-help', role: 'status', 'data-dsh-part': 'owner-mode' },
        busy ? '正在读取加密凭据…' :
        psycheOwnerKey && props.loading ? '正在恢复严格模式授权…' :
        ownerLockReason === 'restore' ? h(React.Fragment, null,
          h('strong', null, '待重启应用'), '。恢复已确认，完全退出 DSH 后重新打开即可应用。取消恢复需重新验证凭据。') :
        ownerLockReason === 'unconfirmed' ? '本地面板已锁定。宿主未确认撤销授权与预约，请重新验证后重试锁定。' :
        ownerLockReason === 'locked' ? '面板已主动锁定。请重新验证凭据。' :
        ownerLockReason === 'changed' ? '宿主已重启或授权已更改，请重新验证凭据。' :
        ownerLockReason === 'host' ? '宿主身份验证已失效。' :
        ownerLockReason === 'invalid' ? '严格模式 · 凭据无效或已过期。' :
        '严格模式 · 当前宿主需手动验证凭据。') : null,
      !newKey && props.fault && !props.loading ? uiButton('重新读取授权状态', props.reload) : null,
      props.fault ? h('p', { role: 'alert' }, props.fault) : null,
      h('div', { className: 'lb-action-group' }, uiButton(newKey ? '返回验证' : '创建加密凭据', switchMode, { disabled: busy })),
      newKey && credential ? h('div', { className: 'lb-stack' },
        h('p', { className: 'lb-help' }, '请保管加密凭据。可下载公钥配置，启动 DSH 时使用 --patch psyche-owner.yml 加载，或将公钥填入受信宿主配置。'),
        h('label', { className: 'lb-stack' }, 'Owner 公钥',
          h('input', { className: 'lb-input', readOnly: true, value: credential.publicKey,
            onFocus: (event: any) => event.currentTarget.select() })),
        h('p', { className: 'lb-help', style: { overflowWrap: 'anywhere' } }, '公钥 SHA-256 · ' + fingerprint),
        h('div', { className: 'lb-action-group' }, uiButton('下载加密凭据', () => download()),
          uiButton('下载公钥配置', () => download(true)))) :
        h('form', { className: 'lb-stack', onSubmit: (event: any) => { event.preventDefault(); submit() } },
          newKey ? h('p', { className: 'lb-help' }, '设置至少 16 个字符的口令，创建随身保管的 Owner 凭据。') :
            h('label', { className: 'lb-stack' }, 'Owner 凭据文件',
              h('input', { key: mode, type: 'file', accept: '.psyche-owner,.pem,.key', className: 'lb-input',
                required: true, disabled: busy, onChange: (event: any) => {
                  setFile(event.currentTarget.files?.[0] ?? null)
                  setError('')
                  clearSecrets()
                } })),
          !newKey && file && importDigest ? h('p', { style: { overflowWrap: 'anywhere' } },
            '文件声明的公钥 SHA-256 · ' + importDigest + '（待验证）') : null,
          newKey || file ? password(encryptedFile || newKey ? '凭据口令' : '凭据口令（旧 PEM 留空）',
            passphrase, setPassphrase, newKey || !!encryptedFile) : null,
          newKey ? password('确认口令', confirmation, setConfirmation, true) : null,
          h('div', { className: 'lb-action-group' }, h('button', { className: 'lb-button lb-button-primary', type: 'submit',
            disabled: busy || (!newKey && !file) }, newKey ? '生成凭据' : '验证'))),
      error ? h('p', { role: 'alert' }, error) : null,
      !newKey && psycheOwnerKey && !props.loading && !props.fault ?
        h('p', { role: 'status', className: 'lb-help' }, '授权尚未成功，请核对宿主中的 Owner 公钥。') : null))
}

function BootstrapPage(props: { data: PanelData | null; error: string | null; stamp: number; reload: () => void }): any {
  const [step, select] = React.useState(null as 'persona' | 'restore' | null)
  const reason = props.data?.bootstrap?.reason
  const diagnostics = props.data?.bootstrap?.diagnostics ?? []
  const last = diagnostics[0]
  const hints: Record<string, string> = {
    '人格校验': '人格文件与已锁定的身份不一致或无法读取。请核对人格文件及备份。',
    '人格同步': '人格信息暂时无法同步到记忆库。',
    '记忆库': '记忆库启动失败。请检查存储位置、可用空间和读写权限。',
    '备份恢复': '上次恢复尚未完成，请查看恢复状态。',
  }
  React.useEffect(() => {
    if (reason !== 'starting' && reason !== 'preparing') return undefined
    const timer = browser.setTimeout(props.reload, 750)
    return () => browser.clearTimeout(timer)
  }, [reason, props.stamp])
  const title = reason === 'disabled' ? '心灵已停用' : reason === 'starting' ? '正在启动心灵' : '初始化心灵'
  const recovery = reason === 'restore' || reason === 'failed' || reason === 'shutdown-failed'
  const stage = recovery || step === 'restore' ? 'restore' : step
  const actions = reason === 'setup' || recovery
  return h('main', { className: 'lb-canvas', 'data-dsh-part': 'init-wizard' },
    h('div', { className: 'lb-stack lb-workbench-body' },
      h('h1', null, title),
      reason === 'starting' || (!props.data && !props.error) ? h('p', { role: 'status' }, '正在检查启动状态…') : null,
      props.error ? h('div', { role: 'alert' }, '无法读取初始化状态：' + props.error + '。', uiButton('重试', props.reload)) : null,
      last ? h('div', { className: 'lb-stack', 'data-dsh-part': 'startup-diagnostics' },
        h('p', { role: 'alert' }, hints[last.scope] ?? '心灵启动未完成，请查看下方错误记录。'),
        h('details', null, h('summary', null, '启动错误日志'),
          ...diagnostics.map(entry => h('p', { key: entry.at + entry.scope, style: { overflowWrap: 'anywhere' } },
            fmtTime(entry.at), ' · ', entry.scope, ' · ', entry.message))),
        uiButton('刷新状态', props.reload))
        : reason === 'failed' || reason === 'shutdown-failed' ? h('p', { role: 'alert' }, '启动或恢复未完成。请查看恢复状态。') : null,
      actions && !recovery ? h('div', { className: 'lb-qq-actions' },
        uiButton('加载人格', () => select('persona'), { 'aria-pressed': stage === 'persona' }),
        uiButton('导入备份', () => select('restore'), { 'aria-pressed': stage === 'restore' })) : null,
      actions && stage === 'persona' && props.data
        ? h(InitBanner, { data: props.data, onChanged: props.reload }) : null,
      actions && stage === 'restore'
        ? h(RestoreCard, { stamp: props.stamp, archives: null, allowFilePath: true, onChanged: props.reload }) : null))
}



/**
 * 错误边界：面板内部任一组件抛错，只换掉这一块，不会把宿主的侧栏一起带崩。
 * 只能用 class 写——React 的错误边界至今只有 class 组件支持。
 *
 * 为什么包一层工厂：`class X extends React.Component` 的 extends 在**装载时**求值，
 * 而 React 要等宿主 factory 里 `req('react')` 才到位。装载阶段直接建类会
 * `Class extends value undefined` 直接炸掉整个 bundle，所以这里只声明工厂，调用时才建类。
 */
function createPageBoundary(): any {
  return class PageBoundary extends React.Component {
    retry: () => void
    constructor(props: any) {
      super(props)
      this.state = { failed: false }
      // 手动复位：同一个页签里出错后不必关掉面板重开。
      this.retry = () => this.setState({ failed: false })
    }
    static getDerivedStateFromError(): any {
      return { failed: true }
    }
    componentDidCatch(error: any, info: any): void {
      // 只往控制台记一笔、不往上抛：插件面板的一条渲染错误不值得让宿主弹全局报错。
      // 记下是哪一块、哪个页签出的错，外加组件栈——没有这些，事后只能瞎猜。
      console.error('[psyche] 页面渲染失败', {
        scope: typeof this.props?.label === 'string' ? this.props.label : 'panel',
        resetKey: this.props?.resetKey ?? '',
        error,
        componentStack: typeof info?.componentStack === 'string' ? info.componentStack : '',
      })
    }
    componentDidUpdate(previous: any): void {
      // 换页签 / 换子页就等于换了一棵子树：复位，回到正常渲染。
      if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false })
    }
    render(): any {
      if (this.state.failed) {
        const label = typeof this.props?.label === 'string' && this.props.label !== '' ? this.props.label : '心灵面板'
        return h(
          'div',
          { className: 'lb-alert', role: 'alert', 'data-dsh-part': 'page-boundary-failed',
            style: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', fontSize: 13, color: BAD } },
          h('span', null, label + '渲染失败，可重试或切换页签。'),
          h('button', { type: 'button', 'data-dsh-part': 'page-boundary-retry', onClick: this.retry,
            style: { fontSize: 12, padding: '3px 10px' } }, '重试'),
        )
      }
      return this.props.children
    }
  }
}

/**
 * 槽位入口：宿主只认这个组件，外面再包一层错误边界当保险。
 * 里面那层（页签级）才是主要的隔离点，这层只管「整页连壳都炸了」。
 */
function PanelHost(props: any): any {
  return h(PageBoundary, { label: '心灵面板', resetKey: 'panel' }, h(PsychePage, props))
}

// 侧栏图标：一只简单的鲸鱼轮廓 + 记忆点
/** 侧栏图标：鲸鱼轮廓加一颗记忆点；尺寸由宿主通过 props.size 给，默认 18。 */
function PsycheIcon(props: any): any {
  const size = (props && props.size) || 18
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      'aria-hidden': 'true',
      'data-dsh-plugin': 'dsh-psyche',
      'data-dsh-part': props?.placement ?? 'sidebar-icon',
    },
    h('path', { d: 'M3 13c3.2 0 4.6-2 6.6-4.4C11.4 6.5 13 5.5 15 6c2.4.6 3 3.2 6 3-.4 1.6-1.7 2.6-3.2 2.8.3 3.4-2 6.2-5.6 6.2H8' }),
    h('path', { d: 'M6.2 10.6C4.9 10 4.2 9 4 8c1.6.1 2.6.7 3.2 1.6' }),
    h('circle', { cx: 15.2, cy: 9.6, r: 0.7, fill: 'currentColor', stroke: 'none' }),
  )
}

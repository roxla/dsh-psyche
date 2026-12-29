// 心灵 · 浏览器半侧：设置页（字段表单、插件设置跳转、控制台式布局）




/**
 * 按字符数截断长文本，超出补一个「…」。
 * @param text 原文，空值直接返回空串；@param max 保留的最大字符数
 * 只做按字符切：中文按字最直观，按词/按字节切会把结论切得读不懂。
 */
function truncate(text: string, max: number): string {
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 宿主上下文：apply 时记下来，按钮要用它跳插件设置页。 */
let hostContext: any = null

/**
 * 尝试跳宿主「设置 → 插件 → 心灵」。
 * @returns true = 宿主提供了 pluginNavigation 且已跳转；false = 只能退回文字指引
 * 副作用：调用宿主导航服务；宿主没这个服务时静默失败，不弹错误、不影响页面。
 */
function openPluginSettings(): boolean {
  try {
    const nav = hostContext && hostContext.get ? hostContext.get('pluginNavigation') : null
    if (nav && typeof nav.openBundle === 'function') {
      nav.openBundle('dsh-psyche')
      return true
    }
  } catch {
    // 宿主没这个服务，退回纯文字指引
  }
  return false
}

// ── 旧页面共用的主题别名：布局留 UI-2，颜色统一跟随宿主。────────
const SET_CARD = 'var(--lb-panel)'
const SET_CARD_SOFT = 'var(--lb-soft)'
const SET_LINE_SOFT = '1px solid var(--lb-line)'
const SET_TITLE = 'var(--lb-text)'
const SET_TEXT = 'var(--lb-text)'
const SET_FAINT = 'var(--lb-muted)'
const SET_CYAN = 'var(--lb-accent)'
const SET_PURPLE = 'var(--lb-accent)'
const SET_GREEN = 'var(--lb-ok)'
const SET_AMBER = 'var(--lb-warn)'

/** 设置页专用胶囊：同色边框 + 同色文字，深色底上比全局 pill 更清晰。 */
function darkPill(text: string, color: string): any {
  return h(
    'span',
    {
      style: {
        fontSize: 11,
        padding: '2px 9px',
        borderRadius: 999,
        border: `1px solid ${color}`,
        color,
        whiteSpace: 'nowrap',
      },
    },
    text,
  )
}

/** 设置页空态：一行低饱和蓝灰，避免在深色底上用灰色透明字看不清。 */
function darkEmpty(text: string): any {
  return h('div', { style: { color: SET_FAINT, fontSize: 13, padding: '8px 0' } }, text)
}

// ── 深色控制台（状态 / 运维共用）──────────────────────────────
// 状态页与运维页的数据结构不同，但视觉语言一致：深蓝页 + 玻璃卡 + 等宽数字。
// 这些组件只负责「长什么样」，不碰任何取数与写操作。

/** 深色页容器：自己铺满一行，内部再按卡片网格排。 */
function consolePage(props: {
  title: string
  hint: string
  badge?: any
  className?: string
  children: any[]
}): any {
  return h('div', { className: props.className ? `lb-console ${props.className}` : 'lb-console', 'data-dsh-part': 'console-page' },
    h('div', { className: 'lb-console-heading' },
      h('div', null, h('h2', null, props.title), h('p', null, props.hint)),
      props.badge),
    h('div', { className: 'lb-console-grid' }, props.children))
}

/** 深色玻璃卡：标题行带发光星标，与设置页同一套观感。
 *  UI-1A：形状改由 `.lb-card*` 类统一（和 shared 的 card() 同一张卡），这里只保留星标。 */
function consoleCard(title: string, body: any, extra?: any, full?: boolean): any {
  return h(
    'section',
    { className: 'lb-card' + (full === true ? ' lb-card-full' : ''), 'data-dsh-part': 'card' },
    h(
      'div',
      { className: 'lb-card-head' },
      h(
        'h3',
        { className: 'lb-card-title' },
        h('span', { style: { color: SET_CYAN, marginRight: 6 } }, '✦'),
        title,
      ),
      extra ? h('div', { className: 'lb-card-extra' }, extra) : null,
    ),
    h('div', { className: 'lb-card-body' }, body),
  )
}

/** 深色行：左标签右值，数值用等宽数字，方便纵向扫读。 */
function consoleRow(label: string, value: any, hint?: string): any {
  return h('div', { className: 'lb-console-row' },
    h('span', { className: 'lb-console-row-label' }, label),
    h('span', { className: 'lb-console-row-value' }, value,
      hint ? h('span', { className: 'lb-console-row-hint' }, hint) : null))
}

/** 深色指标块：数字大、标签小，用于仪表盘一栏。 */
function consoleTile(label: string, value: any, hint?: string): any {
  return h(
    'div',
    {
      style: {
        border: SET_LINE_SOFT,
        borderRadius: 10,
        padding: '10px 12px',
        background: SET_CARD_SOFT,
        minWidth: 0,
      },
    },
    h('div', { style: { fontSize: 11, color: SET_FAINT } }, label),
    h(
      'div',
      {
        style: {
          fontSize: 22,
          fontWeight: 600,
          color: SET_TITLE,
          fontVariantNumeric: 'tabular-nums',
          lineHeight: 1.3,
        },
      },
      value,
    ),
    hint ? h('div', { style: { fontSize: 11, color: SET_FAINT } }, hint) : null,
  )
}

/** 深色表格：UI-1A 起走 `.lb-table`（与其它页同一张表的样子）。 */
function consoleTable(headers: string[], rows: any[][]): any {
  return h(
    'div',
    { style: { overflowX: 'auto' } },
    h(
      'table',
      { className: 'lb-table' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          ...headers.map((head) => h('th', { key: head }, head)),
        ),
      ),
      h(
        'tbody',
        null,
        ...rows.map((cells, rowIndex) =>
          h(
            'tr',
            { key: `${rowIndex}` },
            ...cells.map((cell, cellIndex) => h('td', { key: `${cellIndex}` }, cell)),
          ),
        ),
      ),
    ),
  )
}

function ThemePicker({ theme, choose, sessionOnly }: ReturnType<typeof usePsycheTheme>): any {
  const themes: readonly [PsycheTheme, string][] = [['host', '跟随宿主'], ['dark', '深蓝主题']]
  return h('fieldset', { className: 'lb-theme-picker', 'aria-describedby': 'lb-theme-help' },
    h('legend', null, '界面主题'),
    h('div', { className: 'lb-theme-options' }, themes.map(([value, label]) =>
      h('label', { key: value, className: 'lb-theme-choice', 'data-selected': theme === value },
        h('span', { className: 'lb-theme-preview', 'data-preview': value, 'aria-hidden': 'true' },
          h('span'), h('i'), h('i')),
        h('span', { className: 'lb-theme-choice-line' },
          h('input', { type: 'radio', name: 'lb-theme', value, checked: theme === value, onChange: () => choose(value) }),
          label)))),
    h('p', { id: 'lb-theme-help', className: 'lb-help', role: 'status' },
      sessionOnly ? '浏览器存储不可用，主题在当前页面有效。'
        : theme === 'dark' ? '心灵使用独立深蓝配色。' : '心灵随 DSH 的深浅色切换。'))
}

interface EcosystemMemoryShare { artifactId: string; revision: number }
interface EcosystemProjectShare { projectId: string; branchKey: string; allowEvidence?: boolean; allowHistory?: boolean; allowSubmission?: boolean }

interface ProjectSubmissionView {
  submissionId: string; projectId: string; branchKey: string; peerFingerprint: string; expectedRevision: number; submittedAt: number
  draftHash: string; draft: Record<'goal' | 'completed' | 'blocker' | 'nextStep' | 'decision', string>; riskFlags: string[]
}

interface ProviderRequirement {
  apiVersion: string
  kind: string
  optional?: boolean
  operations?: string[]
  allowedOperations?: string[]
}
interface ProviderSelection extends ProviderRequirement { providerId: string | null; instanceId?: string | null; revision?: number }
interface InvocationSummary {
  kind: string; operation: string; at: string; elapsedMs: number
  outcome: 'returned' | 'failed' | 'timeout' | 'cancelled'
}
interface EcosystemItem {
  skill?: { purpose: string; risk: string; evidence: string; sample: string; expected: string
    evidencePage?: { url: string; sha256: string }
    bundle?: { key: string; source: string; version: string; sha256: string } }
  readiness?: 'inactive' | 'unavailable' | 'degraded' | 'ready'
  id: string
  revision: number
  label: string
  component: string
  version: string
  status: string
  reason: string | null
  instanceId: string | null
  builtIn: boolean
  permissions: string[]
  capabilities: { apiVersion: string; kind: string; operations: string[]; dependencyOperations?: string[]; available: boolean }[]
  fields: unknown[]
  canWriteSettings: boolean
  peerFingerprint?: string | null
  requires?: ProviderRequirement[]
  diagnostics?: {
    cleanupPending?: number
    inFlight: number; outgoing: number; taskLimit: number; lastCall: InvocationSummary | null; lastFailure: InvocationSummary | null
    bindings: (ProviderSelection & { available: boolean })[]
  } | null
  memoryShares?: EcosystemMemoryShare[]
  projectShare?: EcosystemProjectShare | null
  personaAccess?: boolean
  personaHistory?: 'enabled' | 'failed' | 'disabled' | null
  personaVoice?: string | null
  personaRecognizer?: string | null
  personaStickers?: boolean
}

type EcosystemSettingValue = boolean | string | number | string[]
interface EcosystemSetting {
  key: string
  label: string
  value: EcosystemSettingValue
  persistence?: 'session' | 'unsaved' | 'matched' | 'different'
  type: 'boolean' | 'enum' | 'radio' | 'multi' | 'number' | 'slider' | 'time-range' | 'text' | 'secret-ref' | 'file-ref'
  application?: 'applied' | 'pending' | 'restart' | 'failed'
  group?: string
  help?: string
  readOnly?: boolean
  defaultValue?: EcosystemSettingValue
  maxLength?: number
  options?: { value: string; label: string; sha256?: string }[]
  min?: number
  max?: number
}

interface EcosystemSettingsView {
  id: string
  instanceId: string
  revision: number
  fields: EcosystemSetting[]
}

interface WebActivityIntention {
  pages: string[]
  expiresAt: number
  intentionId: string
  revision: number
  statement: string
  policy?: { id: string; preferredMode: 'immediate' | 'scheduled' | null; state: string } | null
}

type ActivityBudgetMetric = 'actions' | 'concurrency' | 'mediaMs' | 'videos' | 'audioGenerations' | 'modelCalls' |
  'modelTokens' | 'estimatedMicroCny' | 'proactiveMessages'

interface WebActivityStatus {
  budgetAvailableAt?: number | null
  unifiedBudget?: {
    limits: Record<ActivityBudgetMetric, number>
    used: Record<ActivityBudgetMetric, number> & { unknown: number; modelPriceUnknown: number }
  } | null
  used: number
  limit: number
  active: boolean
  foregroundBusy: boolean
  writesFrozen: boolean
  requestId?: string | null
  canResumeSchedule?: boolean
  scheduled?: { id: string; dueAt: number; state: string; reason: string | null; occurrence?: number; repeatCount?: number; durable?: boolean } | null
  intentions: WebActivityIntention[]
  recent: { status: 'dispatched' | 'succeeded' | 'unknown'; startedAt: number }[]
}

interface VoicePreviewView {
  key: string
  voices: { name: string; culture: string }[]
  wave?: string
  selected?: string
}

const ecosystemApi = '/api/psyche/ecosystem'
const ecosystemStatus: Record<string, string> = {
  discovered: '待授权', activating: '正在启用', active: '已启用',
  stopping: '正在停止', quarantined: '已隔离，等待清理', blocked: '不可用', incompatible: '协议版本不兼容',
}
const ecosystemReasons: Record<string, string> = {
  ECOSYSTEM_NOT_READY: '业务暂不可用',
  ECOSYSTEM_PERSONA_BUSY: '请等当前对话结束后再开启回看。',
  ECOSYSTEM_PET_HISTORY_UNAVAILABLE: '本机回看记录无法读取或更新，请核对当前人格及 Owner 身份。',
  ECOSYSTEM_INCOMPATIBLE: '请核对插件的协议版本',
  ECOSYSTEM_HOST_PERMISSION: '当前宿主配置未授予此项权限',
  ECOSYSTEM_PROVIDER_CONFLICT: '选择的提供方已变化，请重新选择并授权',
  ECOSYSTEM_INVALID_SELECTION: '请为每个所需协议核对提供方',
  ECOSYSTEM_AMBIGUOUS_PROVIDER: '存在多个可用依赖，请确认接入来源',
  ECOSYSTEM_DEPENDENCY_UNAVAILABLE: '所需协议当前不可用',
  ECOSYSTEM_ACTIVATION_FAILED: '插件启动失败',
  ECOSYSTEM_DRAIN_TIMEOUT: '仍在等待在途任务退出或释放资源',
  ECOSYSTEM_CLEANUP_FAILED: '上次退出未能释放资源',
  ECOSYSTEM_REFERENCE_EXPIRED: '可用引用已变更，请重新打开设置。',
  ECOSYSTEM_SETTING_NOT_APPLIED: '插件当前值与提交值不一致，请重新读取设置。',
  ECOSYSTEM_SETTING_MISMATCH: '插件读回值与提交值不一致，未保存。请重新读取。',
  ECOSYSTEM_SETTING_PERSIST_FAILED: '偏好写入失败，请重新读取插件当前值。',
  ECOSYSTEM_REVISION_CONFLICT: '状态已变化，请核对后再操作',
  ECOSYSTEM_ACTIVATION_EXPIRED: '此插件已退出或重新加载',
  ECOSYSTEM_IPC_INVALID_KEY: '请输入参与者的 Ed25519 公钥',
  ECOSYSTEM_IPC_SCOPE_REJECTED: '参与者标识或接入范围无效',
  ECOSYSTEM_IPC_LISTEN_FAILED: '本机配对通道启动失败',
  ECOSYSTEM_OWNER_KEY_REQUIRED: '请配置 DSH 启动环境中的生态管理公钥',
  ECOSYSTEM_OWNER_PROOF_REQUIRED: '请载入 Owner 私钥并重试',
  ECOSYSTEM_OWNER_PROOF_REJECTED: 'Owner 签名无法通过校验，请核对公钥和私钥',
  ECOSYSTEM_INVALID_SUBTITLES: '请检查字幕文件大小、格式和时间轴',
  ECOSYSTEM_MEMORY_UNAVAILABLE: '此记忆版本当前不可共享',
  ECOSYSTEM_PROJECT_UNAVAILABLE: '此会话及项目分支当前不可共享',
  ECOSYSTEM_ACTIVITY_INVALID: '请选择当前意愿并填写阅读目标',
  ECOSYSTEM_ACTIVITY_BACKUP_RESTORED: '已从备份恢复，请按需重新预约',
  ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED: '所选意愿或依据已变化，请重新读取',
  ECOSYSTEM_ACTIVITY_UNAVAILABLE: '当前网页读取能力不可用',
  ECOSYSTEM_ACTIVITY_POLICY_PREFERS_SCHEDULE: '当前规则优先预约读取。若本次需要立即读取，请明确确认。',
  ECOSYSTEM_ACTIVITY_POLICY_PREFERS_IMMEDIATE: '当前规则优先立即读取。若本次需要预约，请明确确认。',
  ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY: '前台会话正在处理消息，请稍后再执行',
  ECOSYSTEM_ACTIVITY_BUSY: '已有一项活动正在执行',
  ECOSYSTEM_ACTIVITY_CONCURRENCY: '共享并发名额已占用，预约正在等待',
  ECOSYSTEM_ACTIVITY_RESUME_UNAVAILABLE: '跨重启预约未启用，或原授权已失效',
  ECOSYSTEM_ACTIVITY_PROVIDER_WAIT: '等待内置网页能力就绪',
  ECOSYSTEM_ACTIVITY_SERIES_OVERRIDE: '周期预约需要适用的阅读规则。单次覆盖可用于一次预约。',
  ECOSYSTEM_ACTIVITY_DUPLICATE: '此意愿已经尝试读取该链接',
  ECOSYSTEM_ACTIVITY_NO_PROGRESS: '连续三次读到已知内容，且尚无可用的新证据',
  ECOSYSTEM_ACTIVITY_BUDGET: '过去 24 小时的网页活动次数已用完',
  ECOSYSTEM_UNIFIED_ACTIVITY_BUDGET: '共享活动额度或并发已达上限',
  ECOSYSTEM_ACTIVITY_UNKNOWN: '本次读取结果未知，系统不会重试',
  ECOSYSTEM_ACTIVITY_CANCELLED: '已在发出网页请求前停止',
  ECOSYSTEM_VOICE_UNAVAILABLE: '本机语音暂不可用，请核对系统音色及插件状态',
  ECOSYSTEM_VOICE_INVALID_REQUEST: '请选择有效音色并填写试听文字',
  ECOSYSTEM_VOICE_BUSY: '有一段语音正在合成',
  ECOSYSTEM_PET_UNAVAILABLE: '当前系统无法打开心灵桌面状态窗',
  ECOSYSTEM_PERSONA_UNAVAILABLE: '这个实例暂时无法连接人格对话',
  ECOSYSTEM_STICKER_UNAVAILABLE: '请在同一个 DSH 资料环境中启用 dsh-meme 表情图库',
}
const ecosystemPermissions: Record<string, string> = {
  'capability.public': '处理公开数据',
  'settings.write': '修改运行设置',
  'channel.qq': '接入 QQ 通道',
  'channel.preview': '供所有者查看通道状态与消息',
  'intake.review': '提供待确认的个人来源',
  'persona.dialogue': '发起独立人格对话',
  'persona.history': '另行授权最近五轮对话回看',
  'voice-synthesize.provide': '为已授权插件合成语音',
  'voice-synthesize.use': '提交本插件的文本进行语音合成',
  'voice-transcribe.provide': '为已授权插件转写录音',
  'voice-transcribe.use': '提交本插件的录音进行转写',
  'persona.playback': '朗读当前桌宠的回复',
  'persona.recording': '识别桌宠按键录音',
}

const webScheduleLabels: Record<string, string> = { scheduled: '已预约', waiting: '等待可用时段', running: '读取中',
  completed: '已完成', cancelled: '已取消', skipped: '已超过等待时限', unknown: '结果未知', failed: '未执行' }
const activeWebSchedule = (state?: string) => state === 'scheduled' || state === 'waiting' || state === 'running'

function ProjectSubmissionSection(): any {
  const [items, setItems]: [ProjectSubmissionView[] | null, (value: ProjectSubmissionView[] | null) => void] = React.useState(null)
  const [message, setMessage] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const alive = React.useRef(true)
  React.useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const run = (item?: ProjectSubmissionView, decision?: 'approve' | 'reject') => {
    if (busy) return
    setBusy(true)
    setMessage('')
    const command = item ? { action: 'decide-project-submission', submissionId: item.submissionId, draftHash: item.draftHash, decision } :
      { action: 'project-submissions' }
    void postLocalAdminJson(ecosystemApi, command).then(result => {
      if (!alive.current) return
      if (!item) setItems(result.submissions)
      else {
        setItems(items?.filter(row => row.submissionId !== item.submissionId) ?? [])
        setMessage(decision === 'approve' ? `已保存为版本 ${result.result.revision}。` : '已拒绝该草稿。')
      }
    }).catch((error: unknown) => {
      if (!alive.current) return
      if (!item) setItems(null)
      const code = error instanceof Error ? error.message : ''
      setMessage(code === 'ECOSYSTEM_PROJECT_SUBMISSION_CONFLICT' ? '分支或草稿状态有变化。请刷新并复核版本。' :
        code === 'ECOSYSTEM_PROJECT_SUBMISSION_UNAVAILABLE' ? '提交方的授权已失效，或项目暂不可用。' : '无法读取或处理检查点草稿。')
    }).finally(() => { if (alive.current) setBusy(false) })
  }
  const fields = [['goal', '目标'], ['completed', '已完成'], ['blocker', '阻塞'], ['nextStep', '下一步'], ['decision', '决策']] as const
  return h('details', { className: 'lb-details' }, h('summary', null, '检查点草稿审核'), h('div', { className: 'lb-stack' },
    uiButton('读取待审核草稿', () => run(), { disabled: busy }),
    message ? h('p', { className: 'lb-help', role: 'status' }, message) : null,
    items?.length === 0 ? h('p', { className: 'lb-help' }, '当前没有待审核草稿。') : null,
    ...(items ?? []).map(item => h('details', { className: 'lb-details', key: item.submissionId },
      h('summary', { style: { overflowWrap: 'anywhere' } },
        `${item.projectId} · ${item.branchKey || '通用进度'} · 基于 v${item.expectedRevision}`),
      h('div', { className: 'lb-stack', style: { overflowWrap: 'anywhere' } },
        h('span', { className: 'lb-help' }, `提交方 ${item.peerFingerprint.slice(0, 12)} · ${new Date(item.submittedAt).toLocaleString()}`),
        item.riskFlags.length ? h('p', { className: 'lb-help' }, '草稿含有可能影响模型行为的指令，请核对实际内容。') : null,
        ...fields.filter(([key]) => item.draft[key]).map(([key, label]) => uiRow(label, h('span', null, item.draft[key]))),
        h('div', { className: 'lb-action-group' },
          uiButton('批准为新版本', () => run(item, 'approve'), { disabled: busy }),
          uiButton('拒绝草稿', () => run(item, 'reject'), { disabled: busy })))))))
}

function ProviderPicker(props: {
  item: EcosystemItem; peers: EcosystemItem[]; busy: boolean; authorize: (providers: ProviderSelection[]) => void
}): any {
  const [selected, choose] = React.useState({} as Record<string, string>)
  const choices: ProviderSelection[] = []
  const needs = props.item.requires ?? []
  const fields = needs.map(req => {
    const key = req.apiVersion + '/' + req.kind
    const peers = props.peers.filter(row => row.id !== props.item.id && row.status === 'active' && row.instanceId &&
      row.capabilities.some(cap => {
        if (!cap.available || cap.kind !== req.kind || cap.apiVersion !== req.apiVersion) return false
        const operations = (cap.dependencyOperations ?? cap.operations).filter(operation =>
          !req.allowedOperations || req.allowedOperations.includes(operation))
        return operations.length > 0 && (!req.operations || req.operations.every(operation => operations.includes(operation)))
      }))
    const signature = (peer: EcosystemItem) => JSON.stringify([peer.id, peer.instanceId, peer.revision])
    const chosen = selected[key] ?? (peers.length === 1 ? signature(peers[0]!) : req.optional ? 'skip' : '')
    const match = peers.find(peer => signature(peer) === chosen)
    if (match) choices.push({ kind: req.kind, apiVersion: req.apiVersion, providerId: match.id,
      instanceId: match.instanceId, revision: match.revision })
    else if (req.optional && chosen === 'skip') choices.push({ kind: req.kind, apiVersion: req.apiVersion, providerId: null })
    return h('label', { key, className: 'lb-stack' }, req.kind + (req.optional ? '（可选）' : '') + ' · ' + req.apiVersion,
      req.operations ? h('span', { className: 'lb-help' }, '所需操作 ' + req.operations.join('、')) : null,
      h('select', { className: 'lb-select', disabled: props.busy, value: match || chosen === 'skip' ? chosen : '',
        onChange: (event: any) => choose({ ...selected, [key]: event.currentTarget.value }) },
        h('option', { value: '', disabled: true }, peers.length ? '请选择提供方' : '暂无可用提供方'),
        req.optional ? h('option', { value: 'skip' }, '不使用此依赖') : null,
        ...peers.map(peer => h('option', { key: peer.id, value: signature(peer) },
          [peer.label, peer.component, peer.version, peer.peerFingerprint?.slice(0, 16) || (peer.builtIn ? '内置' : '独立插件')].join(' · ')))))
  })
  return h('div', { className: 'lb-stack' }, ...fields,
    uiButton('授权并启用', () => props.authorize(choices), { disabled: props.busy || choices.length !== needs.length }))
}

interface SkillReviewView {
  bundleIntact?: boolean
  evidencePage?: { title: string; url: string; digest: string } | null
  eventId: number
  state: string
  declarationHash: string
  output?: string
  history: { version: string; at: number; kind: string; declarationHash: string; current: boolean }[]
}

const skillLabels: Record<string, string> = {
  candidate: '待试跑', testing: '试跑中', passed: '试跑通过，待批准', failed: '结果与样例不符',
  approved: '已批准', running: '执行中', returned: '已返回结果', revoked: '已撤回',
  expired: '需重新试跑', unknown: '结果未知，请核对后重新试跑',
}

const pastSkillEvents: Record<string, string> = {
  testing: '开始试跑', passed: '试跑通过', failed: '试跑未通过', approved: '批准执行',
  running: '开始执行', returned: '返回结果', revoked: '撤回授权', unknown: '结果未知',
}

interface ParticipantHistoryItem {
  sourceId: string
  digest: string
  component: string
  provider: string
  source: string
  version: string
  createdAt: number
  withdrawn: number
}

function ParticipantSourceHistory(): any {
  const [page, setPage] = React.useState(null as { items: ParticipantHistoryItem[]; next: number | null } | null)
  const [before, setBefore] = React.useState(undefined as number | undefined)
  const [confirm, setConfirm] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const latest = React.useRef(0)
  React.useEffect(() => () => { latest.current++ }, [])
  const read = async (cursor?: number, withdraw?: ParticipantHistoryItem) => {
    const request = ++latest.current
    setBusy(true)
    setConfirm('')
    setFailed(false)
    try {
      const result = await postLocalAdminJson(ecosystemApi, {
        ...(cursor ? { before: cursor } : {}),
        ...(withdraw ? { action: 'source-withdraw', sourceId: withdraw.sourceId, digest: withdraw.digest, confirm: true }
          : { action: 'source-history' }),
      })
      if (request === latest.current) {
        setBefore(cursor)
        setPage(result)
      }
    } catch {
      if (request === latest.current) {
        setPage(null)
        setFailed(true)
      }
    } finally {
      if (request === latest.current) setBusy(false)
    }
  }
  return h('div', { className: 'lb-stack' },
    h('div', { className: 'lb-action-group' },
      uiButton(page ? '刷新插件来源' : '已保存的插件来源', () => read(), { disabled: busy }),
      page ? uiButton('收起来源记录', () => { setPage(null); setConfirm('') }, { disabled: busy }) : null),
    failed ? h('div', { role: 'alert' }, '请重新读取来源记录，核对当前状态。') : null,
    page?.items.length === 0 ? h('div', { className: 'lb-help' }, '暂无插件来源') : null,
    ...(page?.items ?? []).map((row: ParticipantHistoryItem) => h('div', {
      key: row.sourceId, className: 'lb-stack', style: { overflowWrap: 'anywhere' },
    },
    h('div', null, `${row.component} · ${row.source} · 版本 ${row.version}`),
    h('div', { className: 'lb-help' }, `${new Date(row.createdAt).toLocaleString()} · ${row.sourceId} · 提供方 ${row.provider.slice(0, 12)}`),
    row.withdrawn ? h('div', { className: 'lb-help' }, '已撤回') :
      confirm === row.sourceId ? h('div', { className: 'lb-action-group' },
        '撤回后将停止使用此版本，原始记录仍保留。',
        uiButton('确认撤回', () => read(before, row), { disabled: busy }),
        uiButton('取消', () => setConfirm(''))) :
        h('div', null, uiButton('撤回来源', () => setConfirm(row.sourceId), { disabled: busy })))),
    page?.next ? h('div', null, uiButton('更早的来源', () => read(page.next), { disabled: busy })) : null)
}

interface ParticipantSourcePreview {
  source: string
  version: string
  digest: string
  text: string
  risks: string[]
}

function ParticipantSourcePanel({ item }: { item: EcosystemItem }): any {
  const [preview, setPreview] = React.useState(null as ParticipantSourcePreview | null)
  const [pending, setPending] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const active = React.useRef(null as AbortController | null)
  const clear = () => {
    active.current?.abort()
    setPreview(null)
    setNotice('')
    setPending(false)
  }
  React.useEffect(() => {
    const hide = () => { if (document.hidden) clear() }
    document.addEventListener('visibilitychange', hide)
    return () => {
      active.current?.abort()
      document.removeEventListener('visibilitychange', hide)
    }
  }, [])
  const run = async (action: 'source-preview' | 'source-import') => {
    clear()
    const request = new AbortController()
    active.current = request
    setPending(true)
    try {
      const { id, instanceId, revision } = item
      const response = await postLocalAdminJson(ecosystemApi, { action, id, instanceId, revision,
        ...(action === 'source-import' ? { digest: preview?.digest } : {}) }, request.signal)
      if (request.signal.aborted || document.hidden) return
      if (action === 'source-preview') setPreview(response.preview)
      else setNotice((response.imported ? '已保存个人来源 ' : '已存在的来源 ') + response.sourceId)
    } catch {
      if (!request.signal.aborted) setNotice('来源无法读取或版本已变更，请重新预览。')
    } finally {
      if (!request.signal.aborted) setPending(false)
    }
  }
  return h('div', { className: 'lb-stack', style: { overflowWrap: 'anywhere' } },
    h('div', { className: 'lb-action-group' },
      uiButton('预览插件来源', () => run('source-preview'), { disabled: pending }),
      pending || preview || notice ? uiButton('关闭预览', clear) : null),
    notice ? h('div', { role: 'status' }, notice) : null,
    preview ? h('div', { className: 'lb-stack' },
      h('div', { className: 'lb-help' }, `${item.component} · ${preview.source} · 版本 ${preview.version}`),
      preview.risks.length ? h('div', { role: 'alert' }, '包含疑似指令，请核对来源和正文。') : null,
      h('div', { style: { whiteSpace: 'pre-wrap', maxHeight: '18rem', overflowY: 'auto' } }, preview.text),
      uiButton('保存为个人私有来源', () => run('source-import'))) : null)
}

interface ChannelPreview {
  account: string
  generation: string
  online: boolean
  messages?: { id: string; sender: string; at: number; text: string }[]
}

function ChannelPreviewPanel({ item }: { item: EcosystemItem }): any {
  const [preview, setPreview] = React.useState(null as ChannelPreview | null)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState(false)
  const activeRead = React.useRef(null as AbortController | null)
  const clear = () => {
    activeRead.current?.abort()
    setPending(false)
    setPreview(null)
    setError(false)
  }
  React.useEffect(() => {
    const hide = () => { if (document.hidden) clear() }
    document.addEventListener('visibilitychange', hide)
    return () => {
      activeRead.current?.abort()
      document.removeEventListener('visibilitychange', hide)
    }
  }, [])
  const read = async (operation: 'status' | 'recent') => {
    activeRead.current?.abort()
    const request = new AbortController()
    activeRead.current = request
    setPending(true)
    setPreview(null)
    setError(false)
    try {
      const { id, instanceId, revision } = item
      const result = await postLocalAdminJson(ecosystemApi, {
        action: 'channel-preview', id, instanceId, revision, operation,
        ...(operation === 'recent' ? { account: preview?.account, generation: preview?.generation } : {}),
      }, request.signal)
      if (!request.signal.aborted && !document.hidden) setPreview(result.preview)
    } catch {
      if (!request.signal.aborted) setError(true)
    } finally {
      if (!request.signal.aborted) setPending(false)
    }
  }
  const recent = item.capabilities.some(cap => cap.available && cap.kind === 'Channel' && cap.operations.includes('recent'))
  return h('div', { className: 'lb-stack', style: { overflowWrap: 'anywhere' } },
    h('div', { className: 'lb-action-group' },
      uiButton('读取通道状态', () => read('status'), { disabled: pending }),
      recent && preview?.online ? uiButton('预览最近 5 条消息', () => read('recent')) : null,
      preview || pending ? uiButton('关闭预览', clear) : null),
    error ? h('div', { role: 'alert' }, '通道状态已变化或读取失败，请重新读取。') : null,
    preview ? h('div', { className: 'lb-help' },
      `${item.component} 提供 · 账号 ${preview.account} · ${preview.online ? '在线' : '离线'}`) : null,
    preview?.messages?.length === 0 ? h('p', null, '暂无消息') : null,
    ...(preview?.messages ?? []).map((message: NonNullable<ChannelPreview['messages']>[number]) =>
      h('div', { key: message.id },
        h('div', { className: 'lb-help' }, message.sender + ' · ' + new Date(message.at).toLocaleString()),
        h('div', { style: { whiteSpace: 'pre-wrap' } }, message.text))))
}

function SkillReviewPanel({ item }: { item: EcosystemItem }): any {
  const [review, setReview] = React.useState(null as SkillReviewView | null)
  const [input, setInput] = React.useState('')
  const [pending, setPending] = React.useState('')
  const [failed, setFailed] = React.useState(false)
  const sequence = React.useRef(0)
  const { id, instanceId, revision } = item
  const send = async (operation: string): Promise<void> => {
    const request = ++sequence.current
    const command = { action: 'skill', id, instanceId, revision }
    setPending(operation)
    setFailed(false)
    try {
      const observed = operation === 'revoke'
        ? (await postLocalAdminJson(ecosystemApi, { ...command, operation: 'status' })).review : review
      if (request !== sequence.current) return
      const response = await postLocalAdminJson(ecosystemApi, {
        ...command, operation,
        ...(observed ? { eventId: observed.eventId, declarationHash: observed.declarationHash } : {}),
        ...(operation === 'run' ? { input } : {}),
      })
      if (request !== sequence.current) return
      setReview(response.review)
      if (operation === 'revoke') setInput('')
    } catch {
      if (request === sequence.current) {
        setReview(null)
        setFailed(true)
      }
    } finally {
      if (request === sequence.current) setPending('')
    }
  }
  const available = item.status === 'active' && item.capabilities.some(c => c.kind === 'Skill' && c.available)
  React.useEffect(() => {
    if (available) void send('status')
    else { setReview(null); setInput(''); setPending('') }
    return () => { sequence.current++ }
  }, [available])
  const skill = item.skill!
  const state = review?.state ?? ''
  const verified = available && (!skill.evidencePage || !!review?.evidencePage) && (!skill.bundle || review?.bundleIntact === true)
  const active = state === 'approved' || state === 'returned'
  const canRevoke = active || ['passed', 'running', 'testing'].includes(state) || pending === 'test'
  return h('section', { className: 'lb-stack', style: { overflowWrap: 'anywhere' } },
    h('strong', null, '外部技能'),
    skill.bundle ? uiRow('绑定版本', skill.bundle.key + ' · ' + skill.bundle.version + ' · ' + skill.bundle.source,
      review?.bundleIntact === false ? '内容已变化或不可读，已停止使用。请重新登记并审核。' :
        (review?.bundleIntact ? '已核对 SHA-256 ' : '待核对 SHA-256 ') + skill.bundle.sha256) : null,
    uiRow('用途', skill.purpose), uiRow('风险', skill.risk), uiRow('提供方依据', skill.evidence),
    skill.evidencePage ? uiRow('来源文档', skill.evidencePage.url,
      review?.evidencePage ? '已核验本地版本 · ' + review.evidencePage.digest.slice(0, 12)
        : '待核验 · 请先导入此网页并核对正文 SHA-256 ' + skill.evidencePage.sha256) : null,
    uiRow('试跑样例', skill.sample + ' → ' + skill.expected),
    available ? h('div', { role: 'status', className: 'lb-help' },
      failed ? '操作未确认，请刷新审批记录。' : pending ? '正在处理…' :
        review?.bundleIntact === false ? '当前版本不可用' : skillLabels[state]) : null,
    active && verified ? h('label', { className: 'lb-stack' }, '交给此技能的文本',
      h('textarea', { className: 'lb-input', rows: 3, maxLength: 2000, value: input, disabled: !!pending,
        onChange: (event: any) => setInput(event.currentTarget.value) })) : null,
    available ? h('div', { className: 'lb-action-group' },
      ['candidate', 'failed', 'revoked', 'unknown', 'expired'].includes(state)
        ? uiButton('授权一次样例试跑', () => void send('test'), { disabled: !!pending || !verified }) : null,
      state === 'passed' ? uiButton('批准当前实例执行', () => void send('approve'), { disabled: !!pending || !verified }) : null,
      active ? uiButton('执行一次', () => void send('run'), { disabled: !!pending || !verified || !input.trim() }) : null,
      canRevoke ? uiButton('撤回技能授权', () => void send('revoke'), { disabled: pending === 'revoke' }) : null,
      uiButton('刷新记录', () => void send('status'), { disabled: !!pending })) : null,
    verified && !pending && review?.output !== undefined ? uiRow('本次结果', review.output || '空文本') : null,
    review?.history.length ? h('details', null, h('summary', null, '近期审批与执行记录'),
      ...review.history.map((row: SkillReviewView['history'][number], index: number) =>
        h('div', { key: index, className: 'lb-help' }, [new Date(row.at).toLocaleString(), row.version,
          row.declarationHash.slice(0, 12), row.current ? '当前 · ' + skillLabels[row.kind]
            : '历史 · ' + pastSkillEvents[row.kind]].join(' · ')))) : null)
}

function CapabilityDiagnostics(props: { item: EcosystemItem; peers: EcosystemItem[] }): any {
  const info = props.item.diagnostics
  const receipt = (value: InvocationSummary | null) => value ? [
    value.kind, value.operation,
    ({ returned: '已返回', failed: '失败', timeout: '超时', cancelled: '已取消' })[value.outcome],
    value.elapsedMs + ' ms', fmtTime(value.at),
  ].join(' · ') : '本次启用暂无记录'
  const offers = props.item.capabilities
  return h('details', { className: 'lb-details', 'data-dsh-part': 'capability-diagnostics' },
    h('summary', null, '能力与调用记录 · 可用 ' + offers.filter(cap => cap.available).length + '/' + offers.length),
    ...offers.map(cap => uiRow(cap.kind + ' · ' + cap.apiVersion,
      uiBadge(cap.available ? '可用' : '不可用', cap.available ? 'ok' : ''), cap.operations.join('、'))),
    info ? h(React.Fragment, null,
      ...info.bindings.map(binding => {
        const provider = props.peers.find(row => row.id === binding.providerId && row.instanceId === binding.instanceId)
        return uiRow('绑定 · ' + binding.kind, provider && binding.available ? provider.label : '已失效',
          provider ? provider.component + ' · ' + provider.version : binding.apiVersion)
      }),
      uiRow('在途任务', info.inFlight + ' / ' + info.taskLimit),
      uiRow('调用其他插件', info.outgoing + ' / ' + info.taskLimit),
      info.cleanupPending ? uiRow('待执行的清理操作', String(info.cleanupPending)) : null,
      uiRow('最近调用', info.lastCall ? fmtTime(info.lastCall.at) : '暂无', receipt(info.lastCall)),
      uiRow('最近失败', info.lastFailure ? fmtTime(info.lastFailure.at) : '暂无', receipt(info.lastFailure))) : null)
}

function ContributionSettings(props: {
  title: string; close: () => void
  view: EcosystemSettingsView; busy: boolean; writable: boolean
  save: (field: EcosystemSetting, value: EcosystemSettingValue) => void
}): any {
  const dialog = React.useRef(null as HTMLDialogElement | null)
  React.useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (typeof element.showModal === 'function') element.showModal()
    else element.setAttribute('open', '')
    return () => { if (element.open) element.close?.() }
  }, [])
  const [draft, edit] = React.useState(null as { key: string; value: EcosystemSettingValue } | null)
  const [matching, setMatching] = React.useState('')
  const [fileError, setFileError] = React.useState('')
  const grouped = new Map<string, EcosystemSetting[]>()
  for (const field of props.view.fields) {
    const group = field.group || '插件设置'
    const members = grouped.get(group) ?? []
    members.push(field)
    grouped.set(group, members)
  }
  const render = (field: EcosystemSetting) => {
    const editing = draft?.key === field.key
    const value = editing ? draft!.value : field.value
    const readOnly = !props.writable || field.readOnly
    const disabled = Boolean(props.busy || matching || readOnly || (draft && !editing))
    const change = (next: EcosystemSettingValue) =>
      edit(JSON.stringify(next) === JSON.stringify(field.value) ? null : { key: field.key, value: next })
    const common = { disabled, 'aria-label': field.label }
    const options = field.options ?? []
    let control: any
    let valid = true
    switch (field.type) {
      case 'boolean':
        control = h('input', { ...common, type: 'checkbox', checked: value === true,
          onChange: (event: any) => change(event.currentTarget.checked) })
        break
      case 'file-ref':
      case 'secret-ref': {
        const identify = async (input: HTMLInputElement) => {
          const file = input.files?.[0]
          input.value = ''
          if (!file) return
          setFileError('')
          if (file.size > 16 * 1024 * 1024) {
            setFileError('请选用 16 MB 以内的文件，或直接选择已登记的引用。')
            return
          }
          setMatching(field.key)
          try {
            const digest = await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer())
            const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
            const matches = options.filter(item => item.sha256 === hash)
            if (matches.length === 1) change(matches[0].value)
            else setFileError('未找到唯一匹配的文件，请检查本插件的已登记文件。')
          } catch {
            setFileError('无法读取此文件，请重新选择。')
          } finally { setMatching('') }
        }
        const picker = field.type === 'file-ref' && options.some(item => item.sha256) && !readOnly
        control = h('div', { className: 'lb-stack', style: { minWidth: 0 } },
          h('select', { ...common, className: 'lb-select', value, onChange: (event: any) => {
            setFileError('')
            change(event.currentTarget.value)
          } }, h('option', { value: '' }, '未选择'),
          ...options.map(option => h('option', { key: option.value, value: option.value }, option.label))),
          picker ? h('label', { className: 'lb-help' }, matching === field.key ? '匹配中…' : '在本机匹配已登记文件',
            h('input', { type: 'file', disabled, style: { width: '100%', minWidth: 0 },
              'aria-label': '匹配' + field.label, onChange: (event: any) => void identify(event.currentTarget) })) : null)
        break
      }
      case 'enum':
        control = h('select', { ...common, className: 'lb-select', value, onChange: (event: any) => change(event.currentTarget.value) },
          ...options.map(option => h('option', { key: option.value, value: option.value }, option.label)))
        break
      case 'multi':
      case 'radio':
        control = h('div', { className: 'lb-action-group', role: 'group', 'aria-label': field.label },
          ...options.map(option => h('label', { key: option.value }, h('input', {
            disabled, type: field.type === 'radio' ? 'radio' : 'checkbox',
            name: field.type === 'radio' ? props.view.instanceId + '/' + field.key : undefined,
            checked: Array.isArray(value) ? value.includes(option.value) : value === option.value,
            onChange: (event: any) => {
              if (!Array.isArray(value)) return change(option.value)
              const selected = new Set(value)
              if (event.currentTarget.checked) selected.add(option.value)
              else selected.delete(option.value)
              change(options.map(choice => choice.value).filter(v => selected.has(v)))
            },
          }), ' ', option.label)))
        break
      case 'time-range': {
        const times = String(value).split('-')
        valid = Boolean(times[0] && times[1] && times[0] !== times[1])
        control = h('div', { className: 'lb-action-group' }, ...['开始', '结束'].map((label, index) =>
          h('label', { key: label }, label, h('input', { disabled, type: 'time', className: 'lb-input',
            value: times[index], onChange: (event: any) => {
              const next = [...times]
              next[index] = event.currentTarget.value
              change(next.join('-'))
            } }))))
        break
      }
      case 'text':
        control = h('input', { ...common, className: 'lb-input', type: 'text', maxLength: field.maxLength,
          value, onChange: (event: any) => change(event.currentTarget.value) })
        break
      case 'slider':
      case 'number':
        valid = typeof value === 'number' && Number.isSafeInteger(value) && value >= field.min! && value <= field.max!
        control = h(React.Fragment, null, h('input', { ...common, className: 'lb-input', value,
          type: field.type === 'slider' ? 'range' : 'number', min: field.min, max: field.max, step: 1,
          onChange: (event: any) => change(event.currentTarget.value === '' ? '' : Number(event.currentTarget.value)) }),
        field.type === 'slider' ? h('output', null, String(value)) : null)
        break
    }
    const application = field.application && {
      pending: '已保存，等待应用', restart: '需要重启插件', failed: '应用失败', applied: '已生效',
    }[field.application]
    const state = !valid ? '请检查范围' : editing ? props.busy ? '正在应用' : '已修改' :
      field.persistence === 'matched' ? '已保存，当前值一致' : field.persistence === 'different' ? '当前值与保存值不同' :
        field.persistence === 'unsaved' ? '尚无已保存的偏好' : '插件当前值'
    return h('div', { key: field.key, className: 'lb-stack' },
      uiRow(field.label, control, [field.help, readOnly ? '只读' : '', state, editing ? '' : application].filter(Boolean).join(' · ')),
      !readOnly && (editing || field.defaultValue !== undefined) ? h('div', { className: 'lb-action-group' },
        field.defaultValue !== undefined ? uiButton('恢复默认值', () => change(field.defaultValue!),
          { disabled: disabled || JSON.stringify(value) === JSON.stringify(field.defaultValue) }) : null,
        editing ? uiButton('保存', () => props.save(field, value), { disabled: disabled || !valid }) : null,
        editing ? uiButton('取消', () => edit(null), { disabled: props.busy }) : null) : null)
  }
  return h('dialog', { ref: dialog, className: 'lb-contribution', 'aria-label': props.title + '设置',
    'data-dsh-part': 'contribution-settings', onCancel: (event: any) => {
      event.preventDefault()
      if (!props.busy) props.close()
    } },
    h('div', { className: 'lb-section-head' }, h('h2', null, props.title),
      uiButton('关闭设置', props.close, { disabled: props.busy })),
    h('p', { className: 'lb-help' }, '每次编辑一个字段。保存后会重新读取插件的实际值。'),
    fileError ? h('p', { role: 'alert' }, fileError) : null,
    ...Array.from(grouped, ([group, fields]) => h('section', { key: group, className: 'lb-stack' },
      h('h3', null, group), ...fields.map(render))))
}

function EcosystemSection(): any {
  const [items, setItems] = React.useState(null as EcosystemItem[] | null)
  const [selected, setSelected] = React.useState(null as string | null)
  const [settings, setSettings] = React.useState(null as EcosystemSettingsView | null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [pairing, setPairing] = React.useState('')
  const ownerKey = psycheOwnerKey
  const [shareViews, setShareViews] = React.useState(null as Record<string,
    Pick<EcosystemItem, 'memoryShares' | 'projectShare' | 'personaAccess' | 'personaHistory' | 'personaVoice' | 'personaRecognizer' | 'personaStickers'>> | null)
  const [activity, setActivity] = React.useState(null as WebActivityStatus | null)
  const [activityIntention, setActivityIntention] = React.useState('')
  const [activityRunId, setActivityRunId] = React.useState(null as string | null)
  const [cancellingActivity, setCancellingActivity] = React.useState(false)
  const [voiceView, setVoiceView] = React.useState(null as VoicePreviewView | null)
  const alive = React.useRef(true)
  const latest = React.useRef(0)
  const actionPending = React.useRef(false)
  const polling = React.useRef(false)
  const updateParticipants = (items: EcosystemItem[]) => {
    setItems(items)
    setShareViews(ownerKey ? Object.fromEntries(items.map(entry => [
      `${entry.id}/${entry.instanceId ?? ''}`, { memoryShares: entry.memoryShares, projectShare: entry.projectShare,
        personaAccess: entry.personaAccess, personaHistory: entry.personaHistory, personaVoice: entry.personaVoice, personaRecognizer: entry.personaRecognizer,
        personaStickers: entry.personaStickers },
    ])) : null)
  }
  const refresh = (): void => {
    if (polling.current || actionPending.current) return
    polling.current = true
    const request = ++latest.current
    void postLocalAdminJson(ecosystemApi, { action: ownerKey ? 'owner-list' : 'list' }).then((result) => {
      if (alive.current && request === latest.current) updateParticipants(result.participants)
    }).catch(() => {
      if (alive.current && request === latest.current) setItems(null)
    }).finally(() => { polling.current = false })
  }
  React.useEffect(() => {
    alive.current = true
    refresh()
    const timer = browser.setInterval(refresh, 2500)
    return () => {
      alive.current = false
      latest.current++
      browser.clearInterval(timer)
    }
  }, [ownerKey])

  const signedPost = async (command: Record<string, unknown>): Promise<any> => {
    if (!ownerKey) throw new Error('ECOSYSTEM_OWNER_PROOF_REQUIRED')
    return postLocalAdminJson(ecosystemApi, command)
  }

  React.useEffect(() => {
    if (!ownerKey || !activeWebSchedule(activity?.scheduled?.state)) return
    let current = true
    let reading = false
    const timer = browser.setInterval(() => {
      if (actionPending.current || reading) return
      reading = true
      const request = latest.current
      void signedPost(ownerActivityCommand('status', null)).then(result => {
        if (current && request === latest.current) setActivity(result.activity)
      }).catch(() => { if (current && request === latest.current) setActivity(null) })
        .finally(() => { reading = false })
    }, 2000)
    return () => { current = false; browser.clearInterval(timer) }
  }, [ownerKey, activity?.scheduled?.id, activity?.scheduled?.state])

  const pair = (component: string, publicKey: string): void => {
    if (actionPending.current) return
    const request = ++latest.current
    actionPending.current = true
    setBusy(true)
    setError('')
    setPairing('')
    void signedPost({ action: 'pair-peer', component, publicKey }).then((result) => {
      if (alive.current && request === latest.current) setPairing(JSON.stringify(result.pairing))
    }).catch((cause: unknown) => {
      const code = cause instanceof Error ? /ECOSYSTEM_[A-Z_]+/.exec(cause.message)?.[0] : undefined
      if (alive.current && request === latest.current) setError((code && ecosystemReasons[code]) || '配对未创建')
    }).finally(() => {
      if (request !== latest.current) return
      actionPending.current = false
      if (alive.current) setBusy(false)
    })
  }

  const run = (action: string, item: EcosystemItem, field?: EcosystemSetting, value?: EcosystemSettingValue,
    input?: { url: string; subtitles: string } | { artifactId: string; artifactRevision: number | null } |
      { sessionRef: string | null; branchKey: string; allowEvidence?: boolean; allowHistory?: boolean; allowSubmission?: boolean } |
      { url: string; goal: string; intentionId: string; intentionRevision: number; requestId: string; delayMinutes?: number;
        repeatCount?: number; repeatHours?: number; persistAfterRestart?: boolean; overridePolicyId?: string } |
      { text: string; voice: string } | { enabled: boolean } | { scheduleId: string } | { providers: ProviderSelection[] }): void => {
    if (actionPending.current && action !== 'revoke') return
    const request = ++latest.current
    actionPending.current = true
    setBusy(true)
    setError('')
    setNotice('')
    if (action === 'voice-preview' && voiceView?.key === `${item.id}/${item.instanceId ?? ''}`) {
      setVoiceView({ key: voiceView.key, voices: voiceView.voices })
    }
    if (action === 'settings') {
      setSelected(item.id)
      setSettings(null)
    }
    if (action === 'run-web-activity' && input && 'requestId' in input) setActivityRunId(input.requestId)
    void (async () => {
      let command: Record<string, unknown> = {
        action, id: item.id, instanceId: item.instanceId,
        revision: action === 'write-setting' ? settings?.revision : item.revision,
        ...(field ? { key: field.key, value } : {}),
        ...(action === 'import-page' ? { url: value } : {}),
        ...(input ?? {}),
      }
      if (action === 'activity-status') command = ownerActivityCommand('status', null)
      else if (action === 'cancel-web-schedule' && input && 'scheduleId' in input) {
        command = ownerActivityCommand('cancel', { target: 'schedule', id: input.scheduleId })
      } else if ((action === 'run-web-activity' || action === 'schedule-web-activity') && input && 'requestId' in input) {
        const { requestId, delayMinutes, repeatCount, repeatHours, persistAfterRestart, ...task } = input
        const selected = { id: item.id, instanceId: item.instanceId, revision: item.revision, ...task }
        command = action === 'run-web-activity' ? ownerActivityCommand('execute', { ...selected, requestId })
          : ownerActivityCommand('schedule', { ...selected, delayMinutes, repeatCount, repeatHours, persistAfterRestart })
      }
      const result = await signedPost(command)
      if (!alive.current || request !== latest.current) return
      if (Array.isArray(result.participants)) updateParticipants(result.participants)
      if (action === 'settings') setSettings(result)
      if (action === 'activity-status') setActivity(result.activity)
      if (action === 'schedule-web-activity' || action === 'cancel-web-schedule') {
        setActivity((previous: WebActivityStatus | null) => previous ? { ...previous, scheduled: result.scheduled } : null)
      }
      if (action === 'run-web-activity') {
        setNotice(result.imported ? '活动完成，已保存网页来源。' : '活动完成，已关联现有网页来源。')
        setActivity(null)
      }
      const voiceKey = `${item.id}/${item.instanceId ?? ''}`
      if (action === 'voice-list') setVoiceView({ key: voiceKey, voices: result.voices })
      if (action === 'voice-preview' && voiceView?.key === voiceKey) setVoiceView({ ...voiceView, wave: result.wave, selected: result.voice.name })
      if (action === 'import-page') setNotice(result.imported ? '已导入网页来源。' : '此网页版本已导入。')
      if (action === 'import-subtitles') setNotice(result.imported
        ? `已导入 ${result.cueCount} 条字幕。` : '此字幕版本已导入。')
      if (action === 'write-setting') {
        const readback = await signedPost({ action: 'settings', id: item.id, instanceId: item.instanceId })
        if (alive.current && request === latest.current) {
          const applied = readback.fields.find((row: EcosystemSetting) => row.key === field?.key)
          if (!applied || JSON.stringify(applied.value) !== JSON.stringify(value)) throw new Error('ECOSYSTEM_SETTING_NOT_APPLIED')
          setSettings(readback)
        }
      }
    })().catch((cause: unknown) => {
      if (!alive.current || request !== latest.current) return
      if (action === 'write-setting') setSettings(null)
      if (action === 'activity-status' || action === 'run-web-activity') setActivity(null)
      const code = cause instanceof Error ? /ECOSYSTEM_[A-Z_]+/.exec(cause.message)?.[0] : undefined
      setError((code && ecosystemReasons[code]) || '能力操作未完成')
    }).finally(() => {
      if (request !== latest.current) return
      actionPending.current = false
      if (alive.current) {
        if (action === 'run-web-activity') setActivityRunId(null)
        setBusy(false)
        refresh()
      }
    })
  }
  const cancelActivity = (requestId: string): void => {
    if (cancellingActivity) return
    setCancellingActivity(true)
    void signedPost(ownerActivityCommand('cancel', { target: 'execution', id: requestId })).then(result => {
      if (!alive.current) return
      setNotice(result.cancelled ? '已发出停止请求。' : '活动尚未启动或已经结束。')
      if (!activityRunId) setActivity(null)
    }).catch(() => { if (alive.current) setError('停止请求失败，请刷新活动状态。') })
      .finally(() => { if (alive.current) setCancellingActivity(false) })
  }
  const profileProvider = items?.find((item: EcosystemItem) => item.status === 'active' && item.component === 'roxla.psyche-voice' &&
    !item.peerFingerprint && item.instanceId && item.capabilities.some(capability =>
      capability.available && capability.kind === 'Media' && capability.operations.includes('voice-clone-status')))
  const videoRecognizer = items?.find((item: EcosystemItem) => item.status === 'active' && item.component === 'roxla.psyche-voice' &&
    !item.peerFingerprint && item.instanceId && item.capabilities.some(capability =>
      capability.available && capability.kind === 'Media' && capability.operations.includes('voice-recognizers') &&
      capability.operations.includes('transcribe-preview')))
  return uiSection('能力插件', h('div', { className: 'lb-stack' },
    error ? h('div', { className: 'lb-alert', role: 'alert' }, error) : null,
    notice ? h('p', { className: 'lb-help', role: 'status' }, notice) : null,
    h('details', { className: 'lb-stack' }, h('summary', null, '配对本机进程'),
      h('form', { className: 'lb-stack', onSubmit: (event: any) => {
        event.preventDefault()
        const fields = event.currentTarget.elements
        pair(fields.namedItem('peer-component').value.trim(), fields.namedItem('peer-key').value.trim())
      } },
      h('label', { className: 'lb-stack' }, '参与者标识', h('input', {
        className: 'lb-input', name: 'peer-component', autoComplete: 'off', spellCheck: false, required: true, maxLength: 120,
      })),
      h('label', { className: 'lb-stack' }, 'Ed25519 公钥', h('input', {
        className: 'lb-input', name: 'peer-key', autoComplete: 'off', spellCheck: false, required: true, maxLength: 59,
      })),
      h('div', { className: 'lb-action-group' }, h('button', { type: 'submit', className: 'lb-button', disabled: busy }, '生成配对凭据'))),
      pairing ? h('label', { className: 'lb-stack' }, '一次性配对凭据（3 分钟有效）', h('textarea', {
        className: 'lb-input', readOnly: true, rows: 4, value: pairing,
        onFocus: (event: any) => event.currentTarget.select(),
      })) : null),
    ownerKey ? h(ProjectSubmissionSection) : null,
    ownerKey ? h(WebLearningSection, { key: ownerRevision }) : null,
    ownerKey ? h(ParticipantSourceHistory, { key: 'source-history-' + ownerRevision }) : null,
    ownerKey ? h(VoiceProfileSection, {
      key: [ownerRevision, profileProvider?.id, profileProvider?.instanceId, profileProvider?.revision].join('/'),
      id: profileProvider?.id ?? '', instanceId: profileProvider?.instanceId ?? '', voiceRevision: profileProvider?.revision }) : null,
    ownerKey ? h(LocalVideoSection, { voice: videoRecognizer?.instanceId ? {
      id: videoRecognizer.id, instanceId: videoRecognizer.instanceId, voiceRevision: videoRecognizer.revision,
    } : null }) : null,
    items === null ? h('p', { className: 'lb-help', role: 'status' }, '能力插件状态暂不可用。') : null,
    items?.length === 0 ? h('p', { className: 'lb-help' }, '暂无已发现的能力插件。') : null,
    ...((items ?? []).map((item: EcosystemItem) => {
      const open = selected === item.id && settings?.id === item.id && settings.instanceId === item.instanceId &&
        settings.revision === item.revision && item.status === 'active' && item.fields.length > 0
      const message = item.reason && ecosystemReasons[item.reason]
      const readiness = item.readiness && { inactive: '', unavailable: '暂无可用能力', degraded: '部分能力可用', ready: '已就绪' }[item.readiness]
      const permissions = item.permissions.map(permission => ecosystemPermissions[permission] ?? permission).join('、')
      const pageReader = item.status === 'active' && item.permissions.includes('capability.public') &&
        item.capabilities.some(capability => capability.apiVersion === 'intake.psyche/v1alpha1' &&
          capability.kind === 'Intake' && capability.available && capability.operations.includes('read-public-page'))
      const manualActivity = pageReader && item.builtIn && item.component === 'roxla.psyche-web' && ownerKey
      const activityChoice: WebActivityIntention | undefined = activity?.intentions.find((entry: WebActivityIntention) =>
        entry.intentionId === activityIntention) ?? activity?.intentions[0]
      const readingPolicy = activityChoice?.policy?.state === 'active' ? activityChoice.policy : null
      const voiceProvider = ownerKey && item.status === 'active' && item.component === 'roxla.psyche-voice' &&
        item.capabilities.some(capability => capability.kind === 'Media' && capability.available && capability.operations.includes('voice-list'))
      const recognitionProvider = voiceProvider && !item.peerFingerprint && item.instanceId &&
        item.capabilities.some(capability => capability.kind === 'Media' && capability.available && capability.operations.includes('transcribe-preview'))
      const voiceCloneProvider = voiceProvider && !item.peerFingerprint && item.instanceId &&
        item.capabilities.some(capability => capability.kind === 'Media' && capability.available && capability.operations.includes('voice-clone-status'))
      const voices = voiceView?.key === `${item.id}/${item.instanceId ?? ''}` ? voiceView as VoicePreviewView : null
      const subtitles = item.status === 'active' && item.builtIn && item.component === 'roxla.psyche-web' &&
        item.capabilities.some(capability => capability.available && capability.kind === 'Media' && capability.operations.includes('normalize-subtitles'))
      const canShareMemory = item.status === 'active' && item.requires?.some(requirement =>
        requirement.apiVersion === 'memory.psyche/v1alpha1' && requirement.kind === 'Memory')
      const shares = shareViews?.[`${item.id}/${item.instanceId ?? ''}`]
      const petDialogue = ownerKey && item.status === 'active' && item.component === 'roxla.psyche-pet' &&
        !item.peerFingerprint && item.permissions.includes('persona.dialogue')
      return h('div', { key: item.id, className: 'lb-stack', 'data-lb-component': item.component },
        uiRow(item.label, h(React.Fragment, null,
          uiBadge(readiness || ecosystemStatus[item.status] || '状态未知', item.readiness === 'ready' ? 'ok' : ''),
          h('div', { className: 'lb-help' },
            [item.component, item.version, item.peerFingerprint ? '本机进程' : item.builtIn ? '内置' : '独立插件'].join(' · '))),
        message || permissions || undefined),
        item.peerFingerprint ? h('div', { className: 'lb-help', style: { overflowWrap: 'anywhere' } }, '公钥指纹 ', item.peerFingerprint) : null,
        h(CapabilityDiagnostics, { item, peers: items }),
        ownerKey && item.status === 'active' && item.permissions.includes('intake.review') &&
          item.capabilities.some(cap => cap.available && cap.kind === 'Intake')
          ? h(ParticipantSourcePanel, { item, key: [ownerRevision, item.instanceId, item.revision].join('/') }) : null,
        ownerKey && item.status === 'active' && item.permissions.includes('channel.preview') &&
          item.capabilities.some(cap => cap.available && cap.kind === 'Channel')
          ? h(ChannelPreviewPanel, { item, key: [ownerRevision, item.instanceId, item.revision].join('/') }) : null,
        ownerKey && item.skill ? h(SkillReviewPanel, { item, key: [ownerRevision, item.instanceId, item.revision].join('/') }) : null,
        item.requires?.length ? h('div', { className: 'lb-help' },
          '依赖 ', item.requires.map(requirement => `${requirement.kind} (${requirement.apiVersion})`).join('、')) : null,
        h('div', { className: 'lb-action-group' },
          item.status === 'discovered' || (item.status === 'blocked' && item.reason === 'ECOSYSTEM_ACTIVATION_FAILED')
            ? h(ProviderPicker, { key: item.id + '/' + item.revision, item, peers: items, busy,
              authorize: (providers: ProviderSelection[]) => run('authorize', item, undefined, undefined, { providers }) }) : null,
          item.status === 'active' || item.status === 'activating'
            ? uiButton('撤销授权', () => run('revoke', item)) : null,
          item.status === 'quarantined' ? uiButton('重试清理', () => run('retry-cleanup', item)) : null,
          item.peerFingerprint ? uiButton('断开并注销', () => run('disconnect-peer', item), { disabled: busy }) : null,
          petDialogue ? uiButton(shares?.personaAccess ? '收回桌宠对话与状态权限' : '允许桌宠对话与状态',
            () => run('set-persona-access', item, undefined, undefined, { enabled: !shares?.personaAccess }), { disabled: busy }) : null,
          petDialogue && shares?.personaAccess && item.permissions.includes('persona.history')
            ? uiButton(shares.personaHistory === 'disabled' ? '允许回看并加密保存最近五轮' : '关闭回看并清除本机记录',
              () => run('set-persona-history', item, undefined, undefined, { enabled: shares.personaHistory === 'disabled' }), { disabled: busy }) : null,
          petDialogue && shares?.personaAccess && item.permissions.includes('persona.playback') ? uiButton(shares.personaVoice ? '收回桌宠朗读权限' : '允许桌宠朗读',
            () => run('set-persona-playback', item, undefined, undefined, { enabled: !shares.personaVoice }), { disabled: busy }) : null,
          petDialogue && shares?.personaAccess && item.permissions.includes('persona.recording') ? uiButton(shares.personaRecognizer ? '收回桌宠录音权限' : '允许桌宠录音',
            () => run('set-persona-recording', item, undefined, undefined, { enabled: !shares.personaRecognizer }), { disabled: busy }) : null,
          petDialogue && shares?.personaAccess && item.permissions.includes('persona.stickers') ? uiButton(shares.personaStickers ? '收回桌宠表情预览权限' : '允许桌宠预览表情',
            () => run('set-persona-stickers', item, undefined, undefined, { enabled: !shares.personaStickers }), { disabled: busy }) : null,
          item.status === 'active' && item.fields.length > 0
            ? uiButton(open ? '收起设置' : '打开设置', () => {
              if (open) setSelected(null)
              else run('settings', item)
            }, { disabled: busy }) : null),
        petDialogue && shares?.personaAccess && item.permissions.includes('persona.history')
          ? h('p', { className: 'lb-help' }, shares.personaHistory === 'failed' ? '本机记录写入失败，请检查存储空间和权限。'
            : '开启后可在本机回看五轮已完成的桌宠对话。重启或重新授权后需再次开启。') : null,
        petDialogue && shares?.personaVoice ? h('p', { className: 'lb-help' }, `桌宠朗读音色 ${shares.personaVoice}`) : null,
        petDialogue && shares?.personaRecognizer ? h('p', { className: 'lb-help' }, `桌宠语音识别 ${shares.personaRecognizer}`) : null,
        pageReader ? h('form', { className: 'lb-action-group', onSubmit: (event: any) => {
          event.preventDefault()
          const url = event.currentTarget.elements.namedItem('page-url')?.value
          if (typeof url === 'string' && url.trim()) run('import-page', item, undefined, url.trim())
        } }, h('input', { className: 'lb-input', name: 'page-url', type: 'url', required: true, disabled: busy,
          'aria-label': '公开网页链接', placeholder: 'https://…' }),
        h('button', { type: 'submit', className: 'lb-button', disabled: busy }, '读取并导入')) : null,
        voiceProvider ? h('details', null, h('summary', null, '本机语音试听'),
          h('div', { className: 'lb-stack' },
            h('div', { className: 'lb-action-group' }, uiButton('读取系统音色', () => run('voice-list', item), { disabled: busy })),
            voices?.voices.length ? h('form', { className: 'lb-stack', onSubmit: (event: any) => {
              event.preventDefault()
              const values = new FormData(event.currentTarget)
              run('voice-preview', item, undefined, undefined, { text: String(values.get('text') ?? ''), voice: String(values.get('voice') ?? '') })
            } }, h('label', { className: 'lb-stack' }, '系统音色', h('select', { className: 'lb-select', name: 'voice', required: true, disabled: busy },
              ...voices.voices.map(option => h('option', { key: option.name, value: option.name }, `${option.name} · ${option.culture}`)))),
            h('label', { className: 'lb-stack' }, '试听文字', h('textarea', { className: 'lb-input', name: 'text', required: true,
              rows: 2, maxLength: 320, defaultValue: '你好，这是心灵的本机语音试听。', disabled: busy })),
            h('div', { className: 'lb-action-group' }, h('button', { type: 'submit', className: 'lb-button', disabled: busy }, '生成试听'))) : null,
            voices?.wave ? h('audio', { src: `data:audio/wav;base64,${voices.wave}`, controls: true, preload: 'none',
              style: { width: '100%' }, 'aria-label': voices.selected ?? '语音试听' }) : null)) : null,
        recognitionProvider ? h(VoiceFilePreviewSection, { key: `${ownerRevision}/${item.id}/${item.instanceId}/${item.revision}/recognition`,
          id: item.id, instanceId: item.instanceId, voiceRevision: item.revision, mode: 'transcribe' }) : null,
        voiceCloneProvider ? h(VoiceFilePreviewSection, { key: `${ownerRevision}/${item.id}/${item.instanceId}/${item.revision}/clone`,
          id: item.id, instanceId: item.instanceId, voiceRevision: item.revision, mode: 'clone',
          canInspect: item.capabilities.some(capability => capability.kind === 'Media' && capability.available &&
            capability.operations.includes('voice-model-state') && capability.operations.includes('voice-model-release')),
          canPreload: item.capabilities.some(capability => capability.kind === 'Media' && capability.available &&
            capability.operations.includes('voice-model-preload')) }) : null,
        manualActivity ? h('details', null, h('summary', null, '网页活动'),
          h('div', { className: 'lb-stack' },
            h('div', { className: 'lb-action-group' }, uiButton('读取意愿与用量', () => run('activity-status', item), { disabled: busy }),
              (activityRunId ?? activity?.requestId) ? uiButton('停止本次读取', () => cancelActivity((activityRunId ?? activity?.requestId)!),
                { disabled: cancellingActivity }) : null),
            activity ? h('div', { className: 'lb-help', role: 'status' },
              activity.limit === 0 ? '手动网页活动已停用' : `过去 24 小时 ${activity.used} / ${activity.limit} 次`,
              activity.active ? ' · 有活动在执行' : activity.foregroundBusy ? ' · 前台会话忙' : '',
              activity.recent[0]?.status === 'unknown' ? ' · 上次结果未知' : '') : null,
            activity?.unifiedBudget ? h('details', { className: 'lb-details' },
              h('summary', null, '跨能力共享预算'),
              h('dl', { className: 'lb-stack' }, ...([
                ['活动次数', 'actions'], ['同时执行', 'concurrency'], ['媒体处理（秒）', 'mediaMs'],
                ['视频', 'videos'], ['音频生成', 'audioGenerations'], ['模型请求', 'modelCalls'],
                ['模型 Token', 'modelTokens'], ['主动消息', 'proactiveMessages'], ['已估费用（元）', 'estimatedMicroCny'],
              ] as const).map(([label, key]) => {
                const { used, limits } = activity.unifiedBudget!
                if (key === 'estimatedMicroCny') {
                  const priced = used[key] / 1_000_000
                  const limit = limits[key] / 1_000_000
                  const partial = used.modelPriceUnknown ? `，另有 ${used.modelPriceUnknown} 项费用未知` : ''
                  const estimate = !priced && partial ? '费用未知' : `${priced.toFixed(4)} / ${limit}${partial}`
                  return uiRow(label, estimate)
                }
                const scale = key === 'mediaMs' ? 1_000 : 1
                return uiRow(label, `${Math.ceil(used[key] / scale)} / ${limits[key] / scale}`)
              })),
              activity.unifiedBudget.used.unknown ? h('p', { className: 'lb-help' },
                `${activity.unifiedBudget.used.unknown} 项结果未知，已保留额度。`) : null) : null,
            activity?.budgetAvailableAt ? uiRow('下一个网页名额预计释放时间',
              fmtTime(new Date(activity.budgetAvailableAt).toISOString())) : null,
            activity?.scheduled ? uiRow('预约读取', h('div', { className: 'lb-action-group' },
              uiBadge(activity.scheduled.reason === 'ECOSYSTEM_ACTIVITY_NO_PROGRESS' ? '已跳过重复读取' :
                webScheduleLabels[activity.scheduled.state] ?? '状态待核对'),
              activeWebSchedule(activity.scheduled.state) ? uiButton('取消预约', () => run('cancel-web-schedule', item,
                undefined, undefined, { scheduleId: activity.scheduled.id }), { disabled: busy }) : null),
              fmtTime(new Date(activity.scheduled.dueAt).toISOString()) +
                (activity.scheduled.durable && activeWebSchedule(activity.scheduled.state) ? ' · 重启后继续' : '') +
                (activity.scheduled.repeatCount ? ` · 第 ${activity.scheduled.occurrence} / ${activity.scheduled.repeatCount} 次` : '') +
                (activity.scheduled.reason && ecosystemReasons[activity.scheduled.reason] ? ' · ' + ecosystemReasons[activity.scheduled.reason] : '')) : null,
            activity?.intentions.length === 0 ? h('p', { className: 'lb-help' }, '暂无具有有效依据的个人意愿。') : null,
            activity?.recent.length ? h('details', { className: 'lb-details' }, h('summary', null, '最近活动记录'),
              h('ul', { className: 'lb-help' }, ...activity.recent.map((entry: WebActivityStatus['recent'][number], index: number) =>
                h('li', { key: `${entry.startedAt}-${index}` }, fmtTime(new Date(entry.startedAt).toISOString()), ' · ',
                  entry.status === 'succeeded' ? '已读取' : entry.status === 'dispatched' ? '执行中' : '结果未知')))) : null,
            activity?.intentions.length ? h('form', { className: 'lb-stack', key: `${activityChoice?.intentionId}/${activityChoice?.revision}`, onSubmit: (event: any) => {
              event.preventDefault()
              const fields = new FormData(event.currentTarget)
              const choice = activity.intentions.find((entry: WebActivityIntention) => entry.intentionId === fields.get('intention'))
              const goal = String(fields.get('goal') ?? '').trim()
              const url = String(fields.get('url') ?? '').trim()
              const schedule = event.nativeEvent?.submitter?.value === 'schedule'
              if (choice && goal && url) run(schedule ? 'schedule-web-activity' : 'run-web-activity', item, undefined, undefined, {
                url, goal, intentionId: choice.intentionId, intentionRevision: choice.revision, requestId: globalThis.crypto.randomUUID(),
                ...(schedule ? { delayMinutes: Number(fields.get('delay')), repeatCount: Number(fields.get('repeat-count') ?? 1),
                  repeatHours: Number(fields.get('repeat-hours') ?? 1),
                  ...(fields.get('resume-schedule') ? { persistAfterRestart: true } : {}) } : {}),
                ...(fields.get('override-policy') && choice.policy?.state === 'active' ? { overridePolicyId: choice.policy.id } : {}),
              })
            } }, h('label', { className: 'lb-stack' }, '当前意愿', h('select', { className: 'lb-select', name: 'intention', required: true, disabled: busy,
              value: activityChoice?.intentionId, onChange: (event: any) => setActivityIntention(event.currentTarget.value) },
              ...activity.intentions.map((entry: WebActivityIntention) => h('option', { key: entry.intentionId, value: entry.intentionId }, entry.statement)))),
            activityChoice?.expiresAt ? h('span', { className: 'lb-help' },
              '意愿有效至 ' + fmtTime(new Date(activityChoice.expiresAt).toISOString())) : null,
            h('label', { className: 'lb-stack' }, '阅读目标', h('input', { className: 'lb-input', name: 'goal', type: 'text',
              defaultValue: activityChoice?.pages?.length ? '复查主题的来源更新：' + activityChoice.statement : '',
              required: true, maxLength: 200, disabled: busy })),
            h('label', { className: 'lb-stack' }, '公开网页链接', h('input', { className: 'lb-input', name: 'url', type: 'url',
              list: activityChoice?.pages?.length ? 'lb-activity-pages' : undefined,
              placeholder: activityChoice?.pages?.length ? '选择主题来源或输入链接' : 'https://…',
              required: true, maxLength: 2048, disabled: busy })),
            activityChoice?.pages?.length ? h('datalist', { id: 'lb-activity-pages' },
              ...activityChoice.pages.map(url => h('option', { key: url, value: url }))) : null,
            h('label', { className: 'lb-stack' }, '预约延后时间', h('select', { className: 'lb-select', name: 'delay', disabled: busy },
              ...[5, 15, 60].map(minutes => h('option', { key: minutes, value: minutes }, `${minutes} 分钟后`)))),
            h('label', { className: 'lb-stack' }, '执行次数', h('select', { className: 'lb-select', name: 'repeat-count', disabled: busy },
              h('option', { value: 1 }, '一次'),
              ...[2, 3, 4].map(count => h('option', { key: count, value: count }, `共 ${count} 次`)))),
            h('label', { className: 'lb-stack' }, '重复间隔', h('select', { className: 'lb-select', name: 'repeat-hours', disabled: busy },
              ...[1, 6, 24].map(hours => h('option', { key: hours, value: hours }, `每 ${hours} 小时`)))),
            activity.canResumeSchedule ? h('label', { className: 'lb-help' },
              h('input', { type: 'checkbox', name: 'resume-schedule', disabled: busy }),
              ' 宿主重启后继续此预约，锁定 Owner 面板时撤销。') : null,
            readingPolicy ? h('label', { className: 'lb-help', key: readingPolicy.id },
              h('input', { type: 'checkbox', name: 'override-policy', disabled: busy }),
              ` 当前规则优先${readingPolicy.preferredMode === 'scheduled' ? '预约读取' : '立即读取'}，本次允许改用另一种方式。`) : null,
            h('div', { className: 'lb-action-group' }, h('button', { type: 'submit', className: 'lb-button',
              disabled: busy || activity.active || activity.foregroundBusy || activity.writesFrozen || activity.used >= activity.limit,
            }, '立即读取'), h('button', { type: 'submit', value: 'schedule', className: 'lb-button',
              disabled: busy || activity.writesFrozen || activity.limit === 0 || activeWebSchedule(activity.scheduled?.state),
            }, '预约读取')), h('p', { className: 'lb-help' }, '默认预约随宿主退出结束。意愿过期后停止剩余读取。')) : null)) : null,
        subtitles ? h('form', { className: 'lb-stack', onSubmit: (event: any) => {
          event.preventDefault()
          const fields = event.currentTarget.elements
          const url = fields.namedItem('video-url').value.trim()
          const file = fields.namedItem('subtitle-file').files?.[0] as File | undefined
          if (!file || file.size > 12 * 1024) { setError('选择不超过 12 KB 的 SRT 或 WebVTT 字幕片段'); return }
          void file.text().then(text => {
            if (alive.current) run('import-subtitles', item, undefined, undefined, { url, subtitles: text })
          }).catch(() => { if (alive.current) setError('读取字幕文件失败') })
        } }, h('label', { className: 'lb-stack' }, '视频来源链接', h('input', { className: 'lb-input', name: 'video-url', type: 'url', required: true, disabled: busy })),
        h('label', { className: 'lb-stack' }, '字幕片段（SRT 或 WebVTT）', h('input', {
          className: 'lb-input', name: 'subtitle-file', type: 'file', accept: '.srt,.vtt', required: true, disabled: busy,
        })), h('div', { className: 'lb-action-group' },
          h('button', { type: 'submit', className: 'lb-button', disabled: busy }, '导入字幕'))) : null,
        canShareMemory && ownerKey ? h('details', null, h('summary', null, '共享指定记忆版本'),
          h('p', { className: 'lb-help' }, '此实例可检索和读取已共享版本的前 800 字。记忆更新或撤回共享后，原授权失效。'),
          h('form', { className: 'lb-stack', onSubmit: (event: any) => {
            event.preventDefault()
            const fields = event.currentTarget.elements
            run('share-memory', item, undefined, undefined, {
              artifactId: fields.namedItem('memory-artifact').value.trim(), artifactRevision: Number(fields.namedItem('memory-revision').value),
            })
          } },
          h('label', { className: 'lb-stack' }, '记忆 ID', h('input', {
            className: 'lb-input', name: 'memory-artifact', placeholder: 'art_…', maxLength: 120, required: true, disabled: busy,
          })),
          h('label', { className: 'lb-stack' }, '当前版本', h('input', {
            className: 'lb-input', name: 'memory-revision', type: 'number', min: 1, step: 1, required: true, disabled: busy,
          })),
          h('div', { className: 'lb-action-group' },
            h('button', { type: 'submit', className: 'lb-button', disabled: busy }, '共享此版本'),
            uiButton('读取已共享', () => run('owner-list', item), { disabled: busy }))),
          ...(shares?.memoryShares ?? []).map((share: EcosystemMemoryShare) => h('div', { className: 'lb-action-group', key: share.artifactId },
            h('code', null, `${share.artifactId}@${share.revision}`),
            uiButton('撤回共享', () => run('share-memory', item, undefined, undefined, {
              artifactId: share.artifactId, artifactRevision: null,
            }), { disabled: busy })))) : null,
        canShareMemory && ownerKey ? h('details', null, h('summary', null, '共享项目分支'),
          h('form', { className: 'lb-stack', onSubmit: (event: any) => {
            event.preventDefault()
            const fields = event.currentTarget.elements
            run('share-project', item, undefined, undefined, {
              sessionRef: fields.namedItem('project-session').value.trim(), branchKey: fields.namedItem('project-branch').value.trim(),
              allowEvidence: fields.namedItem('project-evidence').checked === true,
              allowHistory: fields.namedItem('project-history').checked === true,
              allowSubmission: fields.namedItem('project-submission')?.checked === true,
            })
          } },
          h('label', { className: 'lb-stack' }, '已关联项目的桌面会话 ID', h('input', {
            className: 'lb-input', name: 'project-session', maxLength: 240, required: true, disabled: busy,
          })),
          h('label', { className: 'lb-stack' }, '分支键', h('input', {
            className: 'lb-input', name: 'project-branch', maxLength: 240, placeholder: '留空使用通用进度', disabled: busy,
          })),
          h('label', { className: 'lb-action-group' }, h('input', {
            type: 'checkbox', name: 'project-evidence', disabled: busy,
          }), '允许检索检查点引用的来源片段'),
          h('label', { className: 'lb-action-group' }, h('input', {
            type: 'checkbox', name: 'project-history', disabled: busy,
          }), '允许读取此分支的历史版本及决策'),
          item.component === 'roxla.psyche-project-mcp' && item.peerFingerprint ? h('label', { className: 'lb-action-group' }, h('input', {
            type: 'checkbox', name: 'project-submission', disabled: busy,
          }), '允许提交此分支的待审核草稿') : null,
          h('div', { className: 'lb-action-group' },
            h('button', { type: 'submit', className: 'lb-button', disabled: busy }, '共享此分支'),
            uiButton('读取共享', () => run('owner-list', item), { disabled: busy }))),
          shares?.projectShare ? h('div', { className: 'lb-action-group' },
            h('span', { className: 'lb-help', style: { overflowWrap: 'anywhere' } },
              `${shares.projectShare.projectId} · ${shares.projectShare.branchKey || '通用进度'}${shares.projectShare.allowEvidence ? ' · 可检索来源' : ''}${shares.projectShare.allowHistory ? ' · 可读历史' : ''}${shares.projectShare.allowSubmission ? ' · 可提交草稿' : ''}`),
            uiButton('撤回项目共享', () => run('share-project', item, undefined, undefined, { sessionRef: null, branchKey: '' }),
              { disabled: busy })) : null) : null,
        open ? h(ContributionSettings, { key: JSON.stringify([item.id, item.instanceId, item.revision]),
          title: item.label, close: () => setSelected(null),
          view: settings!, busy, writable: item.canWriteSettings,
          save: (field: EcosystemSetting, value: EcosystemSettingValue) => run('write-setting', item, field, value) }) : null)
    }))))
}

function SessionObservationRow(props: { sessionId?: string }): any {
  const revision = useOwnerRevision()
  if (!psycheOwnerKey || !props.sessionId) return null
  return h(SessionObservationReport, { key: JSON.stringify([revision, props.sessionId]), sessionId: props.sessionId })
}

function useHostDoctorRead<T>(body: { sessionId?: string }, decode: (result: any) => T, unavailable: string) {
  const [report, setReport] = React.useState(null as T | null)
  const [message, setMessage] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const pending = React.useRef(null as AbortController | null)
  const timer = React.useRef(undefined as number | undefined)
  React.useEffect(() => () => {
    window.clearTimeout(timer.current)
    pending.current?.abort()
  }, [])

  const validity = React.useRef(60000)
  async function requestReport(change?: { revision: string; watchOnly: boolean; compareRegion?: boolean; blockObservation?: boolean; stopRevision?: string }): Promise<void> {
    if (pending.current) return
    window.clearTimeout(timer.current)
    const request = new AbortController()
    const started = Date.now()
    pending.current = request
    setReport(null)
    setMessage('')
    setBusy(true)
    timer.current = window.setTimeout(() => {
      pending.current = null
      request.abort()
      setBusy(false)
      setMessage(change ? '切换结果未知，请重新核对。' : '核对超时，请重试。')
    }, 8000)
    try {
      const result = change
        ? await postLocalAdminJson('/api/psyche/desktop-policy', { ...body, ...change }, request.signal)
        : await postLocalAdminJson('/api/psyche/host-doctor', body, request.signal)
      if (request.signal.aborted) return
      if (result?.ok !== true) throw new Error('E_HOST_DOCTOR_RESPONSE')
      const remaining = result.session?.policy?.remainingMs
      validity.current = Number.isFinite(remaining)
        ? Math.max(0, Math.min(60000, remaining) - Math.max(0, Date.now() - started)) : 60000
      setReport(decode(result))
    } catch {
      if (!request.signal.aborted) setMessage(change ? '无法确认切换结果，请重新核对。' : unavailable)
    } finally {
      if (pending.current === request) {
        window.clearTimeout(timer.current)
        pending.current = null
        if (!request.signal.aborted) setBusy(false)
      }
    }
  }

  React.useEffect(() => {
    if (report === null) return
    const expiry = window.setTimeout(() => {
      setReport(null)
      setMessage('上次结果已过期，请重新核对。')
    }, validity.current)
    return () => window.clearTimeout(expiry)
  }, [report])
  return { report, busy, read: () => requestReport(), changePolicy: requestReport, message }
}

interface ContextPressureView {
  at: string
  compactionService?: 'available' | 'absent' | 'unknown'
  autoCompaction: 'enabled' | 'disabled' | 'unknown'
  compactCommand: boolean | null
  contextWindow: number | null
  reservedOutput: number | null
  availableInput: number | null
  routeKey?: string | null
  basis?: 'estimated' | 'usage-delta' | 'measured' | 'projection' | 'text-bytes' | 'unknown'
  measuredTokens?: number | null
  toolSchemaTokens?: number | null
  attachmentDeltaTokens?: number | null
  projectedTokens: number | null
  pendingTokens?: number | null
  pendingTextBytes?: number
  partialTokens?: number | null
  thresholdTokens?: number | null
  remainingTokens?: number | null
  capacity?: 'normal' | 'near' | 'compact' | 'insufficient' | 'unknown'
  ratio: number | null
  warning: 'high' | 'oversized' | 'overflow' | 'failed' | 'unfinished' | 'unavailable' | null
  verifiedCompactionAt?: string | null
  lastCompaction: { at: string; result: 'started' | 'ended' | 'failed'; overflowRecovery?: true } | null
}

function ContextPressureSummary({ value, latest }: { value: ContextPressureView; latest?: boolean }): any {
  const { contextWindow, reservedOutput, availableInput, projectedTokens, ratio, lastCompaction, warning } = value
  const auto = value.autoCompaction === 'enabled' ? '已开启' : value.autoCompaction === 'disabled' ? '已关闭' : '未知'
  const count = (number: number | null) => number == null ? '未知' : number.toLocaleString('zh-CN')
  const basis = value.basis && {
    estimated: '宿主估算', 'usage-delta': '上次用量加后续变动', measured: '宿主测量',
    projection: '宿主预测', 'text-bytes': '文本字节保守估算', unknown: '计量依据待核实',
  }[value.basis]
  const cause = warning === 'oversized' ? '待追加内容估算超过输入上限，请拆分本次输入或选择较小片段。' :
    warning === 'unavailable' ? '本会话无法使用原生自动和手动压缩。' : warning === 'overflow' ? '本轮输入超限，余量待重新核算。直接重试可能再次失败。' :
    warning === 'unfinished' ? '尚未观察到压缩结束。' : warning === 'failed' ? '上次压缩失败。' :
      value.capacity === 'insufficient' ? '估算输入已达到可用上限。' : '接近输入上限。'
  const action = warning === 'overflow' && lastCompaction?.result === 'started'
    ? '请等待压缩结果。若会话长时间没有响应，请保存检查点并新开会话。'
    : warning === 'overflow' && lastCompaction?.result === 'failed'
    ? '最近一次压缩失败。请拆分输入，或保存检查点并新开会话。'
    : warning === 'failed' && lastCompaction?.overflowRecovery
    ? '请拆分输入，或保存检查点并新开会话。'
    : warning === 'oversized' ? '' : warning === 'unavailable' ? '长任务请提前保存进度。' : value.compactCommand && warning !== 'unfinished'
    ? '可在会话空闲后执行 /compact，或保存检查点并新开会话。' : '请保存检查点并新开会话。'
  return h('div', { className: 'lb-help', 'data-dsh-part': 'context-pressure', style: { overflowWrap: 'anywhere' } },
    h('strong', null, latest ? '最近一次会话采样' : '本会话上下文'), ' · ', fmtTime(value.at),
    h('div', null, value.compactionService === 'absent' ? '预设未加载原生压缩服务' : '自动压缩' + auto, ' · /compact ', value.compactCommand == null ? '未知' : value.compactCommand ? '可用' : '未注册'),
    h('div', null, '窗口 ', count(contextWindow), ' · 预留输出 ', count(reservedOutput), ' · 可用输入 ', count(availableInput)),
    projectedTokens == null && value.partialTokens != null
      ? h('div', null, '可估算部分约 ', count(value.partialTokens), ' tokens，输入总量待核实')
      : h('div', null, '估算输入 ', count(projectedTokens), ' tokens', warning === 'overflow' || ratio == null ? '' : ' · 已用 ' + Math.round(ratio * 100) + '%'),
    value.capacity ? h('div', null, { normal: '容量正常', near: '接近压缩水位', compact: '需要压缩',
      insufficient: '容量不足', unknown: '容量待核实' }[value.capacity],
      warning === 'overflow' || value.remainingTokens == null ? '' : ' · 估算剩余 ' + count(value.remainingTokens),
      value.thresholdTokens == null ? '' : ' · 预设压缩水位 ' + count(value.thresholdTokens),
      value.pendingTokens ? ' · 待追加 ' + count(value.pendingTokens) : '',
      value.pendingTokens === null ? ' · 部分待追加内容用量未知' : '') : null,
    basis ? h('details', null,
      h('summary', null, '估算依据 · ', basis),
      value.routeKey ? h('div', null, '模型路由标识 ', value.routeKey) : null,
      value.pendingTextBytes ? h('div', null, '待追加文本按 ', count(value.pendingTextBytes), ' 字节保守估算') : null,
      value.measuredTokens != null ? h('div', null, '当前上下文 ', count(value.measuredTokens), ' tokens') : null,
      value.toolSchemaTokens != null ? h('div', null, '其中工具定义 ', count(value.toolSchemaTokens), ' tokens') : null,
      value.attachmentDeltaTokens ? h('div', null, '已计入图片与文件换算差额 ',
        value.attachmentDeltaTokens > 0 ? '+' : '', count(value.attachmentDeltaTokens), ' tokens') : null) : null,
    value.verifiedCompactionAt ? h('div', null, '最近核实压缩替换 · ', fmtTime(value.verifiedCompactionAt)) : null,
    lastCompaction ? h('div', null, '最近压缩', { started: '已开始', ended: '已结束', failed: '失败' }[lastCompaction.result],
      ' · ', fmtTime(lastCompaction.at)) : null,
    warning ? h('div', { className: 'lb-alert', role: 'status' }, cause, action) : null)
}

function SessionObservationReport({ sessionId }: { sessionId: string }): any {
  const { report, busy, read, message, changePolicy } = useHostDoctorRead({ sessionId }, result => {
    const inventory = result.session
    if (!Array.isArray(inventory?.registered)) throw new Error('E_HOST_INVENTORY')
    const tools = inventory.registered.join('、') || '未发现匹配项'
    const conflict = result.desktopGuard
      ? inventory.registered.includes('Vision Control 操作')
        ? '多个操作端同时可见，按 CUWin、DSH、Vision Control 的顺序保留首个可见操作端，执行仍需授权。'
        : '两端同时可见，心灵会拦截 DSH 电脑控制调用。CUWin 操作仍需授权。'
      : '多个操作端同时可见，守卫未就绪，请只启用一个。'
    const policy = result.desktopGuard === true && typeof inventory.policy?.revision === 'string' &&
      typeof inventory.policy.watchOnly === 'boolean' ? inventory.policy : null
    const detail = policy?.blockObservation ? '已关闭桌面观察和操作。'
      : policy?.watchOnly ? '仅观看已开启。截图和识别仍需授权。'
      : inventory.overlap ? conflict : '执行前仍需授权。'
    const regionStatus = new Map([
      ['waiting', '等待已授权的区域指纹。'], ['initial', '已取得当前区域的首个样本。'],
      ['stable', '最近两次同区域采样一致。'], ['changed', '最近两次同区域采样有变化。'],
      ['unavailable', '本次采样无法比较。'],
    ])
    const region = regionStatus.get(policy?.region)
    return { pressure: inventory.contextPressure, status: '本次可见工具 · ' + tools + '。' + detail + (region ?? ''), policy,
      canCompare: policy?.watchOnly && !policy.blockObservation && (inventory.registered.includes('区域指纹') || !!region) }
  }, '当前无法核对，请在已激活的桌面主会话中重试。')
  const status = message || report?.status
  const policy = report?.policy
  return h('div', { 'data-dsh-part': 'session-observation', style: { minWidth: 0, overflowWrap: 'anywhere' } },
    h('button', { type: 'button', disabled: busy, onClick: read, style: {
      color: 'inherit', background: 'transparent', border: 0, cursor: busy ? 'wait' : 'pointer',
      padding: '6px 0', font: 'inherit', textAlign: 'left' } }, busy ? '核对中…' : '检查本会话的观察与控制工具'),
    status ? h('div', { role: 'status', style: { fontSize: 12, lineHeight: 1.6 } }, status) : null,
    report?.pressure ? h(ContextPressureSummary, { value: report.pressure }) : null,
    policy ? h('div', { style: { display: 'grid', gap: 6, marginTop: 6 } },
      h('button', { type: 'button', disabled: busy, style: { justifySelf: 'start', font: 'inherit' },
        onClick: () => changePolicy({ revision: policy.revision, watchOnly: !policy.watchOnly }) },
      policy.watchOnly ? '恢复原授权规则' : '开启仅观看'),
      policy.activity ? h('div', { role: 'status', style: { display:'grid', gap:4, fontSize:12 } },
        h('span', null, (policy.activity.source === 'screen' ? '桌面取帧' : '视频观察') +
          ' · 运行中 ' + (policy.activity.total - policy.activity.stopping) + ' · 正在停止 ' + policy.activity.stopping),
        policy.activity.stopping < policy.activity.total ? h('button', { type:'button', disabled:busy,
          style: { justifySelf:'start', font:'inherit' },
          onClick: () => changePolicy({revision:policy.revision, watchOnly:policy.watchOnly,
            stopRevision:policy.activity.revision}) }, '停止本次观察') : h('small', null, '再次检查可确认任务是否已退出。')) : null,
      report?.canCompare ? h('button', { type: 'button', disabled: busy, style: { justifySelf: 'start', font: 'inherit' },
        onClick: () => changePolicy({ revision: policy.revision, watchOnly: true, compareRegion: !policy.region }) },
        policy.region ? '停止比较' : '比较区域变化（60 秒）') : null,
      report?.canCompare ? h('small', null, '仅比较 Vision Control 返回的区域指纹。点击检查刷新结果。') : null,
      h('button', { type: 'button', disabled: busy, style: { justifySelf: 'start', font: 'inherit' },
        onClick: () => changePolicy({ revision: policy.revision, watchOnly: true, blockObservation: !policy.blockObservation }) },
        policy.blockObservation ? '切换为仅观看' : '关闭桌面观察和操作'),
      h('small', { style: { lineHeight: 1.6 } },
        '限制本会话经宿主派发的 CUWin、DSH 和 Vision Control 工具。已启动的任务请在对应插件中停止。会话释放或插件重载后恢复原规则。')) : null)
}

function HostDoctorSection(): any {
  return h(HostDoctorReport, { key: useOwnerRevision() })
}

function HostDoctorReport(): any {
  type Report = { artifactSha256: string | null;
    contextPressure?: ContextPressureView | null
    hostRuntime?: string | null
    memoryTransport?: { mode: 'local-only' | 'per-attempt' }
    build?: { entrySha256: string | null; sourceCommit: string | null; schemaVersion: number; clientSha256: string | null }
    databaseSchema?: number | null
    observation?: { slot:'occupied'|'vacant'|'unknown'; registered:string[] | null; overlap?:boolean }
    startedAt?: string
    checks: { id: string; label: string; status: string; evidence: string }[] }
  const { report, busy, read, message } = useHostDoctorRead<Report>({}, result => {
    if (!Array.isArray(result.checks)) throw new Error('E_HOST_DOCTOR_RESPONSE')
    // Only this mounted settings view has evidence of its own authenticated round trip.
    return { ...result, checks: result.checks.map((item: { id: string }) => item.id === 'ui'
      ? { ...item, status: 'SUPPORTED', evidence: '当前设置页已通过授权并读取宿主诊断。' }
      : item) }
  }, '宿主自检暂不可用。')
  return h('details', { className: 'lb-details', 'data-dsh-part': 'host-doctor' }, h('summary', null, '宿主能力自检'),
    h('div', { className: 'lb-stack' },
      h('div', { className: 'lb-action-group' }, uiButton(busy ? '读取中…' : '读取当前结果', read, { disabled: busy })),
      message ? h('p', { className: 'lb-help', role: 'status' }, message) : null,
      report?.memoryTransport ? h('div', { className: 'lb-help', 'data-dsh-part': 'memory-transport' },
        h('strong', null, 'DSH 运行时 ', report.hostRuntime ?? '版本待核实'),
        report.memoryTransport.mode === 'per-attempt'
          ? ' · 宿主已提供逐次准入接口。请在本轮记忆回执中核对实际发送结果。'
          : ' · 仅本地召回。宿主缺少逐次发送准入，受管记忆未发送给模型。普通聊天可继续。') : null,
      report?.contextPressure ? h(ContextPressureSummary, { value: report.contextPressure, latest: true }) : null,
      ...(report?.checks ?? []).map((item: { id: string; label: string; status: string; evidence: string }) =>
        h(React.Fragment, { key: item.id }, uiRow(item.label, uiBadge(
          item.status === 'SUPPORTED' ? '已观察' : item.status === 'UNSUPPORTED' ? '当前不支持' : '待验证',
          item.status === 'SUPPORTED' ? 'ok' : item.status === 'UNSUPPORTED' ? 'warn' : '',
        ), item.evidence))),
      report?.observation ? h('div', { className:'lb-stack', 'data-dsh-part':'observation-inventory' },
        h('strong', null, '观察与控制'),
        h('div', null, '宿主电脑控制入口 · ', report.observation.slot === 'occupied' ? '已被占用' :
          report.observation.slot === 'vacant' ? '空闲' : '状态未知'),
        h('div', null, '全局工具 · ', report.observation.registered?.join('、') ||
          (report.observation.registered ? '未发现匹配项' : '暂时无法读取')),
        report.observation.overlap ? h('p', {className:'lb-help',role:'status'},
          '检测到多个电脑操作端。请在同一会话中只启用一个操作端。') :
          h('p', {className:'lb-help'}, '这里只检查工具注册。每次观察或操作仍需核对会话权限。')) : null,
      report?.build ? h('div', { className: 'lb-help', style: { overflowWrap: 'anywhere' } },
        h('div', null, '实例启动时间 ', report.startedAt ? fmtTime(report.startedAt) : '未知'),
        h('div', null, '构建提交 ', report.build.sourceCommit ?? '缺少匹配的构建清单'),
        h('div', null, '目标 Schema v', report.build.schemaVersion, ' · 当前数据库 ',
          report.databaseSchema == null ? '未就绪' : 'v' + report.databaseSchema),
        h('div', null, '加载时客户端 SHA-256 ', report.build.clientSha256 ?? '未知'),
        h('div', null, '加载时入口 SHA-256 ', h('code', null, report.build.entrySha256 ?? '未知')),
        report.artifactSha256 !== report.build.entrySha256
          ? h('div', { role: 'alert' }, '实例启动时的入口和模块加载记录不一致，请核对宿主版本。') : null)
      : report?.artifactSha256 ? h('div', { className: 'lb-help', style: { overflowWrap: 'anywhere' } },
        '入口 SHA-256 ', h('code', null, report.artifactSha256)) : null))
}

function PersonaConversationSection(): any {
  const [open, setOpen] = React.useState(false)
  const [view, setView] = React.useState(null as { available: boolean; voiceKey?: string | null; microphone?: CallVoiceInput | null;
    turn: { id: string; text: string; state: string } | null } | null)
  const [pending, setPending] = React.useState(false)
  const [text, setText] = React.useState('')
  const [error, setError] = React.useState('')
  const [voicePending, setVoicePending] = React.useState(false)
  const [voiceErrorAt, setVoiceErrorAt] = React.useState(null as number | null)
  const [clip, setClip] = React.useState(null as { requestId: string; wave: string; index: number; count: number } | null)
  const generation = React.useRef(0)
  const alive = React.useRef(true)
  const voiceRequest = React.useRef(null as string | null)
  const liveAudio = React.useRef(null as AudioContext | null)
  const audioStop = React.useRef(null as AbortController | null)
  const playbackLease = React.useRef(null as AbortController | null)
  const releasePlayback = () => {
    playbackLease.current?.abort()
    playbackLease.current = null
  }
  const [playbackStats, setPlaybackStats] = React.useState(null as {
    frames: number; firstMs: number; peakMs: number; gaps: number; gapMs: number
  } | null)
  const [speaking, setSpeaking] = React.useState(false)
  const playingRequest = React.useRef(null as string | null)
  const player = React.useRef(null as HTMLAudioElement | null)
  const bindPlayer = React.useMemo(() => (element: HTMLAudioElement | null) => {
    const previous = player.current
    if (previous && previous !== element) {
      previous.pause()
      previous.removeAttribute('src')
      previous.load()
    }
    player.current = element
  }, [])
  const ownerKey = psycheOwnerKey
  const turn = view?.turn
  const running = turn?.state === 'running'

  const releaseSpeech = () => {
    const requestId = voiceRequest.current
    audioStop.current?.abort()
    audioStop.current = null
    void liveAudio.current?.close().catch(() => {})
    liveAudio.current = null
    if (alive.current) setSpeaking(false)
    voiceRequest.current = null
    playingRequest.current = null
    player.current?.pause()
    player.current?.removeAttribute('src')
    player.current?.load()
    releasePlayback()
    if (requestId && psycheOwnerKey && psycheOwnerKey === ownerKey) {
      void postLocalAdminJson(ecosystemApi, { action: 'persona-voice-cancel', requestId }).catch(() => {})
    }
  }
  const stopSpeech = () => {
    releaseSpeech()
    setPlaybackStats(null)
    setClip(null)
    setVoicePending(false)
    setVoiceErrorAt(null)
  }
  React.useEffect(() => {
    alive.current = true
    return () => { alive.current = false; releaseSpeech() }
  }, [])
  React.useEffect(stopSpeech, [open, ownerKey, turn?.id, running || turn?.state === 'completed', view?.voiceKey])
  React.useEffect(() => {
    if (!open || !ownerKey) return
    ownerSubscribers.add(stopSpeech)
    browser.addEventListener('pagehide', stopSpeech)
    return () => {
      ownerSubscribers.delete(stopSpeech)
      browser.removeEventListener('pagehide', stopSpeech)
    }
  }, [open, ownerKey])
  React.useEffect(() => {
    if (!open || !ownerKey || ownerLockReason === 'locking') { setView(null); return }
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let polling: AbortController | undefined
    const read = async () => {
      const request = generation.current
      const controller = new AbortController()
      polling = controller
      const timeout = setTimeout(() => {
        controller.abort()
        if (current && request === generation.current) setView(null)
      }, 5000)
      let running = false
      try {
        const next = await postLocalAdminJson(ecosystemApi, { action: 'persona-view' }, controller.signal)
        running = next.turn?.state === 'running'
        if (current && !controller.signal.aborted && request === generation.current) setView(next)
      } catch {
        if (current && request === generation.current) setView(null)
      } finally {
        clearTimeout(timeout)
        if (current) timer = setTimeout(() => { void read() }, running ? 300 : 1800)
      }
    }
    void read()
    return () => { current = false; clearTimeout(timer); polling?.abort() }
  }, [open, ownerKey])
  const send = (body: Record<string, unknown>) => {
    if (pending) return
    stopSpeech()
    generation.current++
    setPending(true)
    setError('')
    void postLocalAdminJson(ecosystemApi, body).then(next => {
      if (!alive.current) return
      if (body.action === 'persona-start') { setText(''); setView(next) }
      if (body.action === 'persona-reset') {
        clearDeviceChoices()
        setText('')
        setView(null)
      }
    }).catch((cause: unknown) => {
      if (!alive.current) return
      setError(cause instanceof Error && cause.message === 'ECOSYSTEM_PERSONA_BUSY' ? '上一次会话仍在收尾。' : '未能完成对话操作。')
    }).finally(() => { if (alive.current) setPending(false) })
  }
  const prepareSpeech = (index: number, timeline?: {
    context: AudioContext; end: number; count: number; started: number; prefix?: string
    frames: number; firstMs: number; peakMs: number; gaps: number; gapMs: number
  }) => {
    if (!open || !ownerKey || !view?.voiceKey || !turn || (!running && turn.state !== 'completed') || voiceRequest.current) return
    const followPrefix = timeline?.prefix ?? (running ? '' : undefined)
    const following = followPrefix !== undefined
    const started = timeline?.started ?? browser.performance.now()
    if (!timeline) {
      setError('')
      setPlaybackStats(null)
    }
    const requestId = browser.crypto.randomUUID()
    const turnId = turn.id
    const voiceKey = view.voiceKey
    playingRequest.current = null
    player.current?.pause()
    setClip(null)
    setVoiceErrorAt(null)
    setVoicePending(true)
    voiceRequest.current = requestId
    const stop = new AbortController()
    audioStop.current = stop
    const current = () => alive.current && !stop.signal.aborted && voiceRequest.current === requestId && psycheOwnerKey === ownerKey
    // A suspended Web Audio implementation may leave resume/decode pending forever.
    const bounded = <T>(operation: Promise<T>, timeoutMs: number): Promise<T> => new Promise((resolve, reject) => {
      const cancel = () => {
        cleanup()
        reject(new Error('VOICE_CANCELLED'))
      }
      const timer = browser.setTimeout(() => {
        cleanup()
        reject(new Error('VOICE_TIMEOUT'))
      }, timeoutMs)
      const cleanup = () => {
        browser.clearTimeout(timer)
        stop.signal.removeEventListener('abort', cancel)
      }
      stop.signal.addEventListener('abort', cancel, { once: true })
      operation.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
    })
    const play = async () => {
      if (!playbackLease.current && browser.navigator?.locks?.request) {
        const lease = new AbortController()
        playbackLease.current = lease
        await claimCallDevice('audio', lease.signal)
        if (!current()) return
      }
      let context: AudioContext | null = timeline?.context ?? null
      if (!context && typeof browser.AudioContext === 'function') {
        try {
          context = new browser.AudioContext() as AudioContext
          liveAudio.current = context
          await bounded(context.resume(), 8_000)
        } catch (error) {
          if (!current() || (error instanceof Error && error.message === 'VOICE_TIMEOUT')) throw error
          void context?.close().catch(() => {})
          context = null
          if (current()) liveAudio.current = null
        }
      }
      if (following && !context) throw new Error('VOICE_SUSPENDED')
      let end = timeline?.end ?? 0
      let count = timeline?.count ?? 0
      const stats = { frames: timeline?.frames ?? 0, firstMs: timeline?.firstMs ?? 0,
        peakMs: timeline?.peakMs ?? 0, gaps: timeline?.gaps ?? 0, gapMs: timeline?.gapMs ?? 0 }
      const waitUntil = async (time: number) => {
        let lastTime = context?.currentTime
        let progressed = browser.performance.now()
        while (context && current() && context.currentTime < time) {
          if (context.state !== 'running') throw new Error('VOICE_SUSPENDED')
          if (context.currentTime !== lastTime) {
            lastTime = context.currentTime
            progressed = browser.performance.now()
          } else if (browser.performance.now() - progressed >= 8_000) throw new Error('VOICE_TIMEOUT')
          await new Promise(resolve => browser.setTimeout(resolve, 20))
        }
      }
      const nextPacket = async (frame: number) => {
        while (current()) {
          // The host allows 80 s for a cold model. Bound each pull independently.
          const next = await bounded(postLocalAdminJson(ecosystemApi, { action: 'persona-voice-prepare', requestId, turnId, voiceKey, index,
            ...(context ? { frame } : {}), ...(following ? { followPrefix } : {}) }, stop.signal), 85_000)
          if (next.turnId !== turnId || next.voiceKey !== voiceKey || next.index !== index) throw new Error('VOICE_RESULT_INVALID')
          if (!following || !next.waiting || frame !== 0) return next
          await new Promise(resolve => browser.setTimeout(resolve, 300))
        }
        throw new Error('VOICE_CANCELLED')
      }
      let segmentPrefix: string | undefined
      for (let frame = 0; current() && frame <= 112; frame++) {
        const next = await nextPacket(frame)
        if (!current()) return
        if (following && next.exhausted && frame === 0) {
          await waitUntil(end)
          return
        }
        if (!Number.isSafeInteger(next.count) || next.count <= index || (!following && count && count !== next.count) ||
            (following && (typeof next.prefix !== 'string' || !/^[a-f0-9]{64}$/u.test(next.prefix) ||
              (frame > 0 && next.prefix !== segmentPrefix))) ||
            (next.frame !== undefined && next.frame !== frame)) throw new Error('VOICE_RESULT_INVALID')
        if (following && frame === 0) segmentPrefix = next.prefix
        count = next.count
        if (!following && !frame && next.done !== false && typeof next.wave === 'string') {
          if (timeline) await waitUntil(end)
          if (!current()) return
          playingRequest.current = requestId
          setClip({ requestId, wave: next.wave, index, count })
          return
        }
        if (!context || next.frame !== frame) throw new Error('VOICE_RESULT_INVALID')
        if (next.done === true && frame > 0) {
          if (index + 1 < count || next.following) return { context, end, count, started, prefix: next.prefix, ...stats }
          await waitUntil(end)
          return
        }
        const wholeSegment = following && frame === 0 && next.done === true
        if ((!wholeSegment && next.done !== false) || typeof next.wave !== 'string') throw new Error('VOICE_RESULT_INVALID')
        const bytes = Uint8Array.from(browser.atob(next.wave) as string, ch => ch.charCodeAt(0))
        const buffer = await bounded(context.decodeAudioData(bytes.buffer), 8_000)
        if (!current()) return
        const source = context.createBufferSource()
        source.buffer = buffer
        source.connect(context.destination)
        source.onended = () => source.disconnect()
        const now = context.currentTime
        const start = Math.max(now + .025, end)
        source.start(start)
        if (!stats.frames) stats.firstMs = Math.round(browser.performance.now() - started)
        else if (start > end) {
          stats.gaps++
          stats.gapMs += Math.round((start - end) * 1000)
        }
        stats.frames++
        end = start + buffer.duration
        stats.peakMs = Math.max(stats.peakMs, Math.round((end - now) * 1000))
        setPlaybackStats({ ...stats })
        setSpeaking(true)
        await waitUntil(end - .6)
        if (wholeSegment) {
          if (index + 1 < count || next.following) return { context, end, count, started, prefix: next.prefix, ...stats }
          await waitUntil(end)
          return
        }
      }
      if (current()) throw new Error('VOICE_RESULT_INVALID')
    }
    void play().then(next => {
      if (!current()) return
      voiceRequest.current = null
      audioStop.current = null
      if (next) {
        prepareSpeech(index + 1, next)
        return
      }
      void liveAudio.current?.close().catch(() => {})
      liveAudio.current = null
      if (!playingRequest.current) releasePlayback()
      setSpeaking(false)
      setVoicePending(false)
    }).catch((cause: unknown) => {
      if (!current()) return
      releaseSpeech()
      setVoicePending(false)
      if (cause instanceof Error && cause.message === 'CALL_DEVICE_BUSY') setError('另一个面板正在录音或朗读，请先停止。')
      else setVoiceErrorAt(following ? 0 : index)
    })
  }
  const [listening, setListening] = React.useState(false)
  const [cameraId, selectCamera] = React.useState('')
  const [microphoneId, selectMicrophone] = React.useState('')
  const clearDeviceChoices = () => {
    selectCamera('')
    selectMicrophone('')
  }
  React.useEffect(clearDeviceChoices, [ownerKey, open])
  const devices = open && ownerKey && view?.available && !running && !pending && callDevicesAvailable()
  const canSpeak = !listening && open && !!ownerKey && !!view?.voiceKey && (turn?.state === 'completed' ||
    (running && typeof browser.AudioContext === 'function')) && (!!turn?.text.trim() || voicePending)
  return h('details', { className: 'lb-details', onToggle: (event: any) => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open) } },
    h('summary', null, '心灵独立对话'),
    h('div', { className: 'lb-stack' },
      devices ? h('div', { key: turn?.id ?? 'idle', className: 'lb-call-devices' },
        h(CallCamera, { ownerKey, selected: cameraId, select: selectCamera, draft: text,
          send: (message: string) => send({ action: 'persona-start', text: message }) }),
        view?.microphone ? h(CallMicrophone, { key: view.microphone.key, input: view.microphone, ownerKey,
          selected: microphoneId, select: selectMicrophone, stopSpeech, setListening, draft: text, setDraft: setText }) : null) : null,
      h('form', { className: 'lb-stack', onSubmit: (event: any) => { event.preventDefault(); send({ action: 'persona-start', text }) } },
        h('label', { className: 'lb-stack' }, '消息', h('textarea', { className: 'lb-input', rows: 3, maxLength: 1200, value: text,
          onChange: (event: any) => setText(event.currentTarget.value), disabled: !view?.available || running || pending })),
        h('div', { className: 'lb-action-group' },
          h('button', { type: 'submit', className: 'lb-button lb-button-primary', disabled: !view?.available || running || pending || !text.trim() }, '发送'),
          running ? uiButton('停止', () => send({ action: 'persona-cancel', turnId: turn.id }), { disabled: pending }) : null,
          turn || view?.available === false ? uiButton('结束此会话', () => send({ action: 'persona-reset' }), { disabled: pending }) : null)),
      h('div', { role: 'status', className: 'lb-help' }, !view ? '正在读取会话状态…' : view.available === false ? '对话暂不可用。'
        : running ? '心灵正在回应…' : turn?.state === 'cancelled' ? '已停止。' : turn?.state === 'failed' ? '本轮未完成。' : ''),
      turn?.text ? h('div', { className: 'lb-card-body', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, turn.text) : null,
      canSpeak ? h('div', { className: 'lb-stack' },
        h('div', { className: 'lb-action-group' },
          !clip && !voicePending ? uiButton(running ? '边生成边朗读' : voiceErrorAt === null ? '朗读回复' : voiceErrorAt === 0 ? '重新朗读' : '重试此段', () => prepareSpeech(voiceErrorAt ?? 0), { disabled: pending }) : null,
          clip || voicePending ? uiButton('停止朗读', stopSpeech) : null,
          clip && clip.index + 1 < clip.count ? uiButton('下一段', () => prepareSpeech(clip.index + 1), { disabled: voicePending }) : null),
        voicePending ? h('p', { className: 'lb-help', role: 'status' }, speaking ? '正在朗读…' : '正在生成语音…') : null,
        playbackStats ? h('details', null,
          h('summary', null, '播放诊断'),
          h('div', { className: 'lb-help' }, [
            '首片排入 ' + playbackStats.firstMs + ' ms', playbackStats.frames + ' 片',
            '峰值预排 ' + playbackStats.peakMs + ' ms',
            '预排空隙 ' + playbackStats.gaps + ' 次，共 ' + playbackStats.gapMs + ' ms',
          ].join(' · '))) : null,
        clip ? h('audio', { ref: bindPlayer, src: `data:audio/wav;base64,${clip.wave}`, controls: true, autoPlay: true, preload: 'metadata',
          style: { width: '100%' }, 'aria-label': `回复朗读第 ${clip.index + 1} 段，共 ${clip.count} 段`,
          onEnded: () => {
            if (playingRequest.current !== clip.requestId) return
            if (clip.index + 1 < clip.count) prepareSpeech(clip.index + 1)
            else stopSpeech()
          },
          onError: () => {
            if (playingRequest.current !== clip.requestId) return
            playingRequest.current = null
            releasePlayback()
            setClip(null)
            setVoiceErrorAt(clip.index)
          } }) : null,
        voiceErrorAt !== null ? h('p', { role: 'alert', className: 'lb-alert' }, '朗读中断，请检查音频输出或重试。') : null) : null,
      error ? h('div', { role: 'alert', className: 'lb-alert' }, error) : null))
}

function SettingsTab(props: {
  data: PanelData | null; error: string | null; loading: boolean
  onPref: (key: PrefKey, value: boolean | null) => void
  prefs: Record<PrefKey, PrefState>; onReload: () => void; onNavigate: (tab: string) => void
  appearance: ReturnType<typeof usePsycheTheme>
}): any {
  const [navError, setNavError] = React.useState('')
  const ready = Boolean(props.data && !props.error)
  const effectBadge = (effect: string): any => uiBadge(effect, effect === '即时' ? 'ok' : effect === '重启后' ? 'warn' : '')
  const prefRow = (key: PrefKey, label: string, help: string, effect: string): any => {
    const state = props.prefs[key]
    const value = props.data?.prefs[key]
    const disabled = !ready || state.pending
    const message = state.pending ? '保存中…' : state.error ?? (state.saved ? '已保存' : '')
    return h('div', { className: 'lb-row', key, 'data-pref-row': key },
      h('div', { className: 'lb-row-label' },
        h('div', { className: 'lb-row-title' }, h('label', { htmlFor: 'lb-pref-' + key }, label), effectBadge(effect)),
        h('div', { className: 'lb-help', id: 'lb-pref-help-' + key }, help)),
      h('div', { className: 'lb-row-value' },
        h('select', {
          id: 'lb-pref-' + key, className: 'lb-select', disabled,
          'aria-busy': state.pending, 'aria-describedby': 'lb-pref-help-' + key + (message ? ' lb-pref-status-' + key : ''),
          value: value === undefined ? 'unavailable' : value === null ? 'inherit' : String(value),
          onChange: (event: any) => props.onPref(key, event.target.value === 'inherit' ? null : event.target.value === 'true'),
        }, value === undefined ? h('option', { value: 'unavailable' }, '等待读取') : null,
        key === 'promptSection' ? h('option', { value: 'inherit' }, '跟随配置') : null,
        h('option', { value: 'true' }, '开启'), h('option', { value: 'false' }, '关闭')),
        message ? h('div', { id: 'lb-pref-status-' + key, className: 'lb-save' + (state.error ? ' lb-save-error' : ''), role: state.error ? 'alert' : 'status' }, message) : null))
  }
  const fields = (props.data?.settings ?? []).flatMap((group) => group.fields)
    .filter((field) => field.key !== 'panel.sea' && field.key !== 'prompt.section')
  const fieldRows = (selected: FieldView[], effect: string): any => selected.length
    ? selected.map((field) => uiRow(field.label, h(React.Fragment, null,
        h('div', { className: 'lb-field-summary' }, fmtValue(field)), effectBadge(effect)), field.help))
    : h('p', { className: 'lb-help' }, '配置摘要暂不可用。')
  const behavior = props.data?.behavior
  const basic = fields.filter((f) => f.key === 'storage.driver' || f.key === 'storage.db')
  const advanced = fields.filter((f) => !basic.includes(f) && !f.key.startsWith('independence.') && f.key !== 'enabled')
  const currentOwnerRevision = useOwnerRevision()
  const individualized = uiSection('个性化', h('div', null,
    h(ThemePicker, props.appearance),
    prefRow('sea', '显示意识海', '开启后可从记忆页浏览意识簇、记忆光点和关联经历。', '即时'),
    prefRow('promptSection', '记忆写入纪律', '跟随配置使用宿主设置，手动选择开启或关闭可即时覆盖。', '即时')))
  const runtimeValue = (text: string, effect: string): any =>
    h('div', { className: 'lb-runtime-value' }, h('span', null, text), effectBadge(effect))
  const runtimeConfig = uiSection('DSH 运行配置', h('div', null,
    behavior ? h(React.Fragment, null,
      uiRow('自动采集', runtimeValue(behavior.capture ? '开启' : '关闭', '重启后'), '记录获准的会话来源。'),
      uiRow('自动注入', runtimeValue(behavior.injection ? '开启' : '关闭', '重启后'), '按上下文的可见范围和预算注入。'),
      uiRow('最终完整性检查', runtimeValue('始终开启', '固定')))
      : h('p', { className: 'lb-help' }, '运行状态暂不可用。'),
    h('div', { className: 'lb-settings-host-link' },
      h('p', { className: 'lb-help' }, '采集、注入、情绪、QQ 和存储参数在宿主「插件 → 心灵」中修改。'),
      uiButton('打开宿主插件设置', () => {
        setNavError(openPluginSettings() ? '' : '请从宿主侧栏打开「插件」，选择「心灵」查看设置。')
      }, { className: 'lb-button lb-button-primary' }),
      navError ? h('p', { className: 'lb-help', role: 'status' }, navError) : null)), uiBadge('只读摘要'))
  const maintenance = h('section', { className: 'lb-section lb-settings-maintenance' },
    h('div', { className: 'lb-section-head' },
      h('h2', null, '高级与维护'),
      h('div', { className: 'lb-action-group' },
        uiButton('查看关系', () => props.onNavigate('mood')),
        uiButton('查看 QQ', () => props.onNavigate('qq')),
        uiButton('运维', () => props.onNavigate('ops'), { 'aria-label': '打开运维' }))),
    fieldRows(basic, '重启后'),
    ready ? h(HostDoctorSection) : null,
    h('details', { className: 'lb-details' }, h('summary', null, '高级配置摘要'), fieldRows(advanced, '未验证')))
  return h('div', { className: 'lb-settings', 'data-dsh-part': 'settings-page' },
    !ready ? h('div', { className: 'lb-alert', role: 'status' },
      props.error ? '偏好读取失败，已暂停编辑。' : '正在读取已保存的偏好…', ' ',
      uiButton('重试读取', props.onReload, { disabled: props.loading })) : null,
    h('div', { className: 'lb-settings-grid' }, individualized, runtimeConfig),
    ready ? h(PersonaConversationSection, { key: currentOwnerRevision }) : null,
    ready ? h(EcosystemSection, { key: currentOwnerRevision }) : null,
    maintenance)
}

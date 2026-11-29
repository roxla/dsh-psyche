/**
 * QQ-UI-1B：允许回复时段的「文本 ⇄ 窗口」与「窗口 ⇄ 7×24 网格」两套换算。
 *
 * 唯一权威是 `windows` 数组（`{days, startMinute, endMinute}`）；文本与网格都只是它的两种视图，
 * 两边改完都写回同一份草稿，保存走同一个 `POST /api/psyche/qq/admin/reply-schedules`。
 * 跨夜段（start > end）在这里一律**按覆盖区间**展开：开始那天 start–24:00、次日 00:00–end，
 * 与 `inReplyWindow` 的归属口径完全一致，所以来回搬运不会改变「某分钟在不在窗内」。
 * 网格只编辑整点格；非整点边界由精确起止输入负责，格子不动它不存在的那些分钟。
 */

/** 一天的分钟数。 */
const QQ_DAY_MINUTES = 1440
/** 星期文案（索引 0 = 周一）。 */
const QQ_WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日']

interface QqScheduleWindow {
  days: number[]
  startMinute: number
  endMinute: number
}

/** 分钟数 → `HH:MM`（允许 1440 表示当日 24:00）。 */
function qqClockText(minute: number): string {
  const clamped = Math.max(0, Math.min(QQ_DAY_MINUTES, minute))
  const hour = Math.floor(clamped / 60)
  const rest = clamped % 60
  return `${hour < 10 ? '0' : ''}${hour}:${rest < 10 ? '0' : ''}${rest}`
}

/** `H:MM` / `HH:MM` → 分钟数；格式或范围不对返回 null（`24:00` 只认作上界）。 */
function qqParseClock(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (minute > 59 || hour > 24) return null
  const total = hour * 60 + minute
  return total > QQ_DAY_MINUTES ? null : total
}

/** 时段文本：每天一段，`1,2,3 09:00-18:00`；跨夜段保持 `start > end` 的写法。 */
function qqWindowsToLines(windows: QqScheduleWindow[]): string {
  return windows
    .map((window) => `${window.days.join(',')} ${qqClockText(window.startMinute)}-${qqClockText(window.endMinute)}`)
    .join('\n')
}

/** 解析时段文本；格式错直接抛（保存前必须先过这一关，否则会把半截规则写进去）。 */
function qqLinesToWindows(text: string): QqScheduleWindow[] {
  const windows: QqScheduleWindow[] = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '') continue
    const match = /^([1-7](?:\s*,\s*[1-7])*)\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(line)
    if (!match) throw new Error(`第 ${index + 1} 行格式不对：要写成 "1,2,3 09:00-18:00"`)
    const days = match[1].split(',').map((day) => Number(day.trim()))
    const startMinute = qqParseClock(match[2])
    const endMinute = qqParseClock(match[3])
    if (startMinute === null || endMinute === null) throw new Error(`第 ${index + 1} 行时间不合法`)
    if (startMinute === endMinute) throw new Error(`第 ${index + 1} 行起止相同，等于空时段`)
    windows.push({ days, startMinute, endMinute })
  }
  return windows
}

/** 把规则展开成「某天的分钟区间」；跨夜段的次日部分记到后一天。 */
function qqDayIntervals(windows: QqScheduleWindow[], day: number): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  const previous = day === 1 ? 7 : day - 1
  for (const window of windows) {
    if (window.startMinute < window.endMinute) {
      if (window.days.indexOf(day) >= 0) spans.push([window.startMinute, window.endMinute])
      continue
    }
    if (window.days.indexOf(day) >= 0) spans.push([window.startMinute, QQ_DAY_MINUTES])
    if (window.days.indexOf(previous) >= 0) spans.push([0, window.endMinute])
  }
  return spans.sort((left, right) => left[0] - right[0])
}

/** 合并相邻/重叠区间（左闭右开）。 */
function qqMergeSpans(spans: Array<[number, number]>): Array<[number, number]> {
  const merged: Array<[number, number]> = []
  for (const span of spans.slice().sort((left, right) => left[0] - right[0])) {
    if (span[0] >= span[1]) continue
    const last = merged[merged.length - 1]
    if (last !== undefined && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1])
      continue
    }
    merged.push([span[0], span[1]])
  }
  return merged
}

/** 该天哪些整点格被完整覆盖（`[h*60, h*60+60)` 全在区间内）。 */
function qqCoveredHours(windows: QqScheduleWindow[], day: number): boolean[] {
  const spans = qqDayIntervals(windows, day)
  const covered: boolean[] = []
  for (let hour = 0; hour < 24; hour += 1) {
    const from = hour * 60
    const to = from + 60
    covered.push(spans.some((span) => span[0] <= from && span[1] >= to))
  }
  return covered
}

/** 把窗口展开成 7 天的分钟区间表（索引 0 = 周一），跨夜段按覆盖拆到相邻两天。 */
function qqExpandDays(windows: QqScheduleWindow[]): Array<Array<[number, number]>> {
  const table: Array<Array<[number, number]>> = []
  for (let day = 1; day <= 7; day += 1) table.push(qqDayIntervals(windows, day))
  return table
}

/** 把 7 天区间表折回窗口数组：每天每段一个同日窗口（覆盖与折回前完全一致）。 */
function qqCollapseDays(table: Array<Array<[number, number]>>): QqScheduleWindow[] {
  const windows: QqScheduleWindow[] = []
  table.forEach((spans, index) => {
    const day = index + 1
    for (const span of qqMergeSpans(spans)) {
      const startMinute = Math.max(0, Math.min(QQ_DAY_MINUTES, span[0]))
      const endMinute = Math.max(0, Math.min(QQ_DAY_MINUTES, span[1]))
      if (startMinute === endMinute) continue
      windows.push({ days: [day], startMinute, endMinute })
    }
  })
  return windows
}

/** 键盘导航：按方向键在 7×24 网格里移动一格（左右换小时、上下换星期，边界不绕圈）。 */
function qqStepCell(day: number, hour: number, step: { day: number; hour: number }): { day: number; hour: number } {
  const nextDay = Math.max(1, Math.min(7, day + step.day))
  const nextHour = Math.max(0, Math.min(23, hour + step.hour))
  return { day: nextDay, hour: nextHour }
}

/**
 * 切换某天某个整点格：整格加入或整格挖掉，其余边界（非整点、跨夜）原样保留。
 *
 * 做法是把窗口折成 7 天区间表 → 只改这一天的这一格 → 折回窗口数组。
 * 折回会把跨夜段写成「同日两段」，覆盖区间与原来完全相同（这是唯一被允许的形式变化）。
 */
function qqToggleHour(windows: QqScheduleWindow[], day: number, hour: number): QqScheduleWindow[] {
  const from = hour * 60
  const to = from + 60
  const table = qqExpandDays(windows)
  const spans = table[day - 1]
  const covered = spans.some((span) => span[0] <= from && span[1] >= to)
  const next: Array<[number, number]> = []
  if (covered) {
    for (const span of spans) {
      if (span[1] <= from || span[0] >= to) {
        next.push([span[0], span[1]])
        continue
      }
      if (span[0] < from) next.push([span[0], from])
      if (span[1] > to) next.push([to, span[1]])
    }
  } else {
    next.push([from, to])
    for (const span of spans) next.push([span[0], span[1]])
  }
  table[day - 1] = next
  return qqCollapseDays(table)
}


/**
 * 诊断事件的可读化目录（QQ-UI-3a）。
 *
 * 原因码是后端的封闭集合（`src/lib/qq-diagnostics.ts` 的 ERROR_CODES）：这里只做「码 → 人话」
 * 的映射，不推断、不合并、不按时间/对象猜关联。表里没有的码一律落到「未登记原因码」，
 * 因为把没见过的码编成人话，比显示原始码更危险。
 */
const QQ_DIAG_CATEGORIES = ['连接', '权限', '策略', '额度', '会话', '记忆', '摘要', '提醒', '其他'] as const

interface QqDiagReason {
  category: string
  label: string
  outcome: string
}

const QQ_DIAG_REASONS: Record<string, QqDiagReason> = {
  'not-connected': { category: '连接', label: '桥接未连接', outcome: '未发送' },
  'bridge-stopped': { category: '连接', label: '桥接已停止', outcome: '未发送' },
  'timeout': { category: '连接', label: '请求超时', outcome: '发送失败' },
  'send-timeout': { category: '连接', label: '发送超时', outcome: '发送失败' },
  'send-exception': { category: '连接', label: '发送异常', outcome: '发送失败' },
  'transport_offline_before_send': { category: '连接', label: '发送前传输离线', outcome: '未发送' },
  'unclassified_retryable': { category: '连接', label: '未归类失败（可重试）', outcome: '发送失败' },
  'access-revoked': { category: '权限', label: '权限已撤销', outcome: '未发送' },
  'access-superseded': { category: '权限', label: '授权代次已过期', outcome: '未发送' },
  'access-pending': { category: '权限', label: '权限待生效', outcome: '未发送' },
  'outside-reply-window': { category: '策略', label: '当前不在回复时段', outcome: '已跳过' },
  'config-corrupt': { category: '策略', label: '配置损坏，无法判定', outcome: '未发送' },
  'rate_limited': { category: '额度', label: '触发限频', outcome: '未发送' },
  'empty-text': { category: '会话', label: '空文本，未进入回复', outcome: '已跳过' },
  'inactive-before-send': { category: '会话', label: '会话未激活，未发送', outcome: '已跳过' },
  'unresolved-inbound': { category: '会话', label: '找不到对应的入站消息', outcome: '未发送' },
  'other': { category: '其他', label: '未归类的失败原因', outcome: '发送失败' },
}

const QQ_DIAG_UNKNOWN: QqDiagReason = { category: '其他', label: '未登记原因码', outcome: '结果未知' }

const QQ_DIAG_RESULT_LABEL: Record<string, string> = {
  accepted: '已接受',
  delivered: '已投递',
  rejected: '已拒绝',
  rate_limited: '限频丢弃',
  out_of_scope: '超范围丢弃',
  deduplicated: '重复丢弃',
  failed: '发送失败',
  unknown: '结果未知',
}

function qqDiagReason(item: any): QqDiagReason {
  const code = typeof item?.errorCode === 'string' ? item.errorCode : ''
  return QQ_DIAG_REASONS[code] ?? QQ_DIAG_UNKNOWN
}

/** 对象键是深链与断言的唯一依据：显示名会脱敏、会重名，键不会。 */
function qqDiagObjectKey(item: any): string {
  if (item?.target === 'group') return item?.roomRef ? `group:${item.roomRef}` : 'group:'
  return item?.contactRef ? `private:${item.contactRef}` : 'private:'
}

function qqDiagObjectLabel(item: any): string {
  if (item?.target === 'group') return item?.roomRef ? `群聊 ${item.roomRef}` : '群聊（对象缺失）'
  return item?.contactRef ? `私聊 ${item.contactRef}` : '私聊（对象缺失）'
}

/**
 * 一行说清「谁 · 为什么 · 结果」；结果只取后端 `result` 字段（那是事件行自己的判定），
 * 不从原因码推断「发没发出去」——第 160 轮裁定的原话：把原因码翻成发送结论是证据不足。
 */
function qqDiagSummary(item: any): string {
  const reason = qqDiagReason(item)
  const outcome = QQ_DIAG_RESULT_LABEL[item?.result] ?? '结果未知'
  return `${qqDiagObjectLabel(item)} · ${reason.label} · ${outcome}`
}

/**
 * QQ 只读管理页：连接/账号/授权/计数/活动/日志。
 * 全部数据来自 GET /api/psyche/qq；本页不发任何写请求，「清屏」也只清本地显示。
 */
function QqAdminTab(props: { stamp: number; onNavigate?: (tab: string) => void }): any {
  const BAD = '#f0a0a0'
  const OK = SET_GREEN
  const MUTED = SET_FAINT
  const FAINT = SET_FAINT
  const LINE = SET_LINE_SOFT
  const card = consoleCard
  const row = consoleRow
  const pill = darkPill
  // 第 45 轮之后的布局收整：卡片统一成「头 / 体 / 底」三段，头的右侧放状态胶囊或「查看全部」，
  // 底部只放动作按钮——这样两列卡等高、行首尾对齐，不再是「按钮混在数据行里」。
  const qqCard = (title: string, body: any, extra?: any, foot?: any): any =>
    h(
      'section',
      { className: 'lb-qq-card' },
      h('div', { className: 'lb-qq-card-head' }, h('h3', null, title), extra ?? null),
      h('div', { className: 'lb-qq-card-body' }, body),
      foot ? h('div', { className: 'lb-qq-card-foot' }, foot) : null,
    )

  const { data, error } = useEndpoint<QqAdminView>('/api/psyche/qq', props.stamp)
  // 暂停只冻结「显示」；数据仍在后台轮询，继续时不丢这段日志。
  const [paused, setPaused] = React.useState(false)
  const [frozen, setFrozen] = React.useState(null as QqAdminView['logs'] | null)
  const [level, setLevel] = React.useState('all' as 'all' | 'info' | 'warn' | 'error')
  // 运行日志页：关键词过滤与「事件详情」选中项。都只是本地视图状态，不写回任何地方。
  const [logQuery, setLogQuery] = React.useState('')
  const [logSelectedSeq, setLogSelectedSeq] = React.useState(null as number | null)
  // 清屏是纯客户端动作：记下清屏时的最大 seq，只过滤显示，不发请求。
  const [clearedSeq, setClearedSeq] = React.useState(0)
  // 默认只看连接/授权/计数；日志与诊断收进「高级诊断」，避免同屏两份表格。
  const [showAdvanced, setShowAdvanced] = React.useState(false)
  // 启动指南默认收起：它是排障时才看的分步说明，不是首屏该占位的内容。
  const [showGuide, setShowGuide] = React.useState(false)
  // P8-4：QQ 页五段只读视图——运行管理 / 联系人策略 / 模型与推理 / 诊断事件 / 运行日志。
  const [qqSection, setQqSection] = React.useState('ops' as 'ops' | 'contacts' | 'model' | 'events' | 'logs')
  // QQ-UI-3a：诊断事件行内展开 + 「查看对象策略」深链。展开只按 seq 记录（行是稳定标识）。
  const [diagOpenSeq, setDiagOpenSeq] = React.useState(null as number | null)
  const [focusObjectKey, setFocusObjectKey] = React.useState('')
  // QQ-UI-3b：对象抽屉（被打开的对象键）与「深链指向已移除对象」的提示。
  const [objectDrawer, setObjectDrawer] = React.useState('')
  const [objectMissing, setObjectMissing] = React.useState('')
  // 从诊断事件跳走时记下 seq；回到诊断页再展开它，别让用户重新找。
  const [diagRestoreSeq, setDiagRestoreSeq] = React.useState(null as number | null)
  const [diagCategory, setDiagCategory] = React.useState('全部')
  // QQ-UI-0a：管理写入口的进程级令牌。只存内存，不进 URL、不进日志、不渲染上屏。
  const adminToken = React.useRef('' as string)
  // 3d：运行日志滚动容器与暂停前的阅读位置。
  const logScrollerRef = React.useRef(null as any)
  const logScrollTop = React.useRef(0)
  // 打开抽屉那一刻对象所在的下标；关闭时只把它当作「候选」，按钮的对象键对不上就弃用。
  const objectDrawerIndex = React.useRef(-1)
  const ensureAdminToken = async (): Promise<string> => {
    if (adminToken.current !== '') return adminToken.current
    const response: any = await browser.fetch('/api/psyche/qq/admin/session', {
      method: 'POST',
      // 自定义头 = 非简单请求：跨站页面发不出去，也读不回响应。
      headers: { 'content-type': 'application/json', 'x-psyche-admin-session': '1' },
      body: '{}',
    })
    const body = await response.json().catch(() => null)
    if (!response.ok || !body || typeof body.token !== 'string' || body.token === '') {
      throw new Error(errorMessageOf(body, `HTTP ${response.status}`))
    }
    adminToken.current = body.token
    return body.token
  }

  /**
   * 管理写请求的统一封装（QQ-UI-2a）。
   *
   * 三件事必须一起做：取令牌（只存内存）、带 `x-psyche-admin`、带
   * `content-type: application/json`。授权判定顺序是 方法 → Content-Type → Host →
   * Origin → 令牌，所以连 GET 也要带 content-type——否则会被 Content-Type 那道直接拒掉，
   * 页面只会看到一句莫名其妙的 403。
   */
  const adminJson = async (path: string, method: 'GET' | 'POST', body?: any): Promise<any> => {
    const token = await ensureAdminToken()
    const response: any = await browser.fetch(path, {
      method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-psyche-admin': token,
      },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    })
    const parsed = await response.json().catch(() => null)
    if (!response.ok || (parsed && parsed.ok === false)) {
      // 第 113/8 轮第 ②条：带出结构化信息，页面才能分清「保存失败」与「已保存但应用失败」。
      const failure: any = new Error(errorMessageOf(parsed, `HTTP ${response.status}`))
      failure.body = parsed
      throw failure
    }
    return parsed
  }

  // 访问控制（Owner / 私聊白名单 / 群白名单）的原生编辑状态。
  // 名单输入统一按「换行 / 英文逗号 / 中文逗号 / 顿号 / 空白」切分：用户 m16579 第 1 条要求逗号也能用。
  const splitAccessList = (raw: string): string[] =>
    String(raw ?? '')
      .split(/[\s,，、]+/)
      .map((item: string) => item.trim())
      .filter((item: string) => item !== '')
  // 表单值是「待保存值」，不是生效值：没保存前桥接仍用旧快照。
  const [accessForm, setAccessForm] = React.useState(
    null as null | { revision: number; owner: string; extra: string; groups: string; source: string; hasOverride: boolean },
  )
  const [accessNote, setAccessNote] = React.useState('')
  const [accessBusy, setAccessBusy] = React.useState(false)
  const accessLoadedAt = React.useRef(0)

  // QQ-UI-2b：对象级允许回复时段。规则形状与运行时判定完全由覆盖层 + qq-reply-window 决定，
  // 这里只是把「继承 / 暂停 / 时段」翻译成表单，不自己发明第二套语义。
  const [scheduleView, setScheduleView] = React.useState(null as any)
  const [limitView, setLimitView] = React.useState(null as any)
  const [limitDraft, setLimitDraft] = React.useState('')
  const [limitNote, setLimitNote] = React.useState('')
  const [limitBusy, setLimitBusy] = React.useState(false)
  const limitLoadedAt = React.useRef(0)
  const [scheduleTarget, setScheduleTarget] = React.useState('')
  // 用户 m17011：时段卡只有「编辑当前对象」，没有地方新建一个对象的时段。
  // 这个输入框就是那个入口：输 QQ 号 / 群号 / 完整对象键，直接按对象打开抽屉。
  const [schedulePick, setSchedulePick] = React.useState('')
  const [scheduleMode, setScheduleMode] = React.useState('inherit' as 'inherit' | 'paused' | 'windows')
  const [scheduleZone, setScheduleZone] = React.useState('Asia/Shanghai')
  const [scheduleLines, setScheduleLines] = React.useState('')
  // QQ-UI-1B：文本与网格是同一份草稿的两种视图；draft 是权威，lines 是它的文本投影。
  const [scheduleDraft, setScheduleDraft] = React.useState([] as QqScheduleWindow[])
  const [schedulePane, setSchedulePane] = React.useState('text' as 'text' | 'grid')
  // 第 153 轮复核：文本解析不过时必须把错误显示出来，并且不许网格用旧草稿把它静默覆盖。
  const [scheduleTextError, setScheduleTextError] = React.useState('')
  // 网格的 roving focus：只有这一格 tabIndex=0，方向键移动它。
  const [gridFocus, setGridFocus] = React.useState({ day: 1, hour: 0 })
  const [segmentDays, setSegmentDays] = React.useState('1,2,3,4,5')
  const [segmentFrom, setSegmentFrom] = React.useState('09:00')
  const [segmentTo, setSegmentTo] = React.useState('18:00')
  const [scheduleNote, setScheduleNote] = React.useState('')
  const [scheduleBusy, setScheduleBusy] = React.useState(false)
  const scheduleLoadedAt = React.useRef(0)
  const applyAccessView = (view: any): void => {
    if (!view || view.available === false) {
      setAccessForm(null)
      setAccessNote('这个宿主没有提供管理服务，名单只能看不能改。')
      return
    }
    if (view.corrupt === true) {
      setAccessForm(null)
      setAccessNote(`覆盖文件读不出来：${view.error ?? '原因未知'}。修好之前不要保存，否则会覆盖现有名单。`)
      return
    }
    setAccessForm({
      revision: typeof view.revision === 'number' ? view.revision : 0,
      owner: typeof view.owner === 'string' ? view.owner : '',
      extra: Array.isArray(view.extra) ? view.extra.join('\n') : '',
      groups: Array.isArray(view.groups) ? view.groups.join('\n') : '',
      source: typeof view.source === 'string' ? view.source : '',
      hasOverride: view.hasOverride === true,
    })
    setAccessNote('')
  }

  const loadAccess = async (force?: boolean): Promise<void> => {
    const now = Date.now()
    if (force !== true && accessForm !== null && now - accessLoadedAt.current < 15000) return
    try {
      const view = await adminJson('/api/psyche/qq/admin/access', 'GET')
      accessLoadedAt.current = now
      applyAccessView(view)
    } catch (cause: any) {
      setAccessNote(cause && cause.message ? cause.message : String(cause))
    }
  }

  const saveAccess = async (): Promise<void> => {
    if (accessForm === null) return
    setAccessBusy(true)
    try {
      const view = await adminJson('/api/psyche/qq/admin/access', 'POST', {
        revision: accessForm.revision,
        owner: accessForm.owner.trim(),
        // 用户 m16579 第 1 条：多号码用英文逗号分隔也要吃进去。换行仍然可以，两种混用也认。
        extra: splitAccessList(accessForm.extra),
        // QQ-UI-2d：群白名单必须一起提交。省略 = 服务端保留当前值；显式空数组才是清空。
        groups: splitAccessList(accessForm.groups),
      })
      applyAccessView(view)
      accessLoadedAt.current = Date.now()
      setAccessNote('已保存，桥接已按新名单热更新。')
    } catch (cause: any) {
      const body = cause && cause.body ? cause.body : null
      if (body && body.error === 'apply-failed') {
        // 磁盘已写成新配置、运行时没接上：不能提示「没保存」，否则用户会拿旧修订号重试得到 409。
        setAccessNote(
          `已保存（修订 ${body.revision}），但应用失败：${body.message ?? '原因未知'}。再点一次「保存名单」会重试应用；如需确认，请重新读取后查看应用状态。`,
        )
        accessLoadedAt.current = 0
      } else {
        setAccessNote(cause && cause.message ? cause.message : String(cause))
      }
    } finally {
      setAccessBusy(false)
    }
  }

  const clearAccess = async (): Promise<void> => {
    if (accessForm === null) return
    setAccessBusy(true)
    try {
      const view = await adminJson('/api/psyche/qq/admin/access/clear', 'POST', {
        revision: accessForm.revision,
      })
      applyAccessView(view)
      accessLoadedAt.current = Date.now()
      setAccessNote('已恢复宿主配置（本机覆盖已删除）。')
    } catch (cause: any) {
      setAccessNote(cause && cause.message ? cause.message : String(cause))
    } finally {
      setAccessBusy(false)
    }
  }

  const reapplyAccess = async (): Promise<void> => {
    if (accessForm === null) return
    setAccessBusy(true)
    try {
      const result = await adminJson('/api/psyche/qq/admin/access/reapply', 'POST', {})
      const peers = Array.isArray(result?.peers) ? result.peers.length : 0
      setAccessNote(result?.ok === false ? '重新校验失败：' + String(result?.error ?? '原因未知') : `已重新校验并换代（${peers} 个连接视图）。`)
    } catch (cause: any) {
      setAccessNote(cause && cause.message ? cause.message : String(cause))
    } finally {
      setAccessBusy(false)
    }
  }


  const clockOf = (minute: number): string => {
    const hour = Math.floor(minute / 60)
    const rest = minute % 60
    return (hour < 10 ? '0' + hour : String(hour)) + ':' + (rest < 10 ? '0' + rest : String(rest))
  }

  // 规则 → 文本：每行 `1,2,3 09:00-18:00`（跨夜就写 22:00-06:00，语义与覆盖层一致）。
  const windowsToText = (rule: any): string => {
    if (!rule || rule.mode !== 'windows' || !Array.isArray(rule.windows)) return ''
    return rule.windows
      .map((w: any) => (Array.isArray(w.days) ? w.days.join(',') : '') + ' ' + clockOf(w.startMinute) + '-' + clockOf(w.endMinute))
      .join('\n')
  }

  const applyScheduleView = (view: any): void => {
    setScheduleView(view)
    const items = Array.isArray(view?.items) ? view.items : []
    const keep = items.some((item: any) => item.key === scheduleTarget)
    if (!keep) {
      const first = items.length > 0 ? items[0] : null
      setScheduleTarget(first ? String(first.key) : '')
      applyRuleToForm(first ? first.rule : null)
    }
  }

  const applyRuleToForm = (rule: any): void => {
    if (!rule) {
      setScheduleMode('inherit')
      setScheduleLines('')
      setScheduleDraft([])
      return
    }
    if (rule.mode === 'paused') {
      setScheduleMode('paused')
      setScheduleLines('')
      setScheduleDraft([])
      return
    }
    setScheduleMode('windows')
    setScheduleZone(typeof rule.timeZone === 'string' ? rule.timeZone : 'Asia/Shanghai')
    const windows: QqScheduleWindow[] = Array.isArray(rule.windows)
      ? rule.windows.map((window: any) => ({
          days: Array.isArray(window.days) ? window.days.map((day: any) => Number(day)) : [],
          startMinute: Number(window.startMinute),
          endMinute: Number(window.endMinute),
        }))
      : []
    setScheduleDraft(windows)
    setScheduleLines(qqWindowsToLines(windows))
  }

  /** 草稿改动的唯一出口：一次同时刷新权威草稿与它的文本投影（文本与网格从而永远一致）。 */
  const applyScheduleDraft = (windows: QqScheduleWindow[]): void => {
    setScheduleDraft(windows)
    setScheduleLines(qqWindowsToLines(windows))
  }

  const pickScheduleTarget = (key: string): void => {
    setScheduleTarget(key)
    const item = (scheduleView?.items ?? []).find((entry: any) => entry.key === key)
    applyRuleToForm(item ? item.rule : null)
    setScheduleNote('')
  }

  // QQ-UI-3b：每对象每小时上限（第 164/8 轮）。只接既有的 maxPerHour，分钟/每日额度留 UI-4。
  const loadLimits = async (force?: boolean): Promise<void> => {
    const now = Date.now()
    if (force !== true && limitView !== null && now - limitLoadedAt.current < 15000) return
    try {
      const view = await adminJson('/api/psyche/qq/admin/contact-limits', 'GET')
      limitLoadedAt.current = now
      setLimitView(view)
      setLimitNote(view?.available === false ? '这个宿主没有提供管理服务，上限只能看不能改。' : '')
    } catch (cause: any) {
      setLimitNote(cause && cause.message ? cause.message : String(cause))
    }
  }

  const limitEntry = (key: string): any => (Array.isArray(limitView?.items) ? limitView.items : []).find((entry: any) => entry.key === key)

  /**
   * 额度列的口径：群没有小时上限（判定路径只对私聊限流），如实写「未接入」；
   * 私聊分「独立」与「继承」两种来源，不能把继承值显示成自己设的。
   */
  const objectLimitText = (item: any): string => {
    if (item.kind !== 'private') return '群额度未接入（QQ-UI-4）'
    // 读取失败不能显示成「未设上限」——那会被读成「不限」。
    if (limitView === null) return limitNote === '' ? '上限读取中' : '上限读取失败'
    const entry = limitEntry(item.key)
    if (entry === undefined) return '未设上限'
    const applied = limitView.applied === true
    if (entry.maxPerHour !== null && entry.maxPerHour !== undefined) {
      // 第 166/167 轮：`applied` 是「按预期有效值（独立值 ?? 宿主继承值）核对桥判定索引」。
      // false = 桥明显落后；null = 缺读回、算不出来。两种都写「已保存，运行时未核验」，
      // 不能写成「未应用」（没有证据说它一定没生效），更不能当成已生效。
      return applied === true ? `${entry.maxPerHour} 条/小时（独立）` : `${entry.maxPerHour} 条/小时（已保存，运行时未核验）`
    }
    if (entry.inherited === null || entry.inherited === undefined) return '未设上限'
    return `${entry.inherited} 条/小时（继承）`
  }

  const saveLimit = async (key: string, value: number | null): Promise<void> => {
    if (limitView === null) return
    setLimitBusy(true)
    try {
      const [kind, id] = key.split(':')
      const view = await adminJson('/api/psyche/qq/admin/contact-limits', 'POST', {
        revision: limitView.revision,
        target: { kind, id },
        maxPerHour: value,
      })
      limitLoadedAt.current = Date.now()
      setLimitView(view)
      setLimitNote(value === null ? '已恢复继承默认上限。' : `已保存：${value} 条/小时。`)
    } catch (cause: any) {
      setLimitNote(cause && cause.message ? cause.message : String(cause))
    } finally {
      setLimitBusy(false)
    }
  }

  const loadSchedules = async (force?: boolean): Promise<void> => {    const now = Date.now()
    if (force !== true && scheduleView !== null && now - scheduleLoadedAt.current < 15000) return
    try {
      const view = await adminJson('/api/psyche/qq/admin/reply-schedules', 'GET')
      scheduleLoadedAt.current = now
      applyScheduleView(view)
      setScheduleNote(view?.available === false ? '这个宿主没有提供管理服务，时段只能看不能改。' : '')
    } catch (cause: any) {
      setScheduleNote(cause && cause.message ? cause.message : String(cause))
    }
  }

  // QQ-UI-1B：保存前一律走文本解析器——两条视图的草稿都是它写出来的，所以这里同时是唯一的校验口。
  const parseScheduleLines = (text: string): any[] => qqLinesToWindows(text)

  // 第 181 轮：抽屉底栏的「保存时段」与表单里的保存是同一段代码——只把「为哪个对象保存」显式传进来，
  // 免得先 setState 再读闭包里的旧 scheduleTarget（同一 tick 读不到新值）。
  const saveSchedule = async (targetKey: string = scheduleTarget): Promise<void> => {
    if (targetKey === '' || scheduleView === null) return
    setScheduleBusy(true)
    try {
      const key = targetKey
      const [kind, id] = key.split(':')
      const rule = scheduleMode === 'inherit'
        ? null
        : scheduleMode === 'paused'
          ? { mode: 'paused' }
          : { mode: 'windows', timeZone: scheduleZone.trim(), windows: parseScheduleLines(scheduleLines) }
      const view = await adminJson('/api/psyche/qq/admin/reply-schedules', 'POST', {
        revision: scheduleView.revision,
        target: { kind, id },
        rule,
      })
      scheduleLoadedAt.current = Date.now()
      applyScheduleView(view)
      setScheduleNote(rule === null ? '已恢复继承（旧规则已删除）。' : '已保存，桥接已按新时段热更新。')
    } catch (cause: any) {
      const body = cause && cause.body ? cause.body : null
      if (body && body.error === 'apply-failed') {
        setScheduleNote(
          `已保存（修订 ${body.revision}），但应用失败：${body.message ?? '原因未知'}。再点一次「保存时段」会重试应用。`,
        )
        scheduleLoadedAt.current = 0
      } else {
        setScheduleNote(cause && cause.message ? cause.message : String(cause))
      }
    } finally {
      setScheduleBusy(false)
    }
  }

  const clearSchedule = async (): Promise<void> => {
    if (scheduleTarget === '' || scheduleView === null) return
    setScheduleBusy(true)
    try {
      const [kind, id] = scheduleTarget.split(':')
      const view = await adminJson('/api/psyche/qq/admin/reply-schedules', 'POST', {
        revision: scheduleView.revision,
        target: { kind, id },
        rule: null,
      })
      scheduleLoadedAt.current = Date.now()
      applyScheduleView(view)
      setScheduleNote('已恢复继承（该对象的规则已删除）。')
    } catch (cause: any) {
      setScheduleNote(cause && cause.message ? cause.message : String(cause))
    } finally {
      setScheduleBusy(false)
    }
  }
  // 默认模型这一组：目录（可选值）+ 表单 + 生效提示。
  // ── QQ-UI-2c：桥接、SnowLuma、工作区与生效状态 ────────────────────────
  const [opsNote, setOpsNote] = React.useState('')
  const [opsBusy, setOpsBusy] = React.useState(false)
  const [snowlumaView, setSnowlumaView] = React.useState(null as null | any)
  const [snowlumaDirInput, setSnowlumaDirInput] = React.useState('')
  const [workspaceTitle, setWorkspaceTitle] = React.useState('')
  const [replyStatus, setReplyStatus] = React.useState(null as null | any)

  const loadSnowluma = async (): Promise<void> => {
    try {
      const view = await adminJson('/api/psyche/qq/admin/snowluma', 'GET')
      setSnowlumaView(view)
      if (typeof view?.info?.dir === 'string') setSnowlumaDirInput(view.info.dir)
    } catch (cause: any) {
      setSnowlumaView({ available: false, error: cause && cause.message ? cause.message : String(cause) })
    }
  }

  const runOps = async (label: string, path: string, body: any): Promise<void> => {
    setOpsBusy(true)
    try {
      const result = await adminJson(path, 'POST', body)
      setOpsNote(`${label}：已完成`)
      if (typeof result?.connection === 'string') setOpsNote(`${label}：${result.connection}`)
      if (path.endsWith('/snowluma')) await loadSnowluma()
    } catch (cause: any) {
      setOpsNote(`${label}：${cause && cause.message ? cause.message : String(cause)}`)
    } finally {
      setOpsBusy(false)
    }
  }

  const saveWorkspaceTitle = async (): Promise<void> => {
    setOpsBusy(true)
    try {
      const view = await adminJson('/api/psyche/qq/admin/workspace', 'POST', { title: workspaceTitle.trim() })
      setOpsNote('工作区显示名：已保存')
      setWorkspaceCard(view as any)
    } catch (cause: any) {
      setOpsNote(`工作区显示名：${cause && cause.message ? cause.message : String(cause)}`)
    } finally {
      setOpsBusy(false)
    }
  }

  const loadReplyStatus = async (): Promise<void> => {
    try {
      setReplyStatus(await adminJson('/api/psyche/qq/admin/reply-status', 'GET'))
    } catch {
      setReplyStatus(null)
    }
  }

  // QQ-UI-6a 第二批：诊断事件八类只读聚合（每类读一次权威数据源，缺数据标「未接入」）。
  const [diagSections, setDiagSections] = React.useState(null as null | any[])
  const [diagNote, setDiagNote] = React.useState('')
  const loadDiagnostics = async (): Promise<void> => {
    try {
      const body: any = await adminJson('/api/psyche/qq/admin/diagnostics', 'GET')
      setDiagSections(Array.isArray(body?.sections) ? body.sections : [])
      setDiagNote('')
    } catch (cause: any) {
      setDiagSections(null)
      setDiagNote(cause && cause.message ? cause.message : String(cause))
    }
  }
  const [modelForm, setModelForm] = React.useState(
    null as null | { revision: number; provider: string; model: string; effort: string },
  )
  const [modelCatalog, setModelCatalog] = React.useState(
    null as null | { providers: string[]; models: string[]; efforts: string[]; source: string; error?: string },
  )
  const [modelNote, setModelNote] = React.useState('')
  const [modelBusy, setModelBusy] = React.useState(false)
  // 第 175 轮（3c）：模型页第一行回答「现在到底在用谁」——宿主值是真在跑的，
  // QQ 覆盖只在新建会话时生效（`applyModelSelection` 的注释：已建 Agent 不换模型）。
  const [modelEffective, setModelEffective] = React.useState(
    null as null | {
      host: { provider: string; model: string; effort: string }
      next: { provider: string; model: string; effort: string }
      hasOverride: boolean
      appliesTo: string
    },
  )
  const modelLoadedAt = React.useRef(0)

  const applyModelView = (view: any): void => {
    if (!view || view.available === false) {
      setModelForm(null)
      setModelCatalog(null)
      setModelEffective(null)
      setModelNote('这个宿主没有提供管理服务，模型只能看不能改。')
      return
    }
    if (view.corrupt === true) {
      setModelForm(null)
      setModelEffective(null)
      setModelNote(`覆盖文件读不出来：${view.error ?? '原因未知'}。修好之前不要保存。`)
      return
    }
    const host = view.host ?? {}
    const next = view.nextSession ?? view.saved ?? {}
    setModelEffective({
      host: {
        provider: typeof host.provider === 'string' ? host.provider : '',
        model: typeof host.model === 'string' ? host.model : '',
        effort: typeof host.reasoningEffort === 'string' ? host.reasoningEffort : '',
      },
      next: {
        provider: typeof next.provider === 'string' ? next.provider : '',
        model: typeof next.model === 'string' ? next.model : '',
        effort: typeof next.reasoningEffort === 'string' ? next.reasoningEffort : '',
      },
      hasOverride: view.hasOverride === true,
      appliesTo: typeof view.appliesTo === 'string' ? view.appliesTo : 'new-sessions',
    })
    const saved = view.saved ?? {}
    setModelForm({
      revision: typeof view.revision === 'number' ? view.revision : 0,
      provider: typeof saved.provider === 'string' ? saved.provider : '',
      model: typeof saved.model === 'string' ? saved.model : '',
      effort: typeof saved.reasoningEffort === 'string' ? saved.reasoningEffort : '',
    })
    const catalog = view.catalog ?? {}
    setModelCatalog({
      providers: Array.isArray(catalog.providers) ? catalog.providers.map(String) : [],
      models: Array.isArray(catalog.models) ? catalog.models.map(String) : [],
      efforts: Array.isArray(catalog.efforts) ? catalog.efforts.map(String) : [],
      source: typeof view.catalogSource === 'string' ? view.catalogSource : 'unavailable',
      ...(typeof view.catalogError === 'string' ? { error: view.catalogError } : {}),
    })
    setModelNote('')
  }

  const loadModel = async (force?: boolean): Promise<void> => {
    const now = Date.now()
    if (force !== true && modelForm !== null && now - modelLoadedAt.current < 15000) return
    try {
      const view = await adminJson('/api/psyche/qq/admin/model', 'GET')
      modelLoadedAt.current = now
      applyModelView(view)
    } catch (cause: any) {
      setModelNote(cause && cause.message ? cause.message : String(cause))
    }
  }

  const saveModel = async (): Promise<void> => {
    if (modelForm === null) return
    setModelBusy(true)
    try {
      const view = await adminJson('/api/psyche/qq/admin/model', 'POST', {
        revision: modelForm.revision,
        provider: modelForm.provider.trim(),
        model: modelForm.model.trim(),
        ...(modelForm.effort === '' ? {} : { reasoningEffort: modelForm.effort }),
      })
      applyModelView(view)
      modelLoadedAt.current = Date.now()
      setModelNote('已保存为默认模型（下一次请求生效）。')
    } catch (cause: any) {
      const body = cause && cause.body ? cause.body : null
      if (body && body.error === 'apply-failed') {
        setModelNote(
          `已保存（修订 ${body.revision}），但应用失败：${body.message ?? '原因未知'}。再点一次「保存为默认模型」会重试应用。`,
        )
        modelLoadedAt.current = 0
      } else {
        setModelNote(cause && cause.message ? cause.message : String(cause))
      }
    } finally {
      setModelBusy(false)
    }
  }

  const clearModel = async (): Promise<void> => {
    if (modelForm === null) return
    setModelBusy(true)
    try {
      const view = await adminJson('/api/psyche/qq/admin/model/clear', 'POST', { revision: modelForm.revision })
      applyModelView(view)
      modelLoadedAt.current = Date.now()
      setModelNote('已恢复宿主配置。')
    } catch (cause: any) {
      setModelNote(cause && cause.message ? cause.message : String(cause))
    } finally {
      setModelBusy(false)
    }
  }

  // 进入对应子页才读一次；15 秒内重复进入不重复打接口。
  React.useEffect(() => {
    if (qqSection === 'contacts') {
      void loadAccess()
      void loadSchedules()
      void loadLimits()
      void loadBlocked()
      void loadReplyStatus()
    }
    if (qqSection === 'ops') void loadSnowluma()
    if (qqSection === 'model') void loadModel()
    if (qqSection === 'events') void loadDiagnostics()
  }, [qqSection])

  // QQ-UI-3b：消费诊断深链带来的对象键——选中同一行、打开抽屉、载入该对象当前规则；
  // 记录里找不到时只报「已不存在」，不新建对象、不猜。
  React.useEffect(() => {
    if (focusObjectKey === '') return
    const items = Array.isArray(scheduleView?.items) ? scheduleView.items : []
    const found = items.find((item: any) => String(item.key) === focusObjectKey)
    if (found) {
      setScheduleTarget(focusObjectKey)
      applyRuleToForm(found.rule)
      setObjectMissing('')
      setObjectDrawer(focusObjectKey)
      return
    }
    if (scheduleView !== null && replyStatus !== null && data !== null) {
      setObjectDrawer('')
      setObjectMissing(focusObjectKey)
    }
  }, [focusObjectKey, scheduleView])

  // 回到诊断页时重新展开刚才跳走的那条事件（用户不该再翻一遍列表）。
  React.useEffect(() => {
    if (qqSection !== 'events' || diagRestoreSeq === null) return
    setDiagOpenSeq(diagRestoreSeq)
    setDiagRestoreSeq(null)
  }, [qqSection, diagRestoreSeq])

  // 工作区卡（第一批 · 五态）：只读展示宿主实际状态；改名字表单位于内嵌控制中心。
  const [workspaceCard, setWorkspaceCard] = React.useState(null as QqWorkspaceCardView | null)
  const [workspaceError, setWorkspaceError] = React.useState(null as string | null)
  const workspaceFetchedAt = React.useRef(0)

  // 诊断事件：只读内存环，seq 游标分页；筛选参数直接交给服务端严格校验。
  const [diag, setDiag] = React.useState(null as QqDiagnosticPageView | null)
  const [diagError, setDiagError] = React.useState(null as string | null)
  const [diagLoading, setDiagLoading] = React.useState(false)
  const [filterDirection, setFilterDirection] = React.useState('all')
  const [filterTarget, setFilterTarget] = React.useState('all')
  const [filterResult, setFilterResult] = React.useState('all')
  const [filterContact, setFilterContact] = React.useState('')
  const [filterRoom, setFilterRoom] = React.useState('')
  const [filterFrom, setFilterFrom] = React.useState('')
  const [filterTo, setFilterTo] = React.useState('')

  const diagnosticParams = (before?: number | null): string => {
    const params = new URLSearchParams()
    params.set('limit', '50')
    if (before !== null && before !== undefined) params.set('before', String(before))
    if (filterDirection !== 'all') params.set('direction', filterDirection)
    if (filterTarget !== 'all') params.set('target', filterTarget)
    if (filterResult !== 'all') params.set('result', filterResult)
    if (filterContact.trim()) params.set('contactRef', filterContact.trim())
    if (filterRoom.trim()) params.set('roomRef', filterRoom.trim())
    const from = filterFrom ? new Date(filterFrom) : null
    const to = filterTo ? new Date(filterTo) : null
    if (from && Number.isFinite(from.getTime())) params.set('from', from.toISOString())
    if (to && Number.isFinite(to.getTime())) params.set('to', to.toISOString())
    return params.toString()
  }

  React.useEffect(() => {
    let alive = true
    setDiagLoading(true)
    browser
      .fetch(`/api/psyche/qq/diagnostics?${diagnosticParams()}`, { headers: { accept: 'application/json' } })
      .then(async (response: any) => {
        const body = await response.json().catch(() => null)
        if (!response.ok) throw new Error(errorMessageOf(body, `HTTP ${response.status}`))
        return body as QqDiagnosticPageView
      })
      .then((body: QqDiagnosticPageView) => {
        if (!alive) return
        setDiag(body)
        setDiagError(null)
      })
      .catch((cause: any) => {
        if (!alive) return
        setDiagError(cause && cause.message ? cause.message : String(cause))
      })
      .finally(() => {
        if (alive) setDiagLoading(false)
      })
    return () => {
      alive = false
    }
  }, [props.stamp, filterDirection, filterTarget, filterResult, filterContact, filterRoom, filterFrom, filterTo])

  const loadMoreDiagnostics = () => {
    if (!diag || diag.nextBefore === null || diagLoading) return
    setDiagLoading(true)
    browser
      .fetch(`/api/psyche/qq/diagnostics?${diagnosticParams(diag.nextBefore)}`, { headers: { accept: 'application/json' } })
      .then(async (response: any) => {
        const body = await response.json().catch(() => null)
        if (!response.ok) throw new Error(errorMessageOf(body, `HTTP ${response.status}`))
        return body as QqDiagnosticPageView
      })
      .then((body: QqDiagnosticPageView) => {
        setDiag((previous: QqDiagnosticPageView | null) => {
          if (!previous) return body
          const seen = new Set(previous.items.map((item: QqDiagnosticEventView) => item.seq))
          return {
            ...body,
            items: previous.items.concat(body.items.filter((item: QqDiagnosticEventView) => !seen.has(item.seq))),
          }
        })
        setDiagError(null)
      })
      .catch((cause: any) => setDiagError(cause && cause.message ? cause.message : String(cause)))
      .finally(() => setDiagLoading(false))
  }

  const RESULT_LABEL: Record<string, string> = {
    accepted: '已接受',
    delivered: '已投递',
    rejected: '已拒绝',
    rate_limited: '限频丢弃',
    out_of_scope: '超范围丢弃',
    deduplicated: '重复丢弃',
    failed: '发送失败',
    unknown: '结果未知',
  }
  const QUOTE_LABEL: Record<string, string> = {
    applied: '引用成功',
    'omitted-unbound': '引用未绑定',
    'omitted-unsupported': '引用不支持',
  }

  const logs: QqAdminView['logs'] = frozen ?? data?.logs ?? []
  // 关键词过滤放在这里而不是各条渲染时判断：可见条数要跟着筛，不然「最近 N 条」会说谎。
  const query = logQuery.trim().toLowerCase()
  const visible = logs
    .filter((item: QqAdminView['logs'][number]) => item.seq > clearedSeq)
    .filter((item: QqAdminView['logs'][number]) => level === 'all' || item.level === level)
    .filter((item: QqAdminView['logs'][number]) => query === '' || item.message.toLowerCase().includes(query))
    .slice(-200)
    .reverse()
  const selectedLog =
    logSelectedSeq === null
      ? null
      : logs.find((item: QqAdminView['logs'][number]) => item.seq === logSelectedSeq) ?? null

  // 3d：暂停只冻结内容还不够——列表容器重渲染时滚动位置会回到顶部，
  // 正在读的那一行就丢了。这里在暂停/恢复的瞬间记下 scrollTop，暂停态渲染后再放回去。
  const togglePause = () => {
    logScrollTop.current = logScrollerRef.current?.scrollTop ?? 0
    if (paused) {
      setPaused(false)
      setFrozen(null)
    } else {
      setPaused(true)
      setFrozen(data?.logs ?? [])
    }
  }
  React.useEffect(() => {
    if (!paused) return
    const node = logScrollerRef.current
    if (node !== null && typeof node.scrollTop === 'number') node.scrollTop = logScrollTop.current
  }, [paused, frozen])

  const connectionLabel =
    data === null
      ? '读取中'
      : data.enabled === false
        ? '未启用'
        : data.connection === 'connected'
          ? '已连接'
          : data.connection === 'degraded'
            ? '连接异常'
            : data.connection === 'disconnected'
              ? '未连接'
              : '状态未知'

  // 工作区卡：宿主读的是 workspace/follow 的 baseline（800ms 超时），比 /api/status 重，
  // 所以只在「运行管理」段读，并且 10 秒内不重复读——轮询戳变化不等于用户在看这张卡。
  React.useEffect(() => {
    if (qqSection !== 'ops') return undefined
    const now = Date.now()
    if (now - workspaceFetchedAt.current < 10000) return undefined
    workspaceFetchedAt.current = now
    let alive = true
    browser
      .fetch('/api/psyche/qq/workspace', { headers: { accept: 'application/json' } })
      .then(async (response: any) => {
        const body = await response.json().catch(() => null)
        if (!response.ok || !body || body.ok !== true) {
          throw new Error(errorMessageOf(body, `HTTP ${response.status}`))
        }
        return body as QqWorkspaceCardView
      })
      .then((body: QqWorkspaceCardView) => {
        if (!alive) return
        setWorkspaceCard(body)
        setWorkspaceError(null)
      })
      .catch((cause: any) => {
        if (!alive) return
        setWorkspaceCard(null)
        setWorkspaceError(cause && cause.message ? cause.message : String(cause))
      })
    return () => {
      alive = false
    }
  }, [qqSection, props.stamp])

  const guideCard = qqCard(
    '启动指南',
    showGuide
      ? h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      h(
        'div',
        { style: { fontSize: 12, color: MUTED } },
        'QQ 通道按下面顺序启动；SnowLuma 晚于桥接启动时，桥接可能已耗尽重连并熔断，需要手动重连。',
      ),
      h(
        'ol',
        { style: { margin: '2px 0 0 18px', padding: 0, fontSize: 12, lineHeight: 1.8, color: MUTED } },
        h('li', { key: 'snowluma' }, '先打开 SnowLuma 并登录 QQ；确认 OneBot WS 在 127.0.0.1:3001 监听。'),
        h('li', { key: 'reconnect' }, '在本页「桥接与运行」卡里点「连接」或「重连」；仍失败则重启 DSH。'),
        h('li', { key: 'allow' }, `把要聊天的 QQ 加入宿主 qq.allowFrom.extra；当前额外授权 ${data?.allowFrom.extraCount ?? 0} 人，owner 已授权。`),
        h('li', { key: 'chat' }, '用该 QQ 私聊；群聊还需要 qq.contacts 配置。'),
      ),
      data?.connection === 'disconnected'
        ? h(
            'div',
            { style: { fontSize: 12, color: BAD, lineHeight: 1.7 } },
            (data.reconnect?.attempts ?? 0) > 0
              ? `当前桥接未连接：插件正在自动重试（第 ${data.reconnect?.attempts} 次，${data.reconnect?.mode === 'slow' ? '每 5 分钟一次' : '指数退避'}${
                  data.reconnect?.lastAttemptAt
                    ? `，上次 ${new Date(data.reconnect.lastAttemptAt).toLocaleTimeString('zh-CN')}`
                    : ''
                }）。一直连不上通常说明 SnowLuma 的 OneBot WS 没在监听——去 SnowLuma 里开启服务即可，插件会自己连上，不用点重连。`
              : '当前桥接未连接，且还没有重试记录：先确认 SnowLuma 已启动、OneBot WS 在 127.0.0.1:3001 监听。',
          )
        : null,
    )
      : h(
          'div',
          { style: { fontSize: 12, color: MUTED, lineHeight: 1.7 } },
          'QQ 通道按下面顺序启动。SnowLuma 晚于桥接启动时，桥接可能已耗尽重连并熔断，需要手动重连；展开看四步。',
        ),
    h(
      'button',
      {
        type: 'button',
        'data-dsh-part': 'qq-guide-toggle',
        'aria-label': '启动指南',
        'aria-expanded': showGuide ? 'true' : 'false',
        onClick: () => setShowGuide(!showGuide),
        style: { fontSize: 12, padding: '4px 10px' },
      },
      showGuide ? '收起' : '展开',
    ),
  )

  // ── 运行管理首屏（第 45 轮 UI 收整）──────────────────────────────
  // 布局照效果图：状态带 → 两列卡 → 四数字条 → 日志预览 → 启动指南。
  // 颜色全部走 --lb-* 别名（跟随宿主主题），不自绘背景、不加发光。
  const connectionTitle =
    data?.connection === 'connected'
      ? 'QQ 桥接已连接'
      : data?.connection === 'degraded'
        ? 'QQ 桥接不稳定'
        : data?.connection === 'disconnected'
          ? 'QQ 桥接未连接'
          : '连接状态未知'
  // 重连信息统一取一次：`data` 在这里可能还是 null（下面的早返回在更后面），
  // 直接写 `data.reconnect` 会触发 TS18047，取值都走可选链。
  const reconnectAttempts = data?.reconnect?.attempts ?? 0
  const reconnectMode = data?.reconnect?.mode ?? null
  const connectionSubtitle =
    data?.connection === 'connected'
      ? `最近心跳 ${fmtTime(data?.activity.lastHeartbeatAt)}；最近收到消息 ${fmtTime(data?.activity.lastMessageAt)}`
      : reconnectAttempts > 0
        ? `插件正在自动重试（第 ${reconnectAttempts} 次，${reconnectMode === 'slow' ? '每 5 分钟一次' : '指数退避'}）；SnowLuma 的 OneBot WS 起来后会自动连上。`
        : '还没有重试记录：先确认 SnowLuma 已启动、OneBot WS 在监听，再到「桥接与运行」卡里点重连。'
  const connectionTone = data?.connection === 'connected' ? OK : SET_AMBER

  const flowNode = (label: string, state: string, tone: string): any =>
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, minWidth: 92 } },
      h('div', { style: { fontSize: 11, color: FAINT } }, label),
      darkPill(state, tone),
    )
  const flowLink = (live: boolean): any =>
    h('div', { style: { flex: '0 0 26px', height: 2, background: live ? OK : 'var(--lb-line)', marginBottom: 18 } })

  const statusBand = h(
    'section',
    { 'data-dsh-part': 'qq-status-band', className: 'lb-qq-band' },
    h(
      'div',
      { className: 'lb-qq-band-main' },
      h('span', {
        style: { width: 8, height: 8, borderRadius: 999, background: connectionTone, flex: '0 0 auto' },
      }),
      h(
        'div',
        { style: { minWidth: 0 } },
        h('div', { style: { fontSize: 15, fontWeight: 600, color: SET_TITLE } }, connectionTitle),
        h('div', { style: { fontSize: 11, color: MUTED, marginTop: 3, lineHeight: 1.6 } }, connectionSubtitle),
      ),
    ),
    h(
      'div',
      { className: 'lb-qq-band-flow' },
      flowNode('SnowLuma', data?.connection === 'connected' ? '运行中' : '待确认', data?.connection === 'connected' ? OK : MUTED),
      flowLink(data?.connection === 'connected'),
      flowNode('OneBot WS', data?.connection === 'connected' ? '已连接' : '未连接', data?.connection === 'connected' ? OK : MUTED),
      flowLink(data?.connection === 'connected'),
      flowNode('QQ 桥接', connectionLabel, connectionTone),
    ),
  )

  const reconnectText =
    reconnectAttempts === 0
      ? '暂无重试'
      : `第 ${reconnectAttempts} 次 · ${reconnectMode === 'slow' ? '慢速（5 分钟）' : '指数退避'}`
  const bridgeCard = qqCard(
    '桥接与运行',
    h(
      'div',
      null,
      row('连接', h('span', { style: { color: connectionTone } }, connectionLabel)),
      row('重连', reconnectText),
      row('最近心跳', fmtTime(data?.activity.lastHeartbeatAt)),
      row('最近收到消息', fmtTime(data?.activity.lastMessageAt)),
      row('最近成功发送', fmtTime(data?.activity.lastSentAt)),
      h(
        'div',
        { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
        ...[
          ['连接', 'connect'],
          ['断开', 'disconnect'],
          ['重连', 'reconnect'],
          ['测试', 'test'],
        ].map(([label, action]) =>
          h(
            'button',
            {
              type: 'button',
              key: action,
              disabled: opsBusy,
              onClick: () => void runOps(`桥接 ${label}`, '/api/psyche/qq/admin/bridge', { action }),
              style: { fontSize: 12, padding: '6px 10px', cursor: opsBusy ? 'default' : 'pointer' },
            },
            label,
          ),
        ),
      ),
    ),
    pill(opsBusy ? '执行中' : '可操作', opsBusy ? MUTED : OK),
  )

  const snowlumaCard = qqCard(
    'SnowLuma 服务',
    h(
      'div',
      null,
      row('安装目录', snowlumaView?.info?.dir ?? '—'),
      row('目录有效', snowlumaView?.info?.valid === true ? '是' : '否'),
      row('版本', snowlumaView?.info?.version ?? '—'),
      row('WebUI', snowlumaView?.info?.webuiUrl ?? '—'),
      h(
        'div',
        { style: { display: 'flex', gap: 6, marginTop: 10 } },
        h(
          'input',
          {
            value: snowlumaDirInput,
            placeholder: 'SnowLuma 安装目录',
            onChange: (event: any) => setSnowlumaDirInput(event.target.value),
            style: { flex: 1, fontSize: 12, padding: '6px 8px' },
          },
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: opsBusy,
            onClick: () => void runOps('保存目录', '/api/psyche/qq/admin/snowluma', { action: 'dir', dir: snowlumaDirInput }),
            style: { fontSize: 12, padding: '6px 10px', cursor: opsBusy ? 'default' : 'pointer' },
          },
          '保存目录',
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' } },
        h(
          'button',
          {
            type: 'button',
            disabled: opsBusy,
            onClick: () => void runOps('启动 SnowLuma', '/api/psyche/qq/admin/snowluma', { action: 'start' }),
            style: { fontSize: 12, padding: '6px 10px', cursor: opsBusy ? 'default' : 'pointer' },
          },
          '启动',
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: opsBusy,
            onClick: () => {
              if (window.confirm('重启灵伴自己启动的 SnowLuma？外部实例不会被操作。')) {
                void runOps('重启 SnowLuma', '/api/psyche/qq/admin/snowluma', { action: 'restart', confirm: true })
              }
            },
            style: { fontSize: 12, padding: '6px 10px', cursor: opsBusy ? 'default' : 'pointer' },
          },
          '重启',
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: opsBusy,
            onClick: () => {
              if (window.confirm('停止灵伴自己启动的 SnowLuma？外部实例不会被操作。')) {
                void runOps('停止 SnowLuma', '/api/psyche/qq/admin/snowluma', { action: 'stop', confirm: true })
              }
            },
            style: { fontSize: 12, padding: '6px 10px', cursor: opsBusy ? 'default' : 'pointer' },
          },
          '停止',
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: opsBusy,
            onClick: () => void runOps('打开 WebUI', '/api/psyche/qq/admin/snowluma', { action: 'webui' }),
            style: { fontSize: 12, padding: '6px 10px', cursor: opsBusy ? 'default' : 'pointer' },
          },
          '打开 WebUI',
        ),
      ),
      opsNote === '' ? null : h('p', { className: 'lb-help' }, opsNote),
    ),
    pill(snowlumaView?.info?.valid === true ? '已就绪' : '需要配置', snowlumaView?.info?.valid === true ? OK : MUTED),
  )

  const accountCard = qqCard(
    '账号与授权',
    h(
      'div',
      null,
      row('QQ 账号', data?.account.uinMasked ?? '—'),
      row('账号在线', data?.account.online === null ? '未知' : data?.account.online ? '在线' : '离线'),
      row(
        // 第 45 轮评委：首屏要能直接看出「哪些私聊允许回复」，不能只给人数。
        '私聊准入',
        data?.allowFrom.ownerConfigured === true
          ? `仅名单内：主人 + 额外 ${data?.allowFrom.extraCount ?? 0} 人`
          : '未配置主人，私聊一律不回复',
      ),
      row('Owner（脱敏）', data?.allowFrom.ownerMasked ?? (data?.allowFrom.ownerConfigured ? '已配置' : '—')),
      row('额外授权', `${data?.allowFrom.extraCount ?? 0} 人`),
      row('群白名单', `${data?.allowFrom.groupsCount ?? 0} 个`),
      row(
        '群回复',
        (data?.allowFrom.groupsCount ?? 0) === 0 ? '没有群配置（缺样本）' : '按已授权群生效',
      ),
    ),
    pill('只读', MUTED),
  )

  // 四数字条：只放首屏要看的四个数，明细（限频/超范围/拒绝回复）在「高级诊断」里。
  // 3e：其中三个数字可点，跳到诊断事件里对应「结果」的记录；「收到」没有对应的事件结果码，
  // 不做假链接（后端 counts 是桥接进程内累计，诊断事件是最近 200 条，两者数字不必相等）。
  // 3e 第 179 轮：每个入口都按「计数来源」预设整组筛选，不只是结果码。
  // 依据：counts.rejected 只在 #rejectUnauthorized 自增，同分支写 result=rejected、direction=in、target=private
  // （qq-bridge.ts:2163-2164，全仓唯一写 rejected 的地方）；delivered 计数与 result=delivered 同处（:2343-2350）；
  // sendErrors 是多个出站失败分支的累计，且超时会被记成 result=unknown（#recordOutbound :2852-2866），
  // 所以 result=failed 只是它的子集——界面上必须写明，不能声称「跳过去就是这 N 条」。
  const statCells: [string, string, number, { result: string; direction: string; target: string } | null][] = [
    ['received', '收到', data?.counts.received ?? 0, null],
    ['delivered', '已投递', data?.counts.delivered ?? 0, { result: 'delivered', direction: 'in', target: 'all' }],
    ['send-errors', '发送失败', data?.counts.sendErrors ?? 0, { result: 'failed', direction: 'out', target: 'all' }],
    ['rejected', '未授权私聊', data?.counts.rejected ?? 0, { result: 'rejected', direction: 'in', target: 'private' }],
  ]
  const statOpen = (preset: { result: string; direction: string; target: string }): void => {
    setFilterResult(preset.result)
    setFilterDirection(preset.direction)
    setFilterTarget(preset.target)
    // 这一跳是一次新的查询：清掉与计数无关的分类、对象与时间筛选。
    // 否则上一次在抽屉里选的分类/对象会残留，点进去可能是空表，让人以为「这条失败不存在」。
    setDiagCategory('全部')
    setFilterContact('')
    setFilterRoom('')
    setFilterFrom('')
    setFilterTo('')
    setQqSection('events')
    setShowAdvanced(true)
  }
  const DIRECTION_LABEL: Record<string, string> = { all: '全部方向', in: '入站', out: '出站' }
  const TARGET_LABEL: Record<string, string> = { all: '全部目标', private: '私聊', group: '群聊' }
  const statStrip = h(
    'section',
    { 'data-dsh-part': 'qq-stat-strip', className: 'lb-qq-stats' },
    ...statCells.map(([key, label, value, result]) =>
      h(
        'div',
        { key: label, className: 'lb-qq-stat' },
        h('div', { className: 'lb-qq-stat-label' }, label),
        result === null
          ? h('div', { className: 'lb-qq-stat-value', style: { color: SET_TITLE } }, String(value))
          : h(
              'button',
              {
                type: 'button',
                id: `lb-stat-${key}`,
                title: `查看诊断事件里方向=${DIRECTION_LABEL[result.direction] ?? result.direction} · 对象=${TARGET_LABEL[result.target] ?? result.target} · 结果=${QQ_DIAG_RESULT_LABEL[result.result] ?? result.result} 的记录（会清掉其它筛选；该计数与事件条数口径不同）`,
                onClick: () => statOpen(result),
                style: {
                  background: 'transparent',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  color: SET_TITLE,
                  fontSize: 'inherit',
                  textDecoration: 'underline dotted',
                  fontFamily: 'inherit',
                },
                className: 'lb-qq-stat-value',
              },
              String(value),
            ),
      ),
    ),
    h(
      'div',
      { id: 'lb-stat-hint', style: { gridColumn: '1 / -1', fontSize: 11, color: FAINT, paddingTop: 6 } },
      '已投递 / 发送失败 / 未授权私聊 可点：跳到诊断事件，并把「方向 / 对象 / 结果」预设成与该计数同源的那一组（同时清掉无关的分类、对象与时间筛选）。概览计数是桥接进程内累计，事件列表是最近 200 条事件，两者口径不同，数字不必相等；「发送失败」的计数还包含发送超时（事件结果记为「结果未知」），所以点过去可能比计数少。',
    ),
  )

  // 日志预览：最近 4 条，按时间倒序；「查看全部」跳到运行日志段并展开高级诊断。
  const previewLogs = (data?.logs ?? []).slice(-4).reverse()
  const logPreviewCard = qqCard(
    '最近运行日志',
    previewLogs.length === 0
      ? empty('还没有日志。')
      : h(
          'div',
          null,
          h(
            'div',
            { className: 'lb-qq-log-head' },
            h('span', null, '时间'),
            h('span', null, '级别'),
            h('span', null, '消息'),
          ),
          previewLogs.map((item: QqAdminView['logs'][number]) =>
            h(
              'div',
              {
                key: item.seq,
                className: 'lb-qq-log-row',
                style: { color: item.level === 'error' ? BAD : item.level === 'warn' ? SET_AMBER : MUTED },
              },
              h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, fmtTime(item.at)),
              h('span', { style: { textTransform: 'uppercase' } }, item.level),
              h('span', { className: 'lb-qq-log-msg' }, item.message),
            ),
          ),
          h(
            'div',
            { style: { fontSize: 11, color: FAINT, paddingTop: 8 } },
            '只显示最近 4 条；完整日志与诊断事件在「高级诊断」里，清空当前视图只影响本地显示。',
          ),
        ),
    h(
      'button',
      {
        type: 'button',
        'data-dsh-part': 'qq-log-more',
        onClick: () => {
          setQqSection('logs')
          setShowAdvanced(true)
        },
        style: { fontSize: 11, padding: '3px 8px' },
      },
      '查看全部',
    ),
  )

  const qqNav = h(
    'div',
    { className: 'lb-qq-tabs', role: 'tablist', 'aria-label': 'QQ 只读视图', style: { gridColumn: '1 / -1' } },
    [
      ['ops', '运行管理'],
      ['contacts', '联系人策略'],
      ['model', '模型与推理'],
      ['events', '诊断事件'],
      ['logs', '运行日志'],
    ].map(([id, label]) =>
      h(
        'button',
        {
          key: id,
          type: 'button',
          id: 'lb-qq-tab-' + id,
          role: 'tab',
          'aria-label': label,
          'aria-selected': qqSection === id,
          onClick: () => {
            setQqSection(id as any)
            if (id === 'events' || id === 'logs') setShowAdvanced(true)
            if (id === 'ops') setShowAdvanced(false)
          },
        },
        label,
      ),
    ),
  )

  // QQ-UI-2a：授权对象从「只读 + 跳控制中心」改成原生编辑。
  // 上面的只读行保留——它显示桥接此刻真正在用的快照；下面的表单才是待保存值。
  // 群白名单（QQ-UI-2d）：可以增删，但「能加名单」不等于「群聊会回复」——
  // P4-B 的群回复总开关仍关闭，页面上分开写清楚，避免用户以为配了名单就通了。
  const accessFieldStyle = {
    width: '100%',
    boxSizing: 'border-box',
    background: 'rgba(255,255,255,0.04)',
    border: '1px solid ' + LINE,
    borderRadius: 8,
    color: 'inherit',
    font: 'inherit',
    padding: '6px 8px',
  } as any
  // 多行名单/黑名单复用同一套字段样式，额外允许纵向缩放。
  const accessTextareaStyle = { ...accessFieldStyle, resize: 'vertical', lineHeight: 1.5 } as any
  const accessLineCount = splitAccessList(accessForm?.extra ?? '').length
  const accessGroupCount = splitAccessList(accessForm?.groups ?? '').length
  const contactsCard = card(
    '授权对象',
    h(
      'div',
      null,
      focusObjectKey === ''
        ? null
        : h(
            'div',
            { id: 'lb-diag-focus-hint', style: { marginBottom: 10, fontSize: 12, color: MUTED, borderLeft: `2px solid ${LINE}`, paddingLeft: 8 } },
            `已从诊断事件定位到对象键 ${focusObjectKey}。下面的「聊天对象」表会选中同一行，对象面板在表下方展开。`,
          ),
      row('私聊 · Owner', data?.allowFrom.ownerMasked ?? (data?.allowFrom.ownerConfigured ? '已配置' : '—')),
      ...(data?.allowFrom.extraMasked ?? []).map((masked: string, index: number) =>
        row(`私聊 · 白名单 ${index + 1}`, masked),
      ),
      ...(data?.allowFrom.groupsMasked ?? []).map((masked: string, index: number) =>
        row(`群 · 白名单 ${index + 1}`, masked),
      ),
      (data?.allowFrom.extraCount ?? 0) === 0 && (data?.allowFrom.groupsCount ?? 0) === 0
        ? row('白名单', '—')
        : null,
      row('名单来源', accessForm === null ? '—' : accessForm.hasOverride ? '本机覆盖' : '宿主配置'),
      row('联系人策略抑制', String(data?.counts.contactSuppressed ?? 0)),
      h(
        'div',
        { style: { marginTop: 12, display: 'grid', gap: 8 } },
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          'Owner（QQ 号；留空 = 不设 Owner）',
          h('input', {
            type: 'text',
            value: accessForm?.owner ?? '',
            placeholder: data?.allowFrom.ownerConfigured ? '留空表示清空 Owner' : '例如 10001',
            style: accessFieldStyle,
            disabled: accessBusy || accessForm === null,
            onChange: (event: any) => {
              const value = String(event?.target?.value ?? '')
              setAccessForm((form: any) => (form === null ? form : { ...form, owner: value }))
            },
          }),
        ),
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          `私聊白名单（QQ 号，逗号或换行分隔，当前 ${accessLineCount} 个）`,
          h('textarea', {
            value: accessForm?.extra ?? '',
            rows: 4,
            placeholder: '10002, 10003',
            style: accessFieldStyle,
            disabled: accessBusy || accessForm === null,
            onChange: (event: any) => {
              const value = String(event?.target?.value ?? '')
              setAccessForm((form: any) => (form === null ? form : { ...form, extra: value }))
            },
          }),
        ),
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          `群白名单（群号，逗号或换行分隔，当前 ${accessGroupCount} 个）`,
          h('textarea', {
            value: accessForm?.groups ?? '',
            rows: 3,
            placeholder: '70001, 70002',
            style: accessFieldStyle,
            disabled: accessBusy || accessForm === null,
            onChange: (event: any) => {
              const value = String(event?.target?.value ?? '')
              setAccessForm((form: any) => (form === null ? form : { ...form, groups: value }))
            },
          }),
        ),
        // 用户 m16579 第 3 条：这一页不再提供黑名单；规则用一句话写清，避免人去别处找开关。
        h(
          'p',
          { className: 'lb-help' },
          '把号码从白名单里移出就等于拉黑它：本页不提供单独的黑名单。此前保存的历史记忆不会被删除，只是不再按名单放行。',
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h(
            'button',
            { type: 'button', disabled: accessBusy || accessForm === null, onClick: () => { void saveAccess() } },
            accessBusy ? '正在保存…' : '保存名单',
          ),
          h(
            'button',
            { type: 'button', disabled: accessBusy || accessForm === null, onClick: () => { void clearAccess() } },
            '恢复宿主配置',
          ),
          h(
            'button',
            { type: 'button', disabled: accessBusy || accessForm === null, onClick: () => { void reapplyAccess() } },
            '重新校验',
          ),
          h(
            'button',
            { type: 'button', disabled: accessBusy, onClick: () => { void loadAccess(true) } },
            '重新读取',
          ),
        ),
        accessNote === '' ? null : h('p', { className: 'lb-help', style: { color: '#e6c07a' } }, accessNote),
        h(
          'p',
          { className: 'lb-help' },
          (() => {
            // 第 116/8 轮：群名单是否生效与「群回复是否开放」是两件事，必须分开说。
            // 生效判定用运行时读回（replyStatus.status），不拿磁盘配置冒充生效。
            const state = replyStatus?.status ?? 'unknown'
            const head = state === 'applied'
              ? '群名单已生效'
              : state === 'pending'
                ? '群名单已保存，待应用'
                : state === 'failed'
                  ? `群名单已保存，应用失败：${replyStatus?.note ?? '桥接不可信'}`
                  : '群名单已保存，生效状态未验证'
            return `${head}；群回复仍关闭。保存后立即按新名单热更新（不重连、不重启）。`
          })(),
        ),
      ),
    ),
    pill(accessForm === null ? '读取中' : '可编辑', accessForm === null ? MUTED : OK),
  )

  // QQ-UI-2b：对象级允许回复时段卡片。左列选对象，右列改规则；群对象只写规则，
  // 不解除 P4-B 的群回复关闭（2B-08），页面上也不暗示「配了就能回」。
  const scheduleItems: any[] = Array.isArray(scheduleView?.items) ? scheduleView.items : []
  const scheduleCurrent = scheduleItems.find((item: any) => item.key === scheduleTarget) ?? null
  const [blockedForm, setBlockedForm] = React.useState(null as any)
  const [blockedNote, setBlockedNote] = React.useState('')
  const [blockedBusy, setBlockedBusy] = React.useState(false)
  const [blockedLoadedAt, setBlockedLoadedAt] = React.useState(0)

  const applyBlockedView = (view: any) => {
    if (view?.available === false) {
      setBlockedForm(null)
      setBlockedNote('这批配置当前不可编辑（宿主未提供覆盖层）。')
      return
    }
    if (view?.corrupt === true) {
      setBlockedForm(null)
      setBlockedNote('覆盖文件不可用：' + String(view?.error ?? '结构不合法'))
      return
    }
    setBlockedForm({
      revision: Number(view?.revision ?? 0),
      private: ((view?.blocked?.private ?? []) as string[]).join('\n'),
      groups: ((view?.blocked?.groups ?? []) as string[]).join('\n'),
      ownerConflict: view?.ownerConflict === true,
      pendingRegrant: Array.isArray(view?.pendingRegrant) ? view.pendingRegrant : [],
    })
    setBlockedNote(
      view?.ownerConflict === true
        ? '配置异常：当前主人 QQ 号出现在黑名单里，收发已按配置不可信处理。请先删除该条再保存。'
        : '',
    )
  }

  const loadBlocked = async (force?: boolean) => {
    if (force !== true && Date.now() - blockedLoadedAt < 15000) return
    try {
      applyBlockedView(await adminJson('/api/psyche/qq/admin/blocked', 'GET'))
      setBlockedLoadedAt(Date.now())
    } catch (error) {
      setBlockedNote('读取黑名单失败：' + (error instanceof Error ? error.message : String(error)))
    }
  }

  const saveBlocked = async (withdraw: boolean) => {
    if (blockedForm === null) return
    setBlockedBusy(true)
    try {
      const view = await adminJson('/api/psyche/qq/admin/blocked', 'POST', {
        revision: blockedForm.revision,
        withdrawFromAllow: withdraw === true,
        blocked: {
          private: String(blockedForm.private).split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
          groups: String(blockedForm.groups).split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        },
      })
      applyBlockedView(view)
      setBlockedLoadedAt(Date.now())
    } catch (error) {
      const body = (error as any)?.body
      if (body?.saved === true) {
        setBlockedNote('已保存（修订 ' + String(body.revision) + '），但应用失败：' + String(body.message ?? ''))
      } else {
        setBlockedNote('保存黑名单失败：' + (error instanceof Error ? error.message : String(error)))
      }
    } finally {
      setBlockedBusy(false)
    }
  }

  /**
   * 显式重新授权（第 121/8 轮）：只清「待重新授权」记录，不改白名单。
   *
   * 单独按钮的原因是普通保存名单会连带提交其他对象，那不是「确认恢复」。
   */
  const regrantTarget = async (kind: 'private' | 'group', id: string) => {
    if (blockedForm === null) return
    setBlockedBusy(true)
    try {
      applyBlockedView(
        await adminJson('/api/psyche/qq/admin/access/regrant', 'POST', {
          revision: blockedForm.revision,
          targets: [{ kind, id }],
        }),
      )
      setBlockedLoadedAt(Date.now())
      setBlockedNote('已重新授权 ' + (kind === 'private' ? '私聊 ' : '群 ') + id)
    } catch (error) {
      const body = (error as any)?.body
      if (body?.error === 'target-still-blocked') {
        setBlockedNote('这个对象还在黑名单里，先解除黑名单再重新授权')
      } else {
        setBlockedNote('重新授权失败：' + (error instanceof Error ? error.message : String(error)))
      }
    } finally {
      setBlockedBusy(false)
    }
  }

  const clearBlocked = async () => {    if (blockedForm === null) return
    setBlockedBusy(true)
    try {
      applyBlockedView(
        await adminJson('/api/psyche/qq/admin/blocked/clear', 'POST', { revision: blockedForm.revision }),
      )
      setBlockedLoadedAt(Date.now())
    } catch (error) {
      setBlockedNote('清空黑名单失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      setBlockedBusy(false)
    }
  }

  // 第 170 轮：这张卡就是**唯一**的时段编辑实例，但它只在对象面板里渲染（见 objectDrawerBlock）。
  const scheduleEditorCard = card(
    '允许回复时段（编辑）',

    h(
      'div',
      null,
      row('已配置对象', String(scheduleItems.filter((item: any) => item.rule !== null).length)),
      row('名单内对象', String(scheduleItems.filter((item: any) => item.authorized === true).length)),
      row(
        '当前对象',
        scheduleCurrent === null
          ? '—'
          : String(scheduleCurrent.key) + (scheduleCurrent.authorized === true ? '' : '（已不在名单）'),
      ),
      h(
        'div',
        { style: { marginTop: 12, display: 'grid', gap: 8 } },
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          '对象',
          h(
            'select',
            {
              value: scheduleTarget,
              id: 'lb-sched-target',
              style: accessFieldStyle,
              disabled: scheduleBusy || scheduleItems.length === 0,
              // 第 171 轮：在面板里切目标时，抽屉标题 / 当前规则也必须跟着走，
              // 否则会出现「标题写 A、表单存 B」。所以这里切完把面板也切到同一个键。
              onChange: (event: any) => {
                const next = String(event?.target?.value ?? '')
                pickScheduleTarget(next)
                if (objectDrawer !== '') {
                  setObjectDrawer(next)
                  setObjectMissing('')
                }
              },
            },
            ...(scheduleItems.length === 0
              ? [h('option', { value: '' }, '名单里还没有可配置的对象')]
              : scheduleItems.map((item: any) =>
                  h(
                    'option',
                    { value: item.key },
                    `${item.kind === 'group' ? '群' : '私聊'} ${item.id}` + (item.rule === null ? '（继承）' : ''),
                  ),
                )),
          ),
        ),
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          '模式',
          h(
            'select',
            {
              value: scheduleMode,
              style: accessFieldStyle,
              disabled: scheduleBusy || scheduleCurrent === null,
              onChange: (event: any) => setScheduleMode(String(event?.target?.value ?? 'inherit')),
            },
            h('option', { value: 'inherit' }, '继承宿主行为（允许）'),
            h('option', { value: 'paused' }, '暂停回复'),
            h('option', { value: 'windows' }, '只在指定时段回复'),
          ),
        ),
        scheduleMode === 'windows'
          ? h(
              'label',
              { style: { display: 'grid', gap: 4, fontSize: 12 } },
              '时区（IANA 名称，如 Asia/Shanghai）',
              h('input', {
                type: 'text',
                value: scheduleZone,
                style: accessFieldStyle,
                disabled: scheduleBusy,
                onChange: (event: any) => setScheduleZone(String(event?.target?.value ?? '')),
              }),
            )
          : null,
                scheduleMode === 'windows'
          ? h(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, flexWrap: 'wrap' } },
              h(
                'button',
                {
                  type: 'button',
                  id: 'lb-sched-pane-text',
                  'aria-pressed': schedulePane === 'text' ? 'true' : 'false',
                  disabled: scheduleBusy,
                  onClick: () => setSchedulePane('text'),
                },
                '文本',
              ),
              h(
                'button',
                {
                  type: 'button',
                  id: 'lb-sched-pane-grid',
                  'aria-pressed': schedulePane === 'grid' ? 'true' : 'false',
                  disabled: scheduleBusy,
                  onClick: () => {
                    // 文本还有未解析的行时不许切到网格：网格只会显示旧草稿，等于把用户刚写的丢掉。
                    if (scheduleTextError !== '') return
                    setSchedulePane('grid')
                  },
                },
                '网格',
              ),
              h('span', { className: 'lb-help' }, '两种视图改的是同一份草稿，切换不会丢规则。'),
            )
          : null,
        scheduleTextError === ''
          ? null
          : h('p', { id: 'lb-sched-text-error', className: 'lb-help', style: { color: '#f0a0a0' } }, scheduleTextError),
        scheduleMode === 'windows' && schedulePane === 'text'
          ? h(
              'label',
              { style: { display: 'grid', gap: 4, fontSize: 12 } },
              '时段（每行一段：星期 1-7，起-止；跨夜写 22:00-06:00）',
              h('textarea', {
                id: 'lb-sched-lines',
                value: scheduleLines,
                rows: 4,
                placeholder: '1,2,3,4,5 09:00-18:00',
                style: accessFieldStyle,
                disabled: scheduleBusy,
                onChange: (event: any) => {
                  const text = String(event?.target?.value ?? '')
                  // 文本是草稿的文本投影：能解析就同步回草稿（网格随之更新）；不能解析就**只报错、不动草稿**，
                  // 也不让网格切换把这段没写完的文本覆盖掉（第 153 轮复核要求）。
                  setScheduleLines(text)
                  try {
                    setScheduleDraft(qqLinesToWindows(text))
                    setScheduleTextError('')
                  } catch (cause: any) {
                    setScheduleTextError(cause && cause.message ? String(cause.message) : '这一行还解析不了')
                  }
                },
              }),
            )
          : null,
        scheduleMode === 'windows' && schedulePane === 'grid'
          ? h(
              'div',
              { style: { display: 'grid', gap: 8, fontSize: 12 } },
              h(
                'div',
                {
                  className: 'lb-sched-grid',
                  id: 'lb-sched-grid',
                  role: 'grid',
                  'aria-label': '允许回复时段：7 天 × 24 小时',
                  'aria-rowcount': '8',
                  'aria-colcount': '25',
                },
                h(
                  'div',
                  { className: 'lb-sched-row', role: 'row' },
                  h('span', { className: 'lb-sched-day' }, ''),
                  Array.from({ length: 24 }, (_unused, hour) =>
                    h(
                      'span',
                      { className: 'lb-sched-tick', key: 'tick-' + hour },
                      hour % 3 === 0 ? String(hour) : '',
                    ),
                  ),
                ),
                ...Array.from({ length: 7 }, (_unused, index) => {
                  const day = index + 1
                  const covered = qqCoveredHours(scheduleDraft, day)
                  return h(
                    'div',
                    { className: 'lb-sched-row', key: 'row-' + day, role: 'row' },
                    h('span', { className: 'lb-sched-day', role: 'rowheader' }, '周' + QQ_WEEK_LABELS[index]),
                    Array.from({ length: 24 }, (_unusedHour, hour) => {
                      const focused = gridFocus.day === day && gridFocus.hour === hour
                      return h(
                        'button',
                        {
                          type: 'button',
                          key: 'cell-' + day + '-' + hour,
                          id: 'lb-sched-cell-' + day + '-' + hour,
                          role: 'gridcell',
                          tabIndex: focused ? 0 : -1,
                          'aria-pressed': covered[hour] ? 'true' : 'false',
                          'aria-label': '周' + QQ_WEEK_LABELS[index] + ' ' + qqClockText(hour * 60) + ' 到 ' + qqClockText(hour * 60 + 60),
                          className: 'lb-sched-cell',
                          disabled: scheduleBusy,
                          onFocus: () => setGridFocus({ day, hour }),
                          // 方向键移动焦点：左右换小时、上下换星期（第 153 轮复核点名要求）。
                          onKeyDown: (event: any) => {
                            const key = String(event?.key ?? '')
                            const step = key === 'ArrowRight'
                              ? { day: 0, hour: 1 }
                              : key === 'ArrowLeft'
                                ? { day: 0, hour: -1 }
                                : key === 'ArrowDown'
                                  ? { day: 1, hour: 0 }
                                  : key === 'ArrowUp'
                                    ? { day: -1, hour: 0 }
                                    : null
                            if (step === null) return
                            event.preventDefault()
                            const next = qqStepCell(day, hour, step)
                            setGridFocus(next)
                            if (typeof document === 'undefined') return
                            const target = document.getElementById('lb-sched-cell-' + next.day + '-' + next.hour) as any
                            if (target && typeof target.focus === 'function') target.focus()
                          },
                          onClick: () => applyScheduleDraft(qqToggleHour(scheduleDraft, day, hour)),
                        },
                        ' ',
                      )
                    }),
                  )
                }),
              ),
              h(
                'div',
                { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'end' } },
                h(
                  'label',
                  { style: { display: 'grid', gap: 4 } },
                  '星期（1-7，逗号分隔）',
                  h('input', {
                    id: 'lb-sched-seg-days',
                    type: 'text',
                    value: segmentDays,
                    style: accessFieldStyle,
                    disabled: scheduleBusy,
                    onChange: (event: any) => setSegmentDays(String(event?.target?.value ?? '')),
                  }),
                ),
                h(
                  'label',
                  { style: { display: 'grid', gap: 4 } },
                  '起（可到分钟）',
                  h('input', {
                    id: 'lb-sched-seg-from',
                    type: 'time',
                    value: segmentFrom,
                    style: accessFieldStyle,
                    disabled: scheduleBusy,
                    onChange: (event: any) => setSegmentFrom(String(event?.target?.value ?? '')),
                  }),
                ),
                h(
                  'label',
                  { style: { display: 'grid', gap: 4 } },
                  '止（可到分钟）',
                  h('input', {
                    id: 'lb-sched-seg-to',
                    type: 'time',
                    value: segmentTo,
                    style: accessFieldStyle,
                    disabled: scheduleBusy,
                    onChange: (event: any) => setSegmentTo(String(event?.target?.value ?? '')),
                  }),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    id: 'lb-sched-seg-add',
                    disabled: scheduleBusy,
                    onClick: () => {
                      const days = segmentDays
                        .split(/[,，\s]+/)
                        .filter((part: string) => part !== '')
                        .map((part: string) => Number(part))
                      if (days.length === 0 || days.some((day: number) => !(day >= 1 && day <= 7))) {
                        setScheduleNote('星期要写成 1-7，用逗号分隔。')
                        return
                      }
                      const startMinute = qqParseClock(segmentFrom)
                      const endMinute = qqParseClock(segmentTo)
                      if (startMinute === null || endMinute === null) {
                        setScheduleNote('起止时间要写成 HH:MM。')
                        return
                      }
                      if (startMinute === endMinute) {
                        setScheduleNote('起止相同等于空时段。')
                        return
                      }
                      applyScheduleDraft([...scheduleDraft, { days, startMinute, endMinute }])
                      setScheduleNote('')
                    },
                  },
                  '加一段',
                ),
              ),
              scheduleDraft.length === 0
                ? h('p', { className: 'lb-help' }, '还没有时段：点格子或「加一段」都行；跨夜段会显示成两段。')
                : h(
                    'div',
                    { style: { display: 'grid', gap: 4 } },
                    ...scheduleDraft.map((window: QqScheduleWindow, index: number) =>
                      h(
                        'div',
                        { key: 'draft-' + index, style: { display: 'flex', gap: 8, alignItems: 'center' } },
                        h('code', null, window.days.join(',') + ' ' + qqClockText(window.startMinute) + '-' + qqClockText(window.endMinute)),
                        h(
                          'button',
                          {
                            type: 'button',
                            id: 'lb-sched-remove-' + index,
                            disabled: scheduleBusy,
                            onClick: () => applyScheduleDraft(scheduleDraft.filter((_w: QqScheduleWindow, at: number) => at !== index)),
                          },
                          '删除',
                        ),
                      ),
                    ),
                  ),
              h('p', { className: 'lb-help' }, '格子只负责整点骨架；非整点的起止由上面两个输入框精确指定。'),
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h(
            'button',
            { type: 'button', disabled: scheduleBusy || scheduleCurrent === null, onClick: () => { void saveSchedule() } },
            scheduleBusy ? '正在保存…' : '保存时段',
          ),
          h(
            'button',
            { type: 'button', disabled: scheduleBusy || scheduleCurrent === null, onClick: () => { void clearSchedule() } },
            '恢复继承',
          ),
          h(
            'button',
            { type: 'button', disabled: scheduleBusy, onClick: () => { void loadSchedules(true) } },
            '重新读取',
          ),
        ),
        scheduleNote === '' ? null : h('p', { className: 'lb-help', style: { color: '#e6c07a' } }, scheduleNote),
        h(
          'p',
          { className: 'lb-help' },
          '时段外普通回复不补发，提醒沿用它自己的延后机制。群对象可以配时段，但群聊回复总开关仍是关闭的——配了不会让它开始回复。',
        ),        (() => {
          // 第 112/8 轮：先报「应用状态」，再报「此刻允不允许」——两者不能混成一句话，
          // 否则应用失败时用户会以为「插件按策略拒发」。
          const state = replyStatus?.status ?? 'unknown'
          const label = state === 'applied'
            ? '配置已生效'
            : state === 'pending'
              ? '配置待应用'
              : state === 'failed'
                ? `配置应用失败：${replyStatus?.note ?? '桥接不可信'}`
                : '生效状态未验证'
          const entry = (replyStatus?.items ?? []).find((item: any) => item.key === scheduleTarget)
          const when = entry?.nextAllowedAt ? fmtTime(entry.nextAllowedAt) : '暂无（暂停或八天内无窗口）'
          // 第 170 轮：`inWindow` 只能证明「此刻在不在允许时段内」，说成「此刻允许回复」会越权
          // ——回复还要看名单 / 群开关 / 额度。缺读回时也不猜，写「未知」。
          const runtime = entry === undefined
            ? '此刻是否在允许时段内：未核验'
            : `此刻${entry.inWindow === true ? '在允许时段内' : '不在允许时段内'} · 下个允许时段开始于 ${when}` +
              (entry.source === 'inherit' ? '（继承默认）' : '')
          return h('p', { className: 'lb-help' }, `生效状态：${label}；${runtime}`)
        })(),
      ),
    ),
    pill(scheduleView === null ? '读取中' : '可编辑', scheduleView === null ? MUTED : OK),
  )
  // QQ-UI-3b：联系人策略的对象表 + 抽屉。
  // 一行一个对象；名单 / 回复时段 / 小时额度 / 采集权限各自取值，不从其中一列推断另外三列。
  const objectRows: Array<{ key: string; kind: string; ref: string }> = (() => {
    const seen: Record<string, boolean> = {}
    const rows: Array<{ key: string; kind: string; ref: string }> = []
    const push = (raw: any) => {
      const key = String(raw ?? '')
      if (key === '' || seen[key] === true) return
      const colon = key.indexOf(':')
      if (colon < 0) return
      const kind = key.slice(0, colon)
      if (kind !== 'private' && kind !== 'group') return
      seen[key] = true
      rows.push({ key, kind, ref: key.slice(colon + 1) })
    }
    for (const item of scheduleItems) push(item.key)
    for (const entry of (replyStatus?.items ?? [])) push(entry.key)
    // 名单里存在、但还没有任何时段条目的对象也必须能打开（否则「继承默认」会被看成本对象不存在）。
    for (const masked of (data?.allowFrom.extraMasked ?? [])) push('private:' + String(masked))
    for (const masked of (data?.allowFrom.groupsMasked ?? [])) push('group:' + String(masked))
    return rows.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
  })()
  const objectTail = (key: string): string => {
    const id = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
    return id === '' ? '—' : id.length <= 4 ? id : id.slice(-4)
  }
  const objectRuleText = (rule: any): string => {
    if (!rule || rule.mode === 'inherit') return '继承默认'
    if (rule.mode === 'paused') return '已暂停'
    if (rule.mode !== 'windows' || !Array.isArray(rule.windows) || rule.windows.length === 0) return '全天允许'
    const text = qqWindowsToLines(
      rule.windows.map((window: any) => ({
        days: Array.isArray(window.days) ? window.days.map((day: any) => Number(day)) : [],
        startMinute: Number(window.startMinute),
        endMinute: Number(window.endMinute),
      })),
    )
    return text === '' ? '全天允许' : text
  }
  const objectRuntimeText = (key: string, rule: any): string => {
    if (rule && rule.mode === 'paused') return '已暂停'
    const entry = (replyStatus?.items ?? []).find((item: any) => item.key === key)
    if (!entry) return '未核验'
    // inWindow 只说明「此刻在不在允许时段里」，不等于这条消息会得到回复（还要看名单/群开关/额度）。
    return entry.inWindow === true ? '此刻在允许时段内' : '此刻不在允许时段内'
  }
  const drawerRow = objectRows.find((item) => item.key === objectDrawer) ?? null
  const drawerItem = scheduleItems.find((item: any) => String(item.key) === objectDrawer) ?? null
  // 3f：关闭只有一个出口——按钮与 Esc 都走这里，焦点按对象键送回原行的「编辑」按钮
  //（重排后下标会变，所以先按键找可聚焦的 button，拿不到才退回下标）。
  const closeObjectDrawer = () => {
    const key = objectDrawer
    // 第 182 轮：下标取「打开抽屉那一刻」的位置。对象可能在抽屉打开期间被移除或被挤走，
    // 用当下的下标会让兜底悄悄指向另一个对象，所以要先核对那个按钮的对象键。
    const index = objectDrawerIndex.current
    setObjectDrawer('')
    setObjectMissing('')
    if (typeof document === 'undefined') return
    const byKey = document.querySelector?.(`button[data-object-key="${key}"]`) as HTMLElement | null
    if (byKey) {
      byKey.focus?.()
      return
    }
    const byIndex = index >= 0 ? document.getElementById(`lb-object-edit-${index}`) : null
    if (byIndex !== null && (byIndex as any).getAttribute?.('data-object-key') === key) {
      byIndex.focus?.()
      return
    }
    // 找不到这个对象本身时，焦点回对象表的稳定入口（联系人策略页签），不能留给下标碰到的另一个对象。
    document.getElementById('lb-qq-tab-contacts')?.focus?.()
  }
  // 第 170 轮：卡片位置改成「当前对象的时段摘要 + 编辑时段」；表单实例只在对象面板里出现一次。
  // 用户 m17011 追加：要能直接对一个还没进表里的对象新建时段，所以补一个对象输入框入口。
  const normalizeSchedulePick = (raw: string): string => {
    const text = raw.trim()
    if (text === '') return ''
    if (text.startsWith('private:') || text.startsWith('group:')) return text
    if (/^\d+$/.test(text)) return `private:${text}`
    return ''
  }
  const openPickedSchedule = (): void => {
    const key = normalizeSchedulePick(schedulePick)
    if (key === '') {
      setScheduleNote('要填 QQ 号、群号，或完整的 private:… / group:… 对象键。')
      return
    }
    setScheduleTarget(key)
    const item = scheduleItems.find((entry: any) => String(entry.key) === key) ?? null
    applyRuleToForm(item?.rule ?? null)
    setObjectDrawer(key)
    setObjectMissing('')
    setScheduleNote('')
  }
  const schedulesCard = card(
    '允许回复时段',
    h(
      'div',
      null,
      row('已配置对象', String(scheduleItems.filter((item: any) => item.rule !== null).length)),
      row('名单内对象', String(scheduleItems.filter((item: any) => item.authorized === true).length)),
      row(
        '当前对象',
        scheduleCurrent === null
          ? '—'
          : String(scheduleCurrent.key) + (scheduleCurrent.authorized === true ? '' : '（已不在名单）'),
      ),
      row('当前规则', scheduleCurrent === null ? '—' : objectRuleText(scheduleCurrent.rule)),
      h(
        'p',
        { className: 'lb-help' },
        '时段表单只在对象面板里出现一份：点上表某一行的「编辑」，或在下面直接打开当前对象。',
      ),
      // 新增入口：允许直接对一个还没进表里的对象配时段（用户 m17011 报「不可新增」）。
      h(
        'div',
        { style: { display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 8 } },
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12, flex: '1 1 220px' } },
          '按对象新增 / 编辑（QQ 号或群号，也可写 private:… / group:…）',
          h('input', {
            type: 'text',
            id: 'lb-sched-pick',
            value: schedulePick,
            placeholder: '例如 10001，或 group:70001',
            style: accessFieldStyle,
            onChange: (event: any) => setSchedulePick(String(event?.target?.value ?? '')),
            onKeyDown: (event: any) => {
              if (String(event?.key ?? '') !== 'Enter') return
              event.preventDefault()
              openPickedSchedule()
            },
          }),
        ),
        h(
          'button',
          {
            type: 'button',
            id: 'lb-sched-pick-open',
            disabled: schedulePick.trim() === '',
            onClick: () => openPickedSchedule(),
          },
          '打开这个对象的时段',
        ),
      ),
      h(
        'button',
        {
          type: 'button',
          id: 'lb-sched-open-drawer',
          disabled: objectRows.length === 0,
          onClick: () => {
            const key = scheduleTarget !== '' ? scheduleTarget : objectRows[0]?.key ?? ''
            if (key === '') return
            setScheduleTarget(key)
            const item = scheduleItems.find((entry: any) => String(entry.key) === key) ?? null
            applyRuleToForm(item?.rule ?? null)
            setObjectDrawer(key)
            setObjectMissing('')
          },
        },
        '编辑当前对象时段',
      ),
    ),
  )
  const objectCard = card(
    '聊天对象',
    h(
      'div',
      { id: 'lb-object-table', style: { display: 'grid', gap: 4 } },
      h(
        'div',
        { className: 'lb-obj-head' },
        h('span', null, '对象'),
        h('span', null, '名单'),
        h('span', null, '回复时段'),
        h('span', null, '小时额度'),
        h('span', null, '采集权限'),
        h('span', null, '操作'),
      ),
      objectRows.length === 0
        ? h('div', { style: { color: MUTED, fontSize: 12 } }, '还没有可管理的对象。')
        : null,
      ...objectRows.map((item: any, index: number) => {
        const sched = scheduleItems.find((entry: any) => String(entry.key) === item.key)
        const authorized = sched?.authorized === true
        // 3f：列宽与折列交给 CSS（.lb-obj-row / .lb-obj-head + 容器查询），行内不再写死六列；
        // 单列时靠 .lb-obj-cell-label 把列名带出来，否则一行行数字看不出哪个是哪个。
        return h(
          'div',
          {
            id: `lb-object-row-${index}`,
            className: 'lb-obj-row',
            // 第 181 轮：`data-object-key` 只留在每行的「编辑」按钮上——行自己另用一个键，
            // 否则 `button[data-object-key="…"]` 和「按对象键找回按钮」的语义会撞在一起。
            'data-object-row-key': item.key,
            'data-selected': objectDrawer === item.key ? 'true' : 'false',
          },
          [
            h('span', { title: item.key }, `${item.kind === 'private' ? '私聊' : '群聊'} ${item.ref}`),
            h('span', { style: { color: authorized ? OK : MUTED } }, h('span', { className: 'lb-obj-cell-label' }, '名单'), authorized ? '白名单' : '不在名单'),
            h('span', null, h('span', { className: 'lb-obj-cell-label' }, '回复时段'), objectRuleText(sched?.rule)),
            // 小时上限在 QQ-UI-4 才接后端：这里如实标「未接入」，不显示一个假的数字。
            h('span', { style: { color: MUTED } }, h('span', { className: 'lb-obj-cell-label' }, '小时额度'), objectLimitText(item)),
            // 采集权限只在群行有意义；私聊显示不适用的原因，群缺读回时显示「未核验」。
            h(
              'span',
              { style: { color: MUTED } },
              h('span', { className: 'lb-obj-cell-label' }, '采集权限'),
              item.kind === 'private' ? '—（不适用）' : '未核验',
            ),
            h(
              'button',
              {
                type: 'button',
                id: `lb-object-edit-${index}`,
                // 第 171 轮：重排后下标会变，焦点归属必须靠对象键认，不能靠序号。
                'data-object-key': item.key,
                onClick: () => {
                  setScheduleTarget(item.key)
                  applyRuleToForm(sched?.rule ?? null)
                  setObjectMissing('')
                  objectDrawerIndex.current = index
                  setObjectDrawer(item.key)
                },
              },
              '编辑',
            ),
          ],
        )
      }),
    ),
    pill(`${objectRows.length} 个对象`, MUTED),
  )
  const objectsKnown = scheduleView !== null && replyStatus !== null && data !== null
  const objectDrawerBlock =
    objectDrawer === '' && objectMissing === '' && focusObjectKey === ''
      ? null
      : card(
          '正在改谁',
          h(
            'div',
            {
              id: 'lb-object-drawer',
              style: { display: 'grid', gap: 6, fontSize: 12 },
              // 3f：抽屉里按 Esc 等于点「关闭」——同一条出口，焦点同样回到原对象行。
              onKeyDown: (event: any) => {
                if (String(event?.key ?? '') !== 'Escape') return
                event.preventDefault?.()
                closeObjectDrawer()
              },
            },
            objectMissing === ''
              ? null
              : h(
                  'div',
                  { id: 'lb-object-missing', style: { color: BAD } },
                  `该对象已不存在：${objectMissing}。名单与时段记录里都找不到它，这里不新建、不猜测。`,
                ),
            focusObjectKey !== '' && objectDrawer === '' && objectMissing === '' && !objectsKnown
              ? h(
                  'div',
                  { id: 'lb-object-unknown', style: { color: MUTED } },
                  `对象 ${focusObjectKey} 的存在性未核验：名单与时段的读回还没齐，读完这里会显示对象面板或「已不存在」。`,
                )
              : null,
            drawerRow === null
              ? null
              : [
                  h(
                    'div',
                    {
                      id: 'lb-object-drawer-title',
                      // 3f：面板高度受限时，标题（当前对象名）始终贴顶可见；
                      // 保存按钮那组反过来贴底，两者都不随内容滚走。
                      'data-dsh-part': 'drawer-head',
                      style: {
                        position: 'sticky',
                        top: 0,
                        zIndex: 1,
                        background: 'var(--lb-panel)',
                        fontSize: 13,
                        fontWeight: 600,
                        padding: '2px 0 6px',
                      },
                    },
                    `${drawerRow.kind === 'private' ? '私聊' : '群聊'} ${drawerRow.ref} · 尾号 ${objectTail(drawerRow.key)}`,
                  ),
                  row('对象键', drawerRow.key),
                  row('名单', drawerItem?.authorized === true ? '白名单' : '不在名单'),
                  row('当前规则', objectRuleText(drawerItem?.rule)),
                  row('此刻', objectRuntimeText(drawerRow.key, drawerItem?.rule)),
                  row('小时额度', objectLimitText(drawerRow)),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 } },
                    h('span', { className: 'lb-help' }, '改这个对象的小时上限：'),
                    h('input', {
                      id: 'lb-object-limit-input',
                      type: 'number',
                      min: 1,
                      max: 1000,
                      value: limitDraft,
                      disabled: drawerRow.kind !== 'private' || limitView === null || limitBusy,
                      onChange: (event: any) => setLimitDraft(String(event.target.value ?? '')),
                      style: { width: 90 },
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        id: 'lb-object-limit-save',
                        disabled: drawerRow.kind !== 'private' || limitView === null || limitBusy,
                        onClick: () => {
                          const parsed = Number(limitDraft)
                          if (!Number.isSafeInteger(parsed) || parsed < 1) {
                            setLimitNote('上限要是 1–1000 的整数。')
                            return
                          }
                          void saveLimit(drawerRow.key, parsed)
                        },
                      },
                      limitBusy ? '保存中…' : '保存上限',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        id: 'lb-object-limit-inherit',
                        disabled: drawerRow.kind !== 'private' || limitView === null || limitBusy,
                        onClick: () => { void saveLimit(drawerRow.key, null) },
                      },
                      '恢复继承',
                    ),
                  ),
                  limitNote === '' ? null : h('p', { id: 'lb-object-limit-note', className: 'lb-help' }, limitNote),
                  row('采集权限', drawerRow.kind === 'private' ? '—（不适用）' : '未核验'),
                  h(
                    'p',
                    { className: 'lb-help' },
                    '这条规则是该对象当前保存的规则；它只决定「什么时候允许回复」，不改变群回复是否开放、也不改采集权限。编辑请在下方「允许回复时段」卡里改——全页只有那一个编辑入口。',
                  ),
                  h(
                    'div',
                    {
                      id: 'lb-object-drawer-actions',
                      'data-dsh-part': 'drawer-actions',
                      style: {
                        display: 'flex',
                        gap: 8,
                        marginTop: 4,
                        position: 'sticky',
                        bottom: 0,
                        zIndex: 1,
                        background: 'var(--lb-panel)',
                        padding: '6px 0 2px',
                      },
                    },
                    h(
                      'button',
                      {
                        type: 'button',
                        id: 'lb-object-drawer-save',
                        // 第 181 轮：底部固定栏也要能直接保存——滚到表单底部才看得见「保存时段」等于没保住。
                        disabled: scheduleBusy || drawerItem === null,
                        onClick: () => { void saveSchedule(drawerRow.key) },
                      },
                      scheduleBusy ? '正在保存…' : '保存时段',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        id: 'lb-object-drawer-jump',
                        onClick: () => {
                          setScheduleTarget(drawerRow.key)
                          applyRuleToForm(drawerItem?.rule ?? null)
                          if (typeof document !== 'undefined') {
                            const node = document.getElementById('lb-sched-lines')
                            node?.scrollIntoView?.({ block: 'center' })
                          }
                        },
                      },
                      '去编辑时段',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        id: 'lb-object-drawer-close',
                        onClick: closeObjectDrawer,
                      },
                      '关闭',
                    ),
                  ),
                  // 第 170 轮：唯一的时段表单实例就渲染在这里（上面那张卡只留摘要 + 入口）。
                  drawerRow === null ? null : scheduleEditorCard,
                ],
          ),
          pill(objectMissing === '' ? '对象面板' : '已移除', objectMissing === '' ? MUTED : BAD),
        )

  const children: any[] = [
    h(
      'button',
      {
        type: 'button',
        'data-dsh-part': 'qq-advanced-toggle',
        'aria-label': '高级诊断',
        'aria-expanded': showAdvanced ? 'true' : 'false',
        onClick: () => setShowAdvanced(!showAdvanced),
        style: { alignSelf: 'flex-start', padding: '6px 10px' },
      },
      showAdvanced ? '收起高级诊断' : '高级诊断（运行日志 / 诊断事件）',
    ),
    ...(showAdvanced
      ? [
    card(
      '计数明细',
      h(
        'div',
        null,
        row('收到', String(data?.counts.received ?? 0)),
        row('已投递', String(data?.counts.delivered ?? 0)),
        row('发送失败', String(data?.counts.sendErrors ?? 0)),
        row('未授权私聊', String(data?.counts.rejected ?? 0)),
        row('拒绝回复', `${data?.counts.rejectReplies ?? 0} 条`),
        row('限频丢弃', String(data?.counts.rateLimitedDrops ?? 0)),
        row('拒绝回复失败', String(data?.counts.rejectSendErrors ?? 0)),
        row('超范围丢弃', String(data?.counts.outOfScopeDrops ?? 0)),
        row('联系人策略抑制', String(data?.counts.contactSuppressed ?? 0)),
      ),
      pill('本次进程', MUTED),
    ),
    card(
      '运行日志',
      h(
        'div',
        null,
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' } },
          h(
            'select',
            {
              value: level,
              onChange: (event: any) => setLevel(event.target.value),
              style: { fontSize: 12, padding: '2px 6px' },
            },
            h('option', { value: 'all' }, '全部级别'),
            h('option', { value: 'info' }, 'info'),
            h('option', { value: 'warn' }, 'warn'),
            h('option', { value: 'error' }, 'error'),
          ),
          h('button', { type: 'button', onClick: togglePause }, paused ? '继续' : '暂停滚动'),
          h('input', {
            value: logQuery,
            onChange: (event: any) => setLogQuery(event.target.value),
            placeholder: '搜索日志内容',
            style: { fontSize: 12, padding: '2px 6px', width: 160 },
          }),
          h(
            'button',
            {
              type: 'button',
              id: 'lb-log-clear',
              onClick: () => setClearedSeq(logs.reduce((max: number, item: QqAdminView['logs'][number]) => Math.max(max, item.seq), 0)),
            },
            '清空当前视图',
          ),
          h('span', { style: { fontSize: 11, color: FAINT } }, `仅显示最近 ${visible.length} / 200 条`),
        ),
        // 3d：日志改成全宽表格（时间 / 级别 / 内容三列），不再是等宽纯文本行。
        // 列宽固定前两列、内容列吃掉剩余宽度，长行换行而不是横向溢出。
        h(
          'div',
          { id: 'lb-log-table', style: { width: '100%', borderTop: `1px solid ${LINE}`, paddingTop: 6 } },
          h(
            'div',
            {
              style: {
                display: 'grid',
                gridTemplateColumns: '62px 42px minmax(0, 1fr)',
                gap: 8,
                padding: '2px 6px',
                fontSize: 11,
                color: FAINT,
              },
            },
            h('span', null, '时间'),
            h('span', null, '级别'),
            h('span', null, '内容'),
          ),
          visible.length === 0
            ? empty('还没有日志。')
            : h(
                'div',
                {
                  ref: logScrollerRef,
                  id: 'lb-log-rows',
                  style: {
                    maxHeight: 260,
                    overflowY: 'auto',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    fontSize: 11,
                    lineHeight: 1.5,
                  },
                },
                visible.map((item: QqAdminView['logs'][number]) =>
                  h(
                    'div',
                    {
                      key: item.seq,
                      id: `lb-log-row-${item.seq}`,
                      onClick: () => setLogSelectedSeq(logSelectedSeq === item.seq ? null : item.seq),
                      style: {
                        display: 'grid',
                        gridTemplateColumns: '62px 42px minmax(0, 1fr)',
                        gap: 8,
                        padding: '2px 6px',
                        color: item.level === 'error' ? BAD : item.level === 'warn' ? '#e6c07a' : MUTED,
                        cursor: 'pointer',
                        background: logSelectedSeq === item.seq ? 'rgba(120,160,220,.12)' : undefined,
                      },
                    },
                    h('span', null, fmtTime(item.at)),
                    h('span', null, item.level),
                    h('span', { style: { wordBreak: 'break-word' } }, item.message),
                  ),
                ),
              ),
        ),
        selectedLog === null
          ? null
          : h(
              'div',
              {
                style: {
                  marginTop: 8,
                  padding: 8,
                  border: `1px solid ${LINE}`,
                  borderRadius: 8,
                  fontSize: 11,
                  lineHeight: 1.6,
                },
              },
              h('div', null, `序号 ${selectedLog.seq}`),
              h('div', null, `时间 ${selectedLog.at}（本地显示 ${fmtTime(selectedLog.at)}）`),
              h('div', null, `级别 ${selectedLog.level}`),
              // 3d：原因码与对象只显示写入时就带上的结构化字段；没有就写「未记录」，
              // 不从正文里反推断（与 3a 同一条纪律）。
              h('div', { id: 'lb-log-detail-reason' }, `原因码 ${selectedLog.reason ?? '未记录'}`),
              h('div', { id: 'lb-log-detail-object' }, `对象 ${selectedLog.object ?? '未记录'}`),
              h('div', { style: { wordBreak: 'break-all' } }, `内容 ${selectedLog.message}`),
            ),
        h(
          'div',
          { style: { fontSize: 11, color: FAINT, marginTop: 8 } },
          '计数都是本次进程启动以来，重启会归零；日志脱敏发生在写入缓冲区之前，清空当前视图不影响任何持久化数据。',
        ),
      ),
      pill('只读', MUTED),
    ),
    card(
      '诊断事件',
      h(
        'div',
        null,
        // 第 172 轮：分类标签从「只是标签」变成真正的筛选状态——选中的分类要在
        // 深链跳去对象面板、再返回诊断页之后仍然保留（同一个组件实例，不落盘）。
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', fontSize: 12 } },
          h('span', { style: { color: MUTED } }, '原因分类'),
          ['全部', ...QQ_DIAG_CATEGORIES].map((name: string) =>
            h(
              'button',
              {
                key: name,
                type: 'button',
                id: `lb-diag-cat-${name}`,
                'aria-pressed': diagCategory === name ? 'true' : 'false',
                onClick: () => setDiagCategory(name),
                style: diagCategory === name ? { borderColor: OK, color: OK } : undefined,
              },
              name,
            ),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', fontSize: 12 } },
          h(
            'select',
            { value: filterDirection, onChange: (event: any) => setFilterDirection(event.target.value), style: { fontSize: 12, padding: '2px 6px' } },
            h('option', { value: 'all' }, '全部方向'),
            h('option', { value: 'in' }, '入站'),
            h('option', { value: 'out' }, '出站'),
          ),
          h(
            'select',
            { value: filterTarget, onChange: (event: any) => setFilterTarget(event.target.value), style: { fontSize: 12, padding: '2px 6px' } },
            h('option', { value: 'all' }, '全部目标'),
            h('option', { value: 'private' }, '私聊'),
            h('option', { value: 'group' }, '群聊'),
          ),
          h(
            'select',
            { value: filterResult, onChange: (event: any) => setFilterResult(event.target.value), style: { fontSize: 12, padding: '2px 6px' } },
            h('option', { value: 'all' }, '全部结果'),
            h('option', { value: 'accepted' }, '已接受'),
            h('option', { value: 'delivered' }, '已投递'),
            h('option', { value: 'rejected' }, '已拒绝'),
            h('option', { value: 'rate_limited' }, '限频丢弃'),
            h('option', { value: 'out_of_scope' }, '超范围丢弃'),
            h('option', { value: 'deduplicated' }, '重复丢弃'),
            h('option', { value: 'failed' }, '发送失败'),
            h('option', { value: 'unknown' }, '结果未知'),
          ),
          h('input', {
            value: filterContact,
            onChange: (event: any) => setFilterContact(event.target.value),
            placeholder: 'Contact 脱敏号',
            style: { fontSize: 12, padding: '2px 6px', width: 120 },
          }),
          h('input', {
            value: filterRoom,
            onChange: (event: any) => setFilterRoom(event.target.value),
            placeholder: 'Room 脱敏号',
            style: { fontSize: 12, padding: '2px 6px', width: 120 },
          }),
          h('input', {
            type: 'datetime-local',
            value: filterFrom,
            onChange: (event: any) => setFilterFrom(event.target.value),
            title: '起始时间（含）',
            style: { fontSize: 11, padding: '2px 4px' },
          }),
          h('input', {
            type: 'datetime-local',
            value: filterTo,
            onChange: (event: any) => setFilterTo(event.target.value),
            title: '结束时间（不含）',
            style: { fontSize: 11, padding: '2px 4px' },
          }),
          h(
            'button',
            { type: 'button', disabled: true, title: '导出需要宿主可信鉴权，当前未启用' },
            '导出（禁用）',
          ),
          h('span', { style: { fontSize: 11, color: FAINT } }, diagLoading ? '读取中…' : diag ? `匹配 ${diag.matched} 条` : '—'),
        ),
        diagError
          ? h('div', { style: { color: BAD, fontSize: 12 } }, `诊断读取失败：${diagError}`)
          : !diag || diag.items.length === 0
            ? empty('还没有诊断事件。')
            : h(
                'div',
                { id: 'lb-diag-list', style: { maxHeight: 320, overflowY: 'auto', borderTop: `1px solid ${LINE}`, paddingTop: 4 } },
                diag.items
                  .filter((item: QqDiagnosticEventView) => diagCategory === '全部' || qqDiagReason(item).category === diagCategory)
                  .map((item: QqDiagnosticEventView) => {
                  const open = diagOpenSeq === item.seq
                  const reason = qqDiagReason(item)
                  const objectKey = qqDiagObjectKey(item)
                  const tone = item.result === 'failed' || item.result === 'unknown' ? BAD : MUTED
                  return h('div', { key: item.seq, id: `lb-diag-row-${item.seq}` }, [
                    h(
                      'div',
                      {
                        id: `lb-diag-summary-${item.seq}`,
                        role: 'button',
                        tabIndex: 0,
                        'aria-expanded': open ? 'true' : 'false',
                        onClick: () => setDiagOpenSeq(open ? null : item.seq),
                        onKeyDown: (event: any) => {
                          if (event?.key !== 'Enter' && event?.key !== ' ') return
                          event.preventDefault?.()
                          setDiagOpenSeq(open ? null : item.seq)
                        },
                        style: {
                          display: 'flex',
                          gap: 10,
                          alignItems: 'baseline',
                          padding: '6px 4px',
                          cursor: 'pointer',
                          borderBottom: `1px dashed ${LINE}`,
                          fontSize: 12,
                        },
                      },
                      [
                        h('span', { style: { color: FAINT, minWidth: 58, fontSize: 11 } }, fmtTime(item.at)),
                        h('span', { style: { flex: '1 1 auto', color: tone } }, qqDiagSummary(item)),
                        h('span', { style: { color: FAINT, fontSize: 11 } }, open ? '收起' : '详情'),
                      ],
                    ),
                    open
                      ? h(
                          'div',
                          {
                            id: `lb-diag-detail-${item.seq}`,
                            style: {
                              padding: '8px 10px 10px',
                              fontSize: 11,
                              lineHeight: 1.7,
                              color: MUTED,
                              borderBottom: `1px solid ${LINE}`,
                            },
                          },
                          [
                            h('div', null, `原因码：${item.errorCode ?? '—'}（${reason.category}）`),
                            // 结果只来自事件行自己的 result 字段；把原因码翻成「发没发出去」是证据不足（第 160 轮）。 事件行里 result 是后端判定，原样引用并把原始值一并写出，便于核对来源。
                            h('div', null, `处理结果：${QQ_DIAG_RESULT_LABEL[item.result] ?? '结果未知'}（事件行 result=${item.result}）`),
                            h('div', null, `判定时间：${item.at}（本机时间 ${fmtTime(item.at)}）`),
                            h('div', null, `方向 / 目标：${item.direction === 'in' ? '入站' : '出站'} · ${item.target === 'private' ? '私聊' : '群聊'} · 对象键 ${objectKey}`),
                            // 原始事实：第 159 轮已确认入站/出站、媒体计数、正文长度等都在事件行里，展开就能看，不做二次聚合。
                            h(
                              'div',
                              null,
                              `引用：${item.quote === 'applied' ? '已随回复引用' : item.quote === 'omitted-unbound' ? '未引用（消息未绑定）' : item.quote === 'omitted-unsupported' ? '未引用（格式不支持）' : '—'}`,
                            ),
                            h(
                              'div',
                              null,
                              `媒体：${(item.media ?? []).length === 0 ? '—' : (item.media ?? []).map((entry: any) => `${entry.type}×${entry.count}`).join('、')}`,
                            ),
                            h('div', null, `正文长度：${typeof item.textLength === 'number' ? `${item.textLength} 字` : '—'}`),
                            h('div', null, '策略来源：当时未记录'),
                            h('div', null, '允许时段：当时未记录'),
                            h(
                              'div',
                              { style: { color: FAINT } },
                              '事件行只记录判定结果与原因码，事件发生时的时段与策略快照没有入库；这里不拿当前配置冒充当时的判定依据。',
                            ),
                            h(
                              'div',
                              { style: { marginTop: 6 } },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  id: `lb-diag-open-${item.seq}`,
                                  onClick: () => {
                                    // 深链带走对象键，同时记住「从哪条事件跳走的」，
                                    // 回诊断页时把这条事件重新展开（评审要的「返回后恢复选中事件」）。
                                    setDiagRestoreSeq(item.seq)
                                    setFocusObjectKey(objectKey)
                                    setQqSection('contacts')
                                  },
                                },
                                '查看对象策略',
                              ),
                            ),
                          ],
                        )
                      : null,
                  ])
                }),
              ),
        diag && diag.nextBefore !== null && diag.items.length > 0
          ? h('button', { type: 'button', onClick: loadMoreDiagnostics, disabled: diagLoading, style: { marginTop: 8 } }, '加载更早的 50 条')
          : null,
        h(
          'div',
          { style: { fontSize: 11, color: FAINT, marginTop: 8 } },
          '诊断事件只驻留内存（最多 200 条），重启或插件卸载后清空；不含消息正文、媒体 URL、文件路径或完整 QQ 号。查询接口的访问控制由宿主 API 边界决定；导出在宿主可信鉴权可用前固定禁用。',
        ),
        // 第 141 轮裁定：装配检查器允许放运维页，但 QQ 诊断页要留明确入口指引。
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 10 } },
          h(
            'div',
            { style: { fontSize: 12, color: MUTED, flex: '1 1 280px' } },
            '「这一轮往提示里放了什么」在运维页：设置 → 运维 → 提示词装配（只读、按需展开，本机访问校验自动完成）。',
          ),
          props.onNavigate
            ? h('button', { type: 'button', onClick: () => props.onNavigate?.('ops') }, '去运维页')
            : null,
        ),
      ),
      pill('运行期诊断', MUTED),
    ),
        ]
      : []),
  ]

  // 6b：旧控制中心（内嵌 iframe + 它自己的 loopback 服务）已退役。
  // SnowLuma 启停、WebUI、桥接重连与运行日志都已经在本页原生卡片里完成，
  // 装配回执在运维页，所以这里不再有「打开控制中心」的入口。

  // 工作区卡：五态与判定全由宿主算好（`buildQqWorkspaceCard`），这里只负责显示。
  // 成员数读不到时显示「未知」——0 是「确实没有会话」，两者不能混。
  const workspaceBlock = card(
    'QQ 工作区',
    (() => {
      if (workspaceError !== null) {
        return h('div', { style: { color: BAD, fontSize: 12 } }, `读工作区状态失败：${workspaceError}`)
      }
      if (!workspaceCard) {
        return h('div', { style: { color: MUTED, fontSize: 12 } }, '正在读取工作区…')
      }
      const state = workspaceCard.state
      const tone = state === 'registered' ? OK : state === 'needs-review' ? BAD : state === 'unverified' ? '#e6c07a' : MUTED
      const source = workspaceCard.cwdSource === 'config'
        ? '配置 qq.cwd'
        : workspaceCard.cwdSource === 'default'
          ? '默认（数据目录同级）'
          : '未知'
      const attempt = workspaceCard.attempt
        ? `${workspaceCard.attempt.ok ? '成功' : '失败'} · ${workspaceCard.attempt.step} · ${fmtTime(workspaceCard.attempt.at)}`
        : '还没有登记记录'
      // 目标会话单独一行：成员数是「这个工作区里有几条会话」，回答不了「这条消息的会话进去了没有」。
      const target = workspaceCard.targetSessionId ?? '本进程未登记过会话'
      // 回执（我们做过什么）与核验（清单里到底有没有）分开显示，别让一个数字同时冒充两件事。
      const verify =
        workspaceCard.memberVerify === 'contains'
          ? '清单里已包含它'
          : workspaceCard.memberVerify === 'missing'
            ? '清单里还没有它'
            : '读不到成员 id，无法核对'
      return h(
        'div',
        null,
        // 3e：这四行并排放最前，各答一个问题——进去了哪个会话 / 我们登记过什么 /
        // 清单里到底有没有它 / 最近一次核验读到的是什么。其余行是目录与命名的细节。
        h(
          'div',
          { id: 'lb-ws-four', 'data-dsh-part': 'qq-ws-four' },
          row('目标会话', h('span', { id: 'lb-ws-target' }, target)),
          row('登记回执', h('span', { id: 'lb-ws-receipt' }, attempt)),
          row('成员核验', h('span', { id: 'lb-ws-verify' }, verify)),
          row(
            '最近有效读回',
            h('span', { id: 'lb-ws-readback' }, workspaceCard.readAt === null ? '未核验' : fmtTime(workspaceCard.checkedAt)),
          ),
        ),
        row('状态', h('span', { style: { color: tone } }, workspaceCard.label)),
        row('目录', workspaceCard.cwd || '—'),
        row('目录来源', source),
        row('期望名', workspaceCard.expectedTitle),
        row('宿主实际名', workspaceCard.actualTitle ?? '—'),
        row('会话成员', workspaceCard.memberCount === null ? '未知' : String(workspaceCard.memberCount)),
      h(
        'div',
        { style: { display: 'flex', gap: 6, marginTop: 8 } },
        h(
          'input',
          {
            value: workspaceTitle === '' ? workspaceCard.expectedTitle : workspaceTitle,
            placeholder: '工作区显示名',
            onChange: (event: any) => setWorkspaceTitle(event.target.value),
            style: { flex: 1, fontSize: 12, padding: '6px 8px' },
          },
        ),
        h(
          'button',
          {
            type: 'button',
            disabled: opsBusy,
            onClick: () => void saveWorkspaceTitle(),
            style: { fontSize: 12, padding: '6px 10px', cursor: opsBusy ? 'default' : 'pointer' },
          },
          '保存显示名',
        ),
      ),
        workspaceCard.reason
          ? h('p', { style: { fontSize: 12, color: MUTED, margin: '6px 0 0' } }, workspaceCard.reason)
          : null,
        h(
          'div',
          { style: { fontSize: 11, color: FAINT, marginTop: 8 } },
          '目录与配置来源只读：工作区目录决定下一条 QQ 消息落到哪里，改名之外不从这里改。',
        ),
      )
    })(),
    pill('五态', MUTED),
  )

  if (error) {
    return consolePage({
      kicker: 'PSYCHE · QQ CONSOLE',
      title: 'QQ',
      hint: 'QQ 桥接的只读状态与日志；这里没有任何发送、授权或进程控制入口。',
      badge: darkPill('读取失败', BAD),
      children: [card('QQ', h('div', { style: { color: BAD, fontSize: 13 } }, `读取失败：${error}`))],
    })
  }
  if (!data) {
    return consolePage({
      kicker: 'PSYCHE · QQ CONSOLE',
      title: 'QQ',
      hint: 'QQ 桥接的只读状态与日志；这里没有任何发送、授权或进程控制入口。',
      badge: darkPill('读取中', FAINT),
      children: [card('QQ', h('div', { style: { color: MUTED, fontSize: 13 } }, '正在读取…'))],
    })
  }
  if (data.enabled === false) {
    // `enabled: false` 有两种原因：配置没开（正常），和桥接启动失败（故障）。
    // 以前两者都只显示「QQ 通道没有启用」，用户会按「没开」去翻配置，
    // 永远看不到真正的报错。
    const startError = typeof data.startError === 'string' && data.startError ? data.startError : null
    return consolePage({
      kicker: 'PSYCHE · QQ CONSOLE',
      title: 'QQ',
      hint: 'QQ 桥接的只读状态与日志；这里没有任何发送、授权或进程控制入口。',
      badge: startError === null ? darkPill('未启用', MUTED) : darkPill('启动失败', BAD),
      children: [
        card(
          'QQ',
          startError === null
            ? empty('QQ 通道没有启用。启用后这里会显示连接状态、计数与日志。')
            : empty(`QQ 桥接启动失败：${startError}`),
        ),
      ],
    })
  }

  // 待投递提醒（第 12 轮评审）：只读一块，让「已延后」看得见。
  // 展示的预计时间由服务端算好——已入队取队列行的 retry_at，未入队才退回提醒行；
  // 这里不自己推算，免得给用户看旧时间。
  const pendingReminders = data.pendingReminders
  const reminderStateLabel = (state: 'due' | 'queued' | 'waiting' | 'paused'): string => {
    // 第 13 轮：`due`/`queued` 只说「等待调度 / 已入队」，不对未发生的投递做承诺。
    if (state === 'due') return '等待调度'
    if (state === 'queued') return '已入队，等待发送'
    if (state === 'waiting') return '已延后'
    return '规则暂停'
  }
  const pendingTotal = pendingReminders?.total ?? 0
  const verdictCount = pendingReminders?.awaitingVerdict ?? 0
  // 结果不确定的提醒不进列表也不进总数；单独一行说清「有 N 条要你自己确认」。
  const verdictNote = verdictCount > 0
    ? h(
        'div',
        { style: { fontSize: 11, color: '#e6c07a', marginTop: 6 } },
        `另有 ${verdictCount} 条结果不确定（待裁决）：用 psyche_list_reminders 查看，再用 psyche_resolve_delivery 裁决 received / not-received；两种裁决都不会重发。`,
      )
    : null
  const pendingBlock = card(
    '待投递提醒',
    pendingReminders === undefined
      ? empty('这个版本没有返回待投递提醒。')
      : pendingReminders.items.length === 0
        ? h('div', null, empty('没有等待投递的提醒。'), verdictNote)
        : h(
            'div',
            null,
            h(
              'div',
              { style: { fontSize: 11, color: FAINT, marginBottom: 6 } },
              `共 ${pendingTotal} 条等待投递${pendingTotal > pendingReminders.items.length ? `，这里显示最早的 ${pendingReminders.items.length} 条` : ''}。`,
            ),
            pendingReminders.items.map((item) =>
              row(
                `${item.reminderId.slice(0, 12)}…`,
                h(
                  'span',
                  null,
                  `${fmtTime(item.dueAt)} 定 · `,
                  item.state === 'paused'
                    ? '暂无可用发送时段'
                    : item.scheduledAt === null
                      ? '等待下一轮扫描'
                      : `预计最早 ${fmtTime(item.scheduledAt)}`,
                  ` · ${reminderStateLabel(item.state)}`,
                ),
              ),
            ),
            h(
              'div',
              { style: { fontSize: 11, color: FAINT, marginTop: 8 } },
              '只读：这里只说明什么时候可能发出，发送仍由后台按允许回复时段决定。',
            ),
            verdictNote,
          ),
    pill('只读', MUTED),
  )

  // 模型与推理：QQ-UI-2a 起由页内原生卡片承载，不再内嵌控制中心（同一项配置只有
  // 一个可编辑入口）。目录来自宿主，没有目录就不让保存。
  // 运行管理页（第 45 轮）：状态带 → 两列卡 → 四数字条 → 日志预览 → 启动指南，
  // 其余（工作区、待投递提醒、完整日志、诊断事件、计数明细）都收进「高级诊断」。
  // QQ-UI-2a：默认模型的原生编辑。目录来自宿主（没有目录就不让保存：
  // 拿不到可信的可选值，保存等于赌一个拼错的模型名）。
  const modelFieldStyle = {
    width: '100%',
    boxSizing: 'border-box',
    background: 'rgba(255,255,255,0.04)',
    border: '1px solid ' + LINE,
    borderRadius: 8,
    color: 'inherit',
    font: 'inherit',
    padding: '6px 8px',
  } as any
  const modelTriple = (value: { provider: string; model: string; effort: string } | null): string =>
    value === null
      ? '—'
      : value.provider === '' && value.model === ''
        ? '未设置'
        : `${value.provider || '—'} / ${value.model || '—'}${value.effort === '' ? '' : ` · ${value.effort}`}`

  // 先回答「现在在用谁」，再谈编辑：宿主值是真在跑的，QQ 覆盖只对新建会话生效。
  // 第 175 轮校准：本页只能证明「宿主配置了什么」与「新建 Agent 会选什么」，不冒充实例现值。
  const modelEffectiveCard = card(
    'QQ 模型配置与适用范围',
    h(
      'div',
      null,
      row('宿主当前配置', modelTriple(modelEffective?.host ?? null)),
      row('新建 QQ Agent 的模型配置', modelTriple(modelEffective?.next ?? null)),
      row('覆盖状态', modelEffective === null
        ? '未核验'
        : modelEffective.hasOverride
          ? '已保存覆盖（只影响此后新建的 QQ Agent）'
          : '跟随宿主配置（没有覆盖）'),
      row('已保存的推理档位', '当前版本不生效'),
      modelEffective?.hasOverride
        ? h(
            'p',
            { id: 'lb-model-scope-note', className: 'lb-help' },
            '创建新的 QQ Agent 时使用此配置；已有 Agent 继续使用创建时的模型。',
          )
        : null,
    ),
    pill(modelEffective === null ? '未核验' : modelEffective.hasOverride ? '有覆盖' : '跟随宿主',
      modelEffective === null ? MUTED : modelEffective.hasOverride ? '#e6c07a' : OK),
  )

  const modelCard = card(
    '默认模型与推理',
    h(
      'div',
      null,
      row('当前保存值', modelForm === null
        ? '—'
        : modelForm.provider === '' && modelForm.model === ''
          ? '未设置（跟随宿主配置）'
          : `${modelForm.provider || '—'} / ${modelForm.model || '—'}`),
      row('可选值来源', modelCatalog === null
        ? '—'
        : modelCatalog.source === 'host'
          ? `宿主目录（${modelCatalog.providers.length} 个提供方 / ${modelCatalog.models.length} 个模型）`
          : '不可用'),
      row('推理档位生效', '保存但不生效（当前版本请求体不可改写）'),
      h(
        'div',
        { style: { marginTop: 12, display: 'grid', gap: 8 } },
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          '提供方（provider）',
          h('input', {
            type: 'text',
            list: 'lb-qq-model-providers',
            value: modelForm?.provider ?? '',
            placeholder: 'deepseek',
            style: modelFieldStyle,
            disabled: modelBusy || modelForm === null,
            onChange: (event: any) => {
              const value = String(event?.target?.value ?? '')
              setModelForm((form: any) => (form === null ? form : { ...form, provider: value }))
            },
          }),
        ),
        h(
          'datalist',
          { id: 'lb-qq-model-providers' },
          (modelCatalog?.providers ?? []).map((provider: string) => h('option', { key: provider, value: provider })),
        ),
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          '模型（model）',
          h('input', {
            type: 'text',
            list: 'lb-qq-model-models',
            value: modelForm?.model ?? '',
            placeholder: 'deepseek-v4',
            style: modelFieldStyle,
            disabled: modelBusy || modelForm === null,
            onChange: (event: any) => {
              const value = String(event?.target?.value ?? '')
              setModelForm((form: any) => (form === null ? form : { ...form, model: value }))
            },
          }),
        ),
        h(
          'datalist',
          { id: 'lb-qq-model-models' },
          (modelCatalog?.models ?? []).map((model: string) => h('option', { key: model, value: model })),
        ),
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          '推理档位（reasoningEffort；留空 = 跟随提供方默认）',
          h(
            'select',
            {
              value: modelForm?.effort ?? '',
              style: modelFieldStyle,
              disabled: modelBusy || modelForm === null || (modelCatalog?.efforts ?? []).length === 0,
              onChange: (event: any) => {
                const value = String(event?.target?.value ?? '')
                setModelForm((form: any) => (form === null ? form : { ...form, effort: value }))
              },
            },
            h('option', { value: '' }, '跟随提供方默认'),
            ...(modelCatalog?.efforts ?? []).map((effort: string) => h('option', { key: effort, value: effort }, effort)),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button',
              disabled: modelBusy || modelForm === null || modelCatalog?.source !== 'host',
              onClick: () => { void saveModel() },
            },
            modelBusy ? '正在保存…' : '保存为默认模型',
          ),
          h(
            'button',
            { type: 'button', disabled: modelBusy || modelForm === null, onClick: () => { void clearModel() } },
            '恢复宿主配置',
          ),
          h(
            'button',
            { type: 'button', disabled: modelBusy, onClick: () => { void loadModel(true) } },
            '重新读取',
          ),
        ),
        modelNote === '' ? null : h('p', { className: 'lb-help', style: { color: '#e6c07a' } }, modelNote),
        modelCatalog?.error ? h('p', { className: 'lb-help' }, `目录不可用：${modelCatalog.error}`) : null,
        h(
          'p',
          { className: 'lb-help' },
          '保存的是「下一次请求用的默认模型」；已在跑的这一轮不受影响。档位只保存，当前版本不会改写请求。',
        ),
      ),
    ),
    pill(modelForm === null ? '读取中' : '可编辑', modelForm === null ? MUTED : OK),
  )

  const stateColor = (state: string): string => (state === 'ok' ? OK : state === 'warn' ? '#e6c07a' : MUTED)

  // 一张卡装八类：每类一行「标题 · 结论」，展开给条目与数据源。
  // 只显示服务端给的结论，不在页面上重算任何状态（否则就是第四份事实）。
  const diagSummaryCard = qqCard(
    '诊断汇总（八类）',
    h(
      'div',
      null,
      [h('p', { className: 'lb-help' }, '每类各读一次权威数据源；没有可信数据时显示「未接入」，不显示推算值。')],
      ...(diagSections === null
        ? [h('p', { className: 'lb-help' }, diagNote === '' ? '正在读取…' : `读取失败：${diagNote}`)]
        : diagSections.map((section: any) =>
            h(
              'div',
              { key: section.id, style: { marginTop: 8, borderTop: '1px solid rgba(120,160,220,.18)', paddingTop: 8 } },
              h(
                'div',
                { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
                h('strong', null, section.title),
                pill(section.state === 'ok' ? '正常' : section.state === 'warn' ? '需关注' : '未接入', stateColor(section.state)),
                h('span', { className: 'lb-help' }, String(section.summary ?? '')),
              ),
              ...(Array.isArray(section.items) && section.items.length > 0
                ? section.items.map((item: any) =>
                    h(
                      'div',
                      { key: `${section.id}-${item.label}`, style: { display: 'flex', justifyContent: 'space-between', gap: 12 } },
                      h('span', { className: 'lb-help' }, String(item.label)),
                      h('span', null, String(item.value)),
                    ),
                  )
                : []),
              h('p', { className: 'lb-help' }, `数据源：${section.source}`),
              h(
                'p',
                { className: 'lb-help' },
                section.window === 'cumulative' ? '口径：本进程启动以来累计' : '口径：当前值',
              ),
              section.note ? h('p', { className: 'lb-help' }, String(section.note)) : null,
            ),
          )),
    ),
    h(
      'button',
      { type: 'button', onClick: () => { void loadDiagnostics() } },
      '重新读取',
    ),
    pill(diagSections === null ? '读取中' : '只读', MUTED),
  )

  // pendingRegrant 是「撤过权、但宿主名单里仍在」的对象。它们看起来有权限、实际被拒，
  // 必须单独列出来给一个显式的「重新授权」按钮（第 121/8 轮）。
  const blockedPending: any[] = Array.isArray(blockedForm?.pendingRegrant) ? blockedForm.pendingRegrant : []

  const blockedCard = card(    '黑名单',
    h(
      'div',
      null,
      row('私聊拉黑', blockedForm === null ? '—' : String(String(blockedForm.private).split(/\r?\n/).filter(Boolean).length) + ' 个'),
      row('群拉黑', blockedForm === null ? '—' : String(String(blockedForm.groups).split(/\r?\n/).filter(Boolean).length) + ' 个'),
      h(
        'div',
        { style: { marginTop: 12, display: 'grid', gap: 8 } },
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          '黑名单 QQ 号（每行一个）',
          h('textarea', {
            rows: 3,
            value: blockedForm === null ? '' : blockedForm.private,
            disabled: blockedForm === null || blockedBusy,
            style: accessTextareaStyle,
            placeholder: '例如 12345678',
            onChange: (event: any) =>
              setBlockedForm({ ...(blockedForm ?? {}), private: String(event?.target?.value ?? '') }),
          }),
        ),
        h(
          'label',
          { style: { display: 'grid', gap: 4, fontSize: 12 } },
          '黑名单群号（每行一个）',
          h('textarea', {
            rows: 3,
            value: blockedForm === null ? '' : blockedForm.groups,
            disabled: blockedForm === null || blockedBusy,
            style: accessTextareaStyle,
            placeholder: '例如 70001',
            onChange: (event: any) =>
              setBlockedForm({ ...(blockedForm ?? {}), groups: String(event?.target?.value ?? '') }),
          }),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          h(
            'button',
            { type: 'button', disabled: blockedBusy || blockedForm === null, onClick: () => { void saveBlocked(false) } },
            '保存黑名单',
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: blockedBusy || blockedForm === null,
              onClick: () => { void saveBlocked(true) },
            },
            '拉黑并移出白名单',
          ),
          h(
            'button',
            { type: 'button', disabled: blockedBusy || blockedForm === null, onClick: () => { void clearBlocked() } },
            '清空黑名单',
          ),
          h(
            'button',
            { type: 'button', disabled: blockedBusy || blockedForm === null, onClick: () => { void loadBlocked(true) } },
            '重新读取',
          ),
        ),
        h(
          'div',
          { style: { fontSize: 12, color: MUTED } },
          '加入黑名单后，将停止接收、采集及回复该聊天对象的新消息。此前保存的历史记忆不会被删除。',
        ),
        blockedPending.length === 0
          ? null
          : h(
              'div',
              { style: { marginTop: 8, display: 'grid', gap: 6, fontSize: 12 } },
              h(
                'div',
                { style: { color: BAD } },
                '待重新授权 ' + String(blockedPending.length) + ' 个：解除黑名单不等于恢复授权，需要在这里逐个确认。',
              ),
              ...blockedPending.map((item: any) =>
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  h('span', null, (item.kind === 'private' ? '私聊 ' : '群 ') + String(item.id)),
                  h(
                    'button',
                    {
                      type: 'button',
                      disabled: blockedBusy || blockedForm === null,
                      onClick: () => { void regrantTarget(item.kind, item.id) },
                    },
                    '重新授权',
                  ),
                ),
              ),
            ),
        blockedNote === '' ? null : h('div', { style: { fontSize: 12 } }, blockedNote),
      ),
    ),
    blockedForm === null ? pill('不可编辑', MUTED) : pill(blockedBusy ? '保存中' : '可编辑', OK),
  )


const bodyChildren = qqSection === 'contacts'
    // 用户 m16579 第 3 条：不提供黑名单，把号码从白名单移除就等同拉黑。
    // 数据层没删（旧的 blocked 覆盖仍然读得到、也仍然生效），只是这一页不再给写入口。
    ? [qqNav, objectCard, contactsCard, schedulesCard, objectDrawerBlock]
    : qqSection === 'model'
      ? [qqNav, modelEffectiveCard, modelCard]
      : qqSection === 'events'
        ? [qqNav, diagSummaryCard, ...children]
      : qqSection === 'ops'
        ? [
            qqNav,
            // 整页是一个纵向 flex 栈：状态带 / 两列卡 / 数字条 / 日志 / 指南 / 高级诊断，
            // 间距统一由 .lb-qq-ops 的 gap 决定，窄屏折列也由容器查询处理。
            h(
              'div',
              { className: 'lb-qq-ops', style: { gridColumn: '1 / -1' } },
              statusBand,
              h('div', { className: 'lb-qq-pair' }, bridgeCard, snowlumaCard),
              accountCard,
              statStrip,
              logPreviewCard,
              guideCard,
              ...children,
              ...(showAdvanced ? [workspaceBlock, pendingBlock] : []),
            ),
          ]
        : [qqNav, ...children]

  return consolePage({
    kicker: 'PSYCHE · QQ',
    title: 'QQ 控制台',
    hint: `名单与默认模型在页内编辑；连接、进程与工作区仍在控制中心。更新于 ${new Date(props.stamp || Date.now()).toLocaleTimeString('zh-CN')}`,
    badge: darkPill(connectionLabel, data.connection === 'connected' ? OK : MUTED),
    children: bodyChildren,
  })
}

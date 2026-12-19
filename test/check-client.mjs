// 检查浏览器半侧产物：必须是 UTF-8、无替换字符、无 ESM import/export 语句。
// 另外盯住几个「界面上必须存在」的锚点，防止重构时把入口悄悄丢掉。
import { readFileSync } from 'node:fs'

const file = process.argv[2] ?? 'dist/client/index.js'
const text = readFileSync(file, 'utf8')
const bad = text.includes('\uFFFD')
const hasEsm = /^\s*(import|export)\s/m.test(text)
const loads = text.includes('__ModuleLoader__')
const marks = {
  sidebarPanellist: text.includes('sidebar.panellist'),
  settingsAnchors: text.includes('settings-page'),
  seaCanvas: text.includes('sea-canvas'),
  usageEndpoint: text.includes('/api/psyche/usage'),
  opsEndpoint: text.includes('/api/psyche/ops'),
  archiveEndpoint: text.includes('/api/psyche/archives'),
  // 恢复流程是「在线准备 + 下次启动应用」两段，界面上必须能看状态、能准备、能确认
  restoreStatusEndpoint: text.includes('/api/psyche/restore/status'),
  restorePrepareEndpoint: text.includes('/api/psyche/restore/prepare'),
  restoreConfirmEndpoint: text.includes('/api/psyche/restore/confirm'),
  // 花费页（参考 dsh-qq-main 控制台）：区间标签与走势图标题必须在，否则等于页签是空的
  spendTab: text.includes('消耗走势'),
  spendRange: text.includes('30 天'),
  // V5-U 的请求归属、独立分类、筛选和未知价格状态都要在客户端可见。
  spendAttributedScope: text.includes('归属于心灵的模型调用') && text.includes('按调用分类') && text.includes('QQ 账号标识'),
  spendSelfEmpty: text.includes('还没有心灵自己的消耗'),
  // C2-D：每轮末尾的记忆标签必须注册到 turnTail，并只读 injection 回执接口
  memoryChip: text.includes('conversation.chat.turnTail'),
  memoryChipLabel: text.includes('记忆上下文'),
  injectionEndpoint: text.includes('/api/psyche/injection'),
  // B4：情绪区必须是真实数据入口（只读 mood 路由 + 当前语气 + 趋势卡），
  // 防止退回硬编码占位图或把整块情绪区弄丢。
  moodEndpoint: text.includes('/api/psyche/mood'),
  moodTone: text.includes('当前情绪'),
  moodTrend: text.includes('情绪趋势'),
  moodNoFakeChart: !text.includes('11/01'),
  // P4-A-3：QQ 只读页必须有独立取数入口、计数区与日志区；不出现发送/进程控制入口。
  qqEndpoint: text.includes('/api/psyche/qq'),
  qqTab: text.includes("'qq'"),
  qqCounts: text.includes('未授权私聊'),
  qqLogs: text.includes('运行日志'),
  // QQ-UI-2c：进程控制从控制中心搬到页内（第 107/8 轮批准），客户端仍然不许直接发 QQ 消息；
  // 进程与名单类写操作一律走带令牌的 /api/psyche/qq/admin/* 路由。
  qqReadonly: !text.includes('send_private_msg') && text.includes('/api/psyche/qq/admin/snowluma'),
  pendingReminders: text.includes('待投递提醒'),
  // Assemblies：组装回执检查器从 QQ 控制中心迁到运维页（只读、首次展开才读），
  // 端点、卡片标题与「按需加载」的入口文案三者必须同时在，否则等于卡片被悄悄摘掉。
  assemblyEndpoint: text.includes('/api/psyche/assemblies'),
  assemblyCard: text.includes('提示词装配'),
  assemblyLazy: text.includes('展开最近 20 条'),
  // 第 141 轮：迁移不许丢授权（取数要带管理令牌），QQ 诊断页要留入口指引。
  assemblyToken: text.includes('ensureAssemblyToken') && text.includes('x-psyche-admin'),
  assemblyPointer: text.includes('提示词装配') && text.includes('去运维页'),
  // UI-1A：卡片与表格收成一组公共类，两套实现（shared 的 card 与设置页的 consoleCard）都要落到
  // `.lb-card*`，否则说明又有人写回一份内联样式，深蓝科技风会再次分裂。
  ui1aCard: text.includes('.lb-card') && text.includes('lb-card-title'),
  ui1aCardShared: text.includes("className: 'lb-card'"),
  ui1aTable: text.includes('.lb-table'),
  // 第 152 轮：`.lb-pill` 必须是**真接上**的（产物里有 className 调用），不能只定义一段没人用的 CSS。
  ui1aPill: text.includes('.lb-pill') && text.includes("className: 'lb-pill'"),
  // 第 152 轮：兜底配色只许长在公共变量层——深色主题下的深蓝兜底与浅色兜底都要在，
  // 且卡片类里不许再出现写死的 hex（否则等于绕过变量层各画一套）。
  ui1aDarkFallback: text.includes('prefers-color-scheme: dark') && text.includes('#0b1220') && text.includes('#f4f6f9'),
  // UI-1A：一级页签保持六项且顺序固定（花费仍在一级，2026-11-26 用户指令优先于 v4.3 §2.2 的五页收编）。
  // UI-1B：时段编辑器的两种视图都必须进产物——网格是 7 行 × 24 格的**真按钮**（键盘与鼠标
  // 走同一个 onClick），文本与网格共享一份草稿；少了任何一个，VIS-04/VIS-06 就不成立。
  ui1bGrid: text.includes("id: 'lb-sched-cell-'") && text.includes('.lb-sched-cell') && text.includes("'aria-pressed'") && text.includes('.lb-sched-cell[aria-pressed=true]'),
  ui1bPane: text.includes("id: 'lb-sched-pane-text'") && text.includes("id: 'lb-sched-pane-grid'") && text.includes("id: 'lb-sched-lines'"),
  ui1bDraft: text.includes('applyScheduleDraft(') && text.includes('qqToggleHour(') && text.includes('qqLinesToWindows('),
  // 第 153 轮复核：网格要有行列语义与方向键移格，文本解析失败要有可见错误且不许被旧草稿覆盖。
  ui1bKeys: text.includes("role: 'grid'") && text.includes("role: 'gridcell'") && text.includes('qqStepCell(') &&
    text.includes("id: 'lb-sched-text-error'") && text.includes("if (scheduleTextError !== '')"),
  // QQ-UI-3a：诊断行要有可读摘要、行内详情、深链按钮，并且详情明确标「当时未记录」。
  ui3aDiag: text.includes('lb-diag-summary-') && text.includes('lb-diag-detail-') &&
    text.includes('lb-diag-open-') && text.includes('查看对象策略') &&
    text.includes('策略来源：当时未记录') && text.includes('允许时段：当时未记录'),
  // QQ-UI-3b：联系人策略要有对象表、可开抽屉、对象已移除时的提示，且额度如实标「未接入」。
  ui3bObjects: text.includes('lb-object-table') && text.includes('lb-object-drawer') &&
    text.includes('lb-object-missing') && text.includes('lb-object-limit-input') &&
    text.includes('contact-limits') && text.includes('—（不适用）'),
  // 第 172 轮：诊断分类要是有状态的筛选（按钮带 aria-pressed，列表按它过滤）。
  ui3bCats: text.includes('lb-diag-cat-') && text.includes("'aria-pressed': diagCategory === name") &&
    text.includes('qqDiagReason(item).category === diagCategory'),
  // QQ-UI-3c：模型页先回答「配置在哪、对谁生效」——宿主配置文件 / 新建 Agent 的配置 / 适用范围说明。
  ui3cEffective: text.includes('QQ 模型配置与适用范围') && text.includes('宿主当前配置') &&
    text.includes('新建 QQ Agent 的模型配置') && text.includes('lb-model-scope-note') &&
    text.includes('已保存的推理档位') && text.includes('modelEffective?.host'),
  // QQ-UI-3d：运行日志是整宽表格（时间/级别/内容三列、行 id 带 seq）、清空按钮改名、
  // 暂停时记下并恢复滚动位置、详情直接显示结构化原因码与对象（没有就写未记录）。
  ui3dLogs: text.includes('lb-log-table') && text.includes('lb-log-row-${item.seq}') &&
    text.includes("h('span', null, '时间')") && text.includes('lb-log-clear') &&
    text.includes('清空当前视图') && text.includes('logScrollerRef') && text.includes('logScrollTop') &&
    text.includes('lb-log-detail-reason') && text.includes('lb-log-detail-object') &&
    text.includes("selectedLog.reason ?? '未记录'"),
  // QQ-UI-3e：运行概览的三个计数是可点的按钮（收到不做假链接）、计数与事件口径不同要写在界面上；
  // 每个入口按计数来源预设「方向 / 对象 / 结果」并清掉无关筛选（第 179 轮），工作区四行各带 id。
  ui3eOps: text.includes('lb-stat-${key}') && text.includes('lb-stat-hint') &&
    text.includes('lb-stat-received') === false &&
    text.includes('setFilterResult(preset.result)') && text.includes('setFilterDirection(preset.direction)') &&
    text.includes('setFilterTarget(preset.target)') && text.includes("setDiagCategory('全部')") &&
    text.includes('setFilterContact(\'\')') && text.includes("setQqSection('events')") &&
    text.includes("direction: 'in', target: 'private'") &&
    text.includes('lb-ws-four') && text.includes('lb-ws-target') && text.includes('lb-ws-receipt') &&
    text.includes('lb-ws-verify') && text.includes('lb-ws-readback') && text.includes('最近有效读回'),
  // QQ-UI-3f：对象表列宽交给 CSS 类（行内不再写死六列），单列时把列名显示出来；
  // 抽屉标题与动作行各带标记并贴住两端，Esc 与「关闭」走同一条出口；
  // 第 181 轮：底栏也要能直接保存，行用 data-object-row-key，找回按钮只认 button[data-object-key]。
  // 第 182 轮：按下标兜底前必须先核对对象键，核对不过就回对象表的稳定入口（联系人策略页签有 id）。
  ui3fResponsive: text.includes('lb-obj-head') && text.includes('lb-obj-row') &&
    text.includes('lb-obj-cell-label') && text.includes('lb-object-drawer-actions') &&
    text.includes("'data-dsh-part': 'drawer-head'") && text.includes("'data-dsh-part': 'drawer-actions'") &&
    text.includes('closeObjectDrawer') && text.includes("event?.key ?? ''") &&
    // 用户 m16579：白名单吃逗号、时段可直接按对象新增、这一页不再有黑名单写入口。
    text.includes('lb-sched-pick') && text.includes('splitAccessList') &&
    text.includes('逗号或换行分隔') && text.includes('把号码从白名单里移出会撤销该对象的白名单访问') &&
    text.includes('lb-blocked') === false &&
    text.includes('lb-object-drawer-save') && text.includes('保存时段') &&
    text.includes('data-object-row-key') && text.includes('button[data-object-key=') &&
    text.includes('void saveSchedule(drawerRow.key)') &&
    text.includes("id: 'lb-qq-tab-' + id") && text.includes('objectDrawerIndex') &&
    text.includes("getAttribute?.('data-object-key') === key") &&
    text.includes("getElementById('lb-qq-tab-contacts')") &&
    text.includes("gridTemplateColumns: '1.3fr 0.8fr 1.5fr 1fr 1fr 0.6fr'") === false,
  // QQ-UI-6c 第 1 项：工作区目录可保存（覆盖文件，下次启动生效），页面上同时有
  // 「已保存、待重启」这一行与「旧会话不搬家」的说明。
  ui6cWorkspaceDir: text.includes('lb-ws-dir-input') && text.includes('lb-ws-dir-save') &&
    text.includes('已保存、待重启') && text.includes("action: 'dir'") &&
    text.includes('既有会话仍从原目录打开'),
  // QQ-UI-6c 第 2 项：白名单对象逐个可点开——没会话显示「创建并打开」，有的显示「打开会话」，
  // 令牌只回传不展示（完整号不出插件）。
  ui6cWorkspaceObjects: text.includes('lb-obj-row-') && text.includes('lb-obj-open-') &&
    text.includes('创建并打开') && text.includes('打开会话') && text.includes('openObjectSession') &&
    text.includes("action: 'open'") && text.includes('尚未创建'),
  // UI-6c 第 ③ 项：原生选择器只回填、保存仍走「保存目录」；取消/超时保留原值。
  ui6cDirPicker: text.includes('lb-snowluma-pick') && text.includes('选择目录…') &&
    text.includes("action: 'pick-start'") && text.includes("action: 'pick-poll'") &&
    text.includes('lb-snowluma-pick-note') && text.includes('点「保存目录」才生效') &&
    text.includes('输入框保持原值'),
  // QQ-UI-4 C1：分钟/每日额度的两个入口（默认卡 + 抽屉）与四种状态文案都必须在客户端里接上，
  // 否则后端再对、页面上也看不见。
  ui4cQuota: text.includes('lb-quota-default-minute') && text.includes('lb-quota-default-day') &&
    text.includes('lb-quota-default-save') && text.includes('lb-object-minute-input') &&
    text.includes('lb-object-day-input') && text.includes('lb-object-quota-save') &&
    text.includes('lb-object-quota-inherit') && text.includes('/api/psyche/qq/admin/quota') &&
    text.includes('已保存，当前桥不支持应用此配置') && text.includes('已保存，运行时额度与配置不一致') &&
    text.includes('运行时未核验'),
  // 第 216 轮 C2：自然日时区要有输入与提示。
  ui4cTimeZone: text.includes('lb-quota-default-zone') && text.includes('自然日时区'),
  // QQ-UI-5：黑话词库卡（对象 + 搜索 + 新建 + 确认/停用/归档 + 提示位）。
  ui5Slang: text.includes('lb-slang-object') && text.includes('lb-slang-load') && text.includes('lb-slang-search') &&
    text.includes('lb-slang-term') && text.includes('lb-slang-meaning') && text.includes('lb-slang-add') &&
    text.includes('lb-slang-note') && text.includes('/api/psyche/qq/admin/slang') &&
    text.includes('确认后才会用进回复'),
  ui1aTabs: (() => {
    const wanted = ['概览', '记忆', '情绪', '花费', 'QQ', '设置']
    let from = 0
    for (const label of wanted) {
      const at = text.indexOf(`label: '${label}'`, from)
      if (at === -1) return false
      from = at + 1
    }
    return true
  })(),
}
console.log(JSON.stringify({ file, bytes: Buffer.byteLength(text), bad, hasEsm, loads, marks }, null, 2))
if (bad || hasEsm || !loads || Object.values(marks).some((ok) => !ok)) process.exitCode = 1

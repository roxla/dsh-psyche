// 心灵 · 浏览器半侧：共享工具（样式、UI 原语、格式化、取数钩子）
//
// 页签组件共同依赖的底座：PANEL_CSS 一次注入、ui*/card/row/pill 等原语、fmt* 格式化、
// usePanel（20 秒轮询面板快照）与 useEndpoint（按 tick 重取只读路由）。


/** 统一读错误体：兼容 `{error:'文案'}` 与 `{ok:false,error:{code,message}}`。 */
const errorMessageOf = (body: any, fallback: string): string => {
  const raw = body && body.error
  if (typeof raw === 'string' && raw) return raw
  if (raw && typeof raw.message === 'string' && raw.message) return raw.message
  const code = body && typeof body.code === 'string' ? body.code : ''
  return code || fallback
}

// UI-1：所有样式限定在 main 内；宿主 token 决定颜色，容器宽度决定布局。
const PANEL_CSS = `
  .lb-panel {
    --lb-bg:var(--dsw-alias-bg-base,#f4f6f9); --lb-panel:var(--dsw-alias-bg-layer-1,#fff);
    --lb-raised:var(--dsw-alias-bg-layer-2,#eef1f5); --lb-text:var(--dsw-alias-label-primary,#182338);
    --lb-muted:var(--dsw-alias-label-secondary,#526078); --lb-line:var(--dsw-alias-border-l1,#dce1e8);
    --lb-line-strong:var(--dsw-alias-border-l2,#aab4c2); --lb-accent:var(--dsw-alias-brand-primary,#4263c7);
    --lb-ok:var(--dsw-alias-state-success-primary,#247547); --lb-warn:var(--dsw-alias-state-warn-primary,#946000);
    --lb-error:var(--dsw-alias-state-error-primary,#b63131);
    --lb-soft:color-mix(in srgb,var(--lb-text) 4%,var(--lb-panel));
    --lb-accent-soft:color-mix(in srgb,var(--lb-accent) 14%,var(--lb-panel));
    --lb-ok-bg:color-mix(in srgb,var(--lb-ok) 12%,var(--lb-panel));
    --lb-warn-bg:color-mix(in srgb,var(--lb-warn) 12%,var(--lb-panel));
    --lb-error-bg:color-mix(in srgb,var(--lb-error) 12%,var(--lb-panel));
    display:flex; flex-direction:column; width:100%; height:100%; min-width:0; min-height:0;
    overflow:hidden; color:var(--lb-text); background:var(--lb-bg); font-size:14px; line-height:1.6;
    container-type:inline-size; container-name:psyche;
  }
  /* UI-1A 配色兜底：宿主不给 token 时，深色主题用深蓝科技风，浅色主题用上面的浅色兜底。
     兜底只在这一层（--lb-* 变量）定义，卡片/表格不允许各自写死颜色。 */
  @media (prefers-color-scheme: dark) {
    .lb-panel {
      --lb-bg:var(--dsw-alias-bg-base,#0b1220); --lb-panel:var(--dsw-alias-bg-layer-1,#111b2e);
      --lb-raised:var(--dsw-alias-bg-layer-2,#16233a); --lb-text:var(--dsw-alias-label-primary,#e6edf7);
      --lb-muted:var(--dsw-alias-label-secondary,#93a4bd); --lb-line:var(--dsw-alias-border-l1,#22304a);
      --lb-line-strong:var(--dsw-alias-border-l2,#3a4c6b); --lb-accent:var(--dsw-alias-brand-primary,#4c8dff);
      --lb-ok:var(--dsw-alias-state-success-primary,#3fb27f); --lb-warn:var(--dsw-alias-state-warn-primary,#d9a44a);
      --lb-error:var(--dsw-alias-state-error-primary,#ff6b6b);
    }
  }
  .lb-panel,.lb-panel * { box-sizing:border-box }
  .lb-panel button,.lb-panel select { font:inherit }
  .lb-panel :focus-visible { outline:2px solid var(--lb-accent); outline-offset:3px }
  .lb-header-actions { margin-left:auto; display:flex; flex-wrap:wrap; align-items:center; gap:12px }
  .lb-updated,.lb-help { font-size:12px; color:var(--lb-muted) }
  .lb-tabs { display:flex; flex:none; gap:4px; padding:0 24px; overflow-x:auto; border-bottom:1px solid var(--lb-line); }
  /* QQ 运行管理基础容器，由工作台改写卡片和导航的主题语义。 */
  .lb-qq-ops { display:flex; flex-direction:column; gap:16px; min-width:0 }
  .lb-qq-band { display:flex; align-items:stretch; flex-wrap:wrap; border:1px solid var(--lb-line); border-radius:10px; background:var(--lb-panel); overflow:hidden }
  .lb-qq-band-main { flex:1 1 300px; display:flex; align-items:center; gap:12px; padding:18px 20px; min-width:0 }
  .lb-qq-band-flow { flex:0 0 auto; display:flex; align-items:center; gap:6px; padding:18px 20px; border-left:1px solid var(--lb-line) }
  .lb-qq-band-action { flex:0 0 auto; display:flex; align-items:center; padding:18px 20px; border-left:1px solid var(--lb-line) }
  .lb-qq-provider-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr)); gap:12px }
  .lb-qq-provider-fields > label { display:grid; gap:6px; min-width:0 }
  .lb-qq-provider-fields .lb-input { width:100%; min-width:0; box-sizing:border-box }
  .lb-qq-pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:16px; align-items:stretch }
  /* ── QQ-UI-3f：125% / 150% 缩放下三列折两列、再折单列。一律按容器宽度折，不做 JS 测量；
     缩放会等比例缩小容器宽度，所以同一条容器查询在 125% / 150% 下自然命中更窄的那一档。 */
  .lb-obj-head,.lb-obj-row { display:grid; grid-template-columns:minmax(130px,1.2fr) minmax(72px,.65fr) minmax(105px,1fr) minmax(115px,1fr) minmax(92px,.8fr) 76px; gap:12px; align-items:center; padding:9px 8px }
  .lb-obj-head { font-size:12px; color:var(--lb-muted); background:var(--lb-soft); border-radius:8px }
  .lb-obj-row { font-size:13px; border-bottom:1px solid var(--lb-line) }
  .lb-obj-row > * { min-width:0 }
  .lb-obj-name { white-space:nowrap; font-variant-numeric:tabular-nums }
  .lb-obj-row > button { justify-self:start }
  .lb-obj-row:last-of-type { border-bottom:0 }
  .lb-obj-row[data-selected=true] { background:var(--lb-accent-soft) }
  /* 单列时每个值前面带上列名，否则六列折成一行行数字就看不出哪个是哪个。 */
  .lb-obj-cell-label { display:none; color:var(--lb-muted); margin-right:6px }
  @container psyche (max-width:1199px) {
    .lb-metrics { grid-template-columns:repeat(2,minmax(0,1fr)) }
  }
  .lb-qq-stats { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); border:1px solid var(--lb-line); border-radius:10px; background:var(--lb-panel); overflow:hidden }
  .lb-qq-stat { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px 18px; border-left:1px solid var(--lb-line); min-width:0 }
  .lb-qq-stat:first-child { border-left:0 }
  .lb-qq-stat-label { font-size:12px; color:var(--lb-muted) }
  .lb-qq-stat-value { font-size:22px; font-weight:600; line-height:1.2; font-variant-numeric:tabular-nums }
  .lb-qq-card { display:flex; flex-direction:column; border:1px solid var(--lb-line); border-radius:10px; background:var(--lb-panel); min-width:0 }
  .lb-qq-card-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:14px 18px; border-bottom:1px solid var(--lb-line) }
  .lb-qq-card-head h3 { margin:0; font-size:14px; font-weight:600 }
  .lb-qq-card-body { padding:6px 18px 14px; min-width:0; flex:1 1 auto }
  .lb-qq-card-body > div:first-child > div:first-child { border-top:0 }
  .lb-qq-card-foot { display:flex; align-items:center; gap:8px; padding:12px 18px; border-top:1px solid var(--lb-line) }
  .lb-qq-tabs { display:flex; gap:28px; border-bottom:1px solid var(--lb-line); overflow-x:auto }
  .lb-qq-tabs button { appearance:none; background:transparent; border:0; border-bottom:2px solid transparent; margin-bottom:-1px; padding:10px 2px; color:var(--lb-muted); font-size:13px; cursor:pointer; white-space:nowrap }
  .lb-qq-tabs button:hover { color:var(--lb-text) }
  .lb-qq-tabs button[aria-selected=true] { color:var(--lb-text); border-bottom-color:var(--lb-accent); font-weight:600 }
  .lb-qq-log-head, .lb-qq-log-row { display:grid; grid-template-columns:84px 52px minmax(0,1fr); gap:12px; align-items:baseline }
  .lb-qq-log-head { font-size:11px; color:var(--lb-muted); padding:0 0 8px; border-bottom:1px solid var(--lb-line) }
  .lb-qq-log-row { font-size:11px; padding:7px 0; border-bottom:1px dashed color-mix(in srgb,var(--lb-line) 70%,transparent) }
  .lb-qq-log-row:last-child { border-bottom:0 }
  .lb-qq-log-msg { min-width:0; overflow-wrap:anywhere }
  @container psyche (max-width: 860px) {
    .lb-qq-pair { grid-template-columns:minmax(0,1fr) }
    .lb-qq-band-flow, .lb-qq-band-action { width:100%; border-left:0; border-top:1px solid var(--lb-line) }
    .lb-qq-stats { grid-template-columns:repeat(2,minmax(0,1fr)) }
    .lb-qq-stat:nth-child(3) { border-left:0 }
    .lb-qq-stat:nth-child(n+3) { border-top:1px solid var(--lb-line) }
  }
  .lb-tab { flex:none; appearance:none; background:transparent; border:0; border-bottom:2px solid transparent; color:var(--lb-muted); padding:10px 14px; white-space:nowrap; cursor:pointer; }
  .lb-tab[aria-selected=true] { color:var(--lb-text); background:var(--lb-accent-soft); border-bottom-color:var(--lb-accent); font-weight:600 }
  .lb-canvas { flex:1 1 auto; min-width:0; min-height:0; overflow:auto; overflow-x:hidden; padding:24px; }
  .lb-canvas-sea { padding:0; overflow:hidden; position:relative }
  .lb-stack { display:flex; flex-direction:column; gap:16px; min-width:0 }
  .lb-memory-search { width:100%; box-sizing:border-box; margin:6px 0 4px; }
  .lb-memory-item { padding:8px 0; border-top:1px dashed rgba(127,127,127,0.2); }
  .lb-memory-head { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; font-size:13px; }
  .lb-memory-statement { min-width:0; overflow-wrap:anywhere; }
  .lb-history-times { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr)); gap:12px; }
  .lb-history-times > label, .lb-history-times input { min-width:0; width:100%; box-sizing:border-box; }
  .lb-seg { display:inline-flex; gap:4px; flex-wrap:wrap; }
  .lb-seg button[aria-pressed=true] { border-color:var(--lb-accent); color:var(--lb-text); }
  .lb-radar-numbers { display:flex; flex-direction:column; gap:4px; }
  .lb-radar-row { display:flex; justify-content:space-between; gap:10px; font-size:12px; padding:3px 0; border-bottom:1px solid var(--lb-line); }
  .lb-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:16px; min-width:0; }
  .lb-grid > *, .lb-stack > * { min-width:0 }
  .lb-section { padding:20px; border:1px solid var(--lb-line); border-radius:10px; background:var(--lb-panel); overflow-wrap:anywhere; }
  .lb-section-head { display:flex; align-items:center; flex-wrap:wrap; justify-content:space-between; gap:8px; margin-bottom:16px; }
  .lb-section h2,.lb-section h3 { margin:0; font-size:15px; font-weight:600 }
  /* ── UI-1A：统一卡片。此前 shared 的 card() 与设置页的 consoleCard() 各写一套内联样式，
     同一页里两张卡片的圆角、内距、标题字号会差一档；这里收成一组类，两处都渲染成同一形状。
     颜色仍全部走 --lb-*（宿主 token 优先），深色/浅色由宿主决定，styles 不写死色值。 */
  .lb-card { display:flex; flex-direction:column; gap:10px; min-width:0; padding:16px 18px; border:1px solid var(--lb-line); border-radius:10px; background:var(--lb-panel); overflow-wrap:anywhere; }
  .lb-card-full { grid-column:1 / -1 }
  .lb-card-head { display:flex; align-items:baseline; justify-content:space-between; gap:12px; min-height:22px; }
  .lb-card-title { position:relative; margin:0; padding-left:9px; font-size:14px; font-weight:600; line-height:1.4 }
  .lb-card-title::before { content:''; position:absolute; left:0; top:2px; bottom:2px; width:2px; border-radius:1px; background:var(--lb-accent); }
  .lb-card-kicker { font-size:10px; letter-spacing:.16em; color:var(--lb-muted); }
  .lb-card-extra { flex:none; display:flex; align-items:center; gap:8px }
  .lb-card-body { display:flex; flex-direction:column; gap:10px; min-width:0; font-size:13px }
  /* 表格：两张页面各写过一遍表头/行样式，这里统一成一张表样子（等宽数字 + 细线）。 */
  .lb-table { width:100%; border-collapse:collapse; font-size:12px }
  .lb-table th { text-align:left; font-weight:500; color:var(--lb-muted); padding:0 10px 8px 0; border-bottom:1px solid var(--lb-line); white-space:nowrap }
  .lb-table td { padding:8px 10px 8px 0; border-bottom:1px dashed color-mix(in srgb,var(--lb-line) 70%,transparent); vertical-align:top; overflow-wrap:anywhere }
  .lb-table tr:last-child td { border-bottom:0 }
  .lb-table .lb-num { font-variant-numeric:tabular-nums }
  .lb-pill { display:inline-flex; align-items:center; font-size:11px; padding:2px 9px; border-radius:999px; border:1px solid var(--lb-line); color:var(--lb-muted); white-space:nowrap }
  /* QQ-UI-1B：7×24 整点骨架。格子是 button，键盘与鼠标走同一套 onClick（VIS-06）。 */
  .lb-sched-grid { display:inline-flex; flex-direction:column; gap:2px }
  .lb-sched-row { display:flex; gap:2px; align-items:center }
  .lb-sched-day { flex:0 0 34px; font-size:11px; color:var(--lb-muted) }
  .lb-sched-tick { flex:0 0 14px; font-size:9px; color:var(--lb-muted); text-align:center }
  .lb-sched-cell { flex:0 0 14px; width:14px; height:16px; padding:0; border:1px solid var(--lb-line); border-radius:3px; background:transparent; cursor:pointer }
  .lb-sched-cell:hover:not(:disabled) { border-color:var(--lb-accent) }
  .lb-sched-cell[aria-pressed=true] { background:var(--lb-accent); border-color:var(--lb-accent) }
  .lb-metrics { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:16px; }
  .lb-metric { background:var(--lb-panel); padding:20px; border:1px solid var(--lb-line); border-radius:10px; min-width:0; }
  .lb-metric strong { display:block; margin:8px 0 4px; font-size:28px; line-height:1.2; font-weight:600; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
  .lb-button { appearance:none; display:inline-flex; align-items:center; justify-content:center; gap:8px; min-height:36px; padding:6px 12px; border:1px solid var(--lb-line); border-radius:6px; background:var(--lb-panel); color:var(--lb-text); cursor:pointer; text-decoration:none; }
  .lb-button:hover:not(:disabled), .lb-tab:hover { background:var(--lb-soft) }
  .lb-button-primary { background:var(--lb-accent-soft); border-color:var(--lb-accent); }
  .lb-button:disabled,.lb-select:disabled { opacity:.6; cursor:not-allowed }
  .lb-badge { display:inline-flex; align-items:center; gap:6px; font-size:12px; border-radius:4px; padding:2px 8px; background:var(--lb-soft); color:var(--lb-muted); white-space:nowrap; }
  .lb-badge-ok { color:var(--lb-ok); background:var(--lb-ok-bg) }
  .lb-badge-warn { color:var(--lb-warn); background:var(--lb-warn-bg) }
  .lb-badge-error { color:var(--lb-error); background:var(--lb-error-bg) }
  .lb-alert { padding:12px 16px; border:1px solid var(--lb-line); border-radius:6px; background:var(--lb-error-bg); color:var(--lb-error); overflow-wrap:anywhere; }
  .lb-row { display:flex; justify-content:space-between; align-items:flex-start; gap:24px; padding:16px 0; border-top:1px solid var(--lb-line); }
  .lb-row:first-child { border-top:0; padding-top:0 }
  .lb-row:last-child { padding-bottom:0 }
  .lb-row-label { flex:1; min-width:0 }
  .lb-row-title { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:4px }
  .lb-row-title label { font-weight:500; display:block; margin-bottom:0 }
  .lb-row-value { flex:0 1 48%; min-width:0; text-align:right; overflow-wrap:anywhere; }
  .lb-select { appearance:auto; min-height:36px; max-width:100%; border:1px solid var(--lb-line-strong); border-radius:6px; padding:6px 10px; background:var(--lb-panel); color:var(--lb-text); }
  .lb-save { min-height:20px; font-size:12px; margin-top:4px; color:var(--lb-muted); }
  .lb-save-error { color:var(--lb-error) }
  .lb-filter { display:flex; flex-wrap:wrap; gap:8px }
  .lb-filter [aria-pressed=true] { border-color:var(--lb-accent); background:var(--lb-accent-soft) }
  .lb-links { display:flex; gap:8px; flex-wrap:wrap; margin-top:16px }
  .lb-details > summary { cursor:pointer; padding:12px 0; font-weight:500; }
  .lb-details[open] > summary { margin-bottom:12px }
  .lb-detail-grid > section { box-shadow:none!important; }
  .lb-detail-grid h3 > span:first-child { display:none }
  @container psyche (max-width:899px) {
    .lb-grid,.lb-metrics { grid-template-columns:minmax(0,1fr) }
    /* 3f：六列对象表在单列宽度下折成一行一条，列名靠 .lb-obj-cell-label 带出来。 */
    .lb-obj-head { display:none }
    .lb-obj-row { grid-template-columns:minmax(0,1fr); gap:2px; padding:8px 2px }
    .lb-obj-cell-label { display:inline }
    .lb-row { flex-direction:column; gap:12px }
    .lb-row-value { flex:auto; width:100%; text-align:left }
    .lb-tabs { padding:0 16px }
    .lb-canvas { padding:16px }
    .lb-canvas-sea { padding:0 }
    .lb-section,.lb-metric { padding:16px }
    .lb-updated { display:none }
  }
  @media (pointer:coarse) { .lb-button,.lb-select,.lb-tab { min-height:44px } }
  @media (prefers-reduced-motion:no-preference) { .lb-button,.lb-tab { transition:background-color 150ms,color 150ms } }
`
function uiBadge(label: string, kind = ''): any {
  return h('span', { className: 'lb-badge' + (kind ? ' lb-badge-' + kind : '') }, label)
}
function uiButton(label: string, action: () => void, extra: any = {}): any {
  return h('button', { type: 'button', className: 'lb-button', onClick: action, ...extra }, label)
}
function uiSection(title: string, body: any, extra?: any): any {
  return h('section', { className: 'lb-section' },
    h('div', { className: 'lb-section-head' }, h('h2', null, title), extra), body)
}
function uiRow(label: string, value: any, help?: string): any {
  return h('div', { className: 'lb-row', key: label },
    h('div', { className: 'lb-row-label' }, h('div', null, label), help ? h('div', { className: 'lb-help' }, help) : null),
    h('div', { className: 'lb-row-value' }, value))
}

// 调色板只用半透明灰 + 一绿一红：不判断宿主深浅主题，靠 rgba 灰自适应。
const MUTED = 'var(--lb-muted, var(--dsw-alias-label-secondary))'
const FAINT = MUTED
const LINE = '1px solid var(--lb-line, var(--dsw-alias-border-l1))'
const OK = 'var(--lb-ok, var(--dsw-alias-state-success-primary))'
const BAD = 'var(--lb-error, var(--dsw-alias-state-error-primary))'

/**
 * 通用卡片：标题行（左标题 / 右 extra 插槽）+ 正文，纯展示、无副作用。
 * UI-1A：形状交由 `.lb-card*` 类决定，与设置页的 consoleCard 渲染成同一张卡。
 * @param title 标题；@param body 正文节点；@param extra 右侧插槽，常放 pill
 */
function card(title: string, body: any, extra?: any): any {
  return h(
    'section',
    { className: 'lb-card', 'data-dsh-part': 'card' },
    h(
      'div',
      { className: 'lb-card-head' },
      h('h3', { className: 'lb-card-title' }, title),
      extra ? h('div', { className: 'lb-card-extra' }, extra) : null,
    ),
    h('div', { className: 'lb-card-body' }, body),
  )
}

/**
 * 一行键值对：左灰标签 + 右值（可带灰色小字 hint），值允许断行。
 * @param label 左标签；@param value 值节点或文本；@param hint 值后的小字
 */
function row(label: string, value: any, hint?: string): any {
  return h(
    'div',
    {
      key: `${label}`,
      style: {
        display: 'flex',
        gap: 12,
        alignItems: 'baseline',
        justifyContent: 'space-between',
        padding: '4px 0',
        fontSize: 13,
      },
    },
    h('span', { style: { color: MUTED, flex: '0 0 auto' } }, label),
    h(
      'span',
      { style: { textAlign: 'right', wordBreak: 'break-all' } },
      value,
      hint
        ? h('span', { style: { color: FAINT, marginLeft: 6, fontSize: 12 } }, hint)
        : null,
    ),
  )
}

/**
 * 小胶囊徽章。颜色由调用方给（OK / BAD / MUTED 或主题色），纯展示。
 * UI-1A：外形走 `.lb-pill`，只把调用方的颜色作为边框/文字色传进去。
 * @param text 徽章文字；@param color 边框与文字同色
 */
function pill(text: string, color: string): any {
  return h(
    'span',
    {
      className: 'lb-pill',
      style: {
        borderColor: color,
        color,
      },
    },
    text,
  )
}

/**
 * 空态占位：一行灰字。所有「还没有数据」都走它，保证空态样式一致。
 * @param text 提示文案
 */
function empty(text: string): any {
  return h(
    'div',
    { style: { color: FAINT, fontSize: 13, padding: '10px 0' } },
    text,
  )
}

/**
 * 开关：checked 严格等于 true 才算开；onToggle 传 null 表示只读（去插件设置页改）。
 * 禁用时保留形状并置灰而不藏起来——让人看得见「这项存在，只是这里改不了」。
 * @param title 悬停说明，常用来解释为什么禁用
 */
function switchBox(checked: boolean, onToggle: (() => void) | null, title?: string): any {
  const on = checked === true
  // 用「有没有传函数」判断可点，不另传 disabled 参数：调用点多，少一个开关少一处错。
  const clickable = typeof onToggle === 'function'
  return h(
    'button',
    {
      type: 'button',
      role: 'switch',
      'aria-checked': on,
      title: title ?? undefined,
      disabled: !clickable,
      onClick: clickable ? onToggle : undefined,
      style: {
        appearance: 'none',
        flex: '0 0 auto',
        width: 38,
        height: 22,
        padding: 2,
        borderRadius: 999,
        border: `1px solid ${on ? OK : 'rgba(127,127,127,0.45)'}`,
        background: on ? OK : 'transparent',
        cursor: clickable ? 'pointer' : 'not-allowed',
        opacity: clickable ? 1 : 0.45,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: on ? 'flex-end' : 'flex-start',
        transition: 'background 120ms ease, justify-content 120ms ease',
      },
    },
    h('span', {
      style: {
        display: 'block',
        width: 16,
        height: 16,
        borderRadius: '50%',
        background: on ? '#fff' : 'rgba(127,127,127,0.75)',
      },
    }),
  )
}

/**
 * 字节数转人读单位（B / KB / MB，到 MB 封顶）。状态页与运维页共用。
 * @param bytes 任意值；非数字按 0 处理，避免 NaN 直接出现在界面上
 */
function fmtBytes(bytes: any): string {
  const n = typeof bytes === 'number' ? bytes : 0
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

/**
 * 把设置字段的原始值转成展示文本：布尔给「开 / 关」，空值给「（空）」。
 * @param field 设置字段；带 unit 时把单位拼在值后面
 */
function fmtValue(field: FieldView): string {
  const value = field.value
  if (typeof value === 'boolean') return value ? '开' : '关'
  if (value === null || value === undefined || value === '') return '（空）'
  const text = String(value)
  return field.unit ? `${text} ${field.unit}` : text
}

// 时间只给两种格式：2026-11-01 20:12:33 / 2026-11-01（本地时区）
/** 两位补零。手写而不用 toLocaleString：不同宿主内核的默认格式并不一致。 */
function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * 宽松解析时间：null / 空串 / 非法日期一律返回 null，由调用方统一走 fallback。
 * @param value Date 实例或任意可被 new Date 解析的值
 */
function toDate(value: any): any {
  if (value === null || value === undefined || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return isNaN(date.getTime()) ? null : date
}

/**
 * 完整时间：2026-11-01 20:12:33（本地时区）。解析失败退回 fallback，再不行给「—」。
 * @param value 原始时间；@param fallback 自定义兜底文案
 */
function fmtTime(value: any, fallback?: string): string {
  const date = toDate(value)
  if (!date) return fallback ?? '—'
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    ` ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  )
}

/**
 * 只到天：2026-11-01（本地时区）。用于跨度、备份日期这类不需要秒的地方。
 * @param value 原始时间；@param fallback 自定义兜底文案
 */
function fmtDate(value: any, fallback?: string): string {
  const date = toDate(value)
  if (!date) return fallback ?? '—'
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

// ── 数据 ──────────────────────────────────────────────────────
/**
 * 取整包面板快照，并自己管轮询：每 POLL_MS 秒把 tick 推一格，tick 变就重新 fetch。
 * @returns data / error / reload；reload 只是推 tick，不直接发请求
 * 副作用：一个 setInterval + 每 tick 一次 fetch；卸载时两者都收干净。
 */
type PrefKey = 'sea' | 'promptSection'
type PrefState = { pending: boolean; error: string | null; saved: boolean }
const PREF_KEYS: PrefKey[] = ['sea', 'promptSection']
function validPrefs(value: any): value is PanelData['prefs'] {
  return value && typeof value.sea === 'boolean' &&
    (value.promptSection === null || typeof value.promptSection === 'boolean')
}

/** 同一页面生命周期内保留逐项写状态；旧 panel/完整 POST 响应不能覆盖其他项。 */
let psycheOwnerKey: CryptoKey | null = null
// A new token within this epoch is a renewal. An epoch change retires the
// authorization even when this page missed another window's lock message.
let ownerProofEpoch: string | undefined
type OwnerSession = { token: string; until: number }
type OwnerTransport = (path: string, init?: any) => Promise<any>
const ownerSessions = new Map<string, WeakMap<OwnerTransport, OwnerSession>>()
const ownerRenewals = new Map<string, WeakMap<OwnerTransport, { pending: Promise<OwnerSession> }>>()
const ownerBrowserFetch: OwnerTransport = (target, options) => browser.fetch(target, options)
let ownerBusyUntil = 0

let ownerRevision = 0
let ownerRequests: AbortController | undefined
let ownerLockReason: 'initial' | 'locking' | 'locked' | 'unconfirmed' | 'invalid' | 'host' | 'changed' | 'restore' = 'initial'
const ownerSubscribers = new Set<() => void>()
const memoryAccessSubscribers = new Set<() => void>()

let memoryEpoch = 0
let memoryChannel: BroadcastChannel | undefined

function subscribeMemoryChanges(): () => void {
  if (typeof browser.BroadcastChannel !== 'function') return () => {}
  let channel: BroadcastChannel
  try { channel = new browser.BroadcastChannel('dsh-psyche-memory-v1') }
  catch { return () => {} }
  memoryChannel = channel
  channel.onmessage = event => {
    if (event.data === 'invalidate') invalidateMemoryViews(false)
    // A remote lock can only retire access. Keep any local signed logout running.
    if (event.data === 'lock' && ownerLockReason !== 'locking') setPsycheOwnerKey(null)
  }
  return () => {
    if (memoryChannel === channel) memoryChannel = undefined
    channel.onmessage = null
    channel.close()
  }
}

function invalidateMemoryViews(broadcast = true, feedbackOnly = false): void {
  if (!feedbackOnly) memoryEpoch++
  if (broadcast) {
    try { memoryChannel?.postMessage('invalidate') }
    catch { /* Local invalidation must survive a closing window. */ }
  }
  clearMemoryReceipts()
  for (const refresh of memoryAccessSubscribers) refresh()
}
function useOwnerRevision(): number {
  const [revision, setRevision] = React.useState(ownerRevision)
  React.useEffect(() => {
    const refresh = () => setRevision(ownerRevision)
    ownerSubscribers.add(refresh)
    refresh()
    return () => { ownerSubscribers.delete(refresh) }
  }, [])
  return revision
}

function setPsycheOwnerKey(key: CryptoKey | null, reason: typeof ownerLockReason = 'locked'): void {
  ownerLockReason = key ? 'initial' : reason
  clearMemoryReceipts()
  psycheOwnerKey = key
  ownerProofEpoch = undefined
  ownerSessions.clear()
  ownerBusyUntil = 0
  notifyOwnerChange()
}

function notifyOwnerChange(): void {
  ownerRevision++
  ownerRenewals.clear()
  ownerRequests?.abort()
  ownerRequests = undefined
  for (const refresh of ownerSubscribers) refresh()
}

async function lockOwnerPanel(): Promise<void> {
  if (!psycheOwnerKey || ownerLockReason === 'locking') return
  // Retire the previous UI generation before waiting for the signed logout.
  ownerLockReason = 'locking'
  try { memoryChannel?.postMessage('lock') }
  catch { /* Continue the signed logout even if this window is closing. */ }
  clearMemoryReceipts()
  notifyOwnerChange()
  const generation = ownerRevision
  const controller = new browser.AbortController()
  const timeout = browser.setTimeout(() => {
    controller.abort()
    if (ownerRevision === generation) setPsycheOwnerKey(null, 'unconfirmed')
  }, 8000)
  try {
    const reply = await postLocalAdminJson('/api/psyche/owner/logout', {}, controller.signal)
    if (ownerRevision === generation) setPsycheOwnerKey(null, reply?.ok === true ? 'locked' : 'unconfirmed')
  } catch {
    if (ownerRevision === generation) setPsycheOwnerKey(null, 'unconfirmed')
  } finally {
    browser.clearTimeout(timeout)
  }
}

function ownerBase64Url(value: string): string {
  return btoa(value).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

async function ownerProofFor(key: CryptoKey, request: { method: string; target: string; scope: string; body: unknown },
  transport: (path: string, init?: any) => Promise<any>, signal?: AbortSignal): Promise<string> {
  const revision = ownerRevision
  const response = await transport('/api/psyche/owner/challenge', { method: 'POST', body: '{}', signal,
    headers: { 'content-type': 'application/json', 'x-psyche-admin-session': '1' } })
  if (response.status === 401) throw new Error('HTTP 401')
  const { epoch, deadline, error, fingerprint } = await response.json()
  if (!response.ok || typeof epoch !== 'string' || typeof deadline !== 'number') throw new Error(error?.code ?? 'E_OWNER_CHALLENGE')
  if (revision !== ownerRevision || psycheOwnerKey !== key || signal?.aborted) throw new Error('E_OWNER_KEY_CHANGED')
  const expected = ownerKeyDigests.get(key)
  if (expected && fingerprint !== undefined && fingerprint !== expected) throw new Error('E_OWNER_PROOF_REJECTED')
  if (ownerProofEpoch !== undefined && epoch !== ownerProofEpoch) throw new Error('E_OWNER_EPOCH_CHANGED')
  ownerProofEpoch = epoch
  const nonce = globalThis.crypto.randomUUID()
  const payload = new TextEncoder().encode(JSON.stringify(['psyche-ecosystem-owner/v1', epoch, deadline, nonce, request]))
  const signed = new Uint8Array(await globalThis.crypto.subtle.sign('Ed25519', key, payload))
  if (psycheOwnerKey !== key) throw new Error('E_OWNER_KEY_CHANGED')
  const signature = ownerBase64Url(String.fromCharCode(...signed))
  return ownerBase64Url(JSON.stringify({ epoch, deadline, nonce, signature }))
}

// An explicit page fetch and the default adapter share the current fetch
// identity. Replacing it must not transfer tokens to the new transport.
function ownerAuthority(send: OwnerTransport): OwnerTransport {
  return send === ownerBrowserFetch ? browser.fetch : send
}

// Share only a session renewal within the current page, authority and scope.
// Business requests always receive their own challenge and signature. A tab
// dismissing a single request cannot cancel another view's pending renewal.
async function ownerSessionFor(scope: string, send: OwnerTransport, signal?: AbortSignal): Promise<OwnerSession> {
  if (signal?.aborted) throw new Error('E_OWNER_KEY_CHANGED')
  const authority = ownerAuthority(send)
  let entry = ownerRenewals.get(scope)?.get(authority)
  if (!entry) {
    const revision = ownerRevision
    const path = scope === 'bootstrap' ? '/api/psyche/owner/bootstrap-session' : '/api/psyche/qq/admin/session'
    // One deadline covers the challenge, session exchange and body read.
    // An adapter can ignore abort, so race the read and publish only the winner.
    const controller = typeof browser.AbortController === 'function' ? new browser.AbortController() : undefined
    const request = ownerHttpFetch(path, { method: 'POST', body: '{}', signal: controller?.signal }, send)
      .then(async response => ({ response, result: await response.json() }))
    let timer: number | undefined
    const deadline = new Promise<never>((_, reject) => {
      if (typeof browser.setTimeout !== 'function' || ownerLockReason === 'locking') return
      timer = browser.setTimeout(() => {
        reject(new Error('E_OWNER_RENEWAL_TIMEOUT'))
        controller?.abort()
      }, 8000)
    })
    const pending = Promise.race([request, deadline]).then(({ response, result }) => {
      if (authority !== ownerAuthority(send)) throw new Error('E_OWNER_KEY_CHANGED')
      if (!response.ok || typeof result.token !== 'string' || result.scope !== scope) throw new Error(result.error?.code ?? 'E_OWNER_SESSION')
      if (revision !== ownerRevision) throw new Error('E_OWNER_KEY_CHANGED')
      const lifetime = typeof result.expiresInMs === 'number' && Number.isFinite(result.expiresInMs)
        ? Math.max(0, Math.min(600_000, result.expiresInMs) - 1_000) : 20_000
      const session = { token: result.token, until: Date.now() + lifetime }
      const sessions = ownerSessions.get(scope) ?? new WeakMap<OwnerTransport, OwnerSession>()
      sessions.set(authority, session)
      ownerSessions.set(scope, sessions)
      return session
    }).finally(() => {
      if (timer !== undefined) browser.clearTimeout(timer)
      const active = ownerRenewals.get(scope)
      if (active?.get(authority)?.pending === pending) active.delete(authority)
    })
    entry = { pending }
    const active = ownerRenewals.get(scope) ?? new WeakMap<OwnerTransport, { pending: Promise<OwnerSession> }>()
    active.set(authority, entry)
    ownerRenewals.set(scope, active)
  }
  if (!signal) return entry.pending
  const pending = entry.pending
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('E_OWNER_KEY_CHANGED'))
    signal.addEventListener('abort', abort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function ownerHttpFetch(path: string, init: any = {},
  transport: OwnerTransport = ownerBrowserFetch,
  retried = false): Promise<any> {
  const key = psycheOwnerKey
  const revision = ownerRevision
  // The backend rejects unsigned requests; the first panel response is how the UI discovers the gate.
  if (ownerLockReason === 'locking' && path !== '/api/psyche/owner/logout' &&
      path !== '/api/psyche/qq/admin/session') throw new Error('E_OWNER_KEY_CHANGED')
  if (!key) return transport(path, init)
  if (!path.startsWith('/api/psyche/') || path.includes('\\')) throw new Error('E_OWNER_ROUTE')
  if (Date.now() < ownerBusyUntil) throw new Error('E_OWNER_BUSY')
  const callerSignal = init.signal
  if (typeof browser.AbortController === 'function') {
    const generation = ownerRequests ??= new browser.AbortController()
    if (!callerSignal) init = { ...init, signal: generation.signal }
    else if (typeof browser.AbortSignal?.any === 'function') {
      init = { ...init, signal: browser.AbortSignal.any([generation.signal, callerSignal]) }
    }
  }
  const target = new URL(path, 'http://127.0.0.1')
  const scopedPath = target.pathname
  const method = String(init.method ?? 'GET').toUpperCase()
  const session = scopedPath === '/api/psyche/qq/admin/session' || scopedPath === '/api/psyche/owner/bootstrap-session'
  const bootstrap = scopedPath === '/api/psyche/owner/bootstrap-session' || /^\/api\/psyche\/(?:init|restore)(?:\/|$)/u.test(scopedPath)
  const scope = bootstrap ? 'bootstrap' : 'owner'
  const authority = ownerAuthority(transport)
  let token = ownerSessions.get(scope)?.get(authority)
  if (!session && (!token || token.until <= Date.now())) {
    token = await ownerSessionFor(scope, transport, callerSignal)
    if (revision !== ownerRevision || psycheOwnerKey !== key || init.signal?.aborted) throw new Error('E_OWNER_KEY_CHANGED')
  }
  const body = method === 'GET' ? null : JSON.parse(typeof init.body === 'string' ? init.body : '{}')
  let proof: string
  try {
    proof = await ownerProofFor(key, { method, target: scopedPath + target.search,
      scope: `${scope}:${session ? 'session' : method === 'GET' ? 'read' : 'write'}`, body }, transport, init.signal)
  } catch (error) {
    const code = error instanceof Error ? error.message : ''
    if (revision === ownerRevision && !init.signal?.aborted) {
      if (code === 'HTTP 401' || code === 'E_OWNER_PEER_EXPIRED') setPsycheOwnerKey(null, 'host')
      else if (code === 'E_OWNER_PROOF_REJECTED') setPsycheOwnerKey(null, 'invalid')
      else if (code === 'E_OWNER_EPOCH_CHANGED') setPsycheOwnerKey(null, 'changed')
    }
    throw error
  }
  if (revision !== ownerRevision || init.signal?.aborted) throw new Error('E_OWNER_KEY_CHANGED')
  if (authority !== ownerAuthority(transport)) throw new Error('E_OWNER_KEY_CHANGED')
  const response = await transport(path, { ...init, method, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
    headers: { ...init.headers, 'content-type': 'application/json', 'x-psyche-owner-proof': proof,
      ...(session ? { 'x-psyche-admin-session': '1' } : { 'x-psyche-admin': token?.token ?? '' }) } })
  if (revision !== ownerRevision || psycheOwnerKey !== key ||
      (session && (init.signal?.aborted || authority !== ownerAuthority(transport)))) throw new Error('E_OWNER_KEY_CHANGED')
  if (response.status === 401) {
    setPsycheOwnerKey(null, 'host')
    throw new Error('HTTP 401')
  }
  if (method === 'POST' && !session && response.ok &&
      (/^\/api\/psyche\/(?:disclosure|qq\/admin|init|restore)\//u.test(scopedPath) ||
       (scopedPath === '/api/psyche/prefs' && body?.sea === false) ||
       (scopedPath === '/api/psyche/ops' && !['erase-status', 'erase-proof'].includes(body?.action)) ||
       (scopedPath === '/api/psyche/ecosystem' &&
        /(?:revoke|remove|delete|erase|forget|uninstall|memory-share|source-withdraw|share-memory|share-project|set-recall-use)/u.test(body?.action)))) {
    invalidateMemoryViews(true, scopedPath === '/api/psyche/ecosystem' && body?.action === 'set-recall-use')
  }
  if (response.status === 429 || response.status === 403) {
    const payload = await response.clone().json().catch(() => null)
    const code = payload?.error?.code
    if (revision !== ownerRevision || psycheOwnerKey !== key ||
        (session && (init.signal?.aborted || authority !== ownerAuthority(transport)))) throw new Error('E_OWNER_KEY_CHANGED')
    if (response.status === 403 && code === 'E_OWNER_PEER_EXPIRED') {
      setPsycheOwnerKey(null, 'host')
      throw new Error(code)
    }
    if (response.status === 403 && (scopedPath === '/api/psyche/injection' ||
        /^E_OWNER_(?:KEY|RESULT|SESSION|PROOF|PEER)/u.test(code) || code === 'E_ADMIN_token')) {
      clearMemoryReceipts(callerSignal)
    }
    if (response.status === 429 && code === 'E_OWNER_BUSY') {
      const seconds = Number(response.headers.get('retry-after'))
      ownerBusyUntil = Math.max(ownerBusyUntil, Date.now() + Math.max(1, Math.min(60, seconds || 1)) * 1000)
    }
    if ((code === 'E_OWNER_SESSION_EXPIRED' || code === 'E_OWNER_RESULT_EXPIRED' || code === 'E_ADMIN_token') &&
        token && ownerSessions.get(scope)?.get(authority) === token) ownerSessions.get(scope)?.delete(authority)
    // 这两种 403 都发生在业务 handler 之前（管理会话校验阶段），只为 GET 换新会话重试一次。
    // E_OWNER_RESULT_EXPIRED 是 handler 已经执行后的结果保护，不能自动重放（尤其 POST）。
    if (!session && method === 'GET' && !retried && !init.signal?.aborted && token !== undefined && (code === 'E_OWNER_SESSION_EXPIRED' || code === 'E_ADMIN_token')) {
      return ownerHttpFetch(path, { ...init, signal: callerSignal }, transport, true)
    }
  }
  return response
}

function usePanel(): {
  data: PanelData | null; error: string | null; loading: boolean; updatedAt: number
  authRequired: boolean
  prefs: Record<PrefKey, PrefState>; reload: () => void
  savePref: (key: PrefKey, value: boolean | null) => void
} {
  const [data, setData] = React.useState(null as PanelData | null)
  const [error, setError] = React.useState(null as string | null)
  const revision = useOwnerRevision()
  const [authRequired, setAuthRequired] = React.useState(false)
  const [loading, setLoading] = React.useState(true)
  const [updatedAt, setUpdatedAt] = React.useState(0)
  const [tick, setTick] = React.useState(0)
  const [, redraw] = React.useState(0)
  const state = React.useRef({
    data: null as PanelData | null, readable: false, generation: 0, revision,
    versions: { sea: 0, promptSection: 0 },
    prefs: {
      sea: { pending: false, error: null, saved: false },
      promptSection: { pending: false, error: null, saved: false },
    } as Record<PrefKey, PrefState>,
    controllers: new Set<any>(),
  }).current
  React.useEffect(() => {
    const clear = () => {
      if (!psycheOwnerKey) return
      if (state.data) publish({ ...state.data, salience: [], fold: null })
      reload()
    }
    memoryAccessSubscribers.add(clear)
    return () => { memoryAccessSubscribers.delete(clear) }
  }, [])
  const publish = (next: PanelData): void => { state.data = next; setData(next) }
  const reload = (): void => setTick((n: number) => n + 1)

  React.useEffect(() => {
    state.generation++
    state.revision = revision
    state.data = null
    state.readable = false
    setData(null)
    for (const key of PREF_KEYS) {
      state.versions[key]++
      state.prefs[key] = { pending: false, error: null, saved: false }
    }
    return () => { state.generation++; for (const c of state.controllers) c.abort(); state.controllers.clear() }
  }, [revision])
  React.useEffect(() => {
    if (ownerLockReason === 'locking') return
    let alive = true
    const controller = new browser.AbortController()
    const generation = ownerRevision
    const epoch = memoryEpoch
    const versions = { ...state.versions }
    state.controllers.add(controller)
    setLoading(true)
    ownerHttpFetch('/api/psyche/panel', { headers: { accept: 'application/json' }, cache: 'no-store', signal: controller.signal })
      .then(async (response: any) => {
        if (!response.ok) {
          const result = await response.json().catch(() => null)
          throw new Error(result?.error?.code ?? 'HTTP ' + response.status)
        }
        const body = await response.json()
        if (!validPrefs(body?.prefs)) throw new Error('PREFS_UNAVAILABLE')
        if (!alive || generation !== ownerRevision || epoch !== memoryEpoch) return
        const prefs = { ...body.prefs }
        for (const key of PREF_KEYS) {
          if (state.data && (state.prefs[key].pending || versions[key] !== state.versions[key])) {
            prefs[key] = state.data.prefs[key]
          }
        }
        publish({ ...body, prefs }); state.readable = true
        setUpdatedAt(Date.now()); setError(null); setAuthRequired(false)
      })
      .catch((cause: any) => {
        if (!alive || generation !== ownerRevision) return
        if (cause?.message === 'E_OWNER_RENEWAL_TIMEOUT') {
          setError('本机授权续期超时，请刷新重试。')
          return
        }
        if (cause?.message === 'E_OWNER_BUSY') {
          setError('本机会话请求较多，请稍后刷新。')
          return
        }
        state.readable = false
        if (/^E_OWNER_/u.test(String(cause?.message)) || cause?.message === 'HTTP 401') {
          const hostExpired = cause.message === 'HTTP 401' || cause.message === 'E_OWNER_PEER_EXPIRED'
          if (psycheOwnerKey && (hostExpired || /^E_OWNER_(KEY|PROOF)/u.test(cause.message))) {
            setPsycheOwnerKey(null, hostExpired ? 'host' : 'invalid')
          }
          state.data = null
          setData(null)
          setAuthRequired(true)
          const hints: Record<string, string> = {
            'HTTP 401': '请重新登录 DSH 后再验证 Owner。',
            E_OWNER_PEER_EXPIRED: '宿主登录已失效，请重新登录 DSH。',
            E_OWNER_KEY_CONFLICT: '宿主配置和环境变量中的 Owner 公钥不一致。请统一后重载插件。',
            E_OWNER_KEY_INVALID: 'Owner 公钥格式错误。请核对 Ed25519 公钥并重载插件。',
            E_OWNER_KEY_REQUIRED: '尚未绑定 Owner。请创建加密凭据，或使用已有凭据的公钥配置宿主。',
            E_OWNER_PROOF_REJECTED: '凭据与本机 Owner 不匹配或验证已过期。',
          }
          // 失效密钥触发锁定后会立即发起未签名读取，保留首次拒绝的原因供用户排查。
          setError((previous: string | null) => cause.message === 'E_OWNER_PROOF_REQUIRED' &&
            (ownerLockReason === 'invalid' || ownerLockReason === 'host') ? previous : hints[cause.message] ?? null)
          return
        }
        setError(/^HTTP \d+$|^PREFS_UNAVAILABLE$/.test(cause?.message) ? cause.message : '连接失败，请重试')
      })
      .finally(() => { state.controllers.delete(controller); if (alive) setLoading(false) })
    return () => { alive = false; controller.abort(); state.controllers.delete(controller) }
  }, [tick, revision])
  React.useEffect(() => {
    const timer = browser.setInterval(reload, POLL_MS)
    return () => browser.clearInterval(timer)
  }, [])

  const savePref = (key: PrefKey, value: boolean | null): void => {
    if (!PREF_KEYS.includes(key) || !(typeof value === 'boolean' || key === 'promptSection' && value === null)) return
    if (!state.readable || !state.data || state.prefs[key].pending) return
    const generation = state.generation
    const version = ++state.versions[key]
    state.prefs[key] = { pending: true, error: null, saved: false }
    redraw((n: number) => n + 1)
    const controller = new browser.AbortController()
    state.controllers.add(controller)
    const timeout = browser.setTimeout(() => controller.abort(), 15000)
    ownerHttpFetch('/api/psyche/prefs', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ [key]: value }), signal: controller.signal,
    }).then(async (response: any) => {
      const body = await response.json().catch(() => null)
      if (!response.ok || body?.ok !== true || !validPrefs(body?.prefs)) {
        const code = body?.error?.code ?? body?.code
        throw new Error('HTTP ' + response.status + (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ' · ' + code : ' · SAVE_UNCONFIRMED'))
      }
      if (generation !== state.generation || version !== state.versions[key]) return
      // 完整响应中的其他字段可能先于另一个在途写入，只采纳当前字段。
      publish({ ...state.data!, prefs: { ...state.data!.prefs, [key]: body.prefs[key] } })
      state.prefs[key].saved = true
    }).catch((cause: any) => {
      if (generation !== state.generation || version !== state.versions[key]) return
      state.prefs[key].error = /^HTTP \d+/.test(cause?.message)
        ? '保存失败（' + cause.message + '），请重试。'
        : '保存结果未确认，请刷新核对后重试。'
    }).finally(() => {
      browser.clearTimeout(timeout); state.controllers.delete(controller)
      if (generation !== state.generation || version !== state.versions[key]) return
      state.versions[key]++; state.prefs[key].pending = false
      redraw((n: number) => n + 1)
    })
  }
  const locked = ownerLockReason === 'locking' || state.revision !== revision || revision !== ownerRevision || (ownerRevision > 0 && !psycheOwnerKey)
  return { data: locked ? null : data, error, loading, updatedAt, authRequired: locked || authRequired, prefs: state.prefs, reload, savePref }
}

// ── 读数：任意只读接口 ────────────────────────────────────────
// 用量与运维都不在 panel 载荷里（它们各自会扫活会话/扫库），
// 所以单独取、单独刷新——某个接口坏了不影响状态页。
/**
 * 通用只读取数：path 或 tick 一变就重新 fetch，不轮询、不自带定时器。
 * @param path 只读路由（含查询串）；@param tick 外部推动的刷新计数器
 * @returns data / error 各自独立更新；失败时保留旧 data，由调用方决定怎么显示
 */
function useEndpoint<T>(path: string, tick: number): { data: T | null; error: string | null } {
  const [data, setData] = React.useState(null as T | null)
  const [error, setError] = React.useState(null as string | null)
  React.useEffect(() => {
    // 和 usePanel 同样的 alive 守卫：这个 hook 没有定时器，只需防这一处。
    let alive = true
    ownerHttpFetch(path, { headers: { accept: 'application/json' } })
      .then((response: any) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      })
      .then((body: T) => {
        if (!alive) return
        setData(body)
        setError(null)
      })
      .catch((cause: any) => {
        if (!alive) return
        // 只置 error、不 reset data：刷新失败时页面上还有上一次的数字可看。
        setError(cause && cause.message ? cause.message : String(cause))
      })
    return () => {
      alive = false
    }
  }, [path, tick])
  return { data, error }
}

/**
 * 发一个 JSON POST 并拿回解析后的响应体。
 *
 * 与 `useEndpoint` 的分工：那个是「只读取数、自动轮询」，这个是「点了才写」。
 * 失败时抛 Error，调用方负责把 message 显示出来——不要静默吞掉，
 * 恢复流程的每一步都必须让用户看见成功还是失败。
 */
async function postJson(path: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<any> {
  const response = await ownerHttpFetch(path, {
    ...(signal ? { signal } : {}),
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  })
  let payload: any = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok || (payload && payload.ok === false)) {
    const message = payload?.error?.message ?? payload?.message ?? payload?.error
    throw new Error(message ? String(message) : `HTTP ${response.status}`)
  }
  return payload
}

async function requestLocalAdminToken(): Promise<string> {
  const session = await postJson('/api/psyche/qq/admin/session', {}, { 'x-psyche-admin-session': '1' })
  if (typeof session?.token !== 'string' || session.token === '') throw new Error('本机管理会话不可用')
  return session.token
}

function ownerActivityCommand(operation: 'status' | 'execute' | 'schedule' | 'cancel' | 'trace' | 'reflection-export', input: Record<string, unknown> | null) {
  return { action: 'activity', protocol: { apiVersion: 'activity.psyche/v1alpha1', kind: 'Activity' }, operation, input }
}

async function postLocalAdminJson(path: string, body: unknown, signal?: AbortSignal): Promise<any> {
  return postJson(path, body, {}, signal)
}

/** 恢复状态（`GET /api/psyche/restore/status`）：是否有待恢复任务 + 当前数据是空还是非空。 */
interface RestoreStatusView {
  ok: boolean
  pending: boolean
  note: string
  journal:
    | {
        restoreId: string
        packageId: string
        phase: string
        stagingPath: string
        oldPath: string
        preRestoreArchive: string
        privacyImpact?: { forgotten: number; withdrawn: number; restricted?: number; erasures: number; stoppedTopics?: number; fingerprint: string }
        mode: 'adopt' | 'overwrite'
        requestedAt: string
      }
    | null
  target: {
    state: 'empty' | 'used' | 'unknown'
    totalRows: number
    reasons: string[]
  } | null
  boot?: { restoreError: string | null; bootError: string | null }
}

/** 金额拆分：total = peak + off；estimatedCount 是其中被估算的调用次数。 */
interface UsageCostView {
  total: number
  currency: string
  symbol: string
  peak: number
  off: number
  estimatedCount: number
  pricedCalls?: number
}
/** 单个会话的累计用量。label 由服务端给，可能只是 id 的前缀。 */
interface UsageSessionView {
  sessionId: string
  label: string
  calls: number
  turns: number
  steps: number
  tokens: number
  hitRate: number
  buckets: {
    cacheMiss: number
    cacheHit: number
    cacheWrite: number
    output: number
    reasoning: number
  }
  cost: UsageCostView
  lastAt: number
}
/** 一小时的用量桶；at 是这一小时的起始毫秒时间戳，tier 是这一小时所属的计价档位。 */
interface UsageHourView {
  at: number
  tokens: number
  cost: number
  calls: number
  pricedCalls?: number
  tier: 'peak' | 'off'
}
/**
 * GET /api/psyche/usage 的快照。priceTable 是「每百万 token 单价」，
 * 只用来把 token 折算成钱给人看，不参与任何调度或判据。
 */
interface UsageView {
  ok: boolean
  unavailableCalls?: number
  unpricedCalls?: number
  ledger?: {
    unconfirmedDispatches?: number
    unverifiedZeros?: number
    pendingReceipts?: number
    legacyCachedCalls?: number
    retention?: { limit: number; earliest: number | null; possiblyIncomplete: boolean }
    categories: { category: string; calls: number; tokens: number; unavailable: number; unpriced: number
      pricedTotals?: { currency: string; symbol: string; total: number }[] }[]
    outstanding?: { category: string; pendingReceipts: number; unconfirmedDispatches: number }[]
    choices: { models: string[]; providers: string[]; sessions: string[]; accounts: string[]; jobs?: string[]; runs?: string[] }
    pricedTotals: { currency: string; symbol: string; total: number }[]
  }
  at: number
  windowHours: number
  priceTable: {
    version: number
    currency: string
    symbol: string
    peakMultiplier: number
    tier: string
    tierLabel: string
    model: string
    modelLabel: string
    estimated: boolean
    cacheHit: number
    cacheMiss: number
    output: number
  }
  totals: {
    calls: number
    sessions: number
    turns: number
    steps: number
    buckets: {
      cacheMiss: number
      cacheHit: number
      cacheWrite: number
      output: number
      reasoning: number
    }
    tokens: number
    hitRate: number
    cost: UsageCostView
    avgCostPerTurn: number
  }
  bySession: UsageSessionView[]
  byHour: UsageHourView[]
  notes: string[]
}
/** 一次工具调用的审计记录（只追加，面板删不掉）。 */
interface OpsOperationView {
  opId: string
  tool: string
  status: string
  durationMs: number | null
  error: string | null
  createdAt: string
}
/** 引擎日志一行。它活在内存里，所以「清空日志」是唯一能真删的东西。 */
interface OpsLogView {
  at: string
  level: string
  scope: string
  message: string
}
/** 一个备份文件：由 VACUUM INTO 产出，不动当前正在用的库。 */
interface OpsBackupView {
  file: string
  bytes: number
  at: string
}
/** GET /api/psyche/ops 的快照：健康、计数、最近操作、日志、备份五块。 */
interface OpsView {
  ok: boolean
  at: number
  health: {
    driver: string
    userVersion: number
    tables: number
    journalMode: string
    synchronous: number
    bytes: number
    queries: number
    slowQueries: number
    maxQueryMs: number
  } | null
  counters: {
    sources: number
    events: number
    artifacts: number
    artifactRevisions: number
    operations: number
    phaseMilestones: number
  }
  operations: {
    recent: OpsOperationView[]
    total: number
    failed: number
    slowCount: number
  }
  logs: OpsLogView[]
  logCounts: { total: number; warn: number; error: number }
  backups: OpsBackupView[]
  note: string
}

/**
 * 组装回执视图（`GET /api/psyche/assemblies`）。
 * 只含标识与计数：块名、字符数、是否入装配、原因，没有任何可能承载原文的字段。
 */
interface AssemblyInspectItemView {
  assemblyId: string
  at: string
  channel: string
  delegated: boolean
  delegatedBy: string
  sessionId: string | null
  turnId: string | null
  blocks: { name: string; chars: number; kept: boolean; reason: string }[]
  keptCount: number
  totalChars: number
  usedChars: number
  usedTokens: number
  warnings: string[]
  recall: { count: number; sessionRef: string | null; skipped: string | null }
  project: { checkpointId: string | null; revision: number | null }
  snapshot?: { scope: 'personal' | 'private' | 'group' | 'none'; personaRevision: string; moodAvailable: boolean;
    affectAvailable: boolean; contactBound?: boolean; projectBound?: boolean; confirmedGrowthCount?: number | null;
    intentionAvailable?: boolean; capabilities: number | null; budget?: { maxChars: number; maxTokens: number };
    activity: { active: boolean; used: number; limit: number; scheduled?: 'scheduled' | 'waiting' | 'running' | null } | null }
}

interface AssemblyInspectView {
  ok: boolean
  available: boolean
  size: number
  limit: number
  sessionId: string | null
  blockNames: string[]
  items: AssemblyInspectItemView[]
}

/**
 * 迁移包列表（`GET /api/psyche/archives`）。
 * `verified` 为 null 表示服务端还没验过；false 说明这个包打不开或被改过，不能拿去恢复。
 */
interface ArchivesView {
  ok: boolean
  rows: {
    name: string
    file: string
    bytes: number
    at: string
    verified: boolean | null
    files: number | null
    schemaVersion: number | null
  }[]
  note?: string
  error?: string
  schemaVersion: number | null
  pluginVersion: string
}

/**
 * 金额文案：一律两位小数（保留到分）。
 *
 * 为什么不再按大小换精度：页面上同时出现总额、单会话、单小时三种金额，
 * 小数位不一致会让人误以为「这一项比那一项精确」。金额只到分，多的位数没人看，
 * 还会把窄栏撑破；真要看更细的差别，去看 token 数。
 * @param value 金额；@param symbol 货币符号，缺省 ¥
 */
function moneyText(value: any, symbol?: string): string {
  const unit = symbol || '¥'
  const n = Number(value) || 0
  if (n > 0 && n < 0.01) return `<${unit}0.01`
  return `${unit}${n.toFixed(2)}`
}

/** token 数折成「万 / 亿」，否则一长串数字会把右栏撑破。 */
function tokensText(value: any): string {
  const n = Number(value) || 0
  if (n >= 100000000) return `${(n / 100000000).toFixed(2)} 亿`
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万`
  return String(n)
}

/** 字节数到 GB。和 fmtBytes 分开写：运维页要 GB 这一档，状态页到 MB 就够。 */
function bytesText(value: any): string {
  const n = Number(value) || 0
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(2)} GB`
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${n} B`
}

/** 0~1 的比率转百分比文本，默认 1 位小数。 */
function percentText(value: any, digits?: number): string {
  const n = Number(value) || 0
  return `${(n * 100).toFixed(digits ?? 1)}%`
}

/**
 * 迷你条形图：宽度是相对 max 的百分比，用来看「哪一小时最费 token」。
 * @param value 当前值；@param max 参照最大值；@param color 条的颜色
 */
function miniBar(value: number, max: number, color: string): any {
  // max<=0 时画空条而不是除零；下限 2% 保证非零值仍然看得见一条细线。
  const pct = max > 0 ? Math.max(2, Math.min(100, Math.round((value / max) * 100))) : 0
  return h(
    'div',
    {
      style: {
        height: 5,
        borderRadius: 3,
        background: 'rgba(127,127,127,0.16)',
        overflow: 'hidden',
        marginTop: 3,
      },
    },
    h('div', { style: { width: `${pct}%`, height: '100%', background: color } }),
  )
}

/**
 * 极简表格：headers 一行、rows 若干行。不做排序、不做虚拟滚动——行数由调用方先截好。
 * UI-1A：样式走 `.lb-table`，与设置页 consoleTable 同一张表。
 * @param headers 表头文案；@param rows 每格是节点或文本
 */
function table(headers: string[], rows: any[][]): any {
  return h(
    'div',
    // 横向滚动只发生在表格自己身上，不把整页撑宽。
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
          headers.map((label) => h('th', { key: label }, label)),
        ),
      ),
      h(
        'tbody',
        null,
        rows.map((cells, index) =>
          h(
            'tr',
            { key: `${index}` },
            cells.map((cell, column) => h('td', { key: `${column}` }, cell)),
          ),
        ),
      ),
    ),
  )
}

/**
 * 接口返回的 notes 列表，每条一行「· 」。空数组时返回 null 让 JSX 直接跳过。
 * @param notes 备注文案；可以是 undefined（旧服务端不给这个字段）
 */
function notesBlock(notes: string[] | undefined): any {
  if (!notes || notes.length === 0) return null
  return h(
    'div',
    { style: { marginTop: 10, fontSize: 12, color: FAINT, lineHeight: 1.6 } },
    notes.map((note, index) => h('div', { key: `${index}` }, `· ${note}`)),
  )
}

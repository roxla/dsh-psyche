type PsycheTheme = 'host' | 'dark'
const PSYCHE_THEME_KEY = 'dsh.psyche.appearance'

function usePsycheTheme(): {
  theme: PsycheTheme
  sessionOnly: boolean
  choose: (value: PsycheTheme) => void
} {
  const [theme, setTheme] = React.useState(() => {
    try { return browser.localStorage.getItem(PSYCHE_THEME_KEY) === 'dark' ? 'dark' : 'host' }
    catch { return 'host' }
  })
  const [sessionOnly, setSessionOnly] = React.useState(false)
  const choose = (value: PsycheTheme): void => {
    setTheme(value)
    try {
      browser.localStorage.setItem(PSYCHE_THEME_KEY, value)
      setSessionOnly(false)
    } catch {
      setSessionOnly(true)
    }
  }
  return { theme, sessionOnly, choose }
}

const WORKBENCH_CSS = `
  .lb-panel {
    --lb-card-fill:var(--lb-panel);
    --lb-card-stroke:var(--lb-line);
    --lb-card-shadow:none;
    --lb-control:var(--lb-panel);
    --lb-toolbar:var(--lb-panel);
    --lb-selected:var(--lb-accent-soft);
    --lb-primary-text:var(--lb-text);
    --lb-page-gap:clamp(12px, 1.65cqi, 24px);
    --lb-card-radius:14px;
    accent-color:var(--lb-accent);
  }
  .lb-panel[data-lb-theme=dark] {
    --lbt-bg:#0b1530;
    --lbt-panel:#15254a;
    --lbt-raised:#1c315b;
    --lbt-text:#edf5ff;
    --lbt-muted:#b7c9e6;
    --lbt-line:#345487;
    --lbt-line-strong:#527bb3;
    --lbt-accent:#83d6ff;
    --lbt-ok:#80e6ba;
    --lbt-warn:#ffda94;
    --lbt-error:#ffb2bd;
    --lb-bg:var(--lbt-bg);
    --lb-panel:var(--lbt-panel);
    --lb-raised:var(--lbt-raised);
    --lb-text:var(--lbt-text);
    --lb-muted:var(--lbt-muted);
    --lb-line:var(--lbt-line);
    --lb-line-strong:var(--lbt-line-strong);
    --lb-accent:var(--lbt-accent);
    --lb-ok:var(--lbt-ok);
    --lb-warn:var(--lbt-warn);
    --lb-error:var(--lbt-error);
    --lb-card-fill:linear-gradient(139deg,#1c315b 0%,#18294d 52%,#132344 100%);
    --lb-card-stroke:#395e95;
    --lb-card-shadow:inset 0 1px #91baf015,0 6px 18px #040a1d38;
    --lb-control:#0e1c39;
    --lb-toolbar:#102044;
    --lb-selected:linear-gradient(150deg,#23468a,#1a3263 62%,#16477a);
    --lb-primary-text:#f5faff;
    color-scheme:dark;
    background:radial-gradient(ellipse at 82% 0%,#23457e65,transparent 51%),
      linear-gradient(148deg,#0e1c3c 0%,var(--lbt-bg) 53%,#101e41 100%);
  }

  .lb-workbench-bar { display:grid; grid-template-columns:minmax(0,max-content) minmax(240px,1fr) minmax(0,max-content);
    align-items:center; gap:0 14px; padding:0 var(--lb-page-gap); background:var(--lb-toolbar);
    min-height:64px; border-bottom:1px solid var(--lb-line); flex:none; }
  .lb-workbench-brand { display:flex; align-items:center; gap:10px; color:var(--lb-text);
    font-size:16px; font-weight:650; line-height:1.2; padding-block:9px; white-space:nowrap; }
  .lb-brand-emblem { display:grid; place-items:center; width:34px; height:34px; border:1px solid var(--lb-line);
    border-radius:10px; background:var(--lb-accent-soft); color:var(--lb-accent); flex:none; }
  .lb-brand-name span { color:var(--lb-muted); font-weight:450; font-size:12px; margin-left:5px; }
  .lb-workbench-bar .lb-tabs { justify-content:center; gap:2px; padding:6px 3px; overflow-x:auto; border:0;
    min-width:0; scrollbar-width:thin; }
  .lb-workbench-bar .lb-tab { position:relative; min-height:43px; padding:7px clamp(10px,1.35cqi,19px); border:1px solid transparent;
    border-radius:9px; font-size:14px; line-height:1.3; flex:0 0 auto; }
  .lb-workbench-bar .lb-tab[aria-selected=true] { border-color:var(--lb-line-strong); background:var(--lb-selected); }
  .lb-workbench-bar .lb-tab[aria-selected=true]::after { content:''; position:absolute; bottom:-1px; height:2px;
    left:16%; right:16%; border-radius:2px; background:var(--lb-accent); }
  .lb-workbench-bar .lb-header-actions { padding-block:9px; flex-wrap:nowrap; gap:9px; }
  .lb-workbench-bar .lb-updated { font-variant-numeric:tabular-nums; white-space:nowrap; }
  .lb-workbench-bar .lb-header-actions .lb-badge { gap:7px; }
  .lb-workbench-bar .lb-header-actions .lb-badge::before { content:''; display:inline-block; width:7px; height:7px; border-radius:50%; background:currentColor; }
  .lb-workbench-bar .lb-button { min-height:34px; white-space:nowrap; }

  .lb-workbench-title { display:flex; align-items:center; justify-content:space-between; gap:14px; min-width:0;
    padding:clamp(14px,2.2cqi,28px); margin:0; min-height:83px; border:1px solid var(--lb-card-stroke);
    border-radius:var(--lb-card-radius); background:linear-gradient(127deg,var(--lb-panel) 42%,var(--lb-accent-soft));
    overflow-wrap:anywhere; }
  .lb-workbench-title h1, .lb-console-heading h2 { margin:0; font-size:clamp(21px,2.3cqi,31px); font-weight:680; line-height:1.2; letter-spacing:-.015em; }
  .lb-workbench-title p,.lb-console-heading p { margin:5px 0 0; color:var(--lb-muted); font-size:13px; }
  .lb-workbench-title .lb-button { flex:none; }
  .lb-workbench-title.lb-workbench-title-compact { min-height:0; padding-block:10px; border:0; border-bottom:1px solid var(--lb-line);
    border-radius:0; background:var(--lb-toolbar); }
  .lb-workbench-title-compact h1 { font-size:17px; }
  .lb-workbench-body { width:100%; max-width:1520px; margin-inline:auto; }
  .lb-workbench-sr { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
  .lb-canvas:not(.lb-canvas-sea) { padding:var(--lb-page-gap); }

  .lb-panel .lb-section,.lb-panel .lb-card,.lb-panel .lb-qq-card,.lb-panel .lb-metric,
  .lb-panel .lb-qq-band,.lb-panel .lb-qq-stats {
    border-color:var(--lb-card-stroke); border-radius:var(--lb-card-radius);
    background:var(--lb-card-fill); box-shadow:var(--lb-card-shadow); }
  .lb-panel .lb-card-title { font-size:15px; }
  .lb-panel .lb-section h2,.lb-panel .lb-qq-card-head h3 { font-size:16px; }
  .lb-panel .lb-button { border-radius:8px; max-width:100%; white-space:normal; word-break:keep-all; }
  .lb-panel .lb-badge { border-radius:999px; }
  .lb-panel[data-lb-theme=dark] .lb-workbench-title:not(.lb-workbench-title-compact),
  .lb-panel[data-lb-theme=dark] .lb-console-heading {
    background:radial-gradient(ellipse at 86% -48%,#3b97e34c 0%,transparent 61%),
      radial-gradient(ellipse at 62% 130%,#2d67bc4e 0%,transparent 70%),
      repeating-linear-gradient(142deg,#396fac13 0 1px,transparent 1px 13px),
      linear-gradient(115deg,#14274d,#101c3b 50%,#193563);
  }
  .lb-panel[data-lb-theme=dark] .lb-button-primary {
    color:var(--lb-primary-text); background:linear-gradient(143deg,#264576,#23537e); border-color:var(--lb-line-strong);
  }
  .lb-panel :is(.lb-select,.lb-input),.lb-qq-page :is(input:not([type=checkbox],[type=radio]),textarea,select) {
    min-width:0; max-width:100%; min-height:36px; padding:6px 10px; font:inherit; line-height:1.4;
    border:1px solid var(--lb-line-strong); border-radius:8px; background:var(--lb-control); color:var(--lb-text);
  }
  .lb-panel :is(.lb-input,.lb-select):disabled,.lb-qq-page :is(input,textarea,select):disabled { opacity:.65; cursor:not-allowed; }
  .lb-panel .lb-input::placeholder,.lb-qq-page :is(input,textarea)::placeholder { color:var(--lb-muted); opacity:.85; }
  .lb-panel[data-lb-theme=dark] .lb-workbench-bar .lb-tab[aria-selected=true]::after,
  .lb-panel[data-lb-theme=dark] .lb-qq-tabs button[aria-selected=true]::after { box-shadow:0 0 8px #58c3fe8f; }

  .lb-console { display:flex; flex-direction:column; gap:15px; min-width:0; grid-column:1 / -1; }
  .lb-console-heading { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px;
    padding:clamp(14px,2.2cqi,28px); border:1px solid var(--lb-card-stroke); border-radius:var(--lb-card-radius);
    background:linear-gradient(127deg,var(--lb-panel) 42%,var(--lb-accent-soft)); }
  .lb-console-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr)); gap:16px; min-width:0; }
  .lb-console-grid > * { min-width:0; }
  .lb-console-grid > .lb-qq-band,.lb-console-grid > .lb-qq-notice { grid-column:1 / -1; }
  .lb-qq-notice { margin:0; }
  .lb-console-row { display:flex; align-items:baseline; justify-content:space-between; gap:12px; padding:7px 0;
    font-size:12px; border-top:1px solid var(--lb-line); }
  .lb-console-row:first-child { border-top:0; }
  .lb-console-row-label { color:var(--lb-muted); flex:0 0 auto; max-width:44%; overflow-wrap:anywhere; }
  .lb-console-row-value { min-width:0; text-align:right; overflow-wrap:anywhere; font-variant-numeric:tabular-nums; }
  .lb-console-row-hint { margin-left:6px; color:var(--lb-muted); font-size:11px; }
  .lb-qq-tabs { gap:6px; padding:5px; border:1px solid var(--lb-line); border-radius:11px; background:var(--lb-toolbar); }
  .lb-qq-tabs button { position:relative; min-height:39px; padding:7px 14px; border:1px solid transparent;
    border-radius:7px; margin:0; flex:none; }
  .lb-qq-tabs button[aria-selected=true] { background:var(--lb-selected); border-color:var(--lb-line-strong); }
  .lb-qq-tabs button[aria-selected=true]::after { content:''; height:2px; position:absolute; bottom:-1px; left:18%; right:18%;
    border-radius:2px; background:var(--lb-accent); }
  .lb-qq-page > .lb-console-grid { grid-template-columns:minmax(0,1fr); }
  .lb-qq-ops > button { align-self:flex-start; }
  .lb-qq-page :is(.lb-card,.lb-qq-card) { --lb-qq-card-padding:clamp(12px,1.8cqi,20px); padding:0; gap:0; }
  .lb-qq-page :is(.lb-card-head,.lb-qq-card-head) { align-items:center; flex-wrap:wrap; min-height:56px;
    padding:10px var(--lb-qq-card-padding); border-bottom:1px solid var(--lb-line); }
  .lb-qq-page :is(.lb-card-title,.lb-qq-card-head h3) { min-width:0; padding:0; font-size:16px; line-height:1.4; overflow-wrap:anywhere; }
  .lb-qq-page .lb-card-title :first-child,.lb-qq-page .lb-card-title::before { display:none; }
  .lb-qq-page :is(.lb-card-body,.lb-qq-card-body) { padding:12px var(--lb-qq-card-padding); font-size:13px; overflow-wrap:anywhere; }
  .lb-qq-page .lb-qq-card-foot { padding-inline:var(--lb-qq-card-padding); flex-wrap:wrap; }
  .lb-qq-page p.lb-help { margin:0; }
  .lb-qq-page :where(button:not([role=tab],.lb-sched-cell,.lb-button,.lb-qq-stat-value,.lb-diag-event-row)) {
    appearance:none; display:inline-flex; align-items:center; justify-content:center; flex:0 0 auto;
    max-width:100%; min-height:34px; padding:5px 11px; line-height:1.4; word-break:keep-all;
    border:1px solid var(--lb-line-strong); border-radius:8px; background:var(--lb-control); color:var(--lb-text); cursor:pointer;
  }
  .lb-qq-page :where(button:not([role=tab],.lb-sched-cell,.lb-qq-stat-value,.lb-diag-event-row)):hover:not(:disabled) {
    background:var(--lb-soft); border-color:var(--lb-accent);
  }
  .lb-qq-page button:disabled { opacity:.6; cursor:not-allowed; }
  .lb-qq-page :is(.lb-button-primary,button[aria-pressed=true]:not(.lb-sched-cell)) {
    border-color:var(--lb-accent); background:var(--lb-accent-soft);
  }
  .lb-qq-page button.lb-qq-stat-value { color:var(--lb-accent); font-size:22px; }
  .lb-qq-stat-help { grid-column:1 / -1; padding:8px 16px; font-size:12px; color:var(--lb-muted); border-top:1px solid var(--lb-line); }
  .lb-qq-stat-help > summary,.lb-qq-details > summary { cursor:pointer; }
  .lb-qq-stat-help p { margin:6px 0 0; }
  .lb-qq-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
  .lb-qq-capabilities { margin-top:10px; min-width:0; }
  .lb-qq-capability-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr)); gap:10px; align-items:start; }
  .lb-qq-capability-group { min-width:0; padding:8px 12px; border:1px solid var(--lb-line); border-radius:8px; }
  .lb-qq-capability-group h4 { margin:0 0 4px; font-size:13px; color:var(--lb-text); }
  .lb-qq-actions > :is(input,select) { flex:1 1 150px; }
  .lb-qq-schedule-picker { display:flex; flex-wrap:wrap; gap:8px; margin-top:8px; }
  .lb-qq-schedule-picker > label { flex:1 0 100%; }
  .lb-qq-schedule-picker > button { flex:1 1 11em; }
  .lb-qq-field-actions { align-items:flex-end; }
  .lb-qq-field-actions > .lb-qq-field { flex:1 1 200px; }
  .lb-qq-form { display:grid; gap:12px; min-width:0; }
  .lb-qq-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,185px),1fr)); gap:10px 12px; }
  .lb-qq-field { display:grid; align-content:start; gap:4px; min-width:0; font-size:13px; }
  .lb-qq-field > :is(input,textarea,select) { width:100%; }
  .lb-qq-field textarea { resize:vertical; }
  .lb-qq-details { padding-top:8px; border-top:1px solid var(--lb-line); color:var(--lb-muted); font-size:12px; }
  .lb-qq-details > summary { color:var(--lb-text); margin-bottom:4px; }
  .lb-qq-case-list { display:grid; gap:0; }
  .lb-qq-case-row { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px; padding:8px 0; }
  .lb-qq-case-row + .lb-qq-case-row { border-top:1px solid var(--lb-line); }
  .lb-qq-case-name { display:grid; gap:2px; }
  .lb-qq-case-name > strong { font-weight:600; }
  .lb-qq-diag-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:10px; }
  .lb-qq-diag-grid:has([open]) { align-items:start; }
  .lb-qq-diag-tile { min-width:0; border:1px solid var(--lb-line); border-radius:8px; background:var(--lb-control); }
  .lb-qq-diag-tile > summary { display:grid; align-content:start; gap:4px; min-height:80px; padding:10px 12px; cursor:pointer; list-style:none; }
  .lb-qq-diag-tile > summary::-webkit-details-marker { display:none; }
  .lb-qq-diag-tile > summary:hover { background:var(--lb-soft); }
  .lb-qq-diag-title { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
  .lb-qq-diag-title::after { content:''; width:7px; height:7px; border-inline-end:1px solid;
    border-block-end:1px solid; transform:rotate(45deg); margin-inline-start:auto; }
  .lb-qq-diag-tile[open] .lb-qq-diag-title::after { transform:rotate(225deg); }
  .lb-qq-diag-detail { display:grid; gap:8px; padding:8px 12px 12px; border-top:1px solid var(--lb-line); }
  .lb-qq-diag-detail .lb-console-row { align-items:start; padding:4px 0; }
  .lb-qq-diag-detail .lb-console-row-label { max-width:52%; }
  .lb-qq-diag-filters { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,172px),1fr)); gap:10px 12px; }
  .lb-qq-diag-results { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;
    padding-block:10px; border-block-end:1px solid var(--lb-line); margin-block-end:8px; }
  .lb-qq-page .lb-diag-event-row { color:var(--lb-text); overflow-wrap:anywhere; }

  .lb-settings { display:flex; flex-direction:column; gap:16px; min-width:0; }
  .lb-settings-grid { display:grid; grid-template-columns:minmax(0,1.38fr) minmax(0,1fr); gap:16px; align-items:stretch; }
  .lb-settings .lb-section { padding:clamp(13px,1.85cqi,22px); min-width:0; }
  .lb-settings .lb-section-head { margin-bottom:10px; }
  .lb-settings .lb-section-head h2 { border-left:3px solid var(--lb-accent); padding-left:9px; line-height:1.3; }
  .lb-settings .lb-row { display:grid; grid-template-columns:minmax(0,1fr) minmax(118px,max-content); align-items:start;
    gap:10px 14px; padding:12px 0; }
  .lb-settings .lb-row-title { margin-bottom:3px; }
  .lb-settings .lb-row-value { width:auto; text-align:right; }
  .lb-settings .lb-row-value .lb-select { width:132px; }
  .lb-settings .lb-save { min-height:0; }
  .lb-settings .lb-runtime-value { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:6px; }
  .lb-settings .lb-row .lb-badge { font-size:11px; }
  .lb-settings .lb-field-summary { overflow-wrap:anywhere; margin-bottom:2px; }
  .lb-settings .lb-action-group { display:flex; flex-wrap:wrap; gap:8px; }
  .lb-call-devices {
    display:grid;
    grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));
    align-items:start;
    gap:16px;
  }
  .lb-call-devices > .lb-stack { gap:10px; min-width:0; }
  .lb-call-devices label { gap:6px; }
  .lb-call-devices .lb-select { width:100%; min-width:0; text-overflow:ellipsis; }
  .lb-call-devices .lb-action-group > button { flex:1 1 auto; min-width:0; }
  .lb-panel .lb-call-devices .lb-button { word-break:normal; overflow-wrap:anywhere; padding-inline:min(12px,6%); }
  .lb-call-devices video { align-self:center; aspect-ratio:16/9; object-fit:contain; }
  .lb-contribution { box-sizing:border-box; width:min(660px,94vw); max-height:85vh; overflow:auto; margin:auto;
    border:1px solid var(--lb-line); border-radius:14px; padding:18px 22px; color:var(--lb-text);
    background:linear-gradient(var(--lb-panel),var(--lb-panel)),Canvas; box-shadow:0 16px 48px #0005; container-type:inline-size; }
  .lb-contribution::backdrop { background:rgba(7,16,35,.52); }
  .lb-contribution h3 { font-size:14px; margin:18px 0 2px; color:var(--lb-accent); overflow-wrap:anywhere; }
  .lb-settings .lb-contribution .lb-row { grid-template-columns:minmax(0,1fr) minmax(0,1.15fr); align-items:center; }
  .lb-contribution .lb-action-group { justify-content:flex-end; }
  .lb-contribution .lb-row :is(label,.lb-row-label) { overflow-wrap:anywhere; min-width:0; }
  .lb-contribution :is(input,select) { max-width:100%; }
  @container (max-width:480px) {
    .lb-settings .lb-contribution .lb-row { grid-template-columns:minmax(0,1fr); }
    .lb-settings .lb-contribution .lb-row-value { text-align:left; }
    .lb-contribution .lb-action-group { justify-content:flex-start; }
  }
  .lb-settings-host-link { padding-top:15px; margin-top:9px; border-top:1px solid var(--lb-line); }
  .lb-settings-host-link p { margin:0 0 9px; }
  .lb-settings-maintenance .lb-details { border-top:1px solid var(--lb-line); margin-top:10px; }
  .lb-theme-picker { padding:0 0 12px; margin:0; border:0; min-width:0; }
  .lb-theme-picker legend { padding:0; margin-bottom:7px; font-weight:600; }
  .lb-theme-options { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
  .lb-theme-choice { display:flex; flex-direction:column; gap:8px; padding:9px; min-width:0; border:1px solid var(--lb-line);
    border-radius:10px; background:var(--lb-control); cursor:pointer; }
  .lb-theme-choice:hover { border-color:var(--lb-line-strong); }
  .lb-theme-choice[data-selected=true] { border-color:var(--lb-accent); box-shadow:inset 0 0 0 1px var(--lb-accent); }
  .lb-theme-choice:focus-within { outline:2px solid var(--lb-accent); outline-offset:2px; }
  .lb-theme-choice-line { display:flex; align-items:center; gap:7px; min-width:0; font-size:13px; }
  .lb-theme-choice input { margin:0; flex:none; }
  .lb-theme-choice input:focus-visible { outline:none; }
  .lb-theme-preview { height:clamp(37px,5.4cqi,65px); display:grid; grid-template-columns:1fr 1fr; gap:5px;
    border-radius:6px; border:1px solid #7183a9; padding:6px; overflow:hidden; }
  .lb-theme-preview[data-preview=host] { background:linear-gradient(114deg,#f1f4fa 0 49.5%,#23334e 50%); }
  .lb-theme-preview[data-preview=dark] { border-color:#4a73ac; background:linear-gradient(154deg,#243969,#0d1836); }
  .lb-theme-preview span { height:13%; min-height:4px; border-radius:2px; grid-column:1 / -1; background:#7294ce; }
  .lb-theme-preview i { border-radius:3px; min-height:14px; background:#d4def1; border:1px solid #849cc4; }
  .lb-theme-preview[data-preview=host] i:last-child { background:#3f577d; }
  .lb-theme-preview[data-preview=dark] i { border-color:#4b81bf; background:linear-gradient(135deg,#345a96,#1d355e); }
  .lb-theme-picker p { margin:7px 0 0; }

  @container psyche (max-width:1120px) {
    .lb-workbench-bar .lb-updated { display:none; }
    .lb-workbench-bar .lb-tabs { justify-content:flex-start; }
    .lb-qq-diag-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
  }
  @container psyche (max-width:745px) {
    .lb-workbench-bar { grid-template-columns:minmax(0,1fr) auto; gap:0 10px; }
    .lb-workbench-brand { grid-row:1; grid-column:1; }
    .lb-workbench-bar .lb-header-actions { grid-row:1; grid-column:2; margin:0; }
    .lb-workbench-bar .lb-tabs { grid-row:2; grid-column:1 / -1; }
    .lb-workbench-title { min-height:67px; }
    .lb-workbench-title h1,.lb-console-heading h2 { font-size:21px; }
    .lb-settings-grid { grid-template-columns:minmax(0,1fr); }
  }
  @container psyche (max-width:540px) {
    .lb-qq-tabs { flex-wrap:wrap; gap:3px; }
    .lb-qq-tabs button { flex:1 0 auto; min-height:44px; padding-inline:5px; }
  }
  @container psyche (max-width:420px) {
    .lb-brand-name span { display:none; }
    .lb-settings .lb-row { grid-template-columns:minmax(0,1fr); gap:5px; }
    .lb-settings .lb-row-value { text-align:left; }
    .lb-settings .lb-runtime-value { justify-content:flex-start; }
    .lb-theme-choice { padding:7px; }
    .lb-obj-row { grid-template-columns:minmax(0,1fr) auto; }
    .lb-obj-row > span { grid-column:1 / -1; }
    .lb-obj-row > .lb-obj-name { grid-column:1; grid-row:1; }
    .lb-obj-row > button { grid-column:2; grid-row:1; }
    .lb-qq-diag-grid { grid-template-columns:minmax(0,1fr); }
    .lb-qq-diag-tile > summary { min-height:0; }
    .lb-qq-stat { padding:10px; gap:6px; }
    .lb-qq-band-flow { padding-inline:12px; }
  }
  @media (pointer:coarse) {
    .lb-workbench-bar .lb-tab,.lb-workbench-bar .lb-button,.lb-theme-choice,.lb-qq-tabs button { min-height:44px; }
    .lb-qq-page :is(input:not([type=checkbox],[type=radio]),textarea,select),
    .lb-qq-page button:not(.lb-sched-cell,.lb-qq-stat-value,.lb-diag-event-row) { min-height:44px; }
  }
  @media (forced-colors:active) {
    .lb-panel .lb-theme-choice[data-selected=true],.lb-panel .lb-workbench-bar .lb-tab[aria-selected=true],
    .lb-panel .lb-qq-tabs button[aria-selected=true] { border:2px solid Highlight; }
  }
  @media print {
    .lb-panel[data-lb-theme=dark] { color-scheme:light; color:#111; background:white; }
    .lb-panel .lb-workbench-title,.lb-panel .lb-console-heading,.lb-panel .lb-section,
    .lb-panel .lb-card,.lb-panel .lb-qq-card { box-shadow:none; }
  }
`

// Display HA Climate states and dispatch validated Climate services; related: panel.py, climate.py.
const AFH_OFF_MODEL_LABELS = {runtime:"가동시간 모델",additive:"합산 잔열 모델",hybrid:"가동합산 모델"};
// Legacy OFF snapshots identify residual algorithms by breakdown kind; related: runtime.py, peak_prediction.py.
function afhForecastModel(forecast) {
  if (Object.hasOwn(AFH_OFF_MODEL_LABELS, forecast?.off_model)) return forecast.off_model;
  if (forecast?.peak_forecast?.kind === "hybrid_v1") return "hybrid";
  if (forecast?.peak_forecast?.kind === "additive_v1") return "additive";
  return Number.isFinite(forecast?.required_heating_minutes) || forecast?.runtime_curve_range ? "runtime" : null;
}
// Format the same live ON evidence on both tabs; related: runtime.py, climate.py.
function afhStartPredictionText(start, unit) {
  if (!start) return "확인 불가";
  const status = {
    disabled:"꺼짐", inactive:"AUTO 운전 대기", heating:"난방 중", blocked:"가동 조건 충족 대기",
    insufficient_data:"학습 근거 부족 · 기본 시작 기준 사용",
    no_cooling:"추가 하락 예측 없음 · 기본 시작 기준 사용",
    start:"시작 조건 충족", waiting:"시작 기준 도달 대기",
  };
  const reasons = {
    learning_unavailable:"학습 저장소 사용 불가", temperature_unavailable:"실내 온도 확인 불가",
    peak_unconfirmed:"이번 정지 구간의 최고점 확인 대기", observation_invalid:"이번 정지 구간의 관측 중단",
    response_delay_missing:"난방 반응 지연 근거 부족", cooling_coverage_missing:"반응 지연 전체를 덮는 냉각 학습 부족",
  };
  const reason = start.status === "insufficient_data" ? reasons[start.reason] : null;
  const parts = [reason ? `${reason} · 기본 시작 기준 사용` : status[start.status] || "대기"];
  const factor = unit === "°F" ? 1.8 : 1, offset = unit === "°F" ? 32 : 0;
  const temperature = value => `${(value * factor + offset).toFixed(2)} ${unit}`;
  if (Number.isFinite(start.predicted_minimum)) parts.push(`예상 최저 ${temperature(start.predicted_minimum)}`);
  if (Number.isFinite(start.threshold)) parts.push(`시작 기준 ${temperature(start.threshold)}`);
  if (Number.isFinite(start.response_delay_minutes)) parts.push(`반응 지연 ${Number(start.response_delay_minutes.toFixed(1))}분`);
  const groups = {WARM:"온화", NORMAL:"보통", COLD:"추움", VERY_COLD:"매우 추움"};
  const group = groups[start.outdoor_group];
  if (start.cooling_source === "outdoor") parts.push(`외기별 냉각 (${group || "현재 구간"})`);
  if (start.cooling_source === "global") parts.push(group ? `공통 냉각 (외기 ${group} 구간 근거 부족)` : "공통 냉각");
  const layers = {blended:"장기+최근 학습", long_term:"장기 학습", current:"최근 학습", legacy:"기존 평균"};
  const used = Array.isArray(start.cooling_layers) ? start.cooling_layers.map(layer => layers[layer]).filter(Boolean) : [];
  if (used.length) parts.push(`${used.join(" / ")}${used.length > 1 ? " (5분 구간별)" : ""}`);
  if (Number.isFinite(start.cooling_delta) && start.cooling_delta < 0) parts.push(`예상 하락 ${(-start.cooling_delta * factor).toFixed(2)} ${unit}`);
  return parts.join(" · ");
}

// Read retention from the cycle API; related: curve_storage.py, curve_api.py.
function afhRetentionText(history) {
  const periods = [];
  if (Number.isInteger(history?.cycle_retention_days)) periods.push(`회차·진단 최근 ${history.cycle_retention_days}일`);
  if (Number.isInteger(history?.raw_retention_days)) periods.push(`원시 5분 관측 최근 ${history.raw_retention_days}일`);
  return periods.length ? `${periods.join(" · ")} 보관. 학습 요약과 누적 정확도는 별도로 보관합니다.` : "";
}

class AdaptiveFloorHeatingPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.activeTab = "dashboard";
    this.registry = [];
    this.selectedEntry = null;
    this.registryStatus = "loading";
    this.generation = 0;
    this.commandBusy = false;
    this.commandMessage = "";
    this.targetDirty = false;
    this.historyHours = 6;
    this.historyRows = [];
    this.historyStatus = "idle";
    this.historyRequest = 0;
    this.learningKind = "WARM_HEATING";
    this.learningStatus = "idle";
    this.learningData = null;
    this.learningRequest = 0;
    this.cyclesRequest = 0;
    this.cyclesStatus = "idle";
    this.cyclesData = null;
    this.cyclesKind = "";
    this.cyclesAccepted = "";
    this.cyclesLimit = 30;
    this.selectedCycle = null;
    this.learningExportBusy = false;
    this.predictionExportBusy = false;
    this.sensorRequest = 0;
    this.sensorRows = [];
    this.sensorHours = 6;
    this.predictionHistory = null;
    this.predictionHistoryRequest = 0;
  }

  connectedCallback() {
    if (this.shadowRoot.childElementCount) {
      this.startGraphLifecycle();
      this.startConnection();
      return;
    }
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; color: var(--primary-text-color, #253549); background: var(--primary-background-color, #f5f6f8); min-height: 100%; font-family: var(--paper-font-body1_-_font-family, sans-serif); --panel-radius: 16px; --panel-space: 18px; }
        * { box-sizing: border-box; }
        header { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 16px; flex-wrap: wrap; padding: 12px max(24px, calc((100vw - 1280px) / 2)); background: var(--card-background-color, #fff); border-bottom: 1px solid var(--divider-color, #e1e6ec); box-shadow: 0 2px 10px rgb(0 0 0 / 4%); }
        .brand { font-weight: 600; letter-spacing: .01em; margin-right: 12px; }
        nav { display: flex; flex-wrap: wrap; gap: 4px; }
        button { font: inherit; color: var(--secondary-text-color, #657588); border: 0; border-radius: 10px; padding: 10px 14px; background: transparent; cursor: pointer; min-height: 44px; transition: background-color .16s ease, color .16s ease, border-color .16s ease; }
        button:hover:not(:disabled) { color: var(--primary-text-color, #253549); background: var(--secondary-background-color, #edf3f8); }
        button[aria-selected="true"] { color: var(--primary-color, #03a9f4); background: var(--secondary-background-color, #edf3f8); font-weight: 600; }
        button:focus-visible { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: 2px; }
        main { max-width: 1280px; padding: 28px 24px 40px; margin: auto; }
        h1 { font-size: 26px; font-weight: 600; letter-spacing: -.02em; margin: 0 0 6px; }
        h2 { font-size: 16px; font-weight: 600; margin: 0 0 14px; }
        p { margin: 0; color: var(--secondary-text-color, #657588); font-size: 14px; line-height: 1.6; }
        /* Make forecast outcomes scannable on narrow screens; related: renderPrediction. */
        .prediction-highlights { display: grid; grid-template-columns: repeat(auto-fit,minmax(160px,1fr)); gap: 12px; margin: 16px 0; }
        .prediction-highlight { padding: 16px; background: var(--secondary-background-color, #edf3f8); border-radius: 12px; }
        .prediction-highlight strong { display: block; margin-top: 8px; font-size: 26px; font-variant-numeric: tabular-nums; }
        #prediction summary { cursor: pointer; min-height: 44px; padding: 12px 0; }
        .prediction-history-rows details { border-top: 1px solid var(--divider-color, #e1e6ec); margin-top: 12px; padding: 8px 0; }
        .prediction-history-rows summary { line-height: 1.7; overflow-wrap: anywhere; }
        .room-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 20px; padding: 12px 14px; border: 1px solid var(--divider-color, #e1e6ec); border-radius: 12px; background: var(--card-background-color, #fff); }
        select { max-width: 100%; min-height: 44px; padding: 8px 12px; font: inherit; color: var(--primary-text-color, #253549); background: var(--card-background-color, #fff); border: 1px solid var(--divider-color, #e1e6ec); border-radius: 8px; }
        .temperature { font-size: 42px; font-variant-numeric: tabular-nums; margin: 16px 0; }
        dl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; margin: 0; }
        dt { color: var(--secondary-text-color, #657588); }
        dd { margin: 0; text-align: right; overflow-wrap: anywhere; }
        .notice { margin: 0 0 16px; padding: 10px 12px; border-radius: 10px; background: var(--secondary-background-color, #edf3f8); }
        .controls { margin-top: 18px; }
        .control-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 10px 0; }
        .controls input { width: 100px; min-height: 44px; font: inherit; padding: 8px; color: var(--primary-text-color, #253549); background: var(--card-background-color, #fff); border: 1px solid var(--divider-color, #e1e6ec); border-radius: 8px; }
        .controls button { border: 1px solid var(--divider-color, #e1e6ec); }
        .controls button[aria-pressed="true"] { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
        button:disabled, input:disabled { opacity: .5; cursor: default; }
        .command-message { margin-top: 12px; }
        .overview, .details { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--panel-space); }
        .box { min-width: 0; padding: 22px; background: var(--card-background-color, #fff); border: 1px solid var(--divider-color, #e1e6ec); border-radius: var(--panel-radius); box-shadow: 0 2px 8px rgb(0 0 0 / 3%); }
        .status-section + .status-section { border-top:1px solid var(--divider-color,#e1e6ec); margin-top:18px; padding-top:16px; }
        .status-section h3 { margin:0 0 12px; font-size:14px; font-weight:600; }
        .status-section dl { row-gap:18px; }
        .empty { display: grid; place-items: center; min-height: 150px; text-align: center; }
        .graph { margin: var(--panel-space) 0; }
        .graph .empty { min-height: 230px; }
        .graph-heading, .graph-legend { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
        .graph-legend { justify-content: flex-start; margin-top: 10px; font-size: 12px; color: var(--secondary-text-color, #657588); }
        .graph-legend span { display: inline-flex; align-items: center; gap: 6px; }
        .swatch { width: 20px; height: 3px; background: var(--primary-color, #03a9f4); }
        .swatch.target { background: transparent; border-top: 2px dashed var(--primary-text-color, #253549); }
        .swatch.heater { height: 9px; background: var(--warning-color, #ed8a3b); opacity: .5; }
        .swatch.forecast { background: transparent; border-top: 2px dashed var(--warning-color, #ed8a3b); }
        .swatch.learned { background: transparent; border-top: 2px dotted var(--info-color, #039be5); }
        .history-chart { position: relative; min-width: 0; }
        .history-chart svg { display: block; width: 100%; height: 285px; touch-action: pan-y; }
        .history-chart svg text { font-size: 12px; fill: var(--secondary-text-color, #657588); }
        .history-chart .grid { stroke: var(--divider-color, #e1e6ec); stroke-width: 1; }
        .history-chart .actual { stroke: var(--primary-color, #03a9f4); stroke-width: 2.5; fill: none; }
        .history-chart .target { stroke: var(--primary-text-color, #253549); stroke-width: 1.5; stroke-dasharray: 5 4; fill: none; }
        .graph-detail { min-height: 42px; margin-top: 8px; font-variant-numeric: tabular-nums; }
        .cycle-actual { font-size: 28px; font-variant-numeric: tabular-nums; margin: 8px 0 16px; }
        .cycle-times { font-size: 12px; gap: 6px; margin-bottom: 16px; }
        .cycle-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12px; }
        .cycle-table th, .cycle-table td { padding: 8px 3px; text-align: right; border-bottom: 1px solid var(--divider-color, #e1e6ec); overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
        .cycle-table th:first-child, .cycle-table td:first-child { text-align: left; }
        .cycle-note { font-size: 12px; margin-top: 12px; }
        .learning-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
        .learning-heading select { min-width: 0; }
        .thermostat { max-width: 440px; margin: 0 auto; }
        .temperature-dial { position: relative; width: min(100%, 320px); margin: 12px auto 0; }
        .temperature-arc { display:block; width:100%; height:auto; touch-action:none; cursor:pointer; }
        .temperature-arc[aria-disabled="true"] { cursor:default; }
        .arc-track,.arc-value { fill:none; stroke-width:18; stroke-linecap:round; }
        .arc-track { stroke:var(--divider-color, #ddd); }
        .arc-value { stroke:var(--primary-color, #03a9f4); }
        .heating .arc-value,.heating .arc-handle { stroke:var(--state-climate-heat-color, #ff9800); }
        .arc-handle { fill:var(--card-background-color, #fff); stroke:var(--primary-color, #03a9f4); stroke-width:6; }
        .arc-hit { fill:transparent; }
        .dial-center { position:absolute; top:25%; left:18%; right:18%; text-align:center; pointer-events:none; }
        .target-label { font-size:13px; color:var(--secondary-text-color); }
        .dial-target { display:block; font-size:44px; color:var(--primary-text-color); font-variant-numeric:tabular-nums; }
        .dial-current { font-size:14px; color:var(--secondary-text-color); }
        .dial-adjust { justify-content:center; gap:28px; margin-top:12px; pointer-events:auto; }
        .dial-adjust button { border-radius:50%; width:44px; padding:0; background:var(--secondary-background-color); font-size:24px; }
        .dial-apply,.dial-modes,.dial-presets { justify-content:center; }
        .dial-status { text-align:center; margin:8px 0 14px; }
        .dial-selectors { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; margin:14px 0 10px; }
        .dial-selectors label { min-width:0; display:grid; gap:6px; color:var(--secondary-text-color,#657588); font-size:12px; }
        .dial-selectors select { width:100%; }
        .thermostat .command-message { margin-top:16px; }
        .dial-settings { border-top:1px solid var(--divider-color); margin-top:16px; padding-top:16px; }
        .dial-settings summary { display:flex; align-items:baseline; gap:8px; cursor:pointer; min-height:32px; list-style:none; }
        .dial-settings summary::-webkit-details-marker { display:none; }
        .dial-settings-title::before, .peak-limit-arrow::after { content:"" / ""; display:inline-block; width:.65em; height:.55em; background:currentColor; clip-path:polygon(0 0,100% 0,50% 100%); }
        .dial-settings-title::before { margin-inline-end:6px; }
        .dial-settings:not([open]) .dial-settings-title::before { transform:rotate(-90deg); }
        .peak-limit-description { margin-inline-start:auto; text-align:end; }
        .peak-limit-arrow::after { margin-inline-start:6px; }
        .peak-limit-arrow { white-space:nowrap; }
        .dial-setting-grid { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; }
        .dial-setting-grid .control-row { display:grid; grid-template-columns:minmax(0,1fr); gap:5px; margin:8px 0; }
        .dial-setting-grid label { color:var(--secondary-text-color,#657588); font-size:12px; }
        /* Present the existing prediction switch as a keyboard-accessible toggle; related: renderControls. */
        .dial-setting-grid label { display:flex; align-items:center; gap:12px; cursor:pointer; }
        .dial-setting-grid .prediction-on-control, .sunrise-heading label { min-height:44px; gap:7px; }
        .prediction-setting-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; }
        .prediction-setting-row .prediction-on-control { flex:none; white-space:nowrap; }
        .prediction-setting-row .peak-limit-setting { min-width:0; max-width:100%; }
        @media (max-width:400px) { .prediction-setting-row { flex-direction:column; align-items:flex-start; } }
        .dial-settings-title { flex:none; }
        .prediction-setting-row .peak-limit-control { flex-wrap:wrap; gap:6px; }
        .peak-limit-control input { box-sizing:border-box; width:54px; min-width:54px; min-height:44px; }
        .sunrise-settings { border-top:1px solid var(--divider-color,#d9e0e7); padding-top:6px; }
        .sunrise-heading { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:4px 12px; }
        .sunrise-status { color:var(--secondary-text-color,#657588); font-size:12px; }
        .sunrise-status[data-active="true"] { color:var(--primary-text-color,#152536); font-weight:600; }
        .sunrise-times { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,224px),1fr)); gap:8px; }
        .sunrise-time-row { display:flex; align-items:center; gap:6px; }
        .sunrise-time-row label { display:grid; grid-template-columns:auto minmax(0,1fr); flex:1; gap:4px; min-width:0; }
        .sunrise-time-row button { box-sizing:border-box; flex:0 0 56px; height:44px; padding-inline:0; white-space:nowrap; }
        .sunrise-times input { box-sizing:border-box; width:100%; min-width:0; height:44px; }
        .controls input[data-selector] { appearance:none; position:relative; flex:none; width:48px; height:28px; min-height:28px; padding:0; border:0; border-radius:14px; background:var(--disabled-text-color,#9e9e9e); cursor:pointer; }
        .controls input[data-selector]::after { content:""; position:absolute; top:3px; left:3px; width:22px; height:22px; border-radius:50%; background:#fff; transition:transform .16s ease; }
        .controls input[data-selector]:checked { background:var(--primary-color,#03a9f4); }
        .controls input[data-selector]:checked::after { transform:translateX(20px); }
        .controls input[data-selector]:focus-visible { outline:2px solid var(--primary-color,#03a9f4); outline-offset:3px; }
        .dial-setting-grid select { width:100%; min-width:0; padding-inline:8px; }
        .sensor-heading { display:grid; grid-template-columns:minmax(0,1fr) minmax(120px,auto) auto; gap:8px; align-items:center; margin-top:20px; }
        .sensor-heading select { min-width:0; width:100%; }
        .sensor-roles { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:8px; margin:12px 0; }
        .sensor-roles span { display:block; padding:9px 11px; border-radius:10px; background:var(--secondary-background-color); font-size:12px; }
        .sensor-roles b,.sensor-roles small { display:block; }
        .sensor-roles small { margin-top:5px; color:var(--secondary-text-color); }
        /* Mark live phases with text and theme-aware colors; related: syncSensors, test_sensor_frontend.cjs. */
        .sensor-roles>span { border:2px solid transparent; }
        .sensor-roles>span.is-active { border-color:var(--primary-color,#03a9f4); background:color-mix(in srgb,var(--primary-color,#03a9f4) 14%,var(--card-background-color,#fff)); }
        .sensor-roles>span.is-error { border-color:var(--error-color,#db4437); background:color-mix(in srgb,var(--error-color,#db4437) 12%,var(--card-background-color,#fff)); }
        .sensor-roles>span.is-complete { border-color:var(--success-color,#43a047); }
        .sensor-roles>span.is-warning { border-color:var(--warning-color,#ed8a3b); }
        .sensor-role-badge { display:block; font-style:normal; font-weight:600; margin-top:7px; }
        .sensor-chart svg { display:block; width:100%; }
        .sensor-chart text { font-size:12px; fill:var(--primary-text-color); }
        .sensor-chart .grid { fill:none; stroke:var(--divider-color); }
        .sensor-chart .actual { fill:none; stroke:var(--primary-color, #03a9f4); stroke-width:2; }
        .sensor-detail,.sensor-notice { font-size:12px; }
        .learning-chart { min-width: 0; }
        .outdoor-cooling { max-width: 100%; overflow-x: auto; }
        .learning-chart svg { display: block; width: 100%; height: 260px; touch-action: pan-y; }
        .learning-chart svg text { font-size: 12px; fill: var(--secondary-text-color, #657588); }
        .learning-chart .grid { stroke: var(--divider-color, #e1e6ec); stroke-width: 1; }
        .learning-chart .current { stroke: var(--primary-color, #03a9f4); stroke-width: 2; fill: none; }
        .learning-chart .long_term { stroke: var(--primary-text-color, #253549); stroke-width: 2; stroke-dasharray: 5 4; fill: none; }
        .learning-metrics { margin: 12px 0; font-size: 12px; }
        .learning-detail { font-size: 12px; margin-top: 12px; min-height: 40px; }
        /* Cycle-first analysis with responsive evidence tables; related: curve_api.py, curve_storage.py. */
        .analysis-intro { display:flex; align-items:flex-start; justify-content:flex-end; gap:14px; margin-bottom:20px; }
        .analysis-intro>div:last-child { display:grid; justify-items:end; gap:4px; }
        .analysis-intro>div:last-child p { font-size:12px; text-align:right; }
        .analysis-intro button { border:1px solid var(--divider-color,#e1e6ec); color:var(--primary-text-color,#253549); }
        .learning-action-row { display:flex; gap:8px; }
        .learning-action-row button { flex:none; white-space:nowrap; }
        .learning-download-status:empty, .learning-reset-status:empty { display:none; }
        .analysis-intro button.learning-reset, .learning-reset-confirm { color:var(--error-color,#b3261e); }
        .learning-reset-dialog { box-sizing:border-box; width:min(420px,calc(100% - 32px)); padding:22px; border:1px solid var(--divider-color,#e1e6ec); border-radius:var(--panel-radius); background:var(--card-background-color,#fff); color:var(--primary-text-color,#253549); }
        .learning-reset-dialog::backdrop { background:rgb(0 0 0 / 40%); }
        .learning-reset-dialog h2 { margin-top:0; overflow-wrap:anywhere; }
        .learning-reset-dialog form { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:8px; }
        .analysis-summary { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:var(--panel-space); margin:18px 0; }
        .analysis-stat { padding:18px; border:1px solid var(--divider-color,#e1e6ec); border-radius:var(--panel-radius); background:var(--card-background-color,#fff); box-shadow:0 2px 8px rgb(0 0 0 / 3%); }
        .analysis-stat h3 { margin:0 0 12px; font-size:14px; }
        .analysis-stat strong { display:block; font-size:24px; margin:6px 0; }
        .analysis-stat p { font-size:12px; }
        .analysis-latest { margin:0 0 20px; padding:12px 16px; border-left:3px solid var(--warning-color,#ed8a3b); background:var(--card-background-color,#fff); overflow-wrap:anywhere; }
        .analysis-workspace { display:grid; grid-template-columns:minmax(260px, .8fr) minmax(0,1.7fr); gap:var(--panel-space); align-items:start; }
        .analysis-filters { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; }
        .analysis-filters label { flex:1 1 110px; font-size:12px; color:var(--secondary-text-color); }
        .analysis-filters select { display:block; width:100%; margin-top:4px; }
        .analysis-list { max-height:680px; overflow:auto; margin-top:12px; display:grid; gap:8px; }
        .analysis-record { width:100%; text-align:left; border:1px solid var(--divider-color,#e1e6ec); padding:12px; color:var(--primary-text-color); }
        .analysis-record[aria-pressed=true] { border-color:var(--primary-color,#03a9f4); background:var(--secondary-background-color,#edf3f8); }
        .analysis-record span { display:block; font-size:12px; margin-top:5px; overflow-wrap:anywhere; }
        .analysis-badge { border-radius:6px; padding:3px 8px; font-size:12px; background:var(--secondary-background-color,#edf3f8); }
        .analysis-verdict { margin:14px 0; padding:12px; border:1px solid var(--divider-color,#e1e6ec); border-radius:8px; overflow-wrap:anywhere; }
        .analysis-timeline { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:8px; margin:16px 0; }
        .analysis-timeline div { border-top:3px solid var(--primary-color,#03a9f4); padding-top:8px; }
        .analysis-timeline dt { font-size:12px; }
        .analysis-timeline dd { text-align:left; font-size:12px; margin-top:6px; }
        .prediction-summary { margin:18px 0; }
        .prediction-summary details { margin:12px 0 18px; }
        .prediction-summary summary { cursor:pointer; min-height:44px; padding:10px 0; color:var(--primary-color,#03a9f4); }
        .prediction-summary details dl { margin:8px 0; }
        .prediction-summary dl,.prediction-models dl,.prediction-comparison dl { row-gap:16px; }
        .prediction-explanation,.prediction-comparison-status { margin-top:14px; padding:12px; border-radius:10px; background:var(--secondary-background-color,#edf3f8); }
        .prediction-models { margin-bottom:18px; }
        .prediction-comparison { margin-top:18px; }
        /* Keep prediction card spacing uniform across viewports; related: predictionRoot layout below. */
        #prediction { display:grid; gap:var(--panel-space); }
        #prediction>.box,#prediction>.analysis-intro { margin:0; }
        .analysis-evidence { font-size:13px; margin:16px 0; }
        .analysis-subheading { font-size:14px; margin:24px 0 10px; }
        .analysis-table-wrap { max-width:100%; overflow:auto; }
        .analysis-table { width:100%; border-collapse:collapse; font-size:12px; color:var(--primary-text-color,#253549); }
        .analysis-table th,.analysis-table td { padding:11px 8px; text-align:left; border-bottom:1px solid var(--divider-color,#e1e6ec); overflow-wrap:anywhere; }
        .analysis-table th { color:var(--secondary-text-color); font-weight:500; }
        .analysis-detail { min-width:0; }
        .analysis-bucket-chart svg { display:block; width:100%; height:200px; }
        .analysis-bucket-chart text { font-size:11px; fill:var(--secondary-text-color,#657588); }
        .analysis-bucket-chart .grid { stroke:var(--divider-color,#e1e6ec); }
        .analysis-bucket-chart .actual { stroke:var(--primary-color,#03a9f4); stroke-width:2; fill:none; }
        .analysis-curves { margin:20px 0; }
        #learning details>summary { cursor:pointer; padding:12px 0; min-height:44px; }
        .analysis-technical { border-top:1px solid var(--divider-color,#e1e6ec); margin-top:12px; }
        .analysis-technical .analysis-subheading { margin-top:12px; }
        .analysis-model-state { margin-top:12px; }
        @media (max-width:900px) { .analysis-detail.inline-detail { margin:0; box-shadow:none; border:0; padding:12px 0; } #learning .analysis-list { max-height:none; overflow:visible; } }
        @media (max-width:900px) { .analysis-summary { grid-template-columns:repeat(2,minmax(0,1fr)); } .analysis-workspace { grid-template-columns:1fr; } .analysis-list { max-height:320px; } }
        @media (max-width:500px) { .analysis-intro { flex-direction:column; } .analysis-intro>div:last-child { justify-items:start; } .analysis-intro>div:last-child p { text-align:left; } }
        @media (max-width:400px) { .analysis-timeline { grid-template-columns:repeat(2,minmax(0,1fr)); } .analysis-workspace>.box { padding:14px; } .analysis-summary { gap:8px; } .analysis-stat { padding:12px; } }
        [hidden] { display: none !important; }
        .menu { display: none; }
        :host([narrow]) .menu { display: inline-flex; }
        @media (max-width: 700px) { :host { --panel-space: 12px; --panel-radius: 14px; } header { position: static; padding: 12px 16px; gap: 8px; } .brand { flex: 1; } nav { width: 100%; overflow-x: auto; flex-wrap: nowrap; } nav button { flex: 0 0 auto; padding-inline: 12px; } main { padding: 20px 16px 28px; } .overview, .details { grid-template-columns: 1fr; } .box { padding: 18px; } .sensor-heading { grid-template-columns:repeat(2,minmax(0,1fr)); } .sensor-heading h3 { grid-column:1/-1; } .sensor-heading button { grid-column:2; justify-self:end; } }
      </style>
      <header>
        <button class="menu" aria-label="Home Assistant 사이드바 열기">☰</button>
        <span class="brand">Adaptive Floor Heating</span>
        <nav role="tablist" aria-label="바닥난방 메뉴">
          <button id="tab-dashboard" role="tab" data-tab="dashboard" aria-controls="dashboard" aria-selected="true">대시보드</button>
          <button id="tab-prediction" role="tab" data-tab="prediction" aria-controls="prediction" aria-selected="false" tabindex="-1">예측 분석</button>
          <button id="tab-learning" role="tab" data-tab="learning" aria-controls="learning" aria-selected="false" tabindex="-1">학습 분석</button>
        </nav>
      </header>
      <main>
        <div class="room-row"><label for="room">방 / 통합</label><select id="room" aria-label="방 / 통합 선택" disabled></select></div>
        <p class="notice" role="status">항목을 불러오는 중입니다.</p>
        <section id="dashboard" role="tabpanel" aria-labelledby="tab-dashboard">
          <div class="overview">
            <article class="box"><h2>운전 제어</h2></article>
            <article class="box"><h2>학습 상태</h2><section class="status-section"><dl><dt>현재 진행 단계</dt><dd data-value="learning">—</dd><dt>정상 학습 누적</dt><dd data-learning-summary="accepted">—</dd><dt>제외 난방 기록</dt><dd data-learning-summary="excluded">—</dd><dt>이전 학습 결과</dt><dd data-learning-summary="result">—</dd><dt>학습한 외기 범위</dt><dd data-learning-summary="outdoor-range">—</dd><dt>예상 최고점 검증</dt><dd data-learning-summary="validation">—</dd><dt>누적 예측 정확도</dt><dd data-dashboard-history="accuracy">—</dd></dl></section><section class="status-section"><h3>직전 난방 기록</h3><dl><dt>가동시간</dt><dd data-dashboard-history="duration">—</dd><dt>실측 최고 온도</dt><dd data-dashboard-history="peak">—</dd><dt>최고 온도 차이 (실측 − 예상)</dt><dd data-dashboard-history="difference">—</dd><dt>잔열 상승량</dt><dd data-dashboard-history="residual">—</dd></dl></section></article>
          </div>
          <article class="box graph"><h2>온도와 난방 운전</h2><div class="empty"><p>온도 이력이 연결되면 그래프가 표시됩니다.</p></div></article>
          <article class="box sensor-observation"><div class="sensor-heading"><h2>실내 온도 변화율</h2><select class="sensor-period" aria-label="변화율 그래프 기간"><option value="6">최근 6시간</option><option value="24">최근 24시간</option></select><button class="sensor-refresh">새로고침</button></div><p class="sensor-notice" role="status">온도 이력을 불러오는 중입니다.</p><div class="sensor-chart"></div><p class="sensor-detail">보고 구간별 온도 변화율 (°C/h)</p></article>
        </section>
        <section id="prediction" role="tabpanel" aria-labelledby="tab-prediction" hidden>
          <div class="analysis-intro"><div><button class="prediction-download">예측 진단 JSON 다운로드</button><p class="prediction-download-status" role="status"></p></div></div>
          <article class="box prediction-graph"><div class="graph-heading"><h2>예측 운전 그래프</h2><div class="control-row"><select class="history-period" aria-label="예측 그래프 기간"><option value="6">최근 6시간</option><option value="24">최근 24시간</option></select><button class="history-refresh">새로고침</button></div></div><p class="history-notice" role="status"></p><div class="history-chart"></div><div class="graph-legend"><span><i class="swatch"></i>실내 온도</span><span><i class="swatch target"></i>목표온도</span><span><i class="swatch heater"></i>히터 ON 확인</span><span><i class="swatch forecast"></i>지금 OFF 시 잔열 예측</span><span><i class="swatch learned"></i>학습 커브 예상</span></div><p class="graph-detail">그래프를 가리키거나 터치하면 시각별 관측과 예측값을 확인할 수 있습니다.</p></article>
          <article class="box prediction-summary"><h2>현재 예측 상태</h2><dl><dt>예측 상태</dt><dd data-prediction="status">—</dd><dt>예측 운전 모드</dt><dd data-prediction="mode">—</dd><dt>현재 진행 단계</dt><dd data-prediction="observation">—</dd><dt>예상 총 가동시간</dt><dd data-prediction="live-runtime">예측 대기</dd></dl><details class="runtime-details"><summary>가동시간 계산 근거</summary><dl data-runtime-details></dl><p>정상 사이클의 가동시간과 실제 최고온도 상승량을 비교해 목표에 필요한 총 가동시간을 추정합니다.</p></details><dl><dt>최종 예상 최고온도</dt><dd data-prediction="live-peak">예측 대기</dd></dl><details class="peak-details"><summary>난방 최고점 예측 계산 방식</summary><div class="prediction-additive"></div></details><p class="prediction-explanation" role="status"></p></article>
          <div class="details prediction-models">
            <article class="box"><h2>가동시간 기반 예측 OFF</h2><dl><dt>예상 최고온도</dt><dd data-prediction="curve-peak">—</dd><dt>목표까지 필요 가동</dt><dd data-prediction="required-runtime">—</dd><dt>학습 상승 지연</dt><dd data-prediction="learned-lag">—</dd><dt>외기 조건 모델</dt><dd data-prediction="outdoor-bucket">—</dd><dt>Peak 검증 점수</dt><dd data-prediction="curve-confidence">—</dd><dt>완료 비교 표본</dt><dd data-prediction="comparison-count">0</dd><dt>최근 예측 시각</dt><dd data-prediction="curve-time">—</dd><dt>판정 상태</dt><dd data-prediction="curve-reason">—</dd></dl></article>
            <article class="box prediction-evidence"><h2>가동시간 학습 근거</h2><dl><dt>완료 학습 사이클</dt><dd data-prediction="accepted-cycles">—</dd><dt>예측 최소 표본</dt><dd data-prediction="rejected-cycles">3회</dd><dt>학습 내용</dt><dd data-prediction="learning-reason">—</dd></dl></article>
          </div>
          <article class="box prediction-accuracy"><h2>누적 예측 정확도</h2><dl><dt>전체 평균 절대 오차</dt><dd data-accuracy="mae">비교 기록 없음</dd><dt>전체 비교 횟수</dt><dd data-accuracy="count">0회</dd></dl><p>저장된 모든 비교 회차의 |예상 − 실제| 평균입니다. 0에 가까울수록 정확합니다. 기록 기능 추가 이후부터 누적하며, 예측값 없는 회차는 제외합니다.</p></article>
          <article class="box prediction-comparison"><h2>이전 난방 예측 이력</h2><p>자체 저장된 최근 난방 5회 · 오차 = 예상 − 실제</p><p class="prediction-comparison-status" role="status"></p><div class="prediction-history-rows"></div><button class="prediction-history-refresh">새로고침</button></article>
        </section>
        <section id="learning" role="tabpanel" aria-labelledby="tab-learning" hidden></section>
      </main>`;
    // Group each forecast value once and keep supporting evidence expandable; related: runtime.py.
    const predictionRoot = this.shadowRoot.querySelector("#prediction");
    const summary = predictionRoot.querySelector(".prediction-summary");
    const onStatus = summary.querySelector('[data-prediction="mode"]');
    onStatus.previousElementSibling.textContent = "예측 ON 설정";
    onStatus.insertAdjacentHTML("afterend", '<dt>예측 ON 판단</dt><dd data-prediction="start-evidence">—</dd><dt>이번 난방의 OFF 모델</dt><dd data-prediction="active-off-model">—</dd><dt>정지 판단</dt><dd data-prediction="off-decision">—</dd><dt>마지막 정지 예측 모델</dt><dd data-prediction="last-off-model">—</dd><dt>마지막 정지 예측</dt><dd data-prediction="last-off-decision">—</dd>');
    summary.querySelector("h2").textContent = "이번 난방 예측";
    const highlights = document.createElement("div");
    highlights.className = "prediction-highlights";
    for (const [key, label] of [["live-peak", "예상 최고 온도"], ["live-runtime", "예상 총 가동시간"]]) {
      const value = summary.querySelector(`[data-prediction="${key}"]`);
      value.previousElementSibling.remove();
      const tile = document.createElement("div"), title = document.createElement("p"), amount = document.createElement("strong");
      tile.className = "prediction-highlight";
      title.dataset.predictionLabel = key;
      title.textContent = label;
      amount.dataset.prediction = key;
      amount.textContent = "예측 대기";
      value.remove();
      tile.append(title, amount);
      highlights.append(tile);
    }
    summary.insertBefore(highlights, summary.querySelector(".runtime-details"));
    const planned = document.createElement("div");
    planned.className = "prediction-highlight";
    planned.innerHTML = '<p>현재 예정 종료</p><strong data-prediction="planned-end">해당 없음</strong>';
    highlights.append(planned);
    predictionRoot.insertBefore(summary, predictionRoot.querySelector(".prediction-graph"));
    const models = predictionRoot.querySelector(".prediction-models");
    const evidence = document.createElement("details");
    evidence.className = "box prediction-technical";
    const evidenceTitle = document.createElement("summary");
    evidenceTitle.textContent = "예측 검증과 상세 정보";
    evidence.append(evidenceTitle, models);
    const scoreNote = document.createElement("p");
    scoreNote.textContent = "최근 비교는 예측 당시 모델의 보정 이력입니다. 장기 학습으로 제어한 회차를 포함한 결과는 아래 모델별 누적 예측 정확도에서 확인할 수 있습니다.";
    evidence.append(scoreNote);
    predictionRoot.insertBefore(evidence, predictionRoot.querySelector(".prediction-accuracy"));
    predictionRoot.querySelector(".prediction-comparison h2 + p").insertAdjacentHTML("afterend", '<p class="history-retention" hidden></p>');
    for (const key of ["curve-peak", "required-runtime", "learned-lag", "outdoor-bucket", "curve-reason"]) {
      const value = models.querySelector(`[data-prediction="${key}"]`);
      value?.previousElementSibling?.remove();
      value?.remove();
    }
    models.querySelector('[data-prediction="curve-confidence"]').previousElementSibling.textContent = "최근 보정 비교 점수";
    models.querySelector('[data-prediction="comparison-count"]').previousElementSibling.textContent = "최근 보정 비교 횟수";
    this.shadowRoot.querySelector(".menu").addEventListener("click", () => {
      this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true }));
    });
    const tabs = [...this.shadowRoot.querySelectorAll("[role=tab]")];
    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => this.selectTab(tab.dataset.tab));
      tab.addEventListener("keydown", (event) => {
        let next;
        if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
        if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
        if (event.key === "Home") next = 0;
        if (event.key === "End") next = tabs.length - 1;
        if (next === undefined) return;
        event.preventDefault();
        this.selectTab(tabs[next].dataset.tab);
        tabs[next].focus();
      });
    });
    this.selectTab(this.activeTab);
    // Keep Climate control on the dashboard; related: climate.py service handlers.
    // Keep mode and occupancy controls compact and aligned; related: climate.py service handlers.
    const makeControls = () => `<div class="controls thermostat"><div class="temperature-dial"><svg viewBox="0 0 320 280" class="temperature-arc" role="img" aria-label="목표온도 아크: 누르거나 드래그해 조절"><path class="arc-track" d="M62 238 A124 124 0 1 1 258 238"/><path class="arc-value" d="M62 238 A124 124 0 1 1 258 238" pathLength="100"/><circle class="arc-handle" r="14"/><circle class="arc-hit" r="24"/></svg><div class="dial-center"><div class="target-label">목표온도 <span class="target-unit"></span></div><output class="dial-target" aria-label="목표온도" aria-live="polite">—</output><div class="dial-current">현재 <span>—</span></div><div class="control-row dial-adjust"><button data-adjust="-1" aria-label="목표온도 낮추기">−</button><button data-adjust="1" aria-label="목표온도 높이기">+</button></div></div></div><p class="dial-status"></p><div class="dial-selectors"><label>운전 모드<select data-mode-selector aria-label="운전 모드"><option value="off">OFF</option><option value="heat">HEAT</option><option value="auto">AUTO</option></select></label><label>재실 프리셋<select data-preset-selector aria-label="재실 프리셋"><option value="home">재실</option><option value="away">외출</option></select></label></div><p class="command-message" role="status"></p></div>`;
    this.shadowRoot.querySelector(".overview .box").insertAdjacentHTML("beforeend", makeControls());
    this.setupTemperatureArcs();
    // Show actual diagnostic entities and Recorder history; related: sensor.py, diagnostics.py.
    this.shadowRoot.querySelectorAll("[data-adjust]").forEach(button => button.addEventListener("click", () => {
      const attrs = this.selectedState()?.attributes || {};
      const current = Number(this.targetDraft);
      if (!Number.isFinite(current) || this.targetDraft === "") return;
      this.targetDraft = String(Math.round(Math.max(attrs.min_temp, Math.min(attrs.max_temp, current + Number(button.dataset.adjust) * this.targetStep(attrs))) * 1000) / 1000);
      this.targetDirty = true;
      this.renderState();
      this.sendCommand({command:"temperature"});
    }));
    this.shadowRoot.querySelectorAll("[data-mode-selector]").forEach(select => select.addEventListener("change", () => this.sendCommand({command:"mode",mode:select.value})));
    this.shadowRoot.querySelectorAll("[data-preset-selector]").forEach(select => select.addEventListener("change", () => this.sendCommand({command:"preset",preset:select.value})));
    // Use the selected entry's native controls; related: switch.py, time.py, number.py.
    this.shadowRoot.querySelectorAll(".controls").forEach((controls, index) => {
      controls.querySelector(".command-message").insertAdjacentHTML("beforebegin", `
        <div class="dial-setting-grid">
          <div class="prediction-setting-row">
            <label class="prediction-on-control" for="prediction-${index}">예측 ON <input type="checkbox" role="switch" id="prediction-${index}" data-selector="prediction_mode" aria-label="예측 ON"></label>
            <div class="peak-limit-setting">
              <label class="peak-limit-control">최고점 관측 한도 <input type="number" data-peak-limit aria-label="최고점 관측 시간 한도 (시간)" aria-describedby="peak-limit-description-${index}">시간</label>
            </div>
          </div>
          <div class="sunrise-settings" hidden>
            <div class="sunrise-heading">
              <label>일출 절약 <input type="checkbox" role="switch" data-selector="sunrise_saving"></label>
              <span class="sunrise-status" role="status"></span>
            </div>
            <div class="sunrise-times">
              <div class="sunrise-time-row">
                <label>시작 시각 <input type="time" step="1" data-sunrise-time="sunrise_start"></label>
                <button type="button" data-save-sunrise="sunrise_start" aria-label="시작 시각 저장">저장</button>
              </div>
              <div class="sunrise-time-row">
                <label>종료 시각 <input type="time" step="1" data-sunrise-time="sunrise_end"></label>
                <button type="button" data-save-sunrise="sunrise_end" aria-label="종료 시각 저장">저장</button>
              </div>
            </div>
          </div>
        </div><p class="start-prediction-info"></p>`);
    });
    this.shadowRoot.querySelectorAll("[data-selector]").forEach(select => select.addEventListener("change", () => {
      const option = select.checked ? "on" : "off";
      this.renderState();
      this.sendCommand({command:"select", kind:select.dataset.selector, option});
    }));
    this.shadowRoot.querySelectorAll("[data-sunrise-time], [data-peak-limit]").forEach(input => input.addEventListener("input", () => {
      input.dataset.dirty = "true";
    }));
    this.shadowRoot.querySelectorAll("[data-save-sunrise]").forEach(button => button.addEventListener("click", () => {
      const kind = button.dataset.saveSunrise;
      const input = button.parentElement.querySelector(`[data-sunrise-time="${kind}"]`);
      this.sendCommand({command:"sunrise_time", kind, value:input.value, input});
    }));
    this.shadowRoot.querySelectorAll("[data-peak-limit]").forEach(input => input.addEventListener("change", () => {
      this.sendCommand({command:"peak_limit", kind:"peak_limit", value:input.valueAsNumber, input});
    }));
    this.shadowRoot.querySelectorAll(".controls").forEach(controls => {
      const settings = document.createElement("details");
      settings.className = "dial-settings"; settings.open = true;
      const summary = document.createElement("summary");
      const title = document.createElement("span");
      title.className = "dial-settings-title";
      title.textContent = "예측 운전 설정";
      const peakLimitDescription = document.createElement("span");
      peakLimitDescription.className = "peak-limit-description";
      peakLimitDescription.id = controls.querySelector("[data-peak-limit]").getAttribute("aria-describedby");
      peakLimitDescription.append("난방 종료 후 최고점 관측 최대 ");
      const endOfDescription = document.createElement("span");
      endOfDescription.className = "peak-limit-arrow";
      endOfDescription.textContent = "시간";
      peakLimitDescription.append(endOfDescription);
      summary.append(title, peakLimitDescription);
      settings.append(summary);
      const grid = controls.querySelector(".dial-setting-grid"), note = grid.nextElementSibling;
      grid.before(settings); settings.append(grid,note);
    });
    // History stays read-only and uses the same selected Climate; related: climate.py.
    const graphMarkup = `<div class="graph-heading"><h2>온도와 난방 운전</h2><div class="control-row"><select class="history-period" aria-label="그래프 기간"><option value="6">최근 6시간</option><option value="24">최근 24시간</option></select><button class="history-refresh">새로고침</button></div></div><p class="history-notice" role="status"></p><div class="history-chart"></div><div class="graph-legend"><span><i class="swatch"></i>실내 온도</span><span><i class="swatch target"></i>목표온도</span><span><i class="swatch heater"></i>히터 ON 확인</span></div><p class="graph-detail">그래프를 가리키거나 터치하면 해당 시각의 기록을 확인할 수 있습니다.</p>`;
    this.shadowRoot.querySelector("#dashboard .graph").innerHTML = graphMarkup;
    this.shadowRoot.querySelectorAll(".history-period").forEach(select => select.addEventListener("change", () => {
      this.historyHours = Number(select.value);
      this.syncHistory();
    }));
    this.shadowRoot.querySelectorAll(".history-refresh").forEach(button => button.addEventListener("click", () => this.loadHistory()));
    this.shadowRoot.querySelector(".sensor-period").addEventListener("change", event => {
      this.sensorHours=Number(event.target.value);this.sensorDiscovery=null;this.syncSensors();
    });
    this.shadowRoot.querySelector(".sensor-refresh").addEventListener("click", () => this.loadSensorHistory());
    const learningMarkup = `<div class="learning-heading"><h2>학습 커브</h2><select class="learning-kind" aria-label="학습 커브 종류"><option value="WARM_HEATING" selected>Warm</option><option value="PREDICTIVE_WARM_HEATING">Predictive Warm</option><option value="COOLING">Cooling</option></select><button class="learning-refresh">새로고침</button></div><p class="learning-notice" role="status"></p><dl class="learning-metrics"><dt>승인 / 제외 사이클</dt><dd data-learning="counts">—</dd><dt>Current 신뢰도</dt><dd data-learning="current-confidence">—</dd><dt>Long-term 신뢰도</dt><dd data-learning="long-confidence">—</dd></dl><div class="learning-chart"></div><div class="graph-legend"><span><i class="swatch"></i>Current</span><span><i class="swatch target"></i>Long-term</span></div><p class="learning-detail">5분 구간별 온도 변화량 · 누락 구간은 연결하지 않습니다.</p>`;
    // Build a complete investigation surface; all stored text is rendered via textContent below.
    // Related: curve_api.py authenticated cycle reads and curve_storage.py schema-five evidence.
    this.shadowRoot.querySelector("#learning").innerHTML = `<div class="analysis-intro"><div><button class="learning-download">학습 데이터 JSON 다운로드</button><p class="learning-download-status" role="status"></p></div></div><div class="analysis-summary"></div><p class="analysis-latest"></p><div class="analysis-workspace"><article class="box analysis-records"><div class="learning-heading"><h2>사이클 기록</h2><button class="analysis-refresh">새로고침</button></div><div class="analysis-filters"><label>종류<select class="analysis-kind"><option value="">전체</option><option value="WARM_HEATING">Warm</option><option value="PREDICTIVE_WARM_HEATING">Predictive Warm</option><option value="COOLING">Cooling</option></select></label><label>학습 결과<select class="analysis-accepted"><option value="">전체</option><option value="false">제외</option><option value="true">승인</option></select></label><label>조회 개수<select class="analysis-limit"><option value="30">최근 30건</option><option value="100">최근 100건</option></select></label></div><p class="analysis-notice" role="status"></p><p class="analysis-count"></p><div class="analysis-list"></div><p class="cycle-note">Heating과 Cooling은 같은 운전에서도 별도 기록입니다. 진행 중인 사이클은 종료 후 표시됩니다.</p></article><article class="box analysis-detail"><h2>사이클 상세</h2><div class="analysis-detail-body"><p>기록을 선택해 주세요.</p></div></article></div><article class="box analysis-curves">${learningMarkup}</article>`;
    // Present counts once, then model state and historical evidence; related: curve_api.py and frontend tests.
    const learningRoot=this.shadowRoot.querySelector("#learning"),curveBox=learningRoot.querySelector(".analysis-curves");
    learningRoot.querySelector(".analysis-count").insertAdjacentHTML("afterend", '<p class="cycle-retention" hidden></p>');
    // Confirm the entry and reset scope before calling the native HA button; related: button.py.
    learningRoot.querySelector(".analysis-intro>div:last-child").insertAdjacentHTML("beforeend",
      '<button type="button" class="learning-reset" disabled>학습 리셋</button><p class="learning-reset-status" role="status"></p>');
    learningRoot.insertAdjacentHTML("beforeend", `<dialog class="learning-reset-dialog" aria-labelledby="learning-reset-title" aria-describedby="learning-reset-description">
      <h2 id="learning-reset-title">학습을 리셋할까요?</h2>
      <p id="learning-reset-description"><strong class="learning-reset-room"></strong>의 학습 모델, 사이클 이력, 실패 학습, 예측 비교와 정확도 기록을 지웁니다. 목표온도와 운전 설정은 유지됩니다.</p>
      <form method="dialog"><button value="cancel" autofocus>취소</button><button class="learning-reset-confirm" value="reset">학습 리셋 실행</button></form>
    </dialog>`);
    const resetDialog = learningRoot.querySelector(".learning-reset-dialog");
    learningRoot.querySelector(".learning-reset").addEventListener("click", () => this.confirmLearningReset());
    resetDialog.addEventListener("close", () => {
      if (resetDialog.open) return;
      const request = this.learningResetConfirmation;
      this.learningResetConfirmation = null;
      if (request && resetDialog.returnValue === "reset") this.resetLearning(request);
    });
    learningRoot.querySelector(".analysis-workspace").before(curveBox);
    // Keep the regular actions together and expose retries only on query failures.
    // Related: refreshVisibleLearning, loadCycles and test_learning_frontend.cjs.
    const actions = learningRoot.querySelector(".analysis-intro>div:last-child");
    const actionRow = document.createElement("div");
    actionRow.className = "learning-action-row";
    const download = actions.querySelector(".learning-download");
    download.textContent = "JSON 다운로드";
    download.setAttribute("aria-label", "학습 데이터 JSON 다운로드");
    actionRow.append(download, actions.querySelector(".learning-reset"));
    actions.prepend(actionRow);
    const retry = learningRoot.querySelector(".analysis-refresh");
    retry.textContent = "다시 시도";
    retry.hidden = true;
    actions.append(retry);
    learningRoot.querySelector(".learning-refresh").remove();
    curveBox.querySelector("[data-learning=counts]").previousElementSibling.remove();
    curveBox.querySelector("[data-learning=counts]").remove();
    const modelState=document.createElement("details");modelState.className="analysis-model-state";
    modelState.innerHTML='<summary>현재 모델의 장기 학습 반영 근거</summary><div class="analysis-model-evidence"></div>';
    curveBox.append(modelState);
    learningRoot.querySelector(".analysis-latest").remove();
    for(const option of learningRoot.querySelectorAll("option")) {
      if(option.value==="WARM_HEATING")option.textContent="일반 난방";
      if(option.value==="PREDICTIVE_WARM_HEATING")option.textContent="예측 시작 난방";
      if(option.value==="COOLING")option.textContent="냉각";
      if(option.value==="true")option.textContent="학습 반영";
    }
    for(const label of curveBox.querySelectorAll("dt,.graph-legend span"))for(const text of [...label.childNodes])if(text.nodeType===Node.TEXT_NODE)text.textContent=text.textContent.replace("Current 신뢰도","최근 학습 점수").replace("Long-term 신뢰도","장기 학습 점수").replace("Current","최근 학습").replace("Long-term","장기 학습");
    const learningScoreNote=document.createElement("p");learningScoreNote.textContent="커브 점수는 학습 근거의 안정성을 나타내며 예측 정확도가 아닙니다.";curveBox.querySelector(".learning-metrics").after(learningScoreNote);
    retry.addEventListener("click", () => {
      if (["error", "unavailable"].includes(this.learningStatus)) this.loadLearning();
      if (["error", "unavailable"].includes(this.cyclesStatus)) this.loadCycles();
    });
    this.shadowRoot.querySelector(".learning-download").addEventListener("click",()=>this.downloadLearningData());
    this.shadowRoot.querySelector(".prediction-download").addEventListener("click",()=>this.downloadPredictionData());
    this.shadowRoot.querySelector(".prediction-history-refresh").addEventListener("click",()=>this.loadPredictionHistory());
    for(const [selector,field] of [[".analysis-kind","cyclesKind"],[".analysis-accepted","cyclesAccepted"],[".analysis-limit","cyclesLimit"]]){
      this.shadowRoot.querySelector(selector).addEventListener("change",event=>{this[field]=field==="cyclesLimit"?Number(event.target.value):event.target.value;this.selectedCycle=null;this.loadCycles();});
    }
    this.shadowRoot.querySelectorAll(".learning-kind").forEach(select => select.addEventListener("change", () => {
      this.learningKind = select.value;
      this.drawLearning();
    }));
    this.shadowRoot.querySelectorAll(".learning-refresh").forEach(button => button.addEventListener("click", () => this.loadLearning()));
    this.startGraphLifecycle();
    this.shadowRoot.getElementById("room").addEventListener("change", (event) => {
      this.selectedEntry = event.target.value;
      this.commandMessage = "";
      this.renderState();
    });
    this.renderState();
    this.startConnection();
  }

  // Use HA's authenticated registry and pushed states, including renamed IDs.
  // Related: climate.py unique IDs and panel.py local custom-panel registration.
  set hass(value) {
    this._hass = value;
    if (value?.connection?.connected === false) {
      this.disconnectedCallback();
      this.registry = [];
      this.registryStatus = "disconnected";
    }
    if (this.isConnected) this.startConnection();
    this.renderState();
  }

  get hass() { return this._hass; }

  disconnectedCallback() {
    this.shadowRoot.querySelector(".learning-reset-dialog")?.close("cancel");
    this.learningResetResult = null;
    this.sensorRequest += 1; this.sensorKey=null; this.sensorRows=[]; this.sensorStatus="idle";
    this.drawSensorHistory();
    this.generation += 1;
    this.unsubscribeRegistry?.();
    this.unsubscribeRegistry = null;
    this.connection = null;
    this.commandBusy = false;
    this.commandMessage = "";
    clearInterval(this.historyTimer);
    this.historyObserver?.disconnect();
    this.historyRequest += 1;
    this.historyKey = null;
    this.historyRows = [];
    this.historyStatus = "idle";
    this.drawHistory();
    this.learningRequest += 1;
    this.learningKey = null;
    this.learningData = null;
    this.learningStatus = "idle";
    this.cyclesRequest += 1; this.cyclesData=null; this.cyclesStatus="idle";this.selectedCycle=null;
    this.drawLearning();
    this.drawCycleAnalysis();
  }

  async startConnection() {
    const connection = this._hass?.connection;
    if (!connection || connection.connected === false || connection === this.connection) return;
    this.unsubscribeRegistry?.();
    this.unsubscribeRegistry = null;
    this.connection = connection;
    const generation = ++this.generation;
    this.startGraphLifecycle();
    this.commandBusy = false;
    this.commandMessage = "";
    this.registry = [];
    this.registryStatus = "loading";
    this.renderState();
    try {
      const unsubscribe = await connection.subscribeEvents(() => this.loadRegistry(generation), "entity_registry_updated");
      if (generation !== this.generation || !this.isConnected) { unsubscribe(); return; }
      this.unsubscribeRegistry = unsubscribe;
    } catch {
      if (generation === this.generation) this.registryStatus = "error";
    }
    if (generation === this.generation && this.isConnected) await this.loadRegistry(generation);
  }

  async loadRegistry(generation) {
    if (generation !== this.generation || !this.isConnected) return;
    const request = this.registryRequest = (this.registryRequest || 0) + 1;
    try {
      const entries = await this._hass.callWS({ type: "config/entity_registry/list" });
      if (generation !== this.generation || request !== this.registryRequest || !this.isConnected) return;
      this.registry = entries.filter((entry) => entry.platform === "adaptive_floor_heating"
        && entry.entity_id.startsWith("climate.") && !entry.disabled_by && !entry.hidden_by);
      this.settingRegistry = entries.filter(entry => entry.platform === "adaptive_floor_heating"
        && /^(switch|time|number)\./.test(entry.entity_id) && !entry.disabled_by && !entry.hidden_by);
      this.learningResetRegistry = entries.filter(entry => entry.platform === "adaptive_floor_heating"
        && entry.entity_id.startsWith("button.") && !entry.disabled_by && !entry.hidden_by);
      this.sensorRegistry = entries.filter(entry=>entry.platform==="adaptive_floor_heating"
        && entry.entity_id.startsWith("sensor.") && !entry.disabled_by && !entry.hidden_by);
      this.allSensorRegistry = entries.filter(entry=>entry.platform==="adaptive_floor_heating"
        && entry.entity_id.startsWith("sensor."));
      this.registryStatus = "ready";
    } catch {
      if (generation !== this.generation || request !== this.registryRequest || !this.isConnected) return;
      this.registry = [];
      this.registryStatus = "error";
    }
    this.renderState();
  }

  renderState() {
    const room = this.shadowRoot.getElementById("room");
    if (!room) return;
    const states = this._hass?.states || {};
    const entries = this.registry.filter((entry) => Object.hasOwn(states, entry.entity_id));
    if (!this.registry.some((entry) => entry.unique_id === this.selectedEntry)) {
      this.selectedEntry = entries[0]?.unique_id || null;
    }
    const options = entries.map((entry) => ({ value: entry.unique_id,
      label: states[entry.entity_id].attributes?.friendly_name || entry.name || entry.entity_id }));
    const signature = JSON.stringify(options);
    if (signature !== this.optionsSignature) {
      this.optionsSignature = signature;
      room.replaceChildren(...options.map((item) => new Option(item.label, item.value)));
    }
    room.value = this.selectedEntry || "";
    room.disabled = !entries.length || this.commandBusy;
    const entry = entries.find((item) => item.unique_id === this.selectedEntry);
    const state = entry && states[entry.entity_id];
    const unavailable = !state || ["unavailable", "unknown"].includes(state.state);
    const attrs = state?.attributes || {};
    const notice = this.shadowRoot.querySelector(".notice");
    notice.textContent = this.registryStatus === "error" ? "항목을 불러올 수 없습니다. 페이지를 다시 열어주세요." : this.registryStatus === "disconnected" ? "Home Assistant 연결이 끊어졌습니다." : this.registryStatus === "loading" ? "항목을 불러오는 중입니다." : !state ? "표시할 바닥난방 Climate 항목이 없습니다." : unavailable ? "이 항목은 현재 사용할 수 없습니다." : "";
    notice.hidden = !notice.textContent;
    const number = (value) => typeof value === "number" && Number.isFinite(value);
    const unit = this._hass?.config?.unit_system?.temperature || "°C";
    const temperature = (value) => !unavailable && number(value) ? `${value.toFixed(1)} ${unit}` : "—";
    const bool = (value, yes, no) => value === true ? yes : value === false ? no : "확인 불가";
    const values = {
      current: temperature(attrs.current_temperature), target: temperature(attrs.temperature),
      mode: unavailable ? "확인 불가" : ({off:"OFF",heat:"HEAT",auto:"AUTO"}[state.state] || state.state),
      preset: unavailable ? "확인 불가" : ({home:"재실",away:"외출"}[attrs.preset_mode] || "—"),
      prediction: unavailable ? "확인 불가" : (this.selector("prediction_mode")?.state.state === "on" ? "예측 ON 켜짐" : "예측 ON 꺼짐"),
      observation: unavailable ? "확인 불가" : ({idle:"대기",heating_delay:"가동 후 온도 반응 대기",heating_response:"가동 중 온도 상승 관측",response_wait:"정지 후 지연 반응 대기",residual_rising:"정지 후 잔열 상승 관측",peak_confirming:"최고점 확인 중",cooling:"최고점 이후 냉각 관측",fault:"관측 오류"}[this.diagnosticSensorValue("observation_status")] || "확인 불가"),
      learning: unavailable ? "확인 불가" : ({idle:"대기",heating:"난방 곡선 관측 중",post_heat_rise:"정지 후 잔열 관측 중",cooling:"최고점 이후 냉각 관측 중",applied:"학습 반영 완료",excluded:"표본 제외",storage_error:"학습 저장 오류"}[this.diagnosticSensorValue("learning_status")] || "확인 불가"),
      predictionStatus: unavailable ? "확인 불가" : ({idle:"대기",inactive:"예측 운전 비활성",fault:"오류",minimum_on:"최소 가동 시간 대기",insufficient_reports:"온도 관측 수집 중",insufficient_evidence:"예측 근거 부족",ready:"예측 가능",waiting_peak:"정지 후 최고점 확인 중",completed:"관측 완료"}[this.diagnosticSensorValue("prediction_status")] || "확인 불가"),
      heater: unavailable ? "확인 불가" : bool(attrs.heater_confirmed_on, "ON 확인", "OFF 확인"),
      pending: unavailable ? "확인 불가" : attrs.heater_command_pending === true ? "ON 확인 대기" : attrs.heater_command_pending === false ? "OFF 확인 대기" : attrs.heater_command_pending === null ? "없음" : "확인 불가",
      control: unavailable ? "확인 불가" : ({OFF:"정지",STARTUP:"시작 대기",HEATING:"난방 중",IDLE:"대기",FAULT:"오류 잠금",WAIT_MIN_ON:"최소 ON 대기",WAIT_MIN_OFF:"최소 OFF 대기",PREDICTIVE_ON:"예측 난방 시작",PREDICTIVE_OFF:"예측 난방 정지",PREDICTIVE_FINAL:"예측 종료 예약",PREDICTIVE_WAIT:"잔열 관측 대기"}[attrs.control_state] || attrs.control_state || "—"),
      faults: Array.isArray(attrs.faults) ? (attrs.faults.length ? attrs.faults.join(", ") : "없음") : "확인 불가",
    };
    for (const [key, value] of Object.entries(values)) {
      // Controls now own temperature/mode/preset presentation; related: renderControls.
      const display = this.shadowRoot.querySelector(`[data-value="${key}"]`);
      if (display) display.textContent = value;
    }
    this.renderControls(state, unavailable, unit);
    this.renderDashboardLearning(attrs, unavailable, unit);
    this.renderCompletedCycle(state, unit);
    this.renderPrediction(state, unavailable, unit);
    this.syncHistory();
    this.syncLearning();
    this.renderLearningReset();
    this.syncSensors();
    this.drawHistory();
  }

  // Show stored coverage without calculating predictions or counting Cooling as a separate heating cycle.
  // Related: diagnostics.py learning_summary, climate.py, test_sensor_frontend.cjs.
  renderDashboardLearning(attrs, unavailable, unit) {
    const root=this.shadowRoot.querySelector("#dashboard"),summary=unavailable?null:attrs.learning_summary;
    const numeric=value=>typeof value==="number"&&Number.isFinite(value);
    const put=(key,value)=>{const node=root.querySelector(`[data-learning-summary="${key}"]`);if(node)node.textContent=value;};
    const model = AFH_OFF_MODEL_LABELS[attrs.active_off_model ?? attrs.off_model];
    const validationLabel = root.querySelector('[data-learning-summary="validation"]').previousElementSibling;
    validationLabel.textContent = !unavailable && model ? `${model} 최근 보정 비교` : "예상 최고점 최근 보정 비교";
    const ready=(count,minimum)=>`${count} / ${minimum}회 · ${count>=minimum?"표본 기준 충족":"수집 중"}`;
    if(!summary){for(const key of ["accepted","excluded","result","updated","base","outdoor","outdoor-range","reaction","validation"])put(key,"정보 없음");return;}
    put("accepted",`난방 ${summary.normal_heating_cycles}회 · 냉각 ${summary.cooling_segments}구간`);
    put("excluded",`${summary.excluded_heating_records}건`);
    put("result",summary.last_quality_reason?this.cycleReason(summary.last_quality_reason):"아직 기록 없음");
    put("updated",numeric(summary.last_normal_learning_at)?this.cycleTime(new Date(summary.last_normal_learning_at*1000).toISOString()):"아직 기록 없음");
    for(const key of ["base","outdoor","reaction"])put(key,ready(summary[`${key}_samples`],summary[`${key}_minimum`]));
    const absolute=value=>(unit==="°F"?value*1.8+32:value).toFixed(1);
    const range=summary.outdoor_range;put("outdoor-range",Array.isArray(range)&&range.length===2?`${absolute(range[0])} ~ ${absolute(range[1])} ${unit}`:"아직 기록 없음");
    put("validation",summary.comparison_count&&numeric(summary.mean_absolute_error)?`${summary.comparison_count}회 · 평균 절대오차 ${(summary.mean_absolute_error*(unit==="°F"?1.8:1)).toFixed(2)} ${unit}`:"최근 보정 비교 기록 없음");
  }

  // Explain missing forecast values from the published diagnostic sensors without running prediction.
  // Related: sensor.py, diagnostics.py and runtime.py diagnostic attributes.
  renderPrediction(state, unavailable, unit) {
    const root = this.shadowRoot.querySelector("#prediction");
    if (!root) return;
    const attrs = state?.attributes || {};
    const live = attrs.off_prediction && typeof attrs.off_prediction === "object" ? attrs.off_prediction : null;
    const fahrenheit = unit === "°F";
    const numeric = value => typeof value === "number" && Number.isFinite(value);
    const temperature = value => numeric(value) ? `${(fahrenheit ? value * 9 / 5 + 32 : value).toFixed(1)} ${unit}` : "—";
    const error = value => numeric(value) ? `${value > 0 ? "+" : ""}${(fahrenheit ? value * 9 / 5 : value).toFixed(1)} ${unit}` : "—";
    const statusLabels = {idle:"대기",inactive:"예측 운전 비활성",fault:"오류",minimum_on:"최소 가동 시간 대기",insufficient_reports:"온도 관측 수집 중",insufficient_evidence:"예측 근거 부족",ready:"예측 가능",waiting_peak:"정지 후 최고점 확인 중",completed:"관측 완료"};
    const phaseLabels = {idle:"대기",heating_delay:"가동 중 반응 대기",heating_response:"가동 중 반응 관측",response_wait:"정지 후 지연 반응 대기",residual_rising:"정지 후 반응 관측",peak_confirming:"최고점 확정 대기",cooling:"최고점 이후 냉각 관측",fault:"오류"};
    const status = this.diagnosticSensorValue("prediction_status");
    const observation = this.diagnosticSensorValue("observation_status");
    const off = attrs.last_off_prediction && typeof attrs.last_off_prediction === "object" ? attrs.last_off_prediction : {};
    const heating = !unavailable && attrs.heater_confirmed_on === true;
    const activeModel = heating && state?.state === "auto" ? (attrs.active_off_model ?? afhForecastModel(live)) : null;
    const liveModel = afhForecastModel(live);
    const current = heating && live?.model === "curve" && (!liveModel || !activeModel || liveModel === activeModel) ? live : null;
    const last = !unavailable && numeric(off.predictions?.curve) ? off : null;
    const shownLast = !heating && attrs.heater_confirmed_on === false ? last : null;
    const currentModel = current ? (liveModel ?? activeModel) : activeModel;
    const confidence = current ? current.confidence : shownLast?.confidences?.curve;
    const comparisonCount = current ? current.comparison_count : shownLast?.comparison_counts?.curve;
    const source = current ? current.off_learning_source : shownLast?.off_learning_source;
    const put = (key, value) => { const node = root.querySelector(`[data-prediction="${key}"]`); if (node) node.textContent = value; };
    put("status", unavailable ? "기후 항목 사용 불가" : statusLabels[status] || "상태 센서 확인 불가");
    const onEnabled = typeof attrs.prediction_on === "boolean" ? attrs.prediction_on
      : ({on:true,off:false})[this.selector("prediction_mode")?.state.state];
    put("mode", unavailable || onEnabled === undefined ? "확인 불가" : onEnabled ? "켜짐" : "꺼짐");
    put("start-evidence", afhStartPredictionText(unavailable ? null : attrs.start_prediction, unit));
    // Show the retained runtime plan alongside the active decision model; related: climate.py, runtime.py.
    const initialMinutes = attrs.runtime_off_plan?.planned_minutes;
    const activeLabel = AFH_OFF_MODEL_LABELS[activeModel] || "해당 없음";
    put("active-off-model", activeModel && numeric(initialMinutes)
      ? `${activeLabel} · 초기 가동 계획 ${initialMinutes.toFixed(1)}분` : activeLabel);
    put("last-off-model", AFH_OFF_MODEL_LABELS[afhForecastModel(last)] || "기록 없음");
    const lastDetails = last ? [`예상 최고 ${temperature(last.predictions.curve)}`] : [];
    if (numeric(last?.decision_target)) lastDetails.unshift(`목표 ${temperature(last.decision_target)}`);
    if (numeric(last?.advance_minutes)) {
      const difference = Math.abs(last.advance_minutes).toFixed(1);
      lastDetails.push(Number(difference) === 0 ? "초기 예약과 동일" :
        `초기 예약보다 ${difference}분 ${last.advance_minutes > 0 ? "일찍" : "늦게"} 정지 요청`);
    }
    put("last-off-decision", lastDetails.join(" · ") || "기록 없음");
    put("observation", phaseLabels[observation] || "확인 불가");
    const outdoorLabels={WARM:"온화 (10°C 초과)",NORMAL:"보통 (0~10°C)",COLD:"추움 (-5~0°C)",VERY_COLD:"매우 추움 (-5°C 미만)"};
    put("curve-confidence", source === "long_term" ? "장기 학습 적용 · 누적 정확도 참고"
      : numeric(confidence) ? `${(confidence * 100).toFixed(1)}%` : "평가 데이터 부족");
    put("comparison-count", source === "long_term" ? "장기 학습 적용 · 최근 보정 미사용"
      : numeric(comparisonCount) ? `${comparisonCount}회` : "기록 없음");
    const formatTimestamp = value => { const numericValue=Number(value); return Number.isFinite(numericValue) && numericValue>0 ? new Intl.DateTimeFormat("ko-KR",{timeZone:this._hass?.config?.time_zone || "Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(numericValue*1000)) : "기록 없음"; };
    put("curve-time",formatTimestamp(current?.generated_at ?? shownLast?.off_at));
    const explanation = root.querySelector(".prediction-explanation");
    const fallback = attrs.curve_fallback_reason;
    // Keep runtime reservations and residual Peak values on separate display paths; related: runtime.py.
    const info = attrs.heating_prediction_info || {};
    const runtimeView = currentModel === "runtime";
    const reservation = !unavailable && info.model === "runtime" && numeric(info.planned_off_at) ? info : null;
    const activeReservation = heating && runtimeView ? reservation : null;
    const hybridView = currentModel === "hybrid";
    const runtimeTile = root.querySelector('[data-prediction="live-runtime"]').parentElement;
    runtimeTile.hidden = !runtimeView && !hybridView;
    runtimeTile.dataset.previousRun = String(hybridView);
    runtimeTile.querySelector('[data-prediction-label="live-runtime"]').textContent =
      hybridView ? "직전 난방 가동시간" : "예상 총 가동시간";
    const currentPeak = current?.peak_forecast?.predicted_peak ?? current?.predicted_peak;
    const sourceLabel = source === "long_term" ? " · 장기 학습" : "";
    const plannedMinutes = runtimeView ? (activeReservation?.planned_minutes ?? current?.required_heating_minutes) : null;
    put("live-runtime", numeric(plannedMinutes) ? `${plannedMinutes.toFixed(0)}분${current?.runtime_extrapolated && !activeReservation ? " · 참고값" : ""}${sourceLabel}`
      : "예측 대기");
    put("live-peak", numeric(currentPeak) ? temperature(currentPeak)+sourceLabel : shownLast ? `${temperature(shownLast.predictions.curve)} · 마지막 정지 예측${sourceLabel}` : "예측 대기");
    put("planned-end", activeReservation ? formatTimestamp(activeReservation.planned_off_at) : "해당 없음");
    root.querySelector('[data-prediction="planned-end"]').parentElement.hidden = !runtimeView;
    root.querySelector(".runtime-details").hidden = !runtimeView;
    const runtimeDetails = root.querySelector("[data-runtime-details]");
    runtimeDetails.replaceChildren();
    const range = current?.runtime_curve_range;
    const runtimeRows = current ? [
      ["현재까지 가동시간", numeric(current.elapsed_heating_minutes) ? `${current.elapsed_heating_minutes.toFixed(0)}분` : "정보 없음"],
      ["학습된 온도 상승 지연", numeric(current.rise_start_delay_minutes) ? `${current.rise_start_delay_minutes.toFixed(0)}분` : "정보 없음"],
      ["외기 조건", current.outdoor_bucket ? `${outdoorLabels[current.outdoor_bucket] || current.outdoor_bucket} · ${current.outdoor_conditioned ? "구간 학습 적용" : "전체 학습 사용"}` : "외기 정보 없음"],
      ["학습 가동시간 범위", numeric(range?.minimum_heating_minutes) && numeric(range?.maximum_heating_minutes) ? `${range.minimum_heating_minutes.toFixed(0)}~${range.maximum_heating_minutes.toFixed(0)}분` : "정보 없음"],
      ["예측 정지 최소 가동시간", numeric(current.runtime_control_minimum) ? `${Math.max(current.runtime_control_minimum,current.shortfall_minimum||0).toFixed(1)}분 이후` : "정보 없음"],
      ["학습 범위", current.runtime_extrapolated ? "범위 밖 · 참고용" : "범위 안"],
      ["정상 학습 사이클", numeric(current.accepted_cycles) ? `${current.accepted_cycles}회` : "정보 없음"],
    ] : [["계산 근거", "예측 근거 수집 중"]];
    for (const [label,value] of runtimeRows) { const dt=document.createElement("dt"),dd=document.createElement("dd");dt.textContent=label;dd.textContent=value;runtimeDetails.append(dt,dd); }
    const usedModel = heating ? currentModel : afhForecastModel(shownLast);
    const validationTitle = heating ? "이번 난방 예측 검증" : "마지막 정지 예측 검증";
    root.querySelector(".prediction-models .box h2").textContent = AFH_OFF_MODEL_LABELS[usedModel]
      ? `${validationTitle} · ${AFH_OFF_MODEL_LABELS[usedModel]}` : validationTitle;
    root.querySelector(".prediction-evidence h2").textContent = !heating && reservation ? "마지막 난방 예약" : "이번 난방 예측 정보";
    let sumBox=root.querySelector(".prediction-additive");
    const currentBreakdown = current?.peak_forecast ?? shownLast?.peak_forecast;
    const peakDetails = root.querySelector(".peak-details");
    peakDetails.hidden = !currentBreakdown;
    peakDetails.querySelector("summary").textContent = heating ? "난방 최고점 예측 계산 방식" : "마지막 정지 예측 계산 내역";
    sumBox.replaceChildren();
    if(!currentBreakdown) sumBox.textContent=current ? "현재 가동시간 기반 예측에는 합산 계산 내역이 없습니다." : "예측 근거 수집 중";
    if(currentBreakdown){
      const breakdown=currentBreakdown;
      const list=document.createElement("dl");
      for(const [label,value,absolute] of [["기준 실내온도",breakdown.temperature,true],[usedModel === "hybrid" ? "가동시간별 잔열" : "기본 잔열",breakdown.base_residual,false],["외기 보정",breakdown.outdoor_correction,false],["난방 반응 보정",breakdown.reaction_correction,false],["최근 오차 보정",breakdown.error_correction,false],["보정 한도 조정",breakdown.limit_correction,false],["최종 예상 Peak",breakdown.predicted_peak,true]]){
        const term=document.createElement("dt"),amount=document.createElement("dd");term.textContent=label;amount.textContent=absolute?temperature(value):error(value);list.append(term,amount);
      }
      const note=document.createElement("p");note.textContent=`정상 완료 ${breakdown.sample_count}회 · 유사 가동시간 ${breakdown.nearby_samples}회 · 외기 근거 ${breakdown.outdoor_samples}회. `+({missing:"외기 입력 없음: 외기 보정 0.",untrained:"외기 학습 부족: 외기 보정 0.",extrapolated:"외기가 학습 범위 밖입니다. 외기 보정은 제한 적용되며 해당 기온의 정확도는 미검증입니다.",learned:"외기는 관측된 학습 범위 안입니다. 보정 효과는 완료 Peak로 검증합니다."}[breakdown.outdoor_status]||"");
      sumBox.append(list,note);
    }
    if (unavailable) explanation.textContent = "Climate 상태를 사용할 수 없어 현재 예측 판단을 표시할 수 없습니다.";
    else if (status === "fault") explanation.textContent = "센서 또는 제어 오류를 확인하세요.";
    else if (heating && fallback === "PREVIOUS_HEATING_SHORTFALL") explanation.textContent = "유사 조건의 이전 운전에서 목표에 미달해 예측 정지를 보류합니다.";
    else if (heating && status === "minimum_on") explanation.textContent = "최소 가동시간이 끝날 때까지 예측 정지를 보류합니다.";
    else if (heating && fallback === "CURVE_STORAGE_ERROR") explanation.textContent = "학습 저장소를 사용할 수 없어 기본 온도 제어를 사용합니다.";
    else if (heating && (fallback === "INSUFFICIENT_OFF_MODEL_DATA" || fallback === "INSUFFICIENT_RUNTIME_SAMPLES")) explanation.textContent = "이번 회차의 OFF 모델에 필요한 학습 근거가 부족해 기본 온도 제어를 사용합니다.";
    else if (current?.runtime_extrapolated) explanation.textContent = activeReservation
      ? "현재 최고온도 표시값은 참고용입니다. 학습 범위 안에서 계산한 종료 예약은 유지합니다."
      : "실제 가동시간이나 목표 최고온도가 학습 범위를 벗어났습니다. 표시값은 참고용이며 기본 온도 제어를 사용합니다.";
    else if (currentBreakdown && heating) explanation.textContent = usedModel === "hybrid"
      ? "가동시간별 잔열 곡선에 외기·난방 반응·오차 보정을 더한 예측입니다."
      : "유사 가동시간의 잔열 가중평균에 외기·난방 반응·오차 보정을 더한 예측입니다.";
    else if (shownLast) explanation.textContent = status === "waiting_peak"
      ? "정지 당시 저장한 예측이며 실제 최고온도를 확인하는 중입니다."
      : "정지 당시 저장한 예측입니다.";
    else if (current) explanation.textContent = "완료 사이클의 실제 가동시간과 OFF 후 최고온도 결과를 연결해 계산한 예측입니다.";
    else explanation.textContent = "현재 운전 상태에서 사용할 예측값이 없습니다.";
    const support = attrs.hybrid_control_support;
    let offDecision = "해당 없음";
    if (!unavailable && heating && support) {
      const reasons = {BELOW_MEASURED_RUNTIME:"실측 근거의 최소 가동시간 대기",
        INSUFFICIENT_DURATION_SUPPORT:"가동시간 양쪽의 유사 회차 부족", INSUFFICIENT_HYBRID_EVIDENCE:"가동합산 예측 근거 부족"};
      const required = support.reason === "INSUFFICIENT_DURATION_SUPPORT" ? "/2" : "";
      const evidence = `짧은 쪽 ${support.shorter_cycles}${required}회 · 긴 쪽 ${support.longer_cycles}${required}회`;
      const status = reasons[support.reason] || (activeModel === "hybrid" ? "가동합산 적용" : "가동합산 평가 중");
      offDecision = [activeModel === "runtime" && numeric(initialMinutes) ? "가동시간 예약 유지" : null,
        status, evidence].filter(Boolean).join(" · ");
    }
    put("off-decision", offDecision);
    // Show the single planned stop and duration; related: runtime.py.
    const details = root.querySelector(".prediction-evidence dl");
    details.replaceChildren();
    const minutes = value => numeric(value) ? `${value.toFixed(1)}분` : "해당 없음";
    const shownReservation = heating ? activeReservation : reservation;
    details.parentElement.hidden = !shownReservation;
    for (const [label,value] of shownReservation ? [["예상 총 가동시간",minutes(shownReservation.planned_minutes)],["예정 종료",formatTimestamp(shownReservation.planned_off_at)]] : []) {
      const term=document.createElement("dt"),valueNode=document.createElement("dd");term.textContent=label;valueNode.textContent=value;details.append(term,valueNode);
    }
    this.syncPredictionHistory();
  }

  // Query only persisted heating rounds; reject late responses after room changes or disconnects.
  // Related: curve_api.py get_curve_cycles, curve_storage.py cycle evidence and accuracy totals.
  syncPredictionHistory() {
    const entry = this.registry.find(item=>item.unique_id===this.selectedEntry);
    const state = this.selectedState();
    const key = this.isConnected && this.registryStatus==="ready" && entry && state
      && !["unknown","unavailable"].includes(state.state) && this._hass?.connection?.connected!==false
      ? JSON.stringify([entry.entity_id,this.generation,state.attributes?.curve_learning_counts,state.attributes?.curve_rejected_counts,state.attributes?.last_peak_comparison?.completed_at]) : null;
    if(key!==this.predictionHistoryKey){
      this.predictionHistoryKey=key;
      this.predictionHistoryRequest++;
      this.predictionHistory=null;
      this.predictionHistoryStatus="idle";
    }
    this.drawPredictionHistory();
    if(key && ["dashboard","prediction"].includes(this.activeTab) && this.predictionHistoryStatus==="idle")this.loadPredictionHistory();
  }

  async loadPredictionHistory() {
    if(!this.predictionHistoryKey || !this.isConnected || this.predictionHistoryStatus==="loading")return;
    const key=this.predictionHistoryKey, request=++this.predictionHistoryRequest;
    const entry=this.registry.find(item=>item.unique_id===this.selectedEntry);
    this.predictionHistoryStatus="loading";
    this.drawPredictionHistory();
    try{
      const result=await this.callWebSocketWithTimeout({type:"adaptive_floor_heating/curve_cycles",entity_id:entry.entity_id,limit:5,heating_only:true});
      if(key!==this.predictionHistoryKey || request!==this.predictionHistoryRequest || !this.isConnected)return;
      this.predictionHistory=result?.status==="ready" && Array.isArray(result.cycles)?result:null;
      this.predictionHistoryStatus=this.predictionHistory?"ready":"unavailable";
    }catch{
      if(key!==this.predictionHistoryKey || request!==this.predictionHistoryRequest || !this.isConnected)return;
      this.predictionHistory=null;
      this.predictionHistoryStatus="error";
    }
    if(key===this.predictionHistoryKey && request===this.predictionHistoryRequest && this.isConnected)this.drawPredictionHistory();
  }

  // Compare original saved forecasts without recalculating with newer learning; related: runtime.py.
  drawPredictionHistory() {
    const root=this.shadowRoot.querySelector("#prediction");
    if(!root)return;
    const numeric=value=>typeof value==="number" && Number.isFinite(value);
    const unit=this._hass?.config?.unit_system?.temperature || "°C",factor=unit==="°F"?1.8:1;
    const temperature=value=>numeric(value)?`${(value*factor+(unit==="°F"?32:0)).toFixed(1)} ${unit}`:"기록 없음";
    const timestamp=value=>{const date=new Date(typeof value==="number"?value*1000:value);return value && Number.isFinite(date.getTime())?new Intl.DateTimeFormat("ko-KR",{timeZone:this._hass?.config?.time_zone||"Asia/Seoul",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false}).format(date):"기록 없음";};
    const status=this.predictionHistoryStatus;
    const accuracy=this.predictionHistory?.accuracy;
    // Reuse the selected room's saved OFF evidence; related: curve_storage.py.
    const latest = (this.predictionHistory?.cycles || []).reduce((previous, cycle) => {
      const offAt = Date.parse(cycle.off_at);
      return numeric(offAt) && (!previous || offAt > previous.offAt) ? {offAt, cycle} : previous;
    }, null)?.cycle;
    const noRecord = status === "loading" ? "기록 조회 중" : status === "ready" ? "기록 없음" : "정보 없음";
    const duration = numeric(latest?.heating_duration_minutes) && latest.heating_duration_minutes >= 0
      ? `${latest.heating_duration_minutes.toFixed(1)}분` : noRecord;
    const comparison = latest?.analysis?.prediction_comparison;
    const actual = latest?.peak_temperature ?? comparison?.actual_peak;
    const predicted = comparison?.predictions?.curve ?? latest?.analysis?.sunrise_prediction?.predicted_peak;
    const difference = numeric(actual) && numeric(predicted) ? actual - predicted : null;
    const dashboardValues = {
      accuracy: status === "ready" ? accuracy?.count > 0 && numeric(accuracy.mean_absolute_error)
        ? `${accuracy.count}회 · 평균 절대오차 ${(accuracy.mean_absolute_error * factor).toFixed(2)} ${unit}`
        : "비교 기록 없음" : noRecord,
      duration,
      peak: numeric(actual) ? temperature(actual) : noRecord,
      difference: numeric(difference) ? `${difference > 0 ? "+" : ""}${(difference * factor).toFixed(2)} ${unit}`
        : status === "ready" ? "비교 기록 없음" : noRecord,
      residual: numeric(latest?.residual_rise) ? `${(latest.residual_rise * factor).toFixed(2)} ${unit}` : noRecord,
    };
    for (const [key, value] of Object.entries(dashboardValues)) {
      this.shadowRoot.querySelector(`[data-dashboard-history="${key}"]`).textContent = value;
    }
    const previousRuntime = root.querySelector('[data-previous-run="true"] [data-prediction="live-runtime"]');
    if (previousRuntime) {
      previousRuntime.textContent = status === "loading" || numeric(latest?.heating_duration_minutes) ? duration : "기록 없음";
    }
    const retention = root.querySelector(".history-retention");
    retention.textContent = afhRetentionText(this.predictionHistory);
    retention.hidden = !retention.textContent;
    root.querySelector(".prediction-history-refresh").disabled=!this.predictionHistoryKey || status==="loading";
    root.querySelector(".prediction-comparison-status").textContent=({idle:"예측 분석을 열면 기록을 조회합니다.",loading:"자체 난방 기록을 읽는 중입니다…",unavailable:"자체 기록 저장소를 사용할 수 없습니다.",error:"기록을 조회하지 못했습니다. 새로고침으로 다시 시도해 주세요."})[status] || (!this.predictionHistory?.cycles.length?"저장된 난방 기록이 없습니다.":"회차를 펼치면 시각과 가동시간을 확인할 수 있습니다.");
    root.querySelector('[data-accuracy="count"]').textContent=status==="ready"?`${accuracy?.count||0}회`:"—";
    root.querySelector('[data-accuracy="mae"]').textContent=status!=="ready"?"—":numeric(accuracy?.mean_absolute_error)?`${(accuracy.mean_absolute_error*factor).toFixed(2)} ${unit}`:"비교 기록 없음";
    const accuracyList = root.querySelector(".prediction-accuracy dl");
    accuracyList.querySelectorAll("[data-model-accuracy]").forEach(node => node.remove());
    for (const [model, label] of Object.entries(AFH_OFF_MODEL_LABELS)) {
      const stats = this.predictionHistory?.accuracy_by_model?.[model];
      if (!numeric(stats?.mean_absolute_error)) continue;
      const term = document.createElement("dt"), amount = document.createElement("dd");
      term.dataset.modelAccuracy = amount.dataset.modelAccuracy = model;
      term.textContent = label;
      amount.textContent = `${(stats.mean_absolute_error * factor).toFixed(2)} ${unit} · ${stats.count}회`;
      accuracyList.append(term, amount);
    }
    const paired = this.predictionHistory?.hybrid_summary_accuracy;
    if(numeric(paired?.hybrid_paired?.mean_absolute_error) && numeric(paired?.hybrid_summary?.mean_absolute_error)){
      const term=document.createElement("dt"),amount=document.createElement("dd");
      term.dataset.modelAccuracy=amount.dataset.modelAccuracy="hybrid_summary";
      term.textContent="가동합산 동일 회차 비교";
      const error=model=>(paired[model].mean_absolute_error*factor).toFixed(2);
      amount.textContent=`기존 ${error("hybrid_paired")} · 요약 학습 ${error("hybrid_summary")} ${unit} · ${paired.hybrid_summary.count}회`;
      accuracyList.append(term,amount);
    }
    const rows=root.querySelector(".prediction-history-rows");
    const signature=JSON.stringify([this.predictionHistory,unit,this._hass?.config?.time_zone]);
    if(rows.historySignature===signature)return;
    rows.historySignature=signature;
    rows.replaceChildren();
    for(const cycle of (this.predictionHistory?.cycles||[]).slice(0,5)){
      const saved=cycle.analysis?.prediction_comparison;
      const latest=this.selectedState()?.attributes?.last_peak_comparison;
      const off=Date.parse(cycle.off_at)/1000;
      const comparison=saved || (numeric(off) && numeric(latest?.off_at) && Math.abs(off-latest.off_at)<=30?latest:null);
      const predicted=comparison?.predictions?.curve;
      const actual=comparison?.actual_peak ?? cycle.peak_temperature;
      const difference=numeric(predicted)&&numeric(actual)?predicted-actual:null;
      const errorText=numeric(difference)?`${difference>0?"+":""}${(difference*factor).toFixed(2)} ${unit}`:"비교 불가";
      const details=document.createElement("details"),heading=document.createElement("summary"),list=document.createElement("dl");
      heading.textContent=`${timestamp(cycle.off_at||cycle.ended_at)} · 예상 ${temperature(predicted)} → 실제 ${temperature(actual)} · 오차 ${errorText}`;
      if (AFH_OFF_MODEL_LABELS[comparison?.off_model]) {
        const term = document.createElement("dt"), amount = document.createElement("dd");
        term.textContent = "예측 모델";
        amount.textContent = AFH_OFF_MODEL_LABELS[comparison.off_model]+(comparison.off_learning_source==="long_term"?" · 장기 학습":"");
        list.append(term, amount);
      }
      if(numeric(comparison?.hybrid_summary_peak)){
        const term=document.createElement("dt"),amount=document.createElement("dd");
        term.textContent="가동합산 요약 학습 예상 최고점";
        amount.textContent=temperature(comparison.hybrid_summary_peak);
        list.append(term,amount);
      }
      for(const [label,value] of [["난방 시작",timestamp(cycle.started_at)],["난방 정지",timestamp(cycle.off_at)],["실제 가동시간",numeric(cycle.heating_duration_minutes)?`${cycle.heating_duration_minutes.toFixed(1)}분`:"기록 없음"],["최고점 시각",timestamp(cycle.peak_at)],["관측 결과",numeric(actual)?"최고온도 기록 있음":"최고온도 기록 없음"],["예측 기록",numeric(predicted)?"당시 저장값":"당시 예측값 기록 없음"],["학습 반영",cycle.accepted?"반영":"제외"]]){
        const term=document.createElement("dt"),amount=document.createElement("dd");term.textContent=label;amount.textContent=value;list.append(term,amount);
      }
      details.append(heading,list);rows.append(details);
    }
  }

  // Completed comparisons own their predictions/errors; confidence needs matching OFF metadata.
  // Related: runtime.py last_peak_comparison, last_off_prediction and storage.py snapshots.
  renderCompletedCycle(state, unit) {
    const root = this.shadowRoot.querySelector(".completed-cycle");
    if (!root) return;
    const record = state?.attributes?.last_peak_comparison;
    const numeric = value => typeof value === "number" && Number.isFinite(value);
    const timestamp = value => numeric(value) && value > 0 && value * 1000 <= 8640000000000000;
    const valid = record && typeof record === "object" && !Array.isArray(record) && numeric(record.actual_peak);
    root.querySelector(".cycle-result").hidden = !valid;
    const status = root.querySelector(".cycle-status");
    status.textContent = !valid ? "완료된 사이클 기록이 없습니다." : ["unavailable","unknown"].includes(state.state) ? "현재 항목은 사용할 수 없습니다. 아래는 저장된 과거 완료 결과입니다." : "";
    status.hidden = !status.textContent;
    if (!valid) return;
    // Nested runtime diagnostics remain Celsius even when HA displays Climate values in Fahrenheit.
    const fahrenheit = unit === "°F";
    const temperature = value => numeric(value) ? `${(fahrenheit ? value * 9 / 5 + 32 : value).toFixed(1)} ${unit}` : "—";
    const errorText = value => {
      if (!numeric(value)) return "—";
      const converted = fahrenheit ? value * 9 / 5 : value;
      const rounded = Number(converted.toFixed(1));
      return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)} ${unit}`;
    };
    root.querySelector(".cycle-actual").textContent = temperature(record.actual_peak);
    const formatTime = value => timestamp(value) ? new Intl.DateTimeFormat("ko-KR",{timeZone:this._hass?.config?.time_zone || "Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(value*1000)) : "기록 없음";
    for (const field of ["off_at","peak_at","completed_at"]) root.querySelector(`[data-cycle-time="${field}"]`).textContent = formatTime(record[field]);
    const off = state.attributes.last_off_prediction;
    for (const model of ["curve"]) {
      const prediction = record.predictions?.[model];
      const confidence = numeric(prediction) ? record.confidences?.[model] : null;
      root.querySelector(`[data-cycle="${model}-prediction"]`).textContent = temperature(prediction);
      root.querySelector(`[data-cycle="${model}-error"]`).textContent = numeric(prediction) ? errorText(record.errors?.[model]) : "—";
      root.querySelector(`[data-cycle="${model}-confidence"]`).textContent = numeric(confidence) && confidence >= 0 && confidence <= 1 ? `${Math.round(confidence*100)}% (${record.comparison_counts?.[model] ?? 0}회)` : "평가 데이터 부족";
    }
    root.querySelector(".cycle-note").textContent = `검증 점수는 해당 예측 전에 완료된 Peak 비교의 절대 오차와 표본 수로 계산합니다. 확률값이 아닌 참고용 점수입니다. 오차 = 예측 − 실제 · ${off ? "새 예측의 점수는 예측 분석에 표시됩니다." : "예측 비교 데이터가 없습니다."}`;
  }

  // Read full Climate attribute history: compressed lu/a/s or ordinary HA states.
  // Related: climate.py heater_confirmed_on and HA history/history_during_period.
  startGraphLifecycle() {
    clearInterval(this.historyTimer);
    this.historyTimer = setInterval(() => {
      if (document.visibilityState !== "hidden" && ["dashboard", "prediction"].includes(this.activeTab)
          && this.historyKey && this.historyStatus !== "loading") this.loadHistory();
      this.refreshVisibleLearning();
      if (document.visibilityState !== "hidden" && ["dashboard","prediction"].includes(this.activeTab)) this.loadPredictionHistory();
      if (document.visibilityState !== "hidden" && this.activeTab === "dashboard" && this.sensorKey) this.loadSensorHistory();
    }, 60000);
    this.historyObserver?.disconnect();
    this.historyObserver = new ResizeObserver(() => {this.positionCycleDetail();this.drawHistory();this.drawLearning();this.drawCycleBuckets();this.drawSensorHistory();});
    this.shadowRoot.querySelectorAll(".history-chart,.learning-chart,.sensor-chart").forEach(chart => this.historyObserver.observe(chart));
  }

  refreshVisibleLearning() {
    if (document.visibilityState === "hidden" || !this.learningKey) return;
    if (["dashboard", "learning"].includes(this.activeTab) && this.learningStatus !== "loading") this.loadLearning();
    if (this.activeTab === "learning" && this.cyclesStatus !== "loading") this.loadCycles();
  }

  // Query persisted in-memory buckets instead of adding high-volume sensor attributes.
  // Related: curve_api.py read permission checks and curve_memory.py five-minute deltas.
  syncLearning() {
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    const state = this.selectedState();
    const valid = this.isConnected && this.registryStatus === "ready" && entry && state && this._hass?.connection?.connected !== false;
    const key = valid ? JSON.stringify([entry.unique_id,entry.entity_id,this.generation,this._hass?.config?.unit_system?.temperature,state.attributes?.curve_learning_counts,state.attributes?.curve_rejected_counts]) : null;
    if (key === this.learningKey) return;
    this.learningKey = key;
    this.learningRequest += 1;
    this.learningData = null;
    this.learningStatus = "idle";
    this.cyclesRequest += 1;this.cyclesData=null;this.cyclesStatus="idle";this.selectedCycle=null;
    this.drawLearning();
    this.drawCycleAnalysis();
    if (key) {this.loadLearning();if(this.activeTab==="learning")this.loadCycles();}
  }

  // Only target the button belonging to the selected config entry; related: button.py and entity_naming.py.
  learningResetTarget() {
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    const climate = this.selectedState();
    if (!this.isConnected || this.registryStatus !== "ready" || this._hass?.connection?.connected === false
        || !entry?.config_entry_id || !climate || ["unknown", "unavailable"].includes(climate.state)
        || climate.attributes?.heater_confirmed_on !== false || climate.attributes?.heater_command_pending !== null) return null;
    const matches = (this.learningResetRegistry || []).filter(item => item.config_entry_id === entry.config_entry_id
      && item.unique_id === `${entry.config_entry_id}_learning_reset`);
    if (matches.length !== 1) return null;
    const target = matches[0].entity_id;
    const state = this._hass.states?.[target];
    // HA buttons may have no press timestamp yet, so an unknown button state is normal.
    return state && state.state !== "unavailable" ? target : null;
  }

  renderLearningReset() {
    const button = this.shadowRoot.querySelector(".learning-reset");
    if (!button) return;
    const target = this.learningResetTarget();
    const dialog = this.shadowRoot.querySelector(".learning-reset-dialog");
    if (dialog.open && (!target || this.learningResetConfirmation?.target !== target
        || this.learningResetConfirmation?.entry !== this.selectedEntry)) dialog.close("cancel");
    button.disabled = !target || Boolean(this.learningResetBusy);
    button.title = target ? "" : "히터 OFF가 확인되고 스위치 명령이 끝나면 사용할 수 있습니다.";
    const result = this.learningResetResult;
    this.shadowRoot.querySelector(".learning-reset-status").textContent = this.learningResetBusy?.entry === this.selectedEntry
      ? "학습을 초기화하는 중입니다…" : result?.entry === this.selectedEntry ? result.message : "";
  }

  confirmLearningReset() {
    const target = this.learningResetTarget();
    const dialog = this.shadowRoot.querySelector(".learning-reset-dialog");
    if (!target || this.learningResetBusy || dialog.open) return;
    this.learningResetConfirmation = {target, entry:this.selectedEntry, generation:this.generation};
    dialog.querySelector(".learning-reset-room").textContent = this.selectedState().attributes?.friendly_name || "선택한 기기";
    dialog.returnValue = "";
    dialog.showModal();
  }

  async resetLearning(request) {
    const sameContext = () => this.isConnected && request.generation === this.generation && request.entry === this.selectedEntry;
    if (this.learningResetBusy || !sameContext() || this.learningResetTarget() !== request.target) return;
    this.learningResetBusy = request;
    this.learningResetResult = null;
    this.renderLearningReset();
    try {
      await this._hass.callService("button", "press", {entity_id:request.target});
      if (!sameContext()) return;
      this.learningResetResult = {entry:request.entry, message:"학습 데이터를 초기화했습니다."};
      this.learningKey = null;
      this.syncLearning();
      this.predictionHistoryKey = null;
      this.syncPredictionHistory();
    } catch {
      if (sameContext()) this.learningResetResult = {entry:request.entry, message:"학습을 초기화하지 못했습니다. 히터 상태와 권한을 확인해 주세요."};
    } finally {
      this.learningResetBusy = null;
      this.renderLearningReset();
    }
  }

  async loadLearning() {
    if (!this.learningKey || !this.isConnected) return;
    const key = this.learningKey, request = ++this.learningRequest;
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    this.learningStatus = "loading";
    this.drawLearning();
    let timeout;
    try {
      const result = await Promise.race([
        this._hass.callWS({type:"adaptive_floor_heating/curve_memory",entity_id:entry.entity_id}),
        new Promise((resolve,reject) => {timeout=setTimeout(()=>reject(new Error("timeout")),15000);}),
      ]);
      if (key!==this.learningKey || request!==this.learningRequest || !this.isConnected) return;
      this.learningData = result?.status === "ready" ? result : null;
      this.learningStatus = result?.status === "ready" ? "ready" : "unavailable";
    } catch {
      if (key!==this.learningKey || request!==this.learningRequest || !this.isConnected) return;
      this.learningData = null;
      this.learningStatus = "error";
    } finally {
      clearTimeout(timeout);
      if (key===this.learningKey && request===this.learningRequest && this.isConnected) this.drawLearning();
    }
  }

  drawLearning() {
    this.drawCycleAnalysis(true);
    const curve = this.learningData?.curves?.[this.learningKind];
    const numeric = value => typeof value === "number" && Number.isFinite(value);
    const unit = this._hass?.config?.unit_system?.temperature || "°C";
    const factor = unit === "°F" ? 1.8 : 1;
    const points = layer => Array.isArray(curve?.[layer]) ? curve[layer].filter(point=>Number.isInteger(point.index)&&point.index>=0&&numeric(point.delta)).map(point=>({...point,minutes:(point.index+1)*5,delta:point.delta*factor})).sort((a,b)=>a.index-b.index) : [];
    const layers = {current:points("current"),long_term:points("long_term")};
    const values = [...layers.current,...layers.long_term].map(point=>point.delta);
    const notices = {idle:"표시할 항목을 선택해 주세요.",loading:"학습 커브를 불러오는 중입니다.",unavailable:"학습 저장소를 사용할 수 없습니다.",error:"학습 커브를 조회할 수 없습니다. 통합 버전과 조회 권한을 확인해 주세요."};
    const confidence = value=>numeric(value)&&value>=0&&value<=1?`${Math.round(value*100)}%`:"—";
    this.shadowRoot.querySelectorAll(".learning-chart").forEach(chart=>{
      const box = chart.parentElement;
      box.querySelector(".learning-kind").value=this.learningKind;
      const refresh=box.querySelector(".learning-refresh");if(refresh)refresh.disabled=!this.learningKey||this.learningStatus==="loading";
      const notice=box.querySelector(".learning-notice");
      notice.textContent=notices[this.learningStatus] || (!values.length?"이 종류의 학습된 5분 구간이 없습니다.":"");notice.hidden=!notice.textContent;
      const evidence=box.querySelector(".analysis-model-evidence");
      if(evidence){const signature=JSON.stringify([this.learningKind,curve?.promotion]);if(evidence.dataset.signature!==signature){evidence.dataset.signature=signature;evidence.replaceChildren();this.appendPromotionEvidence(evidence,curve?.promotion);if(!curve?.promotion)evidence.textContent="현재 모델의 장기 학습 근거가 없습니다.";}}
      box.querySelector("[data-learning=current-confidence]").textContent=confidence(curve?.current_confidence);
      box.querySelector("[data-learning=long-confidence]").textContent=confidence(curve?.long_term_confidence);
      // Keep existing plots during refresh and skip unchanged geometry/data.
      // Related: loadLearning, startGraphLifecycle and frontend browser tests.
      if(this.learningStatus==="loading" && chart.firstChild)return;
      const signature=JSON.stringify([this.learningKey,this.learningKind,this.learningStatus,curve,unit,chart.clientWidth]);
      if(chart.plotSignature===signature)return;
      chart.plotSignature=signature;
      // Compare outdoor groups at the same elapsed time; related: curve_api.py.
      const previousOutdoor=box.querySelector(".outdoor-cooling");
      previousOutdoor?.remove();
      if(this.learningKind==="COOLING" && curve?.outdoor?.length){
        const details=document.createElement("details");
        details.className="outdoor-cooling";
        details.open=previousOutdoor?.open ?? false;
        const heading=document.createElement("summary");
        heading.textContent="외기별 냉각 비교";
        details.append(heading);
        const table=document.createElement("table");
        const header=table.createTHead().insertRow();
        for(const label of ["최고점 이후","10°C 초과","0~10°C","-5°C 이상 0°C 미만","-5°C 미만"]){
          const cell=document.createElement("th");
          cell.scope="col";
          cell.textContent=label;
          header.append(cell);
        }
        const data=new Map(curve.outdoor.map(point=>[`${point.index}:${point.group}`,point]));
        const body=table.createTBody();
        for(const index of [...new Set(curve.outdoor.map(point=>point.index))].sort((a,b)=>a-b)){
          const row=body.insertRow();
          row.insertCell().textContent=`${index*5}–${(index+1)*5}분`;
          for(const group of ["WARM","NORMAL","COLD","VERY_COLD"]){
            const point=data.get(`${index}:${group}`);
            const layer={blended:"장기+최근",long_term:"장기",current:"최근",legacy:"기존 평균"}[point?.layer];
            const samples = point?.layer === "blended" && Number.isInteger(point.current_samples) && Number.isInteger(point.long_term_samples)
              ? `최근 ${point.current_samples}회 · 장기 ${point.long_term_samples}회` : `${point?.samples}회`;
            const collecting = point?.layer === "legacy" && point.samples < 3 ? " · 표본 수집 중" : "";
            row.insertCell().textContent=point ? `${(point.delta*factor).toFixed(2)} ${unit} (${samples})${layer ? ` · ${layer}` : ""}${collecting}` : "—";
          }
        }
        const note = document.createElement("p");
        note.textContent = "예측 ON은 반응 지연 전체를 덮는 외기별 학습을 우선 사용합니다. 해당 구간의 근거가 부족하면 공통 냉각을 확인합니다.";
        details.append(note, table);
        box.append(details);
      }
      const detail=box.querySelector(".learning-detail");detail.textContent="5분 구간별 온도 변화량 · 누락 구간은 연결하지 않습니다.";
      chart.replaceChildren();
      if(this.learningStatus!=="ready"||!values.length||chart.clientWidth<100)return;
      const width=chart.clientWidth,height=260,left=57,right=width-12,top=30,bottom=205;
      const low=Math.min(0,values.reduce((a,b)=>Math.min(a,b),Infinity));
      const high=Math.max(0,values.reduce((a,b)=>Math.max(a,b),-Infinity));
      const padding=Math.max((high-low)*.15,.03*factor),min=low-padding,max=high+padding;
      const end=Math.max(10,...[...layers.current,...layers.long_term].map(point=>point.minutes));
      const x=value=>left+value/end*(right-left),y=value=>bottom-(value-min)/(max-min)*(bottom-top);
      const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg");svg.setAttribute("viewBox",`0 0 ${width} ${height}`);svg.setAttribute("role","img");svg.setAttribute("aria-label",`${this.learningKind} Current와 Long-term 5분 구간 온도 변화 (${unit})`);
      const add=(tag,attrs,text)=>{const node=document.createElementNS(ns,tag);Object.entries(attrs).forEach(([name,value])=>node.setAttribute(name,value));if(text!==undefined)node.textContent=text;svg.append(node);return node;};
      add("text",{x:left,y:17},`5분 온도 변화 (${unit})`);
      for(let i=0;i<4;i++){const value=min+(max-min)*i/3;add("path",{class:"grid",d:`M${left} ${y(value)}H${right}`});add("text",{x:left-6,y:y(value)+4,"text-anchor":"end"},value.toFixed(2));}
      const ticks=width<400?3:5;
      for(let i=0;i<ticks;i++){const minute=end*i/(ticks-1);add("text",{x:x(minute),y:227,"text-anchor":i===0?"start":i===ticks-1?"end":"middle"},Math.round(minute));}
      add("text",{x:(left+right)/2,y:251,"text-anchor":"middle"},this.learningKind==="COOLING"?"최고점부터 경과시간 (분)":"난방 ON부터 경과시간 (분)");
      for(const [layer,rows] of Object.entries(layers)){
        let d="",previous=-2;
        rows.forEach(point=>{d+=`${point.index===previous+1?"L":"M"}${x(point.minutes)} ${y(point.delta)}`;previous=point.index;});
        add("path",{class:layer,d,"data-learning-series":layer});
        rows.forEach(point=>{
          add("circle",{cx:x(point.minutes),cy:y(point.delta),r:3,fill:layer==="current"?"var(--primary-color, #03a9f4)":"var(--primary-text-color, #253549)","data-learning-point":`${layer}:${point.index}`});
        });
      }
      const show=event=>{
        const rect=svg.getBoundingClientRect(),minute=Math.max(0,Math.min(end,((event.clientX-rect.left)*width/rect.width-left)/(right-left)*end));
        const indices=[...new Set([...layers.current,...layers.long_term].map(point=>point.index))];
        const index=indices.reduce((nearest,item)=>Math.abs((item+1)*5-minute)<Math.abs((nearest+1)*5-minute)?item:nearest,indices[0]);
        const info=Object.entries(layers).map(([layer,rows])=>{const point=rows.find(item=>item.index===index);return `${layer==="current"?"최근 학습":"장기 학습"} ${point?`${point.delta.toFixed(3)} ${unit} · 표본 ${point.samples} · 장기 반영 ${point.promotions}`:"기록 없음"}`;});
        detail.textContent=`${index*5}–${(index+1)*5}분 · ${info.join(" / ")}`;
      };
      svg.addEventListener("pointermove",show);svg.addEventListener("pointerdown",show);chart.append(svg);
    });
  }

  // Inspect stored evidence without dispatching heater services; related: curve_api.py, curve_storage.py.
  async loadCycles() {
    if(!this.learningKey || !this.isConnected || this.activeTab!=="learning")return;
    const key=this.learningKey,request=++this.cyclesRequest;
    const entry=this.registry.find(item=>item.unique_id===this.selectedEntry);
    const query={type:"adaptive_floor_heating/curve_cycles",entity_id:entry.entity_id,limit:this.cyclesLimit};
    if(this.cyclesKind)query.curve_type=this.cyclesKind;
    if(this.cyclesAccepted!=="")query.accepted=this.cyclesAccepted==="true";
    this.cyclesStatus="loading";this.cyclesData=null;this.drawCycleAnalysis();let timeout;
    try{
      const result=await Promise.race([this._hass.callWS(query),new Promise((resolve,reject)=>{timeout=setTimeout(()=>reject(Error("timeout")),15000);})]);
      if(key!==this.learningKey || request!==this.cyclesRequest || !this.isConnected)return;
      this.cyclesStatus=result?.status==="ready"&&Array.isArray(result.cycles)?"ready":"unavailable";
      this.cyclesData=this.cyclesStatus==="ready"?result:null;
    }catch{
      if(key!==this.learningKey || request!==this.cyclesRequest || !this.isConnected)return;
      this.cyclesStatus="error";this.cyclesData=null;
    }finally{
      clearTimeout(timeout);
      if(key===this.learningKey && request===this.cyclesRequest && this.isConnected)this.drawCycleAnalysis();
    }
  }

  // Remove retired Cold Heating metadata from exported live and Recorder snapshots.
  stripRetiredColdData(value) {
    const retiredKeys=new Set(["cold_return_pending","away_since","away_return_pending","COLD_HEATING","COLD_START"]);
    if(Array.isArray(value))return value.map(item=>this.stripRetiredColdData(item));
    if(!value||typeof value!=="object")return value;
    return Object.fromEntries(Object.entries(value)
      .filter(([key])=>!retiredKeys.has(key))
      .map(([key,item])=>[key,this.stripRetiredColdData(item)]));
  }

  // Keep cycle evidence useful without duplicating the complete learned curve before and after each cycle.
  compactLearningCycles(cycles) {
    return cycles.map(cycle => {
      const compact=this.stripRetiredColdData(cycle);
      const learning=compact?.analysis?.learning;
      if (!learning) return compact;
      const stage=value => value ? {diagnostics:value.diagnostics ?? null} : null;
      compact.analysis={...compact.analysis,learning:{...learning,before:stage(learning.before),after:stage(learning.after)}};
      return compact;
    });
  }

  // Retain control-relevant Recorder history, not repeated full climate attributes per temperature report.
  compactPredictionHistory(history, climateEntityId) {
    const forecast=value => {
      if (!value || typeof value!=="object") return value ?? null;
      const keys=["model","off_model","off_learning_source","predicted_peak","peak_minutes","required_heating_minutes","elapsed_heating_minutes","rise_start_delay_minutes","outdoor_bucket","outdoor_conditioned","confidence","comparison_count","sample_coverage","model_confidence","runtime_curve_range","runtime_extrapolated","runtime_control_minimum","shortfall_minimum","accepted_cycles","generated_at","temperature","peak_forecast"];
      return Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]));
    };
    const lastForecast=value => {
      if (!value || typeof value!=="object") return value ?? null;
      const keys=["off_at","off_model","off_learning_source","outdoor_conditioned","decision_target","advance_minutes","predictions","confidences","comparison_counts","selected_model","runtime_sample_count","runtime_curve_range","runtime_extrapolated","peak_forecast","decision_forecast","hybrid_summary_peak"];
      return Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]));
    };
    return Object.fromEntries(Object.entries(history).map(([entityId,rows]) => {
      if (entityId!==climateEntityId) return [entityId,this.stripRetiredColdData(rows)];
      let previous={};
      const compact=rows.map(row => {
        const attributes=row?.a && typeof row.a==="object" ? row.a : {};
        const selected={};
        for (const key of ["current_temperature","temperature","hvac_action","control_state","heater_confirmed_on","heater_command_pending","prediction_on","off_model","active_off_model","heating_prediction_info","runtime_off_plan","hybrid_control_support","curve_fallback_reason","curve_phase","curve_last_quality_reason"]) {
          if (attributes[key]!==undefined) selected[key]=attributes[key];
        }
        if (attributes.off_prediction!==undefined) selected.off_prediction=forecast(attributes.off_prediction);
        if (attributes.last_off_prediction!==undefined) selected.last_off_prediction=lastForecast(attributes.last_off_prediction);
        if (attributes.last_peak_comparison!==undefined) selected.last_peak_comparison=this.stripRetiredColdData(attributes.last_peak_comparison);
        // Use delta attributes: unchanged values are inherited from the preceding row.
        const delta=Object.fromEntries(Object.entries(selected).filter(([key,value]) => JSON.stringify(value)!==JSON.stringify(previous[key])));
        previous={...previous,...selected};
        const result={s:row.s,lu:row.lu};
        if (row.lc!==undefined) result.lc=row.lc;
        if (Object.keys(delta).length) result.a=delta;
        return result;
      });
      return [entityId,compact];
    }));
  }

  // Download authenticated learning snapshots in stable pages; related: curve_api.py, curve_storage.py.
  async downloadLearningData() {
    const status = this.shadowRoot.querySelector(".learning-download-status");
    const button = this.shadowRoot.querySelector(".learning-download");
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    if (this.learningExportBusy || !this.learningKey || !entry || !this.isConnected || this.registryStatus !== "ready") return;
    const selected = this.selectedEntry, generation = this.generation;
    const unchanged = () => this.isConnected && this.generation === generation && this.selectedEntry === selected;
    this.learningExportBusy = true;
    button.disabled = true;
    status.textContent = "학습 커브와 전체 사이클을 읽는 중입니다…";
    try {
      const curves = await this.callWebSocketWithTimeout({type:"adaptive_floor_heating/curve_memory",entity_id:entry.entity_id});
      if (!unchanged()) throw new Error("selection_changed");
      if (curves?.status !== "ready") throw new Error("unavailable");
      const query = {type:"adaptive_floor_heating/curve_cycles",entity_id:entry.entity_id,limit:100,offset:0};
      let page = await this.callWebSocketWithTimeout(query);
      if (!unchanged()) throw new Error("selection_changed");
      if (page?.status !== "ready" || !Array.isArray(page.cycles) || !Number.isInteger(page.total)
          || !Number.isInteger(page.snapshot) || page.total < 0 || page.snapshot < 0) throw new Error("invalid_response");
      const total = page.total, snapshot = page.snapshot, cycles = [...page.cycles];
      while (cycles.length < total) {
        query.offset = cycles.length;
        query.snapshot = snapshot;
        status.textContent = `학습 사이클을 읽는 중입니다… ${Math.min(cycles.length,total)} / ${total}`;
        page = await this.callWebSocketWithTimeout(query);
        if (!unchanged()) throw new Error("selection_changed");
        if (page?.status !== "ready" || page.snapshot !== snapshot || page.total !== total || !Array.isArray(page.cycles) || !page.cycles.length) throw new Error("incomplete_export");
        cycles.push(...page.cycles);
      }
      if (cycles.length !== total) throw new Error("incomplete_export");
      const exportedAt = new Date().toISOString();
      const climateState = this._hass?.states?.[entry.entity_id];
      const data = {
        schema: "adaptive_floor_heating.learning_export.v1",
        exported_at: exportedAt,
        notes:["시각은 UTC이며 온도와 5분 변화량은 섭씨 기준입니다.","사이클 metadata는 전체 기간을 포함합니다. 원본 버킷은 보존 기간이 지나면 비어 있고 raw_status로 만료 여부를 표시합니다."],
        climate: {entity_id:entry.entity_id, unique_id:entry.unique_id, state:climateState?.state ?? null, attributes:this.stripRetiredColdData(climateState?.attributes ?? null)},
        curves:this.stripRetiredColdData(curves),
        cycles: {total, included:cycles.length, snapshot_rowid:snapshot, raw_retention_days:page.raw_retention_days, cycle_retention_days:page.cycle_retention_days, rows:this.compactLearningCycles(cycles)},
      };
      this.downloadJsonFile(data,`adaptive-heating-learning-${this.exportSlug(entry.entity_id)}-${exportedAt.replace(/[:.]/g,"-")}.json`);
      status.textContent = `학습 데이터 ${cycles.length}건을 JSON으로 저장했습니다.`;
    } catch (error) {
      status.textContent = error?.message === "selection_changed" ? "방 선택이 바뀌어 다운로드를 취소했습니다." : "학습 데이터를 완전히 읽지 못해 파일을 만들지 않았습니다. 조회 권한과 통합 상태를 확인해 주세요.";
    } finally {
      this.learningExportBusy = false;
      button.disabled = false;
    }
  }

  // Export one entry's live diagnostics and bounded Recorder history; related: sensor.py, climate.py.
  async downloadPredictionData() {
    const status = this.shadowRoot.querySelector(".prediction-download-status");
    const button = this.shadowRoot.querySelector(".prediction-download");
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    if (this.predictionExportBusy || !entry || !this.isConnected || this.registryStatus !== "ready") return;
    const selected = this.selectedEntry, generation = this.generation, configEntryId = entry.config_entry_id;
    const unchanged = () => this.isConnected && this.generation === generation && this.selectedEntry === selected;
    this.predictionExportBusy = true;
    button.disabled = true;
    status.textContent = "최근 24시간의 예측 진단 이력을 읽는 중입니다…";
    try {
      const currentStates = this._hass?.states || {};
      const climateState = currentStates[entry.entity_id] || null;
      const allSensors = (this.allSensorRegistry || []).filter(sensor => sensor.config_entry_id === configEntryId);
      const activeSensors = (this.sensorRegistry || []).filter(sensor => sensor.config_entry_id === configEntryId);
      const entityIds = [entry.entity_id,...activeSensors.map(sensor => sensor.entity_id)];
      const end = Date.now(), start = end - 24 * 60 * 60 * 1000;
      const recorder = await this.callWebSocketWithTimeout({
        type:"history/history_during_period", entity_ids:entityIds,
        start_time:new Date(start).toISOString(), end_time:new Date(end).toISOString(),
        include_start_time_state:true, significant_changes_only:false, minimal_response:false, no_attributes:false,
      });
      if (!unchanged()) throw new Error("selection_changed");
      const sensorSnapshot = allSensors.map(sensor => {
        const current = currentStates[sensor.entity_id];
        return {entity_id:sensor.entity_id,unique_id:sensor.unique_id,disabled_by:sensor.disabled_by ?? null,
          hidden_by:sensor.hidden_by ?? null,state:current?.state ?? null,attributes:this.stripRetiredColdData(current?.attributes ?? null)};
      });
      const history = Object.fromEntries(entityIds.map(entityId => [entityId,
        Array.isArray(recorder?.[entityId]) ? recorder[entityId] : []]));
      const exportedAt = new Date().toISOString();
      const data = {
        schema:"adaptive_floor_heating.prediction_diagnostics.v1",
        exported_at:exportedAt,
        notes:["기간의 시작과 끝은 UTC입니다. Recorder 레코드의 단위는 각 상태 속성에 포함됩니다.","climate 이력은 제어·예측 분석용 속성만 남긴 경량 delta 형식입니다. 각 행의 a는 이전 행에서 바뀐 속성만 포함합니다.","등록된 진단 센서의 현재 상태에는 비활성·숨김 상태와 unknown/unavailable 값도 포함됩니다."],
        snapshot_at:new Date(end).toISOString(),
        period:{start:new Date(start).toISOString(),end:new Date(end).toISOString(),hours:24},
        climate:{entity_id:entry.entity_id,unique_id:entry.unique_id,state:climateState?.state ?? null,attributes:this.stripRetiredColdData(climateState?.attributes ?? null)},
        diagnostic_sensors:sensorSnapshot,
        recorder_history:{entity_ids:entityIds,records:this.compactPredictionHistory(history,entry.entity_id)},
      };
      this.downloadJsonFile(data,`adaptive-heating-prediction-${this.exportSlug(entry.entity_id)}-${exportedAt.replace(/[:.]/g,"-")}.json`);
      const points = Object.values(history).reduce((sum,rows)=>sum+rows.length,0);
      status.textContent = `진단 센서 ${sensorSnapshot.length}개와 Recorder 기록 ${points}건을 JSON으로 저장했습니다.`;
    } catch (error) {
      status.textContent = error?.message === "selection_changed" ? "방 선택이 바뀌어 다운로드를 취소했습니다." : "예측 진단 데이터를 읽지 못해 파일을 만들지 않았습니다. Recorder 설정과 조회 권한을 확인해 주세요.";
    } finally {
      this.predictionExportBusy = false;
      button.disabled = false;
    }
  }

  async callWebSocketWithTimeout(query) {
    let timeout;
    try {
      return await Promise.race([
        this._hass.callWS(query),
        new Promise((resolve,reject)=>{timeout=setTimeout(()=>reject(new Error("timeout")),15000);}),
      ]);
    } finally { clearTimeout(timeout); }
  }

  downloadJsonFile(data, filename) {
    const blob = new Blob([JSON.stringify(data)],{type:"application/json;charset=utf-8"});
    const url = URL.createObjectURL(blob), anchor = document.createElement("a");
    anchor.href = url; anchor.download = filename; anchor.style.display = "none";
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }

  exportSlug(value) { return String(value || "climate").replace(/[^a-zA-Z0-9_-]+/g,"-").replace(/^-|-$/g,"") || "climate"; }

  cycleReason(code) {
    return ({ACCEPTED:"품질 조건을 통과해 학습에 반영했습니다.",INCOMPLETE_PEAK:"실제 최고점을 확정하지 못했습니다.",
      SENSOR_UNAVAILABLE:"관측 중 실내 온도 센서를 사용할 수 없었습니다.",HEATER_UNAVAILABLE:"관측 중 히터 상태를 확인할 수 없었습니다.",
      MANUAL_TARGET_CHANGE:"관측 중 사용자가 목표온도를 변경했습니다.",MANUAL_MODE_CHANGE:"관측 중 사용자가 운전 모드를 변경했습니다.",
      MANUAL_PRESET_CHANGE:"관측 중 재실·외출 프리셋이 변경되었습니다.",EXTERNAL_OVERRIDE:"외부 히터 조작으로 관측이 무효화되었습니다.",LATE_HEATER_ON:"켜기 명령이 제한 시간 뒤에 늦게 반영되어 바로 껐으므로 학습에서 제외합니다.",ROOM_SET_CHANGED:"관측 중 측정 방 구성이 바뀌어 학습에서 제외합니다.",
      RELOAD_OR_SHUTDOWN:"통합 재로드 또는 종료로 관측이 중단되었습니다.",HA_SHUTDOWN:"Home Assistant 종료로 관측이 중단되었습니다.",
      OBSERVATION_OVERFLOW:"온도 관측 기록의 최대 개수를 초과했습니다.",AWAY_CYCLE:"외출 프리셋의 사이클은 학습에서 제외합니다.",
      INSUFFICIENT_BUCKETS:"유효한 5분 버킷이 2개 미만입니다.",INVALID_RESIDUAL_RISE:"잔열 상승량이 허용 범위를 벗어나거나 측정되지 않았습니다.",
      INVALID_PEAK_DELAY:"OFF부터 최고점까지 시간이 허용 범위를 벗어나거나 측정되지 않았습니다.",
      IMPLAUSIBLE_FIVE_MINUTE_DELTA:"5분 온도 변화량에 비정상 값이 있습니다.",CURVE_DEVIATION:"충분한 증거가 있는 기존 커브와 편차가 큽니다.",
      PEAK_CONFIRMED:"실제 온도 보고로 최고점 확정 조건을 충족했습니다.",PEAK_TIMEOUT:"OFF 후 관측 제한 시간 내 최고점 관측이 완료되지 않았습니다.",
      PEAK_PLATEAU:"관측 제한 시간까지 하락 확정은 없었지만 최고점 이후 60분 넘게 다시 오르지 않아 관측 최고점을 채택했습니다.",
      NEXT_ON_BEFORE_PEAK:"최고점 확정 전에 다음 난방이 시작되었습니다.",NEXT_ON:"다음 난방이 시작되어 냉각 관측을 종료했습니다.",
      THREE_HOUR_TIMEOUT:"최고점 이후 180분 냉각 관측을 종료했습니다.",SUSTAINED_WARMING:"지속적인 재상승으로 냉각 관측을 종료했습니다.",
      SUNRISE_SAVING:"일출 절약 운전은 기록에만 남기고 공통 학습에서 제외합니다.",
      SUNRISE_COOLING_TARGET:"일출 절약 회차의 설정온도보다 0.5°C 낮아져 냉각 기록을 종료했습니다.",
      REPEATED_RISE:"실제 온도가 0.1°C 이상 두 번 상승해 냉각 관측을 종료했습니다.",
      OBSERVATION_VALID:"관측 연속성",THRESHOLD_START:"시작 온도 기준 도달",
      PREDICTIVE_START:"예측 난방 시작",TARGET_REACHED:"목표 온도 도달",UNKNOWN:"원인 기록 없음"})[code]||"이 사유의 설명은 아직 제공되지 않습니다.";
  }

  cycleKind(kind) {return ({WARM_HEATING:"일반 난방",PREDICTIVE_WARM_HEATING:"예측 시작 난방",COOLING:"냉각"})[kind]||kind;}
  // Explain saved and live promotion gates without changing control; related: curve_memory.py, curve_storage.py.
  promotionReason(reasons) {
    return (reasons||[]).map(code=>({UNKNOWN_VARIANCE:"분산 미측정",INSUFFICIENT_SAMPLES:"표본 부족",VARIABILITY:"변동 기준 미충족",AGE:"시간 경과 감점",MISSING_BUCKET:"구간 누락",INSUFFICIENT_COVERAGE:"연속 구간 부족"})[code]||code).join(" · ")||"기준 충족";
  }
  appendPromotionEvidence(root, evidence) {
    if(!evidence)return;
    const node=(tag,text)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;return el;};
    const pct=value=>typeof value==="number"?`${(value*100).toFixed(1)}%`:"기록 없음";
    const blocker=evidence.first_blocker;
    root.append(node("p",`장기 승격: 안정 연속 ${evidence.stable_prefix_buckets}개 / 필요 ${evidence.minimum_prefix_buckets}개 · 점수 기준 ${pct(evidence.threshold)} · 최소 ${evidence.effective_minimum_samples}회(변동이 없을 때)`));
    if(blocker)root.append(node("p",`첫 차단: ${blocker.index*5}–${(blocker.index+1)*5}분 · ${this.promotionReason(blocker.reasons)}${evidence.eligible_prefix?" · 앞쪽 안정 구간은 승격 가능":""}`));
    const aggregate=evidence.aggregate;
    if(aggregate)root.append(node("p",`전체 커브 점수는 연속 ${aggregate.covered_buckets}개 구간의 최솟값입니다.${aggregate.weakest_index!=null?` 최저 구간: ${aggregate.weakest_index*5}–${(aggregate.weakest_index+1)*5}분 · ${this.promotionReason(aggregate.reasons)}`:""} Peak 검증 점수와 별개이며 예측 정확도를 뜻하지 않습니다.`));
    const details=node("details");details.append(node("summary","버킷별 승격 근거 (표준편차는 °C)"));
    const table=node("table"),head=node("tr");table.className="analysis-table";
    for(const label of ["구간","표본","표준편차","승격 점수","시간 감점 전","판정"])head.append(node("th",label));
    const thead=node("thead"),body=node("tbody");thead.append(head);table.append(thead,body);
    for(const row of evidence.buckets||[]){const tr=node("tr");for(const value of [`${row.index*5}–${(row.index+1)*5}분`,row.samples,typeof row.standard_deviation==="number"?row.standard_deviation.toFixed(4):"미측정",pct(row.score),pct(row.fresh_score),this.promotionReason(row.reasons)])tr.append(node("td",String(value)));body.append(tr);}
    const wrap=node("div");wrap.className="analysis-table-wrap";wrap.append(table);details.append(wrap);root.append(details);
    const groups=node("details");groups.append(node("summary",`OFF 조건 그룹별 승격 근거 (${(evidence.response_groups||[]).length}개)`));
    const fieldLabel=name=>({duration:"가동시간",slope:"OFF 시점 상승 기울기",peak_minutes:"Peak 도달시간",ctx_start_temperature:"시작 온도",ctx_on_delta:"가동 중 온도 변화",ctx_pre_slope:"직전 온도 기울기",ctx_off_minutes:"직전 OFF 시간",ctx_pre_slope_known:"직전 기울기 관측 여부",ctx_off_minutes_known:"직전 OFF 시간 관측 여부"})[name]||`잔열 곡선 ${Number(name)*5}% 지점`;
    for(const [index,group] of (evidence.response_groups||[]).entries()){
      const [duration,slope]=group.key.split(":").map(Number);
      groups.append(node("p",`조건 그룹 ${index+1} · 가동 ${duration*30}–${(duration+1)*30}분 · 기울기 ${(slope*.5).toFixed(1)}–${((slope+1)*.5).toFixed(1)}°C/h · 최소 표본 ${group.samples}회 · ${group.eligible?"승격 가능":"승격 대기"}`));
      for(const [name,row] of Object.entries(group.fields||{}).filter(([,row])=>!row.stable))groups.append(node("p",`${fieldLabel(name)}: ${row.samples}회 · ${pct(row.score)} / ${pct(evidence.threshold)} · ${this.promotionReason(row.reasons)}`));
    }
    root.append(groups);
  }
  cycleKey(cycle) {return JSON.stringify([cycle.id,cycle.curve_type]);}
  cycleTime(value) {
    const time=typeof value==="string"?Date.parse(value):NaN;
    return Number.isFinite(time)?new Intl.DateTimeFormat("ko-KR",{timeZone:this._hass?.config?.time_zone||"Asia/Seoul",month:"2-digit",day:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(time)):"기록 없음";
  }

  drawCycleAnalysis(summaryOnly=false) {
    const root=this.shadowRoot.querySelector("#learning .analysis-summary");if(!root)return;
    this.shadowRoot.querySelector(".analysis-refresh").hidden = !this.learningKey
      || ![this.learningStatus, this.cyclesStatus].some(status => ["error", "unavailable"].includes(status));
    root.replaceChildren();
    for(const kind of ["WARM_HEATING","PREDICTIVE_WARM_HEATING","COOLING"]){
      const curve=this.learningData?.curves?.[kind],card=document.createElement("div");card.className="analysis-stat";
      const title=document.createElement("h3"),count=document.createElement("strong"),caption=document.createElement("p");
      title.textContent=this.cycleKind(kind);count.textContent=curve?`${curve.accepted} / ${curve.rejected}`:"—";
      caption.textContent="학습 반영 / 제외 · 누적 기록";
      card.append(title,count,caption);root.append(card);
    }
    if(summaryOnly)return;
    const cycles=this.cyclesData?.cycles||[];
    const retention = this.shadowRoot.querySelector(".cycle-retention");
    retention.textContent = afhRetentionText(this.cyclesData);
    retention.hidden = !retention.textContent;
    const notices={idle:"표시할 항목을 선택해 주세요.",loading:"사이클 기록을 불러오는 중입니다.",error:"조회에 실패했습니다. 통합 업데이트와 읽기 권한을 확인한 뒤 다시 시도해 주세요.",unavailable:"학습 저장소를 사용할 수 없습니다."};
    this.shadowRoot.querySelector(".analysis-notice").textContent=notices[this.cyclesStatus]||(cycles.length?"":"조건에 맞는 종료된 사이클이 없습니다.");
    this.shadowRoot.querySelector(".analysis-count").textContent=this.cyclesStatus==="ready"?`최근 ${cycles.length}건 / 조건에 맞는 전체 ${this.cyclesData.total}건 · 시작 시각 표시, 관측 종료 최신순`:"";
    const list=this.shadowRoot.querySelector(".analysis-list");
    this.shadowRoot.querySelector(".analysis-workspace").append(this.shadowRoot.querySelector(".analysis-detail"));
    list.replaceChildren();
    if(!cycles.some(cycle=>this.cycleKey(cycle)===this.selectedCycle))this.selectedCycle=cycles.length?this.cycleKey(cycles[0]):null;
    for(const cycle of cycles){
      const button=document.createElement("button");button.className="analysis-record";button.dataset.cycleKey=this.cycleKey(cycle);
      button.setAttribute("aria-pressed",String(button.dataset.cycleKey===this.selectedCycle));
      const heading=document.createElement("b"),time=document.createElement("span"),reason=document.createElement("span");
      heading.textContent=`${cycle.accepted?"학습 반영":"제외"} · ${this.cycleKind(cycle.curve_type)}`;time.textContent=this.cycleTime(cycle.started_at);
      reason.textContent=this.cycleReason(cycle.quality_reason);
      button.append(heading,time,reason);button.addEventListener("click",()=>{this.selectedCycle=button.dataset.cycleKey;this.drawCycleAnalysis();});list.append(button);
    }
    this.drawCycleDetail(cycles.find(cycle=>this.cycleKey(cycle)===this.selectedCycle));
  }

  // Use absolute conversions for temperatures and scale-only conversions for deltas/slopes.
  // Related: curve_storage.py stored Celsius evidence and HA display temperature units.
  drawCycleDetail(cycle) {
    const root=this.shadowRoot.querySelector(".analysis-detail-body");if(!root)return;
    const key=cycle?this.cycleKey(cycle):"",opened=new Map(root.dataset.cycleKey===key?[...root.querySelectorAll("details")].map(element=>[element.querySelector("summary")?.textContent,element.open]):[]);
    root.dataset.cycleKey=key;root.replaceChildren();
    const node=(tag,text,className)=>{const element=document.createElement(tag);if(text!==undefined)element.textContent=text;if(className)element.className=className;return element;};
    if(!cycle){root.append(node("p",this.cyclesStatus==="loading"?"조회 중입니다.":"기록을 선택해 주세요."));return;}
    const unit=this._hass?.config?.unit_system?.temperature||"°C",factor=unit==="°F"?1.8:1;
    const numeric=value=>typeof value==="number"&&Number.isFinite(value);
    const value=(number,suffix="",absolute=false)=>numeric(number)?`${(absolute?number*factor+(unit==="°F"?32:0):number).toFixed(2)}${suffix?` ${suffix}`:""}`:"기록 없음";
    const delta=number=>value(numeric(number)?number*factor:null,unit);
    const reason=(label,code)=>`${label}: ${code||"기록 없음"} · ${code?this.cycleReason(code):""}`;
    // Cooling prediction integrates these same five-minute deltas.  Keep this
    // summary separate from slope_at_off, which is measured before the Peak.
    const coolingBuckets=cycle.curve_type==="COOLING"&&Array.isArray(cycle.buckets)
      ?cycle.buckets.filter(bucket=>Number.isInteger(bucket?.index)&&numeric(bucket.delta)):[];
    const coolingDelta=coolingBuckets.reduce((total,bucket)=>total+bucket.delta,0);
    const coolingRate=coolingBuckets.length?coolingDelta/(coolingBuckets.length*5/60):null;
    root.append(node("span",`${cycle.accepted?"학습 반영":"제외"} · ${this.cycleKind(cycle.curve_type)}`,"analysis-badge"));
    root.append(node("p",this.cycleReason(cycle.quality_reason),"analysis-verdict"));
    if(cycle.analysis?.learning)root.append(node("p",cycle.analysis.learning.applied?`최근 커브 반영 · 장기 학습 ${cycle.analysis.learning.promoted?"반영됨":"추가 반영 없음"}`:"기준 커브에는 반영하지 않았습니다."));
    const timeline=node("dl",undefined,"analysis-timeline");
    for(const [label,field] of [["난방 ON","started_at"],["난방 OFF","off_at"],["실제 최고점","peak_at"],["관측 종료","ended_at"]]){const step=node("div");step.append(node("dt",label),node("dd",this.cycleTime(cycle[field])));timeline.append(step);}root.append(timeline);
    const metrics=node("dl",undefined,"analysis-evidence");
    if(cycle.analysis?.sunrise_saving){
      const prediction=cycle.analysis.sunrise_prediction;
      metrics.append(node("dt","운전 유형"),node("dd","일출 절약 · 기록 전용"));
      if(cycle.curve_type==="COOLING")metrics.append(node("dt","냉각 기록 종료 온도"),node("dd",value(numeric(cycle.target_peak_temperature)?cycle.target_peak_temperature-0.5:null,unit,true)));
      else metrics.append(node("dt","예측 OFF 모델"),node("dd",AFH_OFF_MODEL_LABELS[prediction?.off_model]||"기록 없음"),
        node("dt","예측 최고온도"),node("dd",value(prediction?.predicted_peak,unit,true)));
    }
    for(const [label,text] of [["난방 지속시간",value(cycle.heating_duration_minutes,"분")],["OFF → 최고점",value(cycle.peak_delay_minutes,"분")],
      ["시작 온도",value(cycle.start_temperature,unit,true)],["난방 시작 외기온도",value(cycle.outdoor_temperature,unit,true)],["외기 구간",numeric(cycle.outdoor_temperature)?(cycle.outdoor_temperature>10?"온화 (10°C 초과)":cycle.outdoor_temperature>=0?"보통 (0~10°C)":cycle.outdoor_temperature>=-5?"추움 (-5~0°C)":"매우 추움 (-5°C 미만)"):"기록 없음"],["OFF 온도",value(cycle.off_temperature,unit,true)],["최고 온도",value(cycle.peak_temperature,unit,true)],
      ...(cycle.curve_type!=="COOLING"?[["정지 당시 목표 최고온도",value(cycle.target_peak_temperature,unit,true)],["관측 구간 최고온도",value(cycle.observed_peak_temperature,unit,true)],["목표 도달 판정",({reached:"도달",missed:"미달",restarted_below_target:"미달 상태에서 자동 재가동",partial:"부분 관측"})[cycle.heating_outcome]||"판정 기록 없음"]]:[]),
      ...(cycle.curve_type!=="COOLING"&&!cycle.analysis?.sunrise_saving?[["목표 도달 가중치",numeric(cycle.outcome_weight)?cycle.outcome_weight.toFixed(2):"기록 없음"]]:[]),
      ["잔열 상승량",delta(cycle.residual_rise)],[cycle.curve_type==="COOLING"?"난방 OFF 시 변화율 (최고점 전)":"OFF 시 온도 변화율",value(numeric(cycle.slope_at_off)?cycle.slope_at_off*factor:null,`${unit}/h`)],
      ...(cycle.curve_type==="COOLING"?[["최고점 이후 평균 변화율 (저장 버킷 기준)",value(numeric(coolingRate)?coolingRate*factor:null,`${unit}/h`)],["최고점 이후 누적 변화량 (저장 버킷 합계)",coolingBuckets.length?delta(coolingDelta):"원본 버킷 없음"]]:[]),
      ["프리셋 / 모드",`${({home:"재실",away:"외출"})[cycle.preset]||cycle.preset} / ${cycle.mode}`],["원래 버킷 수",Number.isInteger(cycle.bucket_count)?String(cycle.bucket_count):"기록 없음"]]){metrics.append(node("dt",label),node("dd",text));}root.append(metrics);
    for(const [label,field] of [["시작 사유","start_reason"],["OFF 사유","off_reason"],["종료 사유","end_reason"]])root.append(node("p",reason(label,cycle[field]),"cycle-note"));
    const table=(headers,rows)=>{
      const wrap=node("div",undefined,"analysis-table-wrap"),element=node("table",undefined,"analysis-table"),head=node("thead"),tr=node("tr"),body=node("tbody");
      headers.forEach(text=>{const th=node("th",text);th.scope="col";tr.append(th);});head.append(tr);
      rows.forEach(cells=>{const row=node("tr");cells.forEach(text=>row.append(node("td",String(text))));body.append(row);});element.append(head,body);wrap.append(element);return wrap;
    };
    // Show the saved policy, never rewrite older cycles using today's confirmation thresholds.
    // Related: curve_storage.py peak_confirmation evidence and history.py PeakTracker.
    const confirmation=cycle.analysis?.peak_confirmation;
    if(confirmation){
      root.append(node("h3","최고점 확정 조건","analysis-subheading"));
      root.append(node("p","첫 하락 보고 후 다음 실제 보고가 더 내려갔을 때 확정합니다. 같은 온도 반복은 확정하지 않습니다.","cycle-note"));
      root.append(table(["항목","저장 당시 기준","확인값"],[
        ["최고온도 대비 첫 하락",delta(confirmation.minimum_drop_c),delta(confirmation.observed_first_drop_c)],
        ["다음 보고의 추가 하락",delta(confirmation.minimum_extra_drop_c),delta(confirmation.observed_extra_drop_c)],
        ["확정 시 최고온도 대비 하락","—",delta(confirmation.observed_drop_c)],
        ["실제 보고 수",String(confirmation.minimum_reports),Number.isInteger(confirmation.observed_reports)?String(confirmation.observed_reports):"기록 없음"],
        ["OFF 이후 관측 상한",value(confirmation.maximum_wait_minutes,"분"),"—"],
      ]));
    }
    root.append(node("h3","품질 검사 근거","analysis-subheading"));
    const holdReason = {UNSUPPORTED_LATE_PEAK:"유사 회차에서 반복되지 않은 늦은 최고점",
      INCONSISTENT_RESIDUAL:"유사 회차와 잔열 상승량 또는 최고점 지연이 크게 다름"}[cycle.control_learning_hold];
    if (holdReason) root.append(node("p",`정지 제어 학습 보류 · ${holdReason}`,"cycle-note"));
    const checks=cycle.analysis?.checks;
    const checkLabels={OBSERVATION_VALID:"관측 연속성",AWAY_CYCLE:"프리셋",INSUFFICIENT_BUCKETS:"버킷 개수",INVALID_RESIDUAL_RISE:"잔열 상승량",INVALID_PEAK_DELAY:"최고점 지연",IMPLAUSIBLE_FIVE_MINUTE_DELTA:"5분 변화량 최대 절댓값",CURVE_DEVIATION:"기존 커브 편차"};
    if(Array.isArray(checks)){
      root.append(node("p","저장 당시 기준과 관측값입니다. 최종 판정은 첫 제외 사유를 따르며, 아래는 각 조건의 검사 근거입니다.","cycle-note"));
      const formatCheck=(number,check)=>check.unit==="°C"?delta(number):value(number,check.unit==="minutes"?"분":check.unit==="buckets"?"개":"");
      root.append(table(["검사 항목","실제 관측","허용 기준","결과"],checks.map(check=>{
        let actual=formatCheck(check.actual,check),allowed=numeric(check.min)&&numeric(check.max)?`${formatCheck(check.min,check)} ~ ${formatCheck(check.max,check)}`:numeric(check.min)?`${formatCheck(check.min,check)} 이상`:numeric(check.max)?`${formatCheck(check.max,check)} 이하`:"—";
        if(check.code==="OBSERVATION_VALID"){actual=check.actual||"무효화 사유 없음";allowed="무효화 사유 없음";}
        if(check.code==="AWAY_CYCLE"){actual=({home:"재실",away:"외출"})[check.actual]||check.actual;allowed="외출 이외";}
        if(check.nonfinite)actual+=" · 비정상 수치 포함";
        if(check.code==="CURVE_DEVIATION"){
          actual=`누적 편차 ${formatCheck(check.actual,check)} · 비교 ${check.comparable_count}개 · 큰 편차 ${check.large_count}개`;
          allowed=`누적 ≤ ${formatCheck(check.max,check)} · ${delta(check.bucket_difference_limit)} 초과 버킷 ${check.large_count_limit}개 미만`;
        }
        return [checkLabels[check.code]||check.code,actual,allowed,check.applicable===false?"비교 증거 부족":check.passed?"통과":"미충족"];
      })));
      const deviation=checks.find(check=>check.code==="CURVE_DEVIATION");
      if(deviation?.compared?.length){const details=node("details");details.append(node("summary","기존 커브와 비교한 버킷"),table(["구간","실측 변화","기준 변화"],deviation.compared.map(row=>[`${row.index*5}–${(row.index+1)*5}분`,delta(row.actual),delta(row.reference)])));root.append(details);}
    }else root.append(node("p","구형 기록에는 당시 측정값과 허용 기준이 저장되지 않았습니다. 사유 코드와 시각만 확인할 수 있습니다."));
    root.append(node("h3","학습 반영 결과","analysis-subheading"));
    const learning=cycle.analysis?.learning;
    if(learning){
      const percent=number=>numeric(number)?`${(number*100).toFixed(1)}%`:"기록 없음";
      root.append(node("p",learning.applied?`Current에 반영됨 · Long-term ${learning.promoted?"승격됨":"승격 없음"}`:"제외되어 Current·Long-term에 반영하지 않았습니다."));
      const before=learning.before?.diagnostics||{},after=learning.after?.diagnostics||{};
      if(learning.after?.promotion)this.appendPromotionEvidence(root,learning.after.promotion);
      else root.append(node("p","구형 기록에는 당시 승격 차단 사유가 저장되지 않았습니다."));
      root.append(table(["신뢰도 (저장 시점)","반영 전","반영 후"],[
        ["Current 커브",percent(before.current_confidence),percent(after.current_confidence)],
        ["Long-term 커브",percent(before.long_term_confidence),percent(after.long_term_confidence)],
        ["Current OFF 응답",percent(before.off_current_confidence),percent(after.off_current_confidence)],
        ["Long-term OFF 응답",percent(before.off_long_term_confidence),percent(after.off_long_term_confidence)],
      ]));
      const rows=learning.after?.current||[],old=learning.before?.current||[];
      if(rows.length){const details=node("details");details.append(node("summary","Current 버킷 반영 전후"),table(["구간","반영 전","반영 후","증거 수"],rows.map(row=>[`${row.index*5}–${(row.index+1)*5}분`,delta(old.find(item=>item.index===row.index)?.delta),delta(row.delta),row.samples])));root.append(details);}
    }else root.append(node("p","구형 기록에는 커브 반영 전후·신뢰도 변화·승격 여부가 저장되지 않았습니다."));
    root.append(node("h3","5분 관측 버킷","analysis-subheading"));
    root.append(node("p",cycle.curve_type==="COOLING"?"최고점부터 경과시간 · 각 구간 온도 변화량입니다. 위 평균·누적값은 Predictive ON에 쓰이는 이 버킷을 기준으로 계산합니다.":"난방 ON부터 경과시간 · OFF 이후 최고점까지의 관측도 포함합니다.","cycle-note"));
    if(cycle.buckets?.length){
      root.append(node("div",undefined,"analysis-bucket-chart"));
      const details=node("details");details.append(node("summary",`전체 ${cycle.buckets.length}개 버킷 보기`),table(["구간","온도 변화량"],cycle.buckets.map(bucket=>[`${bucket.index*5}–${(bucket.index+1)*5}분`,delta(bucket.delta)])));root.append(details);
    }else root.append(node("p",({expired:"보존기간 7일이 지나 원본 버킷이 삭제되었습니다. 사이클 사유와 저장된 분석 정보는 유지됩니다.",empty:"이 사이클에는 유효한 버킷이 없습니다.",unavailable:"원본 버킷이 없습니다. 구형 기록은 보존기간 경과 여부와 원래 개수를 확인할 수 없습니다."})[cycle.raw_status]||"원본 버킷을 확인할 수 없습니다."));
    root.append(node("p",`사이클 ID: ${cycle.id}`,"cycle-note"));
    // Fold saved technical evidence without mixing it with the live model; related: curve_storage.py.
    const extra=node("details",undefined,"analysis-technical");extra.append(node("summary","추가 관측값과 사유 코드"));
    const keep=new Set(cycle.curve_type==="COOLING"?["최고점 이후 평균 변화율 (저장 버킷 기준)","최고점 이후 누적 변화량 (저장 버킷 합계)"]:["난방 지속시간","최고 온도","잔열 상승량"]);
    const extraMetrics=node("dl",undefined,"analysis-evidence");
    for(const label of [...metrics.querySelectorAll("dt")])if(!keep.has(label.textContent))extraMetrics.append(label,label.nextElementSibling);
    extra.append(extraMetrics,node("p",reason("최종 품질 판정",cycle.quality_reason)));
    for(const paragraph of [...root.children])if(paragraph.classList.contains("cycle-note"))extra.append(paragraph);
    metrics.after(extra);
    let group=null;
    for(const child of [...root.children]){
      if(child.matches("h3.analysis-subheading")){
        group=node("details",undefined,"analysis-technical");
        group.append(node("summary",child.textContent==="5분 관측 버킷"?"5분 관측 데이터":child.textContent));
        child.before(group);child.remove();
      }else if(group&&child!==group)group.append(child);
    }
    for(const element of root.querySelectorAll("p,summary,th,td")){
      for(const text of [...element.childNodes])if(text.nodeType===Node.TEXT_NODE)text.textContent=text.textContent.replaceAll("Current","최근 학습").replaceAll("Long-term","장기 학습").replaceAll("버킷","5분 구간").replaceAll("승격","반영");
    }
    for(const details of root.querySelectorAll("details")){
      details.open=Boolean(opened.get(details.querySelector("summary")?.textContent));
      details.addEventListener("toggle",()=>{if(details.open)this.drawCycleBuckets();});
    }
    this.positionCycleDetail();
    this.drawCycleBuckets();
  }

  // Keep the selected record adjacent to its evidence on mobile; related: drawCycleAnalysis.
  positionCycleDetail() {
    const detail=this.shadowRoot.querySelector(".analysis-detail"),workspace=this.shadowRoot.querySelector(".analysis-workspace");
    if(!detail||!workspace)return;
    const selected=this.shadowRoot.querySelector('.analysis-record[aria-pressed="true"]');
    const inline=window.matchMedia("(max-width:900px)").matches&&Boolean(selected);
    detail.classList.toggle("inline-detail",inline);
    if(inline)selected.after(detail);else workspace.append(detail);
  }

  drawCycleBuckets() {
    const chart=this.shadowRoot.querySelector(".analysis-bucket-chart");if(!chart)return;
    const cycle=this.cyclesData?.cycles?.find(item=>this.cycleKey(item)===this.selectedCycle);
    const unit=this._hass?.config?.unit_system?.temperature||"°C",factor=unit==="°F"?1.8:1;
    const rows=(cycle?.buckets||[]).filter(row=>Number.isInteger(row.index)&&typeof row.delta==="number"&&Number.isFinite(row.delta)).map(row=>({...row,delta:row.delta*factor}));
    chart.replaceChildren();const width=chart.clientWidth;if(width<100||!rows.length)return;
    const left=52,right=width-12,top=25,bottom=158,low=Math.min(0,...rows.map(row=>row.delta)),high=Math.max(0,...rows.map(row=>row.delta)),pad=Math.max((high-low)*.15,.03*factor),min=low-pad,max=high+pad,end=Math.max(10,...rows.map(row=>(row.index+1)*5));
    const x=minute=>left+minute/end*(right-left),y=delta=>bottom-(delta-min)/(max-min)*(bottom-top),ns="http://www.w3.org/2000/svg";
    const svg=document.createElementNS(ns,"svg");svg.setAttribute("viewBox",`0 0 ${width} 200`);svg.setAttribute("role","img");
    svg.setAttribute("aria-label",`사이클 5분 온도 변화 (${unit}), ${rows.length}개 버킷`);
    const add=(tag,attrs,text)=>{const element=document.createElementNS(ns,tag);Object.entries(attrs).forEach(([key,value])=>element.setAttribute(key,value));if(text!==undefined)element.textContent=text;svg.append(element);return element;};
    for(let index=0;index<3;index++){const value=min+(max-min)*index/2;add("path",{class:"grid",d:`M${left} ${y(value)}H${right}`});add("text",{x:left-5,y:y(value)+4,"text-anchor":"end"},value.toFixed(2));}
    for(let index=0;index<3;index++)add("text",{x:x(end*index/2),y:178,"text-anchor":index===0?"start":index===2?"end":"middle"},`${Math.round(end*index/2)}분`);
    add("text",{x:left,y:15},`5분 온도 변화 (${unit})`);let path="",previous=-2;
    for(const row of rows){path+=`${row.index===previous+1?"L":"M"}${x((row.index+1)*5)} ${y(row.delta)}`;previous=row.index;}
    add("path",{class:"actual",d:path});
    for(const row of rows){const circle=add("circle",{cx:x((row.index+1)*5),cy:y(row.delta),r:3,fill:"var(--primary-color,#03a9f4)"});const title=document.createElementNS(ns,"title");title.textContent=`${row.index*5}–${(row.index+1)*5}분: ${row.delta.toFixed(3)} ${unit}`;circle.append(title);}
    chart.append(svg);
  }

  syncSensors() {
    const climate=this.registry.find(entry=>entry.unique_id===this.selectedEntry);
    const connected=this.isConnected && this.registryStatus==="ready" && this._hass?.connection?.connected!==false;
    const sensors=[];
    const climateState=climate?this._hass?.states?.[climate.entity_id]:null;
    const temperatureEntity=climateState?.attributes?.temperature_sensor_entity_id;
    if(connected && climate?.config_entry_id && typeof temperatureEntity==="string" && this._hass.states[temperatureEntity]
        ){
      sensors.push({platform:"configured",entity_id:temperatureEntity,unique_id:`${climate.config_entry_id}_configured_temperature`,config_entry_id:climate.config_entry_id,name:"실내 온도 센서",sensor_role:"observation"});
    }
    const phaseLabels={
      observation_status:{idle:"대기",heating_delay:"가동 후 온도 반응 대기",heating_response:"가동 중 온도 상승 관측",response_wait:"정지 후 지연 반응 대기",residual_rising:"정지 후 잔열 상승 관측",peak_confirming:"최고점 확인 중",cooling:"최고점 이후 냉각 관측",fault:"관측 오류"},
      learning_status:{idle:"대기",heating:"난방 곡선 관측 중",post_heat_rise:"정지 후 잔열 관측 중",cooling:"최고점 이후 냉각 관측 중",applied:"학습 반영 완료",excluded:"표본 제외",storage_error:"학습 저장 오류"},
      prediction_status:{idle:"대기",inactive:"예측 운전 비활성",fault:"오류",minimum_on:"최소 가동 시간 대기",insufficient_reports:"온도 관측 수집 중",insufficient_evidence:"예측 근거 부족",ready:"예측 가능",waiting_peak:"정지 후 최고점 확인 중",completed:"관측 완료"},
    };
    for(const [phase,key] of [["observation","observation_status"],["learning","learning_status"],["prediction","prediction_status"]]){
      const display=this.shadowRoot.querySelector(`[data-sensor-phase="${phase}"]`),value=this.diagnosticSensorValue(key);
      if(display){
        const valid=connected&&climateState&&!['unknown','unavailable'].includes(climateState.state);
        const current=valid?value:null;
        display.textContent=phaseLabels[key][current]||"확인 불가";
        const card=display.parentElement;
        const active=({observation_status:["heating_delay","heating_response","response_wait","residual_rising","peak_confirming","cooling"],learning_status:["heating","post_heat_rise","cooling"],prediction_status:["ready","minimum_on","insufficient_reports","waiting_peak"]})[key].includes(current);
        const failed=["fault","failed","storage_error"].includes(current),complete=["completed","applied"].includes(current),warning=["excluded","interrupted","insufficient_evidence"].includes(current);
        card.classList.toggle("is-active",active);card.classList.toggle("is-error",failed);card.classList.toggle("is-complete",complete);card.classList.toggle("is-warning",warning);
        if(active)card.setAttribute("aria-current","step");else card.removeAttribute("aria-current");
        let badge=card.querySelector(".sensor-role-badge");if(!badge){badge=document.createElement("em");badge.className="sensor-role-badge";card.append(badge);}
        badge.textContent=failed?"오류 확인":warning?"확인 필요":complete?"완료":active?(current==="ready"?"사용 가능":current==="minimum_on"||current==="scheduled"?"시간 대기":"진행 중"):valid?"대기":"상태 확인 불가";
      }
    }
    this.sensorCandidates=sensors;
    const discovery=connected && climate ? `${this.generation}:${climate.unique_id}:${this.sensorHours}:${sensors.map(entry=>`${entry.entity_id}:${this._hass.states[entry.entity_id]?.attributes?.unit_of_measurement||""}`).join("|")}`:null;
    if(discovery!==this.sensorDiscovery)this.sensorDiscovery=discovery;
    this.shadowRoot.querySelector(".sensor-period").value=String(this.sensorHours);
    this.selectedSensor=sensors[0]?.unique_id||"";
    this.sensorEntry=sensors[0]||null;
    this.sensorUnit=this._hass?.states?.[this.sensorEntry?.entity_id]?.attributes?.unit_of_measurement||"";
    const key=sensors.length?`${discovery}:${this.selectedSensor}:${this.sensorUnit}`:null;
    if(key===this.sensorKey)return;
    this.sensorKey=key;this.sensorRequest++;this.sensorRows=[];this.sensorStatus=key?"idle":connected?"unconfigured":"idle";this.drawSensorHistory();
    if(key)this.loadSensorHistory();
  }

  async loadSensorHistory() {
    if(!this.sensorKey || !this.isConnected)return;
    const key=this.sensorKey,request=++this.sensorRequest,discovery=this.sensorDiscovery;
    const candidates=this.sensorCandidates.map(entry=>({...entry,unit:this._hass.states[entry.entity_id]?.attributes?.unit_of_measurement||""}));
    const end=Date.now(),start=end-this.sensorHours*3600000;
    this.sensorStatus="loading";this.drawSensorHistory();let timeout;
    try{
      const response=await Promise.race([this._hass.callWS({type:"history/history_during_period",entity_ids:candidates.map(entry=>entry.entity_id),start_time:new Date(start).toISOString(),end_time:new Date(end).toISOString(),include_start_time_state:true,significant_changes_only:false,minimal_response:false,no_attributes:false}),new Promise((resolve,reject)=>{timeout=setTimeout(()=>reject(Error("timeout")),15000);})]);
      if(key!==this.sensorKey || request!==this.sensorRequest || !this.isConnected)return;
      const histories=new Map();
      for(const candidate of candidates){
      let attrs={};
      const rows=(Array.isArray(response?.[candidate.entity_id])?response[candidate.entity_id]:[]).map(record=>{
        const timestamp=record.lu??record.last_updated??record.lc??record.last_changed;
        const time=typeof timestamp==="number"?timestamp*1000:Date.parse(timestamp);
        attrs=record.a??record.attributes??attrs;
        const raw=record.s??record.state;
        const numeric=typeof raw==="number" || typeof raw==="string" && raw.trim()!=="";
        const value=numeric && Number.isFinite(Number(raw)) && (attrs.unit_of_measurement||"")===candidate.unit ? Number(raw):null;
        return {time,value};
      }).filter(row=>Number.isFinite(row.time)&&row.time<=end).sort((a,b)=>a.time-b.time);
      const seed=rows.filter(row=>row.time<=start).at(-1),visible=rows.filter(row=>row.time>start);
      if(seed)visible.unshift({...seed,time:start});
      if(visible.some(row=>row.value!==null))histories.set(candidate.unique_id,visible);
      }
      if(discovery!==this.sensorDiscovery)return;
      this.sensorRows=histories.get(this.selectedSensor)||[];this.sensorStart=start;this.sensorEnd=end;
      this.sensorStatus=this.sensorRows.some(row=>row.value!==null)?"ready":"empty";
    }catch{
      if(key!==this.sensorKey || request!==this.sensorRequest || !this.isConnected)return;
      this.sensorRows=[];this.sensorStatus="error";
    }finally{clearTimeout(timeout);if(key===this.sensorKey && request===this.sensorRequest)this.drawSensorHistory();}
  }

  drawSensorHistory() {
    const chart=this.shadowRoot.querySelector(".sensor-chart");if(!chart)return;
    const notice=this.shadowRoot.querySelector(".sensor-notice"),refresh=this.shadowRoot.querySelector(".sensor-refresh");
    if(!notice||!refresh)return;
    notice.textContent=({idle:"실내 온도 이력을 불러오는 중입니다.",unconfigured:"설정된 실내 온도 센서를 찾을 수 없습니다.",loading:"실내 온도 이력을 불러오는 중입니다.",empty:"이 기간에 온도 변화율을 계산할 수 있는 숫자 이력이 없습니다.",error:"실내 온도 이력을 조회할 수 없습니다. Recorder 설정과 권한을 확인해 주세요."})[this.sensorStatus]||"";
    refresh.disabled=!this.sensorKey || this.sensorStatus==="loading";
    // Preserve the current sensor plot while its replacement is being fetched.
    // Related: loadSensorHistory and test_sensor_frontend.cjs.
    if(this.sensorStatus==="loading" && chart.firstChild)return;
    const signature=JSON.stringify([this.sensorKey,this.sensorStatus,this.sensorRows,this.sensorStart,this.sensorEnd,this.sensorUnit,this._hass?.config?.time_zone,chart.clientWidth]);
    if(chart.plotSignature===signature)return;
    chart.plotSignature=signature;
    chart.replaceChildren();
    const detail=this.shadowRoot.querySelector(".sensor-detail");detail.textContent="5분 간격 온도 차이 × 12로 계산한 시간당 변화율입니다. 정상값은 다음 보고까지 유지하며 변화가 없으면 0입니다. 예측·제어 계산과는 별개입니다.";
    if(this.sensorStatus!=="ready" || chart.clientWidth<100)return;
    // Sample held Recorder states on clock-aligned five-minute boundaries for display only.
    // Reject intervals crossing invalid states; related: loadSensorHistory, test_sensor_frontend.cjs.
    const stepMs=5*60*1000,rates=[];
    let cursor=0,held=null,previousValue=null;
    const first=Math.ceil(this.sensorStart/stepMs)*stepMs;
    for(let time=first;time<=this.sensorEnd;time+=stepMs){
      let interrupted=false;
      while(cursor<this.sensorRows.length && this.sensorRows[cursor].time<=time){
        held=this.sensorRows[cursor++].value;
        if(held===null)interrupted=true;
      }
      if(time>first)rates.push({time,value:previousValue!==null&&held!==null&&!interrupted?(held-previousValue)*12:null});
      previousValue=held;
    }
    const validRates=rates.filter(row=>row.value!==null);
    if(!validRates.length){this.sensorStatus="empty";notice.textContent="변화율을 계산할 수 있는 정상 5분 구간이 없습니다.";return;}
    const width=chart.clientWidth,left=64,right=width-12,top=30,bottom=180,unit=this.sensorUnit||"온도";
    const values=validRates.map(row=>row.value);
    let low=values.reduce((a,b)=>Math.min(a,b),Infinity),high=values.reduce((a,b)=>Math.max(a,b),-Infinity);const padding=Math.max((high-low)*.15,Math.abs(high)*.15,.01);low-=padding;high+=padding;
    const x=time=>left+(time-this.sensorStart)/(this.sensorEnd-this.sensorStart)*(right-left),y=value=>bottom-(value-low)/(high-low)*(bottom-top);
    const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");svg.setAttribute("viewBox",`0 0 ${width} 225`);svg.setAttribute("role","img");svg.setAttribute("aria-label",`실내 온도 시간당 변화율 (${unit}/h)`);
    const add=(tag,attrs,text)=>{const node=document.createElementNS(svg.namespaceURI,tag);Object.entries(attrs).forEach(([key,value])=>node.setAttribute(key,value));if(text!==undefined)node.textContent=text;svg.append(node);return node;};
    add("text",{x:left,y:16},`온도 변화율 (${unit}/h)`);
    const zero=low<=0&&high>=0?y(0):null;
    for(let i=0;i<4;i++){const value=low+(high-low)*i/3;add("path",{class:"grid",d:`M${left} ${y(value)}H${right}`});add("text",{x:left-6,y:y(value)+4,"text-anchor":"end"},Number(value.toPrecision(3)).toString());}
    if(zero!==null)add("path",{class:"grid",d:`M${left} ${zero}H${right}`,"stroke-dasharray":"3 3"});
    const timeLabel=time=>new Intl.DateTimeFormat("ko-KR",{timeZone:this._hass?.config?.time_zone||"Asia/Seoul",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(time));
    for(let i=0;i<3;i++){const time=this.sensorStart+(this.sensorEnd-this.sensorStart)*i/2;add("text",{x:x(time),y:216,"text-anchor":i===0?"start":i===2?"end":"middle"},timeLabel(time));}
    let d="",previous=null;for(const row of rates){if(row.value===null){previous=null;continue;}const rateX=x(row.time),rateY=y(row.value);d+=previous?`L${rateX} ${rateY}`:`M${rateX} ${rateY}`;previous=row;}
    add("path",{class:"actual",d,"data-sensor-series":"true"});
    const show=event=>{const rect=svg.getBoundingClientRect(),pointer=Math.max(left,Math.min(right,(event.clientX-rect.left)*width/rect.width)),time=this.sensorStart+(pointer-left)/(right-left)*(this.sensorEnd-this.sensorStart),row=rates.reduce((nearest,item)=>!nearest||Math.abs(item.time-time)<Math.abs(nearest.time-time)?item:nearest,null);detail.textContent=`${timeLabel(time)} · ${row?.value!=null?`${row.value.toFixed(3)} ${unit}/h`:"계산 가능한 변화율 없음"}`;};
    svg.addEventListener("pointermove",show);svg.addEventListener("pointerdown",show);chart.append(svg);
  }

  syncHistory() {
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    const unit = this._hass?.config?.unit_system?.temperature || "°C";
    const valid = this.isConnected && this.registryStatus === "ready" && entry && this._hass?.states?.[entry.entity_id] && this._hass?.connection?.connected !== false;
    const key = valid ? `${entry.unique_id}:${entry.entity_id}:${this.historyHours}:${unit}:${this.generation}` : null;
    this.shadowRoot.querySelectorAll(".history-period").forEach(select => {select.value = String(this.historyHours);});
    if (key === this.historyKey) return;
    this.historyKey = key;
    this.historyRequest += 1;
    this.historyStart = null; this.historyEnd = null;
    this.historyRows = [];
    this.historyStatus = "idle";
    this.drawHistory();
    if (key) this.loadHistory();
  }

  async loadHistory() {
    if (!this.historyKey || !this.isConnected) return;
    const key = this.historyKey;
    const request = ++this.historyRequest;
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    const end = Date.now();
    const start = end - this.historyHours * 3600000;
    this.historyStatus = "loading";
    this.drawHistory();
    let timeout;
    try {
      const response = await Promise.race([
        this._hass.callWS({type:"history/history_during_period", start_time:new Date(start).toISOString(), end_time:new Date(end).toISOString(), entity_ids:[entry.entity_id], include_start_time_state:true, significant_changes_only:false, minimal_response:false, no_attributes:false}),
        new Promise((resolve, reject) => {timeout = setTimeout(() => reject(new Error("timeout")), 15000);}),
      ]);
      if (key !== this.historyKey || request !== this.historyRequest || !this.isConnected) return;
      this.historyStart = start;
      this.historyEnd = end;
      this.historyRows = this.decodeHistory(response?.[entry.entity_id] || [], start, end);
      this.historyStatus = this.historyRows.length ? "ready" : "empty";
    } catch {
      if (key !== this.historyKey || request !== this.historyRequest || !this.isConnected) return;
      this.historyRows = [];
      this.historyStatus = "error";
    } finally {
      clearTimeout(timeout);
      if (key === this.historyKey && request === this.historyRequest && this.isConnected) this.drawHistory();
    }
  }

  decodeHistory(records, start, end) {
    if (!Array.isArray(records)) return [];
    // HA compressed records omit unchanged state/attributes; related: history frontend regression tests.
    let attrs = {}, state = null;
    const rows = records.map(record => {
      const timestamp = record.lu ?? record.last_updated ?? record.lc ?? record.last_changed;
      const time = typeof timestamp === "number" ? timestamp * 1000 : Date.parse(timestamp);
      attrs = record.a ?? record.attributes ?? attrs;
      state = record.s ?? record.state ?? state;
      const valid = !["unavailable", "unknown"].includes(state);
      const numeric = value => typeof value === "number" && Number.isFinite(value) ? value : null;
      return {time, current:valid ? numeric(attrs.current_temperature) : null, target:valid ? numeric(attrs.temperature) : null,
        heater:valid && typeof attrs.heater_confirmed_on === "boolean" ? attrs.heater_confirmed_on : null};
    }).filter(row => Number.isFinite(row.time) && row.time <= end).sort((a,b) => a.time-b.time);
    const before = rows.filter(row => row.time <= start).at(-1);
    const visible = rows.filter(row => row.time > start);
    if (before) visible.unshift({...before,time:start});
    return visible.filter((row,index) => index===0 || ["current","target","heater"].some(key => row[key]!==visible[index-1][key]));
  }

  // Validate live OFF trajectories and read-only learned references independently.
  // Related: runtime.py off_prediction, curve_api.py heating_curve_preview, climate.py.
  displayedForecast(field="off_prediction") {
    const state=this.selectedState(),attrs=state?.attributes||{},forecast=attrs[field];
    const numeric=value=>typeof value==="number" && Number.isFinite(value);
    if(!this.isConnected || this._hass?.connection?.connected===false || this.registryStatus!=="ready"
      || !state || ["unknown","unavailable"].includes(state.state) || attrs.heater_confirmed_on!==true
      || !forecast || !["existing","curve"].includes(forecast.model) || !numeric(forecast.accepted_cycles) || forecast.accepted_cycles<1
      || !numeric(forecast.generated_at) || !numeric(forecast.temperature) || !numeric(forecast.predicted_peak)
      || !Array.isArray(forecast.trajectory) || forecast.trajectory.length<2 || forecast.trajectory.length>(field==="heating_curve_preview"?289:145))return null;
    const now=Date.now(),anchor=forecast.generated_at*1000;
    if(anchor>now+60000 || now-anchor>15*60000)return null;
    const unit=this._hass?.config?.unit_system?.temperature||"°C";
    const absolute=value=>unit==="°F"?value*1.8+32:value;
    let previous=-1;const points=[];
    for(const point of forecast.trajectory){
      if(!Array.isArray(point)||point.length!==2||!numeric(point[0])||!numeric(point[1])||point[0]<0||point[0]>1440||point[0]<=previous)return null;
      previous=point[0];points.push({time:anchor+point[0]*60000,value:absolute(forecast.temperature+point[1])});
    }
    if(points[0].time!==anchor)return null;
    return {points,peak:absolute(forecast.predicted_peak),model:forecast.model,confidence:numeric(forecast.confidence)?`${Math.round(forecast.confidence*100)}%`:"—"};
  }

  // Keep a saved OFF value on its own coast interval; related: runtime.py, storage.py, test_history_frontend.cjs.
  savedPredictionSeries() {
    const attrs=this.selectedState()?.attributes || {}, unit=this._hass?.config?.unit_system?.temperature || "°C";
    const absolute=value=>unit==="°F"?value*1.8+32:value;
    const off=attrs.last_off_prediction, saved=attrs.last_cooling_prediction, peak=off?.predictions?.curve;
    const offTime = Number.isFinite(off?.off_at) ? off.off_at * 1000 : null;
    const nextOn = offTime === null ? null : this.historyRows.find(row => row.time > offTime && row.heater === true);
    const coastStart = Math.max(this.historyStart, offTime ?? this.historyStart);
    // Until Recorder catches up, do not extend an old OFF forecast through a known current ON state.
    const coastEnd = nextOn ? Math.min(nextOn.time, this.historyEnd) : (attrs.heater_confirmed_on === true ? null : this.historyEnd);
    const reference = offTime !== null && Number.isFinite(peak) && Number.isFinite(coastEnd) && coastEnd > coastStart
      ? {model:afhForecastModel(off),points:[{time:coastStart,value:absolute(peak)}, {time:coastEnd,value:absolute(peak)}]} : null;
    let cooling=null;
    if(saved?.status==="ready" && Number.isFinite(saved.peak_at) && Number.isFinite(saved.temperature)
        && Array.isArray(saved.trajectory) && saved.trajectory.length>=2 && saved.trajectory.length<=301
        && saved.trajectory.every((point,index)=>Array.isArray(point)&&point.length===2&&point[0]===index*5&&Number.isFinite(point[1]))) {
      const points=saved.trajectory.map(point=>({time:saved.peak_at*1000+point[0]*60000,value:absolute(saved.temperature+point[1])}));
      if(points.at(-1).time>=this.historyStart)cooling={points};
    }
    return {reference,cooling};
  }

  drawHistory() {
    const root = this.shadowRoot;
    const unit = this._hass?.config?.unit_system?.temperature || "°C";
    const forecast=this.displayedForecast();
    // Overlay committed learning independently of OFF forecasts; related: curve_api.py, climate.py.
    // These Peak models have no time-temperature heating path; related: curve_api.py.
    const learned=null;
    const {reference,cooling}=this.savedPredictionSeries();
    const savedSeries=[reference,cooling].filter(Boolean);
    const attrs = this.selectedState()?.attributes || {};
    const heating = attrs.heater_confirmed_on === true;
    const livePeak = heating && Number.isFinite(attrs.off_prediction?.predicted_peak)
      ? {value:attrs.off_prediction.predicted_peak,model:afhForecastModel(attrs.off_prediction)} : null;
    const liveModel = AFH_OFF_MODEL_LABELS[attrs.active_off_model];
    // Plot the retained plan as a reference for the live decision; related: runtime.py, climate.py.
    const planned = heating && Number.isFinite(attrs.runtime_off_plan?.planned_off_at)
      ? attrs.runtime_off_plan.planned_off_at * 1000 : null;
    const holdReason = heating ? ({BELOW_MEASURED_RUNTIME:"실측 최소 가동시간 대기",
      INSUFFICIENT_DURATION_SUPPORT:"가동시간 양쪽의 유사 회차 부족",
      INSUFFICIENT_HYBRID_EVIDENCE:"가동합산 예측 근거 부족"})[attrs.hybrid_control_support?.reason] : null;
    const lastStop = attrs.last_off_prediction;
    const messages = {idle:this._hass?.connection?.connected===false?"HA 연결이 끊어져 이력을 표시할 수 없습니다.":"표시할 항목을 선택해 주세요.",loading:"이력을 불러오는 중입니다.",empty:"이 기간에 저장된 Climate 이력이 없습니다.",error:"이력을 조회할 수 없습니다. HA History·Recorder 설정과 조회 권한을 확인해 주세요."};
    root.querySelectorAll(".history-notice").forEach(notice => {notice.textContent = messages[this.historyStatus] || "";notice.hidden = !notice.textContent;});
    root.querySelectorAll(".history-refresh").forEach(button => {button.disabled = !this.historyKey || this.historyStatus === "loading";});
    root.querySelectorAll(".history-chart").forEach(chart => {
      // HA pushes unrelated states too; retain SVG nodes until plot inputs change.
      // Related: renderState, loadHistory and test_history_frontend.cjs.
      if(this.historyStatus==="loading" && chart.firstChild)return;
      const signature=JSON.stringify([this.historyKey,this.historyStatus,this.historyRows,this.historyStart,this.historyEnd,forecast,learned,savedSeries,attrs.last_peak_comparison,heating,liveModel,livePeak,planned,holdReason,lastStop?.off_at,lastStop?.advance_minutes,unit,this._hass?.config?.time_zone,chart.clientWidth]);
      if(chart.plotSignature===signature)return;
      chart.plotSignature=signature;
      chart.replaceChildren();
      chart.parentElement.querySelector(".graph-detail").textContent = "기록된 값은 다음 보고까지 유지해 표시합니다. 히터 확인 상태는 실제 열공급 측정값이 아닙니다.";
      if ((!forecast && !savedSeries.length && (this.historyStatus !== "ready" || !this.historyRows.length)) || !this.historyStart || chart.clientWidth < 100) return;
      const width = chart.clientWidth, height = 285;
      const left = 55, right = width-12, top = 25, bottom = 195;
      const rows = this.historyRows;
      const numbers = [...rows.flatMap(row => [row.current,row.target]).filter(value => value !== null),...[forecast,...savedSeries].flatMap(item=>item?item.points.map(point=>point.value):[])];
      let low = numbers.length ? numbers.reduce((a,b)=>Math.min(a,b),Infinity) : 0;
      let high = numbers.length ? numbers.reduce((a,b)=>Math.max(a,b),-Infinity) : 1;
      const padding = Math.max((high-low)*.15,.3); low-=padding; high+=padding;
      const plotEnd=Math.max(this.historyEnd,forecast?.points.at(-1).time||0,cooling?.points.at(-1).time||0);
      const x = time => left+(time-this.historyStart)/(plotEnd-this.historyStart)*(right-left);
      const y = value => bottom-(value-low)/(high-low)*(bottom-top);
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns,"svg");
      svg.setAttribute("viewBox",`0 0 ${width} ${height}`);svg.setAttribute("role","img");svg.setAttribute("aria-label",`기록된 실내 온도, 목표온도와 히터 ON 확인 구간 (${unit})`);
      const add = (tag, attrs, text) => {const node = document.createElementNS(ns,tag);Object.entries(attrs).forEach(([key,value]) => node.setAttribute(key,value));if(text!==undefined)node.textContent=text;svg.append(node);return node;};
      const clip=document.createElementNS(ns,"clipPath");clip.id="prediction-plot-clip";
      const clipRect=document.createElementNS(ns,"rect");
      for(const [key,value] of Object.entries({x:left,y:top,width:right-left,height:bottom-top}))clipRect.setAttribute(key,value);
      clip.append(clipRect);svg.append(clip);
      add("text",{x:left,y:15},numbers.length?`온도 (${unit})`:"유효한 온도 기록 없음");
      if(numbers.length)for (let i=0;i<4;i++) {const value=low+(high-low)*i/3;add("path",{class:"grid",d:`M${left} ${y(value)}H${right}`});add("text",{x:left-7,y:y(value)+4,"text-anchor":"end"},value.toFixed(1));}
      const timeLabel = time => new Intl.DateTimeFormat("ko-KR",{timeZone:this._hass?.config?.time_zone || "Asia/Seoul",hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(time));
      const showPlan = planned !== null && planned >= this.historyStart && planned <= plotEnd;
      if (showPlan) {
        const position = x(planned);
        add("line",{x1:position,x2:position,y1:top,y2:238,stroke:"var(--secondary-text-color,#657588)",
          "stroke-dasharray":"3 4","data-series":"initial-stop-plan"});
        add("text",{x:position,y:254,"text-anchor":position > (left+right)/2 ? "end" : "start"},"초기 예약");
      }
      const ticks = width<420 ? 3 : 5;
      for(let i=0;i<ticks;i++){const time=this.historyStart+(plotEnd-this.historyStart)*i/(ticks-1);add("text",{x:x(time),y:272,"text-anchor":i===0?"start":i===ticks-1?"end":"middle"},timeLabel(time));}
      add("text",{x:left,y:218},"히터 확인");
      for (let i=0;i<rows.length;i++) {
        const row=rows[i], next=rows[i+1]?.time ?? this.historyEnd;
        add("rect",{x:x(row.time),y:226,width:Math.max(0,x(next)-x(row.time)),height:12,fill:row.heater===true?"var(--warning-color, #ed8a3b)":"var(--divider-color, #e1e6ec)",opacity:row.heater===null ? .2 : row.heater ? .6 : .35,"data-heater":row.heater===null?"unknown":String(row.heater)});
      }
      for(const key of ["current","target"]){
        let d="", previous=null;
        rows.forEach(row=>{const value=row[key];if(value===null){if(previous!==null)d+=`H${x(row.time)}`;previous=null;return;}d+=previous===null?`M${x(row.time)} ${y(value)}`:`H${x(row.time)}V${y(value)}`;previous=value;});
        if(previous!==null)d+=`H${x(this.historyEnd)}`;
        add("path",{class:key==="current"?"actual":"target",d,"data-series":key});
      }
      if(forecast){
        const d=forecast.points.map((point,index)=>`${index?"L":"M"}${x(point.time)} ${y(point.value)}`).join("");
        add("path",{d,fill:"none",stroke:"var(--warning-color, #ed8a3b)","stroke-width":2,"stroke-dasharray":"6 4","data-series":"forecast"});
        chart.parentElement.querySelector(".graph-detail").textContent=`점선: 지금 OFF 시 잔열 예측 · ${forecast.model==="curve"?"커브":"기본"} · Peak ${forecast.peak.toFixed(1)} ${unit} · 신뢰도 ${forecast.confidence}`;
      }
      if(learned){
        const d=learned.points.map((point,index)=>`${index?"L":"M"}${x(point.time)} ${y(point.value)}`).join("");
        add("path",{d,fill:"none",stroke:"var(--info-color, #039be5)","stroke-width":2,"stroke-dasharray":"3 4","data-series":"learned-preview"});
        chart.parentElement.querySelector(".graph-detail").textContent+=(forecast?" · ":" ")+`파란 점선: 학습 커브 기준 예상 온도 · 신뢰도 ${learned.confidence} · 과거 OFF 이후 잔열 구간도 포함`;
      }
      // Peak is horizontal because arrival time is unknown; Cooling is a saved learned path.
      for(const [series,name,color] of [[reference,"peak-reference","var(--warning-color, #ed8a3b)"],[cooling,"cooling-prediction","var(--info-color, #039be5)"]]) {
        if(!series)continue;
        const d=series.points.map((point,index)=>`${index?"L":"M"}${x(point.time)} ${y(point.value)}`).join("");
        add("path",{d,fill:"none",stroke:color,"stroke-width":2,"stroke-dasharray":"5 4","data-series":name,"clip-path":"url(#prediction-plot-clip)"});
      }
      const comparison=attrs.last_peak_comparison;
      const absolute=value=>unit==="°F"?value*1.8+32:value;
      const referenceModel = AFH_OFF_MODEL_LABELS[reference?.model];
      let summary=reference?`OFF 당시 예상 Peak ${reference.points[0].value.toFixed(2)} ${unit}${referenceModel?` (${referenceModel})`:""} · 수평 기준선 (도달 시각 예측 없음)` : "이 구간에 표시할 이전 OFF 예측 기준선 없음";
      if(forecast)summary+=` · 지금 OFF 시 잔열 예측 Peak ${forecast.peak.toFixed(1)} ${unit} · 신뢰도 ${forecast.confidence}`;
      else if(livePeak)summary+=` · 이번 난방의 현재 정지 예측 ${absolute(livePeak.value).toFixed(2)} ${unit}${AFH_OFF_MODEL_LABELS[livePeak.model]?` (${AFH_OFF_MODEL_LABELS[livePeak.model]})`:""}`;
      else if(heating && liveModel)summary+=` · 이번 난방 (${liveModel})의 정지 예측값은 아직 없습니다.`;
      if (planned !== null) summary+=` · 초기 예약 ${timeLabel(planned)} (비교 기준)`;
      if (holdReason) summary+=` · 가동합산 보류 (${holdReason})`;
      if (Number.isFinite(lastStop?.off_at) && Number.isFinite(lastStop.advance_minutes)
          && lastStop.off_at * 1000 >= this.historyStart && lastStop.off_at * 1000 <= this.historyEnd) {
        const difference = Math.abs(lastStop.advance_minutes).toFixed(1);
        summary += Number(difference) === 0 ? " · 마지막 정지 요청은 초기 예약과 동일" :
          ` · 마지막 정지 요청은 초기 예약보다 ${difference}분 ${lastStop.advance_minutes > 0 ? "일찍" : "늦게"}`;
      }
      if(Number.isFinite(comparison?.predictions?.curve) && Number.isFinite(comparison?.actual_peak)){
        const difference=(comparison.actual_peak-comparison.predictions.curve)*(unit==="°F"?1.8:1);
        const comparisonModel = AFH_OFF_MODEL_LABELS[comparison.off_model];
        const differentRound = Number.isFinite(comparison.off_at) && Number.isFinite(attrs.last_off_prediction?.off_at)
          && Math.abs(comparison.off_at-attrs.last_off_prediction.off_at)>30;
        summary+=` · ${differentRound?"이전 회차 ":""}확정 예상 Peak ${absolute(comparison.predictions.curve).toFixed(2)} ${unit}${comparisonModel?` (${comparisonModel})`:""} · 실제 Peak ${absolute(comparison.actual_peak).toFixed(2)} ${unit} · 실제−예상 ${difference.toFixed(2)} ${unit}`;
      }
      summary+=cooling?" · 파란 점선: 최고점 확정 시 저장한 공통 냉각 예측 (연속 학습 구간만 표시)":" · 공통 냉각 예측 근거 부족 또는 최고점 확정 대기";
      chart.parentElement.querySelector(".graph-detail").textContent=summary;
      const legend=chart.parentElement.querySelector(".graph-legend");
      if(legend)legend.textContent="실내 온도 · 목표온도 · 히터 ON 확인 · 주황 점선: 이전 OFF 예측 (다음 가동 전까지) · 파란 점선: 저장한 공통 냉각 예측"
        +(showPlan?" · 세로 점선: 초기 정지 예약":"");
      const guide=add("line",{x1:left,x2:left,y1:top,y2:240,stroke:"var(--secondary-text-color, #657588)",visibility:"hidden"});
      const show = event => {
        const rect=svg.getBoundingClientRect();const pointer=Math.max(left,Math.min(right,(event.clientX-rect.left)*width/rect.width));
        const time=this.historyStart+(pointer-left)/(right-left)*(plotEnd-this.historyStart);
        let lo=0,hi=rows.length;while(lo<hi){const mid=(lo+hi)>>1;if(rows[mid].time<=time)lo=mid+1;else hi=mid;}const row=rows[lo-1];
        guide.setAttribute("x1",pointer);guide.setAttribute("x2",pointer);guide.setAttribute("visibility","visible");
        const temperature = value => value===null||value===undefined?"확인 불가":`${value.toFixed(1)} ${unit}`;
        let predicted=null;
        let cooled=null;
        if(cooling && time>=cooling.points[0].time && time<=cooling.points.at(-1).time){
          const index=cooling.points.findIndex(point=>point.time>=time),end=cooling.points[index],start=cooling.points[Math.max(0,index-1)];
          cooled=end.time===start.time?end.value:start.value+(end.value-start.value)*(time-start.time)/(end.time-start.time);
        }
        let reference=null;
        if(learned && time>=learned.points[0].time && time<=learned.points.at(-1).time){
          const index=learned.points.findIndex(point=>point.time>=time),end=learned.points[index],start=learned.points[Math.max(0,index-1)];
          reference=end.time===start.time?end.value:start.value+(end.value-start.value)*(time-start.time)/(end.time-start.time);
        }
        if(forecast && time>=forecast.points[0].time && time<=forecast.points.at(-1).time){
          const index=forecast.points.findIndex(point=>point.time>=time),end=forecast.points[index],start=forecast.points[Math.max(0,index-1)];
          predicted=end.time===start.time?end.value:start.value+(end.value-start.value)*(time-start.time)/(end.time-start.time);
        }
        chart.parentElement.querySelector(".graph-detail").textContent = `${summary} · ${timeLabel(time)} · 실내 ${temperature(time<=this.historyEnd?row?.current:null)} · 목표 ${temperature(time<=this.historyEnd?row?.target:null)} · 히터 ${time>this.historyEnd?"예측 구간":row?.heater===true?"ON 확인":row?.heater===false?"OFF 확인":"확인 불가"}${predicted===null?"":` · 지금 OFF 시 잔열 예측 ${temperature(predicted)}`}${cooled===null?"":` · 저장한 공통 냉각 예측 ${temperature(cooled)}`}`;
      };
      svg.addEventListener("pointermove",show);svg.addEventListener("pointerdown",show);
      chart.append(svg);
    });
  }

  // Resolve the current registry ID at click time, never target raw heater switches.
  // Related: climate.py, controller.py validation and HA Climate service metadata.
  selectedState() {
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    return entry && this._hass?.states?.[entry.entity_id];
  }

  // Pointer gestures modify a draft and commit once on release through Climate services.
  // Related: climate.py temperature bounds/steps and sendCommand's state/busy validation.
  setupTemperatureArcs() {
    this.shadowRoot.querySelectorAll(".temperature-arc").forEach(svg => {
      const controls = svg.closest(".controls");
      let gesture;
      const context = () => `${this.generation}:${this.selectedEntry}:${this._hass?.config?.unit_system?.temperature || "°C"}`;
      const valid = () => gesture && gesture.context === context() && !controls.temperatureDisabled;
      const update = event => {
        const point = new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse());
        let angle = Math.atan2(point.y-162,point.x-160)*180/Math.PI;
        if (angle < 0) angle += 360;
        if (angle < 142.2) angle += 360;
        if (angle > 397.8) angle = angle < 450 ? 397.8 : 142.2;
        const attrs = this.selectedState().attributes;
        const raw = attrs.min_temp+(angle-142.2)/255.6*(attrs.max_temp-attrs.min_temp);
        const rounded = attrs.min_temp+Math.round((raw-attrs.min_temp)/this.targetStep(attrs))*this.targetStep(attrs);
        this.targetDraft = String(Math.round(Math.max(attrs.min_temp,Math.min(attrs.max_temp,rounded))*1000)/1000);
        this.targetDirty = true;
        this.renderState();
      };
      svg.addEventListener("pointerdown", event => {
        if (event.button !== 0 || controls.temperatureDisabled) return;
        const p = new DOMPoint(event.clientX,event.clientY).matrixTransform(svg.getScreenCTM().inverse());
        if (Math.abs(Math.hypot(p.x-160,p.y-162)-124)>30) return;
        gesture = {context:context(),draft:this.targetDraft,dirty:this.targetDirty,pointer:event.pointerId};
        svg.setPointerCapture(event.pointerId);
        update(event);
      });
      svg.addEventListener("pointermove", event => {if (valid() && gesture.pointer === event.pointerId) update(event);});
      svg.addEventListener("pointerup", event => {
        if (!gesture || gesture.pointer !== event.pointerId) return;
        const commit = valid(); gesture = null;
        if (commit) this.sendCommand({command:"temperature"});
      });
      const cancel = () => {
        if (valid()) {this.targetDraft=gesture.draft;this.targetDirty=gesture.dirty;}
        gesture=null;this.renderState();
      };
      svg.addEventListener("pointercancel",cancel);
      svg.addEventListener("lostpointercapture",cancel);
    });
  }

  targetStep(attrs) {
    return typeof attrs.target_temp_step === "number" && Number.isFinite(attrs.target_temp_step) && attrs.target_temp_step > 0 ? attrs.target_temp_step : 0.1;
  }

  // Read a config-entry-owned diagnostic sensor state; related: sensor.py, diagnostics.py.
  diagnosticSensorValue(key) {
    // Read individual phases from the combined sensor; related: sensor.py and diagnostics.py.
    const sensor = this.diagnosticSensor("prediction_status");
    if (sensor && !sensor.unavailable && sensor.state?.attributes?.[key] != null) {
      return sensor.state.attributes[key];
    }
    const legacy = key === "prediction_status" ? sensor : this.diagnosticSensor(key);
    return legacy && !legacy.unavailable ? legacy.value : null;
  }

  diagnosticSensor(key) {
    const climate = this.registry.find(entry => entry.unique_id === this.selectedEntry);
    if (!climate?.config_entry_id) return null;
    const diagnostic = (this.sensorRegistry || []).find(entry => entry.config_entry_id === climate.config_entry_id
      && entry.unique_id === `${climate.config_entry_id}_${key}`);
    const disabled = (this.allSensorRegistry || []).some(entry => entry.config_entry_id === climate.config_entry_id
      && entry.unique_id === `${climate.config_entry_id}_${key}` && entry.disabled_by);
    const state = diagnostic ? this._hass?.states?.[diagnostic.entity_id] : null;
    const value = state?.state;
    return {entry:diagnostic || null,disabled,state,value:value && !["unknown","unavailable"].includes(value) ? value : null,unavailable:!state || ["unknown","unavailable"].includes(value)};
  }

  // Match each prediction setting by its registry domain, unique ID and config entry.
  // Related: switch.py, time.py, number.py.
  selector(kind) {
    const setting = {prediction_mode:["switch","prediction_on"],sunrise_saving:["switch","sunrise_saving"],
      sunrise_start:["time","sunrise_start"],sunrise_end:["time","sunrise_end"],
      peak_limit:["number","peak_observation_hours"]};
    if (!Object.hasOwn(setting, kind)) return null;
    const [domain, key] = setting[kind];
    const climate = this.registry.find(entry => entry.unique_id === this.selectedEntry);
    if (!climate?.config_entry_id) return null;
    const matches = (this.settingRegistry || []).filter(entry => entry.config_entry_id === climate.config_entry_id
      && entry.entity_id.startsWith(`${domain}.`)
      && entry.unique_id === `${climate.config_entry_id}_${key}`);
    if (matches.length !== 1) return null;
    const entry = matches[0], state = this._hass?.states?.[entry.entity_id];
    if (!state || ["unknown", "unavailable"].includes(state.state)) return null;
    return {entry, state, domain};
  }

  renderControls(state, unavailable, unit) {
    const attrs = state?.attributes || {};
    const key = `${this.selectedEntry}:${unit}`;
    if (this.draftKey !== key) {
      this.draftKey = key;
      this.targetDirty = false;
      this.commandMessage = "";
      this.shadowRoot.querySelectorAll("[data-sunrise-time], [data-peak-limit]").forEach(input => delete input.dataset.dirty);
    }
    if (!this.targetDirty) this.targetDraft = typeof attrs.temperature === "number" && Number.isFinite(attrs.temperature) ? String(attrs.temperature) : "";
    const blocked = unavailable || this.commandBusy || this.registryStatus !== "ready" || this._hass?.connection?.connected === false;
    const validRange = Number.isFinite(attrs.min_temp) && Number.isFinite(attrs.max_temp) && attrs.min_temp <= attrs.max_temp;
    this.shadowRoot.querySelectorAll(".controls").forEach(controls => {
      controls.querySelector(".target-unit").textContent = unit;
      controls.temperatureDisabled = blocked || !validRange || !(attrs.supported_features & 1) || this.targetDraft === "";
      const output = controls.querySelector(".dial-target");
      output.value = unavailable || this.targetDraft === "" ? "—" : Number(this.targetDraft).toFixed(1);
      const draft = Number(this.targetDraft);
      const drawable = !controls.temperatureDisabled && Number.isFinite(draft) && attrs.max_temp > attrs.min_temp;
      const fraction = drawable ? Math.max(0,Math.min(1,(draft-attrs.min_temp)/(attrs.max_temp-attrs.min_temp))) : 0;
      const angle = (142.2+fraction*255.6)*Math.PI/180;
      controls.querySelector(".temperature-arc").setAttribute("aria-disabled",String(controls.temperatureDisabled));
      controls.querySelector(".arc-value").setAttribute("stroke-dasharray",`${fraction*100} 100`);
      controls.querySelectorAll(".arc-handle,.arc-hit").forEach(dot => {
        dot.setAttribute("cx",160+124*Math.cos(angle));dot.setAttribute("cy",162+124*Math.sin(angle));
        dot.style.display = drawable ? "" : "none";
      });
      controls.querySelector(".dial-current span").textContent = !unavailable && typeof attrs.current_temperature === "number" && Number.isFinite(attrs.current_temperature) ? `${attrs.current_temperature.toFixed(1)} ${unit}` : "—";
      // Show only confirmed heater status below the dial; related: climate.py heater_confirmed_on.
      controls.querySelector(".dial-status").textContent = unavailable ? "사용할 수 없음" : attrs.heater_confirmed_on === true ? "난방 ON 확인" : attrs.heater_confirmed_on === false ? "난방 OFF 확인" : "히터 상태 확인 불가";
      controls.classList.toggle("heating",!unavailable && attrs.heater_confirmed_on === true);
      controls.querySelectorAll("button[data-adjust]").forEach(button => {
        button.disabled = blocked || controls.temperatureDisabled || (button.dataset.adjust === "-1" ? draft <= attrs.min_temp : draft >= attrs.max_temp);
      });
      const modes = controls.querySelector("[data-mode-selector]");
      const modeOptions = {off:"OFF",heat:"HEAT",auto:"AUTO"};
      // Preserve native picker options across HA updates; related: test_panel_frontend.cjs.
      const modeSignature = JSON.stringify(attrs.hvac_modes || []);
      if (modes.dataset.options !== modeSignature) {
        modes.replaceChildren(...(attrs.hvac_modes || []).map(mode => new Option(modeOptions[mode] || mode, mode)));
        modes.dataset.options = modeSignature;
      }
      const modeValue = unavailable ? "" : state.state;
      if (modes.value !== modeValue) modes.value = modeValue;
      modes.disabled = blocked || !attrs.hvac_modes?.length;
      const presets = controls.querySelector("[data-preset-selector]");
      const presetOptions = {home:"재실",away:"외출"};
      const presetSignature = JSON.stringify(attrs.preset_modes || []);
      if (presets.dataset.options !== presetSignature) {
        presets.replaceChildren(...(attrs.preset_modes || []).map(preset => new Option(presetOptions[preset] || preset, preset)));
        presets.dataset.options = presetSignature;
      }
      const presetValue = unavailable ? "" : attrs.preset_mode || "";
      if (presets.value !== presetValue) presets.value = presetValue;
      presets.disabled = blocked || !attrs.preset_modes?.length;
      controls.querySelectorAll("[data-selector]").forEach(select => {
        const sibling = this.selector(select.dataset.selector);
        select.checked = sibling?.state.state === "on";
        select.disabled = blocked || sibling?.domain !== "switch";
      });
      const sunrise = controls.querySelector(".sunrise-settings");
      // Keep local edits through HA state updates; related: number.py, time.py.
      const limit = this.selector("peak_limit")?.state;
      const limitInput = controls.querySelector("[data-peak-limit]");
      limitInput.min = limit?.attributes?.min ?? 1;
      limitInput.max = limit?.attributes?.max ?? 12;
      limitInput.step = limit?.attributes?.step ?? 1;
      if (!limitInput.dataset.dirty) limitInput.value = limit?.state ?? "";
      limitInput.disabled = blocked || !limit;
      const savingSwitch = this.selector("sunrise_saving");
      sunrise.hidden = typeof attrs.sunrise_saving_enabled !== "boolean" && !savingSwitch;
      const active = !unavailable && attrs.sunrise_saving_active === true;
      const status = sunrise.querySelector(".sunrise-status");
      status.dataset.active = String(active);
      status.textContent = unavailable ? "확인 불가" : active ? "적용 중"
        : (savingSwitch ? savingSwitch.state.state === "on" : attrs.sunrise_saving_enabled) ? "예약 대기" : "꺼짐";
      sunrise.querySelectorAll("[data-sunrise-time]").forEach(input => {
        const sibling = this.selector(input.dataset.sunriseTime);
        const value = sibling?.state.state || "";
        if (!input.dataset.dirty && input.value !== value) input.value = value;
        input.disabled = blocked || sibling?.domain !== "time";
        sunrise.querySelector(`[data-save-sunrise="${input.dataset.sunriseTime}"]`).disabled = input.disabled;
      });
      // Omit the redundant disabled label below settings; related: climate.py start_prediction.
      const startInfo = controls.querySelector(".start-prediction-info");
      startInfo.hidden = !unavailable && attrs.start_prediction?.status === "disabled";
      startInfo.textContent = startInfo.hidden ? "" : afhStartPredictionText(unavailable ? null : attrs.start_prediction, unit);
      controls.querySelector(".command-message").textContent = this.commandBusy ? "요청 처리 중…" : this.commandMessage;
    });
  }

  async sendCommand(data) {
    const entry = this.registry.find(item => item.unique_id === this.selectedEntry);
    const state = this.selectedState();
    if (this.commandBusy || !this.isConnected || this.registryStatus !== "ready" || !entry || !state || ["unknown", "unavailable"].includes(state.state) || this._hass?.connection?.connected === false) return;
    const attrs = state.attributes || {};
    let service, payload, domain = "climate", target = entry.entity_id;
    if (data.command === "temperature") {
      const temperature = Number(this.targetDraft);
      if (!(attrs.supported_features & 1) || this.targetDraft === "" || !Number.isFinite(temperature) || !Number.isFinite(attrs.min_temp) || !Number.isFinite(attrs.max_temp) || temperature < attrs.min_temp || temperature > attrs.max_temp) {
        this.commandMessage = "허용 범위 안의 목표온도를 입력해 주세요.";
        this.renderState();
        return;
      }
      service = "set_temperature"; payload = {temperature};
    } else if (data.command === "mode" && attrs.hvac_modes?.includes(data.mode)) {
      service = "set_hvac_mode"; payload = {hvac_mode:data.mode};
    } else if (data.command === "preset" && attrs.preset_modes?.includes(data.preset)) {
      service = "set_preset_mode"; payload = {preset_mode:data.preset};
    } else if (data.command === "select") {
      const sibling = this.selector(data.kind);
      if (sibling?.domain !== "switch" || !["on", "off"].includes(data.option)) return;
      target = sibling.entry.entity_id;
      domain = "switch"; service = data.option === "on" ? "turn_on" : "turn_off"; payload = {};
    } else if (data.command === "sunrise_time") {
      const sibling = this.selector(data.kind);
      if (sibling?.domain !== "time" || typeof data.value !== "string"
          || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(data.value)) return;
      target = sibling.entry.entity_id;
      domain = "time"; service = "set_value"; payload = {time:data.value};
    } else if (data.command === "peak_limit") {
      const sibling = this.selector("peak_limit");
      const {min = 1, max = 12} = sibling?.state.attributes ?? {};
      if (!sibling || !Number.isInteger(data.value) || data.value < min || data.value > max) {
        this.commandMessage = `최고점 관측 시간 한도를 ${min}~${max}시간 범위의 정수로 입력해 주세요.`;
        this.renderState();
        return;
      }
      target = sibling.entry.entity_id;
      domain = "number"; service = "set_value"; payload = {value:data.value};
    } else return;
    const generation = this.generation;
    this.commandBusy = true;
    this.commandMessage = "";
    this.renderState();
    let timeout;
    try {
      await Promise.race([
        this._hass.callService(domain, service, {...payload, entity_id:target}),
        new Promise((resolve, reject) => {timeout = setTimeout(() => reject(new Error("timeout")), 15000);}),
      ]);
      if (generation !== this.generation || entry.unique_id !== this.selectedEntry) return;
      if (data.command === "temperature") this.targetDirty = false;
      if (data.input) delete data.input.dataset.dirty;
      this.commandMessage = "요청을 처리했습니다. 실제 상태는 HA 보고값으로 표시됩니다.";
    } catch (error) {
      if (generation !== this.generation || entry.unique_id !== this.selectedEntry) return;
      this.commandMessage = error?.message === "timeout" ? "응답 확인 시간이 지났습니다. 상태를 확인해 주세요." : "요청에 실패했습니다. 권한과 기기 상태를 확인해 주세요.";
    } finally {
      clearTimeout(timeout);
      if (generation === this.generation) {if(data.command === "temperature")this.targetDirty=false;this.commandBusy = false; this.renderState();}
    }
  }

  // HA supplies responsive layout state; related: panel.py custom-panel registration.
  set narrow(value) {
    this.toggleAttribute("narrow", Boolean(value));
  }

  selectTab(name) {
    this.activeTab = name;
    this.shadowRoot.querySelectorAll("[role=tab]").forEach((tab) => {
      const selected = tab.dataset.tab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    });
    this.shadowRoot.querySelectorAll("[role=tabpanel]").forEach((panel) => {
      panel.hidden = panel.id !== name;
    });
    this.drawHistory();
    this.drawLearning();
    if(name==="learning" && this.cyclesStatus==="idle")this.loadCycles();
    if(["dashboard","prediction"].includes(name))this.syncPredictionHistory();
  }
}

if (!customElements.get("adaptive-floor-heating-panel")) {
  customElements.define("adaptive-floor-heating-panel", AdaptiveFloorHeatingPanel);
}

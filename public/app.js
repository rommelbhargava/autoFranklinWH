let latestConfig = null;
let latestPlan = null;
let latestForecast = null;
let latestSchedule = null;
let selectedDay = null;
let chartHistoryData = null;
let controlsLocked = localStorage.getItem('controlsLocked') !== 'false';
let uiTheme = localStorage.getItem('uiTheme') || 'dark';
let weatherCollapsed = localStorage.getItem('weatherCollapsed') === 'true';
let showLogicChart = localStorage.getItem('showLogicChart') !== 'false';
let dagPositions = JSON.parse(localStorage.getItem('dagNodePositions') || '{}');

const SERIES_META = [
  { key: 'load', label: 'Load (kW)', color: '#38bdf8', axis: 'kw', enabled: true },
  { key: 'prevLoad', label: 'Prev Day Load (kW)', color: '#94a3b8', axis: 'kw', dashed: true, enabled: true },
  { key: 'solar', label: 'Solar (kW)', color: '#ff9f0a', axis: 'kw', enabled: true },
  { key: 'grid', label: 'Grid Buy (kW)', color: '#ff453a', axis: 'kw', enabled: true },
  { key: 'soc', label: 'Battery SoC (%)', color: '#30d158', axis: 'soc', enabled: true },
  { key: 'prevSoc', label: 'Prev Day SoC (%)', color: '#64748b', axis: 'soc', dashed: true, enabled: false },
  { key: 'forecastSoc', label: 'Forecasted SoC (%)', color: '#a78bfa', axis: 'soc', dashed: true, enabled: true }
];

function setNested(obj, dottedPath, value) {
  const parts = dottedPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    cur[parts[i]] = cur[parts[i]] || {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function getNested(obj, dottedPath) {
  return dottedPath.split('.').reduce((acc, part) => (acc ? acc[part] : undefined), obj);
}

function applyTheme() {
  const isLight = uiTheme === 'light';
  document.body.classList.toggle('theme-light', isLight);
  const btn = document.getElementById('btnTheme');
  if (btn) {
    btn.textContent = isLight ? '☀️ Light' : '🌙 Dark';
  }
}

function applyLockState() {
  const slideBox = document.getElementById('slideUnlockBox');
  const slideRange = document.getElementById('slideUnlockRange');
  const btn = document.getElementById('btnLock');
  if (slideBox) slideBox.hidden = !controlsLocked;
  if (slideRange && controlsLocked) slideRange.value = '0';
  if (btn) btn.hidden = controlsLocked;
  const sunsetSlider = document.getElementById('sunsetGoalSlider');
  const autoCtrl = document.getElementById('autoControlQuick');
  const holdCtrl = document.getElementById('holdSuperOffPeakQuick');
  const predSel = document.getElementById('predictionModeSelect');
  if (sunsetSlider) sunsetSlider.disabled = controlsLocked;
  if (autoCtrl) autoCtrl.disabled = controlsLocked;
  if (holdCtrl) holdCtrl.disabled = controlsLocked;
  if (predSel) predSel.disabled = controlsLocked;
  document.querySelectorAll('#touScheduleBars input, #touScheduleBars button').forEach((el) => {
    el.disabled = controlsLocked;
  });
}

function populateForm(config) {
  latestConfig = structuredClone(config);
  const form = document.getElementById('configForm');
  for (const el of form.elements) {
    if (!el.name) continue;
    const val = getNested(config, el.name);
    if (el.type === 'checkbox') {
      el.checked = Boolean(val);
    } else if (val !== undefined && val !== null) {
      el.value = val;
    }
  }
  const sunsetVal = config.policy?.sunsetTargetSoc ?? 80;
  const sunsetPinLabel = document.getElementById('sunsetPinLabel');
  const sunsetSlider = document.getElementById('sunsetGoalSlider');
  const sunsetSliderVal = document.getElementById('sunsetGoalSliderVal');
  if (sunsetPinLabel) sunsetPinLabel.textContent = `${sunsetVal}%`;
  if (sunsetSlider) {
    sunsetSlider.value = String(sunsetVal);
    sunsetSlider.style.setProperty('--val', `${sunsetVal}%`);
  }
  if (sunsetSliderVal) sunsetSliderVal.textContent = `${sunsetVal}%`;

  const autoEl = document.getElementById('autoControlQuick');
  if (autoEl) autoEl.checked = Boolean(config.policy?.autoControlEnabled);
  const holdEl = document.getElementById('holdSuperOffPeakQuick');
  if (holdEl) holdEl.checked = Boolean(config.policy?.holdBatteryInSuperOffPeak);
  const predEl = document.getElementById('predictionModeSelect');
  if (predEl) predEl.value = config.policy?.predictionMode || 'formula';
}

async function savePolicyUpdate(mutator) {
  if (!latestConfig) return;
  const payload = structuredClone(latestConfig);
  mutator(payload);
  const res = await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (data.ok) {
    populateForm(data.config);
    await refresh();
  }
}

function renderChartToggles() {
  const container = document.getElementById('chartToggles');
  if (!container) return;
  container.innerHTML = '';
  for (const s of SERIES_META) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `toggle-chip${s.enabled ? ' active' : ''}`;
    btn.innerHTML = `<i style="background:${s.color}"></i>${s.label}`;
    btn.addEventListener('click', () => {
      s.enabled = !s.enabled;
      renderChartToggles();
      drawUnifiedChart();
    });
    container.appendChild(btn);
  }
}

function normalizeHistoryPoints(hist) {
  if (!hist) return [];
  if (Array.isArray(hist.points)) return hist.points;
  if (Array.isArray(hist.hourly)) {
    return hist.hourly.map((h) => ({
      minuteOfDay: Number(h.hour) * 60,
      soc: h.soc,
      homeLoadKw: h.homeLoadKw,
      solarKw: h.solarKw,
      gridImportKw: h.gridImportKw
    }));
  }
  return [];
}

function drawUnifiedChart() {
  const canvas = document.getElementById('unifiedChart');
  if (!canvas || !chartHistoryData) return;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || canvas.parentElement?.clientWidth || 720;
  const height = 290;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const dayPts = normalizeHistoryPoints(chartHistoryData.dayHistory);
  const prevPts = normalizeHistoryPoints(chartHistoryData.prevHistory);
  const forecastPts = (chartHistoryData.forecastCurve || []).map((p) => ({
    minuteOfDay: p.hour * 60,
    val: p.forecastSoc
  }));

  const mapSeries = {
    load: dayPts.map((p) => ({ m: p.minuteOfDay, v: p.homeLoadKw })),
    prevLoad: prevPts.map((p) => ({ m: p.minuteOfDay, v: p.homeLoadKw })),
    solar: dayPts.map((p) => ({ m: p.minuteOfDay, v: p.solarKw })),
    grid: dayPts.map((p) => ({ m: p.minuteOfDay, v: p.gridImportKw })),
    soc: dayPts.map((p) => ({ m: p.minuteOfDay, v: p.soc })),
    prevSoc: prevPts.map((p) => ({ m: p.minuteOfDay, v: p.soc })),
    forecastSoc: forecastPts.map((p) => ({ m: p.minuteOfDay, v: p.val }))
  };

  const activeKwVals = SERIES_META.filter((s) => s.enabled && s.axis === 'kw')
    .flatMap((s) => mapSeries[s.key].map((pt) => pt.v))
    .filter((v) => v !== null && v !== undefined);
  const maxKw = Math.max(4, Math.ceil(Math.max(0, ...activeKwVals)));

  const pad = { top: 14, right: 40, bottom: 26, left: 40 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const xM = (min) => pad.left + (Math.min(1440, Math.max(0, min)) / 1440) * plotW;
  const yKw = (v) => pad.top + plotH - (Math.min(maxKw, Math.max(0, v)) / maxKw) * plotH;
  const ySoc = (v) => pad.top + plotH - (Math.min(100, Math.max(0, v)) / 100) * plotH;

  // Shaded Super Off-Peak buy windows (00:00-06:00 and 10:00-14:00)
  ctx.fillStyle = 'rgba(10, 132, 255, 0.1)';
  ctx.fillRect(xM(0), pad.top, xM(360) - xM(0), plotH);
  ctx.fillRect(xM(600), pad.top, xM(840) - xM(600), plotH);

  // Horizontal grid + Left (kW) & Right (%) axes
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.fillStyle = '#8e98a8';
  ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const kwVal = (maxKw / 4) * i;
    const socVal = 25 * i;
    const y = ySoc(socVal);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.fillText(`${Math.round(kwVal * 10) / 10}kW`, 2, y + 3);
    ctx.fillText(`${socVal}%`, pad.left + plotW + 5, y + 3);
  }

  // Hour ticks
  for (const h of [0, 4, 8, 10, 14, 18, 22]) {
    ctx.fillText(`${String(h).padStart(2, '0')}:00`, xM(h * 60) - 14, height - 6);
  }

  // Draw enabled series
  for (const s of SERIES_META) {
    if (!s.enabled) continue;
    const pts = mapSeries[s.key] || [];
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.axis === 'soc' ? 2.1 : 1.7;
    if (s.dashed) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    let started = false;
    for (const pt of pts) {
      if (pt.v === null || pt.v === undefined || Number.isNaN(pt.v)) {
        started = false;
        continue;
      }
      const x = xM(pt.m);
      const y = s.axis === 'soc' ? ySoc(pt.v) : yKw(pt.v);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    ctx.restore();
  }
}

function getTodayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function loadHistoryDay(dayStr) {
  selectedDay = dayStr;
  document.getElementById('chartDateLabel').textContent = dayStr;
  document.getElementById('btnNextDay').disabled = dayStr >= getTodayIso();
  try {
    const res = await fetch(`/api/history?day=${encodeURIComponent(dayStr)}`);
    if (!res.ok) {
      throw new Error(res.status === 404 ? 'Restart server (node src/server.js) to load older dates.' : `HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data.ok) {
      chartHistoryData = data;
      drawUnifiedChart();
    }
  } catch (err) {
    const canvas = document.getElementById('unifiedChart');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#ff9f0a';
      ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(err.message, 16, 40);
    }
  }
}

function renderCharts(data) {
  const serverToday = data.todayHistory?.day || getTodayIso();
  if (!selectedDay) {
    selectedDay = serverToday;
    document.getElementById('chartDateLabel').textContent = selectedDay;
    document.getElementById('btnNextDay').disabled = selectedDay >= getTodayIso();
  }
  if (selectedDay === serverToday) {
    chartHistoryData = {
      dayHistory: data.todayHistory,
      prevHistory: data.yesterdayHistory,
      forecastCurve: data.forecastCurve
    };
    drawUnifiedChart();
  }
}

function getWeatherSvg(icon) {
  if (icon === 'sun') {
    return `<svg viewBox="0 0 48 48" fill="none"><circle cx="24" cy="24" r="10" fill="#ffd60a"/><g stroke="#ffd60a" stroke-width="2.5" stroke-linecap="round"><line x1="24" y1="4" x2="24" y2="9"/><line x1="24" y1="39" x2="24" y2="44"/><line x1="4" y1="24" x2="9" y2="24"/><line x1="39" y1="24" x2="44" y2="24"/><line x1="9.8" y1="9.8" x2="13.4" y2="13.4"/><line x1="34.6" y1="34.6" x2="38.2" y2="38.2"/><line x1="38.2" y1="9.8" x2="34.6" y2="13.4"/><line x1="13.4" y1="34.6" x2="9.8" y2="38.2"/></g></svg>`;
  }
  if (icon === 'moon') {
    return `<svg viewBox="0 0 48 48" fill="none"><path d="M31.5 31.8A13 13 0 0 1 16.2 16.5a13 13 0 1 0 15.3 15.3Z" fill="#e2e8f0"/></svg>`;
  }
  if (icon === 'partly') {
    return `<svg viewBox="0 0 48 48" fill="none"><circle cx="18" cy="18" r="8" fill="#ffd60a"/><path d="M16 34h17a7 7 0 0 0 .8-13.9A9 9 0 0 0 16.5 22a6 6 0 0 0-.5 12Z" fill="#e2e8f0"/></svg>`;
  }
  if (icon === 'moon-cloud') {
    return `<svg viewBox="0 0 48 48" fill="none"><path d="M22 12a8 8 0 0 0 8 8 8 8 0 1 1-8-8Z" fill="#cbd5e1"/><path d="M14 35h19a6.5 6.5 0 0 0 .6-13 8.5 8.5 0 0 0-16.2 1.8A5.5 5.5 0 0 0 14 35Z" fill="#94a3b8"/></svg>`;
  }
  if (icon === 'rain' || icon === 'storm') {
    return `<svg viewBox="0 0 48 48" fill="none"><path d="M14 30h20a6.5 6.5 0 0 0 .6-13 8.5 8.5 0 0 0-16.2 1.8A5.5 5.5 0 0 0 14 30Z" fill="#94a3b8"/><line x1="18" y1="34" x2="16" y2="40" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/><line x1="25" y1="34" x2="23" y2="40" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/><line x1="32" y1="34" x2="30" y2="40" stroke="#38bdf8" stroke-width="2.5" stroke-linecap="round"/></svg>`;
  }
  return `<svg viewBox="0 0 48 48" fill="none"><path d="M13 33h21a7 7 0 0 0 .7-14 9 9 0 0 0-17.2 2A6 6 0 0 0 13 33Z" fill="#cbd5e1"/></svg>`;
}

function renderLogicFlowchart(data) {
  const container = document.getElementById('logicFlowchart');
  if (!container) return;
  container.hidden = !showLogicChart;
  if (!showLogicChart || !data?.plan) return;
  const { battery, forecast, schedule, plan, config } = data;
  const policy = config?.policy || {};
  const rateKw = Number(policy.maxChargeRateKw ?? 5.0);
  const capKwh = Number(policy.batteryCapacityKwh ?? 13.6);
  const curSoc = Number(battery?.soc ?? 0);
  const targetSoc = Number(plan.activeTargetSoc ?? 0);
  const kwhNeed = Math.max(0, ((targetSoc - curSoc) / 100) * capKwh);
  const minsNeed = Math.round((kwhNeed / Math.max(0.5, rateKw)) * 60 + 10);

  let jitText = 'No Target (0%)';
  if (targetSoc > 0 && plan.windowKey) {
    const [, endStr] = plan.windowKey.split('-');
    const [eh, em] = String(endStr || '14:00').split(':').map(Number);
    const startMins = Math.max(0, (eh || 14) * 60 + (em || 0) - minsNeed);
    const hh = String(Math.floor(startMins / 60)).padStart(2, '0');
    const mm = String(startMins % 60).padStart(2, '0');
    jitText = curSoc < targetSoc ? `Start ${hh}:${mm}` : `Met (${curSoc}%)`;
  }

  const isSuper = schedule?.currentPeriod?.waveType === 4;
  const holdEvOn = Boolean(policy.holdBatteryInSuperOffPeak) || Boolean(plan.evDetected);
  const isCharging = plan.action === 'CHARGE_FROM_GRID';
  const isHoldingEv = plan.action === 'HOLD_BATTERY_GRID_LOAD';
  const isPaused = !plan.plannerActive;

  const baseNodes = [
    {
      id: 'guard',
      x: 10,
      y: 115,
      cls: isPaused ? 'active-warn' : 'active-good',
      title: '1. App Guard',
      val: 'Self-Cons 5%?',
      sub: `Now: ${battery?.workModeLabel || '--'}`
    },
    {
      id: 'paused',
      x: 210,
      y: 18,
      cls: isPaused ? 'active-warn' : '',
      title: 'Paused',
      val: 'Manual Override',
      sub: 'No auto changes'
    },
    {
      id: 'window',
      x: 210,
      y: 148,
      cls: !isPaused ? 'active' : '',
      title: '2. TOU-5 Window',
      val: plan.windowKey || '--',
      sub: targetSoc > 0 ? `Target: ${targetSoc}%` : '0% (Discharge)'
    },
    {
      id: 'solar',
      x: 410,
      y: 68,
      cls: !isPaused && targetSoc > 0 ? (plan.willReachSunsetTargetBySolar ? 'active-good' : 'active-warn') : '',
      title: '3. Solar + Load',
      val: `Proj ${plan.projectedSunsetSoc}% / ${plan.sunsetTargetSoc}%`,
      sub: `Load ${battery?.homeLoadKw ?? '--'}kW · Sol ${forecast?.remainingToSunsetKwh ?? '--'}kWh`
    },
    {
      id: 'evhold',
      x: 410,
      y: 205,
      cls: !isPaused && !isCharging && holdEvOn && isSuper ? 'active' : '',
      title: '4. EV / Super Off-Peak',
      val: plan.evDetected ? 'EV Auto-Detected' : (holdEvOn ? (isSuper ? 'Hold Active' : 'Wait Super Off-Pk') : 'Disabled'),
      sub: `Load ${battery?.homeLoadKw ?? '--'}kW · Super Off-Pk: ${isSuper ? 'YES' : 'NO'}`
    },
    {
      id: 'jit',
      x: 610,
      y: 68,
      cls: !isPaused && targetSoc > 0 && !plan.willReachSunsetTargetBySolar ? 'active' : '',
      title: '5. JIT Timing',
      val: jitText,
      sub: `${kwhNeed.toFixed(1)} kWh @ ${rateKw} kW`
    },
    {
      id: 'act_charge',
      x: 805,
      y: 25,
      cls: isCharging ? 'active-warn' : '',
      title: 'Action',
      val: 'BUY FROM GRID',
      sub: 'Emergency Backup'
    },
    {
      id: 'act_hold',
      x: 805,
      y: 122,
      cls: isHoldingEv ? 'active' : '',
      title: 'Action',
      val: 'HOLD BATTERY',
      sub: `Reserve ${plan.recommendedReserveSoc ?? Math.ceil(curSoc)}% (EV->Grid)`
    },
    {
      id: 'act_normal',
      x: 805,
      y: 218,
      cls: !isPaused && !isCharging && !isHoldingEv ? 'active-good' : '',
      title: 'Action',
      val: plan.action === 'RETURN_TO_NORMAL' ? 'RETURN TO 5%' : 'DISCHARGE / HOLD',
      sub: 'Self-Consumption 5%'
    }
  ];

  const nodes = baseNodes.map((n) => ({
    ...n,
    x: dagPositions[n.id]?.x ?? n.x,
    y: dagPositions[n.id]?.y ?? n.y
  }));

  const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
  const edges = [
    { from: 'guard', to: 'paused', label: 'No', active: isPaused ? 'active-warn' : '' },
    { from: 'guard', to: 'window', label: 'Yes', active: !isPaused ? 'active-good' : '' },
    { from: 'window', to: 'solar', label: 'Target>0', active: !isPaused && targetSoc > 0 ? 'active' : '' },
    { from: 'window', to: 'evhold', label: 'Discharge', active: !isPaused && (targetSoc === 0 || !isCharging) ? 'active' : '' },
    { from: 'solar', to: 'jit', label: 'Short', active: !isPaused && targetSoc > 0 && !plan.willReachSunsetTargetBySolar ? 'active-warn' : '' },
    { from: 'solar', to: 'act_normal', label: 'Solar OK', active: !isPaused && targetSoc > 0 && plan.willReachSunsetTargetBySolar ? 'active-good' : '' },
    { from: 'jit', to: 'act_charge', label: 'Now>=JIT', active: isCharging ? 'active-warn' : '' },
    { from: 'jit', to: 'evhold', label: 'Wait', active: !isPaused && targetSoc > 0 && !isCharging && !plan.willReachSunsetTargetBySolar ? 'active' : '' },
    { from: 'evhold', to: 'act_hold', label: 'Hold EV', active: isHoldingEv ? 'active' : '' },
    { from: 'evhold', to: 'act_normal', label: 'Normal', active: !isPaused && !isCharging && !isHoldingEv ? 'active-good' : '' }
  ];

  const w = 168;
  const h = 68;
  const pathsSvg = edges
    .map((e) => {
      const a = byId[e.from];
      const b = byId[e.to];
      const x1 = a.x + w;
      const y1 = a.y + h / 2;
      const x2 = b.x;
      const y2 = b.y + h / 2;
      const dx = Math.max(30, Math.abs(x2 - x1) * 0.55);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const lx = (x1 + x2) / 2;
      const ly = (y1 + y2) / 2 - 5;
      const marker = e.active === 'active-good' ? 'url(#arr-good)' : e.active === 'active-warn' ? 'url(#arr-warn)' : e.active ? 'url(#arr-act)' : 'url(#arr)';
      return `<path d="${d}" class="dag-edge ${e.active}" marker-end="${marker}"/>` +
        `<text x="${lx}" y="${ly}" text-anchor="middle" class="dag-edge-label ${e.active ? 'active' : ''}">${e.label}</text>`;
    })
    .join('');

  const nodesHtml = nodes
    .map(
      (n) =>
        `<div class="dag-node ${n.cls}" data-node-id="${n.id}" style="left:${n.x}px;top:${n.y}px;">
          <span class="flow-node-title">${n.title}</span>
          <strong class="flow-node-val">${n.val}</strong>
          <span class="flow-node-sub">${n.sub}</span>
        </div>`
    )
    .join('');

  container.innerHTML = `
    <div class="dag-canvas" id="dagCanvas">
      <svg class="dag-svg" viewBox="0 0 980 310">
        <defs>
          <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="rgba(142,152,168,0.45)"/></marker>
          <marker id="arr-act" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#0a84ff"/></marker>
          <marker id="arr-good" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#30d158"/></marker>
          <marker id="arr-warn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="#ff9f0a"/></marker>
        </defs>
        <g id="dagEdgesGroup">${pathsSvg}</g>
      </svg>
      ${nodesHtml}
    </div>
  `;

  const redrawEdges = () => {
    const g = document.getElementById('dagEdgesGroup');
    if (!g) return;
    g.innerHTML = edges
      .map((e) => {
        const a = byId[e.from];
        const b = byId[e.to];
        const x1 = a.x + w;
        const y1 = a.y + h / 2;
        const x2 = b.x;
        const y2 = b.y + h / 2;
        const dx = Math.max(30, Math.abs(x2 - x1) * 0.55);
        const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
        const lx = (x1 + x2) / 2;
        const ly = (y1 + y2) / 2 - 5;
        const marker = e.active === 'active-good' ? 'url(#arr-good)' : e.active === 'active-warn' ? 'url(#arr-warn)' : e.active ? 'url(#arr-act)' : 'url(#arr)';
        return `<path d="${d}" class="dag-edge ${e.active}" marker-end="${marker}"/>` +
          `<text x="${lx}" y="${ly}" text-anchor="middle" class="dag-edge-label ${e.active ? 'active' : ''}">${e.label}</text>`;
      })
      .join('');
  };

  container.querySelectorAll('.dag-node').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      const id = el.dataset.nodeId;
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = byId[id].x;
      const origY = byId[id].y;
      el.setPointerCapture(e.pointerId);

      const onMove = (mv) => {
        const nx = Math.max(0, Math.min(980 - w, Math.round(origX + (mv.clientX - startX))));
        const ny = Math.max(0, Math.min(310 - h, Math.round(origY + (mv.clientY - startY))));
        byId[id].x = nx;
        byId[id].y = ny;
        el.style.left = `${nx}px`;
        el.style.top = `${ny}px`;
        redrawEdges();
      };

      const onUp = () => {
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        dagPositions[id] = { x: byId[id].x, y: byId[id].y };
        localStorage.setItem('dagNodePositions', JSON.stringify(dagPositions));
      };

      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
    });
  });
}

function renderStatus(data) {
  const { battery, schedule, forecast, plan, config, logs } = data;

  const badge = document.getElementById('modeBadge');
  const isLive = config.franklinwh.mode === 'cloud' && config.policy.autoControlEnabled;
  if (isLive) {
    badge.innerHTML = '<i class="live-blink-dot"></i>LIVE';
  } else {
    badge.textContent = config.franklinwh.mode === 'demo' ? 'DEMO • DRY-RUN' : 'DRY-RUN';
  }
  badge.className = `badge ${isLive ? 'badge-live' : 'badge-demo'}`;

  if (battery) {
    const hasSoc = battery.connected && battery.soc !== null;
    document.getElementById('batterySoc').textContent = hasSoc ? `${battery.soc}%` : 'Error';
    document.getElementById('batteryMode').textContent =
      battery.connected ? battery.workModeLabel : (battery.error || 'Disconnected');

    const fill = document.getElementById('batteryMeterFill');
    const bp = Number(battery.batteryPowerKw);
    const sp = Number(battery.solarPowerKw);
    const gp = Number(battery.gridPowerKw);
    const isSolarOrCharging = (Number.isFinite(sp) && sp > 0.05) || (Number.isFinite(bp) && bp < -0.05);
    if (fill) {
      const socVal = hasSoc ? Math.min(100, Math.max(0, Number(battery.soc))) : 0;
      fill.style.width = `${socVal}%`;
      fill.className = `battery-meter-fill${socVal < 20 ? ' soc-low' : socVal < 45 ? ' soc-mid' : ''}${isSolarOrCharging ? ' is-charging' : ''}`;
    }

    document.getElementById('powerSolar').textContent = `${battery.solarPowerKw} kW`;
    document.getElementById('powerLoad').textContent = `${battery.homeLoadKw} kW`;
    const batEl = document.getElementById('powerBattery');
    if (batEl) {
      const tag = Number.isFinite(bp) ? (bp < -0.05 ? ' (Chg)' : bp > 0.05 ? ' (Dis)' : '') : '';
      batEl.textContent = `${battery.batteryPowerKw} kW${tag}`;
    }
    document.getElementById('powerGrid').textContent = `${battery.gridPowerKw} kW`;

    const flowDot = document.getElementById('powerFlowDot');
    const flowText = document.getElementById('powerFlowText');
    if (flowDot && flowText) {
      if (!battery.connected) {
        flowDot.className = 'flow-dot';
        flowText.textContent = 'Disconnected';
      } else if (Number.isFinite(bp) && bp < -0.05 && Number.isFinite(gp) && gp > 0.1) {
        flowDot.className = 'flow-dot buying';
        flowText.textContent = `Buying from Grid & Charging (${Math.abs(bp).toFixed(2)} kW)`;
      } else if (Number.isFinite(bp) && bp < -0.05) {
        flowDot.className = 'flow-dot charging';
        flowText.textContent = `Charging from Solar (${Math.abs(bp).toFixed(2)} kW)`;
      } else if (Number.isFinite(bp) && bp > 0.05) {
        flowDot.className = 'flow-dot discharging';
        flowText.textContent = `Discharging to Home (${bp.toFixed(2)} kW)`;
      } else if (Number.isFinite(gp) && gp > 0.05) {
        flowDot.className = 'flow-dot buying';
        flowText.textContent = `Powering Home from Grid (${gp.toFixed(2)} kW)`;
      } else if (Number.isFinite(gp) && gp < -0.05) {
        flowDot.className = 'flow-dot solar';
        flowText.textContent = `Exporting Solar to Grid (${Math.abs(gp).toFixed(2)} kW)`;
      } else if (Number.isFinite(sp) && sp > 0.05) {
        flowDot.className = 'flow-dot solar';
        flowText.textContent = `Solar Powering Home (${sp.toFixed(2)} kW)`;
      } else {
        flowDot.className = 'flow-dot';
        flowText.textContent = 'Standby / Idle';
      }
    }
  }

  if (forecast) {
    latestForecast = forecast;
    document.getElementById('remainingSolar').textContent = forecast.ok ? `${forecast.remainingToSunsetKwh} kWh` : 'Error';
    document.getElementById('todaySunset').textContent = forecast.ok
      ? `${forecast.todayKwh} kWh / ${forecast.sunsetTime}`
      : '--';
    document.getElementById('cloudCover').textContent =
      forecast.todayCloudCoverPct !== null && forecast.todayCloudCoverPct !== undefined
        ? `${forecast.todayCloudCoverPct}%`
        : 'N/A';

    const w = forecast.weather;
    const wCard = document.getElementById('weatherCard');
    if (w) {
      document.getElementById('weatherTemp').textContent = w.tempF !== null ? `${w.tempF}°` : '--°';
      document.getElementById('weatherCondition').textContent = w.condition || '--';
      document.getElementById('weatherHiLo').textContent = `H:${w.highF ?? '--'}° · L:${w.lowF ?? '--'}° · ↑${forecast.sunriseTime} ↓${forecast.sunsetTime}`;
      document.getElementById('weatherHeroIcon').innerHTML = getWeatherSvg(w.icon);
      wCard.className = `card weather-card ${!w.isDay ? 'sky-night' : (w.cloudPct > 60 ? 'sky-cloudy' : 'sky-day-clear')}${weatherCollapsed ? ' is-collapsed' : ''}`;

      const strip = document.getElementById('weatherHourlyStrip');
      strip.innerHTML = '';
      for (const h of (w.hourly || []).slice(0, 6)) {
        const pill = document.createElement('div');
        pill.className = 'weather-hour-pill';
        pill.innerHTML = `<span>${h.time.slice(0, 2)}h</span>${getWeatherSvg(h.icon)}<strong>${h.tempF}°</strong><span>${h.cloudPct}%</span>`;
        strip.appendChild(pill);
      }
    }
  }

  if (plan) {
    latestPlan = plan;
    document.getElementById('projectedSunsetSoc').textContent = `${plan.projectedSunsetSoc}%`;
    document.getElementById('sunsetGoal').textContent = `${plan.sunsetTargetSoc}%`;
    document.getElementById('planAction').textContent = plan.action.replace(/_/g, ' ');
    document.getElementById('planTargetSoc').textContent = `${plan.activeTargetSoc}%`;
    const nextEl = document.getElementById('planNextEvent');
    if (nextEl) nextEl.textContent = plan.nextEvent || '--';

    const drainBanner = document.getElementById('evDrainBanner');
    if (drainBanner) {
      if (plan.evDrainAlert) {
        drainBanner.hidden = false;
        drainBanner.textContent = `⚡ ${plan.evDrainAlert}`;
      } else {
        drainBanner.hidden = true;
      }
    }

    const projFill = document.getElementById('batteryProjFill');
    const projText = document.getElementById('batteryProjText');
    const peakForecastSoc = Math.max(
      Number(plan.projectedSunsetSoc ?? 0),
      ...(data.forecastCurve || []).map((p) => Number(p.forecastSoc ?? 0))
    );
    const curSoc = Number(battery?.soc ?? 0);
    const capKwh = Number(config?.policy?.batteryCapacityKwh ?? 13.6);
    const gainPct = Math.max(0, peakForecastSoc - curSoc);
    const gainKwh = ((gainPct / 100) * capKwh).toFixed(1);
    if (projFill) {
      projFill.style.width = `${Math.min(100, Math.max(0, peakForecastSoc))}%`;
      const isSolarOrCharging = (Number(battery?.solarPowerKw) > 0.05) || (Number(battery?.batteryPowerKw) < -0.05);
      projFill.className = `battery-proj-fill${isSolarOrCharging ? ' is-charging' : ''}`;
    }
    const buyKwh = Number(plan.tentativeBuyKwh ?? 0);
    const buyCost = Number(plan.tentativeBuyCost ?? 0).toFixed(2);
    const surplusKwh = Number(plan.projectedSurplusKwh ?? 0);
    const buyTag =
      buyKwh > 0
        ? `· Will Buy (~$${buyCost} / ${buyKwh.toFixed(1)} kWh)`
        : surplusKwh > 0.1
          ? `· No Need to Buy Power · Surplus ~${surplusKwh.toFixed(1)} kWh`
          : '· No Need to Buy Power';

    if (projText) {
      const baseText =
        gainPct > 0.5
          ? `Proj. Peak: ${peakForecastSoc.toFixed(0)}% (+${gainPct.toFixed(0)}% / +${gainKwh} kWh)`
          : `Proj. Sunset: ${plan.projectedSunsetSoc}%`;
      projText.textContent = `${baseText} ${buyTag}`;
      projText.style.color = buyKwh > 0 ? 'var(--warn)' : 'var(--good)';
    }

    const buyBadge = document.getElementById('tentativeBuyBadge');
    if (buyBadge) {
      const cost = Number(plan.tentativeBuyCost ?? 0).toFixed(2);
      const kwh = Number(plan.tentativeBuyKwh ?? 0).toFixed(1);
      buyBadge.textContent = `Est. Buy: ~$${cost} (${kwh} kWh)`;
    }

    const reasonsList = document.getElementById('planReasons');
    reasonsList.innerHTML = '';
    for (const reason of plan.reasons || []) {
      const li = document.createElement('li');
      li.textContent = reason;
      reasonsList.appendChild(li);
    }
  }

  if (schedule) {
    latestSchedule = schedule;
    renderTouSchedule(schedule, config);
  }

  const logList = document.getElementById('activityLog');
  logList.innerHTML = '';
  for (const item of logs || []) {
    const li = document.createElement('li');
    li.textContent = `[${new Date(item.ts).toLocaleTimeString()}] [${item.level.toUpperCase()}] ${item.message}`;
    logList.appendChild(li);
  }

  const mlMsg = document.getElementById('mlStatusMsg');
  if (mlMsg) {
    mlMsg.textContent = data.mlModel
      ? `ML: ${data.mlModel.sampleCount} samples · Load MAE ${data.mlModel.loadMaeKw}kW · Solar MAE ${data.mlModel.solarMaeKw}kW`
      : 'ML: Not trained yet';
  }

  renderCharts(data);
  renderLogicFlowchart(data);
}

function renderTouSchedule(schedule, config) {
  document.getElementById('touPlanName').textContent = `${schedule.planName} (${schedule.seasonName} • ${schedule.dayName})`;
  const cp = schedule.currentPeriod;
  document.getElementById('touActivePeriod').textContent = cp
    ? `${cp.name} (${cp.start}-${cp.end})`
    : '--';

  const fmtRate = (v) => (v !== null && v !== undefined ? `$${Number(v).toFixed(3)}` : '--');
  document.getElementById('touCurrentRates').textContent = cp
    ? `Buy ${fmtRate(cp.buyRate)} / Sell ${fmtRate(cp.sellRate)} /kWh`
    : '--';

  const toMins = (hhmm) => {
    const [h, m] = String(hhmm || '00:00').split(':').map(Number);
    return h * 60 + m;
  };

  const timeline = document.getElementById('touTimelineBar');
  timeline.innerHTML = '';
  const bars = document.getElementById('touScheduleBars');
  bars.innerHTML = '';
  bars.className = 'tou-bars view-bars';

  const rules = (latestConfig || config)?.policy?.windowRules || {};

  const sunsetGoal = (latestConfig || config)?.policy?.sunsetTargetSoc ?? 80;
  const subEl = document.getElementById('headerSubtitle');
  if (subEl) {
    const activeSummary = (schedule.periods || [])
      .map((p) => {
        const key = `${p.start}-${p.end}`;
        const r = rules[key];
        if (!r) return null;
        if (r.mode === 'auto') {
          const v = latestPlan?.autoMiddayTargetSoc ?? r.targetSoc ?? 55;
          return `${p.start}–${p.end} (Auto ${v}%)`;
        }
        return Number(r.targetSoc) > 0 ? `${p.start}–${p.end} (${r.targetSoc}%)` : null;
      })
      .filter(Boolean);
    activeSummary.push(`Sunset Goal (${sunsetGoal}%)`);
    subEl.textContent = activeSummary.join(' • ');
  }

  for (const p of schedule.periods || []) {
    const key = `${p.start}-${p.end}`;
    const rule = rules[key] || { mode: 'manual', targetSoc: 0 };
    const isAuto = rule.mode === 'auto';
    const effectiveVal = isAuto
      ? (latestPlan?.autoMiddayTargetSoc ?? rule.targetSoc ?? 55)
      : Number(rule.targetSoc ?? 0);
    const hasTarget = effectiveVal > 0;

    const mins = Math.max(0, toMins(p.end) - toMins(p.start));
    const pct = (mins / 1440) * 100;
    const tierClass = p.waveType === 4 ? 'super' : p.waveType === 2 ? 'peak' : 'off';

    const seg = document.createElement('div');
    seg.className = `tou-seg-${tierClass}`;
    seg.style.width = `${pct}%`;
    seg.style.opacity = hasTarget ? '1' : '0.45';
    seg.textContent = hasTarget ? (isAuto ? `Auto ${effectiveVal}%` : `${effectiveVal}%`) : '';
    seg.title = `${p.start}-${p.end} ${p.name}: ${hasTarget ? `Target ${effectiveVal}%` : 'Discharge'} · Buy ${fmtRate(p.buyRate)} / Sell ${fmtRate(p.sellRate)} (click to edit)`;
    timeline.appendChild(seg);

    const isActive = cp && p.start === cp.start;

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.step = '5';
    slider.className = `apple-slider tier-${tierClass}`;
    slider.value = String(effectiveVal);
    slider.style.setProperty('--val', `${effectiveVal}%`);

    const syncSliderVisual = (v) => {
      slider.style.setProperty('--val', `${v}%`);
      badge.className = `tou-target-badge${v === 0 ? ' is-discharge' : ''}`;
      badge.textContent = v === 0 ? 'Discharge' : `${v}%`;
    };

    const badge = document.createElement('span');
    badge.className = `tou-target-badge${effectiveVal === 0 ? ' is-discharge' : ''}`;
    badge.textContent = effectiveVal === 0 ? 'Discharge' : `${effectiveVal}%`;

    const modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = `btn tou-mini-btn ${isAuto ? 'btn-primary' : 'btn-secondary'}`;
    modeBtn.textContent = isAuto ? 'Auto' : 'Manual';
    modeBtn.addEventListener('click', () => {
      savePolicyUpdate((cfg) => {
        cfg.policy.windowRules = cfg.policy.windowRules || {};
        cfg.policy.windowRules[key] = { ...rule, mode: isAuto ? 'manual' : 'auto', targetSoc: Number(slider.value) };
      });
    });

    const row = document.createElement('div');
    row.className = `tou-row${isActive ? ' tou-active' : ''}`;

    const fill = document.createElement('div');
    fill.className = 'tou-row-fill';
    fill.style.width = `${effectiveVal}%`;

    const info = document.createElement('div');
    info.innerHTML = `<div><i class="tou-tier-dot ${tierClass}"></i><strong>${p.start}–${p.end}</strong> · ${p.name}</div><div style="color:var(--muted);font-size:0.71rem;padding-left:12px;">Buy ${fmtRate(p.buyRate)} · Sell ${fmtRate(p.sellRate)}</div>`;

    const sliderWrap = document.createElement('div');
    sliderWrap.className = 'tou-slider-wrap';
    sliderWrap.append(slider, badge);

    slider.addEventListener('input', () => {
      const v = Number(slider.value);
      fill.style.width = `${v}%`;
      syncSliderVisual(v);
    });
    slider.addEventListener('change', () => {
      savePolicyUpdate((cfg) => {
        cfg.policy.windowRules = cfg.policy.windowRules || {};
        cfg.policy.windowRules[key] = { mode: 'manual', targetSoc: Number(slider.value) };
      });
    });

    row.append(fill, info, sliderWrap, modeBtn);
    bars.appendChild(row);
  }

  const now = new Date();
  const nowPct = ((now.getHours() * 60 + now.getMinutes()) / 1440) * 100;
  document.getElementById('touNowPin').style.left = `${Math.min(99, Math.max(0, nowPct))}%`;

  const sunrisePin = document.getElementById('sunrisePin');
  if (sunrisePin) {
    const sunriseStr = latestForecast?.sunriseTime || '06:45';
    const sunrisePct = (toMins(sunriseStr) / 1440) * 100;
    sunrisePin.style.left = `${Math.min(94, Math.max(6, sunrisePct))}%`;
    sunrisePin.title = `Sunrise at ${sunriseStr}`;
  }

  const sunsetBtn = document.getElementById('sunsetPinBtn');
  if (sunsetBtn) {
    const sunsetStr = latestForecast?.sunsetTime || '17:00';
    const sunsetPct = (toMins(sunsetStr) / 1440) * 100;
    sunsetBtn.style.left = `${Math.min(94, Math.max(6, sunsetPct))}%`;
    sunsetBtn.title = `Sunset at ${sunsetStr} — click to set Sunset Goal`;
  }

  const nextPin = document.getElementById('nextEventPin');
  if (nextPin) {
    const evtTime = latestPlan?.nextEventTime;
    if (evtTime) {
      const evtPct = (toMins(evtTime) / 1440) * 100;
      nextPin.hidden = false;
      nextPin.style.left = `${Math.min(96, Math.max(4, evtPct))}%`;
      nextPin.title = `Next Event (${evtTime}): ${latestPlan.nextEvent}`;
    } else {
      nextPin.hidden = true;
    }
  }
  applyLockState();
}

async function refresh() {
  const res = await fetch('/api/status');
  const statusData = await res.json();
  renderStatus(statusData);
  if (!latestConfig) {
    populateForm(statusData.config);
  }
}

document.getElementById('btnEvaluate').addEventListener('click', async () => {
  await fetch('/api/evaluate', { method: 'POST' });
  await refresh();
});

const touTimelineBar = document.getElementById('touTimelineBar');
const touDropdown = document.getElementById('touDropdown');
if (touTimelineBar && touDropdown) {
  touTimelineBar.addEventListener('click', () => {
    touDropdown.open = !touDropdown.open;
  });
}

const sunsetPopover = document.getElementById('sunsetPopover');
const sunsetPinBtn = document.getElementById('sunsetPinBtn');
const sunsetGoalSlider = document.getElementById('sunsetGoalSlider');

sunsetPinBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  sunsetPopover.hidden = !sunsetPopover.hidden;
});

sunsetGoalSlider.addEventListener('input', () => {
  const v = Number(sunsetGoalSlider.value);
  sunsetGoalSlider.style.setProperty('--val', `${v}%`);
  document.getElementById('sunsetGoalSliderVal').textContent = `${v}%`;
  document.getElementById('sunsetPinLabel').textContent = `${v}%`;
});

sunsetGoalSlider.addEventListener('change', () => {
  savePolicyUpdate((cfg) => {
    cfg.policy.sunsetTargetSoc = Number(sunsetGoalSlider.value);
  });
});

document.addEventListener('click', (e) => {
  if (!sunsetPopover.hidden && !sunsetPopover.contains(e.target) && !sunsetPinBtn.contains(e.target)) {
    sunsetPopover.hidden = true;
  }
});

document.getElementById('autoControlQuick').addEventListener('change', (e) => {
  savePolicyUpdate((cfg) => {
    cfg.policy.autoControlEnabled = e.target.checked;
  });
});

document.getElementById('holdSuperOffPeakQuick').addEventListener('change', (e) => {
  savePolicyUpdate((cfg) => {
    cfg.policy.holdBatteryInSuperOffPeak = e.target.checked;
  });
});

document.getElementById('predictionModeSelect').addEventListener('change', (e) => {
  savePolicyUpdate((cfg) => {
    cfg.policy.predictionMode = e.target.value;
  });
});

document.getElementById('btnBackfill').addEventListener('click', async () => {
  const msg = document.getElementById('mlStatusMsg');
  msg.textContent = 'Backfilling 30 days from FranklinWH + Open-Meteo...';
  const res = await fetch('/api/ml/backfill', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ days: 30 })
  });
  const data = await res.json();
  msg.textContent = data.ok ? `Backfilled +${data.addedSamples} samples (total ${data.totalSamples}).` : `Error: ${data.error}`;
});

document.getElementById('btnTrainModel').addEventListener('click', async () => {
  const msg = document.getElementById('mlStatusMsg');
  msg.textContent = 'Training ML model...';
  const res = await fetch('/api/ml/train', { method: 'POST' });
  const data = await res.json();
  if (data.ok) {
    msg.textContent = `Trained on ${data.model.sampleCount} samples! Load MAE ${data.model.loadMaeKw}kW, Solar MAE ${data.model.solarMaeKw}kW.`;
    await refresh();
  } else {
    msg.textContent = `Error: ${data.error}`;
  }
});

document.getElementById('configForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const payload = structuredClone(latestConfig || {});
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    let val = el.type === 'checkbox' ? el.checked : el.value;
    if (el.type === 'number') val = Number(val);
    setNested(payload, el.name, val);
  }

  const res = await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (data.ok) {
    populateForm(data.config);
    document.getElementById('saveMessage').textContent = 'Saved!';
    setTimeout(() => (document.getElementById('saveMessage').textContent = ''), 3000);
    await refresh();
  }
});

document.getElementById('btnPrevDay').addEventListener('click', () => {
  const cur = new Date(`${selectedDay || getTodayIso()}T12:00:00`);
  cur.setDate(cur.getDate() - 1);
  loadHistoryDay(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`);
});

document.getElementById('btnNextDay').addEventListener('click', () => {
  const cur = new Date(`${selectedDay || getTodayIso()}T12:00:00`);
  cur.setDate(cur.getDate() + 1);
  const next = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`;
  if (next <= getTodayIso()) loadHistoryDay(next);
});

const settingsModal = document.getElementById('settingsModal');
const logsModal = document.getElementById('logsModal');
const historyModal = document.getElementById('historyModal');
const simulateModal = document.getElementById('simulateModal');

async function runSimulation() {
  const [workMode, reserveSoc] = String(document.getElementById('simMode').value || '2:5').split(':').map(Number);
  const res = await fetch('/api/simulate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      time: document.getElementById('simTime').value,
      soc: Number(document.getElementById('simSoc').value),
      evPluggedIn: document.getElementById('simEvPlugged').checked,
      weatherType: document.getElementById('simWeather').value,
      workMode,
      reserveSoc
    })
  });
  const data = await res.json();
  if (!data.ok) return;
  const { battery, plan, forecast } = data;
  document.getElementById('simOutSocTarget').textContent = `${battery.soc}% → ${plan.activeTargetSoc}% (Sunset ${plan.sunsetTargetSoc}%)`;
  const buyCost = Number(plan.tentativeBuyCost ?? 0).toFixed(2);
  const buyKwh = Number(plan.tentativeBuyKwh ?? 0).toFixed(1);
  const willBuyEl = document.getElementById('simOutWillBuy');
  if (plan.action === 'CHARGE_FROM_GRID') {
    willBuyEl.textContent = `YES — Buying Now (~$${buyCost} / ${buyKwh} kWh)`;
    willBuyEl.style.color = 'var(--warn)';
  } else if (Number(plan.tentativeBuyKwh ?? 0) > 0 || (plan.nextEventTime && plan.nextEventShort?.startsWith('Buy'))) {
    willBuyEl.textContent = `YES — At ${plan.nextEventTime || 'JIT'} (~$${buyCost} / ${buyKwh} kWh)`;
    willBuyEl.style.color = 'var(--cyan)';
  } else {
    willBuyEl.textContent = 'NO — No Grid Buy Needed';
    willBuyEl.style.color = 'var(--good)';
  }
  document.getElementById('simOutAction').textContent = plan.action.replace(/_/g, ' ');
  document.getElementById('simOutRule').textContent = plan.matchedRule || '--';
  document.getElementById('simOutNext').textContent = plan.nextEvent || '--';
  document.getElementById('simOutEv').textContent = plan.evDetected ? 'YES (>=3 kW)' : 'NO';
  document.getElementById('simOutSunset').textContent = `${plan.projectedSunsetSoc}% (${forecast.remainingToSunsetKwh} kWh)`;
  document.getElementById('simOutBuy').textContent = `~$${Number(plan.tentativeBuyCost ?? 0).toFixed(2)} (${Number(plan.tentativeBuyKwh ?? 0).toFixed(1)} kWh)`;

  const alertEl = document.getElementById('simOutAlert');
  if (plan.evDrainAlert) {
    alertEl.hidden = false;
    alertEl.textContent = `⚡ ${plan.evDrainAlert}`;
  } else {
    alertEl.hidden = true;
  }

  const list = document.getElementById('simOutReasons');
  list.innerHTML = '';
  for (const r of plan.reasons || []) {
    const li = document.createElement('li');
    li.textContent = r;
    list.appendChild(li);
  }
}

document.getElementById('btnSimulate').addEventListener('click', () => {
  simulateModal.hidden = false;
  runSimulation();
});
document.getElementById('btnCloseSimulate').addEventListener('click', () => {
  simulateModal.hidden = true;
});
simulateModal.addEventListener('click', (e) => {
  if (e.target === simulateModal) simulateModal.hidden = true;
});
document.getElementById('btnRunSim').addEventListener('click', runSimulation);
document.getElementById('simSoc').addEventListener('input', (e) => {
  const v = e.target.value;
  e.target.style.setProperty('--val', `${v}%`);
  document.getElementById('simSocLabel').textContent = `${v}%`;
});
for (const id of ['simSoc', 'simEvPlugged', 'simWeather', 'simMode']) {
  document.getElementById(id).addEventListener('change', runSimulation);
}

document.getElementById('btnHistory').addEventListener('click', () => {
  historyModal.hidden = false;
  requestAnimationFrame(() => drawUnifiedChart());
});
document.getElementById('btnCloseHistory').addEventListener('click', () => {
  historyModal.hidden = true;
});
historyModal.addEventListener('click', (e) => {
  if (e.target === historyModal) historyModal.hidden = true;
});

document.getElementById('btnSettings').addEventListener('click', () => {
  settingsModal.hidden = false;
});
document.getElementById('btnCloseSettings').addEventListener('click', () => {
  settingsModal.hidden = true;
});
settingsModal.addEventListener('click', (e) => {
  if (e.target === settingsModal) settingsModal.hidden = true;
});

document.getElementById('btnLogs').addEventListener('click', () => {
  logsModal.hidden = false;
});
document.getElementById('btnCloseLogs').addEventListener('click', () => {
  logsModal.hidden = true;
});
logsModal.addEventListener('click', (e) => {
  if (e.target === logsModal) logsModal.hidden = true;
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    settingsModal.hidden = true;
    logsModal.hidden = true;
    historyModal.hidden = true;
    simulateModal.hidden = true;
  }
});

window.addEventListener('resize', () => {
  drawUnifiedChart();
});

const slideUnlockRange = document.getElementById('slideUnlockRange');
if (slideUnlockRange) {
  slideUnlockRange.addEventListener('change', () => {
    if (Number(slideUnlockRange.value) >= 90) {
      controlsLocked = false;
      localStorage.setItem('controlsLocked', 'false');
      applyLockState();
    } else {
      slideUnlockRange.value = '0';
    }
  });
}

document.getElementById('btnLock').addEventListener('click', () => {
  controlsLocked = true;
  localStorage.setItem('controlsLocked', 'true');
  applyLockState();
});

applyLockState();
document.getElementById('btnTheme').addEventListener('click', () => {
  uiTheme = uiTheme === 'light' ? 'dark' : 'light';
  localStorage.setItem('uiTheme', uiTheme);
  applyTheme();
});

function applyWeatherCollapse() {
  const details = document.getElementById('weatherDetails');
  const card = document.getElementById('weatherCard');
  if (details) details.hidden = weatherCollapsed;
  if (card) card.classList.toggle('is-collapsed', weatherCollapsed);
}

document.getElementById('weatherToggleBtn').addEventListener('click', () => {
  weatherCollapsed = !weatherCollapsed;
  localStorage.setItem('weatherCollapsed', String(weatherCollapsed));
  applyWeatherCollapse();
});

const toggleLogicChart = document.getElementById('toggleLogicChart');
if (toggleLogicChart) {
  toggleLogicChart.checked = showLogicChart;
  toggleLogicChart.addEventListener('change', () => {
    showLogicChart = toggleLogicChart.checked;
    localStorage.setItem('showLogicChart', String(showLogicChart));
    if (latestPlan) refresh();
    else document.getElementById('logicFlowchart').hidden = !showLogicChart;
  });
}

document.getElementById('btnResetDag').addEventListener('click', () => {
  dagPositions = {};
  localStorage.removeItem('dagNodePositions');
  refresh();
});

if (window.location.hash === '#simulate') {
  simulateModal.hidden = false;
  runSimulation();
}

applyWeatherCollapse();
applyTheme();
renderChartToggles();
refresh();
setInterval(refresh, 15000);

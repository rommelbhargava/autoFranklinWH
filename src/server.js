import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { loadConfig, saveConfig, sanitizeConfigForClient } from './config.js';
import { FranklinWHClient, WORK_MODES, WORK_MODE_LABELS } from './franklinwh.js';
import { getSolarForecast } from './forecast.js';
import { evaluateChargingPlan, buildForecastedChargingCurve } from './planner.js';
import { recordTrainingSample, getDatasetStats } from './collector.js';
import { backfillTrainingData } from './backfill.js';
import { trainModels, loadTrainedModel } from './trainer.js';
import { loadRules } from './rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

const client = new FranklinWHClient();

const state = {
  config: null,
  battery: null,
  schedule: null,
  forecast: null,
  plan: null,
  mlModel: null,
  todayHistory: null,
  yesterdayHistory: null,
  forecastCurve: null,
  plannerOwnsCharge: false,
  plannerOwnsHold: false,
  logs: [],
  schedulerTimer: null
};

function addLog(level, message) {
  const entry = { ts: new Date().toISOString(), level, message };
  state.logs.unshift(entry);
  if (state.logs.length > 50) state.logs.length = 50;
  console.log(`[${entry.ts}] [${level.toUpperCase()}] ${message}`);
}

function toIsoDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export async function runEvaluationCycle(trigger = 'scheduler') {
  const config = state.config;
  try {
    const now = new Date();
    const todayStr = toIsoDate(now);
    const yesterdayDate = new Date(now);
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterdayStr = toIsoDate(yesterdayDate);

    const [battery, schedule, forecast, todayHistory, yesterdayHistory] = await Promise.all([
      client.getStatus(config),
      client.getTouSchedule(config).catch(() => null),
      getSolarForecast(config, now),
      client.getPowerHistory(config, todayStr).catch(() => null),
      state.yesterdayHistory?.day === yesterdayStr
        ? Promise.resolve(state.yesterdayHistory)
        : client.getPowerHistory(config, yesterdayStr).catch(() => null)
    ]);

    if (battery.workMode !== WORK_MODES.EMERGENCY_BACKUP) {
      state.plannerOwnsCharge = false;
    }
    if (battery.workMode !== WORK_MODES.SELF_CONSUMPTION || Number(battery.selfConsumptionReserveSoc ?? 5) <= 5) {
      state.plannerOwnsHold = false;
    }

    if (!state.mlModel) {
      state.mlModel = await loadTrainedModel().catch(() => null);
    }

    const rules = await loadRules();
    const plan = evaluateChargingPlan({
      battery,
      forecast,
      schedule,
      config,
      rules,
      mlModel: state.mlModel,
      plannerOwnsCharge: state.plannerOwnsCharge,
      plannerOwnsHold: state.plannerOwnsHold,
      now
    });
    const forecastCurve = buildForecastedChargingCurve({
      battery,
      forecast,
      schedule,
      plan,
      config,
      mlModel: state.mlModel,
      now
    });
    const tentativeBuyKwh = Number(
      forecastCurve.reduce((sum, p) => sum + Number(p.suggestedGridKw || 0), 0).toFixed(2)
    );
    const tentativeBuyCost = Number(
      forecastCurve.reduce((sum, p) => sum + Number(p.suggestedGridKw || 0) * Number(p.buyRate ?? 0.121), 0).toFixed(2)
    );
    plan.tentativeBuyKwh = tentativeBuyKwh;
    plan.tentativeBuyCost = tentativeBuyCost;

    state.battery = battery;
    state.schedule = schedule;
    state.forecast = forecast;
    state.plan = plan;
    state.todayHistory = todayHistory;
    state.yesterdayHistory = yesterdayHistory;
    state.forecastCurve = forecastCurve;

    await recordTrainingSample({ battery, forecast, schedule, plan, now }).catch((e) => {
      addLog('error', `Dataset record failed: ${e.message}`);
    });

    if (plan.modeChangeNeeded) {
      const modeTargetSoc =
        plan.recommendedWorkMode === WORK_MODES.SELF_CONSUMPTION
          ? (plan.recommendedReserveSoc ?? 5)
          : plan.activeTargetSoc;
      if (config.policy.autoControlEnabled) {
        const res = await client.setOperatingMode(config, plan.recommendedWorkMode, modeTargetSoc);
        state.plannerOwnsCharge = plan.recommendedWorkMode === WORK_MODES.EMERGENCY_BACKUP;
        state.plannerOwnsHold = plan.action === 'HOLD_BATTERY_GRID_LOAD';
        addLog('action', `[${trigger}] Switched FranklinWH to ${res.workModeLabel} (reserve/target ${modeTargetSoc}%).`);
        state.battery = await client.getStatus(config);
      } else {
        const targetLabel = WORK_MODE_LABELS[plan.recommendedWorkMode] || plan.recommendedWorkMode;
        addLog('info', `[${trigger}] Dry-run: would switch to ${targetLabel} (${plan.action}, target ${modeTargetSoc}%).`);
      }
    } else {
      addLog('info', `[${trigger}] ${plan.phase}: ${plan.action} (SoC ${battery.soc}%, sunset proj ${plan.projectedSunsetSoc}%).`);
    }
  } catch (err) {
    state.battery = {
      source: config.franklinwh.mode,
      connected: false,
      error: err.message,
      soc: null,
      workModeLabel: 'Connection Error',
      solarPowerKw: '--',
      homeLoadKw: '--',
      gridPowerKw: '--',
      lastUpdated: new Date().toISOString()
    };
    addLog('error', `[${trigger}] Evaluation failed: ${err.message}`);
  }
}

function resetScheduler() {
  if (state.schedulerTimer) clearInterval(state.schedulerTimer);
  const minutes = Math.max(1, Number(state.config?.policy?.checkIntervalMinutes || 10));
  state.schedulerTimer = setInterval(() => runEvaluationCycle('scheduler'), minutes * 60 * 1000);
}

function restoreMaskedSecrets(incoming, existing) {
  const next = structuredClone(incoming);
  if (next.franklinwh?.password === '********') {
    next.franklinwh.password = existing.franklinwh.password;
  }
  return next;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

async function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const content = await fs.readFile(resolved);
    const ext = path.extname(resolved);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end('Not Found');
  }
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/api/history') {
      const dayParam = url.searchParams.get('day') || toIsoDate(new Date());
      const baseDate = new Date(`${dayParam}T12:00:00`);
      if (Number.isNaN(baseDate.getTime())) {
        return sendJson(res, 400, { ok: false, error: 'Invalid day parameter (expected YYYY-MM-DD)' });
      }
      const prevDate = new Date(baseDate);
      prevDate.setDate(prevDate.getDate() - 1);
      const prevDay = toIsoDate(prevDate);

      const [dayHistory, prevHistory] = await Promise.all([
        client.getPowerHistory(state.config, dayParam),
        client.getPowerHistory(state.config, prevDay)
      ]);
      const isToday = dayParam === toIsoDate(new Date());
      return sendJson(res, 200, {
        ok: true,
        day: dayParam,
        prevDay,
        dayHistory,
        prevHistory,
        forecastCurve: isToday ? state.forecastCurve : []
      });
    }

    if (req.method === 'POST' && pathname === '/api/simulate') {
      const body = await readJsonBody(req);
      const [hh, mm] = String(body.time || '11:30').split(':').map(Number);
      const simNow = new Date();
      simNow.setHours(Number.isFinite(hh) ? hh : 11, Number.isFinite(mm) ? mm : 30, 0, 0);

      const weatherPresets = {
        sunny: { factor: 1.0, cloudPct: 5, condition: 'Clear Sky', icon: 'sun', tempF: 72 },
        partly: { factor: 0.6, cloudPct: 40, condition: 'Partly Cloudy', icon: 'partly', tempF: 64 },
        cloudy: { factor: 0.28, cloudPct: 85, condition: 'Overcast', icon: 'cloud', tempF: 58 },
        rainy: { factor: 0.12, cloudPct: 98, condition: 'Rain', icon: 'rain', tempF: 54 }
      };
      const preset = weatherPresets[body.weatherType] || weatherPresets.sunny;
      const kwp = Number(state.config.solar?.kwp ?? 7.5);
      const eff = Number(state.config.solar?.systemEfficiency ?? 0.82);

      const hourlySolarKw = Array.from({ length: 24 }, (_, h) => {
        if (h < 7 || h > 16) return 0;
        const curve = Math.sin(((h - 6.5) / 10.5) * Math.PI);
        return Number(Math.max(0, curve * kwp * eff * preset.factor).toFixed(2));
      });
      const currentHour = simNow.getHours();
      const remainingToSunsetKwh = Number(
        hourlySolarKw.slice(currentHour).reduce((a, b) => a + b, 0).toFixed(2)
      );
      const afterTwoPmToSunsetKwh = Number(
        hourlySolarKw.slice(14).reduce((a, b) => a + b, 0).toFixed(2)
      );

      const evOn = Boolean(body.evPluggedIn);
      const simBattery = {
        source: 'simulation',
        connected: true,
        soc: Number(body.soc ?? 25),
        workMode: Number(body.workMode ?? WORK_MODES.SELF_CONSUMPTION),
        workModeLabel: WORK_MODE_LABELS[Number(body.workMode ?? 2)] || 'Self-Consumption',
        selfConsumptionReserveSoc: Number(body.reserveSoc ?? 5),
        solarPowerKw: hourlySolarKw[currentHour] || 0,
        homeLoadKw: evOn ? 7.5 : 0.6,
        batteryPowerKw: evOn ? 0.5 : (hourlySolarKw[currentHour] > 0.6 ? -2.0 : 0.6),
        gridPowerKw: evOn ? 7.0 : 0
      };

      const simForecast = {
        provider: 'simulator',
        ok: true,
        todayKwh: Number(hourlySolarKw.reduce((a, b) => a + b, 0).toFixed(2)),
        remainingToSunsetKwh,
        afterTwoPmToSunsetKwh,
        hourlySolarKw,
        sunriseTime: body.sunriseTime || '06:45',
        sunsetTime: body.sunsetTime || '17:00',
        todayCloudCoverPct: preset.cloudPct,
        weather: {
          tempF: preset.tempF,
          cloudPct: preset.cloudPct,
          condition: preset.condition,
          icon: preset.icon,
          isDay: currentHour >= 7 && currentHour <= 17
        }
      };

      const simSchedule = state.schedule || (await client.getTouSchedule(state.config, simNow).catch(() => null));
      const rules = await loadRules();
      const simPlan = evaluateChargingPlan({
        battery: simBattery,
        forecast: simForecast,
        schedule: simSchedule,
        config: state.config,
        rules,
        mlModel: state.mlModel,
        now: simNow
      });
      const simCurve = buildForecastedChargingCurve({
        battery: simBattery,
        forecast: simForecast,
        schedule: simSchedule,
        plan: simPlan,
        config: state.config,
        mlModel: state.mlModel,
        now: simNow
      });
      simPlan.tentativeBuyKwh = Number(simCurve.reduce((s, p) => s + Number(p.suggestedGridKw || 0), 0).toFixed(2));
      simPlan.tentativeBuyCost = Number(
        simCurve.reduce((s, p) => s + Number(p.suggestedGridKw || 0) * Number(p.buyRate ?? 0.121), 0).toFixed(2)
      );

      return sendJson(res, 200, {
        ok: true,
        battery: simBattery,
        forecast: simForecast,
        plan: simPlan
      });
    }

    if (req.method === 'GET' && pathname === '/api/rules') {
      return sendJson(res, 200, await loadRules());
    }

    if (req.method === 'GET' && pathname === '/api/dataset') {
      return sendJson(res, 200, {
        ...(await getDatasetStats()),
        model: state.mlModel
          ? {
              trainedAt: state.mlModel.trainedAt,
              sampleCount: state.mlModel.sampleCount,
              loadMaeKw: state.mlModel.loadMaeKw,
              solarMaeKw: state.mlModel.solarMaeKw
            }
          : null
      });
    }

    if (req.method === 'POST' && pathname === '/api/ml/backfill') {
      const body = await readJsonBody(req).catch(() => ({}));
      const days = Math.min(90, Math.max(1, Number(body.days || 30)));
      const result = await backfillTrainingData({ client, config: state.config, days });
      addLog('info', `Backfilled ${result.addedSamples} hourly samples (${result.range}).`);
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/ml/train') {
      const model = await trainModels();
      state.mlModel = model;
      addLog('action', `Trained ML model on ${model.sampleCount} samples (Load MAE ${model.loadMaeKw} kW, Solar MAE ${model.solarMaeKw} kW).`);
      await runEvaluationCycle('ml-train');
      return sendJson(res, 200, { ok: true, model });
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, {
        battery: state.battery,
        schedule: state.schedule,
        forecast: state.forecast,
        plan: state.plan,
        mlModel: state.mlModel
          ? {
              trainedAt: state.mlModel.trainedAt,
              sampleCount: state.mlModel.sampleCount,
              loadMaeKw: state.mlModel.loadMaeKw,
              solarMaeKw: state.mlModel.solarMaeKw
            }
          : null,
        todayHistory: state.todayHistory,
        yesterdayHistory: state.yesterdayHistory,
        forecastCurve: state.forecastCurve,
        config: sanitizeConfigForClient(state.config),
        logs: state.logs
      });
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      state.config = await saveConfig(restoreMaskedSecrets(body, state.config));
      resetScheduler();
      addLog('info', 'Settings saved.');
      await runEvaluationCycle('config-update');
      return sendJson(res, 200, { ok: true, config: sanitizeConfigForClient(state.config) });
    }

    if (req.method === 'POST' && pathname === '/api/evaluate') {
      await runEvaluationCycle('manual');
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/action') {
      const body = await readJsonBody(req);
      let mode = WORK_MODES.SELF_CONSUMPTION;
      let targetSoc = 5;

      if (body.action === 'FORCE_CHARGE') {
        mode = WORK_MODES.EMERGENCY_BACKUP;
        targetSoc = 100;
      } else if (body.action === 'TOU') {
        mode = WORK_MODES.TOU;
        targetSoc = 5;
      } else if (body.action === 'SELF_CONSUMPTION') {
        mode = WORK_MODES.SELF_CONSUMPTION;
        targetSoc = 5;
      } else {
        return sendJson(res, 400, { ok: false, error: `Unknown action: ${body.action}` });
      }

      state.plannerOwnsCharge = false;
      const result = await client.setOperatingMode(state.config, mode, targetSoc);
      addLog('action', `Manual switch: ${result.workModeLabel} (target ${result.targetSoc}%).`);
      await runEvaluationCycle('manual-override');
      return sendJson(res, 200, { ok: true, result });
    }

    if (req.method === 'GET') {
      return await serveStatic(req, res, pathname);
    }

    res.writeHead(405);
    res.end('Method Not Allowed');
  } catch (err) {
    addLog('error', `HTTP ${req.method} ${pathname}: ${err.message}`);
    sendJson(res, 500, { ok: false, error: err.message });
  }
}

function getLanUrls(port) {
  const urls = [`http://localhost:${port}`];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries || []) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

async function main() {
  state.config = await loadConfig();
  await runEvaluationCycle('startup');
  resetScheduler();

  const host = process.env.HOST || state.config.server.host;
  const port = Number(process.env.PORT || state.config.server.port);
  http.createServer(handleRequest).listen(port, host, () => {
    console.log('\nFranklinWH SDG&E TOU-5 Charger is running!');
    for (const u of getLanUrls(port)) {
      console.log(`  -> ${u}`);
    }
    console.log('');
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

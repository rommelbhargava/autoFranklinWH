import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const DATASET_PATH = path.join(DATA_DIR, 'training_data.jsonl');

/**
 * Appends a paired telemetry + weather + TOU + planner snapshot to data/training_data.jsonl
 * when live FranklinWH telemetry is connected (skips demo/error states).
 */
export async function recordTrainingSample({ battery, forecast, schedule, plan, now = new Date() }) {
  if (!battery?.connected || battery.source !== 'cloud') {
    return { recorded: false, reason: 'not-live-cloud' };
  }

  await fs.mkdir(DATA_DIR, { recursive: true });

  const sample = {
    ts: now.toISOString(),
    hour: now.getHours(),
    minute: now.getMinutes(),
    dayOfWeek: now.getDay(),
    month: now.getMonth() + 1,
    soc: battery.soc,
    workMode: battery.workMode,
    solarPowerKw: battery.solarPowerKw,
    homeLoadKw: battery.homeLoadKw,
    batteryPowerKw: battery.batteryPowerKw,
    gridPowerKw: battery.gridPowerKw,
    weatherTempF: forecast?.weather?.tempF ?? null,
    weatherCloudPct: forecast?.weather?.cloudPct ?? null,
    forecastTodayKwh: forecast?.ok ? forecast.todayKwh : null,
    forecastRemainingKwh: forecast?.ok ? forecast.remainingToSunsetKwh : null,
    forecastCurrentHourSolarKw: forecast?.ok ? (forecast.hourlySolarKw?.[now.getHours()] ?? null) : null,
    touPeriod: schedule?.currentPeriod?.name ?? null,
    touBuyRate: schedule?.currentPeriod?.buyRate ?? null,
    touSellRate: schedule?.currentPeriod?.sellRate ?? null,
    planAction: plan?.action ?? null,
    planTargetSoc: plan?.activeTargetSoc ?? null,
    projectedSunsetSoc: plan?.projectedSunsetSoc ?? null,
    projectedSurplusKwh: plan?.projectedSurplusKwh ?? null
  };

  await fs.appendFile(DATASET_PATH, `${JSON.stringify(sample)}\n`, 'utf8');
  return { recorded: true, path: DATASET_PATH };
}

export async function getDatasetStats() {
  try {
    const stat = await fs.stat(DATASET_PATH);
    const raw = await fs.readFile(DATASET_PATH, 'utf8');
    const lines = raw.trim() ? raw.trim().split('\n') : [];
    const first = lines.length ? JSON.parse(lines[0]) : null;
    const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
    return {
      exists: true,
      samples: lines.length,
      sizeBytes: stat.size,
      firstTs: first?.ts || null,
      lastTs: last?.ts || null
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { exists: false, samples: 0, sizeBytes: 0, firstTs: null, lastTs: null };
    }
    throw err;
  }
}

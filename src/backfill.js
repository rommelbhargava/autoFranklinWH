import fs from 'node:fs/promises';
import { DATA_DIR } from './config.js';
import { DATASET_PATH } from './collector.js';

function toIsoDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Backfills up to `days` days of paired FranklinWH hourly history + Open-Meteo archive weather
 * into data/training_data.jsonl, deduplicating by timestamp.
 */
export async function backfillTrainingData({ client, config, days = 30 }) {
  if (config.franklinwh.mode !== 'cloud') {
    throw new Error('Backfill requires FranklinWH Cloud mode.');
  }

  const endDate = new Date();
  endDate.setDate(endDate.getDate() - 1); // up to yesterday
  const startDate = new Date(endDate);
  startDate.setDate(startDate.getDate() - Math.max(1, days - 1));

  const startStr = toIsoDate(startDate);
  const endStr = toIsoDate(endDate);
  const lat = Number(config.solar?.latitude ?? 32.7157);
  const lon = Number(config.solar?.longitude ?? -117.1611);
  const kwp = Number(config.solar?.kwp ?? 7.5);
  const efficiency = Number(config.solar?.systemEfficiency ?? 0.82);

  // 1. Fetch historical weather from Open-Meteo Archive API
  const weatherUrl =
    `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}` +
    `&start_date=${startStr}&end_date=${endStr}` +
    `&hourly=shortwave_radiation,cloud_cover,temperature_2m&temperature_unit=fahrenheit&timezone=auto`;

  const wRes = await fetch(weatherUrl);
  if (!wRes.ok) {
    throw new Error(`Open-Meteo archive failed: HTTP ${wRes.status}`);
  }
  const wJson = await wRes.json();
  const wMap = new Map();
  const wTimes = wJson?.hourly?.time || [];
  for (let i = 0; i < wTimes.length; i++) {
    const key = wTimes[i]; // YYYY-MM-DDTHH:00
    wMap.set(key, {
      radiationWm2: Number(wJson.hourly.shortwave_radiation?.[i] ?? 0),
      cloudPct: Number(wJson.hourly.cloud_cover?.[i] ?? 0),
      tempF: Number(wJson.hourly.temperature_2m?.[i] ?? 65)
    });
  }

  // 2. Load existing timestamps to avoid duplicates
  await fs.mkdir(DATA_DIR, { recursive: true });
  const existingTs = new Set();
  try {
    const raw = await fs.readFile(DATASET_PATH, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (obj.ts) existingTs.add(obj.ts);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // 3. Fetch FranklinWH daily power curves and aggregate to hourly samples
  const newLines = [];
  for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
    const dayStr = toIsoDate(d);
    let hist;
    try {
      hist = await client.getPowerHistory(config, dayStr);
    } catch {
      continue;
    }

    const hourlyBuckets = Array.from({ length: 24 }, () => ({
      count: 0,
      socSum: 0,
      solarSum: 0,
      loadSum: 0,
      gridSum: 0
    }));

    for (const pt of hist?.points || []) {
      const hour = Math.floor(pt.minuteOfDay / 60);
      if (hour < 0 || hour > 23 || pt.soc === null) continue;
      const b = hourlyBuckets[hour];
      b.count += 1;
      b.socSum += pt.soc;
      b.solarSum += pt.solarKw;
      b.loadSum += pt.homeLoadKw;
      b.gridSum += pt.gridImportKw;
    }

    for (let hour = 0; hour < 24; hour++) {
      const b = hourlyBuckets[hour];
      if (b.count === 0) continue;
      const hh = String(hour).padStart(2, '0');
      const localKey = `${dayStr}T${hh}:00`;
      const tsDate = new Date(`${dayStr}T${hh}:30:00`);
      const ts = tsDate.toISOString();
      if (existingTs.has(ts)) continue;

      const weather = wMap.get(localKey);
      const forecastHourSolarKw = weather
        ? Number(((weather.radiationWm2 / 1000) * kwp * efficiency).toFixed(3))
        : null;

      const sample = {
        ts,
        source: 'backfill',
        hour,
        minute: 30,
        dayOfWeek: tsDate.getDay(),
        month: tsDate.getMonth() + 1,
        soc: Number((b.socSum / b.count).toFixed(1)),
        solarPowerKw: Number((b.solarSum / b.count).toFixed(3)),
        homeLoadKw: Number((b.loadSum / b.count).toFixed(3)),
        gridPowerKw: Number((b.gridSum / b.count).toFixed(3)),
        weatherTempF: weather ? Math.round(weather.tempF) : null,
        weatherCloudPct: weather ? Math.round(weather.cloudPct) : null,
        forecastCurrentHourSolarKw: forecastHourSolarKw
      };
      existingTs.add(ts);
      newLines.push(JSON.stringify(sample));
    }
  }

  if (newLines.length > 0) {
    await fs.appendFile(DATASET_PATH, `${newLines.join('\n')}\n`, 'utf8');
  }

  return {
    ok: true,
    addedSamples: newLines.length,
    totalSamples: existingTs.size,
    range: `${startStr} to ${endStr}`
  };
}

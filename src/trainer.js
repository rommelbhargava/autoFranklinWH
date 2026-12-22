import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { DATASET_PATH } from './collector.js';

export const MODEL_PATH = path.join(DATA_DIR, 'model.json');

function solveLinearSystem(A, b) {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let maxRow = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[maxRow][col])) {
        maxRow = r;
      }
    }
    [M[col], M[maxRow]] = [M[maxRow], M[col]];

    const pivot = M[col][col];
    if (Math.abs(pivot) < 1e-10) continue;
    for (let j = col; j <= n; j++) M[col][j] /= pivot;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }
  return M.map((row) => row[n]);
}

function fitWeightedRidge(features, targets, weights, lambda = 1.0) {
  const d = features[0].length;
  const XtWX = Array.from({ length: d }, () => Array(d).fill(0));
  const XtWy = Array(d).fill(0);

  for (let i = 0; i < features.length; i++) {
    const x = features[i];
    const y = targets[i];
    const w = weights[i];
    for (let j = 0; j < d; j++) {
      XtWy[j] += w * x[j] * y;
      for (let k = 0; k < d; k++) {
        XtWX[j][k] += w * x[j] * x[k];
      }
    }
  }

  for (let j = 1; j < d; j++) {
    XtWX[j][j] += lambda;
  }

  return solveLinearSystem(XtWX, XtWy);
}

function dot(w, x) {
  let s = 0;
  for (let i = 0; i < w.length; i++) s += w[i] * x[i];
  return s;
}

export function solarFeatureVector(hour, formulaSolarKw, cloudPct) {
  const angle = (2 * Math.PI * hour) / 24;
  return [1, formulaSolarKw, (cloudPct ?? 25) / 100, Math.sin(angle), Math.cos(angle)];
}

export function loadFeatureVector(hour, dayOfWeek, tempF) {
  const angle = (2 * Math.PI * hour) / 24;
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6 ? 1 : 0;
  return [
    1,
    Math.sin(angle),
    Math.cos(angle),
    Math.sin(2 * angle),
    Math.cos(2 * angle),
    isWeekend,
    (tempF ?? 65) / 100
  ];
}

export async function trainModels() {
  const raw = await fs.readFile(DATASET_PATH, 'utf8');
  const rows = raw
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((r) => Number.isFinite(r.homeLoadKw) && Number.isFinite(r.solarPowerKw));

  if (rows.length < 24) {
    throw new Error(`Need at least 24 samples to train (currently ${rows.length}). Run Backfill first.`);
  }

  const nowMs = Date.now();
  const halfLifeDays = 45;
  const weightFor = (ts) => {
    const ageDays = Math.max(0, (nowMs - new Date(ts).getTime()) / (86400 * 1000));
    return Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
  };

  // Load model
  const loadX = [];
  const loadY = [];
  const loadW = [];

  // Solar model (daytime samples where formula or actual solar > 0)
  const solarX = [];
  const solarY = [];
  const solarW = [];

  for (const r of rows) {
    const w = weightFor(r.ts);
    loadX.push(loadFeatureVector(r.hour, r.dayOfWeek, r.weatherTempF));
    loadY.push(Math.max(0, r.homeLoadKw));
    loadW.push(w);

    if (r.forecastCurrentHourSolarKw !== null && r.forecastCurrentHourSolarKw !== undefined) {
      if (r.forecastCurrentHourSolarKw > 0.05 || r.solarPowerKw > 0.05) {
        solarX.push(solarFeatureVector(r.hour, r.forecastCurrentHourSolarKw, r.weatherCloudPct));
        solarY.push(Math.max(0, r.solarPowerKw));
        solarW.push(w);
      }
    }
  }

  const loadWeights = fitWeightedRidge(loadX, loadY, loadW, 1.5);
  const solarWeights = solarX.length >= 12 ? fitWeightedRidge(solarX, solarY, solarW, 1.0) : [0, 1, 0, 0, 0];

  const loadMaeKw =
    loadX.reduce((acc, x, i) => acc + Math.abs(Math.max(0.1, dot(loadWeights, x)) - loadY[i]), 0) / loadX.length;
  const solarMaeKw =
    solarX.length > 0
      ? solarX.reduce((acc, x, i) => acc + Math.abs(Math.max(0, dot(solarWeights, x)) - solarY[i]), 0) / solarX.length
      : 0;

  const model = {
    version: 1,
    trainedAt: new Date().toISOString(),
    sampleCount: rows.length,
    solarSampleCount: solarX.length,
    loadMaeKw: Number(loadMaeKw.toFixed(3)),
    solarMaeKw: Number(solarMaeKw.toFixed(3)),
    loadWeights: loadWeights.map((v) => Number(v.toFixed(6))),
    solarWeights: solarWeights.map((v) => Number(v.toFixed(6)))
  };

  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(MODEL_PATH, JSON.stringify(model, null, 2), 'utf8');
  return model;
}

export async function loadTrainedModel() {
  try {
    const raw = await fs.readFile(MODEL_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export function predictWithModel(model, { hour, dayOfWeek, tempF, formulaSolarKw, cloudPct }) {
  const predictedLoadKw = Number(
    Math.max(0.15, Math.min(12, dot(model.loadWeights, loadFeatureVector(hour, dayOfWeek, tempF)))).toFixed(3)
  );
  const predictedSolarKw =
    formulaSolarKw > 0.02
      ? Number(Math.max(0, dot(model.solarWeights, solarFeatureVector(hour, formulaSolarKw, cloudPct))).toFixed(3))
      : 0;
  return { predictedLoadKw, predictedSolarKw };
}

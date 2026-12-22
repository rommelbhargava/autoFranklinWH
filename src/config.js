import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

export const DEFAULT_CONFIG = {
  server: {
    host: '0.0.0.0',
    port: 8787
  },
  franklinwh: {
    mode: 'demo', // 'demo' | 'cloud'
    email: '',
    password: '',
    gatewayId: '',
    baseUrl: 'https://energy.franklinwh.com'
  },
  solar: {
    latitude: 32.7157,
    longitude: -117.1611,
    kwp: 7.5,
    systemEfficiency: 0.82
  },
  policy: {
    autoControlEnabled: false, // false = dry-run, true = live mode switching
    holdBatteryInSuperOffPeak: false, // true = prevent battery discharge during Super Off-Peak (e.g. EV charging)
    predictionMode: 'formula', // 'formula' | 'ml'
    batteryCapacityKwh: 13.6,
    maxChargeRateKw: 5.0,
    avgDaytimeLoadKw: 0.8,
    sunsetTargetSoc: 80,
    checkIntervalMinutes: 10,
    windowRules: {
      '00:00-06:00': { mode: 'manual', targetSoc: 20 },
      '06:00-10:00': { mode: 'manual', targetSoc: 0 },
      '10:00-14:00': { mode: 'auto', targetSoc: 55 },
      '14:00-16:00': { mode: 'manual', targetSoc: 0 },
      '16:00-21:00': { mode: 'manual', targetSoc: 0 },
      '21:00-24:00': { mode: 'manual', targetSoc: 0 }
    }
  }
};

function deepMerge(target, source) {
  const result = { ...target };
  for (const [key, value] of Object.entries(source || {})) {
    if (key === 'windowRules' && value && typeof value === 'object') {
      result.windowRules = value;
    } else if (value && typeof value === 'object' && !Array.isArray(value) && typeof target[key] === 'object') {
      result[key] = deepMerge(target[key], value);
    } else if (value !== undefined && key in target) {
      result[key] = value;
    }
  }
  return result;
}

export async function loadConfig() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = await fs.readFile(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return deepMerge(DEFAULT_CONFIG, parsed);
  } catch (err) {
    if (err.code === 'ENOENT') {
      await saveConfig(DEFAULT_CONFIG);
      return structuredClone(DEFAULT_CONFIG);
    }
    throw err;
  }
}

export async function saveConfig(nextConfig) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const merged = deepMerge(DEFAULT_CONFIG, nextConfig);
  await fs.writeFile(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

export function sanitizeConfigForClient(config) {
  const clone = structuredClone(config);
  if (clone.franklinwh.password) {
    clone.franklinwh.hasPassword = true;
    clone.franklinwh.password = '********';
  } else {
    clone.franklinwh.hasPassword = false;
  }
  return clone;
}

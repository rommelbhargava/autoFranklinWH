import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const RULES_PATH = path.join(DATA_DIR, 'rules.json');

export const DEFAULT_RULES = [
  {
    id: 'app-guard',
    name: 'App Mode Guard (Self-Consumption Only)',
    enabled: true,
    when: { notSelfConsumption: true },
    action: 'PAUSE'
  },
  {
    id: 'jit-grid-buy',
    name: 'Just-in-Time Grid Buy (Cost & Cycle Optimized)',
    enabled: true,
    when: {
      windowTargetPositive: true,
      socBelowTarget: true,
      solarShortOfTarget: true,
      jitReached: true
    },
    action: 'CHARGE_FROM_GRID'
  },
  {
    id: 'ev-super-off-peak-hold',
    name: 'Hold Battery in Super Off-Peak (EV Auto-Detect or Manual)',
    enabled: true,
    when: {
      effectiveHoldEv: true,
      isSuperOffPeak: true,
      reserveNeedsBump: true
    },
    action: 'HOLD_BATTERY_GRID_LOAD'
  },
  {
    id: 'restore-5-percent',
    name: 'Restore 5% Reserve Outside Buy/Hold',
    enabled: true,
    when: { shouldRestoreFivePercent: true },
    action: 'RETURN_TO_NORMAL'
  }
];

export async function loadRules() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = await fs.readFile(RULES_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length ? parsed : structuredClone(DEFAULT_RULES);
  } catch (err) {
    if (err.code === 'ENOENT') {
      await fs.writeFile(RULES_PATH, JSON.stringify(DEFAULT_RULES, null, 2), 'utf8');
      return structuredClone(DEFAULT_RULES);
    }
    throw err;
  }
}

export function evaluateRules(rules, ctx) {
  const list = Array.isArray(rules) && rules.length ? rules : DEFAULT_RULES;
  for (const rule of list) {
    if (!rule.enabled) continue;
    const conds = rule.when || {};
    const matched = Object.entries(conds).every(([key, expected]) => Boolean(ctx[key]) === Boolean(expected));
    if (matched) {
      return rule;
    }
  }
  return { id: 'default-hold', name: 'Default Hold', action: 'HOLD' };
}

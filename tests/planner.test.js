import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateChargingPlan } from '../src/planner.js';
import { WORK_MODES } from '../src/franklinwh.js';

const baseConfig = {
  policy: {
    autoControlEnabled: true,
    batteryCapacityKwh: 13.6,
    maxChargeRateKw: 5.0,
    avgDaytimeLoadKw: 0.8,
    sunsetTargetSoc: 80,
    windowRules: {
      '00:00-06:00': { enabled: true, mode: 'manual', targetSoc: 20 },
      '10:00-14:00': { enabled: true, mode: 'manual', targetSoc: 55 }
    }
  }
};

describe('SDG&E TOU-5 selectable windowRules planner', () => {
  it('waits after midnight and starts just-in-time before 6am to reach 20% Morning Work target', () => {
    const earlyPlan = evaluateChargingPlan({
      battery: { soc: 5, workMode: WORK_MODES.SELF_CONSUMPTION },
      forecast: { ok: true, remainingToSunsetKwh: 15, sunsetTime: '17:00' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 1, 30)
    });
    assert.equal(earlyPlan.action, 'HOLD');

    const jitPlan = evaluateChargingPlan({
      battery: { soc: 5, workMode: WORK_MODES.SELF_CONSUMPTION },
      forecast: { ok: true, remainingToSunsetKwh: 15, sunsetTime: '17:00' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 5, 30)
    });
    assert.equal(jitPlan.activeTargetSoc, 20);
    assert.equal(jitPlan.action, 'CHARGE_FROM_GRID');
    assert.equal(jitPlan.recommendedWorkMode, WORK_MODES.EMERGENCY_BACKUP);
  });

  it('buys power in selected 10am-2pm window just-in-time to reach 2pm target', () => {
    const plan = evaluateChargingPlan({
      battery: { soc: 25, workMode: WORK_MODES.SELF_CONSUMPTION },
      forecast: { ok: true, remainingToSunsetKwh: 6.0, sunsetTime: '17:00' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 13, 15)
    });

    assert.equal(plan.activeTargetSoc, 55);
    assert.equal(plan.action, 'CHARGE_FROM_GRID');
    assert.equal(plan.recommendedWorkMode, WORK_MODES.EMERGENCY_BACKUP);
  });

  it('exits Emergency Backup when a TOU-5 row is unselected/disabled', () => {
    const plan = evaluateChargingPlan({
      battery: { soc: 50, workMode: WORK_MODES.EMERGENCY_BACKUP },
      forecast: { ok: true, remainingToSunsetKwh: 3.0, sunsetTime: '17:00' },
      config: baseConfig,
      plannerOwnsCharge: true,
      now: new Date(2026, 11, 21, 14, 15)
    });

    assert.equal(plan.action, 'RETURN_TO_NORMAL');
    assert.equal(plan.recommendedWorkMode, WORK_MODES.SELF_CONSUMPTION);
  });

  it('auto-calculates 2pm target from afternoon solar forecast when row mode is auto', () => {
    const autoConfig = {
      policy: {
        ...baseConfig.policy,
        windowRules: {
          '00:00-06:00': { enabled: true, mode: 'manual', targetSoc: 20 },
          '10:00-14:00': { enabled: true, mode: 'auto', targetSoc: 55 }
        }
      }
    };
    const plan = evaluateChargingPlan({
      battery: { soc: 30, workMode: WORK_MODES.SELF_CONSUMPTION },
      forecast: {
        ok: true,
        remainingToSunsetKwh: 7.0,
        afterTwoPmToSunsetKwh: 5.12,
        sunsetTime: '17:00'
      },
      config: autoConfig,
      now: new Date(2026, 11, 21, 13, 15)
    });

    assert.equal(plan.autoMiddayTargetSoc, 60);
    assert.equal(plan.activeTargetSoc, 60);
    assert.equal(plan.action, 'CHARGE_FROM_GRID');
  });

  it('pauses planner when FranklinWH is not in Self-Consumption 5% reserve', () => {
    const touPlan = evaluateChargingPlan({
      battery: { soc: 10, workMode: WORK_MODES.TOU, selfConsumptionReserveSoc: 5 },
      forecast: { ok: true, remainingToSunsetKwh: 5.0, sunsetTime: '17:00' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 5, 30)
    });
    assert.equal(touPlan.plannerActive, false);
    assert.equal(touPlan.action, 'HOLD');
    assert.equal(touPlan.modeChangeNeeded, false);

    const highReservePlan = evaluateChargingPlan({
      battery: { soc: 10, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 25 },
      forecast: { ok: true, remainingToSunsetKwh: 5.0, sunsetTime: '17:00' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 5, 30)
    });
    assert.equal(highReservePlan.plannerActive, false);
    assert.equal(highReservePlan.action, 'HOLD');
  });
});

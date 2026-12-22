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
      '00:00-06:00': { mode: 'manual', targetSoc: 20 },
      '06:00-10:00': { mode: 'manual', targetSoc: 0 },
      '10:00-14:00': { mode: 'manual', targetSoc: 55 },
      '14:00-16:00': { mode: 'manual', targetSoc: 0 },
      '16:00-21:00': { mode: 'manual', targetSoc: 0 },
      '21:00-24:00': { mode: 'manual', targetSoc: 0 }
    }
  }
};

describe('SDG&E TOU-5 slider-based windowRules planner', () => {
  it('waits after midnight and starts just-in-time before 6am when slider is 20%', () => {
    const earlyPlan = evaluateChargingPlan({
      battery: { soc: 5, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: { ok: true, remainingToSunsetKwh: 15, sunsetTime: '17:00' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 1, 30)
    });
    assert.equal(earlyPlan.action, 'HOLD');

    const jitPlan = evaluateChargingPlan({
      battery: { soc: 5, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: { ok: true, remainingToSunsetKwh: 15, sunsetTime: '17:00' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 5, 30)
    });
    assert.equal(jitPlan.activeTargetSoc, 20);
    assert.equal(jitPlan.action, 'CHARGE_FROM_GRID');
    assert.equal(jitPlan.recommendedWorkMode, WORK_MODES.EMERGENCY_BACKUP);
  });

  it('buys power in 10am-2pm window when slider is 55% and solar alone will not reach 55% by 2pm', () => {
    const plan = evaluateChargingPlan({
      battery: { soc: 25, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: { ok: true, remainingToSunsetKwh: 6.0, hourlySolarKw: Array(24).fill(0.5), sunsetTime: '17:00' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 13, 15)
    });

    assert.equal(plan.activeTargetSoc, 55);
    assert.equal(plan.action, 'CHARGE_FROM_GRID');
    assert.equal(plan.recommendedWorkMode, WORK_MODES.EMERGENCY_BACKUP);
  });

  it('discharges normally and exits Emergency Backup when slider is 0%', () => {
    const plan = evaluateChargingPlan({
      battery: { soc: 50, workMode: WORK_MODES.EMERGENCY_BACKUP },
      forecast: { ok: true, remainingToSunsetKwh: 3.0, sunsetTime: '17:00' },
      config: baseConfig,
      plannerOwnsCharge: true,
      now: new Date(2026, 11, 21, 14, 15)
    });

    assert.equal(plan.activeTargetSoc, 0);
    assert.equal(plan.action, 'RETURN_TO_NORMAL');
    assert.equal(plan.recommendedWorkMode, WORK_MODES.SELF_CONSUMPTION);
  });

  it('auto-calculates 2pm target from afternoon solar forecast when row mode is auto', () => {
    const autoConfig = {
      policy: {
        ...baseConfig.policy,
        windowRules: {
          ...baseConfig.policy.windowRules,
          '10:00-14:00': { mode: 'auto', targetSoc: 55 }
        }
      }
    };
    const plan = evaluateChargingPlan({
      battery: { soc: 30, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: {
        ok: true,
        remainingToSunsetKwh: 7.0,
        afterTwoPmToSunsetKwh: 5.12,
        hourlySolarKw: Array(24).fill(0.5),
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
  });

  it('holds battery at current SoC during Super Off-Peak when holdBatteryInSuperOffPeak is enabled, then restores 5%', () => {
    const holdConfig = {
      policy: {
        ...baseConfig.policy,
        holdBatteryInSuperOffPeak: true
      }
    };
    const superOffPeakPlan = evaluateChargingPlan({
      battery: { soc: 44, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: { ok: true, remainingToSunsetKwh: 15, hourlySolarKw: Array(24).fill(3), sunsetTime: '17:00' },
      config: holdConfig,
      now: new Date(2026, 11, 21, 11, 0)
    });
    assert.equal(superOffPeakPlan.action, 'HOLD_BATTERY_GRID_LOAD');
    assert.equal(superOffPeakPlan.recommendedWorkMode, WORK_MODES.SELF_CONSUMPTION);
    assert.equal(superOffPeakPlan.recommendedReserveSoc, 44);
    assert.equal(superOffPeakPlan.modeChangeNeeded, true);

    const afterSuperOffPeakPlan = evaluateChargingPlan({
      battery: { soc: 50, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 44 },
      forecast: { ok: true, remainingToSunsetKwh: 5, sunsetTime: '17:00' },
      config: holdConfig,
      plannerOwnsHold: false,
      now: new Date(2026, 11, 21, 14, 15)
    });
    assert.equal(afterSuperOffPeakPlan.action, 'RETURN_TO_NORMAL');
    assert.equal(afterSuperOffPeakPlan.recommendedReserveSoc, 5);
    assert.equal(afterSuperOffPeakPlan.modeChangeNeeded, true);
  });

  it('accounts for high live EV/home load so Auto 10am-2pm buys grid power to hit sunset goal', () => {
    const autoConfig = {
      policy: {
        ...baseConfig.policy,
        sunsetTargetSoc: 90,
        windowRules: {
          ...baseConfig.policy.windowRules,
          '10:00-14:00': { mode: 'auto', targetSoc: 0 }
        }
      }
    };
    const plan = evaluateChargingPlan({
      battery: { soc: 21, homeLoadKw: 7.5, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: {
        ok: true,
        remainingToSunsetKwh: 14.0,
        afterTwoPmToSunsetKwh: 6.48,
        hourlySolarKw: Array(24).fill(2.5),
        sunsetTime: '17:00'
      },
      config: autoConfig,
      now: new Date(2026, 11, 21, 13, 15)
    });
    assert.equal(plan.willReachSunsetTargetBySolar, false);
    assert.equal(plan.action, 'CHARGE_FROM_GRID');
  });

  it('does not let EV load before 2pm cancel out afternoon solar after 2pm', () => {
    const autoConfig = {
      policy: {
        ...baseConfig.policy,
        sunsetTargetSoc: 90,
        windowRules: {
          ...baseConfig.policy.windowRules,
          '10:00-14:00': { mode: 'auto', targetSoc: 0 }
        }
      }
    };
    const hourlySolar = Array(24).fill(0);
    hourlySolar[12] = 2.5;
    hourlySolar[13] = 2.5;
    hourlySolar[14] = 2.5;
    hourlySolar[15] = 2.0;
    hourlySolar[16] = 1.0; // 5.5 kWh after 2pm - 2.4 kWh load = 3.1 kWh net (~22.8% gain)
    const plan = evaluateChargingPlan({
      battery: { soc: 70, homeLoadKw: 8.0, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: {
        ok: true,
        remainingToSunsetKwh: 10.5,
        afterTwoPmToSunsetKwh: 5.5,
        hourlySolarKw: hourlySolar,
        sunsetTime: '17:00'
      },
      config: autoConfig,
      now: new Date(2026, 11, 21, 12, 0)
    });
    // 70% + ~22.8% = 92.8% >= 90% sunset goal => should NOT buy grid power (holds battery for EV instead)
    assert.equal(plan.willReachSunsetTargetBySolar, true);
    assert.equal(plan.action, 'HOLD_BATTERY_GRID_LOAD');
  });

  it('auto-detects EV charging (>=3 kW) in Super Off-Peak and triggers EV drain alert on excess solar', () => {
    const evPlan = evaluateChargingPlan({
      battery: { soc: 35, homeLoadKw: 7.2, batteryPowerKw: 0.5, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: { ok: true, remainingToSunsetKwh: 10, hourlySolarKw: Array(24).fill(1.5), sunsetTime: '17:00', sunriseTime: '06:45' },
      config: baseConfig,
      now: new Date(2026, 11, 21, 11, 0)
    });
    assert.equal(evPlan.evDetected, true);
    assert.equal(evPlan.action, 'HOLD_BATTERY_GRID_LOAD');

    const excessPlan = evaluateChargingPlan({
      battery: { soc: 85, homeLoadKw: 0.5, solarPowerKw: 4.5, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: { ok: true, remainingToSunsetKwh: 12.0, hourlySolarKw: Array(24).fill(3.0), sunsetTime: '17:00', sunriseTime: '06:45' },
      config: { policy: { ...baseConfig.policy, sunsetTargetSoc: 90 } },
      now: new Date(2026, 11, 21, 14, 15)
    });
    assert.ok(excessPlan.excessAboveTargetKwh >= 1.0);
    assert.ok(excessPlan.evDrainAlert);
  });

  it('uses min(06:00, Sunrise) for Morning Work JIT deadline in Summer', () => {
    const summerMorningPlan = evaluateChargingPlan({
      battery: { soc: 5, workMode: WORK_MODES.SELF_CONSUMPTION, selfConsumptionReserveSoc: 5 },
      forecast: { ok: true, remainingToSunsetKwh: 20, sunriseTime: '05:40', sunsetTime: '19:45' },
      config: baseConfig,
      now: new Date(2026, 5, 21, 5, 10) // 05:10 AM, 30 min before 05:40 sunrise
    });
    assert.equal(summerMorningPlan.action, 'CHARGE_FROM_GRID');
  });
});

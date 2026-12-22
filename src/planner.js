import { WORK_MODES } from './franklinwh.js';

export function parseTimeToMinutes(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

export function formatMinutesToHhmm(totalMinutes) {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function isTimeInWindow(now, startHhmm, endHhmm) {
  const current = now.getHours() * 60 + now.getMinutes();
  const start = parseTimeToMinutes(startHhmm);
  const end = parseTimeToMinutes(endHhmm);
  if (start === end) return true;
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

function getJustInTimeStartMinutes(windowStart, windowEnd, currentSoc, targetSoc, capacityKwh, maxChargeRateKw) {
  const startMins = parseTimeToMinutes(windowStart);
  const endMins = parseTimeToMinutes(windowEnd);
  const kwhNeeded = Math.max(0, ((targetSoc - currentSoc) / 100) * capacityKwh);
  const chargeMins = (kwhNeeded / Math.max(0.5, maxChargeRateKw)) * 60 + 10; // +10 min buffer
  return Math.max(startMins, Math.min(endMins, Math.floor(endMins - chargeMins)));
}

const FALLBACK_PERIODS = [
  { name: 'super-off-peak', start: '00:00', end: '06:00', waveType: 4 },
  { name: 'off-peak', start: '06:00', end: '10:00', waveType: 0 },
  { name: 'super-off-peak', start: '10:00', end: '14:00', waveType: 4 },
  { name: 'off-peak', start: '14:00', end: '16:00', waveType: 0 },
  { name: 'on-peak', start: '16:00', end: '21:00', waveType: 2 },
  { name: 'off-peak', start: '21:00', end: '24:00', waveType: 0 }
];

/**
 * Evaluates charging against the user's selected TOU-5 rows (policy.windowRules).
 * Only enabled rows are allowed to buy grid power (using Just-in-Time start at maxChargeRateKw).
 * Outside enabled rows, battery discharges normally down to 5% reserve.
 */
export function evaluateChargingPlan({
  battery,
  forecast,
  schedule,
  config,
  plannerOwnsCharge = false,
  now = new Date()
}) {
  const policy = config.policy || {};
  const capacityKwh = Number(policy.batteryCapacityKwh ?? 13.6);
  const maxChargeRateKw = Number(policy.maxChargeRateKw ?? 5.0);
  const avgLoadKw = Number(policy.avgDaytimeLoadKw ?? 0.8);
  const sunsetTargetSoc = Number(policy.sunsetTargetSoc ?? 80);
  const windowRules = policy.windowRules || {};

  const currentSoc = Number(battery?.soc ?? 0);
  const currentWorkMode = Number(battery?.workMode ?? WORK_MODES.SELF_CONSUMPTION);
  const reserveSoc = battery?.selfConsumptionReserveSoc;
  const isSelfConsumption5 =
    currentWorkMode === WORK_MODES.SELF_CONSUMPTION && (reserveSoc === null || reserveSoc === undefined || Number(reserveSoc) === 5);
  const isPlannerCharging = currentWorkMode === WORK_MODES.EMERGENCY_BACKUP && Boolean(plannerOwnsCharge);
  const plannerActive = isSelfConsumption5 || isPlannerCharging;

  const sunsetMinutes = parseTimeToMinutes(forecast?.sunsetTime || '17:00');
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const hoursUntilSunset = Math.max(0, (sunsetMinutes - nowMinutes) / 60);
  const hoursAfterTwoPm = Math.max(0, (sunsetMinutes - 14 * 60) / 60);

  const forecastAvailable = Boolean(forecast?.ok);
  const remainingSolarKwh = Number(forecast?.remainingToSunsetKwh ?? 0);
  const afterTwoPmSolarKwh = Number(forecast?.afterTwoPmToSunsetKwh ?? 0);
  const netSolarSurplusKwh = Math.max(0, remainingSolarKwh - hoursUntilSunset * avgLoadKw);
  const netSolarAfterTwoPmKwh = Math.max(0, afterTwoPmSolarKwh - hoursAfterTwoPm * avgLoadKw);
  const solarGainAfterTwoPmPct = (netSolarAfterTwoPmKwh / capacityKwh) * 100;

  const autoMiddayTargetSoc = forecastAvailable
    ? Math.max(5, Math.min(sunsetTargetSoc, Math.round(sunsetTargetSoc - solarGainAfterTwoPmPct)))
    : sunsetTargetSoc;

  const projectedSunsetSoc = Math.min(
    100,
    Number((currentSoc + (netSolarSurplusKwh / capacityKwh) * 100).toFixed(1))
  );
  const willReachSunsetTargetBySolar = forecastAvailable && projectedSunsetSoc >= sunsetTargetSoc;

  const periods = schedule?.periods?.length ? schedule.periods : FALLBACK_PERIODS;
  const activePeriod = periods.find((p) => isTimeInWindow(now, p.start, p.end)) || periods[0];
  const windowKey = `${activePeriod.start}-${activePeriod.end}`;
  const activeRule = windowRules[windowKey];

  let phase = !plannerActive
    ? 'PAUSED (NOT SELF-CONSUMPTION 5%)'
    : activeRule?.enabled
      ? `BUY_WINDOW (${windowKey})`
      : 'DISCHARGE_NORMAL';
  let activeTargetSoc = sunsetTargetSoc;
  let action = 'HOLD';
  let recommendedWorkMode = currentWorkMode;
  const reasons = [];

  if (!plannerActive) {
    reasons.push(
      `Planner paused: active only when FranklinWH is in Self-Consumption with 5% reserve (currently ${battery?.workModeLabel || `Mode ${currentWorkMode}`}${reserveSoc !== null && reserveSoc !== undefined ? `, Self-Consumption reserve ${reserveSoc}%` : ''}).`
    );
  } else if (activeRule?.enabled) {
    const isAuto = activeRule.mode === 'auto';
    activeTargetSoc = isAuto ? autoMiddayTargetSoc : Number(activeRule.targetSoc ?? 20);

    const jitStartMins = getJustInTimeStartMinutes(
      activePeriod.start,
      activePeriod.end,
      currentSoc,
      activeTargetSoc,
      capacityKwh,
      maxChargeRateKw
    );
    const jitStartHhmm = formatMinutesToHhmm(jitStartMins);

    if (isAuto && !forecastAvailable) {
      reasons.push('Solar forecast unavailable for Auto window; holding current mode.');
    } else if (isAuto && willReachSunsetTargetBySolar) {
      reasons.push(
        `Window ${windowKey}: Solar projects ${projectedSunsetSoc}% by sunset (${forecast.sunsetTime}), meeting ${sunsetTargetSoc}% goal without buying grid power.`
      );
      if (currentWorkMode === WORK_MODES.EMERGENCY_BACKUP) {
        action = 'RETURN_TO_NORMAL';
        recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
        reasons.push('Returning to Self-Consumption so solar finishes charging.');
      }
    } else if (currentSoc < activeTargetSoc) {
      if (nowMinutes >= jitStartMins) {
        action = 'CHARGE_FROM_GRID';
        recommendedWorkMode = WORK_MODES.EMERGENCY_BACKUP;
        reasons.push(
          `Window ${windowKey} (${activePeriod.name}): JIT start ${jitStartHhmm} reached at ${maxChargeRateKw} kW. Charging ${currentSoc}% -> ${activeTargetSoc}%.`
        );
      } else {
        reasons.push(
          `Window ${windowKey} (${activePeriod.name}): Battery is ${currentSoc}% (< ${activeTargetSoc}%). Waiting until ${jitStartHhmm} (JIT at ${maxChargeRateKw} kW).`
        );
      }
    } else {
      reasons.push(
        `Window ${windowKey} target (${activeTargetSoc}%) reached (${currentSoc}%).`
      );
      if (currentWorkMode === WORK_MODES.EMERGENCY_BACKUP) {
        action = 'RETURN_TO_NORMAL';
        recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
        reasons.push('Returning to Self-Consumption (5% reserve).');
      }
    }
  } else {
    reasons.push(
      `Current period ${windowKey} (${activePeriod.name}) is not selected for buying. Discharging normally (5% reserve). Projected sunset SoC: ${projectedSunsetSoc}%.`
    );
    if (currentWorkMode === WORK_MODES.EMERGENCY_BACKUP) {
      action = 'RETURN_TO_NORMAL';
      recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
      reasons.push('Exiting Emergency Backup outside selected buy windows.');
    }
  }

  return {
    evaluatedAt: now.toISOString(),
    plannerActive,
    phase,
    windowKey,
    activeTargetSoc,
    autoMiddayTargetSoc,
    sunsetTargetSoc,
    currentSoc,
    projectedSunsetSoc,
    willReachSunsetTargetBySolar,
    action,
    recommendedWorkMode,
    modeChangeNeeded: recommendedWorkMode !== currentWorkMode,
    autoControlEnabled: Boolean(policy.autoControlEnabled),
    reasons
  };
}

/**
 * Generates a 24-hour forecasted SoC & suggested grid-charging curve for today.
 */
export function buildForecastedChargingCurve({ battery, forecast, schedule, plan, config, now = new Date() }) {
  const policy = config.policy || {};
  const capacityKwh = Number(policy.batteryCapacityKwh ?? 13.6);
  const maxChargeRateKw = Number(policy.maxChargeRateKw ?? 5.0);
  const avgLoadKw = Number(policy.avgDaytimeLoadKw ?? 0.8);
  const sunsetTargetSoc = Number(policy.sunsetTargetSoc ?? 80);
  const windowRules = policy.windowRules || {};
  const periods = schedule?.periods?.length ? schedule.periods : FALLBACK_PERIODS;

  const hourlySolar = forecast?.hourlySolarKw || Array(24).fill(0);
  const currentHour = now.getHours();
  let simSoc = Number(battery?.soc ?? 20);

  const points = [];
  for (let hour = 0; hour < 24; hour++) {
    if (hour < currentHour) {
      points.push({ hour, forecastSoc: null, suggestedGridKw: 0, forecastSolarKw: hourlySolar[hour] || 0 });
      continue;
    }

    const solarKw = Number(hourlySolar[hour] || 0);
    const loadKw = hour >= 16 && hour <= 21 ? avgLoadKw * 1.4 : avgLoadKw;
    const simTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 30);
    const period = periods.find((p) => isTimeInWindow(simTime, p.start, p.end));
    const rule = period ? windowRules[`${period.start}-${period.end}`] : null;

    let suggestedGridKw = 0;
    if (rule?.enabled) {
      const target = rule.mode === 'auto' ? (plan?.autoMiddayTargetSoc ?? sunsetTargetSoc) : Number(rule.targetSoc ?? 20);
      const endHour = Math.floor(parseTimeToMinutes(period.end) / 60);
      const hoursLeft = Math.max(1, endHour - hour);
      const skipAuto = rule.mode === 'auto' && plan?.willReachSunsetTargetBySolar;
      if (!skipAuto && simSoc < target) {
        const neededKwh = ((target - simSoc) / 100) * capacityKwh;
        suggestedGridKw = Number(Math.min(maxChargeRateKw, Math.max(0, neededKwh / hoursLeft + loadKw - solarKw)).toFixed(2));
        simSoc = Math.min(target, simSoc + ((suggestedGridKw + solarKw - loadKw) / capacityKwh) * 100);
      } else {
        simSoc = Math.max(5, Math.min(100, simSoc + ((solarKw - loadKw) / capacityKwh) * 100));
      }
    } else {
      simSoc = Math.max(5, Math.min(100, simSoc + ((solarKw - loadKw) / capacityKwh) * 100));
    }

    points.push({
      hour,
      forecastSoc: Number(simSoc.toFixed(1)),
      suggestedGridKw,
      forecastSolarKw: Number(solarKw.toFixed(2)),
      sunsetTargetSoc
    });
  }

  return points;
}

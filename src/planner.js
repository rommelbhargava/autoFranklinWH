import { WORK_MODES } from './franklinwh.js';
import { predictWithModel } from './trainer.js';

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

function getSolarInWindowKwh(forecast, startHour, endHour) {
  const hourly = forecast?.hourlySolarKw;
  if (!Array.isArray(hourly) || hourly.length < 24) return 0;
  let total = 0;
  for (let h = Math.max(0, startHour); h < Math.min(24, endHour); h++) {
    total += Number(hourly[h] || 0);
  }
  return total;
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
 * Evaluates charging against slider-based TOU-5 window rules:
 * - Slider = 0: Discharge normally (no grid buy; no export unless battery is full).
 * - Slider > 0 (or Auto): Target that SoC by the end of the window, using weather
 *   (solar forecast) and charging speed (maxChargeRateKw) to decide when to buy.
 */
export function evaluateChargingPlan({
  battery,
  forecast,
  schedule,
  config,
  mlModel = null,
  plannerOwnsCharge = false,
  plannerOwnsHold = false,
  now = new Date()
}) {
  const policy = config.policy || {};
  const capacityKwh = Number(policy.batteryCapacityKwh ?? 13.6);
  const maxChargeRateKw = Number(policy.maxChargeRateKw ?? 5.0);
  const avgLoadKw = Number(policy.avgDaytimeLoadKw ?? 0.8);
  const sunsetTargetSoc = Number(policy.sunsetTargetSoc ?? 80);
  const holdInSuperOffPeak = Boolean(policy.holdBatteryInSuperOffPeak);
  const windowRules = policy.windowRules || {};
  const useMl = policy.predictionMode === 'ml' && Boolean(mlModel?.loadWeights);
  const predictionModeUsed = useMl ? 'ml' : 'formula';

  const currentSoc = Number(battery?.soc ?? 0);
  const currentWorkMode = Number(battery?.workMode ?? WORK_MODES.SELF_CONSUMPTION);
  const reserveSoc = battery?.selfConsumptionReserveSoc;
  const isSelfConsumption5 =
    currentWorkMode === WORK_MODES.SELF_CONSUMPTION &&
    (reserveSoc === null || reserveSoc === undefined || Number(reserveSoc) === 5);
  const isSelfConsumptionHold =
    currentWorkMode === WORK_MODES.SELF_CONSUMPTION && holdInSuperOffPeak;
  const isPlannerCharging = currentWorkMode === WORK_MODES.EMERGENCY_BACKUP && Boolean(plannerOwnsCharge);
  const isPlannerHolding = currentWorkMode === WORK_MODES.SELF_CONSUMPTION && Boolean(plannerOwnsHold);
  const plannerActive = isSelfConsumption5 || isSelfConsumptionHold || isPlannerCharging || isPlannerHolding;

  const sunsetMinutes = parseTimeToMinutes(forecast?.sunsetTime || '17:00');
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const hoursUntilSunset = Math.max(0, (sunsetMinutes - nowMinutes) / 60);
  const hoursAfterTwoPm = Math.max(0, (sunsetMinutes - 14 * 60) / 60);

  const periods = schedule?.periods?.length ? schedule.periods : FALLBACK_PERIODS;
  const activePeriod = periods.find((p) => isTimeInWindow(now, p.start, p.end)) || periods[0];
  const windowKey = `${activePeriod.start}-${activePeriod.end}`;
  const activeRule = windowRules[windowKey] || { mode: 'manual', targetSoc: 0 };

  const liveLoadKw = Number(battery?.homeLoadKw);
  const windowEndMins = parseTimeToMinutes(activePeriod.end);
  const hoursLeftInWindow = Math.max(0, (windowEndMins - nowMinutes) / 60);
  const effectiveWindowLoadKw =
    Number.isFinite(liveLoadKw) && liveLoadKw > avgLoadKw ? liveLoadKw : avgLoadKw;

  const forecastAvailable = Boolean(forecast?.ok);
  const sunsetHour = Math.ceil(sunsetMinutes / 60);
  const currentHour = now.getHours();
  const tempF = forecast?.weather?.tempF ?? 65;
  const cloudPct = forecast?.weather?.cloudPct ?? forecast?.todayCloudCoverPct ?? 25;
  const dayOfWeek = now.getDay();

  let remainingSolarKwh = Number(forecast?.remainingToSunsetKwh ?? 0);
  let afterTwoPmSolarKwh = Number(forecast?.afterTwoPmToSunsetKwh ?? 0);
  let expectedLoadToSunsetKwh =
    hoursLeftInWindow * effectiveWindowLoadKw +
    Math.max(0, hoursUntilSunset - hoursLeftInWindow) * avgLoadKw;
  let expectedLoadAfterTwoPmKwh = hoursAfterTwoPm * avgLoadKw;

  if (useMl && forecastAvailable && Array.isArray(forecast?.hourlySolarKw)) {
    remainingSolarKwh = 0;
    afterTwoPmSolarKwh = 0;
    expectedLoadToSunsetKwh = 0;
    expectedLoadAfterTwoPmKwh = 0;
    const windowEndHour = Math.floor(windowEndMins / 60);
    for (let h = currentHour; h < sunsetHour && h < 24; h++) {
      const pred = predictWithModel(mlModel, {
        hour: h,
        dayOfWeek,
        tempF,
        formulaSolarKw: Number(forecast.hourlySolarKw[h] || 0),
        cloudPct
      });
      remainingSolarKwh += pred.predictedSolarKw;
      const hLoad = h < windowEndHour ? Math.max(pred.predictedLoadKw, effectiveWindowLoadKw) : pred.predictedLoadKw;
      expectedLoadToSunsetKwh += hLoad;
      if (h >= 14) {
        afterTwoPmSolarKwh += pred.predictedSolarKw;
        expectedLoadAfterTwoPmKwh += pred.predictedLoadKw;
      }
    }
  }

  const netSolarSurplusKwh = Math.max(0, remainingSolarKwh - expectedLoadToSunsetKwh);
  const netSolarAfterTwoPmKwh = Math.max(0, afterTwoPmSolarKwh - expectedLoadAfterTwoPmKwh);
  const solarGainAfterTwoPmPct = (netSolarAfterTwoPmKwh / capacityKwh) * 100;

  const autoMiddayTargetSoc = forecastAvailable
    ? Math.max(0, Math.min(sunsetTargetSoc, Math.round(sunsetTargetSoc - solarGainAfterTwoPmPct)))
    : sunsetTargetSoc;

  const projectedSunsetSoc = Math.min(
    100,
    Number((currentSoc + (netSolarSurplusKwh / capacityKwh) * 100).toFixed(1))
  );
  const kwhToFull = Math.max(0, ((100 - currentSoc) / 100) * capacityKwh);
  const projectedSurplusKwh = forecastAvailable
    ? Number(Math.max(0, netSolarSurplusKwh - kwhToFull).toFixed(2))
    : 0;
  const willReachSunsetTargetBySolar = forecastAvailable && projectedSunsetSoc >= sunsetTargetSoc;

  const isAuto = activeRule.mode === 'auto';
  const rawTargetSoc = isAuto
    ? willReachSunsetTargetBySolar
      ? 0
      : autoMiddayTargetSoc
    : Number(activeRule.targetSoc ?? 0);
  const isTargetActive = rawTargetSoc > 0;

  let phase = !plannerActive
    ? 'PAUSED (NOT SELF-CONSUMPTION 5%)'
    : isTargetActive
      ? `TARGET ${rawTargetSoc}% (${windowKey})`
      : `DISCHARGE (${windowKey})`;
  let activeTargetSoc = isTargetActive ? rawTargetSoc : 0;
  let action = 'HOLD';
  let recommendedWorkMode = currentWorkMode;
  let recommendedReserveSoc = 5;
  let nextEvent = 'Monitoring battery & solar forecast';
  let nextEventTime = null;
  let nextEventShort = '';
  const reasons = [];

  if (!plannerActive) {
    nextEvent = 'Paused — set FranklinWH to Self-Consumption (5% reserve) to activate';
    reasons.push(
      `Planner paused: active only when FranklinWH is in Self-Consumption with 5% reserve (currently ${battery?.workModeLabel || `Mode ${currentWorkMode}`}${reserveSoc !== null && reserveSoc !== undefined ? `, reserve ${reserveSoc}%` : ''}).`
    );
  } else if (isTargetActive) {
    const windowEndHour = Math.floor(parseTimeToMinutes(activePeriod.end) / 60);
    const currentHour = now.getHours();
    const hoursLeftInWindow = Math.max(0, (parseTimeToMinutes(activePeriod.end) - nowMinutes) / 60);
    const solarRestOfWindowKwh = forecastAvailable
      ? getSolarInWindowKwh(forecast, currentHour, windowEndHour)
      : 0;
    const netSolarInWindowKwh = solarRestOfWindowKwh - hoursLeftInWindow * effectiveWindowLoadKw;
    const projectedWindowEndSoc = Math.min(
      100,
      Number((currentSoc + (netSolarInWindowKwh / capacityKwh) * 100).toFixed(1))
    );

    const jitStartMins = getJustInTimeStartMinutes(
      activePeriod.start,
      activePeriod.end,
      currentSoc,
      rawTargetSoc,
      capacityKwh,
      maxChargeRateKw
    );
    const jitStartHhmm = formatMinutesToHhmm(jitStartMins);

    if (isAuto && !forecastAvailable) {
      nextEvent = 'Waiting for solar forecast';
      reasons.push('Solar forecast unavailable for Auto window; holding current mode.');
    } else if (forecastAvailable && projectedWindowEndSoc >= rawTargetSoc) {
      nextEvent = `Solar projected to reach ${rawTargetSoc}% by ${activePeriod.end} (no grid buy needed)`;
      reasons.push(
        `Window ${windowKey}: Weather/solar forecast projects ${projectedWindowEndSoc}% by ${activePeriod.end} (meets ${rawTargetSoc}% target without buying grid power).`
      );
      if (currentWorkMode === WORK_MODES.EMERGENCY_BACKUP) {
        action = 'RETURN_TO_NORMAL';
        recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
        reasons.push('Returning to Self-Consumption so solar finishes charging.');
      }
    } else if (currentSoc < rawTargetSoc) {
      if (nowMinutes >= jitStartMins) {
        action = 'CHARGE_FROM_GRID';
        recommendedWorkMode = WORK_MODES.EMERGENCY_BACKUP;
        nextEvent = `Buying grid power now until ${activePeriod.end} (target ${rawTargetSoc}%)`;
        nextEventTime = activePeriod.end;
        nextEventShort = `End Buy (${rawTargetSoc}%)`;
        reasons.push(
          `Window ${windowKey}: JIT start ${jitStartHhmm} reached at ${maxChargeRateKw} kW. Charging ${currentSoc}% -> ${rawTargetSoc}% by ${activePeriod.end}.`
        );
      } else {
        nextEvent = `Battery will start buying at ${jitStartHhmm} to reach ${rawTargetSoc}% by ${activePeriod.end}`;
        nextEventTime = jitStartHhmm;
        nextEventShort = `Buy -> ${rawTargetSoc}%`;
        reasons.push(
          `Window ${windowKey}: Battery ${currentSoc}% (< ${rawTargetSoc}% target). Waiting until ${jitStartHhmm} (JIT at ${maxChargeRateKw} kW) while solar charges first.`
        );
      }
    } else {
      nextEvent = `Target ${rawTargetSoc}% reached — holding until ${activePeriod.end}`;
      nextEventTime = activePeriod.end;
      nextEventShort = 'End Window';
      reasons.push(`Window ${windowKey} target (${rawTargetSoc}%) reached (${currentSoc}%).`);
      if (currentWorkMode === WORK_MODES.EMERGENCY_BACKUP) {
        action = 'RETURN_TO_NORMAL';
        recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
        reasons.push('Returning to Self-Consumption (5% reserve).');
      }
    }
  } else {
    const idx = periods.indexOf(activePeriod);
    const orderedNext = [...periods.slice(idx + 1), ...periods.slice(0, idx)];
    const nextTargetPeriod = orderedNext.find((p) => {
      const r = windowRules[`${p.start}-${p.end}`];
      return r && (r.mode === 'auto' || Number(r.targetSoc) > 0);
    });
    if (nextTargetPeriod) {
      const nr = windowRules[`${nextTargetPeriod.start}-${nextTargetPeriod.end}`];
      const nTarget = nr.mode === 'auto' ? autoMiddayTargetSoc : Number(nr.targetSoc);
      nextEvent = `Next target window: ${nextTargetPeriod.start}–${nextTargetPeriod.end} (${nr.mode === 'auto' ? `Auto ${nTarget}%` : `${nTarget}%`})`;
      nextEventTime = nextTargetPeriod.start;
      nextEventShort = `Next ${nTarget}%`;
    } else {
      nextEvent = 'Discharging normally (all windows set to 0%)';
    }

    if (isAuto && willReachSunsetTargetBySolar) {
      reasons.push(
        `Window ${windowKey} (Auto): Solar projects ${projectedSunsetSoc}% by sunset, meeting ${sunsetTargetSoc}% goal. Discharging normally.`
      );
    } else {
      reasons.push(
        `Window ${windowKey} set to 0% (Discharge). No grid buying; battery supplies home down to 5% reserve (no grid export unless full).`
      );
    }
    if (currentWorkMode === WORK_MODES.EMERGENCY_BACKUP) {
      action = 'RETURN_TO_NORMAL';
      recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
      reasons.push('Returning to Self-Consumption (5% reserve).');
    }
  }

  const isSuperOffPeak = activePeriod.waveType === 4 || String(activePeriod.name).includes('super-off-peak');
  const holdFloorSoc = Math.max(5, Math.min(100, Math.ceil(currentSoc)));

  if (plannerActive && holdInSuperOffPeak && isSuperOffPeak && action !== 'CHARGE_FROM_GRID') {
    if (
      currentWorkMode !== WORK_MODES.SELF_CONSUMPTION ||
      reserveSoc === null ||
      reserveSoc === undefined ||
      Number(reserveSoc) < holdFloorSoc ||
      Math.abs(Number(reserveSoc) - holdFloorSoc) >= 2
    ) {
      action = 'HOLD_BATTERY_GRID_LOAD';
      recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
      recommendedReserveSoc = holdFloorSoc;
      reasons.push(
        `Super Off-Peak EV/Grid Hold active: setting Self-Consumption reserve to ${holdFloorSoc}% so home/EV loads pull from cheap grid instead of draining battery.`
      );
    } else {
      reasons.push(
        `Super Off-Peak EV/Grid Hold active: battery held at ${reserveSoc}% reserve while grid supplies loads.`
      );
    }
  } else if (plannerActive && (!holdInSuperOffPeak || !isSuperOffPeak) && plannerOwnsHold && Number(reserveSoc) > 5) {
    action = 'RETURN_TO_NORMAL';
    recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
    recommendedReserveSoc = 5;
    reasons.push('Super Off-Peak ended: restoring Self-Consumption reserve back to 5% for normal discharge.');
  }

  return {
    evaluatedAt: now.toISOString(),
    plannerActive,
    predictionModeUsed,
    phase,
    windowKey,
    nextEvent,
    nextEventTime,
    nextEventShort,
    activeTargetSoc,
    autoMiddayTargetSoc,
    sunsetTargetSoc,
    currentSoc,
    projectedSunsetSoc,
    projectedSurplusKwh,
    willReachSunsetTargetBySolar,
    action,
    recommendedWorkMode,
    recommendedReserveSoc,
    modeChangeNeeded:
      recommendedWorkMode !== currentWorkMode ||
      (action === 'HOLD_BATTERY_GRID_LOAD' && Math.abs(Number(reserveSoc ?? 5) - recommendedReserveSoc) >= 2) ||
      (action === 'RETURN_TO_NORMAL' && Number(reserveSoc ?? 5) > 5),
    autoControlEnabled: Boolean(policy.autoControlEnabled),
    reasons
  };
}

/**
 * Generates a 24-hour forecasted SoC & suggested grid-charging curve for today.
 */
export function buildForecastedChargingCurve({ battery, forecast, schedule, plan, config, mlModel = null, now = new Date() }) {
  const policy = config.policy || {};
  const capacityKwh = Number(policy.batteryCapacityKwh ?? 13.6);
  const maxChargeRateKw = Number(policy.maxChargeRateKw ?? 5.0);
  const avgLoadKw = Number(policy.avgDaytimeLoadKw ?? 0.8);
  const sunsetTargetSoc = Number(policy.sunsetTargetSoc ?? 80);
  const windowRules = policy.windowRules || {};
  const periods = schedule?.periods?.length ? schedule.periods : FALLBACK_PERIODS;
  const useMl = policy.predictionMode === 'ml' && Boolean(mlModel?.loadWeights);

  const hourlySolar = forecast?.hourlySolarKw || Array(24).fill(0);
  const currentHour = now.getHours();
  let simSoc = Number(battery?.soc ?? 20);

  const points = [];
  for (let hour = 0; hour < 24; hour++) {
    if (hour < currentHour) {
      points.push({ hour, forecastSoc: null, suggestedGridKw: 0, forecastSolarKw: hourlySolar[hour] || 0 });
      continue;
    }

    const rawSolarKw = Number(hourlySolar[hour] || 0);
    let solarKw = rawSolarKw;
    let loadKw = hour >= 16 && hour <= 21 ? avgLoadKw * 1.4 : avgLoadKw;
    if (useMl) {
      const pred = predictWithModel(mlModel, {
        hour,
        dayOfWeek: now.getDay(),
        tempF: forecast?.weather?.tempF ?? 65,
        formulaSolarKw: rawSolarKw,
        cloudPct: forecast?.weather?.cloudPct ?? forecast?.todayCloudCoverPct ?? 25
      });
      solarKw = pred.predictedSolarKw;
      loadKw = pred.predictedLoadKw;
    }
    const simTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 30);
    const period = periods.find((p) => isTimeInWindow(simTime, p.start, p.end));
    const rule = period ? windowRules[`${period.start}-${period.end}`] : null;
    const target =
      rule?.mode === 'auto'
        ? plan?.willReachSunsetTargetBySolar
          ? 0
          : (plan?.autoMiddayTargetSoc ?? sunsetTargetSoc)
        : Number(rule?.targetSoc ?? 0);

    let suggestedGridKw = 0;
    if (target > 0 && simSoc < target) {
      const endHour = Math.floor(parseTimeToMinutes(period.end) / 60);
      const hoursLeft = Math.max(1, endHour - hour);
      const neededKwh = ((target - simSoc) / 100) * capacityKwh;
      suggestedGridKw = Number(
        Math.min(maxChargeRateKw, Math.max(0, neededKwh / hoursLeft + loadKw - solarKw)).toFixed(2)
      );
      simSoc = Math.min(target, simSoc + ((suggestedGridKw + solarKw - loadKw) / capacityKwh) * 100);
    } else {
      simSoc = Math.max(5, Math.min(100, simSoc + ((solarKw - loadKw) / capacityKwh) * 100));
    }

    points.push({
      hour,
      forecastSoc: Number(simSoc.toFixed(1)),
      suggestedGridKw,
      buyRate: period?.buyRate ?? 0.121,
      forecastSolarKw: Number(solarKw.toFixed(2)),
      sunsetTargetSoc
    });
  }

  return points;
}

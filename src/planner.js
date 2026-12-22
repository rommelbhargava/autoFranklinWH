import { WORK_MODES } from './franklinwh.js';
import { predictWithModel } from './trainer.js';
import { DEFAULT_RULES, evaluateRules } from './rules.js';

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
  rules = DEFAULT_RULES,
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

  const periods = schedule?.periods?.length ? schedule.periods : FALLBACK_PERIODS;
  const activePeriod = periods.find((p) => isTimeInWindow(now, p.start, p.end)) || periods[0];
  const windowKey = `${activePeriod.start}-${activePeriod.end}`;
  const activeRule = windowRules[windowKey] || { mode: 'manual', targetSoc: 0 };

  const isSelfConsumption5 =
    currentWorkMode === WORK_MODES.SELF_CONSUMPTION &&
    (reserveSoc === null || reserveSoc === undefined || Number(reserveSoc) === 5);
  const isSuperOffPeakPeriod =
    activePeriod.waveType === 4 || String(activePeriod.name).includes('super-off-peak');
  const evDetected =
    isSuperOffPeakPeriod &&
    Number(battery?.homeLoadKw ?? 0) >= 3.0 &&
    Number(battery?.batteryPowerKw ?? 0) >= -0.2;
  const effectiveHoldEv = holdInSuperOffPeak || evDetected;
  const isSelfConsumptionHold =
    currentWorkMode === WORK_MODES.SELF_CONSUMPTION && effectiveHoldEv;
  const isPlannerCharging = currentWorkMode === WORK_MODES.EMERGENCY_BACKUP && Boolean(plannerOwnsCharge);
  const isPlannerHolding = currentWorkMode === WORK_MODES.SELF_CONSUMPTION && Boolean(plannerOwnsHold);
  const plannerActive = isSelfConsumption5 || isSelfConsumptionHold || isPlannerCharging || isPlannerHolding;

  const sunsetMinutes = parseTimeToMinutes(forecast?.sunsetTime || '17:00');
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const hoursUntilSunset = Math.max(0, (sunsetMinutes - nowMinutes) / 60);
  const hoursAfterTwoPm = Math.max(0, (sunsetMinutes - 14 * 60) / 60);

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

  const windowEndHour = Math.floor(windowEndMins / 60);
  const solarInCurrentWindowKwh = forecastAvailable
    ? getSolarInWindowKwh(forecast, currentHour, windowEndHour)
    : 0;

  let remainingSolarKwh = Number(forecast?.remainingToSunsetKwh ?? 0);
  let afterTwoPmSolarKwh = Number(forecast?.afterTwoPmToSunsetKwh ?? 0);
  let netInCurrentWindowKwh = Math.max(0, solarInCurrentWindowKwh - hoursLeftInWindow * effectiveWindowLoadKw);
  let solarAfterWindowKwh = Math.max(0, remainingSolarKwh - solarInCurrentWindowKwh);
  let hoursAfterWindow = Math.max(0, hoursUntilSunset - hoursLeftInWindow);
  let netAfterWindowKwh = Math.max(0, solarAfterWindowKwh - hoursAfterWindow * avgLoadKw);
  let expectedLoadAfterTwoPmKwh = hoursAfterTwoPm * avgLoadKw;

  if (useMl && forecastAvailable && Array.isArray(forecast?.hourlySolarKw)) {
    netInCurrentWindowKwh = 0;
    netAfterWindowKwh = 0;
    afterTwoPmSolarKwh = 0;
    expectedLoadAfterTwoPmKwh = 0;
    for (let h = currentHour; h < sunsetHour && h < 24; h++) {
      const pred = predictWithModel(mlModel, {
        hour: h,
        dayOfWeek,
        tempF,
        formulaSolarKw: Number(forecast.hourlySolarKw[h] || 0),
        cloudPct
      });
      if (h < windowEndHour) {
        netInCurrentWindowKwh += Math.max(0, pred.predictedSolarKw - Math.max(pred.predictedLoadKw, effectiveWindowLoadKw));
      } else {
        netAfterWindowKwh += Math.max(0, pred.predictedSolarKw - pred.predictedLoadKw);
      }
      if (h >= 14) {
        afterTwoPmSolarKwh += pred.predictedSolarKw;
        expectedLoadAfterTwoPmKwh += pred.predictedLoadKw;
      }
    }
  }

  const netSolarSurplusKwh = netInCurrentWindowKwh + netAfterWindowKwh;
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
  const kwhToSunsetTarget = Math.max(0, ((sunsetTargetSoc - currentSoc) / 100) * capacityKwh);
  const projectedSurplusKwh = forecastAvailable
    ? Number(Math.max(0, netSolarSurplusKwh - kwhToFull).toFixed(2))
    : 0;
  const excessAboveTargetKwh = forecastAvailable
    ? Number(Math.max(0, netSolarSurplusKwh - kwhToSunsetTarget).toFixed(2))
    : 0;
  const liveSolarKw = Number(battery?.solarPowerKw ?? 0);
  const liveHomeLoadKw = Number(battery?.homeLoadKw ?? 0);
  const liveExcessSolarKw =
    currentSoc >= sunsetTargetSoc && liveSolarKw - liveHomeLoadKw >= 0.8
      ? Number((liveSolarKw - liveHomeLoadKw).toFixed(2))
      : 0;
  const evDrainAlert =
    excessAboveTargetKwh >= 1.0 || liveExcessSolarKw >= 0.8
      ? liveExcessSolarKw >= 0.8
        ? `Live excess solar (${liveExcessSolarKw} kW) above ${sunsetTargetSoc}% goal — drain to EV now!`
        : `Projected ~${excessAboveTargetKwh} kWh excess above ${sunsetTargetSoc}% goal — drain to EV!`
      : null;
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

  const sunriseStr = forecast?.sunriseTime || '06:45';
  const sunriseMins = parseTimeToMinutes(sunriseStr);
  const rawEndMins = parseTimeToMinutes(activePeriod.end);
  const effectiveEndHhmm =
    activePeriod.start === '00:00' && sunriseMins > 0 && sunriseMins < rawEndMins
      ? sunriseStr
      : activePeriod.end;

  if (!plannerActive) {
    nextEvent = 'Paused — set FranklinWH to Self-Consumption (5% reserve) to activate';
    reasons.push(
      `Planner paused: active only when FranklinWH is in Self-Consumption with 5% reserve (currently ${battery?.workModeLabel || `Mode ${currentWorkMode}`}${reserveSoc !== null && reserveSoc !== undefined ? `, reserve ${reserveSoc}%` : ''}).`
    );
  } else if (isTargetActive) {
    const windowEndHour = Math.floor(parseTimeToMinutes(effectiveEndHhmm) / 60);
    const currentHour = now.getHours();
    const hoursLeftInWindow = Math.max(0, (parseTimeToMinutes(effectiveEndHhmm) - nowMinutes) / 60);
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
      effectiveEndHhmm,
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
      nextEvent = `Solar projected to reach ${rawTargetSoc}% by ${effectiveEndHhmm} (no grid buy needed)`;
      reasons.push(
        `Window ${windowKey}: Weather/solar forecast projects ${projectedWindowEndSoc}% by ${effectiveEndHhmm} (meets ${rawTargetSoc}% target without buying grid power).`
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
        nextEvent = `Buying grid power now until ${effectiveEndHhmm} (target ${rawTargetSoc}%)`;
        nextEventTime = effectiveEndHhmm;
        nextEventShort = `End Buy (${rawTargetSoc}%)`;
        reasons.push(
          `Window ${windowKey}: JIT start ${jitStartHhmm} reached at ${maxChargeRateKw} kW. Charging ${currentSoc}% -> ${rawTargetSoc}% by ${effectiveEndHhmm}.`
        );
      } else {
        nextEvent = `Battery will start buying at ${jitStartHhmm} to reach ${rawTargetSoc}% by ${effectiveEndHhmm}`;
        nextEventTime = jitStartHhmm;
        nextEventShort = `Buy -> ${rawTargetSoc}%`;
        reasons.push(
          `Window ${windowKey}: Battery ${currentSoc}% (< ${rawTargetSoc}% target). Waiting until ${jitStartHhmm} (JIT at ${maxChargeRateKw} kW) while solar charges first.`
        );
      }
    } else {
      nextEvent = `Target ${rawTargetSoc}% reached — holding until ${effectiveEndHhmm}`;
      nextEventTime = effectiveEndHhmm;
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

  const isSuperOffPeak = isSuperOffPeakPeriod;
  const holdFloorSoc = Math.max(5, Math.min(100, Math.ceil(currentSoc)));

  const jitStartMins = isTargetActive
    ? getJustInTimeStartMinutes(activePeriod.start, effectiveEndHhmm, currentSoc, rawTargetSoc, capacityKwh, maxChargeRateKw)
    : 0;
  const netSolarInWindowKwh = solarInCurrentWindowKwh - hoursLeftInWindow * effectiveWindowLoadKw;
  const projectedWindowEndSoc = Math.min(100, Number((currentSoc + (netSolarInWindowKwh / capacityKwh) * 100).toFixed(1)));
  const solarShortOfTarget = !(forecastAvailable && projectedWindowEndSoc >= rawTargetSoc) && !(isAuto && !forecastAvailable);
  const reserveNeedsBump =
    currentWorkMode !== WORK_MODES.SELF_CONSUMPTION ||
    reserveSoc === null ||
    reserveSoc === undefined ||
    Number(reserveSoc) < holdFloorSoc ||
    Math.abs(Number(reserveSoc) - holdFloorSoc) >= 2;
  const shouldRestoreFivePercent =
    currentWorkMode === WORK_MODES.EMERGENCY_BACKUP ||
    ((!effectiveHoldEv || !isSuperOffPeak) &&
      (plannerOwnsHold || holdInSuperOffPeak) &&
      currentWorkMode === WORK_MODES.SELF_CONSUMPTION &&
      Number(reserveSoc) > 5);

  const ruleCtx = {
    notSelfConsumption: !plannerActive,
    windowTargetPositive: isTargetActive,
    socBelowTarget: currentSoc < rawTargetSoc,
    solarShortOfTarget,
    jitReached: nowMinutes >= jitStartMins,
    effectiveHoldEv,
    isSuperOffPeak,
    reserveNeedsBump,
    shouldRestoreFivePercent
  };

  const matchedRule = evaluateRules(rules, ruleCtx);
  if (matchedRule.action === 'CHARGE_FROM_GRID') {
    action = 'CHARGE_FROM_GRID';
    recommendedWorkMode = WORK_MODES.EMERGENCY_BACKUP;
  } else if (matchedRule.action === 'HOLD_BATTERY_GRID_LOAD') {
    action = 'HOLD_BATTERY_GRID_LOAD';
    recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
    recommendedReserveSoc = holdFloorSoc;
    const evTag = evDetected ? 'EV charging auto-detected (>=3 kW)' : 'Manual Hold enabled';
    nextEvent = nextEventTime && nextEventShort.startsWith('Buy')
      ? `Holding at ${holdFloorSoc}% · ${nextEvent}`
      : `Holding battery at ${holdFloorSoc}% (${evTag}) until ${activePeriod.end}`;
    reasons.push(
      `Rule [${matchedRule.name}] (${evTag}): setting Self-Consumption reserve to ${holdFloorSoc}% so EV/home loads pull from cheap grid.`
    );
  } else if (matchedRule.action === 'RETURN_TO_NORMAL') {
    action = 'RETURN_TO_NORMAL';
    recommendedWorkMode = WORK_MODES.SELF_CONSUMPTION;
    recommendedReserveSoc = 5;
    reasons.push(`Rule [${matchedRule.name}]: restoring Self-Consumption reserve to 5%.`);
  } else if (matchedRule.action === 'PAUSE' || matchedRule.action === 'HOLD') {
    action = 'HOLD';
    recommendedWorkMode = currentWorkMode;
  }

  return {
    evaluatedAt: now.toISOString(),
    plannerActive,
    matchedRule: matchedRule.id,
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
    excessAboveTargetKwh,
    liveExcessSolarKw,
    evDrainAlert,
    evDetected,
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

import crypto from 'node:crypto';

/**
 * FranklinWH operating modes mapped to cloud workMode integers.
 * 1 = Time of Use (TOU)
 * 2 = Self-Consumption
 * 3 = Emergency Backup (forces grid charging up to reserve/target SoC)
 */
export const WORK_MODES = {
  TOU: 1,
  SELF_CONSUMPTION: 2,
  EMERGENCY_BACKUP: 3
};

export const WORK_MODE_LABELS = {
  1: 'Time of Use',
  2: 'Self-Consumption',
  3: 'Emergency Backup (Grid Charge)'
};

function md5(text) {
  return crypto.createHash('md5').update(String(text)).digest('hex');
}

export class FranklinWHClient {
  constructor() {
    this.token = null;
    this.tokenExpiresAt = 0;
    this.demoState = {
      soc: 42,
      workMode: WORK_MODES.TOU,
      gridChargeAllowed: true,
      solarPowerKw: 0.4,
      homeLoadKw: 1.6,
      batteryPowerKw: 1.2, // positive = discharging, negative = charging
      gridPowerKw: 0.0,
      lastUpdated: new Date().toISOString()
    };
  }

  async getStatus(config) {
    if (config.franklinwh.mode !== 'cloud') {
      this._tickDemoState();
      return {
        source: 'demo',
        connected: true,
        gatewayId: config.franklinwh.gatewayId || 'DEMO-AGATE-001',
        soc: this.demoState.soc,
        workMode: this.demoState.workMode,
        workModeLabel: WORK_MODE_LABELS[this.demoState.workMode] || 'Unknown',
        selfConsumptionReserveSoc: 5,
        gridChargeAllowed: this.demoState.gridChargeAllowed,
        solarPowerKw: this.demoState.solarPowerKw,
        homeLoadKw: this.demoState.homeLoadKw,
        batteryPowerKw: this.demoState.batteryPowerKw,
        gridPowerKw: this.demoState.gridPowerKw,
        lastUpdated: this.demoState.lastUpdated
      };
    }

    await this._ensureToken(config);
    const baseUrl = config.franklinwh.baseUrl.replace(/\/$/, '');
    const gatewayId = config.franklinwh.gatewayId;
    if (!gatewayId) {
      throw new Error('FranklinWH Gateway ID (Serial Number) is required in cloud mode.');
    }

    const [compRes, touRes] = await Promise.all([
      this._getJson(
        `${baseUrl}/hes-gateway/terminal/getDeviceCompositeInfo?gatewayId=${encodeURIComponent(gatewayId)}&refreshFlag=1`
      ),
      this._postForm(`${baseUrl}/hes-gateway/terminal/tou/getGatewayTouList`, {
        gatewayId,
        showType: '1',
        lang: 'en_US'
      }).catch(() => null)
    ]);

    const compResult = compRes?.result || {};
    const runtime = compResult.runtimeData || {};
    const soc = runtime.soc;

    if (soc === undefined || soc === null) {
      throw new Error(compRes?.message || 'FranklinWH getDeviceCompositeInfo did not return runtimeData.soc');
    }

    const touResult = touRes?.result || {};
    const touList = Array.isArray(touResult.list) ? touResult.list : [];
    const activeItem = touList.find((item) => item.id === touResult.currendId || item.id === touResult.curMode) || null;
    const selfConsumptionItem = touList.find((item) => Number(item.workMode) === WORK_MODES.SELF_CONSUMPTION) || null;

    const workMode = Number(compResult.currentWorkMode ?? activeItem?.workMode ?? WORK_MODES.TOU);

    return {
      source: 'cloud',
      connected: true,
      gatewayId,
      soc: Number(Number(soc).toFixed(1)),
      workMode,
      workModeLabel: WORK_MODE_LABELS[workMode] || runtime.name || `Mode ${workMode}`,
      selfConsumptionReserveSoc:
        selfConsumptionItem?.soc !== undefined && selfConsumptionItem?.soc !== null
          ? Number(selfConsumptionItem.soc)
          : null,
      gridChargeAllowed: true,
      solarPowerKw: Number(Number(runtime.p_sun ?? runtime.solarPower ?? 0).toFixed(3)),
      homeLoadKw: Number(Number(runtime.p_load ?? 0).toFixed(3)),
      batteryPowerKw: Number(Number(runtime.p_fhp ?? 0).toFixed(3)),
      gridPowerKw: Number(Number(runtime.p_uti ?? 0).toFixed(3)),
      lastUpdated: new Date().toISOString(),
      raw: { activeTouId: touResult.currendId ?? touResult.curMode }
    };
  }

  async getTouSchedule(config, now = new Date()) {
    if (config.franklinwh.mode !== 'cloud') {
      return this._getDefaultSdgeTouSchedule(now);
    }

    await this._ensureToken(config);
    const baseUrl = config.franklinwh.baseUrl.replace(/\/$/, '');
    const gatewayId = config.franklinwh.gatewayId;

    const touListRes = await this._postForm(`${baseUrl}/hes-gateway/terminal/tou/getGatewayTouList`, {
      gatewayId,
      showType: '1',
      lang: 'en_US'
    });
    const list = touListRes?.result?.list || [];
    const touProfile = list.find((item) => Number(item.workMode) === WORK_MODES.TOU) || list[0];
    if (!touProfile) {
      return this._getDefaultSdgeTouSchedule(now);
    }

    const detailRes = await this._getJson(
      `${baseUrl}/hes-gateway/terminal/tou/getTouDispatchDetail?gatewayId=${encodeURIComponent(gatewayId)}&id=${encodeURIComponent(touProfile.id)}`
    );
    const res = detailRes?.result || {};
    const template = res.template || {};
    const month = now.getMonth() + 1;
    const isWeekend = now.getDay() === 0 || now.getDay() === 6;

    const seasons = res.strategyList || [];
    const season =
      seasons.find((s) =>
        String(s.month || '')
          .split(',')
          .map(Number)
          .includes(month)
      ) || seasons[0];

    const dayTypes = season?.dayTypeVoList || [];
    const dayType =
      dayTypes.find((d) => (isWeekend ? d.dayType === 2 : d.dayType === 1)) || dayTypes[0];

    const buyRates = {
      4: dayType?.eleticRateSuperOffPeak ?? null,
      0: dayType?.eleticRateValley ?? null,
      2: dayType?.eleticRatePeak ?? null
    };
    const sellRates = {
      4: dayType?.eleticSellSuperOffPeak ?? null,
      0: dayType?.eleticSellValley ?? null,
      2: dayType?.eleticSellPeak ?? null
    };

    const periods = (dayType?.detailVoList || []).map((p) => ({
      name: p.name,
      start: p.startHourTime,
      end: p.endHourTime,
      waveType: p.waveType,
      buyRate: p.buyRate ?? buyRates[p.waveType] ?? null,
      sellRate: p.sellRate ?? sellRates[p.waveType] ?? null
    }));

    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const currentPeriod =
      periods.find((p) => hhmm >= p.start && hhmm < p.end) || periods[0] || null;

    return {
      source: 'cloud',
      utility: template.electricCompany || 'SDG&E',
      planName: template.name || touProfile.name || 'TOU-5',
      seasonName: season?.seasonName || 'Current',
      dayName: dayType?.dayName || (isWeekend ? 'Weekends' : 'Weekdays'),
      rates: {
        superOffPeak: dayType?.eleticRateSuperOffPeak ?? null,
        offPeak: dayType?.eleticRateValley ?? null,
        onPeak: dayType?.eleticRatePeak ?? null,
        sellSuperOffPeak: dayType?.eleticSellSuperOffPeak ?? null,
        sellOffPeak: dayType?.eleticSellValley ?? null,
        sellOnPeak: dayType?.eleticSellPeak ?? null
      },
      periods,
      currentPeriod
    };
  }

  async getPowerHistory(config, dayStr) {
    if (config.franklinwh.mode !== 'cloud') {
      return this._getDemoPowerHistory(dayStr);
    }

    await this._ensureToken(config);
    const baseUrl = config.franklinwh.baseUrl.replace(/\/$/, '');
    const gatewayId = config.franklinwh.gatewayId;
    const res = await this._getJson(
      `${baseUrl}/api-energy/power/getFhpPowerByDay?gatewayId=${encodeURIComponent(gatewayId)}&dayTime=${encodeURIComponent(dayStr)}`
    );
    const d = res?.result || {};
    const times = d.deviceTimeArray || [];
    const points = [];

    for (let i = 0; i < times.length; i++) {
      const hhmm = String(times[i]).slice(11, 16);
      const [h, m] = hhmm.split(':').map(Number);
      if (!Number.isFinite(h) || !Number.isFinite(m)) continue;
      const minuteOfDay = h * 60 + m;
      const socRaw = d.socArray?.[i];
      const soc = socRaw !== null && socRaw !== undefined ? Number(Number(socRaw).toFixed(1)) : null;
      const load =
        Number(d.powerSolarHomeArray?.[i] || 0) +
        Number(d.powerGirdHomeArray?.[i] || 0) +
        Number(d.powerFhpHomeArray?.[i] || 0) +
        Number(d.powerGenHomeArray?.[i] || 0);
      const solar =
        Number(d.powerSolarHomeArray?.[i] || 0) +
        Number(d.powerSolarGirdArray?.[i] || 0) +
        Number(d.powerSolarFhpArray?.[i] || 0);
      const grid =
        Number(d.powerGirdHomeArray?.[i] || 0) + Number(d.powerGirdFhpArray?.[i] || 0);

      points.push({
        minuteOfDay,
        time: hhmm,
        soc: Number.isFinite(soc) ? soc : null,
        homeLoadKw: Number(load.toFixed(3)),
        solarKw: Number(Math.max(0, solar).toFixed(3)),
        gridImportKw: Number(Math.max(0, grid).toFixed(3))
      });
    }

    return { day: dayStr, points };
  }

  _getDemoPowerHistory(dayStr) {
    const points = Array.from({ length: 288 }, (_, i) => {
      const minuteOfDay = i * 5;
      const hour = minuteOfDay / 60;
      const hh = String(Math.floor(hour)).padStart(2, '0');
      const mm = String(minuteOfDay % 60).padStart(2, '0');
      const solar = hour >= 7 && hour <= 17 ? Number((Math.sin(((hour - 7) / 10) * Math.PI) * 4.2).toFixed(2)) : 0;
      const load = hour >= 17 && hour <= 21 ? 1.8 : hour >= 7 && hour <= 16 ? 0.9 : 0.5;
      const soc = Math.min(85, Math.max(18, Number((25 + (hour >= 8 && hour <= 16 ? (hour - 7) * 6 : -hour * 0.4)).toFixed(1))));
      return {
        minuteOfDay,
        time: `${hh}:${mm}`,
        soc,
        homeLoadKw: load,
        solarKw: solar,
        gridImportKw: hour >= 10 && hour <= 13 ? 1.2 : 0.1
      };
    });
    return { day: dayStr, points };
  }

  _getDefaultSdgeTouSchedule(now = new Date()) {
    const periods = [
      { name: 'super-off-peak', start: '00:00', end: '06:00', waveType: 4, buyRate: 0.12115, sellRate: 0.01 },
      { name: 'off-peak', start: '06:00', end: '10:00', waveType: 0, buyRate: 0.4761, sellRate: 0.01 },
      { name: 'super-off-peak', start: '10:00', end: '14:00', waveType: 4, buyRate: 0.12115, sellRate: 0.01 },
      { name: 'off-peak', start: '14:00', end: '16:00', waveType: 0, buyRate: 0.4761, sellRate: 0.01 },
      { name: 'on-peak', start: '16:00', end: '21:00', waveType: 2, buyRate: 0.53263, sellRate: 0.01 },
      { name: 'off-peak', start: '21:00', end: '24:00', waveType: 0, buyRate: 0.4761, sellRate: 0.01 }
    ];
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const currentPeriod = periods.find((p) => hhmm >= p.start && hhmm < p.end) || periods[0];
    return {
      source: 'demo',
      utility: 'San Diego Gas & Electric Company (SDGE)',
      planName: 'Electric Service - Solar Billing Plan (TOU-5)',
      seasonName: 'Winter/Summer',
      dayName: now.getDay() === 0 || now.getDay() === 6 ? 'Weekends' : 'Weekdays',
      rates: { superOffPeak: 0.12852, offPeak: 0.50584, onPeak: 0.80292 },
      periods,
      currentPeriod
    };
  }

  async setOperatingMode(config, targetMode, targetSoc = 95) {
    const modeCode = Number(targetMode);
    if (![1, 2, 3].includes(modeCode)) {
      throw new Error(`Unsupported FranklinWH mode: ${targetMode}`);
    }

    if (config.franklinwh.mode !== 'cloud') {
      this.demoState.workMode = modeCode;
      if (modeCode === WORK_MODES.EMERGENCY_BACKUP) {
        this.demoState.gridPowerKw = -5.0;
        this.demoState.batteryPowerKw = -4.2;
      } else {
        this.demoState.gridPowerKw = 0.0;
        this.demoState.batteryPowerKw = 1.1;
      }
      this.demoState.lastUpdated = new Date().toISOString();
      return {
        ok: true,
        source: 'demo',
        workMode: modeCode,
        workModeLabel: WORK_MODE_LABELS[modeCode],
        targetSoc
      };
    }

    await this._ensureToken(config);
    const baseUrl = config.franklinwh.baseUrl.replace(/\/$/, '');
    const gatewayId = config.franklinwh.gatewayId;

    const touRes = await this._postForm(`${baseUrl}/hes-gateway/terminal/tou/getGatewayTouList`, {
      gatewayId,
      showType: '1',
      lang: 'en_US'
    });
    const touResult = touRes?.result || {};
    const list = touResult.list || [];
    const matched =
      list.find((item) => Number(item.workMode) === modeCode) ||
      (modeCode === WORK_MODES.TOU ? list.find((item) => Number(item.workMode) === 7) : null);

    if (!matched) {
      throw new Error(`FranklinWH mode ${modeCode} was not found in gateway TOU list.`);
    }

    const boundedSoc =
      matched.editSocFlag === false
        ? Number(matched.soc ?? 100)
        : Math.min(Number(matched.maxSoc ?? 100), Math.max(Number(matched.minSoc ?? 5), Math.round(targetSoc)));

    const payload = {
      gatewayId,
      workMode: String(matched.workMode),
      currendId: String(matched.id),
      oldIndex: String(matched.oldIndex ?? 1),
      soc: String(boundedSoc),
      stromEn: String(touResult.stromEn ?? 0),
      backupForeverFlag: String(touResult.backupForeverFlag ?? 1)
    };

    const updateRes = await this._postForm(`${baseUrl}/hes-gateway/terminal/tou/updateTouModeV2`, payload);
    const ok = updateRes?.code === 200 || updateRes?.success === true;
    if (!ok) {
      throw new Error(`FranklinWH mode switch failed: ${updateRes?.message || JSON.stringify(updateRes)}`);
    }
    return {
      ok,
      source: 'cloud',
      workMode: Number(matched.workMode),
      workModeLabel: WORK_MODE_LABELS[modeCode] || matched.name,
      targetSoc: boundedSoc,
      response: updateRes
    };
  }

  async _ensureToken(config) {
    if (this.token && Date.now() < this.tokenExpiresAt) {
      return this.token;
    }
    const { email, password, baseUrl } = config.franklinwh;
    if (!email || !password) {
      throw new Error('FranklinWH email and password are required in cloud mode.');
    }

    const url = `${baseUrl.replace(/\/$/, '')}/hes-gateway/terminal/initialize/appUserOrInstallerLogin`;
    const formBody = new URLSearchParams({
      account: email,
      password: md5(password),
      type: '0',
      lang: 'en_US'
    });

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody.toString()
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`FranklinWH login failed with HTTP ${res.status}${errText ? `: ${errText.slice(0, 160)}` : ''}`);
    }
    const data = await res.json();
    const token = data?.result?.token || data?.token;
    if (!token) {
      throw new Error(data?.message || `FranklinWH login did not return a session token (code ${data?.code ?? 'unknown'}).`);
    }

    this.token = token;
    this.tokenExpiresAt = Date.now() + 6 * 60 * 60 * 1000;
    return token;
  }

  async _getJson(url) {
    const res = await fetch(url, {
      headers: {
        loginToken: this.token,
        'Content-Type': 'application/json'
      }
    });
    if (!res.ok) {
      throw new Error(`FranklinWH API GET ${url} failed: HTTP ${res.status}`);
    }
    return res.json();
  }

  async _postForm(url, params) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        loginToken: this.token,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(params).toString()
    });
    if (!res.ok) {
      throw new Error(`FranklinWH API POST ${url} failed: HTTP ${res.status}`);
    }
    return res.json();
  }

  async _postJson(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        loginToken: this.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      throw new Error(`FranklinWH API POST ${url} failed: HTTP ${res.status}`);
    }
    return res.json();
  }

  _tickDemoState() {
    const now = Date.now();
    const prev = new Date(this.demoState.lastUpdated).getTime();
    const elapsedHours = Math.min(0.25, Math.max(0, (now - prev) / 3600000));
    if (this.demoState.workMode === WORK_MODES.EMERGENCY_BACKUP) {
      this.demoState.soc = Math.min(100, Number((this.demoState.soc + elapsedHours * 35).toFixed(1)));
    } else {
      this.demoState.soc = Math.max(15, Number((this.demoState.soc - elapsedHours * 6).toFixed(1)));
    }
    this.demoState.lastUpdated = new Date(now).toISOString();
  }
}

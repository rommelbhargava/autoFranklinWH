/**
 * Solar & sunset forecast client using Open-Meteo (free, no API key required).
 */

function toIsoDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function describeWmoCode(code, isDay = 1) {
  const c = Number(code);
  if (c === 0) return { label: isDay ? 'Clear Sky' : 'Clear Night', icon: isDay ? 'sun' : 'moon' };
  if (c <= 2) return { label: 'Partly Cloudy', icon: isDay ? 'partly' : 'moon-cloud' };
  if (c === 3) return { label: 'Overcast', icon: 'cloud' };
  if (c === 45 || c === 48) return { label: 'Foggy', icon: 'cloud' };
  if (c >= 51 && c <= 67) return { label: 'Rain', icon: 'rain' };
  if (c >= 71 && c <= 77) return { label: 'Snow', icon: 'cloud' };
  if (c >= 80 && c <= 82) return { label: 'Showers', icon: 'rain' };
  if (c >= 95) return { label: 'Thunderstorm', icon: 'storm' };
  return { label: 'Cloudy', icon: 'cloud' };
}

export async function getSolarForecast(config, now = new Date()) {
  const solar = config.solar || {};
  const lat = Number(solar.latitude ?? 32.7157);
  const lon = Number(solar.longitude ?? -117.1611);
  const kwp = Number(solar.kwp ?? 7.5);
  const efficiency = Number(solar.systemEfficiency ?? 0.82);

  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,weather_code,cloud_cover,is_day` +
      `&hourly=shortwave_radiation,cloud_cover,temperature_2m,weather_code` +
      `&daily=sunrise,sunset,temperature_2m_max,temperature_2m_min,weather_code` +
      `&temperature_unit=fahrenheit&forecast_days=2&timezone=auto`;

    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Open-Meteo HTTP ${res.status}`);
    }
    const data = await res.json();
    const times = data?.hourly?.time || [];
    const radiation = data?.hourly?.shortwave_radiation || [];
    const cloudCover = data?.hourly?.cloud_cover || [];
    const temps = data?.hourly?.temperature_2m || [];
    const wmoCodes = data?.hourly?.weather_code || [];

    const sunriseIso = data?.daily?.sunrise?.[0] || null;
    const sunsetIso = data?.daily?.sunset?.[0] || null;
    const sunriseTime = sunriseIso ? sunriseIso.slice(11, 16) : '06:45';
    const sunsetTime = sunsetIso ? sunsetIso.slice(11, 16) : '17:00';

    const cur = data?.current || {};
    const isDay = Number(cur.is_day ?? 1);
    const curDesc = describeWmoCode(cur.weather_code ?? 0, isDay);

    const todayStr = toIsoDate(now);
    const tomorrowDate = new Date(now);
    tomorrowDate.setDate(tomorrowDate.getDate() + 1);
    const tomorrowStr = toIsoDate(tomorrowDate);
    const currentHour = now.getHours();

    let todayKwh = 0;
    let remainingToSunsetKwh = 0;
    let afterTwoPmToSunsetKwh = 0;
    let tomorrowKwh = 0;
    let todayCloudSum = 0;
    let todayDayHours = 0;
    const hourlySolarKw = Array(24).fill(0);
    const hourlyWeather = [];

    for (let i = 0; i < times.length; i++) {
      const ts = times[i];
      const wm2 = Number(radiation[i] || 0);
      const estKwh = (wm2 / 1000) * kwp * efficiency;
      const hour = Number(ts.slice(11, 13));

      if (ts.startsWith(todayStr)) {
        todayKwh += estKwh;
        if (hour >= 0 && hour <= 23) {
          hourlySolarKw[hour] = Number(estKwh.toFixed(2));
        }
        if (hour >= currentHour) {
          remainingToSunsetKwh += estKwh;
        }
        if (hour >= 14) {
          afterTwoPmToSunsetKwh += estKwh;
        }
        if (wm2 > 20) {
          todayCloudSum += Number(cloudCover[i] || 0);
          todayDayHours += 1;
        }
      } else if (ts.startsWith(tomorrowStr)) {
        tomorrowKwh += estKwh;
      }

      if (hourlyWeather.length < 8 && (ts.startsWith(todayStr) ? hour >= currentHour : true)) {
        const wDesc = describeWmoCode(wmoCodes[i] ?? 0, hour >= 7 && hour <= 17 ? 1 : 0);
        hourlyWeather.push({
          time: ts.slice(11, 16),
          tempF: Math.round(Number(temps[i] ?? 65)),
          cloudPct: Math.round(Number(cloudCover[i] ?? 0)),
          solarKw: Number(estKwh.toFixed(1)),
          icon: wDesc.icon
        });
      }
    }

    return {
      provider: 'open-meteo',
      ok: true,
      todayKwh: Number(todayKwh.toFixed(2)),
      remainingToSunsetKwh: Number(remainingToSunsetKwh.toFixed(2)),
      afterTwoPmToSunsetKwh: Number(afterTwoPmToSunsetKwh.toFixed(2)),
      tomorrowKwh: Number(tomorrowKwh.toFixed(2)),
      todayCloudCoverPct: todayDayHours > 0 ? Math.round(todayCloudSum / todayDayHours) : null,
      hourlySolarKw,
      sunriseTime,
      sunsetTime,
      weather: {
        tempF: cur.temperature_2m !== undefined ? Math.round(Number(cur.temperature_2m)) : null,
        highF: data?.daily?.temperature_2m_max?.[0] !== undefined ? Math.round(Number(data.daily.temperature_2m_max[0])) : null,
        lowF: data?.daily?.temperature_2m_min?.[0] !== undefined ? Math.round(Number(data.daily.temperature_2m_min[0])) : null,
        cloudPct: cur.cloud_cover !== undefined ? Math.round(Number(cur.cloud_cover)) : null,
        condition: curDesc.label,
        icon: curDesc.icon,
        isDay: Boolean(isDay),
        hourly: hourlyWeather
      },
      fetchedAt: now.toISOString()
    };
  } catch (err) {
    return {
      provider: 'open-meteo',
      ok: false,
      error: err.message,
      todayKwh: 0,
      remainingToSunsetKwh: 0,
      afterTwoPmToSunsetKwh: 0,
      tomorrowKwh: 0,
      todayCloudCoverPct: null,
      hourlySolarKw: Array(24).fill(0),
      sunriseTime: '06:45',
      sunsetTime: '17:00',
      weather: null,
      fetchedAt: now.toISOString()
    };
  }
}

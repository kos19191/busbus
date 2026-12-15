/**
 * Погода в Красноярске для плашки города.
 *
 * Источник — Open-Meteo: публичный API без ключа и без регистрации. Запрос идёт
 * по центру города (а не по координатам телефона), поэтому геолокация для
 * погоды не нужна и координаты пользователя никуда не уходят. Запрос — только
 * при открытии приложения и по нажатию на плашку, фоновых опросов нет.
 */

export interface WeatherNow {
  /** Температура, °C */
  tempC: number;
  /** Код погоды WMO (0 — ясно, 3 — пасмурно, 61 — дождь …) */
  code: number;
  /** Ветер, м/с */
  windMs: number;
  /** Когда получено, мс */
  at: number;
}

const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
export const KRK_CENTER = { lat: 56.0106, lon: 92.8526 };

/** Сколько держим ответ в памяти: чаще смысла нет, погода так быстро не меняется. */
export const WEATHER_TTL_MS = 15 * 60_000;

export function weatherUrl(lat = KRK_CENTER.lat, lon = KRK_CENTER.lon): string {
  const q = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    current: 'temperature_2m,weather_code,wind_speed_10m',
    wind_speed_unit: 'ms',
    timezone: 'Asia/Krasnoyarsk',
  });
  return `${OPEN_METEO}?${q.toString()}`;
}

/** Разбор ответа Open-Meteo. Кривой ответ — это ошибка, а не «0 градусов». */
export function parseWeather(raw: unknown, now = Date.now()): WeatherNow {
  const current = (raw as { current?: Record<string, unknown> } | null)?.current;
  if (!current) throw new Error('нет блока current');
  const tempC = Number(current.temperature_2m);
  const code = Number(current.weather_code);
  const windMs = Number(current.wind_speed_10m);
  if (!Number.isFinite(tempC)) throw new Error('нет температуры');
  return {
    tempC: Math.round(tempC),
    code: Number.isFinite(code) ? code : 0,
    windMs: Number.isFinite(windMs) ? Math.round(windMs) : 0,
    at: now,
  };
}

/** Значок погоды по коду WMO. */
export function weatherEmoji(code: number): string {
  if (code === 0) return '☀️';
  if (code <= 2) return '🌤';
  if (code === 3) return '☁️';
  if (code === 45 || code === 48) return '🌫';
  if (code >= 51 && code <= 57) return '🌦';
  if (code >= 61 && code <= 67) return '🌧';
  if (code >= 71 && code <= 77) return '🌨';
  if (code >= 80 && code <= 82) return '🌧';
  if (code >= 85 && code <= 86) return '❄️';
  if (code >= 95) return '⛈';
  return '🌡';
}

/** Подпись погоды словами — для подсказки при нажатии. */
export function weatherLabel(code: number): string {
  if (code === 0) return 'ясно';
  if (code <= 2) return 'малооблачно';
  if (code === 3) return 'пасмурно';
  if (code === 45 || code === 48) return 'туман';
  if (code >= 51 && code <= 57) return 'морось';
  if (code >= 61 && code <= 67) return 'дождь';
  if (code >= 71 && code <= 77) return 'снег';
  if (code >= 80 && code <= 82) return 'ливень';
  if (code >= 85 && code <= 86) return 'снегопад';
  if (code >= 95) return 'гроза';
  return 'погода';
}

/** Одна строка для плашки: «☁️ −7° · ветер 4 м/с». */
export function weatherText(w: WeatherNow): string {
  const t = w.tempC > 0 ? `+${w.tempC}°` : `${w.tempC}°`;
  const wind = w.windMs > 0 ? ` · ветер ${w.windMs} м/с` : '';
  return `${weatherEmoji(w.code)} ${t}${wind}`;
}

let cache: WeatherNow | null = null;

/** Погода из кэша, если он ещё свежий (для мгновенной отрисовки). */
export function cachedWeather(now = Date.now()): WeatherNow | null {
  return cache && now - cache.at < WEATHER_TTL_MS ? cache : null;
}

export function rememberWeather(w: WeatherNow): void {
  cache = w;
}

/**
 * Запросить погоду. Ошибки не бросаем наружу: плашка города должна рисоваться
 * и без погоды, поэтому UI получает null и просто не показывает строку.
 */
export async function fetchWeather(
  fetchImpl: typeof fetch | undefined = typeof fetch === 'function' ? fetch : undefined,
  now = Date.now(),
): Promise<WeatherNow | null> {
  const fresh = cachedWeather(now);
  if (fresh) return fresh;
  if (!fetchImpl) return null;
  try {
    const res = await fetchImpl(weatherUrl(), { headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const parsed = parseWeather(await res.json(), now);
    cache = parsed;
    return parsed;
  } catch {
    return null;
  }
}

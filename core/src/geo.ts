/**
 * Ближайшие остановки.
 *
 * Портал координат не отдаёт, поэтому точки берём из OpenStreetMap
 * (`krsk-geo.json`, собирается в CI). Координаты вшиты в приложение: поиск
 * работает мгновенно и без сети — геолокация нужна только для своей позиции.
 */
import geo from './data/krsk-geo.json';

interface GeoFile {
  at?: string;
  source?: string;
  stats?: { matched?: number; catalogNames?: number };
  stops: { name: string; points: [number, number][] }[];
}

const GEO = geo as unknown as GeoFile;

/** Делим радиус на это число точек — для оценки расстояния хватает. */
const EARTH_RADIUS_M = 6_371_000;

/** Расстояние между двумя точками по большому кругу, метры. */
export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface NearStop {
  name: string;
  /** Расстояние по прямой до ближайшей точки этой остановки, метры */
  meters: number;
}

export function hasGeoData(): boolean {
  return GEO.stops.length > 0;
}

export function geoInfo(): { at?: string; matched: number; total: number } {
  return {
    at: GEO.at,
    matched: safeCount(GEO.stats?.matched, GEO.stops.length),
    total: safeCount(GEO.stats?.catalogNames, GEO.stops.length),
  };
}

function safeCount(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? Number(value) : fallback;
}

/**
 * Остановки в радиусе, по возрастанию расстояния.
 *
 * У одной остановки в OSM бывает несколько точек (разные стороны улицы или
 * одноимённые остановки в разных районах) — берём ближайшую из них.
 */
export function nearestStops(lat: number, lon: number, radiusM: number, limit = 40): NearStop[] {
  const out: NearStop[] = [];
  for (const stop of GEO.stops) {
    let best = Infinity;
    for (const [pLat, pLon] of stop.points) {
      const d = haversineM(lat, lon, pLat, pLon);
      if (d < best) best = d;
    }
    if (best <= radiusM) out.push({ name: stop.name, meters: Math.round(best) });
  }
  out.sort((a, b) => a.meters - b.meters);
  return out.slice(0, limit);
}

/** Формат расстояния: «270 м» до километра, дальше «1,2 км». */
export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters)) return '';
  if (meters < 1000) return `${Math.round(meters / 10) * 10} м`;
  return `${(meters / 1000).toFixed(1).replace('.', ',')} км`;
}

/** Сколько идти пешком: обычный шаг ~80 м/мин (4,8 км/ч). */
export function walkMinutes(meters: number): number {
  return Math.max(1, Math.round(meters / 80));
}

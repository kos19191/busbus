import { httpGet } from './http';
import type { ProviderOptions, TransitProvider } from './provider';
import type { Route, RouteStop, Stop, StopBoard, Vehicle } from './types';
import { krkAllRoutes, krkStaticStops, krkStopsIndex } from './krsk';

/**
 * Живые данные через опубликованный снапшот.
 *
 * Портал mu-kgt.ru не отдаёт CORS-заголовки, поэтому браузер не может
 * обращаться к нему напрямую (в APK это решает нативный мост). GitHub Actions
 * раз в 10 минут складывает срез в ветку `ci/live`, а raw.githubusercontent
 * отдаёт JSON с `access-control-allow-origin: *`.
 */
export interface SnapshotRouteStops {
  routeId: string;
  directions: Record<string, RouteStop[]>;
}

export interface SnapshotStop {
  id: string;
  name: string;
  routes: string[];
}

export interface SnapshotCity {
  city: 'krsk';
  at: number;
  source: string;
  vehicles: Vehicle[];
  /** Остановки по направлениям (с прогнозами, если они были на момент среза) */
  routes: SnapshotRouteStops[];
  /** Остановки города с регистрационными номерами и маршрутами */
  stops: SnapshotStop[];
  boards: Record<string, StopBoard>;
}

export interface Snapshot {
  at: number;
  cities: { krsk?: SnapshotCity };
}

/** URL снапшота: можно переопределить (свой хостинг или локальная разработка). */
export function snapshotUrl(): string {
  const custom = (globalThis as unknown as { BUSBUS_SNAPSHOT_URL?: string }).BUSBUS_SNAPSHOT_URL;
  if (custom) return custom;
  return 'https://raw.githubusercontent.com/kos19191/busbus/ci/live/data/live/krsk.json';
}

let cache: { at: number; data: Snapshot } | null = null;
let inflight: Promise<Snapshot> | null = null;

/**
 * Раз в 10 минут CI делает новый коммит в `ci/live`, поэтому кэш живёт меньше
 * периода обновления: через минуту после сборки данные обновятся, а не залипнут
 * на срезе, снятом ночью.
 */
const CACHE_MS = 90_000;

export async function loadSnapshot(force = false): Promise<Snapshot> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  if (inflight) return inflight;
  inflight = (async () => {
    // ?t= — чтобы CDN GitHub не отдал закэшированный срез
    const base = snapshotUrl();
    const url = base + (base.includes('?') ? '&' : '?') + 't=' + Date.now();
    const res = await httpGet(url, { timeoutMs: 20_000 });
    if (res.status !== 200) throw new Error(`снапшот: HTTP ${res.status}`);
    const data = JSON.parse(res.text) as Snapshot;
    cache = { at: Date.now(), data };
    return data;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

export class SnapshotProvider implements TransitProvider {
  readonly id = 'krsk-snapshot';
  readonly mode = 'live' as const;
  readonly city = 'krsk' as const;
  readonly label = 'Срез данных · обновляется каждые 10 минут';
  private opts: ProviderOptions;
  private data: SnapshotCity | null = null;

  constructor(opts: ProviderOptions = {}) {
    this.opts = opts;
  }

  /** Момент среза — UI показывает его, чтобы не путать с «сейчас». */
  get snapshotAt(): number | undefined {
    return this.data?.at;
  }

  /** Сброс кэша: так кнопка «Обновить» получает действительно свежий срез. */
  invalidate(): void {
    cache = null;
  }

  /**
   * Источник всё равно срез: кнопка «Обновить» честно перечитывает файл,
   * но данные внутри него не могут быть новее момента сборки.
   */
  readonly snapshots = true as const;

  private async cityData(): Promise<SnapshotCity> {
    // force, когда кэш сброшен кнопкой «Обновить»
    const snapshot = await loadSnapshot(cache === null);
    const data = snapshot.cities.krsk;
    if (!data) throw new Error('снапшот пуст — повторим позже');
    this.data = data;
    return data;
  }

  async routes(): Promise<Route[]> {
    return krkAllRoutes();
  }

  async vehicles(route: Route): Promise<Vehicle[]> {
    const data = await this.cityData();
    return data.vehicles.filter((v) => v.routeId === route.id);
  }

  async routeStops(route: Route, direction = 'A'): Promise<RouteStop[]> {
    // Прогнозы из среза не показываем: файл снят до десяти минут назад, и к
    // моменту открытия маршрута машины уже уехали — время на остановках было
    // бы заведомо неверным. Сами остановки берём из каталога, а свежесть
    // данных честно пишем в подвале («срез на …»). В APK источник прямой,
    // и там прогнозы приходят настоящие.
    try {
      await this.cityData();
    } catch {
      /* без среза тоже работает: каталог уже вшит в приложение */
    }
    return krkStaticStops(route.id, direction);
  }

  async stops(query?: string): Promise<Stop[]> {
    const q = (query ?? '').trim().toLowerCase();
    let all: Stop[] = [];
    try {
      const data = await this.cityData();
      all = data.stops ?? [];
    } catch {
      /* без среза — каталог */
    }
    if (!all.length) all = krkStopsIndex();
    return q ? all.filter((s) => s.name.toLowerCase().includes(q)) : all;
  }

  async stopBoard(stop: Stop): Promise<StopBoard> {
    try {
      const data = await this.cityData();
      const board = data.boards[stop.id];
      if (board) return board;
      // среза нет — считаем табло по остановкам маршрутов из того же среза
      const entries = [];
      for (const rs of data.routes) {
        for (const [dirKey, list] of Object.entries(rs.directions)) {
          const dir: 'A' | 'B' = dirKey === 'B' ? 'B' : 'A';
          const idx = list.findIndex((s) => s.name === stop.name);
          const hit = idx >= 0 ? list[idx] : undefined;
          if (!hit?.eta?.minutes) continue;
          const route = krkAllRoutes().find((r) => r.id === rs.routeId);
          if (!route) continue;
          // Следующая остановка — чтобы было видно, в какую сторону поедет машина
          const next = list[idx + 1]?.name;
          entries.push({
            routeId: route.id,
            routeNumber: route.number,
            kind: route.kind,
            minutes: hit.eta.minutes,
            time: hit.eta.time,
            dir,
            side: hit.regnum,
            // Конечная этого направления — последняя остановка в списке
            direction: list[list.length - 1]?.name,
            nextStop: next,
          });
        }
      }
      entries.sort((a, b) => a.minutes - b.minutes);
      if (entries.length) {
        return { stopId: stop.id, stopName: stop.name, entries: entries.slice(0, 24), fetchedAt: data.at };
      }
    } catch {
      /* пустое табло ниже */
    }
    return { stopId: stop.id, stopName: stop.name, entries: [], fetchedAt: Date.now() };
  }
}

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

export interface SnapshotCity {
  city: 'krsk';
  at: number;
  source: string;
  vehicles: Vehicle[];
  /** Остановки по направлениям (с прогнозами, если они были на момент среза) */
  routes: SnapshotRouteStops[];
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

export async function loadSnapshot(force = false): Promise<Snapshot> {
  if (!force && cache && Date.now() - cache.at < 8 * 60_000) return cache.data;
  if (inflight) return inflight;
  inflight = (async () => {
    const res = await httpGet(snapshotUrl(), { timeoutMs: 20_000 });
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
  readonly label = 'Онлайн · срез обновляется каждые 10 минут';
  private opts: ProviderOptions;
  private data: SnapshotCity | null = null;

  constructor(opts: ProviderOptions = {}) {
    this.opts = opts;
  }

  private async cityData(): Promise<SnapshotCity> {
    const snapshot = await loadSnapshot();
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

  async routeStops(route: Route): Promise<RouteStop[]> {
    try {
      const data = await this.cityData();
      const hit = data.routes.find((r) => r.routeId === route.id);
      const live = hit?.directions?.A;
      if (live?.length) return live;
    } catch {
      /* без снапшота показываем каталог */
    }
    return krkStaticStops(route.id);
  }

  async stops(query?: string): Promise<Stop[]> {
    const q = (query ?? '').trim().toLowerCase();
    const all = krkStopsIndex();
    return q ? all.filter((s) => s.name.toLowerCase().includes(q)) : all;
  }

  async stopBoard(stop: Stop): Promise<StopBoard> {
    try {
      const data = await this.cityData();
      const board = data.boards[stop.id];
      if (board) return board;
    } catch {
      /* пустое табло ниже */
    }
    return { stopId: stop.id, stopName: stop.name, entries: [], fetchedAt: Date.now() };
  }
}

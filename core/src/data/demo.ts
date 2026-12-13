import catalog from '../data/krsk-routes.json';
import { hhmmToMinutes } from '../transport/provider';
import type { TransitProvider } from '../transport/provider';
import type { Arrival, Route, RouteStop, Stop, StopBoard, StopBoardEntry, TransportKind, Vehicle } from '../transport/types';
import { krkKindOf } from '../transport/krsk';

/**
 * Демо-режим: симуляция машин и прогнозов на настоящих маршрутах Красноярска.
 *
 * Работает офлайн и повторяет форму живых данных: у машины есть направление,
 * номер остановки, к которой она подъезжает, и «менее N метров» — ровно то,
 * что показывает официальный портал. Список остановок берётся из каталога,
 * поэтому в демо и в онлайне одинаковые экраны.
 */

interface DemoRoute {
  route: Route;
  stopsA: RouteStop[];
  stopsB: RouteStop[];
  /** Сколько машин на линии */
  count: number;
}

interface SimVehicle {
  id: string;
  demo: DemoRoute;
  direction: 'A' | 'B';
  /** Позиция по направлению A в «остановочных единицах»: 0 … N-1 */
  pos: number;
  speed: number;
  label: string;
  model: string;
  /** До какой метки (мс) стоим на остановке */
  dwellUntil?: number;
  /** Уже отъехали от остановки — чтобы не «клеиться» к ней на каждом тике */
  leaving?: boolean;
}

const MODELS: Record<TransportKind, string[]> = {
  bus: ['ЛиАЗ-5292', 'МАЗ-206', 'НефАЗ-5299', 'Volgabus-5270', 'ПАЗ-320435'],
  trolley: ['АКСМ-321', 'СВаровски Тролза-5265', 'ТролЗа-5275'],
  tram: ['КТМ-5М3', 'ЛМ-99АЭ', '71-605'],
  electro: ['КАМАЗ-6282'],
};

const STOP_DWELL_MS = 5000;

export class DemoProvider implements TransitProvider {
  readonly id = 'krsk-demo';
  readonly city = 'krsk' as const;
  readonly mode = 'demo' as const;
  readonly label = 'демо-режим · Красноярск';
  private demos: DemoRoute[];
  private sim: SimVehicle[] = [];
  private lastTick = Date.now();

  constructor() {
    this.demos = buildDemos();
    this.reset();
  }

  reset(): void {
    this.sim = [];
    let n = 0;
    for (const demo of this.demos) {
      const count = Math.max(2, demo.count);
      for (let i = 0; i < count; i++) {
        n++;
        // На каждом маршруте минимум по одной машине в каждую сторону: иначе
        // выбранное направление пустует, хотя маршрут «на линии».
        const direction = i % 2 === 1 ? 'B' : 'A';
        const len = direction === 'A' ? demo.stopsA.length : demo.stopsB.length;
        this.sim.push({
          id: `demo-${n}`,
          demo,
          direction,
          // равномерно по линии, но с разным сдвигом, чтобы машины не «слипались»
          pos: (Math.floor(i / 2) + 0.5 + (n % 5) * 0.12) % Math.max(1, len - 1),
          // ~0,5 км/мин: перегон в 300–600 м проезжается за 30–60 с, как в жизни
          speed: 0.28 + (i % 3) * 0.06,
          label: String(100 + n),
          model: MODELS[demo.route.kind][n % MODELS[demo.route.kind].length],
        });
      }
    }
    this.lastTick = Date.now();
  }

  private tick(): void {
    const now = Date.now();
    const dt = Math.min(5, (now - this.lastTick) / 1000);
    this.lastTick = now;
    for (const v of this.sim) {
      if (v.dwellUntil && now < v.dwellUntil) continue;
      v.dwellUntil = undefined;
      const len = v.direction === 'A' ? v.demo.stopsA.length : v.demo.stopsB.length;
      if (len < 2) continue;
      v.pos += v.speed * dt;
      if (Math.abs(v.pos - Math.round(v.pos)) > 0.2) v.leaving = false;
      if (v.pos >= len - 1) {
        // конечная: разворот на обратное направление и выдержка
        v.pos = 0;
        v.direction = v.direction === 'A' ? 'B' : 'A';
        v.leaving = false;
        v.dwellUntil = now + STOP_DWELL_MS;
        continue;
      }
      // Выдержка на остановке. Раньше здесь позиция округлялась до целого,
      // и на следующем тике расстояние до остановки было 0 < 0.03 — машина
      // вставала навсегда. Теперь просто ждём и едем дальше с целой позиции.
      if (!v.leaving && Math.abs(v.pos - Math.round(v.pos)) < 0.03) {
        v.pos = Math.round(v.pos);
        v.leaving = true;
        v.dwellUntil = now + STOP_DWELL_MS * 0.6;
      }
    }
  }

  private cityMinutes(): number {
    const now = new Date();
    return now.getHours() * 60 + now.getMinutes();
  }

  async routes(): Promise<Route[]> {
    return this.demos.map((d) => d.route);
  }

  async routeStops(route: Route, direction = 'A'): Promise<RouteStop[]> {
    const demo = this.demoOf(route);
    if (!demo) return [];
    return direction === 'B' ? demo.stopsB : demo.stopsA;
  }

  async vehicles(route: Route): Promise<Vehicle[]> {
    this.tick();
    const demo = this.demoOf(route);
    if (!demo) return [];
    const nowMin = this.cityMinutes();
    return this.sim
      .filter((v) => v.demo === demo)
      .map((v) => this.toVehicle(v, route, nowMin));
  }

  private toVehicle(v: SimVehicle, route: Route, nowMin: number): Vehicle {
    const list = v.direction === 'A' ? v.demo.stopsA : v.demo.stopsB;
    const nextIndex = Math.min(list.length, Math.floor(v.pos) + 1);
    const meters = Math.round((1 - (v.pos - Math.floor(v.pos))) * 400) + 30;
    const upcoming: Arrival[] = [];
    for (let i = 0; i < 4 && nextIndex + i < list.length; i++) {
      const metersToStop = meters + i * 420;
      const minutes = Math.max(1, Math.round(metersToStop / 1000 / 0.32));
      const target = nowMin + minutes;
      upcoming.push({
        stop: list[nextIndex + i].name,
        meters: metersToStop,
        minutes,
        time: `${String(Math.floor(target / 60) % 24).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`,
      });
    }
    return {
      id: v.id,
      routeId: route.id,
      routeNumber: route.number,
      kind: route.kind,
      direction: v.direction,
      stopIndex: nextIndex,
      meters,
      note: `менее ${meters} метров до «${list[Math.min(nextIndex, list.length - 1)]?.name ?? ''}»`,
      label: v.label,
      model: v.model,
      upcoming,
    };
  }

  async stops(query?: string): Promise<Stop[]> {
    const q = (query ?? '').trim().toLowerCase();
    return [...stopsIndex().values()]
      .filter((s) => !q || s.name.toLowerCase().includes(q))
      .map((s) => ({ ...s, routes: [...s.routes] }));
  }

  async stopBoard(stop: Stop): Promise<StopBoard> {
    this.tick();
    const entries: StopBoardEntry[] = [];
    const nowMin = this.cityMinutes();
    const name = stop.name;
    const sameStop = (s: { name: string; regnum?: number }) => s.name === name;
    for (const demo of this.demos) {
      for (const dir of ['A', 'B'] as const) {
        const list = dir === 'A' ? demo.stopsA : demo.stopsB;
        const index = list.findIndex(sameStop);
        if (index < 0) continue;
        for (const v of this.sim.filter((x) => x.demo === demo && x.direction === dir)) {
          let delta = index - v.pos;
          if (delta < 0) delta = list.length - 1 - v.pos + index;
          const minutes = Math.max(0, Math.round((delta * 0.45) / 0.32));
          const target = nowMin + minutes;
          entries.push({
            routeId: demo.route.id,
            routeNumber: demo.route.number,
            kind: demo.route.kind,
            minutes,
            time: `${String(Math.floor(target / 60) % 24).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`,
            direction: list[list.length - 1]?.name,
          });
        }
      }
    }
    if (!entries.length) {
      // на остановке ещё нет машин — покажем, какие маршруты тут ходят
      for (const demo of this.demos) {
        if (demo.stopsA.some(sameStop) || demo.stopsB.some(sameStop)) {
          entries.push({
            routeId: demo.route.id,
            routeNumber: demo.route.number,
            kind: demo.route.kind,
            minutes: 0,
            direction: demo.route.to,
            timetable: true,
          });
        }
      }
    }
    entries.sort((a, b) => a.minutes - b.minutes);
    return { stopId: stop.id, stopName: stop.name, entries: entries.slice(0, 16), fetchedAt: Date.now() };
  }

  /** Остановки города — один раз строится по каталогу. */
  private demoOf(route: Route): DemoRoute | undefined {
    return this.demos.find((d) => d.route.id === route.id);
  }
}

let cachedIndex: Map<string, { id: string; name: string; routes: string[] }> | null = null;

/**
 * Остановки города: одна и та же остановка в разных направлениях приходит
 * с одинаковым `regnum`, а «КрасТЭЦ» на разных улицах — с разными.
 * Поэтому ключ — regnum, а имя остаётся подписью.
 */
function stopsIndex(): Map<string, { id: string; name: string; routes: string[] }> {
  if (cachedIndex) return cachedIndex;
  const map = new Map<string, { id: string; name: string; routes: string[] }>();
  const cat = catalog as unknown as {
    routes: { kind: TransportKind; number: string; stops: Record<string, { name: string; regnum?: number }[]> }[];
  };
  for (const entry of cat.routes) {
    const routeId = `${entry.kind}:${entry.number}`;
    for (const list of Object.values(entry.stops)) {
      for (const stop of list) {
        const name = stop.name.trim();
        if (!name) continue;
        let hit = map.get(name);
        if (!hit) {
          hit = { id: `stop:${name}`, name, routes: [] };
          map.set(name, hit);
        }
        if (!hit.routes.includes(routeId)) hit.routes.push(routeId);
      }
    }
  }
  cachedIndex = map;
  return map;
}

/** Маршруты, которые показываем в демо: по несколько машин на вид транспорта. */
/**
 * Сколько машин показывать в демо. Раньше машины были только на восьми
 * маршрутах, и на остальных честный «нет данных» выглядел как ошибка —
 * пользователи читали его как «автобусов нет». Теперь демо покрывает весь
 * каталог: на каждом маршруте хотя бы одна машина.
 */
const DEMO_FEATURED: Record<string, number> = {
  'bus:85': 5,
  'bus:2': 4,
  'bus:63': 3,
  'trolley:4т': 4,
  'trolley:6т': 3,
  'tram:6тр': 4,
  'tram:4тр': 3,
};

function buildDemos(): DemoRoute[] {
  const cat = catalog as unknown as {
    routes: {
      kind: TransportKind;
      number: string;
      directions: Record<string, { first?: string; last?: string }>;
      stops: Record<string, { name: string; regnum?: number }[]>;
    }[];
  };
  const out: DemoRoute[] = [];
  for (const entry of cat.routes) {
    const dirs = Object.keys(entry.stops);
    const a = entry.stops[dirs[0]] ?? [];
    const b = entry.stops[dirs[1] ?? dirs[0]] ?? a;
    if (a.length < 2) continue;
    const key = `${entry.kind}:${entry.number}`;
    // 2–4 машины на обычный маршрут, больше — на «витринные».
    // С одной машиной маршрут в демо выглядел пустым, как только она уезжала
    // на обратную сторону или в середину линии.
    const count = DEMO_FEATURED[key] ?? 2 + (a.length % 3);
    out.push({
      route: {
        id: `${entry.kind}:${entry.number}`,
        city: 'krsk',
        kind: entry.kind,
        number: entry.number,
        sourceId: entry.number,
        from: entry.directions.A?.first || a[0]?.name,
        to: entry.directions.A?.last || a[a.length - 1]?.name,
        stopsCount: a.length,
      },
      stopsA: a.map((s) => ({ name: s.name, regnum: s.regnum })),
      stopsB: b.map((s) => ({ name: s.name, regnum: s.regnum })),
      count,
    });
  }
  return out;
}

export { hhmmToMinutes, krkKindOf };

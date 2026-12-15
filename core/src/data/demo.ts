import catalog from '../data/krsk-routes.json';
import { hhmmToMinutes } from '../transport/provider';
import type { TransitProvider } from '../transport/provider';
import type { Arrival, Route, RouteStop, Stop, StopBoard, StopBoardEntry, TransportKind, Vehicle } from '../transport/types';
import { krkKindOf } from '../transport/krsk';

/**
 * Демо-режим: те же данные, что в живом режиме, но без риска остаться
 * с пустым экраном.
 *
 * Если сеть есть, демо спрашивает настоящий источник (в вебе — срез портала,
 * в APK — сам портал через мост) и показывает ровно то же, что живой режим:
 * те же борта, позиции и прогнозы. Если источник недоступен, демо молча
 * переключается на симуляцию на настоящих маршрутах Красноярска — тогда у
 * машин есть направление, номер остановки и «менее N метров», как на портале.
 *
 * Симуляция включается и принудительно (кнопка «Перезапустить демо»), чтобы
 * можно было посмотреть движение без сети.
 */

interface DemoRoute {
  route: Route;
  stopsA: RouteStop[];
  stopsB: RouteStop[];
  /** Реальные пробеги между остановками, м (из каталога портала) */
  legsA?: number[];
  legsB?: number[];
  /** Сколько машин на линии */
  count: number;
}

interface SimVehicle {
  id: string;
  demo: DemoRoute;
  direction: 'A' | 'B';
  /**
   * Пройденный путь по текущему направлению, в метрах от первой остановки.
   * Раньше здесь были «остановочные единицы», из-за чего машина проезжала
   * по 4–5 остановок за одно обновление — в жизни так не бывает.
   */
  pos: number;
  /** Скорость, м/с (городской автобус, с учётом остановок) */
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

/** Сколько держим последние живые данные, если источник перестал отвечать. */
const STALE_MIRROR_MS = 2 * 60_000;

/** Средняя скорость по перегону, м/с: ~30–35 км/ч с разгонами и светофорами */
const CRUISE = 8.5;

/**
 * Длина перегона между остановками i и i+1.
 *
 * Реальные расстояния лежат в каталоге (`legs`) — они посчитаны из данных
 * портала. Если для конкретного маршрута длин нет, берём правдоподобный
 * перегон, но одинаковый для всех: лучше ровная оценка, чем «телепорт».
 */
function legOf(legs: number[] | undefined, i: number): number {
  const fromLegs = legs?.[i];
  return fromLegs && fromLegs > 30 ? fromLegs : FALLBACK_LEG;
}

/** Перегон по умолчанию, если длин для маршрута нет, м */
const FALLBACK_LEG = 420;

/** Длина направления: сумма перегонов (без последней остановки). */
function directionLength(list: RouteStop[], legs: number[] | undefined): number {
  if (list.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < list.length - 1; i++) total += legOf(legs, i);
  return total;
}

/** Остановки и пробеги стороны движения. */
function sideOf(demo: DemoRoute, direction: 'A' | 'B'): { list: RouteStop[]; legs: number[] | undefined } {
  return direction === 'A'
    ? { list: demo.stopsA, legs: demo.legsA }
    : { list: demo.stopsB, legs: demo.legsB };
}

/** Прогноз «через N минут» в формате жилого ответа портала. */
function arrivalAt(nowMin: number, minutes: number): Arrival {
  const target = nowMin + minutes;
  return {
    stop: '',
    minutes,
    time: `${String(Math.floor(target / 60) % 24).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`,
  };
}

/** «520 метров», «1,2 км» — как на портале, но по-русски. */
function formatDistance(meters: number): string {
  if (meters >= 1000) return `${(meters / 1000).toFixed(1).replace('.', ',')} км`;
  return `${meters} ${pluralMeters(meters)}`;
}

function pluralMeters(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'метр';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'метра';
  return 'метров';
}

/** Индекс остановки, к которой машина едет: первая, чей путь ещё впереди. */
function stopIndexAt(list: RouteStop[], legs: number[] | undefined, pos: number): number {
  let acc = 0;
  for (let i = 0; i < list.length - 1; i++) {
    acc += legOf(legs, i);
    if (pos < acc) return i + 1;
  }
  return list.length - 1;
}

/** Путь от первой остановки до остановки с индексом index, м. */
function distanceToStop(legs: number[] | undefined, index: number): number {
  let acc = 0;
  for (let i = 0; i < index; i++) acc += legOf(legs, i);
  return acc;
}

export class DemoProvider implements TransitProvider {
  readonly id = 'krsk-demo';
  readonly city = 'krsk' as const;
  readonly mode = 'demo' as const;
  readonly label = 'демо-режим · Красноярск';
  private demos: DemoRoute[];
  private sim: SimVehicle[] = [];
  private lastTick = Date.now();
  /**
   * Живой источник, данные которого демо повторяет. Ставится фабрикой
   * провайдеров; если его нет (или он падает), работает симуляция.
   */
  private mirror: TransitProvider | null = null;
  /** Последняя удачная выборка живого источника — на случай обрыва сети. */
  private lastLive: { vehicles: Map<string, Vehicle[]>; stops: Map<string, RouteStop[]>; at: number } = {
    vehicles: new Map(),
    stops: new Map(),
    at: 0,
  };
  /** true — показывать симуляцию, даже когда сеть есть. */
  private forceSim = false;

  constructor() {
    this.demos = buildDemos();
    this.reset();
  }

  /**
   * Живой источник, который демо повторяет, пока он отвечает.
   *
   * Повторное крепление возвращает демо к настоящим данным: так «Перезапустить
   * демо» не выключает их навсегда — при смене режима или открытии приложения
   * зеркало включается снова.
   */
  attachMirror(provider: TransitProvider): void {
    this.mirror = provider;
    this.forceSim = false;
  }

  /**
   * Кнопка «Обновить» в демо должна сходить за новыми данными, а не получить
   * кэш зеркала: демо показывает то же, что живой режим, и обновляться должно
   * так же.
   */
  invalidate(): void {
    this.mirror?.invalidate?.();
  }

  /** Принудительно включить симуляцию (кнопка «Перезапустить демо»). */
  useSimulation(): void {
    this.forceSim = true;
    this.lastLive = { vehicles: new Map(), stops: new Map(), at: 0 };
    this.reset();
  }

  /**
   * Показываем ли сейчас настоящие данные источника. Считаем по свежести
   * последней удачной выборки: если источник перестал отвечать и мы ушли
   * в симуляцию, честно возвращаем false, иначе UI врёт про источник.
   */
  get mirroring(): boolean {
    return !!this.mirror && !this.forceSim && Date.now() - this.lastLive.at < STALE_MIRROR_MS;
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
        const { list, legs } = sideOf(demo, direction);
        const total = directionLength(list, legs);
        // Раскладываем по расстоянию, а не по индексу остановки: иначе все
        // машины одной стороны кучковались в начале списка (делили путь на
        // «число остановок» и уезжали в первые 6 из 42).
        const perSide = Math.ceil(count / 2);
        const slot = Math.floor(i / 2);
        const share = perSide > 0 ? ((slot + 0.5 + (n % 5) * 0.06) % perSide) / perSide : 0;
        this.sim.push({
          id: `demo-${n}`,
          demo,
          direction,
          pos: total * share,
          // 7–9 м/с: ~100 м между обновлениями на экране — как в живом режиме
          speed: CRUISE + ((n % 3) - 1) * 1.2,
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
      const { list, legs } = sideOf(v.demo, v.direction);
      const total = directionLength(list, legs);
      if (list.length < 2 || total <= 0) continue;

      let next = v.pos + v.speed * dt;
      // Следующая остановка на пути: до неё доезжаем и стоим, а не проскакиваем
      const nextStop = stopIndexAt(list, legs, v.pos);
      const stopAt = distanceToStop(legs, nextStop);
      if (next >= stopAt && v.pos < stopAt - 0.5) {
        v.pos = stopAt;
        v.dwellUntil = now + STOP_DWELL_MS;
        continue;
      }
      if (next >= total) {
        // конечная: разворот на обратное направление и выдержка
        v.pos = 0;
        v.direction = v.direction === 'A' ? 'B' : 'A';
        v.dwellUntil = now + STOP_DWELL_MS;
        continue;
      }
      v.pos = next;
    }
  }

  /**
   * Запрос к живому источнику с «мягким» провалом: исключение наружу не
   * пробрасываем, иначе демо-режим покажет ошибку вместо данных.
   */
  private async fromMirror<T>(call: () => Promise<T>): Promise<T | null> {
    if (!this.mirror || this.forceSim) return null;
    try {
      return await call();
    } catch {
      return null;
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
    // Живые остановки — главный источник, пока он отвечает. Важно: пустой
    // ответ без прогнозов может быть и каталогом-заглушкой источника (так
    // делает срез без сети), поэтому «живость» определяем по машинам.
    const live = await this.fromMirror(() => this.mirror!.routeStops(route, direction));
    const trusted = live && live.length && this.lastLive.at > 0;
    if (trusted) {
      this.lastLive.stops.set(`${route.id}:${direction}`, live);
      return live;
    }
    // Сеть пропала, но данные недавно были — отдаём их, а не симуляцию
    const cached = this.lastLive.stops.get(`${route.id}:${direction}`);
    if (cached?.length && Date.now() - this.lastLive.at < STALE_MIRROR_MS) return cached;

    const demo = this.demoOf(route);
    if (!demo) return [];
    const dir: 'A' | 'B' = direction === 'B' ? 'B' : 'A';
    const { list, legs } = sideOf(demo, dir);
    const nowMin = this.cityMinutes();

    // Портал отдаёт `st_arrive` как время, когда борт доедет до остановки
    // от текущего момента: у остановок одного перегона значения почти равны,
    // и это не «интервал до следующей машины». Для остановок позади ближайшей
    // машины портал показывает 0 (этот борт их уже проехал и до них не дойдёт).
    const lead = this.sim
      .filter((v) => v.demo === demo && v.direction === dir)
      .reduce((best: SimVehicle | undefined, v) => (!best || v.pos < best.pos ? v : best), undefined);
    if (!lead) return list;

    return list.map((stop, index) => {
      const at = distanceToStop(legs, index);
      if (at <= lead.pos) return { ...stop, eta: arrivalAt(nowMin, 0) };
      const minutes = Math.max(0, Math.round((at - lead.pos) / CRUISE / 60));
      return { ...stop, eta: arrivalAt(nowMin, minutes) };
    });
  }

  async vehicles(route: Route): Promise<Vehicle[]> {
    // Демо повторяет живой режим: те же борта и позиции, что отдаёт источник
    const live = await this.fromMirror(() => this.mirror!.vehicles(route));
    if (live) {
      this.lastLive.vehicles.set(route.id, live);
      this.lastLive.at = Date.now();
      return live;
    }
    // Источник не ответил: живых данных нет, ближайшие остановки — из симуляции
    const cached = this.lastLive.vehicles.get(route.id);
    if (cached && Date.now() - this.lastLive.at < STALE_MIRROR_MS) return cached;

    // Источника нет — работает симуляция
    this.tick();
    const demo = this.demoOf(route);
    if (!demo) return [];
    const nowMin = this.cityMinutes();
    return this.sim
      .filter((v) => v.demo === demo)
      .map((v) => this.toVehicle(v, route, nowMin));
  }

  private toVehicle(v: SimVehicle, route: Route, nowMin: number): Vehicle {
    const { list, legs } = sideOf(v.demo, v.direction);
    const nextIndex = stopIndexAt(list, legs, v.pos);
    const stopAt = distanceToStop(legs, nextIndex);
    const meters = Math.max(5, Math.round(stopAt - v.pos));
    const upcoming: Arrival[] = [];
    let ahead = meters;
    for (let i = 0; i < 4 && nextIndex + i < list.length; i++) {
      const metersToStop = ahead;
      const minutes = Math.max(1, Math.round(metersToStop / CRUISE / 60));
      const target = nowMin + minutes;
      upcoming.push({
        stop: list[nextIndex + i].name,
        meters: metersToStop,
        minutes,
        time: `${String(Math.floor(target / 60) % 24).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`,
      });
      ahead += legOf(legs, nextIndex + i);
    }
    return {
      id: v.id,
      routeId: route.id,
      routeNumber: route.number,
      kind: route.kind,
      direction: v.direction,
      stopIndex: nextIndex,
      meters,
      note: `менее ${formatDistance(meters)} до «${list[Math.min(nextIndex, list.length - 1)]?.name ?? ''}»`,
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
        const { list, legs } = sideOf(demo, dir);
        const index = list.findIndex(sameStop);
        if (index < 0) continue;
        const total = directionLength(list, legs);
        for (const v of this.sim.filter((x) => x.demo === demo && x.direction === dir)) {
          // Расстояние по ходу движения до этой остановки, метры
          let meters = distanceToStop(legs, index) - v.pos;
          if (meters < 0) meters += total;
          const minutes = Math.max(0, Math.round(meters / CRUISE / 60));
          const target = nowMin + minutes;
          entries.push({
            routeId: demo.route.id,
            routeNumber: demo.route.number,
            kind: demo.route.kind,
            minutes,
            time: `${String(Math.floor(target / 60) % 24).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`,
            dir,
            side: list[index]?.regnum,
            direction: list[list.length - 1]?.name,
            // Как и в живом табло: следующая остановка показывает, куда поедет
            // машина. На конечной её нет.
            nextStop: list[index + 1]?.name,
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
 * каталог и повторяет реальную плотность портала: около одной машины на
 * километр линии, то есть 10–24 машины на маршрут, а не 3–5.
 */
function buildDemos(): DemoRoute[] {
  const cat = catalog as unknown as {
    routes: {
      kind: TransportKind;
      number: string;
      directions: Record<string, { first?: string; last?: string }>;
      stops: Record<string, { name: string; regnum?: number }[]>;
      /** Реальные пробеги между остановками, м (посчитаны из dgt портала) */
      legs?: Record<string, number[]>;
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
    // Число машин зависит от длины линии: на 17-километровый маршрут двух
    // машин мало, а «5 машин» на коротком выглядят гуще, чем в жизни.
    // Реальная плотность из живого среза: в среднем ~1 машина на километр
    // линии (медиана 11 машин на маршрут). Прежние «2–5 машин» делали демо
    // в разы пустее реальности: на 21-м в жизни 23 машины, а было 2.
    const km = entry.legs?.[dirs[0]] ? entry.legs[dirs[0]].reduce((sum, m) => sum + m, 0) / 1000 : 0;
    const byLength = km ? Math.round(km * 1.05) : 6;
    const count = Math.min(26, Math.max(4, byLength));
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
      legsA: entry.legs?.[dirs[0]],
      legsB: entry.legs?.[dirs[1] ?? dirs[0]],
      count,
    });
  }
  return out;
}

export { hhmmToMinutes, krkKindOf };

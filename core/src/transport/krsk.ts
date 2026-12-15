import { httpGet, withProxy } from './http';
import catalog from '../data/krsk-routes.json';
import type { ProviderOptions, TransitProvider } from './provider';
import { hhmmToMinutes, minutesUntil, parseJsonLoose } from './provider';
import type { Arrival, Route, RouteStop, Stop, StopBoard, StopBoardEntry, TransportKind, Vehicle } from './types';

/**
 * Живой источник Красноярска (МКУ «Красноярскгортранс», mu-kgt.ru).
 *
 * Публичный JSON мобильной версии:
 *   /informing/wap/marsh/?m=<маршрут>&action=getMarshData
 *
 * Ответ:
 *  - directions.A/B — названия конечных;
 *  - ts_line.A/B   — плоский массив: строки остановок (`obj: "stop"`) идут
 *                    по порядку, между ними — строки машин (`obj: "ts"`);
 *  - ts_endstop    — массив машин, стоящих на конечной;
 *  - forecast      — серверное время «чч:мм».
 *
 * Координат источник не отдаёт, зато строка машины содержит `ts_coment`
 * вида «менее 370 метров до …» — этого достаточно, чтобы показать, к какой
 * остановке подъезжает автобус. Ночью машин в ответе нет вообще, поэтому
 * разбор обязан переживать пустой или неполный payload.
 */

const KRK_BASE = 'https://mu-kgt.ru';

export interface KrkRouteCatalogEntry {
  kind: TransportKind;
  number: string;
  title: string;
  carrier?: string;
  directions: Record<string, { first?: string; last?: string }>;
  stops: Record<string, { name: string; regnum?: number }[]>;
}

export interface KrkCatalog {
  at: string;
  source: string;
  routes: KrkRouteCatalogEntry[];
}

export const KRK_CATALOG = catalog as unknown as KrkCatalog;

interface KrkDirection {
  first?: string;
  last?: string;
  length?: number;
}

interface KrkStopRow {
  obj: 'stop';
  st_regnum?: number;
  st_title?: string;
  st_arrive?: string;
  dgt?: number;
}

interface KrkTsRow {
  obj: 'ts';
  ts_id?: number;
  ts_numb?: string;
  ts_model?: string;
  ts_coment?: string;
  ts_img?: string;
  dgt?: number;
}

type KrkRow = (KrkStopRow | KrkTsRow) & Record<string, unknown>;

interface KrkPayload {
  ts_type_id?: number;
  ts_type_title?: string;
  marsh_title?: string;
  forecast?: string;
  directions?: Record<string, KrkDirection>;
  ts_line?: Record<string, KrkRow[]>;
  ts_endstop?: KrkRow[] | Record<string, KrkRow[]>;
  carrierslist?: string[];
}

export function krkKindOf(number: string): TransportKind {
  const s = number.trim().toLowerCase();
  if (s.endsWith('тр')) return 'tram';
  if (s.endsWith('т')) return 'trolley';
  if (s.endsWith('э')) return 'electro';
  return 'bus';
}

export function krkQueryOf(number: string, kind: TransportKind): string {
  const base = number.trim().replace(/(тр|т|э)$/i, '');
  switch (kind) {
    case 'trolley':
      return `${base}т`;
    case 'tram':
      return `${base}тр`;
    case 'electro':
      // Порталу электробус нужен БЕЗ суффикса: m=1 отдаёт ts_type_id=7
      // («ЭЛЕКТРОБУС»), а m=1э — пустой ответ. Из-за этого электробуса
      // в приложении не было вовсе.
      return base;
    default:
      return base;
  }
}

/** Маршрут из каталожной записи. */
export function routeFromCatalog(entry: KrkRouteCatalogEntry): Route {
  const a = entry.stops.A ?? Object.values(entry.stops)[0] ?? [];
  return {
    id: `${entry.kind}:${entry.number}`,
    city: 'krsk',
    kind: entry.kind,
    number: entry.number,
    sourceId: krkQueryOf(entry.number, entry.kind),
    from: entry.directions.A?.first || a[0]?.name,
    to: entry.directions.A?.last || a[a.length - 1]?.name,
    stopsCount: a.length || undefined,
  };
}

/** Все маршруты города (офлайн-каталог). */
export function krkAllRoutes(): Route[] {
  return KRK_CATALOG.routes.map(routeFromCatalog);
}

let catalogById: Map<string, KrkRouteCatalogEntry> | null = null;

/**
 * Каталог по идентификатору маршрута. Раньше здесь был линейный поиск по всем
 * 68 маршрутам, а вызывается он на каждой перерисовке (табло остановки — по
 * разу на маршрут). На слабом телефоне это давало заметные подтормаживания.
 */
export function krkCatalogEntry(id: string): KrkRouteCatalogEntry | undefined {
  if (!catalogById) {
    catalogById = new Map(KRK_CATALOG.routes.map((r) => [`${r.kind}:${r.number}`, r]));
  }
  return catalogById.get(id);
}

/** Остановки маршрута по порядку — из каталога, сразу и без сети. */
export function krkStaticStops(routeId: string, direction = 'A'): RouteStop[] {
  const entry = krkCatalogEntry(routeId);
  if (!entry) return [];
  const list = entry.stops[direction] ?? entry.stops.A ?? Object.values(entry.stops)[0] ?? [];
  return list.map((s) => ({ name: s.name, regnum: s.regnum }));
}

/**
 * Все остановки города, сгруппированные по названию: у портала одна и та же
 * остановка в разных направлениях и маршрутах идёт с разными `regnum`,
 * но названием её и узнают. Номера собираем в `regnums` — по ним строится табло.
 */
export function krkStopsIndex(): Stop[] {
  const byName = new Map<string, Stop>();
  for (const entry of KRK_CATALOG.routes) {
    for (const list of Object.values(entry.stops)) {
      for (const stop of list) {
        const name = stop.name.trim();
        if (!name) continue;
        let hit = byName.get(name);
        if (!hit) {
          hit = { id: `stop:${name}`, name, routes: [], regnums: [] };
          byName.set(name, hit);
        }
        const routeId = `${entry.kind}:${entry.number}`;
        if (hit.routes && !hit.routes.includes(routeId)) hit.routes.push(routeId);
        if (stop.regnum !== undefined && hit.regnums && !hit.regnums.includes(stop.regnum)) hit.regnums.push(stop.regnum);
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

/** Сторона остановки: физическая точка высадки с портальным номером. */
export interface KrkStopSide {
  /** Номер остановки в реестре портала — он же отличает сторону улицы */
  regnum: number;
  /** Как сторона узнаётся: типовая следующая остановка на пути */
  label: string;
  /** Типовая конечная этой стороны — запасная подпись, если следующая совпала */
  terminus?: string;
  /** Маршруты, которые останавливаются на этой стороне */
  routes: string[];
}

let stopSidesIndex: Map<string, KrkStopSide[]> | null = null;

/**
 * Стороны остановки по названию.
 *
 * В реестре портала одна и та же остановка на разных сторонах улицы идёт под
 * разными номерами (`st_regnum`), причём номер один и тот же у всех маршрутов
 * этой стороны. Поэтому сторона — это regnum. Подписываем её типовой следующей
 * остановкой: «к ул. Сергея Лазо» против «к 3-му микрорайону» — по ней человек
 * и понимает, на какой стороне он стоит.
 */
export function krkStopSides(name: string): KrkStopSide[] {
  if (!stopSidesIndex) {
    const map = new Map<string, Map<number, { next: Map<string, number>; terminus: Map<string, number>; routes: Set<string> }>>();
    for (const entry of KRK_CATALOG.routes) {
      const routeId = `${entry.kind}:${entry.number}`;
      for (const list of Object.values(entry.stops)) {
        for (let i = 0; i < list.length; i++) {
          const stop = list[i];
          const key = stop.name.trim();
          if (!key || stop.regnum === undefined) continue;
          let sides = map.get(key);
          if (!sides) map.set(key, (sides = new Map()));
          let side = sides.get(stop.regnum);
          if (!side) sides.set(stop.regnum, (side = { next: new Map(), terminus: new Map(), routes: new Set() }));
          side.routes.add(routeId);
          const next = list[i + 1]?.name?.trim();
          if (next) side.next.set(next, (side.next.get(next) ?? 0) + 1);
          const terminus = list[list.length - 1]?.name?.trim();
          if (terminus) side.terminus.set(terminus, (side.terminus.get(terminus) ?? 0) + 1);
        }
      }
    }
    const topOf = (counts: Map<string, number>): string =>
      [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'))[0]?.[0] ?? '';

    stopSidesIndex = new Map();
    for (const [key, sides] of map) {
      const out: KrkStopSide[] = [...sides.entries()].map(([regnum, side]) => ({
        regnum,
        // Типовая следующая остановка: та, куда едет больше всего маршрутов
        label: topOf(side.next),
        terminus: topOf(side.terminus),
        routes: [...side.routes],
      }));
      // Стороны без подписи — в конец, порядок остальных стабилен
      out.sort((a, b) => Number(!!b.label) - Number(!!a.label) || a.regnum - b.regnum);

      // Подписи обязаны различаться, иначе переключатель бессмысленен.
      // Если следующая остановка у сторон совпала (остановка стоит там, где
      // маршруты идут параллельно), берём конечную; и лишь затем — маршруты.
      const disambiguate = (fallback: (side: KrkStopSide) => string | undefined) => {
        const counts = new Map<string, number>();
        for (const side of out) counts.set(side.label, (counts.get(side.label) ?? 0) + 1);
        for (const side of out) {
          if ((counts.get(side.label) ?? 0) > 1) {
            const alt = fallback(side);
            if (alt) side.label = alt;
          }
        }
      };
      if (new Set(out.map((s) => s.label)).size < out.length) disambiguate((s) => s.terminus);
      // Если и конечная совпала, стороны не отличить друг от друга по данным:
      // тогда переключатель показывать нельзя (UI проверит уникальность), а
      // придумывать «сторона 1 / сторона 2» бессмысленно — человек не поймёт,
      // какая его.
      stopSidesIndex.set(key, out);
    }
  }
  return stopSidesIndex.get(name.trim()) ?? [];
}

/**
 * Маршруты, которые проходят через остановку с таким названием.
 *
 * Нужен табло: раньше при открытии остановки с экрана маршрута список её
 * маршрутов был неизвестен, и приложение опрашивало все 68 маршрутов города —
 * это десятки секунд ожидания на мобильной сети. Каталог вшит в приложение,
 * поэтому ответ можно взять локально и сразу.
 */
let stopRoutesIndex: Map<string, string[]> | null = null;

export function krkRoutesAtStop(name: string): string[] {
  if (!stopRoutesIndex) {
    const map = new Map<string, string[]>();
    for (const entry of KRK_CATALOG.routes) {
      const routeId = `${entry.kind}:${entry.number}`;
      const seen = new Set<string>();
      for (const list of Object.values(entry.stops)) {
        for (const stop of list) {
          const key = stop.name.trim();
          if (!key || seen.has(key)) continue;
          seen.add(key);
          const hit = map.get(key);
          if (hit) hit.push(routeId);
          else map.set(key, [routeId]);
        }
      }
    }
    stopRoutesIndex = map;
  }
  return stopRoutesIndex.get(name.trim()) ?? [];
}

export interface KrskParsedRoute {
  routeNumber: string;
  kindTitle?: string;
  directions: Record<string, { first?: string; last?: string; lengthM?: number }>;
  /** Упорядоченные остановки по направлениям с прогнозами */
  stops: Record<string, RouteStop[]>;
  /** Машины на линии */
  vehicles: KrskParsedVehicle[];
  forecast?: string;
}

export interface KrskParsedVehicle {
  id: string;
  number: string;
  model?: string;
  direction: string;
  /** Индекс остановки, к которой едет машина (число stop-строк до её строки) */
  stopIndex: number;
  distanceText?: string;
  meters?: number;
  atEndstop?: boolean;
  /** Портал не получал координат дольше N минут — позиция неизвестна, но машина на линии */
  noSignal?: boolean;
}

export function parseKrskPayload(raw: KrkPayload | null | undefined, query: string, kind: TransportKind): KrskParsedRoute {
  const data = raw ?? {};
  const directions: KrskParsedRoute['directions'] = {};
  for (const [dir, info] of Object.entries(data.directions ?? {})) {
    directions[dir] = { first: info?.first, last: info?.last, lengthM: info?.length };
  }
  const forecastMinutes = krkServerMinutes(data.forecast);
  const stops: KrskParsedRoute['stops'] = {};
  const vehicles: KrskParsedVehicle[] = [];

  for (const [dir, rows] of Object.entries(data.ts_line ?? {})) {
    if (!Array.isArray(rows)) continue;
    const list: RouteStop[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (row.obj === 'stop') {
        // Портал дописывает в название HTML («… <span style=…>(нет посадки)</span>»).
        // Раньше это попадало в интерфейс как разметка — вырезаем теги.
        const name = String(row.st_title ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
        if (!name) continue;
        const time = String(row.st_arrive ?? '').trim();
        const target = /^\d{1,2}:\d{2}$/.test(time) ? hhmmToMinutes(time) : undefined;
        list.push({
          name,
          regnum: typeof row.st_regnum === 'number' ? row.st_regnum : undefined,
          eta:
            target !== undefined && forecastMinutes !== undefined
              ? { stop: name, time, minutes: Math.max(0, minutesUntil(forecastMinutes, target)) }
              : undefined,
        });
      } else if (row.obj === 'ts') {
        const comment = String(row.ts_coment ?? '').trim();
        vehicles.push({
          id: `krsk:${row.ts_id ?? `${dir}-${row.ts_numb ?? ''}-${list.length}`}`,
          number: String(row.ts_numb ?? '').trim(),
          model: String(row.ts_model ?? '').trim() || undefined,
          direction: dir,
          // число остановок перед строкой машины = остановка, к которой она едет
          stopIndex: list.length,
          distanceText: comment || undefined,
          meters: parseMeters(comment),
          noSignal: /нет\s+навигации/i.test(comment) || undefined,
        });
      }
    }
    stops[dir] = list;
  }

  // Машина иногда попадает и в ts_line, и в ts_endstop — не показываем её дважды.
  // Направление конечной в разных ответах трактуется и как «A», и как «B»,
  // поэтому ключ — только бортовой номер.
  const seen = new Set(vehicles.map((v) => v.number));
  // ts_endstop приходит либо массивом, либо словарём по направлениям
  const endGroups: [string, KrkRow[]][] = Array.isArray(data.ts_endstop)
    ? [['A', data.ts_endstop]]
    : Object.entries(data.ts_endstop ?? {}).map(([dir, rows]) => [dir, Array.isArray(rows) ? rows : []]);
  for (const [dir, rows] of endGroups) {
    for (const row of rows) {
      if (!row || row.obj !== 'ts') continue;
      const key = String(row.ts_numb ?? '').trim();
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      // dgt — положение вдоль маршрута, 0…1000: 0 — начало направления A,
      // 1000 — его конец (он же начало B). По нему ставим машину на конечной
      // в правильный конец схемы, а не всегда наверх.
      const len = (stops[dir] ?? []).length;
      const dgt = typeof row.dgt === 'number' ? Math.min(1000, Math.max(0, row.dgt)) : 0;
      // 0 — перед первой остановкой, len — за последней (машина на конечной)
      const pos = Math.round((dir === 'A' ? dgt / 1000 : 1 - dgt / 1000) * len);
      vehicles.push({
        id: `krsk:end:${row.ts_id ?? row.ts_numb ?? ''}`,
        number: String(row.ts_numb ?? '').trim(),
        model: String(row.ts_model ?? '').trim() || undefined,
        direction: dir,
        stopIndex: pos,
        atEndstop: true,
      });
    }
  }

  return {
    routeNumber: String(data.marsh_title ?? query),
    kindTitle: data.ts_type_title ? String(data.ts_type_title) : undefined,
    directions,
    stops,
    vehicles,
    forecast: data.forecast,
  };
}

/** Серверное время портала: «16:23», «16:23:40» или пустая строка. */
export function krkServerMinutes(value: unknown): number | undefined {
  const raw = String(value ?? '').trim();
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(raw);
  if (!m) return undefined;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** «менее 370 метров», «510 м», «менее 1,2 км» → метры */
function parseMeters(comment: string): number | undefined {
  const km = /менее\s+([\d.,]+)\s*км/i.exec(comment);
  if (km) return Math.round(parseFloat(km[1].replace(',', '.')) * 1000);
  const m = /(\d{1,4})\s*м(?:етр[а-яё]*)?(?=[\s.,;:!?]|$)/i.exec(comment);
  if (m) return Number(m[1]);
  return undefined;
}

/** Перевести разобранный ответ в модели машин. */
export function vehiclesFromParsed(parsed: KrskParsedRoute, route: Route): Vehicle[] {
  const out: Vehicle[] = [];
  for (const v of parsed.vehicles) {
    const list = parsed.stops[v.direction] ?? [];
    const index = v.atEndstop ? 0 : Math.min(Math.max(0, v.stopIndex), list.length);
    const upcoming = list
      .slice(index, index + 4)
      .map((s) => s.eta)
      .filter((a): a is Arrival => !!a && a.minutes !== undefined);
    out.push({
      id: v.id,
      routeId: route.id,
      routeNumber: route.number,
      kind: route.kind,
      direction: v.direction,
      stopIndex: index,
      meters: v.meters,
      note: v.noSignal ? undefined : v.distanceText,
      label: v.number || undefined,
      model: v.model,
      atEndstop: v.atEndstop,
      upcoming,
    });
  }
  return out;
}

export class KrskProvider implements TransitProvider {
  readonly id = 'krsk-live';
  readonly city = 'krsk' as const;
  readonly mode = 'live' as const;
  readonly label = 'Красноярскгортранс · онлайн';
  private opts: ProviderOptions;

  /**
   * Свежие ответы портала по маршрутам.
   *
   * Экран маршрута раньше запрашивал один и тот же адрес трижды (остановки при
   * открытии, затем машины и снова остановки при обновлении), а автообновление
   * удваивало это каждые 15 секунд. Портал на мобильной сети отвечает секунды,
   * поэтому запросы складывались в очередь и приложение «зависало».
   * Держим ответ TTL и отдаём его всем, кто спросит в этом окне; одинаковые
   * одновременные запросы склеиваем в один.
   */
  private cache = new Map<string, { at: number; value: KrskParsedRoute }>();
  private inflight = new Map<string, Promise<KrskParsedRoute>>();
  /** Готовые табло остановок: повторный заход открывается мгновенно. */
  private boardCache = new Map<string, { at: number; value: StopBoard }>();

  private get boardTtl(): number {
    return this.opts.boardTtlMs ?? 20_000;
  }

  constructor(opts: ProviderOptions = {}) {
    this.opts = opts;
  }

  private get cacheTtl(): number {
    return this.opts.cacheTtlMs ?? 4000;
  }

  invalidate(): void {
    this.cache.clear();
    this.inflight.clear();
    this.boardCache.clear();
  }

  async routes(): Promise<Route[]> {
    return krkAllRoutes();
  }

  async fetchRaw(route: Route): Promise<KrskParsedRoute> {
    const key = route.id || route.sourceId || route.number;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.cacheTtl) return hit.value;
    const running = this.inflight.get(key);
    if (running) return running;

    const query = route.sourceId || krkQueryOf(route.number, route.kind);
    const url = `${KRK_BASE}/informing/wap/marsh/?m=${encodeURIComponent(query)}&action=getMarshData`;
    const task = (async () => {
      try {
        const res = await httpGet(withProxy(url), { timeoutMs: this.opts.timeoutMs ?? 20_000 });
        if (res.status !== 200) throw new Error(`getMarshData: HTTP ${res.status}`);
        const raw = parseJsonLoose<KrkPayload>(res.text);
        const parsed = parseKrskPayload(raw, query, route.kind);
        this.cache.set(key, { at: Date.now(), value: parsed });
        return parsed;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, task);
    return task;
  }

  async vehicles(route: Route): Promise<Vehicle[]> {
    const parsed = await this.fetchRaw(route);
    return vehiclesFromParsed(parsed, route);
  }

  /** Остановки маршрута офлайн; живой ответ может дополнить прогнозы. */
  async routeStops(route: Route, direction = 'A'): Promise<RouteStop[]> {
    const base = krkStaticStops(route.id, direction);
    // Остановки и их порядок вшиты в каталог, а портал добавляет только
    // прогнозы. Ждать портал ради списка нельзя: на медленной сети экран
    // маршрута висел на скелетоне до 20 секунд. Отдаём каталог сразу, прогнозы
    // подтянет следующее обновление (запрос продолжается в фоне и кэшируется).
    const waitMs = this.opts.stopsDeadlineMs ?? 2500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
    });
    try {
      const parsed = await Promise.race([this.fetchRaw(route).catch(() => null), late]);
      if (!parsed) return base;
      const live = parsed.stops[direction];
      if (!live?.length) return base;
      return live.map((s, i) => ({ ...base[i], ...s, name: s.name || base[i]?.name || '' }));
    } catch {
      return base;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async stops(query?: string): Promise<Stop[]> {
    const q = (query ?? '').trim().toLowerCase();
    const all = krkStopsIndex();
    return q ? all.filter((s) => s.name.toLowerCase().includes(q)) : all;
  }

  /**
   * Табло остановки. Публичного JSON-табло портал не отдаёт, поэтому прогнозы
   * собираем из ответов по маршрутам: у каждого маршрута в `ts_line` есть строка
   * этой остановки с временем прибытия (`st_arrive`). Так табло показывает ровно
   * те же данные, что и экран маршрута, и не зависит от чужой HTML-разметки.
   */
  async stopBoard(stop: Stop): Promise<StopBoard> {
    const cached = this.boardCache.get(stop.name);
    if (cached && Date.now() - cached.at < this.boardTtl) return cached.value;

    // Маршруты остановки берём из каталога, а не опросом всего города: раньше
    // при открытии остановки с экрана маршрута уходило 68 запросов и экран
    // висел секундами. Если и в каталоге ничего нет — только тогда перебираем
    // все маршруты.
    const known = stop.routes?.length ? stop.routes : krkRoutesAtStop(stop.name);
    const routeIds = new Set(known);
    const routes = krkAllRoutes().filter((r) => (routeIds.size ? routeIds.has(r.id) : true));
    const regnums = new Set((stop.regnums ?? []).map(String));
    const sameStop = (s: RouteStop) =>
      s.regnum !== undefined && regnums.size ? regnums.has(String(s.regnum)) : s.name === stop.name;
    const entries: StopBoardEntry[] = [];
    const BATCH = 4;
    // Общий дедлайн: табло показывает то, что успело прийти. Иначе один
    // медленный маршрут держал экран до своего таймаута в 20 секунд.
    const deadline = Date.now() + (this.opts.boardDeadlineMs ?? 9000);
    let timedOut = false;
    for (let i = 0; i < routes.length; i += BATCH) {
      const left = deadline - Date.now();
      if (left <= 0) { timedOut = true; break; }
      const chunk = routes.slice(i, i + BATCH);
      // Ждём партию не дольше остатка дедлайна: одна медленная машина не
      // должна задерживать табло на свой полный таймаут.
      const batch = Promise.allSettled(chunk.map((r) => this.fetchRaw(r)));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gate = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), left);
      });
      const raced = await Promise.race([batch.then((r) => ({ r })), gate.then((g) => ({ g }))]);
      if (timer) clearTimeout(timer);
      if ('g' in raced) { timedOut = true; break; }
      const results = raced.r;
      results.forEach((res, k) => {
        const route = chunk[k];
        if (res.status !== 'fulfilled') return;
        const parsed = res.value;
        for (const [dirKey, list] of Object.entries(parsed.stops)) {
          const dir: 'A' | 'B' = dirKey === 'B' ? 'B' : 'A';
          for (let si = 0; si < list.length; si++) {
            const s = list[si];
            if (!sameStop(s)) continue;
            if (s.eta?.minutes === undefined) continue;
            // Следующая остановка — соседняя в этом же направлении: именно она
            // говорит пассажиру, в какую сторону поедет машина. Порядок берём
            // из живого списка: подмешивать каталог нельзя — у конечной соседа
            // нет, и подстановка сделала бы вид, что путь продолжается.
            const next = list[si + 1]?.name;
            entries.push({
              routeId: route.id,
              routeNumber: route.number,
              kind: route.kind,
              minutes: s.eta.minutes,
              time: s.eta.time,
              dir,
              side: s.regnum,
              direction: parsed.directions[dir]?.last,
              nextStop: next,
            });
            break;
          }
        }
      });
    }
    entries.sort((a, b) => a.minutes - b.minutes);
    const board: StopBoard = { stopId: stop.id, stopName: stop.name, entries: entries.slice(0, 24), fetchedAt: Date.now() };
    // Неполное табло (упёрлись в дедлайн) не кэшируем: следующий заход должен
    // попробовать добрать остальные маршруты.
    if (!timedOut) this.boardCache.set(stop.name, { at: Date.now(), value: board });
    return board;
  }
}


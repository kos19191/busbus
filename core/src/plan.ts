import { KRK_CATALOG } from './transport/krsk';
import type { TransportKind } from './transport/types';

/**
 * Планировщик поездки «Откуда → Куда» по вшитому каталогу остановок.
 *
 * Сеть не нужна: в каталоге лежат все маршруты города с остановками по
 * порядку для каждого направления. Порядок и есть главное: «можно ли доехать
 * без пересадок» — это значит, что остановка «откуда» встречается в списке
 * раньше, чем «куда», в одном и том же направлении одного маршрута.
 */

export interface PlanLeg {
  /** `bus:2`, `tram:5тр` — как в остальном приложении */
  routeId: string;
  kind: TransportKind;
  number: string;
  /** Направление маршрута, в котором едем: A или B */
  direction: 'A' | 'B';
  from: string;
  to: string;
  /** Сколько остановок проедем (без остановки посадки) */
  stops: number;
  /** Конечная этого направления — подсказка «едет до …» */
  terminus?: string;
}

export interface PlanOption {
  legs: PlanLeg[];
  /** Суммарно остановок по всем участкам */
  stops: number;
  /** Оценка времени в пути, минуты */
  minutes: number;
  /** Остановки пересадок по порядку */
  transfers: string[];
}

/** Сколько минут считаем на одну остановку и на пересадку (оценка). */
const MIN_PER_STOP = 2;
const MIN_TRANSFER = 4;
/** Сколько вариантов показывать на каждое число пересадок. */
const PER_GROUP = 4;

interface DirLine {
  routeId: string;
  kind: TransportKind;
  number: string;
  direction: 'A' | 'B';
  names: string[];
  terminus?: string;
}

let lines: DirLine[] | null = null;
let boardings: Map<string, { line: DirLine; pos: number }[]> | null = null;

function buildIndex(): void {
  if (lines && boardings) return;
  lines = [];
  boardings = new Map();
  for (const entry of KRK_CATALOG.routes) {
    const routeId = `${entry.kind}:${entry.number}`;
    for (const dirKey of Object.keys(entry.stops)) {
      const direction: 'A' | 'B' = dirKey === 'B' ? 'B' : 'A';
      const list = entry.stops[dirKey] ?? [];
      const names = list.map((s) => s.name.trim());
      const line: DirLine = {
        routeId,
        kind: entry.kind,
        number: entry.number,
        direction,
        names,
        terminus: entry.directions?.[dirKey]?.last,
      };
      lines.push(line);
      // Садимся на первое вхождение остановки: на «кольцевых» маршрутах она
      // встречается дважды, и второе вхождение — это уже обратный путь.
      const seen = new Set<string>();
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const list2 = boardings.get(name);
        if (list2) list2.push({ line, pos: i });
        else boardings.set(name, [{ line, pos: i }]);
      }
    }
  }
}

/** Маршруты, которые вообще проходят через остановку (для подсказок в UI). */
export function planStops(): string[] {
  buildIndex();
  return [...(boardings?.keys() ?? [])].sort((a, b) => a.localeCompare(b, 'ru'));
}

function legOf(line: DirLine, from: string, to: string, stops: number): PlanLeg {
  return {
    routeId: line.routeId,
    kind: line.kind,
    number: line.number,
    direction: line.direction,
    from,
    to,
    stops,
    terminus: line.terminus,
  };
}

function optionOf(legs: PlanLeg[]): PlanOption {
  const transfers = legs.slice(1).map((l) => l.from);
  const stops = legs.reduce((sum, l) => sum + l.stops, 0);
  const minutes = legs.reduce((sum, l) => sum + l.stops * MIN_PER_STOP + 2, 0) + transfers.length * MIN_TRANSFER;
  return { legs, stops, minutes, transfers };
}

/** Ключ варианта без перестановок: одни и те же маршруты и пересадки. */
function signature(opt: PlanOption): string {
  return opt.legs.map((l) => `${l.routeId}@${l.direction}:${l.from}>${l.to}`).join('|');
}

/** Лучше ли один вариант другого: меньше пересадок, затем меньше остановок. */
function better(a: PlanOption, b: PlanOption): boolean {
  if (a.legs.length !== b.legs.length) return a.legs.length < b.legs.length;
  return a.stops < b.stops;
}

/**
 * Варианты поездки. Возвращает все прямые маршруты и лучшие варианты с одной
 * и двумя пересадками; отсортировано по числу пересадок, затем по времени.
 */
export function planRoute(from: string, to: string, maxTransfers = 2): PlanOption[] {
  buildIndex();
  const src = from.trim();
  const dst = to.trim();
  if (!src || !dst || src === dst) return [];
  const start = boardings!.get(src);
  if (!start) return [];

  const found = new Map<string, PlanOption>();
  const add = (opt: PlanOption) => {
    const key = signature(opt);
    const prev = found.get(key);
    if (!prev || better(opt, prev)) found.set(key, opt);
  };

  // Прямые: все маршруты, где «куда» стоит ниже «откуда» в том же направлении.
  for (const { line, pos } of start) {
    const target = line.names.indexOf(dst, pos + 1);
    if (target > pos) add(optionOf([legOf(line, src, dst, target - pos)]));
  }

  // С пересадками: поиск по «волнам». На каждом шаге едем от уже достигнутой
  // остановки одним маршрутом; повторно садиться в тот же маршрут запрещено —
  // иначе находились бы «пересадки» на самого себя.
  let frontier = new Map<string, PlanOption>([[src, optionOf([])]]);
  const best = new Map<string, PlanOption>([[src, optionOf([])]]);

  for (let legs = 1; legs <= maxTransfers + 1; legs++) {
    const next = new Map<string, PlanOption>();
    for (const [stopName, plan] of frontier) {
      const here = boardings!.get(stopName);
      if (!here) continue;
      for (const { line, pos } of here) {
        if (plan.legs.some((l) => l.routeId === line.routeId)) continue;
        for (let i = pos + 1; i < line.names.length; i++) {
          const targetName = line.names[i];
          if (!targetName || targetName === stopName) continue;
          const leg = legOf(line, stopName, targetName, i - pos);
          const candidate = optionOf([...plan.legs, leg]);
          // Прямые (один участок) уже собраны отдельным проходом: здесь важно,
          // что они попадают в «достигнутые» остановки, иначе поиск с
          // пересадками начинался бы с пустого фронта и никогда не находил
          // второй участок.
          if (targetName === dst && candidate.legs.length > 1) add(candidate);
          const prev = best.get(targetName);
          if (!prev || better(candidate, prev)) {
            best.set(targetName, candidate);
            next.set(targetName, candidate);
          }
        }
      }
    }
    if (!next.size) break;
    frontier = next;
  }

  // Группируем по числу пересадок и оставляем лучшие варианты в каждой группе.
  const byTransfers = new Map<number, PlanOption[]>();
  for (const opt of found.values()) {
    const t = opt.legs.length - 1;
    const group = byTransfers.get(t) ?? [];
    group.push(opt);
    byTransfers.set(t, group);
  }
  const out: PlanOption[] = [];
  for (const t of [...byTransfers.keys()].sort((a, b) => a - b)) {
    let group = byTransfers.get(t)!.sort((a, b) => a.stops - b.stops || a.minutes - b.minutes);
    if (t > 0) {
      // Один и тот же набор маршрутов с разными точками пересадки — это для
      // человека один вариант: «83 → 2». Оставляем тот, где меньше остановок;
      // иначе список из четырёх почти одинаковых строк ничего не объясняет.
      const seen = new Map<string, PlanOption>();
      for (const opt of group) {
        const key = opt.legs.map((l) => `${l.routeId}:${l.direction}`).join('>');
        if (!seen.has(key)) seen.set(key, opt);
      }
      group = [...seen.values()].sort((a, b) => a.stops - b.stops || a.minutes - b.minutes);
    }
    out.push(...group.slice(0, PER_GROUP));
  }
  return out;
}

/** Разбить варианты по числу пересадок — так их и показываем на экране. */
export function groupPlans(options: PlanOption[]): { transfers: number; title: string; options: PlanOption[] }[] {
  const groups = new Map<number, PlanOption[]>();
  for (const o of options) {
    const t = o.legs.length - 1;
    const g = groups.get(t) ?? [];
    g.push(o);
    groups.set(t, g);
  }
  const title = (t: number) =>
    t === 0 ? 'Без пересадок' : t === 1 ? 'С одной пересадкой' : t === 2 ? 'С двумя пересадками' : `Пересадок: ${t}`;
  return [...groups.keys()]
    .sort((a, b) => a - b)
    .map((t) => ({ transfers: t, title: title(t), options: groups.get(t)! }));
}

/** Короткая подпись варианта: «2 → 5тр» (номера маршрутов по порядку). */
export function planSummary(opt: PlanOption): string {
  return opt.legs.map((l) => l.number).join(' → ');
}

import type { Route, RouteStop, Stop, StopBoard, TransportKind, Vehicle } from '../transport/types';
import { KIND_COLOR, KIND_LABEL, KIND_LABEL_PLURAL } from '../transport/types';
import { h } from './dom';

export function formatEta(minutes: number): string {
  if (minutes <= 0) return 'сейчас';
  if (minutes === 1) return '1 мин';
  if (minutes < 60) return `${minutes} мин`;
  const hh = Math.floor(minutes / 60);
  const mm = minutes % 60;
  return mm ? `${hh} ч ${mm} мин` : `${hh} ч`;
}

export function kindDot(kind: TransportKind): HTMLElement {
  return h('span', { class: 'kind-dot', style: { background: KIND_COLOR[kind] } });
}

/** Плитка маршрута в сетке списка маршрутов. */
export function routeTile(route: Route, active: boolean, onClick: () => void): HTMLElement {
  return h(
    'button',
    { class: `route-tile${active ? ' route-tile--active' : ''}`, type: 'button', onClick },
    h('span', { class: 'route-tile__num', style: { color: KIND_COLOR[route.kind] } }, route.number),
    h('span', { class: 'route-tile__kind' }, KIND_LABEL[route.kind], route.stopsCount ? ` · ${route.stopsCount}` : ''),
  );
}

export function kindChips(
  active: TransportKind | 'all',
  counts: Partial<Record<TransportKind, number>>,
  onPick: (k: TransportKind | 'all') => void,
): HTMLElement {
  const chips: HTMLElement[] = [];
  // «Все» — в конце ряда: открывается вкладка на автобусах, а общий список —
  // это уже осознанный выбор, а не первое, что попадается под палец.
  const all: TransportKind[] = ['bus', 'trolley', 'tram', 'electro'];
  const total = all.reduce((s, k) => s + (counts[k] ?? 0), 0);
  for (const k of all) {
    const n = counts[k] ?? 0;
    if (!n) continue;
    chips.push(
      h(
        'button',
        { class: `chip${active === k ? ' chip--active' : ''}`, type: 'button', onClick: () => onPick(k) },
        h('span', { class: 'kind-dot', style: { background: KIND_COLOR[k] } }),
        `${KIND_LABEL_PLURAL[k]} · ${n}`,
      ),
    );
  }
  chips.push(
    h('button', { class: `chip${active === 'all' ? ' chip--active' : ''}`, type: 'button', onClick: () => onPick('all') }, `Все · ${total}`),
  );
  return h('div', { class: 'chip-row' }, ...chips);
}

/** Короткая плашка-пояснение над схемой линии. */
export function noteCard(icon: string, title: string, hint?: string): HTMLElement {
  return h(
    'div',
    { class: 'card note-card' },
    h('div', { class: 'note-card__icon' }, icon),
    h(
      'div',
      { class: 'row__grow' },
      h('div', { class: 'row__title' }, title),
      hint ? h('div', { class: 'card__hint' }, hint) : null,
    ),
  );
}

export function emptyState(icon: string, title: string, hint?: string): HTMLElement {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'empty__icon' }, icon),
    h('div', { style: { fontWeight: '700', color: 'var(--text)' } }, title),
    hint ? h('div', { style: { marginTop: '6px' } }, hint) : null,
  );
}

/** Подпись направления: конечная остановка + «A/B». */
export function directionLabel(kind: TransportKind, from: string, to: string, index: number): string {
  void kind;
  return index === 0 ? `${from} → ${to}` : `${to} → ${from}`;
}

export function stopsLineText(stops: RouteStop[], from: string, to: string): string {
  if (!stops.length) return `${from} → ${to}`;
  return `${stops[0].name} → ${stops[stops.length - 1].name}`;
}

/**
 * Главный экран маршрута: вертикальная схема остановок, между которыми стоят
 * машины. Понимать нужно ровно одно: какой автобус и в пределах какой остановки.
 */
export interface LineViewOptions {
  stops: RouteStop[];
  vehicles: Vehicle[];
  direction: 'A' | 'B';
  directionCount: number;
  onDirection: (dir: 'A' | 'B') => void;
  onStop: (stop: RouteStop) => void;
  onVehicle: (vehicle: Vehicle) => void;
  selectedVehicleId?: string | null;
  /** Начальная остановка направления A (для подписи «туда») */
  from: string;
  /** Конечная остановка направления A (для подписи «обратно») */
  to: string;
  /** Первая остановка направления B — та, к которой едет «обратно» */
  dirFrom?: string;
  /** Первая остановка направления A */
  dirTo?: string;
}

export function lineView(opts: LineViewOptions): HTMLElement {
  const { stops, vehicles, direction, directionCount, onDirection, onStop, onVehicle, selectedVehicleId, to, dirFrom, dirTo } = opts;
  const root = h('div', { class: 'line' });

  // Переключатель направления. Раньше это были две подписи вроде
  // «→ Парк «При…» с обрезкой по одной строке — их принимали за заголовок и не
  // находили, как посмотреть остановки в обратную сторону, а сами плитки
  // выглядели как выбор из списка. Теперь по краям — конечные остановки,
  // а между ними одна кнопка со стрелками: нажал — направление поменялось и
  // запомнилось до следующей смены.
  const dirSide = (dir: 'A' | 'B', side: string, name: string) => {
    const active = direction === dir;
    return h(
      'div',
      {
        class: `line__dir${active ? ' line__dir--active' : ''}`,
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        title: name,
      },
      h('span', { class: 'line__dir-side' }, side),
      h('span', { class: 'line__dir-name' }, name),
    );
  };

  root.append(
    h(
      'div',
      { class: 'line__dir-head' },
      h('span', { class: 'line__dir-title' }, 'Направление'),
      h('span', { class: 'line__dir-hint' }, 'стрелка меняет и остановки, и машины'),
    ),
    h(
      'div',
      { class: 'line__directions', role: 'group', 'aria-label': 'Направление маршрута' },
      dirSide('A', '→ туда', dirTo || to),
      h(
        'button',
        {
          class: 'line__swap',
          type: 'button',
          title: 'Поменять направление',
          'aria-label': 'Поменять направление',
          onClick: () => onDirection(direction === 'A' ? 'B' : 'A'),
        },
        h('span', { class: 'line__swap-icon' }, '⇄'),
        h('span', { class: 'line__swap-label' }, 'сменить'),
      ),
      dirSide('B', '← обратно', dirFrom || to),
    ),
  );

  if (directionCount > 1 && vehicles.length) {
    const own = vehicles.filter((v) => v.direction === direction).length;
    const other = vehicles.length - own;
    root.append(
      h(
        'div',
        { class: 'line__meta' },
        `${vehicles.length} ${plural(vehicles.length, 'машина', 'машины', 'машин')} на линии` +
          (own || other ? ` · ${own} в эту сторону, ${other} в обратную` : ''),
      ),
    );
    // В эту сторону сейчас никто не едет: говорим прямо и предлагаем переключиться,
    // чтобы пустая схема не читалась как «машины пропали».
    if (!own) {
      root.append(
        h(
          'div',
          { class: 'line__meta line__meta--warn' },
          `В эту сторону машин пока нет — ${other} ${plural(other, 'машина идёт', 'машины идут', 'машин идут')} в обратную`,
        ),
      );
    }
  }

  if (!stops.length) {
    root.append(emptyState('🚏', 'Нет данных об остановках', 'Источник не отдал список остановок для этого маршрута'));
    return root;
  }

  // Позиции машин считаем в терминах выбранного направления: у обратного
  // номер остановки зеркалится, иначе машина «уезжает» в конец схемы.
  const byIndex = new Map<number, Vehicle[]>();
  const total = stops.length;
  for (const v of vehicles) {
    const otherWay = v.direction !== direction;
    const raw = Math.min(Math.max(0, v.stopIndex), total);
    const idx = otherWay ? Math.max(0, total - raw) : raw;
    byIndex.set(idx, [...(byIndex.get(idx) ?? []), v]);
  }

  // машины «до первой остановки»
  const head = byIndex.get(0) ?? [];
  if (head.length) {
    root.append(
      h(
        'div',
        { class: 'line__start' },
        ...head.map((v) =>
          vehiclePill(v, !!v.atEndstop, () => onVehicle(v), v.id === selectedVehicleId, v.direction !== direction && !v.atEndstop),
        ),
      ),
    );
  }

  const rows = stops.map((stop, i) => {
    const row = h('div', { class: 'line__stop-row' });
    row.append(
      h(
        'button',
        { class: 'line__stop', type: 'button', onClick: () => onStop(stop) },
        h('span', { class: 'line__dot' }),
        h('span', { class: 'line__stop-name' }, stop.name),
        stop.eta?.minutes !== undefined
          ? h('span', { class: 'line__eta' }, formatEta(stop.eta.minutes))
          : null,
      ),
    );
    const here = byIndex.get(i + 1) ?? [];
    if (here.length) {
      row.append(
        h(
          'div',
          { class: 'line__vehicles' },
          ...here.map((v) =>
            vehiclePill(v, !!v.atEndstop, () => onVehicle(v), v.id === selectedVehicleId, v.direction !== direction && !v.atEndstop),
          ),
        ),
      );
    }
    return row;
  });
  root.append(h('div', { class: 'line__stops' }, ...rows));
  return root;
}

function vehiclePill(
  v: Vehicle,
  atEndstop: boolean,
  onClick: () => void,
  selected: boolean,
  otherWay = false,
): HTMLElement {
  // На экране маршрута номер маршрута в каждой плашке лишний — оставляем бортовой
  const label = v.label ? `№${v.label}` : v.routeNumber;
  return h(
    'button',
    {
      class: `veh${selected ? ' veh--active' : ''}${atEndstop ? ' veh--end' : ''}${otherWay ? ' veh--other' : ''}`,
      type: 'button',
      style: { '--kind': KIND_COLOR[v.kind] } as unknown as Record<string, string>,
      onClick,
      title: v.note ?? undefined,
    },
    h('span', { class: 'veh__icon' }, atEndstop ? '🏁' : otherWay ? '↩' : '🚌'),
    h('span', { class: 'veh__num' }, label),
    v.meters !== undefined ? h('span', { class: 'veh__dist' }, `${v.meters} м`) : null,
    atEndstop ? h('span', { class: 'veh__dist' }, 'конечная') : null,
    otherWay ? h('span', { class: 'veh__dist' }, 'обратно') : null,
    v.model ? h('span', { class: 'veh__model' }, v.model) : null,
  );
}

export function vehicleCard(v: Vehicle, stopName: string | undefined, onClickStop: () => void): HTMLElement {
  return h(
    'div',
    { class: 'veh-card' },
    h(
      'div',
      { class: 'veh-card__head' },
      h('span', { class: 'route-tile__num', style: { color: KIND_COLOR[v.kind], minWidth: '40px' } }, v.routeNumber),
      h(
        'div',
        { class: 'row__grow' },
        h('div', { class: 'row__title' }, [v.label ? `№ ${v.label}` : 'Машина', v.model].filter(Boolean).join(' · ')),
        h('div', { class: 'row__sub' }, KIND_LABEL[v.kind] + (v.direction ? ` · направление ${v.direction === 'A' ? 'туда' : 'обратно'}` : '')),
      ),
    ),
    h(
      'button',
      { class: 'veh-card__where', type: 'button', onClick: onClickStop },
      v.atEndstop ? '🏁 На конечной' : `➜ Подъезжает к «${stopName ?? '—'}»`,
      v.meters !== undefined ? h('span', { class: 'veh-card__dist' }, `менее ${v.meters} м`) : null,
    ),
    v.note ? h('div', { class: 'settings-note', style: { marginTop: '6px' } }, v.note) : null,
    v.upcoming?.length
      ? h(
          'div',
          { class: 'veh-card__next' },
          h('div', { class: 'section-title', style: { padding: '10px 0 2px' } }, 'Дальше'),
          ...v.upcoming.map((a) =>
            h(
              'div',
              { class: 'eta-line' },
              h('div', { class: 'eta-line__stop' }, a.stop),
              h('div', { class: 'eta-line__time' }, a.minutes !== undefined ? formatEta(a.minutes) : a.time ?? ''),
            ),
          ),
        )
      : null,
  );
}

export function stopBoardView(board: StopBoard, onRoute?: (routeId: string) => void, hint?: string): HTMLElement {
  if (!board.entries.length) {
    return emptyState('🕓', 'Пока нет прогнозов', hint ?? 'Прогнозы появляются с первыми машинами — обычно к 5–6 утра');
  }
  return h(
    'div',
    { class: 'list' },
    ...board.entries.map((e) =>
      h(
        'button',
        {
          class: 'eta-line eta-line--btn',
          type: 'button',
          onClick: () => onRoute?.(e.routeId),
        },
        h('div', { class: 'eta-line__num', style: { color: KIND_COLOR[e.kind] } }, e.routeNumber),
        h(
          'div',
          { class: 'eta-line__stop' },
          // Раньше здесь была одна подпись «→ ЛДК»: это конечная, и по ней
          // нельзя понять, на какую сторону улицы идти. Теперь пишем словами,
          // куда едет машина, и добавляем следующую остановку.
          e.direction
            ? h('div', { class: 'eta-line__toward' }, `в сторону ${e.direction}`)
            : h('div', { class: 'eta-line__toward' }, KIND_LABEL[e.kind]),
          e.nextStop
            ? h('div', { class: 'eta-line__next' }, `следующая — ${e.nextStop}`)
            : null,
        ),
        h('div', { class: 'eta-line__time' }, e.timetable ? 'по расписанию' : e.minutes <= 0 ? 'сейчас' : formatEta(e.minutes)),
      ),
    ),
  );
}

/**
 * Переключатель стороны остановки.
 *
 * Одна и та же остановка стоит на двух сторонах улицы, и табло раньше мешало
 * их в один список: человек видел и те машины, что подойдут к нему, и те, что
 * уедут с противоположной стороны. Здесь выбирается сторона — тем же
 * элементом, что направления на экране маршрута.
 */
export function stopSideSwitch(
  sides: { regnum: number; label: string; count: number }[],
  active: number | null,
  onPick: (regnum: number) => void,
): HTMLElement {
  return h(
    'div',
    { class: 'board-side' },
    h(
      'div',
      { class: 'line__dir-head' },
      h('span', { class: 'line__dir-title' }, 'Сторона остановки'),
      h('span', { class: 'line__dir-hint' }, 'выберите, где вы стоите'),
    ),
    h(
      'div',
      { class: 'line__directions', role: 'tablist' },
      ...sides.map((side) => {
        const isActive = active === side.regnum;
        return h(
          'button',
          {
            class: `line__dir${isActive ? ' line__dir--active' : ''}`,
            type: 'button',
            role: 'tab',
            'aria-selected': isActive ? 'true' : 'false',
            title: side.label,
            onClick: () => onPick(side.regnum),
          },
          h(
            'span',
            { class: 'line__dir-side' },
            `→ ${side.count} ${plural(side.count, 'прибытие', 'прибытия', 'прибытий')}`,
          ),
          h('span', { class: 'line__dir-name' }, side.label || 'название неизвестно'),
        );
      }),
    ),
  );
}

export function stopRow(stop: Stop, onClick: () => void, extra?: { starred?: boolean; onStar?: () => void; value?: string }): HTMLElement {
  // Подпись с номерами маршрутов рисуем всегда, даже пустую: иначе строки с
  // номерами становились выше строк без них, и названия остановок «плясали»
  // по вертикали относительно соседей.
  return h(
    'button',
    { class: 'row row--stop', type: 'button', onClick },
    h(
      'div',
      { class: 'row__grow' },
      h('div', { class: 'row__title row__title--clamp' }, stop.name),
      h('div', { class: 'row__sub' }, stop.routes?.length ? stop.routes.slice(0, 8).map(prettyRouteId).join(' · ') : ''),
    ),
    h('div', { class: 'row__value row__value--tight' }, extra?.value ?? 'табло →'),
    extra?.onStar
      ? h(
          'span',
          {
            class: `row__star${extra.starred ? ' row__star--on' : ''}`,
            role: 'button',
            tabindex: '0',
            title: extra.starred ? 'Убрать из избранных остановок' : 'В избранные остановки',
            'aria-label': extra.starred ? 'Убрать из избранных остановок' : 'В избранные остановки',
            onClick: (e: Event) => {
              e.stopPropagation();
              extra.onStar?.();
            },
          },
          extra.starred ? '★' : '☆',
        )
      : null,
  );
}

export function prettyRouteId(id: string): string {
  const [kind, number] = id.split(':');
  return `${number}${kind === 'bus' ? '' : ''}`;
}

export function badge(text: string, kind: 'live' | 'demo' | 'error' | 'muted' = 'muted'): HTMLElement {
  const cls = kind === 'muted' ? 'badge' : `badge badge--${kind}`;
  return h('span', { class: cls }, text);
}

export function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

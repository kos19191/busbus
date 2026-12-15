/** Общие модели данных BusBus. Город один — Красноярск. Ничего платформенного. */

export type CityId = 'krsk';

export type TransportKind = 'bus' | 'trolley' | 'tram' | 'electro';

export const TRANSPORT_KINDS: TransportKind[] = ['tram', 'trolley', 'bus', 'electro'];

export const KIND_LABEL: Record<TransportKind, string> = {
  bus: 'Автобус',
  trolley: 'Троллейбус',
  tram: 'Трамвай',
  electro: 'Электробус',
};

export const KIND_LABEL_PLURAL: Record<TransportKind, string> = {
  bus: 'Автобусы',
  trolley: 'Троллейбусы',
  tram: 'Трамваи',
  electro: 'Электробусы',
};

export const KIND_COLOR: Record<TransportKind, string> = {
  bus: '#ff7a1a',
  trolley: '#3b82f6',
  tram: '#e11d48',
  electro: '#059669',
};

export const KIND_EMOJI: Record<TransportKind, string> = {
  bus: '🚌',
  trolley: '🚎',
  tram: '🚋',
  electro: '⚡',
};

export interface CityConfig {
  id: CityId;
  title: string;
  /** Часовой сдвиг в минутах (для времени источника) */
  utcOffsetMinutes: number;
  /** Краткое описание источника данных */
  sourceNote: string;
  /** Ссылка на официальный сайт */
  sourceUrl: string;
}

export const CITY: CityConfig = {
  id: 'krsk',
  title: 'Красноярск',
  utcOffsetMinutes: 420,
  sourceNote: 'Красноярскгортранс · mu-kgt.ru',
  sourceUrl: 'https://mu-kgt.ru/informing/wap/marsh/',
};

export type DataMode = 'live' | 'demo';

export interface Route {
  /** Стабильный ключ, например `bus:85` */
  id: string;
  city: CityId;
  kind: TransportKind;
  /** Номер маршрута для показа: «85», «4т», «6тр» */
  number: string;
  /** Идентификатор маршрута в источнике (для запросов) */
  sourceId: string;
  /** Начальная остановка (направление A) */
  from?: string;
  /** Конечная остановка (направление A) */
  to?: string;
  /** Количество остановок в направлении A, если известно из каталога */
  stopsCount?: number;
}

/** Остановка в упорядоченном списке маршрута. */
export interface RouteStop {
  name: string;
  /** Регистрационный номер остановки в источнике */
  regnum?: number;
  /** Прогноз прибытия (приходит только с живым ответом) */
  eta?: Arrival;
}

/**
 * Машина на линии. Координат источник не отдаёт: известна только позиция
 * в очереди остановок. `stopIndex` — номер остановки, к которой машина
 * подъезжает (0 — ещё до первой/на первой), `meters` — «менее N метров».
 */
export interface Vehicle {
  id: string;
  routeId: string;
  routeNumber: string;
  kind: TransportKind;
  /** Направление в источнике: «A» или «B» */
  direction: string;
  /** Индекс остановки, к которой едет машина */
  stopIndex: number;
  /** Расстояние до этой остановки, если источник его сообщил */
  meters?: number;
  /** Готовый текст источника: «менее 370 метров до …» */
  note?: string;
  /** Бортовой номер */
  label?: string;
  /** Модель машины */
  model?: string;
  /** Машина стоит на конечной */
  atEndstop?: boolean;
  /** Ближайшие остановки с прогнозом */
  upcoming?: Arrival[];
}

export interface Arrival {
  stop: string;
  /** Минуты до прибытия */
  minutes?: number;
  /** Время «чч:мм» из источника */
  time?: string;
  /** Расстояние до остановки, метры */
  meters?: number;
}

export interface Stop {
  id: string;
  name: string;
  /** Маршруты, которые проходят через остановку (ключи `bus:85`) */
  routes?: string[];
  /** Регистрационные номера остановки в источнике (у разных маршрутов бывают разные) */
  regnums?: number[];
}

export interface StopBoardEntry {
  routeId: string;
  routeNumber: string;
  kind: TransportKind;
  minutes: number;
  /** Время «чч:мм» */
  time?: string;
  /** Конечная остановка направления — куда в итоге едет машина */
  direction?: string;
  /** Направление в источнике: A или B */
  dir?: 'A' | 'B';
  /**
   * Сторона остановки — номер точки в реестре портала (`st_regnum`).
   *
   * Одна и та же остановка на разных сторонах улицы имеет разные номера,
   * причём одинаковые у всех маршрутов этой стороны. По нему табло
   * показывает только ту сторону, где стоит человек.
   */
  side?: number;
  /**
   * Следующая остановка после этой в данном направлении.
   *
   * Без неё табло непонятно: подпись «→ ЛДК» — это конечная, а не сторона
   * улицы. «Следующая: ул. Мира» сразу показывает, куда пойдёт машина.
   */
  nextStop?: string;
  /** Время в пути до следующей остановки, если источник даёт */
  nextMinutes?: number;
  /** Точного прогноза нет — маршрут известен, время по расписанию */
  timetable?: boolean;
}

export interface StopBoard {
  stopId: string;
  stopName: string;
  entries: StopBoardEntry[];
  fetchedAt: number;
}

/** Срез живых данных города (публикуется CI и читается вебом). */
export interface CitySnapshot {
  city: CityId;
  mode: DataMode;
  fetchedAt: number;
  routes: Route[];
  vehicles: Vehicle[];
  /** Источник сообщил, но машин нет (например, ночь) */
  empty?: boolean;
  message?: string;
}

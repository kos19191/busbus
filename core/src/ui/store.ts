import type { DataMode, Route, TransportKind } from '../transport/types';
import { safeLocalGet, safeLocalSet } from './dom';

/**
 * Тема оформления: три тёмных варианта, две нейтрально-светлые и пять
 * пастельных («нежных») — лавандовая, мятная, персиковая, небесная и пудровая.
 */
export type ThemeId =
  | 'dark'
  | 'amoled'
  | 'blue'
  | 'light'
  | 'sand'
  | 'lavender'
  | 'mint'
  | 'peach'
  | 'sky'
  | 'blush'
  | 'auto';
export const THEMES: ThemeId[] = [
  'dark',
  'amoled',
  'blue',
  'light',
  'sand',
  'lavender',
  'mint',
  'peach',
  'sky',
  'blush',
  'auto',
];

/** Радиусы поиска остановок рядом: ближе 200 м — «за углом», 1000 м — «дойти можно». */
export const NEAR_RADII = [200, 500, 1000];

/** Размер плиток маршрутов: 1 — как задумано, 1.4 — крупные, 0.8 — мелкие. */
export const TILE_SCALE_MIN = 0.8;
export const TILE_SCALE_MAX = 1.4;

/** Размеры текста интерфейса: обычный, крупнее и совсем крупный. */
export const APP_FONTS = [90, 100, 115, 130];

export function normalizeAppFont(value: unknown, fallback = 100): number {
  const n = Math.round(Number(value));
  return APP_FONTS.includes(n) ? n : fallback;
}

export function normalizeTileScale(value: unknown, fallback = 1): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(TILE_SCALE_MAX, Math.max(TILE_SCALE_MIN, Math.round(n * 100) / 100));
}

export interface Settings {
  mode: DataMode;
  theme: ThemeId;
  /** Масштаб плиток маршрутов: 0.8…1.4 */
  tileScale: number;
  /** Размер текста интерфейса, проценты: 90 / 100 / 115 / 130 */
  appFont: number;
  /** Радиус поиска ближайших остановок, метры: 200 / 500 / 1000 */
  nearRadiusM: number;
  proxyEnabled: boolean;
  proxyTemplate: string;
  favorites: string[];
  recent: string[];
  /** Любимые остановки (названия) — для поиска «откуда/куда» и виджета */
  starredStops: string[];
  showDemoNotice: boolean;
  /**
   * Показывать на схеме машины, идущие в обратную сторону.
   * Выключено — на экране только машины выбранного направления.
   */
  showReturn: boolean;
  /**
   * Как часто обновлять машины на экране маршрута, секунды.
   * 0 — не обновлять автоматически (только кнопкой).
   */
  refreshSec: number;
}

const KEY = 'busbus.settings.v2';

/** Значения по умолчанию: демо — бодрое, живой источник — щадящее к порталу. */
export const REFRESH_DEMO_SEC = 5;
export const REFRESH_LIVE_SEC = 15;
/** Границы ручного ввода: чаще секунды смысла нет, реже 10 минут — уже «вручную». */
export const REFRESH_MIN_SEC = 1;
export const REFRESH_MAX_SEC = 600;

/** Привести введённое значение к допустимому. */
export function normalizeRefreshSec(value: unknown, fallback: number): number {
  // Пустая строка — это «поле очистили», а не «ноль секунд»: Number('') === 0,
  // и без этой проверки автообновление молча выключалось.
  if (value === '' || value === null || value === undefined) return fallback;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  if (n === 0) return 0; // 0 — автообновление выключено
  return Math.min(REFRESH_MAX_SEC, Math.max(REFRESH_MIN_SEC, n));
}

/** Интервал по умолчанию для режима. */
export function defaultRefreshSec(mode: DataMode): number {
  return mode === 'demo' ? REFRESH_DEMO_SEC : REFRESH_LIVE_SEC;
}

/**
 * По умолчанию — живой режим: приложение показывает настоящие машины портала.
 * Демо (симуляция без сети) включается в «Настройках» и запоминается.
 * Интервал по умолчанию берётся из режима: у источника он щадящий.
 */
const DEFAULTS: Settings = {
  mode: 'live',
  // По просьбе пользователя новая установка открывается в тёплой светлой теме
  theme: 'sand',
  // По просьбе пользователя плитки по умолчанию мельче — 80 %
  tileScale: 0.8,
  appFont: 100,
  nearRadiusM: 500,
  proxyEnabled: false,
  proxyTemplate: 'https://api.allorigins.win/raw?url={url}',
  favorites: [],
  recent: [],
  starredStops: [],
  showDemoNotice: true,
  // Обратные автобусы по умолчанию не показываем: на экране маршрута нужны
  // только машины выбранного направления, остальное — шум.
  showReturn: false,
  refreshSec: REFRESH_LIVE_SEC,
};

/**
 * 85-й автобус когда-то был вшит в избранное как «демо-закладка». У тех, кто
 * уже открывал приложение, он остался в localStorage, хотя пользователь его
 * не добавлял. Убираем этот один id один раз, личные закладки не трогаем.
 */
const LEGACY_FAVORITE = 'bus:85';

/** Флаг «уже чистили избранное» переезжает вместе с настройками. */
const CLEANED_FLAG = 'favoritesCleaned';

/**
 * Демо было режимом по умолчанию, и при первом запуске оно записывалось в
 * localStorage вместе с остальными настройками. У тех, кто режим не трогал,
 * там так и осталось «demo» — смены умолчания они бы не увидели вовсе.
 * Один раз переводим такие сохранения на живой режим. Кто выбрал демо после
 * этого — его выбор, флаг больше не даст себя перебить.
 */

type Listener = (s: Settings) => void;

/** Сколько недавних маршрутов показывать. */
export const RECENT_LIMIT = 4;

export class Store {
  private state: Settings;
  private listeners = new Set<Listener>();

  constructor() {
    this.state = { ...DEFAULTS, ...this.read() };
    if (!this.state.proxyTemplate) this.state.proxyTemplate = DEFAULTS.proxyTemplate;
    this.state.refreshSec = normalizeRefreshSec(this.state.refreshSec, defaultRefreshSec(this.state.mode));
    if (typeof this.state.showReturn !== 'boolean') this.state.showReturn = DEFAULTS.showReturn;
    if (!THEMES.includes(this.state.theme)) this.state.theme = DEFAULTS.theme;
    this.state.tileScale = normalizeTileScale(this.state.tileScale, DEFAULTS.tileScale);
    this.state.appFont = normalizeAppFont(this.state.appFont, DEFAULTS.appFont);
    this.state.nearRadiusM = NEAR_RADII.includes(this.state.nearRadiusM) ? this.state.nearRadiusM : DEFAULTS.nearRadiusM;
    // Недавних маршрутов держим ровно четыре последних: раньше их копилось
    // восемь, и блок «Недавние» занимал пол-экрана, дублируя «Все маршруты».
    this.state.recent = this.normalizeRecent(this.state.recent);
    if (!Array.isArray(this.state.starredStops)) this.state.starredStops = [];
    this.state.starredStops = this.state.starredStops.filter((s) => typeof s === 'string' && s.trim()).slice(0, 12);
    this.migrate();
  }

  /**
   * Одноразовая чистка избранного.
   *
   * Флаг ставим только вместе с реальной чисткой новых установок (или когда
   * чистка уже сделана). Иначе получалось так: свежая установка помечала
   * «миграция пройдена», а у человека с уже сохранёнными настройками
   * 85-й так и оставался в избранном.
   */
  private migrate(): void {
    const saved = this.read() as Partial<Settings> & {
      favoritesCleaned?: boolean;
      modeDefaultedLive?: boolean;
      modeChosen?: boolean;
      defaultsFixed?: boolean;
    };
    // Новые умолчания (без обратных автобусов, плитки 80 %) должны доехать и до
    // тех, кто уже открывал приложение: иначе в localStorage навсегда остаётся
    // старое «true/1». Меняем только нетронутые значения — свои не отбираем.
    if (!saved.defaultsFixed) {
      const untouchedReturn = this.state.showReturn === true;
      const untouchedScale = this.state.tileScale === 1;
      if (untouchedReturn || untouchedScale) {
        this.state = {
          ...this.state,
          showReturn: untouchedReturn ? false : this.state.showReturn,
          tileScale: untouchedScale ? DEFAULTS.tileScale : this.state.tileScale,
        };
        this.listeners.forEach((l) => l(this.state));
      }
      this.persist({ defaultsFixed: true });
    }
    if (!saved.modeDefaultedLive && !saved.modeChosen) {
      // Демо в сохранении без следа выбора — это старое умолчание: раньше оно
      // проставлялось при первом запуске каждому. Кто переключал режим сам,
      // помечен modeChosen и остаётся как есть. Интервал трогаем только если
      // он тоже нетронутый (5 с — демо-умолчание); свой не отбираем.
      if (this.state.mode === 'demo') {
        const untouchedInterval = this.state.refreshSec === REFRESH_DEMO_SEC;
        this.state = { ...this.state, mode: 'live' };
        if (untouchedInterval) this.state.refreshSec = REFRESH_LIVE_SEC;
        this.listeners.forEach((l) => l(this.state));
      }
      this.persist({ modeDefaultedLive: true });
    }
    if (saved.favoritesCleaned) return;
    const favorites = this.state.favorites.filter((id) => id !== LEGACY_FAVORITE);
    const cleaned = favorites.length !== this.state.favorites.length;
    this.state = { ...this.state, favorites };
    this.persist({ favoritesCleaned: true });
    if (cleaned) this.listeners.forEach((l) => l(this.state));
  }

  private read(): Partial<Settings> {
    try {
      const raw = safeLocalGet(KEY);
      return raw ? (JSON.parse(raw) as Partial<Settings>) : {};
    } catch {
      return {};
    }
  }

  get(): Settings {
    return this.state;
  }

  set(patch: Partial<Settings>): void {
    this.state = { ...this.state, ...patch };
    // Явный выбор режима запоминаем: иначе миграция «демо было умолчанием»
    // перебьёт его при следующем запуске.
    this.persist('mode' in patch ? { modeChosen: true } : {});
    this.listeners.forEach((l) => l(this.state));
  }

  /** Запись настроек в localStorage вместе со служебными флагами. */
  private persist(extra: Record<string, unknown> = {}): void {
    const saved = this.read() as Record<string, unknown>;
    safeLocalSet(KEY, JSON.stringify({ ...saved, ...this.state, ...extra }));
  }

  toggleFavorite(routeKey: string): void {
    const favs = new Set(this.state.favorites);
    if (favs.has(routeKey)) favs.delete(routeKey);
    else favs.add(routeKey);
    this.set({ favorites: [...favs] });
  }

  private normalizeRecent(list: unknown): string[] {
    if (!Array.isArray(list)) return [];
    const out: string[] = [];
    for (const id of list) {
      if (typeof id === 'string' && id && !out.includes(id)) out.push(id);
      if (out.length >= RECENT_LIMIT) break;
    }
    return out;
  }

  /** Открытый маршрут попадает в «Недавние»; храним только 4 последних. */
  pushRecent(routeKey: string): void {
    this.set({ recent: this.normalizeRecent([routeKey, ...this.state.recent]) });
  }

  /** Любимая остановка: звёздочка в поиске «откуда/куда» и в виджете. */
  toggleStarredStop(name: string): void {
    const key = name.trim();
    if (!key) return;
    const list = this.state.starredStops.includes(key)
      ? this.state.starredStops.filter((s) => s !== key)
      : [key, ...this.state.starredStops].slice(0, 12);
    this.set({ starredStops: list });
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export interface SelectionState {
  route: Route | null;
  kindFilter: TransportKind | 'all';
  query: string;
  status: 'idle' | 'loading' | 'ok' | 'error' | 'empty';
  error?: string;
  lastUpdate?: number;
}

export const emptySelection: SelectionState = {
  route: null,
  // Вкладка «Маршруты» открывается на автобусах: их в городе больше всего,
  // а «Все» стоит в конце ряда чипов.
  kindFilter: 'bus',
  query: '',
  status: 'idle',
};

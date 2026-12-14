import type { DataMode, Route, TransportKind } from '../transport/types';
import { safeLocalGet, safeLocalSet } from './dom';

export interface Settings {
  mode: DataMode;
  theme: 'dark' | 'light' | 'auto';
  proxyEnabled: boolean;
  proxyTemplate: string;
  favorites: string[];
  recent: string[];
  showDemoNotice: boolean;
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
 * Демо-режим — стартовый: приложение сразу показывает маршруты, машины и
 * прогнозы, не дожидаясь сети. Живой режим включается в «Настройках» и
 * запоминается — дальше пользователь возвращается уже в него.
 */
const DEFAULTS: Settings = {
  mode: 'demo',
  theme: 'dark',
  proxyEnabled: false,
  proxyTemplate: 'https://api.allorigins.win/raw?url={url}',
  favorites: [],
  recent: [],
  showDemoNotice: true,
  refreshSec: REFRESH_DEMO_SEC,
};

/**
 * 85-й автобус когда-то был вшит в избранное как «демо-закладка». У тех, кто
 * уже открывал приложение, он остался в localStorage, хотя пользователь его
 * не добавлял. Убираем этот один id один раз, личные закладки не трогаем.
 */
const LEGACY_FAVORITE = 'bus:85';

/** Флаг «уже чистили избранное» переезжает вместе с настройками. */
const CLEANED_FLAG = 'favoritesCleaned';

type Listener = (s: Settings) => void;

export class Store {
  private state: Settings;
  private listeners = new Set<Listener>();

  constructor() {
    this.state = { ...DEFAULTS, ...this.read() };
    if (!this.state.proxyTemplate) this.state.proxyTemplate = DEFAULTS.proxyTemplate;
    this.state.refreshSec = normalizeRefreshSec(this.state.refreshSec, defaultRefreshSec(this.state.mode));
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
    const saved = this.read() as Partial<Settings> & { favoritesCleaned?: boolean };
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
    this.persist();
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

  pushRecent(routeKey: string): void {
    const list = [routeKey, ...this.state.recent.filter((r) => r !== routeKey)].slice(0, 8);
    this.set({ recent: list });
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
  kindFilter: 'all',
  query: '',
  status: 'idle',
};

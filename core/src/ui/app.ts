import type { TransitProvider } from '../transport/provider';
import { createProvider, resetDemo, resumeDemo } from '../transport';
import { setProxy } from '../transport/http';
import type { DataMode, Route, RouteStop, Stop, StopBoard, TransportKind, Vehicle } from '../transport/types';
import { CITY, KIND_COLOR, KIND_LABEL } from '../transport/types';
import { krkCatalogEntry, krkQueryOf, krkRoutesAtStop, krkStaticStops, krkStopSides } from '../transport/krsk';
import { Store, APP_FONTS, NEAR_RADII, THEMES, defaultRefreshSec, normalizeRefreshSec, normalizeTileScale, TILE_SCALE_MIN, TILE_SCALE_MAX, type SelectionState } from './store';
import { fetchLatestRelease, isNewer, type ReleaseInfo } from '../update';
import { formatDistance, hasGeoData, nearestStops, walkMinutes, type NearStop } from '../geo';
import { groupPlans, planRoute, planStops, planSummary, type PlanOption } from '../plan';
import { cachedWeather, fetchWeather, weatherLabel, weatherText, type WeatherNow } from '../weather';
import { androidBridge, httpGet, isNativeHttp } from '../transport/http';
import { snapshotUrl } from '../transport/snapshot';
import {
  journalClear,
  journalCounts,
  journalList,
  journalLog,
  journalOnChange,
  journalText,
  journalTime,
} from '../journal';
import { h, clear } from './dom';
import { alertDialog } from './dialogs';
import {
  badge,
  emptyState,
  kindChips,
  lineView,
  noteCard,
  plural,
  prettyRouteId,
  routeTile,
  stopBoardView,
  stopRow,
  stopSideSwitch,
  vehicleCard,
} from './components';

/** Сайт портала: открывается по нажатию на значок города — сразу маршруты. */
export const SITE_URL = 'https://mu-kgt.ru/informing/wap/marsh/';
/** Адрес для проверки связи: лёгкая главная страница, а не список маршрутов. */
const PROBE_URL = 'https://mu-kgt.ru/';

type Tab = 'routes' | 'plan' | 'stops' | 'settings';
type View = 'list' | 'route' | 'vehicle' | 'board' | 'plan' | 'widget';

export interface AppOptions {
  /** Подпись версии в настройках */
  version?: string;
  /** Дополнительные пункты в настройках (например, «Скачать APK») */
  extraSettings?: (app: BusApp) => HTMLElement[];
  /** Платформа: web | android */
  platform?: 'web' | 'android';
}


/* ---------- Оформление виджета ---------- */

type WidgetThemeId = 'auto' | 'sand' | 'light' | 'dark' | 'amoled' | 'blue';

interface WidgetPalette {
  bg: string;
  ink: string;
  muted: string;
  line: string;
  accent: string;
}

interface WidgetLook {
  /** 'auto' — цвета текущей темы приложения. */
  theme: WidgetThemeId;
  /** Прозрачность плашки, проценты (100 — плотная, 40 — стекло). */
  alpha: number;
  /** Свой акцент поверх темы, '' — акцент из темы. */
  accent: string;
  /** Размер текста виджета, проценты: 85 — мелкий, 100 — обычный, 120 — крупный. */
  font: number;
}

/** Палитры совпадают с темами приложения (core/src/ui/theme.css). */
const WIDGET_THEMES: { id: WidgetThemeId; label: string; palette: WidgetPalette }[] = [
  {
    id: 'auto',
    label: 'как в приложении',
    palette: { bg: '#FFF6E9', ink: '#241D14', muted: '#8A7D6A', line: '#E6D9C4', accent: '#0F9D6F' },
  },
  {
    id: 'sand',
    label: 'песочная',
    palette: { bg: '#FFF6E9', ink: '#241D14', muted: '#8A7D6A', line: '#E6D9C4', accent: '#0F9D6F' },
  },
  {
    id: 'light',
    label: 'светлая',
    palette: { bg: '#F4F6F9', ink: '#12181F', muted: '#6B7787', line: '#DCE2EA', accent: '#0E9F6E' },
  },
  {
    id: 'dark',
    label: 'тёмная',
    palette: { bg: '#161C26', ink: '#EEF2F7', muted: '#93A0B4', line: '#2A3444', accent: '#34D399' },
  },
  {
    id: 'amoled',
    label: 'чёрная',
    palette: { bg: '#000000', ink: '#F3F6FA', muted: '#8C97A6', line: '#1D242E', accent: '#2DD4BF' },
  },
  {
    id: 'blue',
    label: 'синяя ночь',
    palette: { bg: '#0F1A2C', ink: '#E8F0FB', muted: '#8BA0BF', line: '#22304A', accent: '#60A5FA' },
  },
];

/** Готовые акценты: зелёный, синий, оранжевый, красный, фиолетовый, бирюза. */
const WIDGET_ACCENTS: { color: string; label: string }[] = [
  { color: '', label: 'как в теме' },
  { color: '#0F9D6F', label: 'зелёный' },
  { color: '#3B82F6', label: 'синий' },
  { color: '#F97316', label: 'оранжевый' },
  { color: '#E11D48', label: 'красный' },
  { color: '#8B5CF6', label: 'фиолетовый' },
  { color: '#2DD4BF', label: 'бирюза' },
];

/** Ступени прозрачности: от плотной плашки до почти стекла. */
const WIDGET_ALPHAS = [100, 90, 80, 70, 60, 50, 40];

const WIDGET_LOOK_KEY = 'busbus.widget.look';

/** Размеры шрифта виджета — отдельно от размера текста приложения. */
const WIDGET_FONTS: { value: number; label: string }[] = [
  { value: 85, label: 'мелкий' },
  { value: 100, label: 'обычный' },
  { value: 120, label: 'крупный' },
];

/** Направления по маршрутам: выбор запоминается до следующей смены. */
const DIRECTIONS_KEY = 'busbus.directions';

function loadDirections(): Record<string, 'A' | 'B'> {
  try {
    const raw = localStorage.getItem(DIRECTIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, 'A' | 'B'> = {};
    for (const [id, dir] of Object.entries(parsed)) {
      if (dir === 'A' || dir === 'B') out[id] = dir;
    }
    return out;
  } catch {
    return {};
  }
}

function saveDirections(directions: Record<string, 'A' | 'B'>): void {
  try {
    localStorage.setItem(DIRECTIONS_KEY, JSON.stringify(directions));
  } catch {
    /* приватный режим — не критично */
  }
}

function defaultWidgetLook(): WidgetLook {
  return { theme: 'auto', alpha: 100, accent: '', font: 100 };
}

function loadWidgetLook(): WidgetLook {
  try {
    const raw = localStorage.getItem(WIDGET_LOOK_KEY);
    if (!raw) return defaultWidgetLook();
    const parsed = JSON.parse(raw) as Partial<WidgetLook>;
    const look = defaultWidgetLook();
    if (parsed.theme && WIDGET_THEMES.some((t) => t.id === parsed.theme)) look.theme = parsed.theme;
    if (typeof parsed.alpha === 'number' && WIDGET_ALPHAS.includes(parsed.alpha)) look.alpha = parsed.alpha;
    if (typeof parsed.accent === 'string' && WIDGET_ACCENTS.some((a) => a.color === parsed.accent)) look.accent = parsed.accent;
    if (typeof parsed.font === 'number' && WIDGET_FONTS.some((f) => f.value === parsed.font)) look.font = parsed.font;
    return look;
  } catch {
    return defaultWidgetLook();
  }
}

/** Палитра для темы: 'auto' берёт цвета приложения, с учётом тёмной системы. */
/**
 * Плашка под пастельные темы приложения: в списке тем виджета их нет (там
 * шесть базовых), но в режиме «как в приложении» плашка должна совпадать с
 * экраном — иначе на лавандовом фоне висит песочный виджет.
 */
const PASTEL_WIDGET_PALETTES: Record<string, WidgetPalette> = {
  lavender: { bg: '#F7F3FF', ink: '#282141', muted: '#7A7091', line: '#E4DBF7', accent: '#6D5BE0' },
  mint: { bg: '#F1FAF6', ink: '#16352A', muted: '#6E8B7E', line: '#D5EBE1', accent: '#0F8A6B' },
  peach: { bg: '#FFF6EF', ink: '#3A2318', muted: '#8E7565', line: '#F1DFD2', accent: '#C85A2C' },
  sky: { bg: '#F2F7FD', ink: '#17293D', muted: '#6E8399', line: '#DBE6F2', accent: '#2F71B4' },
  blush: { bg: '#FFF5F8', ink: '#3A1F2C', muted: '#90707F', line: '#F2DCE4', accent: '#BD4A72' },
};

function resolvePalette(theme: WidgetThemeId, appTheme: string): WidgetPalette {
  const id = theme === 'auto' ? appTheme : theme;
  const found = WIDGET_THEMES.find((t) => t.id === id);
  if (found) return found.palette;
  const pastel = PASTEL_WIDGET_PALETTES[id];
  if (pastel) return pastel;
  return WIDGET_THEMES[1].palette;
}

/** Плашка, которая уже лежит на рабочем столе. */
type WidgetPlaced = {
  id: number;
  size: string;
  stop: string;
  routeNumber: string;
  dirLabel: string;
};

export class BusApp {
  readonly store = new Store();
  private provider!: TransitProvider;
  private routes: Route[] = [];
  // Вкладка «Маршруты» открывается на автобусах: «Все» — в конце ряда чипов.
  private selected: SelectionState = { route: null, kindFilter: 'bus', query: '', status: 'idle' };
  private tab: Tab = 'routes';
  private view: View = 'list';
  private pollTimer: number | null = null;
  private refreshTimer: number | null = null;

  /** Состояние экрана маршрута */
  private direction: 'A' | 'B' = 'A';

  /**
   * Выбранное направление по каждому маршруту.
   *
   * Человек смотрит один и тот же маршрут в одну сторону каждый день: раньше
   * после возврата к маршруту направление сбрасывалось на «туда», и его
   * приходилось переключать заново. Теперь выбор живёт до следующей смены —
   * в том числе после перезапуска приложения.
   */
  private directions: Record<string, 'A' | 'B'> = loadDirections();
  private stops: RouteStop[] = [];
  private stopsLoading = false;
  private vehicles: Vehicle[] = [];
  private vehiclesStatus: 'idle' | 'loading' | 'ok' | 'error' = 'idle';
  private vehiclesError?: string;
  private lastUpdate?: number;
  private staleSince?: number;
  private selectedVehicleId: string | null = null;

  /** Табло остановки */
  private board: StopBoard | null = null;
  private boardLoading = false;

  /** Список остановок города */
  private cityStops: Stop[] = [];
  private stopsLoaded = false;

  /** Погода в Красноярске для плашки города (только по факту загрузки). */
  private weather: WeatherNow | null = cachedWeather();

  /** Поиск «Откуда → Куда»: выбранные остановки и найденные варианты. */
  private planFrom = '';
  private planTo = '';
  private planOptions: PlanOption[] = [];
  private planStatus: 'idle' | 'ready' | 'empty' = 'idle';

  /** Открытый выбор остановки (для «откуда», «куда» и виджета). */
  private picker: { target: 'from' | 'to'; query: string; near: { status: 'idle' | 'locating' | 'ok' | 'error'; names: string[]; error?: string } } | null = null;

  /** Настройка виджета: остановка, сторона, маршрут. */
  private widgetCfg = { stop: '', regnum: null as number | null, routeId: '', direction: 'A' as 'A' | 'B' };
  /** Фильтр списка маршрутов на экране виджета. */
  private widgetKind: TransportKind | 'all' = 'all';
  private widgetQuery = '';
  private widgetStopQuery = '';
  /**
   * Какой раздел настройки виджета раскрыт. Всё остальное свёрнуто в строку-
   * итог: длинные списки маршрутов и остановок не должны занимать экран, когда
   * выбор уже сделан.
   */
  private widgetEdit: 'route' | 'direction' | 'stop' | null = 'route';

  /** Оформление виджета: тема, прозрачность, акцент. */
  private widgetLook: WidgetLook = loadWidgetLook();

  /**
   * Какой из трёх виджетов добавить: компактный (1–2 клетки), обычный (2)
   * или подробный (3). Размер выбирается в приложении, а не угадывается:
   * на столе плашка занимает ровно столько места, сколько нужно.
   */
  private widgetSize: 'compact' | 'normal' | 'full' = (() => {
    try {
      const saved = localStorage.getItem('busbus.widget.size');
      if (saved === 'compact' || saved === 'normal' || saved === 'full') return saved;
    } catch {
      /* приватный режим */
    }
    return 'normal';
  })();

  /**
   * Какую плашку настраиваем: 0 — новую, иначе id виджета на рабочем столе.
   *
   * Плашек может быть несколько, и у каждой своя остановка — так можно
   * следить сразу за двумя.
   */
  private widgetTarget = 0;

  private refs: { root: HTMLElement; topbar: HTMLElement; sheet: HTMLElement; tabbar: HTMLElement } | null = null;
  /** Какой экран сейчас нарисован в листе — чтобы отличить обновление от перехода. */
  private sheetKey?: string;
  private toastEl: HTMLElement | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private opts: AppOptions = {}) {}

  mount(root: HTMLElement): void {
    this.applyTheme();
    // Что было сохранено в виджет в прошлый раз — показываем сразу, не дожидаясь
    // ответа нативной части.
    try {
      const raw = localStorage.getItem('busbus.widget');
      if (raw) {
        const c = JSON.parse(raw) as { routeNumber?: string; stop?: string; dirLabel?: string };
        if (c.routeNumber && c.stop) {
          this.widgetSaved = `${c.routeNumber} · ${c.stop}${c.dirLabel ? ` · к «${c.dirLabel}»` : ''}`;
        }
      }
    } catch {
      /* нет доступа к localStorage — не критично */
    }
    this.registerUpdateBridge();
    this.installHistory();
    root.innerHTML = '';
    const topbar = h('div', { class: 'topbar' });
    const sheet = h('section', { class: 'sheet', 'aria-live': 'polite' });
    const tabbar = h('nav', { class: 'tabbar' });
    const app = h('div', { class: 'app' }, topbar, sheet, tabbar);
    root.append(app);
    this.refs = { root: app, topbar, sheet, tabbar };
    this.rebuildProvider();
    this.renderTopbar();
    this.renderTabbar();
    this.renderSheet();
    void this.loadRoutes();
    void this.loadWeather();
    this.startJournal();
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.stopPolling();
        // Журнал в фоне не проверяет сеть: лишние запросы без пользы.
        this.stopWatchdog();
      } else {
        if (this.view === 'route') this.startPolling();
        this.startWatchdog();
      }
    });
  }

  /**
   * Системная кнопка «Назад» (жест в Android и кнопка браузера) должна
   * возвращать по экранам приложения, а не закрывать его.
   *
   * В WebView Android «назад» сначала идёт в history.back(), а close() вызывается
   * только когда история пуста (см. MainActivity). Поэтому каждый внутренний
   * экран кладём в историю: так жест работает штатно и в браузере, и в APK.
   */
  private installHistory(): void {
    const startState = { busbus: this.screenKey() };
    try {
      history.replaceState(startState, '');
    } catch {
      /* в некоторых WebView history может быть недоступна */
    }
    window.addEventListener('popstate', () => {
      this.backFromHistory();
    });

    // Мостик для Android: нативная кнопка «Назад» спрашивает, есть ли куда
    // вернуться, и только с корневого экрана закрывает приложение.
    const bridge = window as unknown as {
      busbusCanGoBack?: () => boolean;
      busbusGoBack?: () => void;
    };
    bridge.busbusCanGoBack = () => this.canGoBack();
    bridge.busbusGoBack = () => this.goBack();
    // Навигация из нативной части: тап по ненастроенному виджету открывает
    // ровно экран его настройки, а не главный экран приложения.
    (window as unknown as { busbusOpenScreen?: (screen: string) => void }).busbusOpenScreen = (screen: string) => {
      if (screen === 'widget') {
        this.tab = 'settings';
        this.view = 'widget';
        this.widgetPlacedCache = null;
        this.board = null;
        this.picker = null;
        this.renderTabbar();
        this.renderTopbar();
        this.renderSheet();
        this.pushScreen();
      }
    };
  }

  /** Куда вернёт «Назад» из настроек: туда, откуда их открыли. */
  private settingsReturnTab: Tab = 'routes';

  /** Открыть настройки кнопкой ☰ (они больше не отдельная вкладка). */
  private openSettings(): void {
    if (this.tab !== 'settings') this.settingsReturnTab = this.tab;
    this.tab = 'settings';
    this.view = 'list';
    this.board = null;
    this.picker = null;
    this.renderTabbar();
    this.renderTopbar();
    this.renderSheet();
    this.pushScreen();
  }

  /** Есть ли внутренний экран, на который вернёт «Назад». */
  private canGoBack(): boolean {
    if (this.picker) return true;
    if (this.tab === 'stops' && this.board) return true;
    if (this.view === 'plan' || this.view === 'widget') return true;
    if (this.tab === 'routes' && (this.view === 'route' || this.view === 'vehicle')) return true;
    return this.tab !== 'routes';
  }

  /** Ключ текущего экрана — по нему отличаем «свой» переход от внешнего. */
  private screenKey(): string {
    if (this.picker) return `plan:${this.picker.target}`;
    if (this.view === 'plan') return 'plan';
    if (this.view === 'widget') return 'widget';
    if (this.tab === 'settings') return 'settings';
    if (this.tab === 'plan') return 'plan';
    if (this.tab === 'stops') return this.board ? `board:${this.board.stopId}` : 'stops';
    if (this.view === 'vehicle') return `route:${this.selected.route?.id ?? ''}:vehicle`;
    if (this.view === 'route') return `route:${this.selected.route?.id ?? ''}`;
    return 'routes';
  }

  /** Положить новый экран в историю, чтобы «Назад» вернул на предыдущий. */
  private pushScreen(): void {
    try {
      history.pushState({ busbus: this.screenKey() }, '');
    } catch {
      /* не критично */
    }
  }

  /**
   * Кнопка «‹» в шапке. Если мы сами добавляли экран в историю — идём через
   * history.back(), чтобы жест и кнопка не расходились. Иначе откатываемся локально.
   */
  private goBack(): void {
    try {
      const state = history.state as { busbus?: string } | null;
      if (state?.busbus && state.busbus === this.screenKey() && history.length > 1) {
        history.back();
        return;
      }
    } catch {
      /* history недоступна — ниже локальный откат */
    }
    this.backFromHistory();
  }

  /** Вернуться на один экран назад — общая логика для history.back и кнопок ‹. */
  private backFromHistory(): void {
    if (this.picker) {
      this.picker = null;
      this.renderSheet();
      return;
    }
    if (this.view === 'plan' || this.view === 'widget') {
      // «Как доехать» возвращает к списку маршрутов, «Виджет» — в настройки:
      // вкладку не меняем, просто закрываем экран-оверлей.
      this.view = 'list';
      this.renderTopbar();
      this.renderSheet();
      return;
    }
    if (this.tab === 'stops' && this.board) {
      this.board = null;
      this.renderSheet();
      return;
    }
    if (this.tab === 'routes' && this.view === 'vehicle') {
      this.view = 'route';
      this.selectedVehicleId = null;
      this.renderSheet();
      return;
    }
    if (this.tab === 'routes' && this.view === 'route') {
      this.backToRoutes(false);
      return;
    }
    // Из настроек — туда, откуда их открыли; с остальных вкладок — на маршруты.
    if (this.tab === 'settings') {
      this.tab = this.settingsReturnTab === 'settings' ? 'routes' : this.settingsReturnTab;
      this.board = null;
      this.picker = null;
      this.view = 'list';
      this.renderTabbar();
      this.renderTopbar();
      this.renderSheet();
      return;
    }
    if (this.tab !== 'routes') {
      this.tab = 'routes';
      this.board = null;
      this.picker = null;
      this.view = this.selected.route ? 'route' : 'list';
      this.renderTabbar();
      this.renderTopbar();
      this.renderSheet();
    }
  }

  // ---------- провайдер и данные ----------

  private rebuildProvider(): void {
    const s = this.store.get();
    setProxy({ enabled: s.proxyEnabled, template: s.proxyTemplate });
    this.provider = createProvider(s.mode);
  }

  private async loadRoutes(): Promise<void> {
    try {
      this.routes = await this.provider.routes();
    } catch (e) {
      this.routes = [];
      this.toast(`Маршруты: ${(e as Error).message}`);
    }
    this.renderSheet();
  }

  getRoutes(): Route[] {
    return this.routes;
  }

  getSelected(): SelectionState {
    return this.selected;
  }

  /** Запомнить направление маршрута: оно переживает и выход, и перезапуск. */
  private setDirection(routeId: string, dir: 'A' | 'B'): void {
    this.direction = dir;
    if (this.directions[routeId] === dir) return;
    this.directions = { ...this.directions, [routeId]: dir };
    saveDirections(this.directions);
  }

  private savedDirection(routeId: string): 'A' | 'B' {
    return this.directions[routeId] ?? 'A';
  }

  /** Открыть маршрут: список остановок + машины на линии. */
  /** Открытие маршрута: повторный тап по той же карточке ничего не дублирует. */
  private openingRoute: string | null = null;

  async selectRoute(route: Route, direction?: 'A' | 'B'): Promise<void> {
    // Двойной тап по маршруту запускал вторую загрузку поверх первой: два
    // запроса к порталу и два автообновления, экран «зависал».
    const key = `${route.id}:${Date.now() >> 10}`;
    if (this.openingRoute === key) return;
    this.openingRoute = key;
    this.store.pushRecent(route.id);
    this.selected = { ...this.selected, route, status: 'loading', error: undefined };
    this.view = 'route';
    this.tab = 'routes';
    // Направление берём сохранённое для этого маршрута, а не всегда «туда».
    this.setDirection(route.id, direction ?? this.savedDirection(route.id));
    this.stops = [];
    this.vehicles = [];
    this.vehiclesStatus = 'loading';
    this.selectedVehicleId = null;
    this.staleSince = undefined;
    this.lastUpdate = undefined;
    this.renderTabbar();
    this.renderTopbar();
    this.renderSheet();
    this.pushScreen();
    void this.loadStops(route);
    try {
      await this.refresh(true);
    } finally {
      this.openingRoute = null;
    }
    this.startPolling();
  }

  private currentRoute(): Route | null {
    return this.selected.route;
  }

  private async loadStops(route: Route): Promise<void> {
    const direction = this.direction;
    // Список остановок вшит в каталог: показываем его сразу, не дожидаясь
    // портала. Иначе на медленной сети экран маршрута стоял со скелетоном,
    // хотя порядок остановок уже известен.
    const catalog = krkStaticStops(route.id, direction);
    if (catalog.length) this.stops = catalog;
    this.stopsLoading = !catalog.length;
    this.renderSheet();
    try {
      const stops = await this.provider.routeStops(route, direction);
      if (this.direction === direction) this.stops = stops;
    } catch {
      if (this.direction === direction) this.stops = [];
    } finally {
      if (this.direction === direction) this.stopsLoading = false;
    }
    this.renderSheet();
  }

  /** Свежие машины маршрута (опрос раз в 15 секунд на живом источнике). */
  /** Запрос уже в пути — новый тик автообновления ждёт, а не наслаивается. */
  /** Номер текущего запроса: ответ устаревшего запроса не должен перебивать свежий. */
  private refreshSeq = 0;

  /** Отпечаток последних данных: если не изменился, экран не перерисовываем. */
  private lastSignature = '';


  async refresh(force = false): Promise<void> {
    const route = this.currentRoute();
    if (!route) return;
    const seq = ++this.refreshSeq;
    if (force) {
      // Кнопка «Обновить» должна сходить за новыми данными, а не показать кэш
      this.provider.invalidate?.();
      this.vehiclesStatus = 'loading';
      this.renderSheet();
    }
    const fresh = () => seq === this.refreshSeq;
    let rerender = force;
    try {
      // Обе выборки идут из одного ответа портала: провайдер держит его в
      // кэше несколько секунд, так что лишнего запроса вторая не делает.
      const [vehicles, stops] = await Promise.all([
        this.provider.vehicles(route),
        this.provider.routeStops(route, this.direction).catch(() => null),
      ]);
      // Пока грузили, могли открыть другой маршрут или нажать ⟳: ответ
      // устаревшего запроса не подставляем, иначе экран мигал старыми данными.
      if (!fresh()) return;
      // Остановки чужой стороны тоже не подставляем
      if (stops && stops.length && route.id === this.selected.route?.id) this.stops = stops;
      // Если портал вернул то же самое (ночью, без движения), полную
      // перерисовку не делаем: DOM на 500 КБ пересобирается зря, а на телефоне
      // это лишняя работа процессора и лишний нагрев.
      const signature = this.dataSignature(vehicles, stops ?? this.stops);
      const changed = signature !== this.lastSignature;
      this.lastSignature = signature;
      const wasLoading = this.vehiclesStatus !== 'ok' || this.vehiclesError !== undefined;
      const viewBefore = this.view;
      this.vehicles = vehicles;
      this.vehiclesStatus = 'ok';
      this.vehiclesError = undefined;
      this.lastUpdate = Date.now();
      const provider = this.provider as unknown as { snapshotAt?: number };
      this.staleSince = provider.snapshotAt;
      if (this.view === 'vehicle' && this.selectedVehicleId && !vehicles.some((v) => v.id === this.selectedVehicleId)) {
        this.view = 'route';
        this.selectedVehicleId = null;
      }
      if (changed || wasLoading || this.view !== viewBefore) rerender = true;
    } catch (e) {
      if (!fresh()) return;
      this.vehiclesStatus = 'error';
      this.vehiclesError = (e as Error).message;
      journalLog(
        'error',
        'экран',
        `маршрут ${this.selected.route?.number ?? '?'} не загрузился: ${(e as Error).message}`,
        `направление ${this.direction} · режим ${this.store.get().mode}`,
      );
      this.renderSheet();
      return;
    }
    if (rerender) this.renderSheet();
    else this.touchFooter();
  }

  /** Отпечаток данных: меняется только когда на линии что-то реально изменилось. */
  private dataSignature(vehicles: Vehicle[], stops: RouteStop[]): string {
    const v = vehicles.map((x) => `${x.id}:${x.direction}:${x.stopIndex}:${x.meters ?? ''}`).join(',');
    const s = stops.map((x) => `${x.name}:${x.eta?.minutes ?? ''}`).join(',');
    return `${v}|${s}`;
  }

  /** Обновить подпись «Обновлено …», не перерисовывая весь экран. */
  private touchFooter(): void {
    const foot = this.refs?.sheet.querySelector('.sheet__foot');
    if (!foot) return;
    const node = foot.firstChild;
    if (node && node.nodeType === 3) node.textContent = this.footText();
  }

  /** Текст подвала экрана маршрута: откуда данные и когда обновлялись. */
  private footText(): string {
    if ((this.provider as unknown as { snapshots?: boolean }).snapshots) {
      return `Срез данных на ${this.staleSince ? timeText(this.staleSince) : '—'} · обновляется каждые 10 минут`;
    }
    if (this.lastUpdate) {
      return `Обновлено ${timeText(this.lastUpdate)}${this.provider.mode === 'live' ? ' · портал mu-kgt.ru' : ''}`;
    }
    return 'Загружаем данные…';
  }

  /**
   * Автообновление экрана маршрута. Интервал задаёт пользователь в настройках
   * (5 с, 10 с или любое своё значение); 0 — выключено, обновление только
   * кнопкой. Демо-режим тоже обновляется, иначе машины «замирают».
   */
  private startPolling(): void {
    this.stopPolling();
    const sec = this.refreshSeconds();
    if (sec <= 0) return; // автообновление выключено
    this.pollTimer = window.setInterval(() => {
      if (this.view === 'route' || this.view === 'vehicle') void this.refresh();
    }, sec * 1000);
  }

  /**
   * Машины, которые пользователь хочет видеть: при выключенной настройке
   * «обратные автобусы» остаются только машины выбранного направления.
   */
  private visibleVehicles(): Vehicle[] {
    if (this.store.get().showReturn) return this.vehicles;
    return this.vehicles.filter((v) => v.direction === this.direction);
  }

  /** Демо сейчас показывает настоящие данные источника? */
  private demoMirrors(): boolean {
    const provider = this.provider as unknown as { mirroring?: boolean };
    return !!provider.mirroring;
  }

  /**
   * Подпись под баннером демо-режима. Демо повторяет живой источник, пока он
   * отвечает, и переходит на симуляцию без сети — так и пишем, без «магии».
   */
  private demoSourceHint(): string {
    if (this.demoMirrors()) {
      return 'Показаны настоящие данные источника — те же, что в живом режиме. Без сети включается симуляция.';
    }
    return 'Данные источника недоступны, поэтому машины двигаются по симуляции. Живой режим — в «Настройках».';
  }

  /** Текущий интервал автообновления в секундах (0 — выключено). */
  refreshSeconds(): number {
    const s = this.store.get();
    return normalizeRefreshSec(s.refreshSec, defaultRefreshSec(s.mode));
  }

  /** Пользователь поменял интервал — перезапускаем таймер на новом значении. */
  applyRefreshInterval(): void {
    if (this.view === 'route' || this.view === 'vehicle') this.startPolling();
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      // тот же объект, что и при создании: window.setInterval ↔ window.clearInterval
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private backToRoutes(push = true): void {
    this.stopPolling();
    this.selected = { ...this.selected, route: null, status: 'idle' };
    this.view = 'list';
    this.selectedVehicleId = null;
    this.stops = [];
    this.vehicles = [];
    this.renderTopbar();
    this.renderSheet();
    if (push) this.pushScreen();
  }

  // ---------- топбар ----------

  private renderTopbar(): void {
    if (!this.refs) return;
    const s = this.store.get();
    // Шапка маршрута — только для самого маршрута и карточки машины: на
    // экранах «Как доехать» и «Виджет» выбранного маршрута нет.
    const inRoute = (this.view === 'route' || this.view === 'vehicle') && this.tab === 'routes';
    // Поиск ищет только то, что видно на текущей вкладке: на «Маршрутах» —
    // номера, на «Остановках» — названия. Иначе запрос «5» на вкладке остановок
    // давал пустоту, хотя человек искал маршрут.
    const search = h('input', {
      class: 'searchbar__input',
      type: 'search',
      placeholder: this.tab === 'stops' ? 'Название остановки' : 'Номер маршрута',
      value: this.selected.query,
      onInput: (e: Event) => {
        this.selected = { ...this.selected, query: (e.target as HTMLInputElement).value };
        this.renderSheet();
      },
    });
    clear(this.refs.topbar);
    if (inRoute) {
      const route = this.selected.route!;
      this.refs.topbar.append(
        h(
          'div',
          { class: 'searchbar searchbar--route' },
          h(
            'button',
            { class: 'icon-btn', type: 'button', 'aria-label': 'Назад к маршрутам', title: 'Все маршруты', onClick: () => this.goBack() },
            '‹',
          ),
          h(
            'div',
            { class: 'row__grow', style: { minWidth: '0' } },
            h(
              'div',
              { class: 'searchbar__route-title' },
              h('span', { class: 'route-num', style: { color: KIND_COLOR[route.kind] } }, route.number),
              h('span', { class: 'searchbar__route-kind' }, KIND_LABEL[route.kind]),
            ),
            h('div', { class: 'searchbar__route-sub' }, route.from && route.to ? `${route.from} → ${route.to}` : ''),
          ),
          this.store.get().favorites.includes(route.id)
            ? h('button', { class: 'icon-btn', type: 'button', title: 'Убрать из избранного', 'aria-label': 'Убрать из избранного', onClick: () => {
                this.store.toggleFavorite(route.id);
                this.renderTopbar();
              } }, '★')
            : h('button', { class: 'icon-btn', type: 'button', title: 'В избранное', 'aria-label': 'В избранное', onClick: () => {
                this.store.toggleFavorite(route.id);
                this.renderTopbar();
              } }, '☆'),
          h(
            'button',
            { class: 'icon-btn', type: 'button', title: 'Обновить', 'aria-label': 'Обновить', onClick: () => void this.refresh(true) },
            '⟳',
          ),
        ),
      );
      return;
    }
    // Плашка города — отдельной строкой над поиском: в одной строке с полем
    // ввода она отнимала место у поиска, а погоде там не оставалось угла вовсе.
    const w = this.weather;
    const weatherBtn = h(
      'button',
      {
        class: `citybar__weather${w ? '' : ' citybar__weather--empty'}`,
        type: 'button',
        title: w ? `${weatherLabel(w.code)}, обновлено ${timeText(w.at)}` : 'Показать погоду',
        'aria-label': 'Погода в Красноярске',
        onClick: () => void this.loadWeather(true),
      },
      w ? weatherText(w) : 'погода…',
    );
    this.refs.topbar.append(
      h(
        'div',
        { class: 'citybar' },
        h(
          'div',
          { class: 'citybar__city' },
          // Значок города — кнопка на сам сайт портала: там можно посмотреть
          // расписание глазами, не полагаясь на наше приложение.
          h(
            'button',
            {
              class: 'citybar__icon citybar__site',
              type: 'button',
              title: 'Открыть сайт mu-kgt.ru',
              'aria-label': 'Открыть сайт портала mu-kgt.ru в браузере',
              onClick: () => this.openSite(SITE_URL),
            },
            '📍',
          ),
          h('span', { class: 'citybar__name' }, CITY.title),
        ),
        weatherBtn,
        // Значок режима показываем только в демо: «онлайн» — это норма, и он
        // занимал место, которое нужно кнопке меню.
        s.mode === 'demo' ? badge('демо', 'demo') : null,
        h(
          'button',
          {
            class: `icon-btn citybar__menu${this.tab === 'settings' ? ' citybar__menu--active' : ''}`,
            type: 'button',
            title: 'Настройки',
            'aria-label': 'Настройки',
            onClick: () => (this.tab === 'settings' ? this.goBack() : this.openSettings()),
          },
          '☰',
        ),
      ),
    );
    // Поле поиска нужно только там, где что-то ищут: на «Как доехать» и в
    // настройках оно пустое и только занимает экран.
    if (this.tab !== 'plan' && this.tab !== 'settings') {
      this.refs.topbar.append(
        h(
          'div',
          { class: 'searchbar' },
          h('div', { class: 'searchbar__main' }, h('span', { class: 'searchbar__icon' }, '🔎'), search),
        ),
      );
    }
  }

  /**
   * Погода в плашке города.
   *
   * Запрос идёт по центру Красноярска (не по координатам телефона), поэтому
   * разрешение на геолокацию для погоды не нужно, и запросов в фоне нет:
   * только при открытии и по нажатию на плашку.
   */
  private weatherLoading = false;
  /** Пара повторных попыток загрузить погоду: она часто отваливается разово. */
  private weatherRetries = 0;
  private weatherRetryTimer: ReturnType<typeof setTimeout> | null = null;

  // ---------- журнал связи ----------

  /** Плановая проверка источника, пока приложение открыто. */
  private watchdog: ReturnType<typeof setInterval> | null = null;
  /** Проверка сразу после сбоя — с небольшой задержкой, чтобы не дублировать. */
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private offJournal: (() => void) | null = null;
  private lastProbeAt = 0;
  private probeBusy = false;
  private probeFails = 0;
  private lastProbeOkLog = 0;

  private async loadWeather(force = false): Promise<void> {
    if (this.weatherLoading) return;
    if (!force && this.weather) {
      this.renderTopbar();
      return;
    }
    this.weatherLoading = true;
    if (force) this.toast('Смотрю погоду…');
    const w = await fetchWeather();
    this.weatherLoading = false;
    if (w) {
      this.weather = w;
      this.weatherRetries = 0;
      this.renderTopbar();
    } else {
      journalLog('warn', 'погода', 'погода не загрузилась: Open-Meteo не ответил', this.opts.platform === 'android' ? 'Android' : 'веб');
      if (force) this.toast('Погода недоступна — нет связи');
      // Один-два повтора: чаще всего связь пропадает на секунды, и погода
      // возвращается сама, без участия человека. Больше двух не пробуем —
      // иначе на мёртвой сети это превратится в вечный опрос.
      if (!this.weatherRetryTimer && this.weatherRetries < 2) {
        this.weatherRetries += 1;
        this.weatherRetryTimer = setTimeout(() => {
          this.weatherRetryTimer = null;
          void this.loadWeather(false);
        }, 15_000);
      }
    }
  }

  // ---------- журнал сбоев и связи ----------

  /**
   * Включить журнал при запуске.
   *
   * Пишем сам запуск (по нему видно, сколько раз человек открывал приложение),
   * сбои отрисовки, ошибки JS и промисов. Это не аналитика: строки лежат в
   * localStorage телефона и никуда не отправляются, пока их не выгрузят.
   */
  private startJournal(): void {
    this.logStart();
    if (typeof window === 'undefined' || (window as unknown as { __busbusJournal?: boolean }).__busbusJournal) return;
    (window as unknown as { __busbusJournal?: boolean }).__busbusJournal = true;
    window.addEventListener('error', (e) => {
      const err = (e as ErrorEvent).error as Error | undefined;
      journalLog('error', 'js', 'сбой в приложении', err?.stack ?? (e as ErrorEvent).message);
    });
    window.addEventListener('unhandledrejection', (e) => {
      const reason = (e as PromiseRejectionEvent).reason as Error | undefined;
      journalLog('error', 'js', 'необработанная ошибка', reason?.stack ?? String(reason));
    });
    this.startWatchdog();
    // Нативная часть сообщает сюда, если «Поделиться» не сработало (нет
    // приложения, куда отправить файл).
    (globalThis as unknown as { BusBusJournal?: { onError: (msg: string) => void } }).BusBusJournal = {
      onError: (msg: string) => this.toast(msg),
    };
  }

  private logStart(): void {
    const s = this.store.get();
    const version = this.opts.version ?? androidBridge()?.versionName?.() ?? '?';
    journalLog(
      'info',
      'запуск',
      `приложение открыто · ${version}`,
      `${this.opts.platform === 'android' ? 'Android' : 'веб'} · ${s.mode === 'demo' ? 'демо' : 'живой режим'} · ${this.refreshSeconds() ? `обновление ${this.refreshSeconds()} с` : 'автообновление выкл'}`,
    );
  }

  /**
   * Фоновая проверка связи.
   *
   * Пока приложение открыто, раз в две минуты делаем один короткий запрос к
   * источнику: жив ли он. В фоне проверок нет — журнал не должен стоить
   * батареи. После любого сбоя проверка идёт сразу (через 1,5 с): тогда в файле
   * рядом стоят «запрос упал» и «сайт ответил» — сразу видно, кто виноват.
   */
  startWatchdog(): void {
    if (this.watchdog) return;
    this.offJournal = journalOnChange((entry) => {
      if (entry.level !== 'error' || entry.scope === 'связь' || this.probeBusy) return;
      if (this.probeTimer) clearTimeout(this.probeTimer);
      this.probeTimer = setTimeout(() => void this.probeSource('проверка сразу после сбоя'), 1500);
    });
    this.watchdog = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void this.probeSource('плановая проверка');
    }, 120_000);
  }

  stopWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.watchdog = null;
    this.probeTimer = null;
    this.offJournal?.();
    this.offJournal = null;
  }

  /** Куда стучимся проверкой: в APK — портал, в вебе — срез, из которого берём данные. */
  private probeUrl(): string {
    return isNativeHttp() ? PROBE_URL : snapshotUrl();
  }

  /** Один запрос к источнику с записью результата в журнал. */
  async probeSource(reason: string): Promise<void> {
    if (this.probeBusy) return;
    if (Date.now() - this.lastProbeAt < 5000) return;
    this.probeBusy = true;
    this.lastProbeAt = Date.now();
    const started = Date.now();
    try {
      // journal: false — иначе неудачная проверка сама себя записывала бы в
      // журнал и запускала следующую проверку по кругу.
      const res = await httpGet(this.probeUrl(), { timeoutMs: 12000, journal: false });
      const ms = Date.now() - started;
      this.probeFails = 0;
      if (ms > 6000 || Date.now() - this.lastProbeOkLog > 10 * 60_000) {
        this.lastProbeOkLog = Date.now();
        journalLog('info', 'связь', `источник отвечает: ${res.status}, ${ms} мс`, `${reason} · значит связь у телефона есть`);
      }
    } catch (e) {
      this.probeFails += 1;
      const err = e as Error | undefined;
      const msg = `${err?.name && err.name !== 'Error' ? `${err.name}: ` : ''}${(err && err.message) || String(e)}`;
      journalLog('error', 'связь', `источник не отвечает: ${msg}`, `${reason} · подряд: ${this.probeFails}`);
    } finally {
      this.probeBusy = false;
    }
  }

  /** Текст файла журнала: шапка с версией и состоянием сети, дальше записи. */
  journalFileText(): string {
    const s = this.store.get();
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    const connection = (nav as unknown as { connection?: { effectiveType?: string } } | undefined)?.connection;
    return journalText({
      version: this.opts.version ?? androidBridge()?.versionName?.(),
      platform: this.opts.platform === 'android' ? 'Android' : 'веб',
      mode: s.mode,
      refreshSec: this.refreshSeconds(),
      online: nav ? nav.onLine : undefined,
      connection: connection?.effectiveType ?? '',
      screen: `${this.tab}/${this.view}`,
    });
  }

  private journalFileName(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `krasbus-log-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.txt`;
  }

  /**
   * Выгрузить журнал: в APK — файл в «Поделиться» (Telegram, WhatsApp, почта),
   * в вебе — обычное скачивание. Файл текстовый, его можно отправить как есть.
   */
  async shareJournal(): Promise<void> {
    const text = this.journalFileText();
    const native = androidBridge();
    if (native?.shareJournal) {
      try {
        const res = native.shareJournal(text);
        if (res && res !== 'ok') this.toast(res);
        else this.toast('Журнал сохранён — выберите, куда отправить');
      } catch (e) {
        this.toast(`Журнал: ${(e as Error).message}`);
      }
      return;
    }
    try {
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: this.journalFileName() });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      this.toast('Файл журнала сохранён');
    } catch {
      await this.copyJournal();
    }
  }

  /** Скопировать журнал текстом — на случай, если файл отправить некуда. */
  async copyJournal(): Promise<void> {
    const text = this.journalFileText();
    try {
      await navigator.clipboard.writeText(text);
      this.toast('Журнал скопирован в буфер');
      return;
    } catch {
      /* старый WebView: копируем через скрытое поле */
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      this.toast('Журнал скопирован в буфер');
    } catch {
      this.toast('Не удалось скопировать — выгрузите файл');
    }
  }

  /** Проверить источник прямо сейчас, не дожидаясь плановой проверки. */
  async probeNow(): Promise<void> {
    this.toast('Проверяю источник…');
    this.lastProbeAt = 0;
    await this.probeSource('проверка по кнопке');
    this.renderSheet();
  }

  clearJournal(): void {
    journalClear();
    this.renderSheet();
    this.toast('Журнал очищен');
  }

  /** Открыть сайт портала: в APK — системный браузер, в вебе — новая вкладка. */
  private openSite(url: string): void {
    const native = androidBridge();
    if (native?.openExternal) {
      native.openExternal(url);
      return;
    }
    window.open(url, '_blank', 'noopener');
  }

  // ---------- нижняя панель ----------

  private renderTabbar(): void {
    if (!this.refs) return;
    // «Настройки» больше не занимают вкладку: они открываются кнопкой ☰ в правом
    // верхнем углу, а освободившееся место занял поиск поездки.
    const tabs: { id: Tab; icon: string; label: string }[] = [
      // Порядок по просьбе пользователя: остановки — вторая вкладка,
      // «Как доехать» — последняя.
      { id: 'routes', icon: '🚌', label: 'Маршруты' },
      { id: 'stops', icon: '🕓', label: 'Остановки' },
      { id: 'plan', icon: '🧭', label: 'Как доехать' },
    ];
    clear(this.refs.tabbar);
    this.refs.tabbar.style.gridTemplateColumns = `repeat(${tabs.length}, 1fr)`;
    this.refs.tabbar.append(
      ...tabs.map((t) =>
        h(
          'button',
          {
            class: `tabbar__btn${this.tab === t.id ? ' tabbar__btn--active' : ''}`,
            type: 'button',
            onClick: () => {
              if (t.id === 'stops' && !this.stopsLoaded) void this.loadCityStops();
              const changed = this.tab !== t.id;
              this.tab = t.id;
              // Поиск у каждой вкладки свой: переносить запрос «5» с маршрутов на
              // остановки бессмысленно — там он ничего не найдёт.
              if (changed) this.selected = { ...this.selected, query: '' };
              // Тап по вкладке возвращает к её корню: из открытого маршрута — к
              // плиткам маршрутов, из табло остановки — к списку остановок. Без
              // этого повторный тап по «Маршрутам» оставлял тот же маршрут, и
              // выйти к плиткам было нечем.
              this.picker = null;
              this.view = 'list';
              this.board = null;
              this.renderTabbar();
              this.renderTopbar();
              this.renderSheet();
              if (this.refs) this.refs.sheet.scrollTop = 0;
              if (changed) this.pushScreen();
            },
          },
          h('span', { class: 'tabbar__icon' }, t.icon),
          t.label,
        ),
      ),
    );
  }

  /**
   * Перерисовать активный экран.
   *
   * Демо обновляет машины каждые 2 секунды, и полная перерисовка сбрасывала
   * прокрутку в начало — листать схему было невозможно. Поэтому запоминаем
   * положение списка и выбранную вкладку, а после перерисовки возвращаем их.
   * Позиции машин при этом обновляются как обычно.
   */
  renderSheet(): void {
    if (!this.refs) return;
    // Один сбойный экран не должен оставлять пустое место: если отрисовка
    // упала, показываем понятную карточку с выходом на главную, а не пустоту.
    try {
      this.paintSheet();
    } catch (e) {
      this.renderSheetError(e);
    }
  }

  /** Выход из состояния «ничего не открывается»: карточка вместо пустоты. */
  private renderSheetError(err: unknown): void {
    if (!this.refs) return;
    const message = err instanceof Error ? err.message : String(err);
    if (typeof console !== 'undefined') console.error('[busbus] экран не отрисовался:', err);
    clear(this.refs.sheet);
    this.refs.sheet.append(
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'row__title' }, 'Экран не открылся'),
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '4px' } },
          'Приложение работает, данные не потеряны. Вернитесь на главную — обычно этого достаточно.',
        ),
        h('div', { class: 'card__hint', style: { marginTop: '6px', color: 'var(--muted-2)' } }, message),
        h(
          'button',
          {
            class: 'btn btn--block',
            type: 'button',
            style: { marginTop: '12px' },
            onClick: () => {
              this.tab = 'routes';
              this.view = 'list';
              this.board = null;
              this.picker = null;
              this.widgetEdit = 'route';
              this.renderTabbar();
              this.renderTopbar();
              this.renderSheet();
            },
          },
          'На главную',
        ),
      ),
    );
  }

  private paintSheet(): void {
    const sheet = this.refs?.sheet;
    if (!sheet) return;
    // Прокрутку возвращаем только при обновлении того же экрана. При переходе
    // (список → маршрут, маршрут → машина) новый экран начинается сверху.
    const key = this.screenKey();
    const sameScreen = key === this.sheetKey;
    this.sheetKey = key;
    const scroll = sameScreen ? this.captureScroll() : { top: 0, kind: 0 };
    clear(sheet);
    // «Виджет» открывается из настроек, но рисуется как отдельный экран.
    if (this.view === 'widget') {
      sheet.append(...this.renderWidgetPanel());
      if (sameScreen) this.restoreScroll(scroll);
      return;
    }
    switch (this.tab) {
      case 'routes':
        if (this.view === 'vehicle') sheet.append(...this.renderVehiclePanel());
        else if (this.view === 'plan') sheet.append(...this.renderPlanPanel());
        else sheet.append(...(this.view === 'route' ? this.renderRoutePanel() : this.renderRoutesPanel()));
        break;
      case 'plan':
        sheet.append(...this.renderPlanPanel());
        break;
      case 'stops':
        sheet.append(...(this.board ? this.renderBoardPanel() : this.renderStopsPanel()));
        break;
      case 'settings':
        sheet.append(...this.renderSettingsPanel());
        break;
    }
    if (sameScreen) this.restoreScroll(scroll);
  }

  /** Положение прокрутки листа и горизонтального ряда вкладок. */
  private captureScroll(): { top: number; kind: number } {
    const body = this.refs?.sheet.querySelector('.sheet__body');
    const chips = this.refs?.sheet.querySelector('.chip-row');
    return {
      top: body?.scrollTop ?? 0,
      kind: chips?.scrollLeft ?? 0,
    };
  }

  private restoreScroll(pos: { top: number; kind: number }): void {
    const body = this.refs?.sheet.querySelector('.sheet__body');
    // браузер не даст прокрутить дальше нового максимума — это нормально
    if (body && pos.top > 0) body.scrollTop = pos.top;
    const chips = this.refs?.sheet.querySelector('.chip-row');
    if (chips && pos.kind > 0) chips.scrollLeft = pos.kind;
  }

  // ---------- экран «Маршруты» ----------

  private renderRoutesPanel(): HTMLElement[] {
    const s = this.store.get();
    const filter = this.selected.kindFilter;
    const q = this.selected.query.toLowerCase().trim();
    const counts: Partial<Record<TransportKind, number>> = {};
    for (const r of this.routes) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
    const favs = this.routes.filter((r) => s.favorites.includes(r.id));
    const recents = this.recentRoutes();
    let list = this.routes.filter((r) => (filter === 'all' ? true : r.kind === filter));
    if (q) {
      // На вкладке маршрутов поиск — по номеру и только по нему: названия
      // остановок ищутся на своей вкладке, где они и видны.
      list = list.filter((r) => r.number.toLowerCase().replace(/\s+/g, '').includes(q.replace(/\s+/g, '')));
    }
    const body = h('div', { class: 'sheet__body' });
    if (s.mode === 'demo' && s.showDemoNotice) {
      body.append(
        h(
          'div',
          { class: 'card', style: { display: 'flex', gap: '10px', alignItems: 'flex-start' } },
          h('div', { style: { fontSize: '20px' } }, '🧪'),
          h(
            'div',
            { class: 'row__grow' },
            h('div', { class: 'row__title' }, 'Демо-режим'),
            h(
              'div',
              { class: 'card__hint' },
              this.demoSourceHint(),
            ),
          ),
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Скрыть', onClick: () => {
            this.store.set({ showDemoNotice: false });
            this.renderSheet();
          } }, '✕'),
        ),
      );
    }
    body.append(
      kindChips(filter, counts, (k) => {
        this.selected = { ...this.selected, kindFilter: k };
        this.renderSheet();
      }),
    );
    if (favs.length && !q) {
      body.append(h('div', { class: 'section-title', style: { paddingTop: '6px' } }, 'Избранные'));
      body.append(h('div', { class: 'route-grid' }, ...favs.map((r) => routeTile(r, false, () => void this.selectRoute(r)))));
    }
    if (recents.length && !q) {
      body.append(h('div', { class: 'section-title' }, 'Недавние'));
      body.append(h('div', { class: 'route-grid' }, ...recents.map((r) => routeTile(r, false, () => void this.selectRoute(r)))));
    }
    body.append(h('div', { class: 'section-title' }, q ? `Найдено: ${list.length}` : 'Все маршруты'));
    if (!list.length) {
      body.append(emptyState('🔍', 'Ничего не нашлось', 'Попробуйте другой номер маршрута'));
    } else {
      body.append(h('div', { class: 'route-grid' }, ...list.map((r) => routeTile(r, false, () => void this.selectRoute(r)))));
    }
    return [
      h(
        'div',
        { class: 'sheet__head' },
        h('div', { class: 'row__grow' }, h('h2', { class: 'sheet__title' }, 'Маршруты'), h('div', { class: 'sheet__sub' }, `${CITY.title} · ${this.provider.mode === 'demo' ? 'демо' : 'онлайн'}`)),
      ),
      body,
    ];
  }

  // ---------- «Как доехать»: откуда и куда ----------

  /** Открыть выбор остановки: для «откуда», «куда» или виджета. */
  private openPicker(target: 'from' | 'to'): void {
    this.picker = { target, query: '', near: { status: 'idle', names: [] } };
    this.renderSheet();
    this.pushScreen();
  }

  /** Пересчитать варианты поездки по выбранным остановкам. */
  private computePlan(): void {
    if (!this.planFrom || !this.planTo) {
      this.planOptions = [];
      this.planStatus = 'idle';
      return;
    }
    const options = planRoute(this.planFrom, this.planTo, 2);
    this.planOptions = options;
    this.planStatus = options.length ? 'ready' : 'empty';
  }

  private planField(
    label: string,
    value: string,
    placeholder: string,
    onClick: () => void,
    target?: 'from' | 'to',
  ): HTMLElement {
    return h(
      'div',
      { class: 'plan-field' },
      h('div', { class: 'plan-field__label' }, label),
      h(
        'button',
        { class: `plan-field__value${value ? '' : ' plan-field__value--empty'}`, type: 'button', onClick },
        h('span', { class: 'row__grow' }, value || placeholder),
        target && value
          ? h('span', {
              class: 'plan-field__clear',
              role: 'button',
              tabindex: '0',
              title: 'Очистить поле',
              'aria-label': 'Очистить поле',
              onClick: (e: Event) => {
                e.stopPropagation();
                // Чистим именно это поле: раньше кнопка всегда сбрасывала «Откуда».
                if (target === 'from') this.planFrom = '';
                else this.planTo = '';
                this.computePlan();
                this.renderSheet();
              },
            }, '✕')
          : null,
      ),
    );
  }

  /** Сбросить поездку целиком: обе остановки и подобранные варианты. */
  private clearPlan(): void {
    this.planFrom = '';
    this.planTo = '';
    this.planOptions = [];
    this.planStatus = 'idle';
    this.picker = null;
    this.renderSheet();
  }

  private renderPlanPanel(): HTMLElement[] {
    if (this.picker) return this.renderPickerPanel();
    const body = h('div', { class: 'sheet__body' });
    const card = h('div', { class: 'card' });
    card.append(
      this.planField('Откуда', this.planFrom, 'Выберите остановку', () => this.openPicker('from'), 'from'),
      h(
        'div',
        { class: 'plan-swap' },
        h(
          'button',
          {
            class: 'icon-btn',
            type: 'button',
            title: 'Поменять местами',
            'aria-label': 'Поменять местами',
            onClick: () => {
              const from = this.planFrom;
              this.planFrom = this.planTo;
              this.planTo = from;
              this.computePlan();
              this.renderSheet();
            },
          },
          '⇅',
        ),
      ),
      this.planField('Куда', this.planTo, 'Выберите остановку', () => this.openPicker('to'), 'to'),
    );
    body.append(card);

    if (this.planStatus === 'empty') {
      body.append(
        emptyState(
          '🧭',
          'Дорога не нашлась',
          'Возможно, остановки называются иначе, или между ними нет маршрута даже с двумя пересадками. Попробуйте соседнюю остановку.',
        ),
      );
    } else if (this.planStatus === 'ready') {
      for (const group of groupPlans(this.planOptions)) {
        body.append(h('div', { class: 'section-title' }, group.title));
        for (const opt of group.options) body.append(this.planOptionCard(opt));
      }
      body.append(
        h(
          'div',
          { class: 'settings-note' },
          'Время в пути — оценка: примерно 2 минуты на остановку и 4 минуты на пересадку. Расписание портала не учитывается.',
        ),
      );
    } else {
      body.append(
        noteCard(
          '🧭',
          'Куда и откуда',
          'Выберите две остановки — покажу прямые маршруты и варианты с пересадками (до двух), с указанием, где пересаживаться.',
        ),
      );
    }

    return [
      h(
        'div',
        { class: 'sheet__head' },
        h(
          'div',
          { class: 'row__grow' },
          h('h2', { class: 'sheet__title' }, 'Как доехать'),
          h('div', { class: 'sheet__sub' }, this.planFrom && this.planTo ? `${this.planFrom} → ${this.planTo}` : 'Без пересадок и с пересадками'),
        ),
        // Очистка всей поездки: одна кнопка вместо ручного сброса двух полей.
        this.planFrom || this.planTo
          ? h(
              'button',
              {
                class: 'plan-clear',
                type: 'button',
                title: 'Очистить откуда и куда',
                onClick: () => this.clearPlan(),
              },
              '✕ очистить',
            )
          : null,
      ),
      body,
    ];
  }

  /** Карточка варианта поездки: участки, пересадки, оценка времени. */
  private planOptionCard(opt: PlanOption): HTMLElement {
    const card = h('div', { class: 'card plan-card' });
    const head = h('div', { class: 'plan-card__head' });
    head.append(h('span', { class: 'plan-card__summary' }, planSummary(opt)));
    head.append(
      h(
        'span',
        { class: 'plan-card__time' },
        `~${opt.minutes} мин`,
        h('span', { class: 'plan-card__stops' }, ` · ${opt.stops} ${plural(opt.stops, 'остановка', 'остановки', 'остановок')}`),
      ),
    );
    card.append(head);
    opt.legs.forEach((leg, i) => {
      if (i > 0) {
        card.append(
          h(
            'div',
            { class: 'plan-card__transfer' },
            h('span', { class: 'plan-card__transfer-icon' }, '⇄'),
            `Пересадка на «${leg.from}»`,
          ),
        );
      }
      card.append(
        h(
          'button',
          {
            class: 'plan-leg',
            type: 'button',
            title: 'Открыть маршрут',
            onClick: () => {
              const route = this.routes.find((r) => r.id === leg.routeId);
              if (route) {
                this.view = 'list';
                void this.selectRoute(route, leg.direction);
              }
            },
          },
          h('span', { class: 'plan-leg__num', style: { color: KIND_COLOR[leg.kind] } }, leg.number),
          h(
            'span',
            { class: 'row__grow' },
            h('span', { class: 'plan-leg__title' }, `${KIND_LABEL[leg.kind]} ${leg.number}`),
            h('span', { class: 'plan-leg__sub' }, `${leg.from} → ${leg.to} · ${leg.stops} ${plural(leg.stops, 'остановка', 'остановки', 'остановок')}`),
          ),
          h('span', { class: 'plan-leg__arrow' }, '›'),
        ),
      );
    });
    return card;
  }

  /** Экран выбора остановки: поиск, «рядом со мной», избранные. */
  private renderPickerPanel(): HTMLElement[] {
    const picker = this.picker!;
    const title = picker.target === 'from' ? 'Откуда' : 'Куда';
    const fromSearch = picker.target === 'from' ? this.planFrom : this.planTo;
    const s = this.store.get();
    const body = h('div', { class: 'sheet__body' });
    const select = (name: string) => {
      if (picker.target === 'from') this.planFrom = name;
      else this.planTo = name;
      this.picker = null;
      this.computePlan();
      this.renderSheet();
    };

    const search = h('input', {
      class: 'input',
      type: 'search',
      placeholder: 'Название остановки',
      value: picker.query,
      onInput: (e: Event) => {
        if (!this.picker) return;
        this.picker.query = (e.target as HTMLInputElement).value;
        this.renderSheet();
        // после перерисовки возвращаем фокус в поле и курсор в конец
        const again = this.refs?.sheet.querySelector<HTMLInputElement>('.picker__search .input');
        if (again) {
          again.focus();
          again.setSelectionRange(again.value.length, again.value.length);
        }
      },
    });

    const nearBox = h('div', { class: 'picker__near' });
    const nearButton = h(
      'button',
      {
        class: 'btn btn--sm',
        type: 'button',
        onClick: () => void this.locateForPicker(),
      },
      picker.near.status === 'locating' ? 'Определяю…' : 'Рядом со мной',
    );
    nearBox.append(nearButton);
    if (picker.near.status === 'ok') {
      nearBox.append(h('span', { class: 'card__hint' }, picker.near.names.length ? 'Ближайшие остановки:' : 'В радиусе 500 м остановок нет.'));
    } else if (picker.near.status === 'error') {
      nearBox.append(h('span', { class: 'card__hint' }, picker.near.error ?? 'Не удалось определить позицию.'));
    }
    body.append(h('div', { class: 'picker__search' }, search, h('div', { class: 'picker__actions' }, nearBox)));

    if (picker.near.status === 'ok' && picker.near.names.length) {
      for (const name of picker.near.names.slice(0, 6)) {
        body.append(this.pickerRow(name, s.starredStops.includes(name), select, fromSearch));
      }
    }

    const q = picker.query.trim().toLowerCase();
    const all = planStops();
    const matches = q ? all.filter((n) => n.toLowerCase().includes(q)) : all;
    if (!q && s.starredStops.length) {
      body.append(h('div', { class: 'section-title' }, 'Избранные остановки'));
      for (const name of s.starredStops) body.append(this.pickerRow(name, true, select, fromSearch));
    }
    body.append(h('div', { class: 'section-title' }, q ? `Найдено: ${matches.length}` : `Все остановки · ${all.length}`));
    if (!matches.length) {
      body.append(emptyState('🔍', 'Остановка не найдена', 'Попробуйте другое название'));
    } else {
      const limit = q ? 40 : 40;
      for (const name of matches.slice(0, limit)) body.append(this.pickerRow(name, s.starredStops.includes(name), select, fromSearch));
      if (matches.length > limit) {
        body.append(h('div', { class: 'settings-note' }, `Показаны первые ${limit} из ${matches.length} — уточните запрос.`));
      }
    }

    return [
      h(
        'div',
        { class: 'sheet__head' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Назад', onClick: () => this.goBack() }, '‹'),
        h('div', { class: 'row__grow' }, h('h2', { class: 'sheet__title' }, title), h('div', { class: 'sheet__sub' }, 'Поиск, рядом со мной или из избранного')),
      ),
      body,
    ];
  }

  /** Строка остановки в выборе: тап — выбрать, звёздочка — в избранное. */
  private pickerRow(name: string, starred: boolean, select: (name: string) => void, current: string): HTMLElement {
    return h(
      'button',
      { class: `row row--stop${name === current ? ' row--picked' : ''}`, type: 'button', onClick: () => select(name) },
      h(
        'div',
        { class: 'row__grow' },
        h('div', { class: 'row__title row__title--clamp' }, name),
        h('div', { class: 'row__sub' }, (krkRoutesAtStop(name) ?? []).slice(0, 8).map(prettyRouteId).join(' · ')),
      ),
      h(
        'span',
        {
          class: `row__star${starred ? ' row__star--on' : ''}`,
          role: 'button',
          tabindex: '0',
          'aria-label': starred ? 'Убрать из избранных остановок' : 'В избранные остановки',
          onClick: (e: Event) => {
            e.stopPropagation();
            this.store.toggleStarredStop(name);
            this.renderSheet();
          },
        },
        starred ? '★' : '☆',
      ),
    );
  }

  /** «Рядом со мной» внутри выбора остановки. */
  private locateForPicker(): void {
    if (!this.picker) return;
    const picker = this.picker;
    if (!('geolocation' in navigator)) {
      picker.near = { status: 'error', names: [], error: 'Телефон не отдаёт геолокацию.' };
      this.renderSheet();
      return;
    }
    picker.near = { status: 'locating', names: [] };
    this.renderSheet();
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!this.picker) return;
        const found = nearestStops(pos.coords.latitude, pos.coords.longitude, 500, 6);
        this.picker.near = { status: 'ok', names: found.map((p) => p.name) };
        this.renderSheet();
      },
      (err) => {
        if (!this.picker) return;
        const message =
          err.code === err.PERMISSION_DENIED
            ? 'Доступ к геолокации запрещён. Разрешите его в настройках телефона для KrasBus.'
            : err.code === err.POSITION_UNAVAILABLE
              ? 'Позиция недоступна: включите GPS или выйдите на улицу.'
              : 'Не удалось определить позицию — попробуйте ещё раз.';
        this.picker.near = { status: 'error', names: [], error: message };
        this.renderSheet();
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 },
    );
  }

  // ---------- виджет на рабочем столе ----------

  /** Маршруты, которые останавливаются на выбранной стороне остановки. */
  private widgetRoutes(): Route[] {
    if (!this.widgetCfg.stop) return [];
    const entryOf = (id: string) => krkCatalogEntry(id);
    return this.routes.filter((r) => {
      const entry = entryOf(r.id);
      if (!entry) return false;
      return Object.values(entry.stops).some((list) =>
        list.some((st) => st.name === this.widgetCfg.stop && (this.widgetCfg.regnum === null || st.regnum === this.widgetCfg.regnum)),
      );
    });
  }

  /**
   * Экран настройки виджета.
   *
   * Порядок — маршрут → направление → остановка. Раскрыт всегда только один
   * раздел: как только значение выбрано, список сворачивается в строку-итог, а
   * следующий шаг открывается сам. Вернуться к правке — нажатием на итог.
   */
  private renderWidgetPanel(): HTMLElement[] {
    const cfg = this.widgetCfg;
    const entry = cfg.routeId ? krkCatalogEntry(cfg.routeId) : undefined;
    const dirStops = entry ? (entry.stops[cfg.direction] ?? []) : [];
    const terminus = entry
      ? (entry.directions?.[cfg.direction]?.last || dirStops[dirStops.length - 1]?.name || '')
      : '';
    const route = this.routes.find((r) => r.id === cfg.routeId);
    const saved = this.savedWidget();
    const body = h('div', { class: 'sheet__body' });
    const android = this.opts.platform === 'android';

    /** Свёрнутый раздел: заголовок, выбранное значение и «изменить». */
    const summary = (step: 'route' | 'direction' | 'stop', title: string, value: string) =>
      h(
        'button',
        {
          class: 'card card--summary',
          type: 'button',
          onClick: () => {
            this.widgetEdit = step;
            this.renderSheet();
          },
        },
        h(
          'span',
          { class: 'row__grow' },
          h('span', { class: 'card--summary__label' }, title),
          h('span', { class: 'card--summary__value' }, value),
        ),
        h('span', { class: 'card--summary__edit' }, 'изменить'),
      );

    if (!cfg.routeId && this.widgetEdit !== 'route') this.widgetEdit = 'route';
    if (cfg.routeId && !cfg.stop && this.widgetEdit === null) this.widgetEdit = 'direction';

    // ---- 1. Маршрут ----
    if (route && this.widgetEdit !== 'route') {
      body.append(summary('route', 'Маршрут', `${route.number} · ${KIND_LABEL[route.kind]}`));
    } else {
      const routeCard = h('div', { class: 'card' });
      routeCard.append(h('div', { class: 'row__title' }, '1. Маршрут'));
      const counts: Partial<Record<TransportKind, number>> = {};
      for (const r of this.routes) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
      routeCard.append(
        h(
          'div',
          { style: { marginTop: '8px' } },
          kindChips(this.widgetKind, counts, (k) => {
            this.widgetKind = k;
            this.renderSheet();
          }),
        ),
      );
      // Список показываем, пока идёт поиск: без запроса хватает чипов и плиток
      // избранного вида транспорта, а вся сетка на 69 маршрутов только мешает.
      routeCard.append(
        h(
          'div',
          { class: 'field widget-route-search', style: { margin: '8px 0 0' } },
          h(
            'input',
            {
              class: 'input',
              type: 'search',
              placeholder: 'Номер маршрута',
              value: this.widgetQuery,
              onInput: (e: Event) => {
                this.widgetQuery = (e.target as HTMLInputElement).value;
                this.renderSheet();
                const again = this.refs?.sheet.querySelector<HTMLInputElement>('.widget-route-search input');
                if (again) {
                  again.focus();
                  again.setSelectionRange(again.value.length, again.value.length);
                }
              },
            },
          ),
        ),
      );
      const q = this.widgetQuery.trim().toLowerCase().replace(/\s+/g, '');
      const routeList = this.routes.filter(
        (r) => (this.widgetKind === 'all' || r.kind === this.widgetKind) && (!q || r.number.toLowerCase().includes(q)),
      );
      // Маршрутов может быть 69: держим их страницами по 12 плиток и листаем
      // в бок свайпом. Так все маршруты доступны без поиска, а экран не
      // растягивается на несколько простыней.
      const perPage = 12;
      const pages: Route[][] = [];
      for (let i = 0; i < routeList.length; i += perPage) pages.push(routeList.slice(i, i + perPage));
      if (!pages.length) {
        routeCard.append(h('div', { class: 'card__hint', style: { marginTop: '10px' } }, 'Ничего не нашлось — попробуйте другой номер.'));
      } else {
        const counter = h('div', { class: 'card__hint route-scroll__count', style: { marginTop: '8px' } });
        const setCount = (page = 0) => {
          const total = `${routeList.length} ${plural(routeList.length, 'маршрут', 'маршрута', 'маршрутов')}`;
          counter.textContent = pages.length > 1
            ? `${total} — листайте в бок, страница ${Math.min(page + 1, pages.length)} из ${pages.length}`
            : total;
        };
        const scroll = h(
          'div',
          { class: 'route-scroll', style: { marginTop: '10px' } },
          ...pages.map((page, pi) =>
            h(
              'div',
              { class: 'route-page', 'data-page': String(pi + 1) },
              ...page.map((r) =>
                routeTile(r, r.id === cfg.routeId, () => {
                  this.widgetCfg = { ...this.widgetCfg, routeId: r.id, stop: '', regnum: null };
                  this.widgetEdit = 'direction';
                  this.widgetQuery = '';
                  this.renderSheet();
                }),
              ),
            ),
          ),
        );
        scroll.addEventListener('scroll', () => {
          const page = Math.round(scroll.scrollLeft / Math.max(1, scroll.clientWidth));
          setCount(Number.isFinite(page) ? Math.max(0, page) : 0);
        });
        setCount(0);
        routeCard.append(scroll, counter);
      }
      body.append(routeCard);
    }

    // ---- 2. Направление ----
    if (route && cfg.direction && this.widgetEdit !== 'direction' && terminus) {
      body.append(summary('direction', 'Направление', `к «${terminus}»`));
    } else if (route) {
      const dirCard = h('div', { class: 'card' });
      dirCard.append(h('div', { class: 'row__title' }, '2. Направление'));
      dirCard.append(
        h('div', { class: 'card__hint', style: { marginTop: '4px' } }, 'Куда поедет машина — по конечной остановке направления.'),
      );
      const row = h('div', { class: 'chip-row chip-row--wrap' });
      for (const key of Object.keys(entry?.stops ?? {})) {
        const list = entry!.stops[key] ?? [];
        const last = entry!.directions?.[key]?.last || list[list.length - 1]?.name || '';
        const first = entry!.directions?.[key]?.first || list[0]?.name || '';
        const active = cfg.direction === key;
        row.append(
          h(
            'button',
            {
              class: `chip${active ? ' chip--active' : ''}`,
              type: 'button',
              title: first ? `от «${first}»` : undefined,
              onClick: () => {
                this.widgetCfg = { ...cfg, direction: key === 'B' ? 'B' : 'A', stop: '', regnum: null };
                this.widgetEdit = 'stop';
                this.renderSheet();
              },
            },
            `к «${last}»`,
          ),
        );
      }
      dirCard.append(row);
      body.append(dirCard);
    }

    // ---- 3. Остановка ----
    if (route && dirStops.length) {
      if (cfg.stop && this.widgetEdit !== 'stop') {
        body.append(summary('stop', 'Остановка', cfg.stop));
      } else {
        const stopCard = h('div', { class: 'card' });
        stopCard.append(h('div', { class: 'row__title' }, '3. Остановка'));
        stopCard.append(
          h(
            'div',
            { class: 'card__hint', style: { marginTop: '4px' } },
            `Маршрут ${route.number} в сторону «${terminus}» — листайте список или ищите по названию.`,
          ),
        );
        stopCard.append(
          h(
            'div',
            { class: 'field widget-stop-search', style: { margin: '8px 0 0' } },
            h('input', {
              class: 'input',
              type: 'search',
              placeholder: 'Название остановки',
              value: this.widgetStopQuery,
              onInput: (e: Event) => {
                this.widgetStopQuery = (e.target as HTMLInputElement).value;
                this.renderSheet();
                const again = this.refs?.sheet.querySelector<HTMLInputElement>('.widget-stop-search input');
                if (again) {
                  again.focus();
                  again.setSelectionRange(again.value.length, again.value.length);
                }
              },
            }),
          ),
        );
        const sq = this.widgetStopQuery.trim().toLowerCase();
        const matches = dirStops
          .map((st, i) => ({ st, i }))
          .filter(({ st }) => !sq || st.name.toLowerCase().includes(sq));
        // В отдельном окне со своей прокруткой: листать можно, не листая всю
        // страницу настроек, и видно все остановки, а не только первые 12.
        const list = h('div', { class: 'stop-list' });
        if (!matches.length) {
          list.append(h('div', { class: 'card__hint' }, 'Такой остановки на этом маршруте нет.'));
        }
        for (const { st, i } of matches) {
          const active = cfg.stop === st.name;
          list.append(
            h(
              'button',
              {
                class: `row row--stop${active ? ' row--picked' : ''}`,
                type: 'button',
                onClick: () => {
                  this.widgetCfg = { ...cfg, stop: st.name, regnum: st.regnum ?? null };
                  this.widgetEdit = null;
                  this.widgetStopQuery = '';
                  this.renderSheet();
                },
              },
              h(
                'div',
                { class: 'row__grow' },
                h('div', { class: 'row__title row__title--clamp' }, st.name),
                h('div', { class: 'row__sub' }, `остановка ${i + 1} из ${dirStops.length}`),
              ),
              active ? h('div', { class: 'row__value' }, '✓') : null,
            ),
          );
        }
        stopCard.append(list);
        if (matches.length > 4) {
          stopCard.append(
            h(
              'div',
              { class: 'card__hint', style: { marginTop: '8px' } },
              `${matches.length} ${plural(matches.length, 'остановка', 'остановки', 'остановок')} — окно выше прокручивается.`,
            ),
          );
        }
        body.append(stopCard);
      }
    }

    // ---- Оформление ----
    // Тема, прозрачность и акцент: пользователь видит мини-копию виджета и
    // крутит вид, не трогая выбранную остановку. Настройка уходит в нативный
    // виджет сразу (мост BusBusWidget.look), а в вебе запомнится до установки.
    const lookCard = h('div', { class: 'card widget-look' });
    lookCard.append(h('div', { class: 'row__title' }, 'Оформление'));
    lookCard.append(
      h(
        'div',
        { class: 'card__hint', style: { marginTop: '4px' } },
        'Тема, прозрачность и цвет акцента — так виджет будет выглядеть на рабочем столе.',
      ),
    );

    const paletteNow = () => {
      const base = resolvePalette(this.widgetLook.theme, this.store.get().theme);
      return { ...base, accent: this.widgetLook.accent || base.accent };
    };
    const rgba = (hex: string, alpha: number) => {
      const h = hex.replace('#', '');
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    };

    const previewCard = h('div', { class: 'widget-look__card' });
    const previewBadge = h('span', { class: 'widget-look__badge' }, route?.number ?? '50');
    const previewTitle = h('span', { class: 'widget-look__title' }, cfg.stop || 'Остановка');
    const previewTime = h('span', { class: 'widget-look__time' }, 'через 4 мин');
    const previewClock = h('span', { class: 'widget-look__clock' }, 'в 12:44');
    const previewSub = h('span', { class: 'widget-look__sub' }, 'борт 1234 · едет к «Садовая ул.» · через 3 остановки');
    previewCard.append(
      h('span', { class: 'widget-look__row' }, previewBadge, previewTitle),
      h('span', { class: 'widget-look__row widget-look__row--time' }, previewTime, previewClock),
      previewSub,
    );
    const previewWall = h(
      'div',
      { class: 'widget-look__wall' },
      previewCard,
      h('div', { class: 'widget-look__hint' }, 'обои телефона просвечивают сквозь плашку'),
    );
    lookCard.append(previewWall);

    const themeChips: HTMLButtonElement[] = [];
    const alphaChips: HTMLButtonElement[] = [];
    const accentChips: HTMLButtonElement[] = [];

    const paintLook = () => {
      const p = paletteNow();
      const a = this.widgetLook.alpha / 100;
      previewCard.style.background = rgba(p.bg, a);
      previewCard.style.borderColor = rgba(p.line, Math.min(1, a + 0.15));
      previewCard.style.color = p.ink;
      previewTitle.style.color = p.ink;
      previewTime.style.color = p.accent;
      previewClock.style.color = p.ink;
      previewSub.style.color = p.muted;
      previewBadge.style.background = KIND_COLOR[route?.kind ?? 'bus'];
      for (const [chip, id] of themeChips.map((c, i) => [c, WIDGET_THEMES[i].id] as const)) {
        chip.classList.toggle('chip--active', this.widgetLook.theme === id);
      }
      for (const [chip, value] of alphaChips.map((c, i) => [c, WIDGET_ALPHAS[i]] as const)) {
        chip.classList.toggle('chip--active', this.widgetLook.alpha === value);
      }
      for (const [chip, value] of accentChips.map((c, i) => [c, WIDGET_ACCENTS[i].color] as const)) {
        chip.classList.toggle('chip--active', this.widgetLook.accent === value);
      }
      for (const [chip, value] of fontChips.map((c, i) => [c, WIDGET_FONTS[i].value] as const)) {
        chip.classList.toggle('chip--active', this.widgetLook.font === value);
      }
    };

    const themeRow = h('div', { class: 'chip-row chip-row--wrap', style: { marginTop: '10px' } });
    for (const t of WIDGET_THEMES) {
      const chip = h('button', {
        class: 'chip',
        type: 'button',
        onClick: () => {
          this.widgetLook = { ...this.widgetLook, theme: t.id };
          paintLook();
          this.applyWidgetLook();
        },
      }, t.label) as HTMLButtonElement;
      themeChips.push(chip);
      themeRow.append(chip);
    }
    lookCard.append(h('div', { class: 'card__hint', style: { marginTop: '12px' } }, 'Тема'), themeRow);

    const alphaRow = h('div', { class: 'chip-row chip-row--wrap', style: { marginTop: '8px' } });
    for (const value of WIDGET_ALPHAS) {
      const chip = h('button', {
        class: 'chip',
        type: 'button',
        onClick: () => {
          this.widgetLook = { ...this.widgetLook, alpha: value };
          paintLook();
          this.applyWidgetLook();
        },
      }, `${value}%`) as HTMLButtonElement;
      alphaChips.push(chip);
      alphaRow.append(chip);
    }
    lookCard.append(h('div', { class: 'card__hint', style: { marginTop: '10px' } }, 'Прозрачность плашки'), alphaRow);

    const accentRow = h('div', { class: 'chip-row chip-row--wrap', style: { marginTop: '8px' } });
    for (const a of WIDGET_ACCENTS) {
      const chip = h(
        'button',
        {
          class: 'chip chip--accent',
          type: 'button',
          onClick: () => {
            this.widgetLook = { ...this.widgetLook, accent: a.color };
            paintLook();
            this.applyWidgetLook();
          },
        },
        a.color ? h('span', { class: 'chip__dot', style: { background: a.color } }) : null,
        a.label,
      ) as HTMLButtonElement;
      accentChips.push(chip);
      accentRow.append(chip);
    }
    lookCard.append(h('div', { class: 'card__hint', style: { marginTop: '10px' } }, 'Акцент: время и точка машины'), accentRow);

    // Размер текста виджета — отдельная настройка, не связанная с приложением.
    const fontRow = h('div', { class: 'chip-row chip-row--wrap', style: { marginTop: '8px' } });
    const fontChips: HTMLButtonElement[] = [];
    for (const f of WIDGET_FONTS) {
      const chip = h(
        'button',
        {
          class: 'chip',
          type: 'button',
          onClick: () => {
            this.widgetLook = { ...this.widgetLook, font: f.value };
            paintLook();
            this.applyWidgetLook();
          },
        },
        `${f.label} · ${f.value}%`,
      ) as HTMLButtonElement;
      fontChips.push(chip);
      fontRow.append(chip);
    }
    lookCard.append(h('div', { class: 'card__hint', style: { marginTop: '10px' } }, 'Размер текста виджета'), fontRow);
    paintLook();
    body.append(lookCard);

    // ---- Итог ----
    const ready = !!cfg.routeId && !!cfg.stop;
    const finalCard = h('div', { class: 'card' });
    finalCard.append(h('div', { class: 'row__title' }, ready ? `Виджет: ${route?.number ?? ''} · ${cfg.stop}` : 'Что будет на виджете'));
    finalCard.append(
      h(
        'div',
        { class: 'card__hint', style: { marginTop: '4px' } },
        ready
          ? `Направление к «${terminus}». Виджет покажет, где машина сейчас, через сколько остановок будет у вас, время прибытия и погоду.`
          : 'Выберите маршрут, направление и остановку — кнопка ниже станет активной.',
      ),
    );
    // Размер плашки: три варианта, чтобы виджет не занимал пол-экрана.
    const sizes: { id: 'compact' | 'normal' | 'full'; label: string; hint: string }[] = [
      { id: 'compact', label: 'компактный', hint: '1–2 клетки: маршрут, время, где машина' },
      { id: 'normal', label: 'обычный', hint: '2 клетки: шкала из пяти остановок, ваша — в середине' },
      { id: 'full', label: 'подробный', hint: '3 клетки: шкала из девяти остановок — видно весь перегон' },
    ];
    const sizeRow = h(
      'div',
      { class: 'chip-row chip-row--wrap', style: { marginTop: '10px' } },
      ...sizes.map((item) =>
        h(
          'button',
          {
            class: `chip${this.widgetSize === item.id ? ' chip--active' : ''}`,
            type: 'button',
            title: item.hint,
            onClick: () => {
              this.widgetSize = item.id;
              try {
                localStorage.setItem('busbus.widget.size', item.id);
              } catch {
                /* приватный режим */
              }
              this.renderSheet();
            },
          },
          item.label,
        ),
      ),
    );
    // Плашки на столе: у каждой может быть своя остановка. Выбранная плашка
    // получает настройку, «новая» — добавляет ещё одну на рабочий стол.
    const placed = this.placedWidgets();
    if (this.widgetTarget && !placed.some((w) => w.id === this.widgetTarget)) this.widgetTarget = 0;
    const target = placed.find((w) => w.id === this.widgetTarget);
    if (android || placed.length) {
      const plateRow = h(
        'div',
        { class: 'chip-row chip-row--wrap', style: { marginTop: '8px' } },
        ...placed.map((w, i) =>
          h(
            'button',
            {
              class: `chip${this.widgetTarget === w.id ? ' chip--active' : ''}`,
              type: 'button',
              title: w.stop ? `${w.routeNumber || ''} ${w.stop}`.trim() : 'остановка не выбрана',
              onClick: () => {
                this.widgetTarget = w.id;
                this.renderSheet();
              },
            },
            `плашка ${i + 1}${w.stop ? ` · ${w.stop}` : ''}`,
          ),
        ),
        h(
          'button',
          {
            class: `chip${this.widgetTarget === 0 ? ' chip--active' : ''}`,
            type: 'button',
            onClick: () => {
              this.widgetTarget = 0;
              this.renderSheet();
            },
          },
          placed.length ? '＋ ещё плашка' : '＋ новая плашка',
        ),
      );
      finalCard.append(
        h('div', { class: 'card__hint', style: { marginTop: '12px' } }, 'Плашки на рабочем столе'),
        plateRow,
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '6px' } },
          target
            ? `Плашка ${placed.indexOf(target) + 1} получит эту остановку — остальные не изменятся. У каждой плашки своя: можно смотреть две сразу.`
            : 'У каждой плашки может быть своя остановка — добавьте вторую и настройте её отдельно.',
        ),
      );
    }

    finalCard.append(
      h('div', { class: 'card__hint', style: { marginTop: '12px' } }, 'Размер плашки на рабочем столе'),
      sizeRow,
      h('div', { class: 'card__hint', style: { marginTop: '6px' } }, sizes.find((x) => x.id === this.widgetSize)?.hint ?? ''),
    );

    finalCard.append(
      h(
        'button',
        {
          class: `btn btn--block${ready ? '' : ' btn--disabled'}`,
          type: 'button',
          'aria-disabled': ready ? 'false' : 'true',
          style: { marginTop: '12px' },
          onClick: () => {
            if (!ready) {
              this.toast(!cfg.routeId ? 'Сначала выберите маршрут' : 'Теперь выберите остановку');
              return;
            }
            this.saveWidget();
          },
        },
        ready
          ? target
            ? `Сохранить в плашку ${placed.indexOf(target) + 1}`
            : `Добавить виджет · ${sizes.find((x) => x.id === this.widgetSize)?.label ?? 'обычный'}`
          : 'Выберите маршрут, направление и остановку',
      ),
    );
    const current = this.widgetSaved ?? saved;
    if (current) {
      finalCard.append(h('div', { class: 'settings-note', style: { marginTop: '10px' } }, `Сохранено: ${current}`));
      finalCard.append(
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '4px' } },
          android
            ? 'Виджет, который уже лежит на столе, обновится сам — заново добавлять не нужно.'
            : 'Настройка запомнится, когда откроете приложение для Android.',
        ),
      );
    }
    body.append(finalCard);

    if (!android) {
      body.append(
        h(
          'div',
          { class: 'settings-note' },
          'Виджет доступен в приложении для Android: в браузере рабочий стол телефона виджеты не показывает. Настройка сохранится и после установки APK.',
        ),
      );
    }

    return [
      h(
        'div',
        { class: 'sheet__head' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Назад', onClick: () => this.goBack() }, '‹'),
        h(
          'div',
          { class: 'row__grow' },
          h('h2', { class: 'sheet__title' }, 'Виджет'),
          h('div', { class: 'sheet__sub' }, 'Маршрут → направление → остановка'),
        ),
      ),
      body,
    ];
  }

  /** Последняя сохранённая настройка — показываем её прямо на экране. */
  private widgetSaved: string | null = null;

  /**
   * Список плашек кэшируется.
   *
   * Экран виджета перерисовывается на каждый ввод в поиске остановки, а
   * запрос списка — это обращение к системному AppWidgetManager. Дёргать его
   * на каждую букву незачем: кэш сбрасывается при входе на экран и после
   * сохранения настройки.
   */
  private widgetPlacedCache: WidgetPlaced[] | null = null;

  /** Плашки, которые уже лежат на столе: id, размер и их остановки. */
  private placedWidgets(): WidgetPlaced[] {
    if (this.widgetPlacedCache) return this.widgetPlacedCache;
    const list = this.readPlacedWidgets();
    this.widgetPlacedCache = list;
    return list;
  }

  private readPlacedWidgets(): WidgetPlaced[] {
    const bridge = (window as unknown as { BusBusWidget?: { widgets?: () => string } }).BusBusWidget;
    try {
      const raw = bridge?.widgets?.();
      const list = raw
        ? (JSON.parse(raw) as { id?: number; size?: string; stop?: string; routeNumber?: string; dirLabel?: string }[])
        : [];
      return list
        .filter((w) => typeof w.id === 'number' && (w.id as number) > 0)
        .map((w) => ({
          id: w.id as number,
          size: w.size ?? 'normal',
          stop: w.stop ?? '',
          routeNumber: w.routeNumber ?? '',
          dirLabel: w.dirLabel ?? '',
        }));
    } catch {
      return [];
    }
  }

  /** Что уже настроено в виджете — по данным нативной части (если она есть). */
  private savedWidget(): string | null {
    const bridge = (window as unknown as { BusBusWidget?: { current?: () => string } }).BusBusWidget;
    try {
      const raw = bridge?.current?.();
      if (!raw) return null;
      const cfg = JSON.parse(raw) as { stop?: string; routeNumber?: string; dirLabel?: string };
      if (!cfg.stop || !cfg.routeNumber) return null;
      return `${cfg.routeNumber} · ${cfg.stop}${cfg.dirLabel ? ` · к «${cfg.dirLabel}»` : ''}`;
    } catch {
      return null;
    }
  }

  /**
   * Сохранить настройку виджета и попросить Android добавить его на стол.
   * В вебе настройка просто запоминается — она пригодится после установки.
   */
  /** Текущее оформление виджета — в том виде, в каком его ждёт APK. */
  private widgetLookPayload(): Record<string, string | number> {
    const base = resolvePalette(this.widgetLook.theme, this.store.get().theme);
    return {
      theme: this.widgetLook.theme,
      alpha: this.widgetLook.alpha,
      bg: base.bg,
      ink: base.ink,
      muted: base.muted,
      line: base.line,
      accent: this.widgetLook.accent || base.accent,
      font: this.widgetLook.font,
    };
  }

  /** Отправить оформление в нативный виджет: не требует выбранной остановки. */
  private applyWidgetLook(): void {
    try {
      localStorage.setItem(WIDGET_LOOK_KEY, JSON.stringify(this.widgetLook));
    } catch {
      /* приватный режим — не критично */
    }
    const bridge = (window as unknown as { BusBusWidget?: { look?: (json: string) => string } }).BusBusWidget;
    if (!bridge?.look) return;
    try {
      bridge.look(JSON.stringify(this.widgetLookPayload()));
    } catch {
      /* старый APK без метода — применится при сохранении виджета */
    }
  }

  private saveWidget(): void {
    const cfg = this.widgetCfg;
    const route = this.routes.find((r) => r.id === cfg.routeId);
    if (!route || !cfg.stop) return;
    const entry = krkCatalogEntry(route.id);
    const dirStops = entry?.stops[cfg.direction] ?? [];
    const terminus = entry?.directions?.[cfg.direction]?.last || dirStops[dirStops.length - 1]?.name || '';
    const payload = {
      // id > 0 — настройка конкретной плашки на столе, иначе общая (её
      // подхватит та плашка, которую добавят следующей).
      ...(this.widgetTarget > 0 ? { id: this.widgetTarget } : {}),
      stop: cfg.stop,
      regnum: cfg.regnum,
      routeId: route.id,
      routeNumber: route.number,
      kind: route.kind,
      query: krkQueryOf(route.number, route.kind),
      direction: cfg.direction,
      dirLabel: terminus,
      title: `${route.number} · ${cfg.stop}`,
      ...this.widgetLookPayload(),
    };
    const bridge = (window as unknown as {
      BusBusWidget?: { configure?: (json: string) => string; pin?: (size?: string) => boolean };
    }).BusBusWidget;
    if (!bridge?.configure) {
      // Старый APK без моста: нельзя делать вид, что настройка сохранена.
      this.toast('Этот APK не умеет виджет — обновите приложение');
      return;
    }
    const label = `${route.number} · ${cfg.stop}${terminus ? ` · к «${terminus}»` : ''}`;
    try {
      const res = bridge.configure(JSON.stringify(payload));
      if (res && res !== 'ok') {
        this.toast(res);
        return;
      }
      this.widgetSaved = label;
      try {
        localStorage.setItem('busbus.widget', JSON.stringify(payload));
      } catch {
        /* приватный режим — не критично */
      }
      this.widgetPlacedCache = null;
      if (this.widgetTarget > 0) {
        // Плашка уже на столе — добавлять вторую не нужно, только переписать её.
        this.toast('Плашка обновлена');
      } else {
        const pinned = bridge.pin?.(this.widgetSize);
        this.toast(pinned ? 'Виджет добавлен на рабочий стол' : 'Настройка сохранена');
      }
    } catch (e) {
      this.toast(`Виджет: ${(e as Error).message}`);
    }
    this.renderSheet();
  }

  // ---------- экран «Маршрут» ----------

  private renderRoutePanel(): HTMLElement[] {
    const route = this.selected.route!;
    const body = h('div', { class: 'sheet__body' });

    if (this.vehiclesStatus === 'error') {
      body.append(
        emptyState('📡', 'Нет связи с источником', this.vehiclesError ?? 'Проверьте интернет или включите демо-режим'),
        h(
          'div',
          { class: 'sheet__actions' },
          h('button', { class: 'btn btn--block', type: 'button', onClick: () => void this.refresh(true) }, 'Повторить'),
          // Без сети живой режим показывать нечего — предлагаем демо, а не
          // оставляем человека с пустым экраном и советом «проверьте интернет».
          this.store.get().mode === 'live'
            ? h('button', {
                class: 'btn btn--block',
                type: 'button',
                onClick: () => void this.setMode('demo'),
              }, 'Включить демо без сети')
            : null,
        ),
      );
    }

    // Настройка «обратные автобусы»: схема, счётчик и карточка машины должны
    // показывать один и тот же набор, поэтому фильтруем здесь, а не в lineView.
    const dirVehicles = this.visibleVehicles();
    const otherWayHidden = !this.store.get().showReturn && this.vehicles.length > dirVehicles.length;
    if (this.vehiclesStatus === 'ok' && !dirVehicles.length) {
      const demo = this.store.get().mode === 'demo';
      body.append(
        otherWayHidden
          // Машины есть, но все идут обратно, а показывать обратные выключено:
          // нельзя писать «машин нет» — это неправда, и человек не поймёт, куда они делись.
          ? noteCard(
              '↩',
              'В эту сторону машин нет',
              `Сейчас ${this.vehicles.length} ${plural(this.vehicles.length, 'машина идёт', 'машины идут', 'машин идут')} в обратную сторону. Включите «Обратные автобусы» в настройках или переключите направление.`,
            )
          : noteCard(
              '🌙',
              demo ? 'Машины ещё не выехали' : 'Машин на маршруте сейчас нет',
              demo
                ? 'Симуляция ещё не поставила машину на этот маршрут — обновите ⟳.'
                : this.staleSince
                  ? 'Штатно портал фиксирует машины с началом движения — обычно с 5–6 утра. Остановки и маршруты доступны всегда.'
                  : 'Так бывает ночью или когда маршрут не обслуживается.',
            ),
      );
    } else if (this.staleSince && Date.now() - this.staleSince > 25 * 60_000) {
      // веб читает срез: если CI не обновил его вовремя, честно предупреждаем
      body.append(
        noteCard(
          '⏳',
          `Данные от ${timeText(this.staleSince)}`,
          'Срез давно не обновлялся: машины могли переехать. Потяните ⟳ или обновите страницу.',
        ),
      );
    }
    if (this.stopsLoading && !this.stops.length) {
      body.append(h('div', { class: 'skeleton', style: { margin: '10px 4px' } }), h('div', { class: 'skeleton', style: { margin: '10px 4px', width: '70%' } }));
    } else {
      body.append(
        lineView({
          stops: this.stops,
          vehicles: dirVehicles,
          direction: this.direction,
          directionCount: 2,
          onDirection: (dir) => {
            if (this.direction === dir) return;
            const current = this.selected.route;
            if (current) this.setDirection(current.id, dir);
            this.stops = [];
            if (current) void this.loadStops(current);
            this.renderSheet();
          },
          onStop: (stop) => void this.openStopBoard(stop),
          onVehicle: (v) => {
            this.selectedVehicleId = v.id;
            this.view = 'vehicle';
            this.renderSheet();
            this.pushScreen();
          },
          selectedVehicleId: this.selectedVehicleId,
          from: route.from ?? '',
          to: route.to ?? route.number,
          dirTo: lastStopName(route.id, 'A') ?? route.to ?? '',
          dirFrom: lastStopName(route.id, 'B') ?? route.from ?? '',
        }),
      );
    }

    body.append(
      h(
        'div',
        { class: 'sheet__foot' },
        this.footText(),
        this.provider.mode === 'demo' ? h('span', { class: 'badge badge--demo', style: { marginLeft: '8px' } }, 'демо') : null,
      ),
    );
    return [body];
  }

  private renderVehiclePanel(): HTMLElement[] {
    const body = h('div', { class: 'sheet__body' });
    const v = this.vehicles.find((x) => x.id === this.selectedVehicleId);
    if (!v) return [body];
    // Остановки на экране — в терминах выбранного направления; для машины,
    // идущей обратно, берём зеркальный индекс, иначе подпись «подъезжает к»
    // покажет остановку с другого конца маршрута.
    const list = this.stops;
    const otherWay = v.direction !== this.direction;
    const idx = otherWay ? Math.max(0, list.length - v.stopIndex) : v.stopIndex;
    const next = list[Math.min(idx, list.length - 1)];
    body.append(
      h('div', { class: 'sheet__head', style: { padding: '0 4px 8px' } },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Назад', onClick: () => this.goBack() }, '‹'),
        h('div', { class: 'row__grow' }, h('h2', { class: 'sheet__title' }, 'Машина на линии')),
      ),
      vehicleCard(v, next?.name, () => next && void this.openStopBoard(next)),
    );
    return [body];
  }

  // ---------- остановки и табло ----------

  /**
   * Определить позицию и найти остановки рядом.
   *
   * Точные координаты остановок берутся из вшитого каталога (OSM), а геолокация
   * нужна только для своей точки — поэтому после первого определения поиск
   * работает мгновенно и без сети.
   */
  locateNearby(): void {
    if (!hasGeoData()) {
      this.near = { status: 'error', stops: [], error: 'В этой сборке нет координат остановок.' };
      this.renderSheet();
      return;
    }
    const geoApi = navigator.geolocation;
    if (!geoApi) {
      this.near = {
        status: 'error',
        stops: [],
        error: 'Телефон не отдаёт геолокацию. Проверьте, что включён GPS и разрешён доступ для KrasBus.',
      };
      this.renderSheet();
      return;
    }
    this.near = { status: 'locating', stops: [] };
    this.renderSheet();
    geoApi.getCurrentPosition(
      (pos) => {
        const radius = this.store.get().nearRadiusM;
        this.near = {
          status: 'ok',
          stops: nearestStops(pos.coords.latitude, pos.coords.longitude, radius),
          // Точность на глаз полезна: по ней видно, почему остановки «прыгают»
          error: pos.coords.accuracy ? `точность ±${Math.round(pos.coords.accuracy)} м` : undefined,
          at: Date.now(),
        };
        this.renderSheet();
      },
      (err) => {
        const message =
          err.code === err.PERMISSION_DENIED
            ? 'Доступ к геолокации запрещён. Разрешите его в настройках телефона для KrasBus.'
            : err.code === err.POSITION_UNAVAILABLE
              ? 'Позиция недоступна: включите GPS или выйдите на улицу.'
              : 'Не удалось определить позицию — попробуйте ещё раз.';
        this.near = { status: 'error', stops: [], error: message };
        this.renderSheet();
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 60000 },
    );
  }

  private async loadCityStops(): Promise<void> {
    if (this.stopsLoaded) return;
    try {
      this.cityStops = (await this.provider.stops?.()) ?? [];
      this.stopsLoaded = true;
    } catch {
      this.cityStops = [];
    }
    this.renderSheet();
  }

  private renderStopsPanel(): HTMLElement[] {
    const q = this.selected.query.toLowerCase().trim();
    const body = h('div', { class: 'sheet__body' });
    body.append(...this.nearbyCard());
    const list = this.cityStops.filter((s) => !q || s.name.toLowerCase().includes(q));
    if (!this.cityStops.length) {
      body.append(emptyState('⏳', 'Собираем остановки…', 'Список берётся из всех маршрутов города'));
    } else if (!list.length) {
      body.append(emptyState('🔍', 'Остановка не найдена', 'Попробуйте другое название'));
    } else {
      body.append(h('div', { class: 'section-title' }, `Остановки · ${this.cityStops.length}${q ? ` · найдено ${list.length}` : ''}`));
      // Показываем весь список: раньше он обрезался на 120 из 724, и остановки
      // «пропадали» без всякой подсказки
      const starred = this.store.get().starredStops;
      body.append(
        ...list.map((s) =>
          stopRow(s, () => void this.openStopBoard(s), {
            starred: starred.includes(s.name),
            onStar: () => {
              this.store.toggleStarredStop(s.name);
              this.renderSheet();
            },
          }),
        ),
      );
    }
    return [body];
  }

  /** Выбранная сторона остановки (номер точки в реестре портала). */
  private boardSide: number | null = null;

  /** Поиск остановок рядом: состояние геолокации и найденные остановки. */
  private near: {
    status: 'idle' | 'locating' | 'ok' | 'error';
    stops: NearStop[];
    error?: string;
    at?: number;
  } = { status: 'idle', stops: [] };

  /** Последний проверенный релиз и состояние установки обновления. */
  private update: {
    status: 'idle' | 'checking' | 'ready' | 'current' | 'error' | 'downloading';
    release?: ReleaseInfo;
    progress?: number;
    message?: string;
  } = { status: 'idle' };

  /**
   * Карточка «Рядом со мной» на вкладке остановок.
   *
   * Геолокация спрашивается только по нажатию: приложение не трогает GPS
   * само, без спроса.
   */
  private nearbyCard(): HTMLElement[] {
    const near = this.near;
    const radius = this.store.get().nearRadiusM;
    const card = h('div', { class: 'card' });
    const head = h('div', { class: 'row__title' }, 'Остановки рядом');
    const hint = h(
      'div',
      { class: 'card__hint', style: { marginTop: '4px' } },
      near.status === 'locating'
        ? 'Определяю позицию…'
        : near.status === 'error'
          ? (near.error ?? 'Не удалось определить позицию.')
          : near.status === 'ok'
            ? near.stops.length
              ? `Найдено ${near.stops.length} в радиусе ${radius} м${near.error ? ` · ${near.error}` : ''}`
              : `В радиусе ${radius} м остановок нет — увеличьте радиус или посмотрите весь список ниже.`
            : 'Нажмите кнопку — приложение определит, где вы, и покажет ближайшие остановки.',
    );
    const actions = h('div', { class: 'chip-row chip-row--wrap', style: { marginTop: '10px' } });
    actions.append(
      h(
        'button',
        {
          class: 'btn btn--sm',
          type: 'button',
          onClick: () => this.locateNearby(),
        },
        near.status === 'locating' ? 'Определяю…' : near.status === 'ok' ? 'Обновить позицию' : 'Рядом со мной',
      ),
    );
    for (const r of NEAR_RADII) {
      actions.append(
        h(
          'button',
          {
            class: `chip${radius === r ? ' chip--active' : ''}`,
            type: 'button',
            onClick: () => {
              this.store.set({ nearRadiusM: r });
              // Радиус меняет только выборку — позицию заново не спрашиваем
              if (near.status === 'ok') this.locateNearby();
              else this.renderSheet();
            },
          },
          `${r} м`,
        ),
      );
    }
    if (near.status === 'ok') {
      actions.append(
        h(
          'button',
          {
            class: 'chip',
            type: 'button',
            onClick: () => {
              this.near = { status: 'idle', stops: [] };
              this.renderSheet();
            },
          },
          'Скрыть',
        ),
      );
    }
    card.append(head, hint, actions);

    const out: HTMLElement[] = [h('div', { class: 'section-title', style: { paddingTop: '2px' } }, 'Поиск'), card];
    if (near.status === 'ok' && near.stops.length) {
      out.push(
        h(
          'div',
          { class: 'list' },
          ...near.stops.map((item) =>
            h(
              'button',
              {
                class: 'row',
                type: 'button',
                onClick: () => {
                  const stop = this.cityStops.find((s) => s.name === item.name) ?? ({ id: `stop:${item.name}`, name: item.name } as Stop);
                  void this.openStopBoard(stop);
                },
              },
              h(
                'div',
                { class: 'row__grow' },
                h('div', { class: 'row__title' }, item.name),
                h('div', { class: 'row__sub' }, `${formatDistance(item.meters)} · пешком ~${walkMinutes(item.meters)} мин`),
              ),
              h('div', { class: 'row__value' }, 'табло →'),
            ),
          ),
        ),
      );
    }
    return out;
  }

  /**
   * Список остановок в том же порядке, что и на вкладке: по нему листаем
   * табло вбок, не возвращаясь к списку.
   */
  private stopOrder(): Stop[] {
    const q = this.selected.query.toLowerCase().trim();
    const list = this.cityStops.filter((s) => !q || s.name.toLowerCase().includes(q));
    return list.length ? list : this.cityStops;
  }

  /** Соседняя остановка по списку: −1 — предыдущая, +1 — следующая. */
  private stepStop(delta: number): void {
    if (!this.board) return;
    const list = this.stopOrder();
    if (list.length < 2) return;
    let index = list.findIndex((s) => s.name === this.board!.stopName);
    if (index < 0) index = this.cityStops.findIndex((s) => s.name === this.board!.stopName);
    const next = index + delta;
    if (index < 0 || next < 0 || next >= list.length) return;
    void this.openStopBoard(list[next], false);
  }

  private async openStopBoard(stop: RouteStop | Stop, pushHistory = true): Promise<void> {
    const name = stop.name;
    const full: Stop | undefined = 'routes' in stop
      ? stop
      : this.cityStops.find((s) => s.name === name) ??
        ({ id: `stop:${name}`, name } as Stop);
    if (!full) return;
    this.tab = 'stops';
    this.renderTabbar();
    this.board = { stopId: full.id, stopName: full.name, entries: [], fetchedAt: Date.now() };
    // Каждое открытие начинается с той стороны, куда раньше придёт машина
    this.boardSide = null;
    this.boardLoading = true;
    this.renderTopbar();
    this.renderSheet();
    if (pushHistory) this.pushScreen();
    try {
      if (this.provider.stopBoard) this.board = await this.provider.stopBoard(full);
    } catch (e) {
      this.toast(`Табло: ${(e as Error).message}`);
    } finally {
      this.boardLoading = false;
      this.renderSheet();
    }
  }

  private renderBoardPanel(): HTMLElement[] {
    const board = this.board!;
    const routesHere = this.routes.filter((r) => {
      const entry = krkCatalogEntry(r.id);
      return !!entry && Object.values(entry.stops).some((list) => list.some((s) => s.name === board.stopName));
    });
    const body = h('div', { class: 'sheet__body' });
    let sideLabel: string | undefined;
    if (this.boardLoading) {
      body.append(h('div', { class: 'skeleton', style: { margin: '10px 4px' } }), h('div', { class: 'skeleton', style: { margin: '10px 4px', width: '70%' } }));
    } else {
      // Сторона остановки: табло показывает только ту, где стоит человек.
      // Стороны различаем по номеру точки в реестре портала, а подписываем
      // типовой следующей остановкой — «ул. Сергея Лазо» против «3-й микрорайон».
      const sides = krkStopSides(board.stopName);
      const counts = new Map<number, number>();
      for (const e of board.entries) {
        if (e.side !== undefined) counts.set(e.side, (counts.get(e.side) ?? 0) + 1);
      }
      // Показываем все стороны остановки, даже если на них пока никто не едет:
      // иначе человек не найдёт свою сторону и решит, что табло врёт
      const tabs = sides.slice().sort((a, b) => (counts.get(b.regnum) ?? 0) - (counts.get(a.regnum) ?? 0));
      // Переключатель имеет смысл, только если стороны различимы по подписи
      const distinct = new Set(tabs.map((side) => side.label)).size === tabs.length;
      const showSwitch = tabs.length > 1 && distinct;
      const soonest = board.entries.find((e) => e.side !== undefined)?.side;
      const activeSide = showSwitch
        ? (tabs.some((t) => t.regnum === this.boardSide) ? this.boardSide : soonest ?? tabs[0].regnum)
        : null;
      if (showSwitch) {
        body.append(
          stopSideSwitch(
            tabs.map((side) => ({ regnum: side.regnum, label: side.label, count: counts.get(side.regnum) ?? 0 })),
            activeSide,
            (regnum) => {
              if (this.boardSide === regnum) return;
              this.boardSide = regnum;
              this.renderSheet();
            },
          ),
        );
      }
      // Прибытия без распознанной стороны не прячем: лучше показать лишнее,
      // чем скрыть машину, которая на самом деле подходит
      const shown = showSwitch
        ? board.entries.filter((e) => e.side === undefined || e.side === activeSide)
        : board.entries;
      const activeTab = tabs.find((side) => side.regnum === activeSide);
      sideLabel = activeTab?.label;
      const demoHint = 'На этой остановке пока нет машин в симуляции — ниже маршруты, которые через неё ходят.';
      const emptyHint =
        showSwitch && activeTab
          ? `На эту сторону сейчас ничего не едет. Выберите другую сторону выше — там ${board.entries.length} ${plural(board.entries.length, 'прибытие', 'прибытия', 'прибытий')}.`
          : this.store.get().mode === 'demo' && !this.demoMirrors()
            ? demoHint
            : 'Прогнозы появляются с первыми машинами — обычно к 5–6 утра. Ниже — маршруты через остановку.';
      body.append(stopBoardView({ ...board, entries: shown }, (routeId) => {
        const route = this.routes.find((r) => r.id === routeId);
        if (route) {
          this.board = null;
          void this.selectRoute(route);
        }
      }, emptyHint));
    }
    if (routesHere.length) {
      body.append(h('div', { class: 'section-title' }, 'Маршруты через остановку'));
      body.append(
        h('div', { class: 'route-grid' },
          ...routesHere.map((r) => routeTile(r, false, () => {
            this.board = null;
            void this.selectRoute(r);
          })),
        ),
      );
    }
    // Листание остановок прямо в окне табло: соседние остановки — стрелками
    // и свайпом вбок, возвращаться к списку для этого не нужно.
    const order = this.stopOrder();
    let position = order.findIndex((s) => s.name === board.stopName);
    if (position < 0) position = this.cityStops.findIndex((s) => s.name === board.stopName);
    const canPrev = position > 0;
    const canNext = position >= 0 && position < order.length - 1;
    const nav = h(
      'div',
      { class: 'board-nav' },
      h(
        'button',
        {
          class: 'icon-btn icon-btn--sm',
          type: 'button',
          'aria-label': 'Предыдущая остановка',
          disabled: canPrev ? undefined : 'disabled',
          onClick: () => this.stepStop(-1),
        },
        '‹',
      ),
      h(
        'button',
        {
          class: 'icon-btn icon-btn--sm',
          type: 'button',
          'aria-label': 'Следующая остановка',
          disabled: canNext ? undefined : 'disabled',
          onClick: () => this.stepStop(1),
        },
        '›',
      ),
    );
    const counter = position >= 0 && order.length ? ` · остановка ${position + 1} из ${order.length}` : '';
    const swipe = (e: TouchEvent) => {
      const touch = e.changedTouches && e.changedTouches[0];
      const start = (e.currentTarget as HTMLElement & { __t0?: { x: number; y: number } }).__t0;
      if (!touch) return;
      if (e.type === 'touchstart') {
        (e.currentTarget as HTMLElement & { __t0?: { x: number; y: number } }).__t0 = {
          x: touch.clientX,
          y: touch.clientY,
        };
        return;
      }
      if (!start) return;
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      // Свайп вбок, а не прокрутка: по вертикали человек листает табло.
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      this.stepStop(dx < 0 ? 1 : -1);
    };
    body.addEventListener('touchstart', swipe, { passive: true });
    body.addEventListener('touchend', swipe, { passive: true });

    return [
      h(
        'div',
        { class: 'sheet__head' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Назад', onClick: () => this.goBack() }, '‹'),
        h(
          'div',
          { class: 'row__grow' },
          h('h2', { class: 'sheet__title' }, board.stopName),
          h(
            'div',
            { class: 'sheet__sub' },
            `${sideLabel ? `Табло · в сторону ${sideLabel}` : 'Остановочное табло'}${counter} · листайте‹›`,
          ),
        ),
        nav,
      ),
      body,
    ];
  }

  // ---------- настройки ----------

  /**
   * Журнал в настройках: сколько записей, последние строки и кнопки.
   *
   * Нужен ровно для одного: когда приложение говорит «нет связи», а сайт
   * открывается, — выгрузить файл и переслать его, вместо объяснений словами.
   */
  private renderJournalCard(): HTMLElement[] {
    const counts = journalCounts();
    const last = journalList().slice(-4).reverse();
    const levelName: Record<string, string> = { error: 'ошибка', warn: 'внимание', info: 'инфо' };
    return [
      h(
        'div',
        { class: 'card', 'data-journal': '1' },
        h('div', { class: 'row__title' }, 'Журнал связи и ошибок'),
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '4px' } },
          'Пишем каждый сбой: не дошёл запрос к порталу, пропала погода, не открылся экран. Пока приложение открыто, раз в две минуты проверяем сам источник — по журналу видно, виноват сайт или приложение. Хранится только на телефоне.',
        ),
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '6px' } },
          counts.total
            ? `Записей: ${counts.total} · ошибок: ${counts.errors} · последняя: ${journalTime(counts.last!.at)}`
            : 'Пока пусто — сбоев не было.',
        ),
        last.length
          ? h(
              'div',
              { class: 'journal' },
              ...last.map((e) =>
                h(
                  'div',
                  { class: `journal__line journal__line--${e.level}` },
                  h('span', { class: 'journal__time' }, journalTime(e.at)),
                  h(
                    'span',
                    { class: 'journal__text' },
                    `${levelName[e.level] ?? e.level} · ${e.scope}: ${e.text}${e.repeat && e.repeat > 1 ? ` ×${e.repeat}` : ''}`,
                  ),
                ),
              ),
            )
          : null,
        h(
          'div',
          { class: 'chip-row chip-row--wrap', style: { marginTop: '10px' } },
          h('button', { class: 'btn btn--sm', type: 'button', onClick: () => void this.shareJournal() }, '📄 Выгрузить файл'),
          h('button', { class: 'btn btn--sm', type: 'button', onClick: () => void this.copyJournal() }, 'Скопировать'),
          h('button', { class: 'btn btn--sm', type: 'button', onClick: () => void this.probeNow() }, 'Проверить связь'),
          h('button', { class: 'btn btn--sm', type: 'button', onClick: () => this.clearJournal() }, 'Очистить'),
        ),
      ),
    ];
  }

  private renderSettingsPanel(): HTMLElement[] {
    const s = this.store.get();
    const body = h('div', { class: 'sheet__body' });
    body.append(h('div', { class: 'section-title', style: { paddingTop: '2px' } }, 'Данные'));
    body.append(
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'switch-row' },
          h(
            'div',
            { class: 'row__grow' },
            h('div', { class: 'row__title' }, s.mode === 'demo' ? 'Демо-режим' : 'Живые данные'),
            h('div', { class: 'card__hint' }, s.mode === 'demo' ? 'Симуляция движения, без сети' : CITY.sourceNote),
          ),
          h('div', {
            class: `switch${s.mode === 'demo' ? ' switch--on' : ''}`,
            role: 'switch',
            'aria-checked': s.mode === 'demo' ? 'true' : 'false',
            tabindex: '0',
            onClick: () => void this.setMode(s.mode === 'demo' ? 'live' : 'demo'),
          }),
        ),
        h('div', { class: 'settings-note' }, s.mode === 'demo' ? 'Выключите, чтобы видеть реальные автобусы.' : `Источник: ${CITY.sourceUrl}`),
      ),
    );
    body.append(
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'switch-row' },
          h(
            'div',
            { class: 'row__grow' },
            h('div', { class: 'row__title' }, 'Обратные автобусы'),
            h(
              'div',
              { class: 'card__hint' },
              s.showReturn
                ? 'На схеме видны машины обоих направлений'
                : 'Только машины выбранного направления',
            ),
          ),
          h('div', {
            class: `switch${s.showReturn ? ' switch--on' : ''}`,
            role: 'switch',
            'aria-checked': s.showReturn ? 'true' : 'false',
            tabindex: '0',
            onClick: () => {
              this.store.set({ showReturn: !s.showReturn });
              this.renderSheet();
            },
          }),
        ),
        h(
          'div',
          { class: 'settings-note' },
          'Выключите, если обратные машины мешают на схеме. Переключатель направления вверху работает как раньше.',
        ),
      ),
    );

    // Автообновление: общее для демо и живого режима, значение запоминается
    const sec = this.refreshSeconds();
    const preset = (value: number) =>
      h(
        'button',
        {
          class: `chip${sec === value ? ' chip--active' : ''}`,
          type: 'button',
          onClick: () => {
            this.store.set({ refreshSec: value });
            this.applyRefreshInterval();
            this.renderSheet();
          },
        },
        value === 0 ? 'выкл' : `${value} с`,
      );
    body.append(
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'row__title' }, 'Автообновление'),
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '4px' } },
          'Как часто обновлять машины и прогнозы на экране маршрута. По умолчанию: живой режим — 15 секунд, демо — 5.',
        ),
        h('div', { class: 'chip-row chip-row--wrap', style: { marginTop: '10px' } }, ...[0, 5, 10, 15, 30, 60].map(preset)),
        h(
          'div',
          { class: 'field', style: { marginTop: '10px' } },
          h('label', { class: 'field__label' }, 'Своё значение, секунд (1–600)'),
          h('input', {
            class: 'input',
            type: 'number',
            inputmode: 'numeric',
            min: '1',
            max: '600',
            value: sec > 0 ? String(sec) : '',
            placeholder: 'например 7',
            onBlur: (e: Event) => {
              const raw = (e.target as HTMLInputElement).value.trim();
              if (!raw) return;
              const next = normalizeRefreshSec(raw, this.refreshSeconds());
              this.store.set({ refreshSec: next });
              this.applyRefreshInterval();
              this.renderSheet();
              this.toast(next === 0 ? 'Автообновление выключено' : `Обновление раз в ${next} с`);
            },
          }),
          h('div', { class: 'card__hint' }, sec === 0 ? 'Сейчас автообновление выключено — работает кнопка ⟳.' : `Сейчас: каждые ${sec} с.`),
        ),
      ),
    );
    if (this.opts.platform === 'web') {
      body.append(
        h(
          'div',
          { class: 'card' },
          h('div', { class: 'row__title' }, 'Как веб получает данные'),
          h(
            'div',
            { class: 'card__hint', style: { marginTop: '4px' } },
            'Портал не отдаёт CORS-заголовки, поэтому по умолчанию сайт читает срез, который GitHub Actions собирает каждые 10 минут. Включите свой прокси ниже — и данные пойдут напрямую от портала, всегда свежие.',
          ),
          h(
            'div',
            { class: 'switch-row' },
            h('div', { class: 'row__grow' }, h('div', { class: 'row__title' }, 'Свой прокси вместо среза'), h('div', { class: 'card__hint' }, 'Прямые живые данные портала, без задержки среза')),
            h('div', {
              class: `switch${s.proxyEnabled ? ' switch--on' : ''}`,
              role: 'switch',
              tabindex: '0',
              onClick: () => {
                this.store.set({ proxyEnabled: !s.proxyEnabled });
                this.rebuildProvider();
                this.renderSheet();
              },
            }),
          ),
          h(
            'div',
            { class: 'field' },
            h('label', { class: 'field__label' }, 'Шаблон (вставьте {url})'),
            h('input', {
              class: 'input',
              value: s.proxyTemplate,
              placeholder: 'https://ваш-прокси/?url={url}',
              onBlur: (e: Event) => {
                this.store.set({ proxyTemplate: (e.target as HTMLInputElement).value.trim() });
                this.rebuildProvider();
                this.toast('Прокси сохранён');
              },
            }),
          ),
        ),
      );
    }
    // Виджет: настройка живёт в приложении, а не в отдельном окне конфигурации
    // Android — так человек выбирает остановку тем же поиском, что и везде.
    body.append(
      h(
        'button',
        {
          class: 'card card--action',
          type: 'button',
          onClick: () => {
            this.view = 'widget';
            // Плашки могли добавить или убрать мимо приложения — читаем заново.
            this.widgetPlacedCache = null;
            this.renderTopbar();
            this.renderSheet();
            this.pushScreen();
          },
        },
        h('span', { class: 'card--action__icon' }, '📌'),
        h(
          'span',
          { class: 'row__grow' },
          h('span', { class: 'row__title' }, 'Виджет на рабочем столе'),
          h('span', { class: 'card__hint' }, 'Остановка, направление и маршрут — время до подъезда всегда на виду'),
        ),
        h('span', { class: 'card--action__arrow' }, '›'),
      ),
    );
    body.append(h('div', { class: 'section-title' }, 'Вид'));

    // Тема: несколько готовых палитр вместо одного переключателя «светлая».
    // Образец каждой темы собран из её собственных цветов, чтобы выбирать
    // глазами, а не по названию.
    const themeNames: Record<string, string> = {
      dark: 'Ночная',
      amoled: 'Чёрная',
      blue: 'Синяя',
      light: 'Светлая',
      sand: 'Песочная',
      lavender: 'Лавандовая',
      mint: 'Мятная',
      peach: 'Персиковая',
      sky: 'Небесная',
      blush: 'Пудровая',
      auto: 'Как в системе',
    };
    const themePreview: Record<string, { bg: string; card: string; text: string; accent: string }> = {
      dark: { bg: '#0e1116', card: '#1b2230', text: '#eef2f7', accent: '#34d399' },
      amoled: { bg: '#000000', card: '#101418', text: '#f3f6fa', accent: '#2dd4bf' },
      blue: { bg: '#0a1220', card: '#14223a', text: '#e8f0fb', accent: '#60a5fa' },
      light: { bg: '#f2f5f9', card: '#ffffff', text: '#10151c', accent: '#34d399' },
      sand: { bg: '#efe8dc', card: '#fffaf1', text: '#241d14', accent: '#0f9d6f' },
      lavender: { bg: '#f2eefc', card: '#ffffff', text: '#282141', accent: '#6d5be0' },
      mint: { bg: '#ebf6f0', card: '#ffffff', text: '#16352a', accent: '#0f8a6b' },
      peach: { bg: '#fdf0e8', card: '#ffffff', text: '#3a2318', accent: '#c85a2c' },
      sky: { bg: '#ebf3fb', card: '#ffffff', text: '#17293d', accent: '#2f71b4' },
      blush: { bg: '#fbeef2', card: '#ffffff', text: '#3a1f2c', accent: '#bd4a72' },
      auto: { bg: 'linear-gradient(135deg, #0e1116 50%, #f2f5f9 50%)', card: '#1b2230', text: '#eef2f7', accent: '#34d399' },
    };
    const themeCard = (id: string) => {
      const p = themePreview[id];
      const active = s.theme === id;
      return h(
        'button',
        {
          class: `theme-card${active ? ' theme-card--active' : ''}`,
          type: 'button',
          'aria-pressed': active ? 'true' : 'false',
          title: themeNames[id],
          onClick: () => {
            this.store.set({ theme: id as typeof s.theme });
            this.applyTheme();
            // Виджет с темой «как в приложении» перекрашиваем вместе с темой.
            if (this.widgetLook.theme === 'auto' && this.opts.platform === 'android') this.applyWidgetLook();
            this.renderSheet();
          },
        },
        h(
          'span',
          { class: 'theme-card__sample', style: { background: p.bg } },
          h('span', { class: 'theme-card__dot', style: { background: p.accent } }),
          h('span', { class: 'theme-card__bar', style: { background: p.card } }),
          h('span', { class: 'theme-card__line', style: { background: p.text } }),
        ),
        h('span', { class: 'theme-card__name' }, themeNames[id]),
      );
    };
    body.append(
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'row__title' }, 'Тема'),
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '4px' } },
          'Цвета интерфейса: тёмные, светлые и нежные пастельные. «Как в системе» следует настройке телефона.',
        ),
        h('div', { class: 'theme-grid' }, ...THEMES.map((id) => themeCard(id))),
      ),
    );

    // Размер текста приложения: отдельная настройка, виджет настраивается в своём
    // разделе оформления — так просил пользователь.
    const fontNames: Record<number, string> = { 90: 'мелкий', 100: 'обычный', 115: 'крупный', 130: 'очень крупный' };
    body.append(
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'row__title' }, 'Размер текста приложения'),
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '4px' } },
          'Меняет шрифт интерфейса, не трогая плитки и виджет. Виджет настраивается отдельно — в «Оформлении» виджета.',
        ),
        h(
          'div',
          { class: 'chip-row chip-row--wrap', style: { marginTop: '10px' } },
          ...APP_FONTS.map((value) =>
            h(
              'button',
              {
                class: `chip${s.appFont === value ? ' chip--active' : ''}`,
                type: 'button',
                onClick: () => {
                  this.store.set({ appFont: value });
                  this.applyFontScale(value);
                  this.renderSheet();
                },
              },
              `${fontNames[value] ?? String(value)} · ${value}%`,
            ),
          ),
        ),
      ),
    );

    // Размер плиток: ползунок меняет масштаб сразу, без перезагрузки —
    // образцы ниже перерисовываются тем же CSS-переменным.
    const pct = Math.round(s.tileScale * 100);
    const applyScale = (value: number, persist: boolean) => {
      const next = normalizeTileScale(value, 1);
      if (persist) this.store.set({ tileScale: next });
      this.applyTileScale(persist ? next : value);
      const label = this.refs?.sheet.querySelector('[data-tile-scale-label]');
      if (label) label.textContent = `${Math.round((persist ? next : value) * 100)}%`;
    };
    body.append(
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'row__title' }, 'Размер плиток маршрутов'),
        h('div', { class: 'card__hint', style: { marginTop: '4px' } }, 'Потяните ползунок — плитки меняются сразу. Значение запоминается.'),
        h(
          'div',
          { class: 'scale-row' },
          h('button', {
            class: 'btn btn--sm',
            type: 'button',
            'aria-label': 'Мельче',
            onClick: () => applyScale(this.store.get().tileScale - 0.1, true),
          }, '−'),
          h('input', {
            class: 'scale-input',
            type: 'range',
            min: String(TILE_SCALE_MIN * 100),
            max: String(TILE_SCALE_MAX * 100),
            step: '5',
            value: String(pct),
            onInput: (e: Event) => applyScale(Number((e.target as HTMLInputElement).value) / 100, false),
            onChange: (e: Event) => {
              applyScale(Number((e.target as HTMLInputElement).value) / 100, true);
              this.renderSheet();
            },
          }),
          h('button', {
            class: 'btn btn--sm',
            type: 'button',
            'aria-label': 'Крупнее',
            onClick: () => applyScale(this.store.get().tileScale + 0.1, true),
          }, '+'),
          h('span', { class: 'scale-value', 'data-tile-scale-label': '1' }, `${pct}%`),
        ),
        // Живой образец: те же плитки, что на экране маршрутов
        h(
          'div',
          { class: 'route-grid', style: { marginTop: '12px' } },
          ...[
            { number: '21', color: '#ff7a1a' },
            { number: '85', color: '#ff7a1a' },
            { number: '4т', color: '#3b82f6' },
            { number: '7тр', color: '#e11d48' },
          ].map((sample) =>
            h(
              'div',
              { class: 'route-tile' },
              h('span', { class: 'route-tile__num', style: { color: sample.color } }, sample.number),
              h('span', { class: 'route-tile__kind' }, 'образец'),
            ),
          ),
        ),
      ),
    );
    // Обновления: проверяем релиз на GitHub и, если он новее, ставим поверх.
    // В APK это делает нативная часть (системный установщик), в вебе — ссылка.
    const upd = this.update;
    const native = androidBridge();
    const currentVersion = this.opts.version ?? native?.versionName?.() ?? '';
    const updateButton = (label: string, onClick: () => void) =>
      h('button', { class: 'btn btn--sm', type: 'button', onClick }, label);
    body.append(h('div', { class: 'section-title' }, 'Обновления'));
    body.append(
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'row__title' }, currentVersion ? `Версия ${currentVersion}` : 'Версия приложения'),
        h(
          'div',
          { class: 'card__hint', style: { marginTop: '4px' } },
          upd.status === 'checking'
            ? 'Проверяю последний релиз…'
            : upd.status === 'downloading'
              ? `Скачиваю обновление… ${upd.progress ?? 0}%`
              : upd.status === 'ready'
                ? `Доступна версия ${upd.release?.version}. Установка поверх — данные и настройки сохранятся.`
                : upd.status === 'current'
                  ? 'У вас последняя версия.'
                  : upd.status === 'error'
                    ? (upd.message ?? 'Не удалось проверить обновления. Проверьте интернет.')
                    : 'Проверка только по кнопке — в фоне приложение в интернет не ходит. Обновление ставится поверх: настройки и закладки сохраняются.',
        ),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', marginTop: '12px', flexWrap: 'wrap' } },
          upd.status === 'ready' || upd.status === 'downloading'
            ? updateButton(
                upd.status === 'downloading' ? 'Скачивается…' : native ? 'Скачать и установить' : 'Открыть страницу релиза',
                () => this.installUpdate(),
              )
            : updateButton(upd.status === 'checking' ? 'Проверяю…' : 'Проверить обновления', () => void this.checkUpdates()),
          upd.release
            ? updateButton('Что нового', () => {
                const notes = (upd.release?.notes ?? '').replace(/^#.*$/m, '').trim();
                void alertDialog(`KrasBus ${upd.release?.version}`, notes || 'Описание релиза — на GitHub.');
              })
            : null,
        ),
      ),
    );

    body.append(h('div', { class: 'section-title' }, 'О приложении'));
    body.append(
      h(
        'div',
        { class: 'card' },
        h('div', { class: 'row__title' }, `KrasBus${this.opts.version ? ' · ' + this.opts.version : ''}`),
        h('div', { class: 'card__hint', style: { marginTop: '6px' } }, 'Без рекламы и слежки. Данные — официальный портал Красноярска. Проект не связан с перевозчиками.'),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', marginTop: '12px', flexWrap: 'wrap' } },
          h('button', { class: 'btn btn--sm', type: 'button', onClick: () => void this.showSources() }, 'Источники данных'),
          s.mode === 'demo'
            ? h('button', {
                class: 'btn btn--sm',
                type: 'button',
                onClick: () => {
                  resetDemo();
                  this.toast('Показана симуляция движения');
                  void this.refresh(true);
                  this.renderSheet();
                },
              }, 'Показать симуляцию')
            : null,
          s.mode === 'demo' && !this.demoMirrors()
            ? h('button', {
                class: 'btn btn--sm',
                type: 'button',
                onClick: () => {
                  resumeDemo();
                  this.toast('Снова настоящие данные источника');
                  void this.refresh(true);
                  this.renderSheet();
                },
              }, 'Вернуть живые данные')
            : null,
        ),
      ),
    );
    body.append(h('div', { class: 'section-title' }, 'Журнал'));
    body.append(...this.renderJournalCard());

    if (this.opts.extraSettings) body.append(...this.opts.extraSettings(this));
    return [
      h(
        'div',
        { class: 'sheet__head' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Назад', onClick: () => this.goBack() }, '‹'),
        h(
          'div',
          { class: 'row__grow' },
          h('h2', { class: 'sheet__title' }, 'Настройки'),
          h('div', { class: 'sheet__sub' }, 'Данные, виджет, вид'),
        ),
      ),
      body,
    ];
  }

  // ---------- действия ----------

  async setMode(mode: DataMode): Promise<void> {
    this.store.set({ mode });
    this.stopPolling();
    this.rebuildProvider();
    this.selected = { ...this.selected, route: null, status: 'idle' };
    this.view = 'list';
    this.stops = [];
    this.vehicles = [];
    this.stopsLoaded = false;
    this.cityStops = [];
    await this.loadRoutes();
    this.renderTopbar();
    this.renderSheet();
    this.toast(mode === 'demo' ? 'Демо-режим включён' : 'Живые данные: ' + CITY.sourceNote);
  }

  private async showSources(): Promise<void> {
    await alertDialog(
      'Источники данных',
      `Красноярск: ${CITY.sourceNote}\n${CITY.sourceUrl}\n\n` +
        'Данные отдаёт официальный портал «Красноярскгортранс». Приложение только отображает их.\n\n' +
        'Позиция машины — из ответа портала: он сообщает, к какой остановке подъезжает транспорт («менее N метров»). ' +
        'Ночью, когда машин нет, так и показываем.',
    );
  }

  // ---------- обновления ----------

  /**
   * Проверить последний релиз. Сравниваем с версией сборки, а не с датой:
   * версия вшита в бандл, поэтому ответ всегда честный.
   */
  async checkUpdates(): Promise<void> {
    this.update = { ...this.update, status: 'checking', message: undefined };
    this.renderSheet();
    const release = await fetchLatestRelease();
    const current = this.opts.version ?? androidBridge()?.versionName?.() ?? '';
    if (!release) {
      this.update = { status: 'error', message: 'Не удалось связаться с GitHub. Проверьте интернет.' };
    } else if (current && isNewer(release.version, current)) {
      this.update = { status: 'ready', release };
    } else {
      this.update = { status: 'current', release };
    }
    this.renderSheet();
  }

  /**
   * Скачать и поставить обновление.
   *
   * В APK файл качает нативная часть и открывает системный установщик —
   * подтвердить установку система просит сама. В браузере установить ничего
   * нельзя, поэтому открываем страницу релиза.
   */
  installUpdate(): void {
    const release = this.update.release;
    if (!release) return;
    const native = androidBridge();
    if (native?.downloadAndInstall && release.apkUrl) {
      this.update = { ...this.update, status: 'downloading', progress: 0 };
      this.renderSheet();
      native.downloadAndInstall(release.apkUrl);
      return;
    }
    window.open(release.pageUrl, '_blank');
  }

  /** Обратные вызовы из нативной части при скачивании обновления. */
  private registerUpdateBridge(): void {
    const g = globalThis as unknown as { BusBusUpdate?: Record<string, (arg: string) => void> };
    g.BusBusUpdate = {
      onProgress: (pct: string) => {
        this.update = { ...this.update, status: 'downloading', progress: Number(pct) || 0 };
        this.renderSheet();
      },
      onReady: () => {
        this.update = { ...this.update, status: 'current', message: undefined };
        this.toast('Установщик открыт — подтвердите установку');
        this.renderSheet();
      },
      onNeedPermission: () => {
        this.update = {
          ...this.update,
          status: 'ready',
          message: 'Разрешите установку из этого источника и нажмите «Скачать и установить» снова.',
        };
        this.toast('Разрешите установку приложений для KrasBus');
        this.renderSheet();
      },
      onError: (message: string) => {
        this.update = { status: 'error', message: `Не удалось скачать: ${message}` };
        this.renderSheet();
      },
      // Установщик Android в этом случае пишет «конфликт с другим пакетом» и
      // ничего не объясняет. Говорим заранее, что делать.
      onSignatureMismatch: () => {
        const text =
          'Обновление подписано другим ключом, поэтому поставить его поверх нельзя: Android видит конфликт пакетов. ' +
          'Один раз удалите KrasBus (закладки и настройки при этом пропадут) и установите APK заново со страницы релиза — ' +
          'дальше обновления будут ставиться сами, без удаления.';
        this.update = { status: 'error', message: 'Нужна переустановка: у установленной версии другая подпись.' };
        this.renderSheet();
        void alertDialog('Нужна переустановка', text);
      },
    };
  }

  private applyTheme(): void {
    const t = this.store.get().theme;
    const auto = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = t === 'auto' ? auto : t;
    // Цвет статус-бара в браузере/веб-версии — из фона новой темы.
    try {
      const meta = document.querySelector('meta[name="theme-color"]');
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
      if (meta && bg) meta.setAttribute('content', bg);
    } catch {
      /* нет мета-тега — не критично */
    }
    // Ползунок размера плиток живёт в CSS-переменной: так масштаб меняется
    // мгновенно, без перерисовки списка
    this.applyTileScale(this.store.get().tileScale);
    this.applyFontScale(this.store.get().appFont);
  }

  /**
   * Размер текста интерфейса (90…130 %) — отдельно от размера плиток и от
   * виджета. Живёт в CSS-переменной, поэтому применяется сразу, без перерисовки.
   */
  private applyFontScale(percent: number): void {
    const scale = Math.max(0.9, Math.min(1.3, percent / 100));
    document.documentElement.style.setProperty('--text-scale', String(scale));
  }

  /** Применить масштаб плиток (0.8…1.4) ко всему интерфейсу. */
  private applyTileScale(scale: number): void {
    document.documentElement.style.setProperty('--tile-scale', String(scale));
  }

  toast(message: string): void {
    if (!this.refs) return;
    if (!this.toastEl) {
      this.toastEl = h('div', { class: 'toast' });
      this.refs.root.append(this.toastEl);
    }
    this.toastEl.textContent = message;
    this.toastEl.classList.add('toast--show');
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl?.classList.remove('toast--show'), 2600);
  }

  private recentRoutes(): Route[] {
    const recents = this.store.get().recent;
    const out: Route[] = [];
    for (const key of recents) {
      const r = this.routes.find((x) => x.id === key);
      if (r && !out.some((x) => x.id === r.id)) out.push(r);
    }
    return out.slice(0, 6);
  }
}

/** Конечная остановка направления — то, куда едет машина. */
function lastStopName(routeId: string, direction: 'A' | 'B'): string | undefined {
  const list = krkStaticStops(routeId, direction);
  return list[list.length - 1]?.name;
}

function timeText(ts?: number): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

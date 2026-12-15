import type { TransitProvider } from '../transport/provider';
import { createProvider, resetDemo, resumeDemo } from '../transport';
import { setProxy } from '../transport/http';
import type { DataMode, Route, RouteStop, Stop, StopBoard, TransportKind, Vehicle } from '../transport/types';
import { CITY, KIND_COLOR, KIND_LABEL } from '../transport/types';
import { krkCatalogEntry, krkStaticStops, krkStopSides } from '../transport/krsk';
import { Store, NEAR_RADII, defaultRefreshSec, normalizeRefreshSec, normalizeTileScale, TILE_SCALE_MIN, TILE_SCALE_MAX, type SelectionState } from './store';
import { fetchLatestRelease, isNewer, type ReleaseInfo } from '../update';
import { formatDistance, hasGeoData, nearestStops, walkMinutes, type NearStop } from '../geo';
import { androidBridge } from '../transport/http';
import { h, clear } from './dom';
import { alertDialog } from './dialogs';
import {
  badge,
  emptyState,
  kindChips,
  lineView,
  noteCard,
  plural,
  routeTile,
  stopBoardView,
  stopRow,
  stopSideSwitch,
  vehicleCard,
} from './components';

type Tab = 'routes' | 'stops' | 'settings';
type View = 'list' | 'route' | 'vehicle' | 'board';

export interface AppOptions {
  /** Подпись версии в настройках */
  version?: string;
  /** Дополнительные пункты в настройках (например, «Скачать APK») */
  extraSettings?: (app: BusApp) => HTMLElement[];
  /** Платформа: web | android */
  platform?: 'web' | 'android';
}

export class BusApp {
  readonly store = new Store();
  private provider!: TransitProvider;
  private routes: Route[] = [];
  private selected: SelectionState = { route: null, kindFilter: 'all', query: '', status: 'idle' };
  private tab: Tab = 'routes';
  private view: View = 'list';
  private pollTimer: number | null = null;
  private refreshTimer: number | null = null;

  /** Состояние экрана маршрута */
  private direction: 'A' | 'B' = 'A';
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

  private refs: { root: HTMLElement; topbar: HTMLElement; sheet: HTMLElement; tabbar: HTMLElement } | null = null;
  /** Какой экран сейчас нарисован в листе — чтобы отличить обновление от перехода. */
  private sheetKey?: string;
  private toastEl: HTMLElement | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private opts: AppOptions = {}) {}

  mount(root: HTMLElement): void {
    this.applyTheme();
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
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.stopPolling();
      else if (this.view === 'route') this.startPolling();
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
  }

  /** Есть ли внутренний экран, на который вернёт «Назад». */
  private canGoBack(): boolean {
    if (this.tab === 'stops' && this.board) return true;
    if (this.tab === 'routes' && (this.view === 'route' || this.view === 'vehicle')) return true;
    return this.tab !== 'routes';
  }

  /** Ключ текущего экрана — по нему отличаем «свой» переход от внешнего. */
  private screenKey(): string {
    if (this.tab === 'settings') return 'settings';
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
    if (this.tab !== 'routes') {
      this.tab = 'routes';
      this.board = null;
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

  /** Открыть маршрут: список остановок + машины на линии. */
  /** Открытие маршрута: повторный тап по той же карточке ничего не дублирует. */
  private openingRoute: string | null = null;

  async selectRoute(route: Route): Promise<void> {
    // Двойной тап по маршруту запускал вторую загрузку поверх первой: два
    // запроса к порталу и два автообновления, экран «зависал».
    const key = `${route.id}:${Date.now() >> 10}`;
    if (this.openingRoute === key) return;
    this.openingRoute = key;
    this.store.pushRecent(route.id);
    this.selected = { ...this.selected, route, status: 'loading', error: undefined };
    this.view = 'route';
    this.tab = 'routes';
    this.direction = 'A';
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
    try {
      // Остановки с прогнозами тоже освежаем: иначе время прибытия «замерзает»
      // на моменте открытия маршрута, хотя машины уже уехали.
      const [vehicles, stops] = await Promise.all([
        this.provider.vehicles(route),
        this.provider.routeStops(route, this.direction).catch(() => null),
      ]);
      // Пока грузили, могли открыть другой маршрут или нажать ⟳: ответ
      // устаревшего запроса не подставляем, иначе экран мигал старыми данными.
      if (!fresh()) return;
      // Остановки чужой стороны тоже не подставляем
      if (stops && stops.length && route.id === this.selected.route?.id) this.stops = stops;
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
    } catch (e) {
      if (!fresh()) return;
      this.vehiclesStatus = 'error';
      this.vehiclesError = (e as Error).message;
    }
    this.renderSheet();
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
    const inRoute = this.view !== 'list' && this.tab === 'routes';
    const search = h('input', {
      class: 'searchbar__input',
      type: 'search',
      placeholder: this.tab === 'stops' ? 'Остановка' : 'Маршрут или остановка',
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
    this.refs.topbar.append(
      h(
        'div',
        { class: 'searchbar' },
        h(
          'div',
          { class: 'searchbar__city' },
          h('span', { class: 'searchbar__city-icon' }, '📍'),
          CITY.title,
        ),
        h('div', { class: 'searchbar__main' }, h('span', { class: 'searchbar__icon' }, '🔎'), search),
        s.mode === 'demo' ? badge('демо', 'demo') : badge('онлайн', 'live'),
      ),
    );
  }

  // ---------- нижняя панель ----------

  private renderTabbar(): void {
    if (!this.refs) return;
    const tabs: { id: Tab; icon: string; label: string }[] = [
      { id: 'routes', icon: '🚌', label: 'Маршруты' },
      { id: 'stops', icon: '🕓', label: 'Остановки' },
      { id: 'settings', icon: '⚙️', label: 'Настройки' },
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
              this.view = t.id === 'routes' && this.selected.route ? 'route' : 'list';
              this.board = null;
              this.renderTabbar();
              this.renderTopbar();
              this.renderSheet();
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
    // Прокрутку возвращаем только при обновлении того же экрана. При переходе
    // (список → маршрут, маршрут → машина) новый экран начинается сверху.
    const key = this.screenKey();
    const sameScreen = key === this.sheetKey;
    this.sheetKey = key;
    const scroll = sameScreen ? this.captureScroll() : { top: 0, kind: 0 };
    clear(this.refs.sheet);
    switch (this.tab) {
      case 'routes':
        if (this.view === 'vehicle') this.refs.sheet.append(...this.renderVehiclePanel());
        else this.refs.sheet.append(...(this.view === 'route' ? this.renderRoutePanel() : this.renderRoutesPanel()));
        break;
      case 'stops':
        this.refs.sheet.append(...(this.board ? this.renderBoardPanel() : this.renderStopsPanel()));
        break;
      case 'settings':
        this.refs.sheet.append(...this.renderSettingsPanel());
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
      list = list.filter(
        (r) =>
          r.number.toLowerCase().includes(q) ||
          (r.from ?? '').toLowerCase().includes(q) ||
          (r.to ?? '').toLowerCase().includes(q),
      );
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
            this.direction = dir;
            this.stops = [];
            const route = this.selected.route;
            if (route) void this.loadStops(route);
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
        (this.provider as unknown as { snapshots?: boolean }).snapshots
          ? `Срез данных на ${this.staleSince ? timeText(this.staleSince) : '—'} · обновляется каждые 10 минут`
          : this.lastUpdate
            ? `Обновлено ${timeText(this.lastUpdate)}${this.provider.mode === 'live' ? ' · портал mu-kgt.ru' : ''}`
            : 'Загружаем данные…',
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
        error: 'Телефон не отдаёт геолокацию. Проверьте, что включён GPS и разрешён доступ для BusBus.',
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
            ? 'Доступ к геолокации запрещён. Разрешите его в настройках телефона для BusBus.'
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
      body.append(...list.map((s) => stopRow(s, () => void this.openStopBoard(s))));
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

  private async openStopBoard(stop: RouteStop | Stop): Promise<void> {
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
    this.pushScreen();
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
    return [
      h(
        'div',
        { class: 'sheet__head' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Назад', onClick: () => this.goBack() }, '‹'),
        h(
          'div',
          { class: 'row__grow' },
          h('h2', { class: 'sheet__title' }, board.stopName),
          h('div', { class: 'sheet__sub' }, sideLabel ? `Табло · в сторону ${sideLabel}` : 'Остановочное табло'),
        ),
      ),
      body,
    ];
  }

  // ---------- настройки ----------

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
      auto: 'Как в системе',
    };
    const themePreview: Record<string, { bg: string; card: string; text: string; accent: string }> = {
      dark: { bg: '#0e1116', card: '#1b2230', text: '#eef2f7', accent: '#34d399' },
      amoled: { bg: '#000000', card: '#101418', text: '#f3f6fa', accent: '#2dd4bf' },
      blue: { bg: '#0a1220', card: '#14223a', text: '#e8f0fb', accent: '#60a5fa' },
      light: { bg: '#f2f5f9', card: '#ffffff', text: '#10151c', accent: '#34d399' },
      sand: { bg: '#efe8dc', card: '#fffaf1', text: '#241d14', accent: '#0f9d6f' },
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
        h('div', { class: 'card__hint', style: { marginTop: '4px' } }, 'Цвета интерфейса. «Как в системе» следует настройке телефона.'),
        h('div', { class: 'theme-grid' }, ...['dark', 'amoled', 'blue', 'light', 'sand', 'auto'].map(themeCard)),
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
                void alertDialog(`BusBus ${upd.release?.version}`, notes || 'Описание релиза — на GitHub.');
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
        h('div', { class: 'row__title' }, `BusBus${this.opts.version ? ' · ' + this.opts.version : ''}`),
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
    if (this.opts.extraSettings) body.append(...this.opts.extraSettings(this));
    return [body];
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
        this.toast('Разрешите установку приложений для BusBus');
        this.renderSheet();
      },
      onError: (message: string) => {
        this.update = { status: 'error', message: `Не удалось скачать: ${message}` };
        this.renderSheet();
      },
    };
  }

  private applyTheme(): void {
    const t = this.store.get().theme;
    const auto = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = t === 'auto' ? auto : t;
    // Ползунок размера плиток живёт в CSS-переменной: так масштаб меняется
    // мгновенно, без перерисовки списка
    this.applyTileScale(this.store.get().tileScale);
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

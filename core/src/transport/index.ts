import type { DataMode } from './types';
import type { TransitProvider } from './provider';
import { KrskProvider } from './krsk';
import { DemoProvider } from '../data/demo';
import { SnapshotProvider } from './snapshot';
import { getProxy, isNativeHttp } from './http';

export * from './types';
export * from './provider';
export {
  httpGet,
  httpGetDirect,
  setHttpImpl,
  setProxy,
  getProxy,
  withProxy,
  DEFAULT_PROXY,
  PUBLIC_PROXIES,
  installAndroidBridge,
} from './http';
export type { HttpImpl, HttpRequest, HttpResponse, ProxyConfig } from './http';
export {
  KrskProvider,
  krkAllRoutes,
  krkStaticStops,
  krkStopsIndex,
  krkKindOf,
  krkQueryOf,
  krkCatalogEntry,
  parseKrskPayload,
  vehiclesFromParsed,
} from './krsk';
export type { KrkRouteCatalogEntry, KrskParsedRoute, KrskParsedVehicle } from './krsk';
export { DemoProvider } from '../data/demo';
export { SnapshotProvider, loadSnapshot, snapshotUrl } from './snapshot';
export type { Snapshot, SnapshotCity } from './snapshot';

export const PROVIDER_LABEL: Record<DataMode, string> = {
  live: 'живые данные',
  demo: 'демо',
};

let demo: DemoProvider | null = null;

/** Живой источник под текущие настройки (срез в вебе, портал в APK). */
function createLive(): TransitProvider {
  if (!isNativeHttp() && typeof fetch === 'function') {
    // В браузере источники не отдают CORS. Если пользователь включил свой
    // прокси в настройках — читаем портал напрямую через него (так данные
    // всегда свежие), иначе берём срез, который собирает CI.
    if (getProxy().enabled && getProxy().template) return new KrskProvider();
    return new SnapshotProvider();
  }
  return new KrskProvider();
}

/** Фабрика провайдеров: живой источник либо демо, повторяющее его данные. */
export function createProvider(mode: DataMode): TransitProvider {
  if (mode === 'demo') {
    if (!demo) demo = new DemoProvider();
    // Демо показывает то же, что живой режим, пока источник отвечает;
    // без сети откатывается в симуляцию. Поэтому источник нужен и здесь.
    demo.attachMirror(createLive());
    return demo;
  }
  return createLive();
}

/** Прямой живой источник (без снапшота) — для фонового собирателя данных в CI. */
export function createLiveProvider(): TransitProvider {
  return new KrskProvider();
}

/**
 * «Перезапустить демо»: принудительно включить симуляцию, даже если сеть есть.
 * Вернуть живые данные — `resumeDemo()` (кнопка рядом).
 */
export function resetDemo(): void {
  demo?.useSimulation();
}

/** Вернуть демо к настоящим данным источника (после симуляции). */
export function resumeDemo(): void {
  demo?.attachMirror(createLive());
}

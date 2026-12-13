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

/** Фабрика провайдеров: живой источник либо демо-симуляция Красноярска. */
export function createProvider(mode: DataMode): TransitProvider {
  if (mode === 'demo') {
    if (!demo) demo = new DemoProvider();
    return demo;
  }
  if (!isNativeHttp() && typeof fetch === 'function') {
    // В браузере источники не отдают CORS. Если пользователь включил свой
    // прокси в настройках — читаем портал напрямую через него (так данные
    // всегда свежие), иначе берём срез, который собирает CI.
    if (getProxy().enabled && getProxy().template) return new KrskProvider();
    return new SnapshotProvider();
  }
  return new KrskProvider();
}

/** Прямой живой источник (без снапшота) — для фонового собирателя данных в CI. */
export function createLiveProvider(): TransitProvider {
  return new KrskProvider();
}

export function resetDemo(): void {
  demo?.reset();
}

import type { DataMode } from './types';
import type { TransitProvider } from './provider';
import { KrskProvider } from './krsk';
import { DemoProvider } from '../data/demo';
import { SnapshotProvider } from './snapshot';
import { isNativeHttp } from './http';

export * from './types';
export * from './provider';
export * from './geo';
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
    // В браузере источники недоступны напрямую (нет CORS) — читаем снапшот CI.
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

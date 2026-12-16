/**
 * Платформенно-независимый HTTP-слой.
 * В вебе используется fetch, в Android — нативная реализация (передаётся через setHttpImpl).
 */

import { journalLog } from '../journal';

export interface HttpRequest {
  url: string;
  method?: 'GET' | 'POST';
  /** Прокси-префикс, например https://cors.example/?url= */
  headers?: Record<string, string>;
  timeoutMs?: number;
  /**
   * Писать ли запрос в журнал сбоев. Проверки связи ставят false: иначе
   * неудачная проверка записывалась бы в журнал и запускала следующую по кругу.
   */
  journal?: boolean;
}

export interface HttpResponse {
  status: number;
  /** Текст ответа */
  text: string;
  /** Заголовки в нижнем регистре */
  headers: Record<string, string>;
}

export type HttpImpl = (req: HttpRequest) => Promise<HttpResponse>;

let impl: HttpImpl = fetchImpl;

async function fetchImpl(req: HttpRequest): Promise<HttpResponse> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), req.timeoutMs ?? 15000);
  try {
    const res = await fetch(req.url, {
      method: req.method ?? 'GET',
      headers: { Accept: 'application/json, text/plain, */*', ...(req.headers ?? {}) },
      signal: ctrl.signal,
      // @ts-ignore — некоторые источники отдают данные без CORS; в нативном APK это не важно
      mode: 'cors',
      cache: 'no-store',
    });
    const text = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
    return { status: res.status, text, headers };
  } finally {
    clearTimeout(timer);
  }
}

export function setHttpImpl(next: HttpImpl): void {
  impl = next;
}

/** Внешние реализации (мост Android) — их перебором прокси не подменяем. */
let nativeImpl = false;
export function setNativeHttpImpl(next: HttpImpl): void {
  impl = next;
  nativeImpl = true;
}
export function isNativeHttp(): boolean {
  return nativeImpl;
}

/**
 * Нативный мост Android (JavascriptInterface BusBusAndroid).
 * Позволяет получать данные официальных порталов без CORS — обычный fetch
 * внутри WebView для них блокируется. В браузере моста нет и всё работает как обычно.
 */
interface AndroidBridge {
  httpGet?: (url: string) => string;
  /** Асинхронный запрос: сеть в отдельном потоке, ответ — в BusBusHttp.onResponse. */
  httpGetAsync?: (url: string, requestId: string) => void;
  /** Список ближайших остановок (есть в нативной части, использует локальный каталог) */
  nearbyStops?: (lat: number, lon: number, limit: number) => string;
  /** Версия установленного APK, например 1.3.8 */
  versionName?: () => string;
  /** Разрешена ли установка обновлений (Android 8+: «неизвестные источники») */
  canInstall?: () => boolean;
  /** Скачать APK и открыть системный установщик; прогресс — в window.BusBusUpdate */
  downloadAndInstall?: (url: string) => void;
  /** Сохранить журнал в файл и открыть «Поделиться» (мессенджеры, почта) */
  shareJournal?: (text: string) => string;
  /** Открыть ссылку в системном браузере (в APK window.open не работает) */
  openExternal?: (url: string) => void;
}

/** Нативный мост, если приложение запущено в APK. */
export function androidBridge(): AndroidBridge | undefined {
  return (globalThis as unknown as { BusBusAndroid?: AndroidBridge }).BusBusAndroid;
}

/** Тип моста для UI-слоя: проверка возможностей без импорта Android-кода */
export type BridgeFeature = 'http' | 'nearby';

export function hasBridgeFeature(feature: BridgeFeature): boolean {
  const bridge = (globalThis as unknown as { BusBusAndroid?: AndroidBridge }).BusBusAndroid;
  if (!bridge) return false;
  if (feature === 'http') {
    return typeof bridge.httpGet === 'function' || typeof bridge.httpGetAsync === 'function';
  }
  return typeof bridge.nearbyStops === 'function';
}

type Envelope = { status: number; text: string; headers?: Record<string, string>; error?: string };

/** Разобрать конверт нативного моста. */
function parseEnvelope(raw: string): HttpResponse {
  const envelope = JSON.parse(raw) as Envelope;
  if (envelope.error) throw new Error(envelope.error);
  return { status: envelope.status, text: envelope.text ?? '', headers: envelope.headers ?? {} };
}

/**
 * Асинхронный мост Android.
 *
 * Раньше запрос шёл синхронным вызовом из JS: пока сеть отвечала (или не
 * отвечала до таймаута), поток WebView был занят, и приложение выглядело
 * зависшим — не открывались экраны, не работали кнопки. Теперь запрос уходит
 * в отдельный поток нативной части, а ответ приходит в BusBusHttp.onResponse.
 */
function installAsyncBridge(bridge: AndroidBridge): void {
  const pending = new Map<string, { resolve: (r: HttpResponse) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let seq = 0;
  (globalThis as unknown as { BusBusHttp?: { onResponse: (id: string, payload: string) => void } }).BusBusHttp = {
    onResponse(id: string, payload: string) {
      const item = pending.get(id);
      if (!item) return;
      pending.delete(id);
      clearTimeout(item.timer);
      try {
        item.resolve(parseEnvelope(payload));
      } catch (e) {
        item.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
  setNativeHttpImpl(
    (req) =>
      new Promise<HttpResponse>((resolve, reject) => {
        if (typeof bridge.httpGetAsync !== 'function') {
          reject(new Error('мост не умеет асинхронные запросы'));
          return;
        }
        // Свой таймаут: если нативная часть почему-то не ответит, экран не
        // повиснет навсегда — покажем «нет связи».
        const id = `h${++seq}`;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('нет ответа за ' + Math.round((req.timeoutMs ?? 20000) / 1000) + ' с'));
        }, req.timeoutMs ?? 20000);
        pending.set(id, { resolve, reject, timer });
        try {
          // Именно вызов через объект (bridge.httpGetAsync(...)), а не через
          // вынесенную в переменную функцию: методу Java-моста нужен this —
          // иначе Android отвечает «Java bridge method can't be invoked on a
          // non-injected object», и приложение остаётся без связи с порталом.
          bridge.httpGetAsync(req.url, id);
        } catch (e) {
          pending.delete(id);
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      }),
  );
}

export function installAndroidBridge(): boolean {
  const bridge = (globalThis as unknown as { BusBusAndroid?: AndroidBridge }).BusBusAndroid;
  if (!bridge) return false;
  // Важно: именно setNativeHttpImpl, иначе isNativeHttp() остаётся false и
  // приложение в APK выбирает снапшот вместо прямого портала — данные «залипают».
  if (typeof bridge.httpGetAsync === 'function') {
    installAsyncBridge(bridge);
    return true;
  }
  if (typeof bridge.httpGet !== 'function') return false;
  setNativeHttpImpl(async (req) => parseEnvelope(bridge.httpGet!(req.url)));
  return true;
}

/**
 * Адрес без длинного запроса: в журнале важно, куда ходили, а не весь payload.
 */
function shortUrl(url: string): string {
  const cut = url.length > 160 ? `${url.slice(0, 160)}…` : url;
  return cut;
}

/**
 * Запрос с записью в журнал.
 *
 * В журнал попадают только сбои и медленные ответы: держать в нём каждый
 * удачный опрос смысла нет — иначе за час работы там будет тысяча строк и
 * полный лог погоды. Успешные проверки портала пишет уже сам журнал связи.
 */
export async function httpGet(url: string, opts: Partial<HttpRequest> = {}): Promise<HttpResponse> {
  const started = Date.now();
  const toJournal = opts.journal !== false;
  try {
    const res = await impl({ ...opts, url, method: 'GET' });
    const ms = Date.now() - started;
    if (!toJournal) return res;
    if (res.status >= 400) {
      journalLog('warn', 'сеть', `источник ответил ${res.status}`, `${shortUrl(url)} · ${ms} мс`);
    } else if (ms > 4000) {
      journalLog('warn', 'сеть', `медленный ответ, ${(ms / 1000).toFixed(1)} с`, shortUrl(url));
    }
    return res;
  } catch (e) {
    if (!toJournal) throw e;
    const err = e as Error | undefined;
    const ms = Date.now() - started;
    const name = err && err.name && err.name !== 'Error' ? `${err.name}: ` : '';
    const text = `${name}${(err && err.message) || String(e)}`.trim() || 'запрос не удался';
    journalLog('error', 'сеть', text, `${shortUrl(url)} · ${ms} мс`);
    throw e;
  }
}

/** Прокси включается пользователем в настройках (веб-версия). Формат: {url} — куда подставить адрес. */
export interface ProxyConfig {
  enabled: boolean;
  /** Шаблон, например «https://proxy.example/?url={url}» или просто префикс */
  template: string;
}

export const DEFAULT_PROXY: ProxyConfig = {
  enabled: false,
  template: 'https://api.allorigins.win/raw?url={url}',
};

/**
 * Публичные CORS-прокси, которые перебираются автоматически в браузере:
 * официальные источники не отдают `Access-Control-Allow-Origin`, поэтому
 * прямой fetch из веб-версии блокируется. В APK мост работает без них.
 */
export const PUBLIC_PROXIES = [
  'https://api.allorigins.win/raw?url={url}',
  'https://api.codetabs.com/v1/proxy?quest={url}',
  'https://proxy.corsfix.com/?{url}',
];

/** Запрос без прокси и без запоминания — для проверок и служебных вызовов. */
export async function httpGetDirect(url: string, opts: Partial<HttpRequest> = {}): Promise<HttpResponse> {
  return fetchImpl({ ...opts, url, method: 'GET' });
}

let proxy: ProxyConfig = DEFAULT_PROXY;

export function setProxy(next: ProxyConfig): void {
  proxy = next;
}

export function getProxy(): ProxyConfig {
  return proxy;
}

export function withProxy(url: string): string {
  if (!proxy.enabled || !proxy.template) return url;
  const enc = encodeURIComponent(url);
  if (proxy.template.includes('{url}')) return proxy.template.replace('{url}', enc);
  return proxy.template + enc;
}

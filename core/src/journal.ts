/**
 * Журнал сбоев и связи.
 *
 * Зачем: приложение иногда пишет «нет связи с источником», хотя сайт
 * mu-kgt.ru в браузере открывается. По одному экрану не понять, кто виноват —
 * сеть телефона, портал или само приложение. Журнал пишет каждый неудачный
 * запрос (адрес, время, текст ошибки), каждую потерю погоды и результат
 * проверки самого портала: если запросы падают, а портал при этом отвечает —
 * это видно в логе одной строкой.
 *
 * Журнал живёт только на телефоне (localStorage). Ничего никуда не уходит,
 * пока человек сам не выгрузит файл и не отправит его.
 */

export type JournalLevel = 'error' | 'warn' | 'info';

export interface JournalEntry {
  /** Когда, мс */
  at: number;
  level: JournalLevel;
  /** Раздел: «сеть», «погода», «связь», «экран», «js» */
  scope: string;
  /** Короткая строка для списка */
  text: string;
  /** Подробности: текст исключения, адрес, длительность */
  detail?: string;
  /** Сколько раз подряд повторилось одно и то же */
  repeat?: number;
}

/** Сколько записей держим. Старые вытесняются — журнал не растёт бесконечно. */
export const JOURNAL_LIMIT = 300;
/** Одинаковые строки подряд склеиваем, если между ними меньше минуты. */
const REPEAT_WINDOW_MS = 60_000;
const STORAGE_KEY = 'busbus.journal';

function storage(): Storage | null {
  try {
    return (globalThis as unknown as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

function isEntry(value: unknown): value is JournalEntry {
  const e = value as JournalEntry | null;
  return !!e && typeof e.at === 'number' && typeof e.text === 'string' && typeof e.scope === 'string';
}

function load(): JournalEntry[] {
  const box = storage();
  if (!box) return [];
  try {
    const raw = box.getItem(STORAGE_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter(isEntry).slice(-JOURNAL_LIMIT) : [];
  } catch {
    return [];
  }
}

let entries: JournalEntry[] = load();
let listeners: ((entry: JournalEntry) => void)[] = [];

function persist(): void {
  const box = storage();
  if (!box) return;
  try {
    box.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Приватный режим или место кончилось: журнал останется в памяти.
  }
}

/** Подписка на новые записи: по ней ядро запускает проверку портала. */
export function journalOnChange(cb: (entry: JournalEntry) => void): () => void {
  listeners.push(cb);
  return () => {
    listeners = listeners.filter((x) => x !== cb);
  };
}

/** Записать событие. Должно быть дешёвым: вызывается из сети и обработчиков ошибок. */
export function journalLog(level: JournalLevel, scope: string, text: string, detail?: string): JournalEntry {
  const now = Date.now();
  const cleanDetail = detail ? detail.slice(0, 600) : undefined;
  // Одинаковый сбой, случившийся только что, не добавляем второй строкой:
  // увеличиваем счётчик у прошлой. Ищем не только в самом конце — между
  // двумя сбоями сети часто встаёт строка «источник отвечает».
  for (let i = entries.length - 1; i >= 0 && now - entries[i].at < REPEAT_WINDOW_MS; i--) {
    const prev = entries[i];
    if (prev.level === level && prev.scope === scope && prev.text === text) {
      prev.repeat = (prev.repeat ?? 1) + 1;
      if (cleanDetail) prev.detail = cleanDetail;
      persist();
      listeners.forEach((cb) => cb(prev));
      return prev;
    }
  }
  const entry: JournalEntry = { at: now, level, scope, text: text.slice(0, 200), detail: cleanDetail };
  entries.push(entry);
  if (entries.length > JOURNAL_LIMIT) entries = entries.slice(-JOURNAL_LIMIT);
  persist();
  listeners.forEach((cb) => cb(entry));
  return entry;
}

/** Все записи: от старых к новым. */
export function journalList(): JournalEntry[] {
  return entries.map((e) => ({ ...e }));
}

export function journalCounts(): { total: number; errors: number; warns: number; last?: JournalEntry } {
  let errors = 0;
  let warns = 0;
  for (const e of entries) {
    if (e.level === 'error') errors += 1;
    else if (e.level === 'warn') warns += 1;
  }
  const last = entries[entries.length - 1];
  return { total: entries.length, errors, warns, last: last ? { ...last } : undefined };
}

export function journalClear(): void {
  entries = [];
  persist();
  listeners.forEach((cb) => cb({ at: Date.now(), level: 'info', scope: 'журнал', text: 'журнал очищен' }));
}

function two(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** «15.12 10:20:11» — компактно, без года: журнал не про историю. */
export function journalTime(at: number): string {
  const d = new Date(at);
  return `${two(d.getDate())}.${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

export interface JournalMeta {
  version?: string;
  platform?: string;
  mode?: string;
  refreshSec?: number;
  /** navigator.onLine */
  online?: boolean;
  /** Тип соединения, если браузер/WebView его сообщает */
  connection?: string;
  screen?: string;
}

/** Текст файла: то, что человек отправит в мессенджер. */
export function journalText(meta: JournalMeta = {}): string {
  const counts = journalCounts();
  const lines: string[] = [];
  const head = [
    `KrasBus ${meta.version || '?'}`,
    meta.platform || '',
    meta.mode === 'demo' ? 'демо-режим' : 'живой режим',
    typeof meta.refreshSec === 'number' ? `обновление ${meta.refreshSec ? `${meta.refreshSec} с` : 'выкл'}` : '',
  ].filter(Boolean);
  lines.push(head.join(' · '));
  const net = [
    typeof meta.online === 'boolean' ? (meta.online ? 'сеть есть' : 'сеть выключена') : '',
    meta.connection || '',
    meta.screen ? `экран: ${meta.screen}` : '',
  ].filter(Boolean);
  if (net.length) lines.push(net.join(' · '));
  lines.push(`Записей: ${counts.total} (ошибок: ${counts.errors}, предупреждений: ${counts.warns}) · ${journalTime(Date.now())}`);
  lines.push('');
  if (!entries.length) {
    lines.push('Журнал пуст: сбоев не было.');
  }
  for (const e of entries) {
    const mark = e.level === 'error' ? 'ОШИБКА' : e.level === 'warn' ? 'внимание' : 'инфо';
    const repeat = e.repeat && e.repeat > 1 ? ` (×${e.repeat})` : '';
    lines.push(`${journalTime(e.at)}  ${mark.padEnd(8)}  ${e.scope}  ${e.text}${repeat}`);
    if (e.detail) lines.push(`                              ${e.detail.replace(/\n/g, '\n                              ')}`);
  }
  return lines.join('\n') + '\n';
}

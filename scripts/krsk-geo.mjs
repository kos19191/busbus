/**
 * Собирает координаты остановок Красноярска из OpenStreetMap.
 *
 * Портал mu-kgt.ru координат не отдаёт вообще (в ответе только названия и
 * номера), поэтому «ближайшие остановки» строятся на OSM: там у остановок есть
 * широта и долгота. Названия у источников пишут по-разному («ул. Крупской» и
 * «Улица Крупской»), поэтому сопоставляем по нормализованному виду.
 *
 * Результат — core/src/data/krsk-geo.json, вшивается в приложение: поиск
 * ближайших работает без сети и без обращений к OSM во время работы.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogFile = path.join(root, 'core', 'src', 'data', 'krsk-routes.json');
const outFile = path.join(root, 'core', 'src', 'data', 'krsk-geo.json');

/** Красноярск и пригороды в границах маршрутов портала. */
const BBOX = '55.90,92.55,56.15,93.20';
const MIRRORS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.osm.ch/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const UA = 'BusBus/1.4 (stop coordinates)';

/**
 * Общие слова, которые не различают остановку: «ул.» и «улица» — одно и то же,
 * поэтому в ключе их нет. Иначе «ул. Крупской» и «Улица Крупской» не совпадут.
 */
const GENERIC = new Set([
  'ул', 'улица', 'пр', 'проспект', 'пр-т', 'пл', 'площадь', 'пер', 'переулок',
  'ш', 'шоссе', 'б-р', 'бульвар', 'наб', 'набережная', 'проезд', 'туп', 'тупик', 'аллея',
  'д', 'дом', 'мкр', 'мкрн', 'микрорайон', 'пос', 'поселок', 'ст', 'станция', 'п',
  'им', 'имени', 'конечная', 'по', 'требованию',
]);

/**
 * Нормализованный вид названия: без кавычек, регистра, «ё», знаков и общих слов.
 *
 * Дефис внутри слова сохраняем — «4-й микрорайон» не должен превращаться в
 * «4 й микрорайон», иначе совпадения с OSM не будет.
 */
export function normalizeStopName(raw, stripParens = false) {
  let base = String(raw ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е');
  if (stripParens) base = base.replace(/\([^)]*\)/g, ' ');
  base = base
    .replace(/[«»"'`()]/g, ' ')
    .replace(/[.,:;!?]/g, ' ')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
    const tokens = base
    .split(' ')
    .filter((t) => t && !GENERIC.has(t) && !GENERIC.has(t.replace(/-/g, '')));
  return tokens.join(' ');
}

/**
 * Точный ключ: без кавычек и знаков, но со всеми словами.
 *
 * Нужен там, где общее слово как раз и различает остановку: «4-й микрорайон»
 * и «4-й микрорайон (ул. Славы)» совпадут именно по нему — из первого ключа
 * слово «микрорайон» выброшено.
 */
export function exactStopName(raw, stripParens = false) {
  let base = String(raw ?? '').toLowerCase().replace(/ё/g, 'е');
  if (stripParens) base = base.replace(/\([^)]*\)/g, ' ');
  return base
    .replace(/[«»"'`()]/g, ' ')
    .replace(/[.,:;!?]/g, ' ')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchOverpass() {
  const query =
    '[out:json][timeout:120];' +
    '(' +
    `node["highway"="bus_stop"](${BBOX});` +
    `node["public_transport"="platform"]["bus"="yes"](${BBOX});` +
    `node["highway"="bus_station"](${BBOX});` +
    `node["amenity"="bus_station"](${BBOX});` +
    ');out tags center;';
  let lastError = 'нет ответа';
  // Зеркала периодически отвечают 502/таймаутом — пробуем каждое дважды
  // с паузой, иначе каталог координат молча не обновляется.
  const attempts = MIRRORS.flatMap((url) => [url, url]);
  for (let index = 0; index < attempts.length; index++) {
    const url = attempts[index];
    if (index > 0) await sleep(index % 2 === 0 ? 8000 : 3000);
    try {
      console.log('Overpass:', url);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
        body: new URLSearchParams({ data: query }).toString(),
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        lastError = 'ответ не JSON';
        continue;
      }
      if (Array.isArray(data.elements) && data.elements.length) return data.elements;
      lastError = 'пустой ответ';
    } catch (e) {
      lastError = String(e.message ?? e);
    }
  }
  throw new Error(`Overpass недоступен: ${lastError}`);
}

const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'));
const catalogNames = new Set();
for (const route of catalog.routes) {
  for (const list of Object.values(route.stops ?? {})) {
    for (const stop of list) {
      const name = String(stop.name ?? '').trim();
      if (name) catalogNames.add(name);
    }
  }
}
console.log('названий в каталоге портала:', catalogNames.size);

const elements = await fetchOverpass();
console.log('элементов OSM:', elements.length);

/** Что есть в OSM: оба вида ключа → точки. */
const osmByNorm = new Map();
const osmByExact = new Map();
let named = 0;
for (const el of elements) {
  const name = String(el.tags?.name ?? '').trim();
  if (!name) continue;
  named++;
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (typeof lat !== 'number' || typeof lon !== 'number') continue;
  const norm = normalizeStopName(name);
  const point = [Number(lat.toFixed(6)), Number(lon.toFixed(6))];
  if (norm) {
    if (!osmByNorm.has(norm)) osmByNorm.set(norm, []);
    osmByNorm.get(norm).push(point);
  }
  const exact = exactStopName(name);
  if (exact) {
    if (!osmByExact.has(exact)) osmByExact.set(exact, []);
    osmByExact.get(exact).push(point);
  }
}
console.log('остановок OSM с названием:', named, '| нормализованных ключей:', osmByNorm.size);

const stops = [];
const unmatched = [];
const reasons = { short: 0, shortNoParens: 0, exact: 0, exactNoParens: 0, none: 0 };
for (const name of [...catalogNames].sort((a, b) => a.localeCompare(b, 'ru'))) {
  // Портал пишет «4-й микрорайон (ул.Славы)», в OSM та же остановка —
  // «4-й микрорайон». Поэтому пробуем четыре ключа по очереди.
  const attempts = [
    ['short', osmByNorm.get(normalizeStopName(name))],
    ['shortNoParens', /\(/.test(name) ? osmByNorm.get(normalizeStopName(name, true)) : undefined],
    ['exact', osmByExact.get(exactStopName(name))],
    ['exactNoParens', /\(/.test(name) ? osmByExact.get(exactStopName(name, true)) : undefined],
  ];
  const hit = attempts.find(([, points]) => points && points.length);
  if (hit) {
    stops.push({ name, points: hit[1] });
    reasons[hit[0]] += 1;
  } else {
    unmatched.push(name);
    reasons.none += 1;
  }
}
console.log('совпадения по типу:', JSON.stringify(reasons));

const stats = {
  osmNodes: elements.length,
  osmNamed: named,
  catalogNames: catalogNames.size,
  matched: stops.length,
  unmatched: unmatched.length,
  at: new Date().toISOString(),
};
console.log('сопоставлено:', stats.matched, 'из', stats.catalogNames, '| без координат:', stats.unmatched);
console.log('примеры без координат:', unmatched.slice(0, 15).join(', '));

writeFileSync(
  outFile,
  JSON.stringify({ at: stats.at, source: 'OpenStreetMap (ODbL)', stats, stops, unmatched }, null, 0),
);
console.log('записано:', outFile);

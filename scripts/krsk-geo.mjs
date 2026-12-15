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
  'https://overpass-api.de/api/interpreter',
];

const UA = 'BusBus/1.4 (stop coordinates)';

/** Общие слова, которые не различают остановку: ул./улица, пр./проспект и т.п. */
const GENERIC = new Set([
  'ул', 'улица', 'пр', 'проспект', 'пр-т', 'пл', 'площадь', 'пер', 'переулок', 'ш', 'шоссе',
  'д', 'дом', 'мкр', 'мкрн', 'микрорайон', 'пос', 'поселок', 'ст', 'станция', 'п', 'проезд',
  'им', 'имени', 'конечная',
]);

/** Нормализованный вид названия: без кавычек, регистра, «ё» и общих слов. */
export function normalizeStopName(raw) {
  const base = String(raw ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`()]/g, ' ')
    .replace(/[.,:;!?]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = base.split(' ').filter((t) => t && !GENERIC.has(t));
  // Римские/арабские номера и «1-я» остаются как есть — они как раз различают остановки
  return tokens.join(' ');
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
  for (const url of MIRRORS) {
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

/** Что есть в OSM: нормализованное имя → точки. */
const osmByNorm = new Map();
let named = 0;
for (const el of elements) {
  const name = String(el.tags?.name ?? '').trim();
  if (!name) continue;
  named++;
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  if (typeof lat !== 'number' || typeof lon !== 'number') continue;
  const norm = normalizeStopName(name);
  if (!norm) continue;
  if (!osmByNorm.has(norm)) osmByNorm.set(norm, []);
  osmByNorm.get(norm).push([Number(lat.toFixed(6)), Number(lon.toFixed(6))]);
}
console.log('остановок OSM с названием:', named, '| нормализованных ключей:', osmByNorm.size);

const stops = [];
const unmatched = [];
for (const name of [...catalogNames].sort((a, b) => a.localeCompare(b, 'ru'))) {
  const norm = normalizeStopName(name);
  const points = osmByNorm.get(norm);
  if (points && points.length) stops.push({ name, points });
  else unmatched.push(name);
}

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

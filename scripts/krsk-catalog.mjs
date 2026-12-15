/**
 * Собирает справочник маршрутов Красноярска из официального WAP-портала
 * mu-kgt.ru и кладёт его в core/src/data/krsk-routes.json.
 *
 * Зачем офлайн-каталог: портал не отдаёт список остановок города отдельным
 * запросом, а тянет их только вместе с данными по конкретному маршруту.
 * Чтобы экран «остановки по порядку» открывался мгновенно и работал
 * без сети (а веб-версия не страдала от CORS), порядок остановок всех
 * маршрутов собирается заранее в CI и вшивается в приложение.
 *
 * Запускается workflow `.github/workflows/krsk-catalog.yml` (обновление
 * раз в месяц) и вручную: `node scripts/krsk-catalog.mjs`.
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outFile = path.join(root, 'core', 'src', 'data', 'krsk-routes.json');

const BASE = 'https://mu-kgt.ru/informing/wap/marsh/';

/** Транспорт города с суффиксами портала: «т» — троллейбус, «тр» — трамвай, «э» — электробус. */
const TYPES = [
  {
    kind: 'bus',
    numbers: [
      '2', '3', '5', '6', '7', '8', '9', '10', '11', '12', '14', '18', '19', '21', '22', '23',
      '26', '27', '30', '31', '33', '36', '37', '38', '39', '43', '49', '50', '52', '55', '56',
      '58', '59', '60', '61', '63', '64', '65', '66', '67', '69', '70', '71', '73', '77', '78',
      '80', '81', '83', '85', '87', '88', '90', '92', '94', '95', '98', '99',
    ],
  },
  { kind: 'trolley', numbers: ['4т', '5т', '6т', '13т', '15т'] },
  { kind: 'tram', numbers: ['2тр', '4тр', '5тр', '6тр', '7тр'] },
  // Электробус на портале запрашивается без суффикса: m=1 (ts_type_id=7).
  // С суффиксом «1э» портал отвечает пустым списком, поэтому в каталог
  // электробус раньше не попадал.
  { kind: 'electro', numbers: ['1'] },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * `dgt` в строках остановок — не метры, а нормированная шкала направления:
 * 0 — первая остановка, 1000 — конечная (проверено на живом ответе 85-го:
 * A идёт 0 → 1000, B — 1000 → 2000, «Верхние Черёмушки (конечная)» имеет 1000
 * в обоих направлениях). `directions.X.length` при этом даёт длину всего круга
 * в километрах, поэтому на одно направление приходится половина.
 */
const DGT_SCALE = 1000;

function metersPerDgt(rows, lengthKm) {
  const values = (Array.isArray(rows) ? rows : [])
    .map((row) => Number(row?.dgt))
    .filter((n) => Number.isFinite(n));
  const max = Math.max(0, ...values);
  if (!(max > 0) || !(lengthKm > 0)) return 0;
  // Полукруг: длина круга / 2 — это длина одного направления
  return ((lengthKm * 1000) / 2) / (max >= DGT_SCALE * 0.98 ? DGT_SCALE : max);
}

/**
 * Остановки направления и реальные расстояния между соседними остановками.
 *
 * Без этих чисел демо приходилось считать все перегоны одинаковыми, и машина
 * «пролетала» несколько остановок за секунды. Пробег копится из разницы `dgt`.
 */
function parseDirection(rows, lengthKm) {
  const stopRows = (Array.isArray(rows) ? rows : []).filter(
    (row) => row && row.obj === 'stop' && String(row.st_title ?? '').trim(),
  );
  // В конце линии портал иногда дописывает начало обратного прохода
  // (dgt снова маленький). Всё после отката отрезаем — это уже чужая сторона.
  const clean = [];
  let peak = -1;
  for (const row of stopRows) {
    const dgt = Number(row.dgt);
    if (!Number.isFinite(dgt)) continue;
    // Откат больше 5% от пика — это уже новый круг, дальше не читаем
    if (dgt < peak * 0.95) break;
    peak = Math.max(peak, dgt);
    clean.push(row);
  }
  // В названиях портала встречается HTML-разметка — в каталог её не пускаем
    const stops = clean.map((row) => ({
      name: String(row.st_title).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(),
      regnum: row.st_regnum,
    }));
  // Калибруемся по исходным строкам: в `clean` мог уже отрезаться хвост-круг,
  // и тогда max(dgt) не дотянет до 2000.
  const scale = metersPerDgt(stopRows, lengthKm);
  const legs = [];
  if (scale > 0) {
    for (let i = 1; i < clean.length; i++) {
      const d = (Number(clean[i].dgt) - Number(clean[i - 1].dgt)) * scale;
      // Перегоны бывают длинные (мост, объезд) — верхнюю границу только от мусора
      if (Number.isFinite(d) && d >= 20 && d < 20000) legs.push(Math.round(d));
    }
  }
  // Кривой шаг (пропуски, сбросы) — не сочиняем, длин просто не будет
  return { stops, legs: legs.length === clean.length - 1 ? legs : [] };
}

function routeRecord(type, number, raw) {
  const directions = {};
  for (const [dir, info] of Object.entries(raw.directions ?? {})) {
    directions[dir] = { first: info.first ?? '', last: info.last ?? '' };
  }
  const stops = {};
  const legs = {};
  for (const [dir, rows] of Object.entries(raw.ts_line ?? {})) {
    if (!Array.isArray(rows)) continue;
    const parsed = parseDirection(rows, Number(raw.directions?.[dir]?.length));
    if (parsed.stops.length) {
      stops[dir] = parsed.stops;
      if (parsed.legs.length) legs[dir] = parsed.legs;
    }
  }
  return {
    kind: type.kind,
    number,
    title: String(raw.marsh_title ?? number),
    carrier: Array.isArray(raw.carrierslist) ? String(raw.carrierslist[0] ?? '') : '',
    directions,
    stops,
    ...(Object.keys(legs).length ? { legs } : {}),
  };
}

async function fetchRoute(query) {
  const url = `${BASE}?m=${encodeURIComponent(query)}&action=getMarshData`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25_000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json, */*', 'User-Agent': 'BusBus-catalog/1.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } finally {
    clearTimeout(timer);
  }
}

const previous = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : { routes: [] };
const previousByKey = new Map(previous.routes.map((r) => [`${r.kind}:${r.number}`, r]));

const routes = [];
const failures = [];

for (const type of TYPES) {
  for (const number of type.numbers) {
    const query = number;
    try {
      const raw = await fetchRoute(query);
      const record = routeRecord(type, number, raw);
      const count = Object.values(record.stops).reduce((s, list) => s + list.length, 0);
      if (!count) throw new Error('пустой список остановок');
      routes.push(record);
      const a = record.stops.A?.length ?? 0;
      const b = record.stops.B?.length ?? 0;
      console.log(`${type.kind} ${number}: A ${a}, B ${b}`);
    } catch (e) {
      failures.push(`${type.kind} ${number}: ${e.message}`);
      console.log(`${type.kind} ${number}: ошибка (${e.message}) — пробуем повторить`);
      await sleep(1200);
      try {
        const raw = await fetchRoute(query);
        const record = routeRecord(type, number, raw);
        const count = Object.values(record.stops).reduce((s, list) => s + list.length, 0);
        if (!count) throw new Error('пустой список остановок');
        routes.push(record);
        console.log(`${type.kind} ${number}: повтор удался`);
      } catch (e2) {
        failures.push(`${type.kind} ${number}: повтор — ${e2.message}`);
        console.log(`${type.kind} ${number}: повтор не удался (${e2.message})`);
      }
    }
    await sleep(250);
  }
}

// если маршрут не ответил, но он был в прошлом каталоге — оставляем старое описание
for (const fail of failures) {
  const [kind, number] = fail.split(':')[0].split(' ');
  const key = `${kind}:${number}`;
  if (!routes.some((r) => `${r.kind}:${r.number}` === key) && previousByKey.has(key)) {
    routes.push(previousByKey.get(key));
    console.log(`${key}: взят из прошлого каталога`);
  }
}

if (!routes.length) {
  console.error('Не собрано ни одного маршрута — файл не обновляем');
  process.exit(1);
}

routes.sort((a, b) => {
  const order = ['tram', 'trolley', 'bus', 'electro'];
  const ka = order.indexOf(a.kind) - order.indexOf(b.kind);
  if (ka) return ka;
  const na = parseInt(a.number, 10) || 0;
  const nb = parseInt(b.number, 10) || 0;
  return na - nb || a.number.localeCompare(b.number, 'ru');
});

const payload = {
  at: new Date().toISOString(),
  source: 'mu-kgt.ru · getMarshData',
  routes,
};
mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(payload, null, 1) + '\n');

console.log(`\nЗаписано ${routes.length} маршрутов → ${path.relative(root, outFile)}`);
if (failures.length) {
  console.log('Проблемные маршруты:');
  for (const f of failures) console.log('  ' + f);
  if (failures.length > 10) process.exitCode = 1;
}

#!/usr/bin/env node
/**
 * Проверка живого источника Красноярска из node (без браузера):
 * каталог маршрутов, остановки по порядку, машины и табло.
 * Запускается в CI (ui-check) и локально.
 *
 * Модули core — TypeScript, поэтому собираем временный бандл через esbuild
 * из зависимостей web (vite всё равно его ставит).
 */
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const entry = path.join(root, 'web', 'scripts', '.lib-entry.ts');
const outfile = path.join(root, 'web', 'scripts', '.lib-bundle.mjs');

fs.writeFileSync(
  entry,
  `import { createLiveProvider } from '../../core/src/transport/index.ts';
import { parseKrskPayload } from '../../core/src/transport/krsk.ts';
export { createLiveProvider, parseKrskPayload };
`,
);

await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile,
  logLevel: 'silent',
});

const { createLiveProvider, parseKrskPayload } = await import('file://' + outfile);

const results = [];
const lines = [];
function log(ok, msg) {
  results.push({ ok, msg });
  lines.push(`${ok ? 'PASS' : 'FAIL'} ${msg}`);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`);
}

// ---------- офлайн: разбор реального ответа портала ----------
// ответ снят ночью, когда машин на линии нет, — именно этот случай ломал старый парсер
const samplePath = path.join(root, 'core', 'src', 'data', 'krsk-sample.json');
if (fs.existsSync(samplePath)) {
  const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
  const parsed = parseKrskPayload(sample, '6тр', 'tram');
  log(Object.values(parsed.stops).every((list) => list.length > 0), `parse: остановки разобраны (${parsed.stops.A.length} / ${parsed.stops.B.length})`);
  log(parsed.vehicles.length === 0, `parse: пустой список машин не роняет разбор (${parsed.vehicles.length})`);
}
const empty = parseKrskPayload(null, '85', 'bus');
log(Object.keys(empty.stops).length === 0 && empty.vehicles.length === 0, 'parse: null-payload не роняет разбор');

// машина между остановками → позиция считается верно
const withCar = parseKrskPayload(
  {
    marsh_title: '85',
    forecast: '10:00',
    directions: { A: { first: 'A', last: 'B' } },
    ts_line: {
      A: [
        { obj: 'stop', st_title: 'Первая', st_arrive: '10:01' },
        { obj: 'stop', st_title: 'Вторая', st_arrive: '10:03' },
        { obj: 'ts', ts_id: 7, ts_numb: '42', ts_model: 'ЛиАЗ', ts_coment: 'менее 370 метров до «Вторая»' },
        { obj: 'stop', st_title: 'Третья', st_arrive: '10:05' },
      ],
    },
  },
  '85',
  'bus',
);
log(withCar.vehicles.length === 1 && withCar.vehicles[0].meters === 370, `parse: «менее N метров» → ${withCar.vehicles[0]?.meters}`);
log(withCar.vehicles[0]?.stopIndex === 2, `parse: машина между второй и третьей остановкой (stopIndex=${withCar.vehicles[0]?.stopIndex})`);

// ---------- живой источник ----------
try {
  const p = createLiveProvider();
  const routes = await p.routes();
  log(routes.length >= 60, `каталог: маршрутов ${routes.length}`);
  log(routes.every((r) => r.stopsCount && r.stopsCount > 1), 'каталог: у каждого маршрута есть остановки');

  const route = routes.find((r) => r.number === '85') ?? routes[0];
  log(!!route, `выбран ${route?.kind} ${route?.number}`);

  const stops = await p.routeStops(route);
  log(stops.length > 5, `${route.number}: остановок по порядку ${stops.length}`);
  log(stops.every((s) => /[А-Яа-яЁё]/.test(s.name)), `${route.number}: названия на кириллице (${stops[0]?.name})`);

  const vehicles = await p.vehicles(route);
  log(Array.isArray(vehicles), `${route.number}: машин на линии ${vehicles.length}`);

  const street = routes.find((r) => r.number === '7') ?? routes[1];
  const other = await p.vehicles(street);
  log(Array.isArray(other), `${street.number}: ответ по другому маршруту (${other.length})`);
  const parsed = await p.fetchRaw(street);
  log(Object.values(parsed.stops).some((l) => l.length > 3), `${street.number}: портал отдал ${parsed.stops.A?.length ?? 0} остановок`);
} catch (e) {
  log(false, `живой источник: ${e.message}`);
}

fs.rmSync(entry, { force: true });
fs.rmSync(outfile, { force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} ok`);

// отчёт кладём рядом со скриншотами — логи Actions из песочницы не читаются
const out = path.resolve(root, 'ci', 'shots');
try {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(
    path.join(out, 'live-check.txt'),
    [`Проверки: ${results.length - failed.length}/${results.length}`, '', ...lines, ''].join('\n'),
    'utf8',
  );
} catch {}

process.exit(failed.length ? 1 : 0);

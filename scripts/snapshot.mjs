/**
 * Снимает срез живых данных Красноярска и кладёт его в data/live/krsk.json.
 *
 * Зачем: портал mu-kgt.ru не отдаёт CORS-заголовки, поэтому веб-версия
 * не может обращаться к нему напрямую. Срез делает GitHub Actions и публикует
 * в ветке `ci/live`, откуда браузер читает JSON по обычному HTTPS
 * (raw.githubusercontent.com отдаёт `access-control-allow-origin: *`).
 * В APK нативный мост работает без этого.
 *
 * Запуск: node scripts/snapshot.mjs   (в CI, каждые 10 минут)
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// esbuild уже стоит в web/ (зависимость vite) — берём его оттуда, чтобы не плодить пакеты
const requireWeb = createRequire(path.join(root, 'web', 'package.json'));
const { build } = requireWeb('esbuild');
const entry = path.join(root, 'scripts', '.snapshot-entry.ts');
const bundle = path.join(root, 'scripts', '.snapshot-bundle.mjs');
const outDir = path.join(root, 'data', 'live');

writeFileSync(entry, `export { KrskProvider } from '../core/src/transport/krsk';\n`);

await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: bundle,
  logLevel: 'silent',
  loader: { '.json': 'json' },
});

mkdirSync(outDir, { recursive: true });

/** Портал может отвечать медленно: параллелим по 4 запроса. */
const CONCURRENCY = 4;
/** Табло собираем не для всех остановок — файл должен оставаться лёгким. */
const MAX_BOARDS = 120;

async function main() {
  const mod = await import('file://' + bundle);
  const provider = new mod.KrskProvider({ timeoutMs: 25_000 });
  const routes = await provider.routes();
  const stops = provider.stops ? await provider.stops() : [];

  const vehicles = [];
  const routeStops = [];
  for (let i = 0; i < routes.length; i += CONCURRENCY) {
    const chunk = routes.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(chunk.map((route) => provider.fetchRaw(route)));
    results.forEach((res, k) => {
      const route = chunk[k];
      if (res.status !== 'fulfilled') return;
      const parsed = res.value;
      const dirs = {};
      for (const [dir, list] of Object.entries(parsed.stops)) {
        if (list.length) dirs[dir] = list;
      }
      if (Object.keys(dirs).length) routeStops.push({ routeId: route.id, directions: dirs });
      for (const v of parsed.vehicles) {
        // прогнозы ближайших остановок — чтобы карточка машины работала из среза
        const list = parsed.stops[v.direction] ?? [];
        const upcoming = list
          .slice(v.stopIndex, v.stopIndex + 4)
          .map((s) => s.eta)
          .filter((a) => a && a.minutes !== undefined);
        vehicles.push({
          id: v.id,
          routeId: route.id,
          routeNumber: route.number,
          kind: route.kind,
          direction: v.direction,
          stopIndex: v.stopIndex,
          meters: v.meters,
          note: v.distanceText,
          label: v.number || undefined,
          model: v.model,
          atEndstop: v.atEndstop,
          upcoming: upcoming.length ? upcoming : undefined,
        });
      }
    });
    const live = results.filter((r) => r.status === 'fulfilled').length;
    console.log(`${Math.min(i + CONCURRENCY, routes.length)}/${routes.length} маршрутов, ответили ${live}, машин ${vehicles.length}`);
    if (vehicles.length >= 1200) break;
  }

  // Табло: собираем по остановкам, через которые идёт больше всего маршрутов,
  // чтобы срез не разросся (каждое табло — это запросы по всем маршрутам).
  const boards = {};
  const popular = [...stops].sort((a, b) => (b.routes?.length ?? 0) - (a.routes?.length ?? 0)).slice(0, MAX_BOARDS);
  for (const stop of popular) {
    try {
      const board = await provider.stopBoard(stop);
      if (board.entries.length) boards[stop.id] = board;
    } catch {
      /* отдельная остановка могла не ответить */
    }
  }

  const payload = {
    at: Date.now(),
    cities: {
      krsk: {
        city: 'krsk',
        at: Date.now(),
        source: provider.label,
        vehicles,
        routes: routeStops,
        stops,
        boards,
      },
    },
  };
  writeFileSync(path.join(outDir, 'krsk.json'), JSON.stringify(payload));
  writeFileSync(path.join(outDir, 'snapshot.json'), JSON.stringify(payload));
  console.log(
    `krsk: маршрутов ${routes.length}, машин ${vehicles.length}, ` +
      `с остановками ${routeStops.length}, остановок ${stops.length}, табло ${Object.keys(boards).length}`,
  );
}

try {
  await main();
} finally {
  rmSync(entry, { force: true });
  rmSync(bundle, { force: true });
}

#!/usr/bin/env node
/**
 * Смоук-тест парсера Красноярска без сети: берём реальный ответ портала
 * (снятый ночью — без машин) и проверяем, что разбор даёт остановки,
 * не падает на пустом payload и правильно считает позицию машины.
 *
 * Запуск: node core/scripts/check-parsers.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
// esbuild стоит в web/ (зависимость vite) — не тянем второй экземпляр в core
const requireWeb = createRequire(join(root, 'web', 'package.json'));
const { build } = requireWeb('esbuild');
const work = mkdtempSync(join(tmpdir(), 'busbus-parser-'));
const entry = join(work, 'entry.ts');
const bundle = join(work, 'bundle.mjs');

writeFileSync(
  entry,
  `export { parseKrskPayload, krkKindOf, krkQueryOf, KrskProvider, krkAllRoutes, krkStopsIndex, krkRoutesAtStop, krkStopSides, krkStaticStops } from '${join(root, 'core/src/transport/krsk.ts').replace(/\\/g, '/')}';
export { installAndroidBridge, isNativeHttp, setHttpImpl, httpGet } from '${join(root, 'core/src/transport/http.ts').replace(/\\/g, '/')}';
export { loadSnapshot, SnapshotProvider } from '${join(root, 'core/src/transport/snapshot.ts').replace(/\\/g, '/')}';
export { DemoProvider } from '${join(root, 'core/src/data/demo.ts').replace(/\\/g, '/')}';
export { createProvider } from '${join(root, 'core/src/transport/index.ts').replace(/\\/g, '/')}';
export { KIND_LABEL, KIND_COLOR } from '${join(root, 'core/src/transport/types.ts').replace(/\\\\/g, '/')}';
export { haversineM, nearestStops, formatDistance, walkMinutes, hasGeoData } from '${join(root, 'core/src/geo.ts').replace(/\\\\/g, '/')}';
export { parseVersion, isNewer } from '${join(root, 'core/src/update.ts').replace(/\\/g, '/')}';
export { Store, normalizeRefreshSec, defaultRefreshSec, REFRESH_DEMO_SEC, REFRESH_LIVE_SEC, normalizeTileScale, TILE_SCALE_MIN, TILE_SCALE_MAX, THEMES, RECENT_LIMIT } from '${join(root, 'core/src/ui/store.ts').replace(/\\/g, '/')}';
export { planRoute, groupPlans, planSummary, planStops } from '${join(root, 'core/src/plan.ts').replace(/\\/g, '/')}';
export { parseWeather, weatherEmoji, weatherText, weatherUrl, WEATHER_TTL_MS } from '${join(root, 'core/src/weather.ts').replace(/\\/g, '/')}';
export { journalLog, journalList, journalCounts, journalClear, journalText, journalTime, JOURNAL_LIMIT } from '${join(root, 'core/src/journal.ts').replace(/\\/g, '/')}';
`,
);
await build({
  entryPoints: [entry],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: bundle,
  logLevel: 'silent',
});
const {
  parseKrskPayload,
  krkKindOf,
  krkQueryOf,
  installAndroidBridge,
  isNativeHttp,
  setHttpImpl,
  httpGet,
  loadSnapshot,
  SnapshotProvider,
  DemoProvider,
  createProvider,
  Store,
  normalizeRefreshSec,
  defaultRefreshSec,
  REFRESH_DEMO_SEC,
  REFRESH_LIVE_SEC,
  normalizeTileScale,
  TILE_SCALE_MIN,
  TILE_SCALE_MAX,
  THEMES,
  RECENT_LIMIT,
  planRoute,
  groupPlans,
  planSummary,
  planStops,
  parseWeather,
  weatherEmoji,
  weatherText,
  weatherUrl,
  WEATHER_TTL_MS,
  journalLog,
  journalList,
  journalCounts,
  journalClear,
  journalText,
  journalTime,
  JOURNAL_LIMIT,
  parseVersion,
  isNewer,
  haversineM,
  nearestStops,
  formatDistance,
  walkMinutes,
  hasGeoData,
  KIND_LABEL,
  KIND_COLOR,
  KrskProvider,
  krkAllRoutes,
  krkStopsIndex,
  krkRoutesAtStop,
  krkStopSides,
  krkStaticStops,
} = await import('file://' + bundle);

let failures = 0;
const ok = (cond, msg, extra) => {
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failures++;
    console.log(`  ✗ ${msg}${extra ? ' — ' + extra : ''}`);
  }
};

console.log('\n== Красноярск: реальный ответ портала (ночь, без машин) ==');
const raw = JSON.parse(readFileSync(join(root, 'core/src/data/krsk-sample.json'), 'utf8'));
const parsed = parseKrskPayload(raw, '6тр', 'tram');
ok(parsed.stops.A.length === 28, 'направление A: 28 остановок', `n=${parsed.stops.A.length}`);
ok(parsed.stops.B.length === 24, 'направление B: 24 остановки', `n=${parsed.stops.B.length}`);
ok(parsed.vehicles.length === 0, 'машин ночью нет — и это не ошибка');
ok(parsed.stops.A[0].name === 'Предмостная площадь', 'первая остановка A распознана', parsed.stops.A[0].name);

console.log('\n== Красноярск: пустой и битый payload ==');
ok(parseKrskPayload(null, '85', 'bus').vehicles.length === 0, 'null не роняет разбор');
ok(parseKrskPayload({}, '85', 'bus').stops.A === undefined, 'пустой объект даёт пустой результат');
ok(parseKrskPayload({ ts_line: { A: null } }, '85', 'bus').vehicles.length === 0, 'null вместо массива строк не роняет разбор');

console.log('\n== Красноярск: машина между остановками ==');
const live = parseKrskPayload(
  {
    marsh_title: '85',
    forecast: '10:00',
    ts_line: {
      A: [
        { obj: 'stop', st_title: 'Первая', st_arrive: '10:01' },
        { obj: 'stop', st_title: 'Вторая', st_arrive: '10:03' },
        { obj: 'ts', ts_id: 7, ts_numb: '42', ts_model: 'ЛиАЗ', ts_coment: 'менее 370 метров до «Вторая»' },
        { obj: 'stop', st_title: 'Третья', st_arrive: '10:05' },
      ],
    },
    ts_endstop: [{ obj: 'ts', ts_id: 8, ts_numb: '43' }],
  },
  '85',
  'bus',
);
ok(live.vehicles.length === 2, 'две машины: на линии и на конечной', `n=${live.vehicles.length}`);
ok(live.vehicles[0].meters === 370, '«менее 370 метров» → 370', live.vehicles[0].meters);
ok(live.vehicles[0].stopIndex === 2, 'машина едет ко второй остановке (индекс 2)', live.vehicles[0].stopIndex);
ok(live.vehicles[1].atEndstop === true, 'машина на конечной помечена');

// ts_endstop словарём по направлениям: конечная в конце A и в начале A
const dict = parseKrskPayload(
  {
    forecast: '10:00',
    ts_line: { A: [{ obj: 'stop', st_title: 'Первая' }, { obj: 'stop', st_title: 'Вторая' }, { obj: 'stop', st_title: 'Третья' }] },
    ts_endstop: {
      A: [{ obj: 'ts', ts_id: 11, ts_numb: '11', dgt: 1000 }],
      B: [{ obj: 'ts', ts_id: 12, ts_numb: '12', dgt: 1000 }],
    },
  },
  '85',
  'bus',
);
const endA = dict.vehicles.find((v) => v.number === '11');
const endB = dict.vehicles.find((v) => v.number === '12');
ok(endA?.direction === 'A' && endA?.atEndstop === true, 'конечная A — на своём направлении');
ok(endA?.stopIndex === 3, 'конечная A стоит в конце схемы, а не наверху', endA?.stopIndex);
ok(endB?.stopIndex === 0, 'конечная B зеркалится в начало схемы', endB?.stopIndex);

// дубль «в линии и на конечной» схлопывается по бортовому номеру
const dup = parseKrskPayload(
  {
    ts_line: { A: [{ obj: 'stop', st_title: 'Первая' }, { obj: 'ts', ts_id: 5, ts_numb: '77', ts_coment: 'менее 90 метров' }] },
    ts_endstop: [{ obj: 'ts', ts_id: 5, ts_numb: '77' }],
  },
  '85',
  'bus',
);
ok(dup.vehicles.length === 1, 'одна машина — одна плашка, даже если пришла дважды', dup.vehicles.length);

// время сервера с секундами и «нет навигации» — не ошибка, а позиция без свежих координат
const secs = parseKrskPayload(
  {
    forecast: '16:23:40',
    ts_line: {
      A: [
        { obj: 'stop', st_title: 'Первая', st_arrive: '16:25' },
        { obj: 'ts', ts_id: 9, ts_numb: '99', ts_coment: 'нет навигации более 2 мин.' },
      ],
    },
  },
  '85',
  'bus',
);
ok(secs.vehicles.length === 1, 'машина без свежей навигации остаётся на линии');
ok(secs.vehicles[0].noSignal === true && secs.vehicles[0].meters === undefined, '«нет навигации» не выдаётся за расстояние');
ok(secs.stops.A[0].eta?.minutes === 2, 'время сервера с секундами даёт прогноз', secs.stops.A[0].eta?.minutes);
ok(live.stops.A[0].eta?.minutes === 1, 'прогноз первой остановки — 1 мин', live.stops.A[0].eta?.minutes);

console.log('\n== Вид транспорта по номеру ==');
ok(krkKindOf('4т') === 'trolley', '4т — троллейбус');
ok(krkKindOf('6тр') === 'tram', '6тр — трамвай');
ok(krkKindOf('1э') === 'electro', '1э — электробус');
ok(krkKindOf('85') === 'bus', '85 — автобус');
ok(krkQueryOf('6тр', 'tram') === '6тр' && krkQueryOf('85', 'bus') === '85', 'запрос к порталу собирается верно');

console.log('\n== Живой режим: мост Android и кнопка «Обновить» ==');

// Без моста веб обязан брать срез — портал не отдаёт CORS
setHttpImpl(async () => ({ status: 200, text: '{}', headers: {} }));
ok(isNativeHttp() === false, 'в браузере нативный режим выключен');

// В APK мост обязан включать нативный режим: иначе приложение читает срез
// и живой режим «замирает» на моменте сборки файла
globalThis.BusBusAndroid = {
  httpGet: (url) => JSON.stringify({ status: 200, text: '{"url":"' + url + '"}', headers: {} }),
};
ok(installAndroidBridge() === true, 'мост Android устанавливается');
ok(isNativeHttp() === true, 'мост включает прямой доступ к порталу (не срез)');
delete globalThis.BusBusAndroid;

// Асинхронный мост: сеть не блокирует интерфейс, ответ приходит в JS-колбэк.
// Раньше синхронный httpGet держал поток WebView до таймаута — приложение
// выглядело зависшим, не открывались экраны.
let asyncCalls = 0;
globalThis.BusBusAndroid = {
  httpGetAsync: (url, id) => {
    asyncCalls++;
    setTimeout(
      () => globalThis.BusBusHttp.onResponse(id, JSON.stringify({ status: 200, text: '{"ok":1}', headers: {} })),
      0,
    );
  },
};
ok(installAndroidBridge() === true, 'асинхронный мост Android устанавливается');
const asyncRes = await httpGet('https://example.org/x');
ok(asyncRes.status === 200 && asyncRes.text.includes('ok'), 'ответ приходит через BusBusHttp.onResponse', asyncRes.text);
ok(asyncCalls === 1, 'запрос уходит в нативную часть, а не блокирует JS', String(asyncCalls));

// Метод моста вызывается через объект, а не «отвязанной» функцией: Android
// отказывает такому вызову («Java bridge method can't be invoked on a
// non-injected object»), и приложение оставалось без данных портала.
let thisWasBridge = false;
const strictBridge = {
  httpGetAsync(url, id) {
    thisWasBridge = this === strictBridge;
    if (!thisWasBridge) {
      throw new Error("Error invoking httpGetAsync: Java bridge method can't be invoked on a non-injected object");
    }
    setTimeout(
      () => globalThis.BusBusHttp.onResponse(id, JSON.stringify({ status: 200, text: '{"marsh":1}', headers: {} })),
      0,
    );
  },
};
globalThis.BusBusAndroid = strictBridge;
installAndroidBridge();
const strictRes = await httpGet('https://example.org/z');
ok(thisWasBridge, 'мост вызывается у своего объекта (иначе Android отвечает non-injected object)');
ok(strictRes.text.includes('marsh'), 'ответ через строгий мост доходит до ядра', strictRes.text);

// Молчащая нативная часть — таймаут в JS, а не вечное ожидание.
globalThis.BusBusAndroid = { httpGetAsync: () => {} };
installAndroidBridge();
let timedOut = false;
try {
  await httpGet('https://example.org/y', { timeoutMs: 40 });
} catch {
  timedOut = true;
}
ok(timedOut, 'если нативная часть молчит, запрос падает по таймауту, а не висит');
delete globalThis.BusBusAndroid;
delete globalThis.BusBusHttp;

// Кнопка «Обновить» должна перечитывать файл, а не отдавать память
let fetches = 0;
const snapshot = {
  at: Date.now(),
  cities: {
    krsk: { city: 'krsk', at: Date.now(), source: 'test', vehicles: [], routes: [], stops: [], boards: {} },
  },
};
setHttpImpl(async () => {
  fetches++;
  return { status: 200, text: JSON.stringify(snapshot), headers: {} };
});
const provider = new SnapshotProvider();
ok(provider.snapshots === true, 'источник-срез помечает себя, чтобы UI не выдавал его за портал');
await provider.vehicles({ id: 'bus:85', city: 'krsk', kind: 'bus', number: '85', sourceId: '85', from: '', to: '', stopsCount: 2 });
const afterFirst = fetches;
await provider.vehicles({ id: 'bus:85', city: 'krsk', kind: 'bus', number: '85', sourceId: '85', from: '', to: '', stopsCount: 2 });
ok(fetches === afterFirst, 'повторный показ идёт из кэша — без лишних запросов');
provider.invalidate();
await provider.vehicles({ id: 'bus:85', city: 'krsk', kind: 'bus', number: '85', sourceId: '85', from: '', to: '', stopsCount: 2 });
ok(fetches === afterFirst + 1, 'после «Обновить» срез перечитывается заново', `fetches=${fetches}`);
loadSnapshot(false);

// Срез снимается раз в 10 минут: прогнозы в нём к моменту просмотра уже
// устарели. Поэтому время прибытия из среза не показываем совсем — иначе
// приложение врёт относительно официального, где данные живые.
let fetchCount = 0;
setHttpImpl(async () => {
  fetchCount++;
  return {
    status: 200,
    text: JSON.stringify({
      at: Date.now(),
      cities: {
        krsk: {
          city: 'krsk',
          at: Date.now(),
          source: 'test',
          vehicles: [],
          routes: [
            {
              routeId: 'bus:85',
              directions: {
                A: [
                  { name: 'Первая', eta: { stop: 'Первая', time: '10:00', minutes: 5 } },
                  { name: 'Вторая', eta: { stop: 'Вторая', time: '10:03', minutes: 8 } },
                ],
              },
            },
          ],
          stops: [],
          boards: {},
        },
      },
    }),
    headers: {},
  };
});
const snapForEta = new SnapshotProvider();
const staleStops = await snapForEta.routeStops(
  { id: 'bus:85', city: 'krsk', kind: 'bus', number: '85', sourceId: '85', from: '', to: '', stopsCount: 2 },
  'A',
);
ok(staleStops.length > 0, 'срез всё равно отдаёт список остановок', `n=${staleStops.length}`);
ok(
  staleStops.every((s) => s.eta === undefined),
  'просроченные прогнозы из среза не показываются как текущие',
  JSON.stringify(staleStops.map((s) => s.eta?.minutes)),
);

console.log('\n== Настройки: живой режим по умолчанию и чистое избранное ==');
// эмуляция localStorage: в Node его нет, а Store читает его при создании
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
let store = new Store();
ok(store.get().mode === 'live', 'первый запуск открывается в живом режиме', store.get().mode);
// интервал по умолчанию должен соответствовать режиму, иначе живой режим
// начнёт дёргать портал каждые 5 секунд
ok(store.get().refreshSec === 15, 'в живом режиме интервал по умолчанию 15 с', store.get().refreshSec);
// По просьбе пользователя обратные машины по умолчанию не показываем.
ok(store.get().showReturn === false, 'обратные автобусы по умолчанию скрыты', store.get().showReturn);
ok(store.get().favorites.length === 0, 'в избранном на старте пусто', JSON.stringify(store.get().favorites));

// у тех, кто уже открывал приложение, 85-й лежал в localStorage как «дефолт»
mem.set('busbus.settings.v2', JSON.stringify({ mode: 'live', favorites: ['bus:85', 'tram:6тр'] }));
store = new Store();
ok(store.get().favorites.includes('tram:6тр'), 'личные закладки не страдают', JSON.stringify(store.get().favorites));
ok(store.get().mode === 'live', 'выбранный пользователем живой режим не сбрасывается', store.get().mode);

// смена умолчания не должна выбивать тех, кто уже выбрал демо вручную
mem.clear();
mem.set('busbus.settings.v2', JSON.stringify({ mode: 'demo', refreshSec: 5, showReturn: false }));
store = new Store();
// демо в старом сохранении неотличимо от старого умолчания: переводим на живой,
// но интервал пользователя (не 5 с по умолчанию) не отбираем
ok(store.get().mode === 'live', 'старое демо-умолчание переходит на живой режим', store.get().mode);
ok(store.get().refreshSec === 15, 'ненастроенный интервал меняется на живой', String(store.get().refreshSec));
ok(store.get().showReturn === false, 'выключенные обратные автобусы сохраняются', store.get().showReturn);

// осознанный выбор демо (после переключения в настройках) не перебивается
mem.clear();
store = new Store();
store.set({ mode: 'demo' });
ok(new Store().get().mode === 'demo', 'демо, выбранное вручную, переживает перезапуск', new Store().get().mode);
ok(JSON.parse(mem.get('busbus.settings.v2')).modeChosen === true, 'выбор режима помечается');

// старое сохранение без поля showReturn не должно ломать настройки
mem.clear();
mem.set('busbus.settings.v2', JSON.stringify({ mode: 'live', theme: 'light' }));
store = new Store();
ok(store.get().showReturn === false, 'без сохранённого значения обратные скрыты', store.get().showReturn);
ok(store.get().theme === 'light', 'старое сохранение не теряет тему', store.get().theme);

// важно: миграция не должна «самозакрываться» на свежей установке, иначе
// у человека с уже сохранёнными настройками 85-й так и останется в списке
mem.clear();
mem.set('busbus.settings.v2', JSON.stringify({ mode: 'live', favorites: ['bus:85', 'tram:6тр'] }));
store = new Store();
ok(!store.get().favorites.includes('bus:85'), '85-й убирается и в сохранённых настройках', JSON.stringify(store.get().favorites));
ok(JSON.parse(mem.get('busbus.settings.v2')).favoritesCleaned === true, 'флаг чистки записан вместе с настройками');

// вернул вручную после миграции — это его выбор, не трогаем
store.toggleFavorite('bus:85');
store = new Store();
ok(store.get().favorites.includes('bus:85'), 'после миграции 85-й можно добавить обратно', JSON.stringify(store.get().favorites));

// служебный флаг не должен съедать остальные настройки
mem.clear();
mem.set('busbus.settings.v2', JSON.stringify({ theme: 'light', favorites: [] }));
store = new Store();
ok(store.get().theme === 'light', 'тема переживает запись служебного флага', store.get().theme);

console.log('\n== Демо повторяет живой режим (онлайн) ==');
// Источник отдаёт реальный срез: демо должно показать те же борта и позиции
const mirrorSnap = {
  at: Date.now(),
  cities: {
    krsk: {
      city: 'krsk', at: Date.now(), source: 'test',
      vehicles: [
        { id: 'krsk:1', routeId: 'bus:21', routeNumber: '21', kind: 'bus', direction: 'A', stopIndex: 4, meters: 250, label: 'М 418 ТА' },
        { id: 'krsk:2', routeId: 'bus:21', routeNumber: '21', kind: 'bus', direction: 'B', stopIndex: 7, meters: 90, label: 'С 885 ОУ' },
      ],
      routes: [
        { routeId: 'bus:21', directions: { A: [{ name: 'Спортзал', eta: { stop: 'Спортзал', time: '10:00', minutes: 5 } }] } },
      ],
      stops: [], boards: {},
    },
  },
};
setHttpImpl(async () => ({ status: 200, text: JSON.stringify(mirrorSnap), headers: {} }));
const route21 = { id: 'bus:21', city: 'krsk', kind: 'bus', number: '21', sourceId: '21', from: '', to: '', stopsCount: 42 };
const liveProvider = createProvider('live');
const demoProvider = createProvider('demo');
const liveV = await liveProvider.vehicles(route21);
const demoV = await demoProvider.vehicles(route21);
ok(demoV.length === liveV.length, 'машин столько же, сколько в живом режиме', `${demoV.length} vs ${liveV.length}`);
ok(
  demoV.map((v) => v.label).sort().join() === liveV.map((v) => v.label).sort().join(),
  'те же бортовые номера',
  demoV.map((v) => v.label).join(','),
);
ok(
  demoV.every((v) => {
    const l = liveV.find((x) => x.id === v.id);
    return l && l.stopIndex === v.stopIndex && l.meters === v.meters;
  }),
  'те же позиции и расстояния',
);
ok(demoProvider.mirroring === true, 'демо сообщает, что показывает живые данные');

// Источник упал — демо не показывает пустоту, а уходит в симуляцию.
// Кэш среза (90 с) сбрасываем: иначе «офлайн» проверял бы старое поведение.
setHttpImpl(async () => {
  throw new Error('offline');
});
new SnapshotProvider().invalidate();
const demoOffline = createProvider('demo');
demoOffline['lastLive'].at = 0; // как будто живых данных давно не было
const offV = await demoOffline.vehicles(route21);
ok(offV.length > 0, 'без сети демо отдаёт симуляцию, а не пустой экран', `машин ${offV.length}`);
ok(demoOffline.mirroring === false, 'демо честно сообщает, что работает симуляция');
const offStops = await demoOffline.routeStops(route21, 'A');
ok(offStops.length > 0, 'остановки в симуляции тоже есть', `n=${offStops.length}`);
ok(offStops.some((s) => s.eta !== undefined), 'и прогнозы считаются от симулированных машин');

console.log('\n== Автообновление: интервал из настроек ==');
ok(REFRESH_DEMO_SEC === 5, 'в демо по умолчанию 5 секунд', String(REFRESH_DEMO_SEC));
ok(REFRESH_LIVE_SEC === 15, 'в живом режиме по умолчанию 15 секунд', String(REFRESH_LIVE_SEC));
ok(defaultRefreshSec('demo') === 5 && defaultRefreshSec('live') === 15, 'интервал по умолчанию зависит от режима');

// любое значение в разумных пределах, 0 — выключено
ok(normalizeRefreshSec(7, 5) === 7, 'своё значение 7 с принимается', String(normalizeRefreshSec(7, 5)));
ok(normalizeRefreshSec('10', 5) === 10, 'строка из поля ввода приводится к числу', String(normalizeRefreshSec('10', 5)));
ok(normalizeRefreshSec(0, 5) === 0, '0 выключает автообновление', String(normalizeRefreshSec(0, 5)));
ok(normalizeRefreshSec(-3, 5) === 1, 'отрицательное значение поднимается до 1 с', String(normalizeRefreshSec(-3, 5)));
ok(normalizeRefreshSec(99999, 5) === 600, 'слишком большое обрезается до 600 с', String(normalizeRefreshSec(99999, 5)));
ok(normalizeRefreshSec('abc', 5) === 5, 'мусор в поле не ломает настройку', String(normalizeRefreshSec('abc', 5)));
ok(normalizeRefreshSec('', 9) === 9, 'пустое поле сохраняет прежнее значение', String(normalizeRefreshSec('', 9)));
ok(normalizeRefreshSec(7.6, 5) === 8, 'дробное значение округляется', String(normalizeRefreshSec(7.6, 5)));

// настройка переживает перезапуск
mem.clear();
store = new Store();
ok(store.get().refreshSec === 15, 'свежая установка: 15 с (живой режим)', String(store.get().refreshSec));
store.set({ refreshSec: 12 });
ok(new Store().get().refreshSec === 12, 'выбранный интервал сохраняется между запусками', String(new Store().get().refreshSec));
// сохранённый ранее мусор не ломает приложение
mem.clear();
mem.set('busbus.settings.v2', JSON.stringify({ refreshSec: 'ppp' }));
ok(new Store().get().refreshSec === 15, 'битое сохранённое значение заменяется умолчанием', String(new Store().get().refreshSec));

console.log('\n== Демо: движение в метрах, а не в остановках ==');
const demo = new DemoProvider();
const demoRoutes = await demo.routes();
const route85 = demoRoutes.find((r) => r.number === '85' && r.kind === 'bus');
const first = await demo.vehicles(route85);
ok(first.length > 0, 'на 85-м есть машины', `n=${first.length}`);
const near = first.filter((v) => v.meters <= 1200);
ok(near.length > 0, 'расстояния до остановок правдоподобны (≤ 1,2 км)', near.map((v) => v.meters).join(','));
const maxMeters = Math.max(...first.map((v) => v.meters));
ok(maxMeters < 6000, 'нет «телепорта» через полмаршрута', `max=${maxMeters}`);

// За 10 «секунд» машина проходит ~85 м, а не несколько остановок
const before = new Map(first.map((v) => [v.id, v.stopIndex * 10000 + v.meters]));
demo['lastTick'] = Date.now() - 10_000;
const later = await demo.vehicles(route85);
let skipped = 0;
for (const v of later) {
  const prevIndex = Math.floor((before.get(v.id) ?? 0) / 10000);
  if (v.stopIndex - prevIndex > 1) skipped++;
}
ok(skipped === 0, 'за 10 секунд машина не проскакивает остановки', `skipped=${skipped}`);

// Прогнозы на остановках должны идти от машины, а не от начала маршрута
const r21 = demoRoutes.find((r) => r.number === '21' && r.kind === 'bus');
const d21 = demo['demos'].find((d) => d.route.number === '21' && d.route.kind === 'bus');
const stops21 = await demo.routeStops(r21, 'A');
const withEta = stops21.filter((s) => s.eta?.minutes !== undefined);
ok(withEta.length > 0, 'в демо есть прогнозы на остановках', `${withEta.length}/${stops21.length}`);
// Портал присылает 0 и для остановок, у которых машина подъезжает прямо
// сейчас, и для уже проеханных. Ноль — штатное значение, а не ошибка.
ok(
  withEta.every((s) => s.eta.minutes >= 0),
  'прогноз не бывает отрицательным',
);
const mins = withEta.map((s) => s.eta.minutes);
// Прогноз как на портале: время идёт от ближайшей машины и обнуляется там,
// где проезжает очередная — то есть монотонность только внутри перегона,
// а не по всему маршруту.
// Форма как у портала: от ближайшей машины время только растёт (борт едет
// к конечной), а на остановках позади неё стоит 0 — их борт уже проехал.
// Пример портала для 21-го: 7 9 9 11 12 14 16 18 | 0 0 1 2 4 | 0 2 4 ...
const firstRise = mins.findIndex((m) => m > 0);
ok(firstRise >= 0, 'прогноз где-то растёт', `mins=${mins.slice(0, 10)}`);
const after = mins.slice(firstRise);
const strictlyRises = after.slice(1).every((m, i) => m >= after[i]);
ok(strictlyRises, 'после ближайшей машины прогноз только растёт', after.slice(0, 8).join(','));
ok(mins.some((m) => m === 0), 'на проеханных остановках стоит 0, как на портале');
ok(
  stops21.every((s) => s.eta !== undefined),
  'прогноз есть у каждой остановки — как в ответе портала',
  `${stops21.filter((s) => s.eta === undefined).length} без прогноза`,
);

// Плотность машин должна повторять живой портал (~1 машина на км), а не «3 на всё»
const tables = [
  ['21', 10.6, 10],
  ['85', 17.5, 15],
];
for (const [num, km, minCars] of tables) {
  const d = demo['demos'].find((x) => x.route.number === num && x.route.kind === 'bus');
  ok(d.count >= minCars, `${num}-й (${km} км): машин ${d.count}, а не 3–5`, `count=${d.count}`);
}
const total = demo['demos'].reduce((sum, d) => sum + d.count, 0);
ok(total > 600, 'в демо примерно столько же машин, сколько в живом срезе (~740)', `total=${total}`);

// Машины одной стороны не должны сбиваться в начало линии
const demo21 = demo['demos'].find((x) => x.route.number === '21' && x.route.kind === 'bus');
const simsA = demo['sim'].filter((v) => v.demo === demo21 && v.direction === 'A');
const positions = simsA.map((v) => v.pos / (demo21.legsA.reduce((a, b) => a + b, 0) || 1)).sort((a, b) => a - b);
ok(positions[positions.length - 1] > 0.8, 'машины расходятся по всей длине линии', `крайняя на ${(positions[positions.length - 1] * 100).toFixed(0)}%`);


// --- скорость: экран маршрута не должен заваливать портал запросами ---
// Тап по остановке раньше опрашивал все 68 маршрутов города (десятки секунд),
// а открытие маршрута — три запроса к одному и тому же адресу.
const krkSampleText = readFileSync(join(root, 'core/src/data/krsk-sample.json'), 'utf8');
let portalCalls = 0;
setHttpImpl(async () => {
  portalCalls++;
  return { status: 200, text: krkSampleText, headers: {} };
});
const liveP = new KrskProvider();
const routeForCache = krkAllRoutes().find((r) => r.number === '21' && r.kind === 'bus');

portalCalls = 0;
await Promise.all([liveP.routeStops(routeForCache, 'A'), liveP.vehicles(routeForCache), liveP.routeStops(routeForCache, 'A')]);
ok(portalCalls === 1, 'открытие маршрута — один запрос к порталу', `запросов: ${portalCalls}`);

portalCalls = 0;
await Promise.all([liveP.vehicles(routeForCache), liveP.routeStops(routeForCache, 'B')]);
ok(portalCalls === 0, 'смена направления не ходит в портал повторно', `запросов: ${portalCalls}`);

liveP.invalidate();
portalCalls = 0;
await liveP.vehicles(routeForCache);
ok(portalCalls === 1, 'кнопка «Обновить» сбрасывает кэш и идёт за свежими', `запросов: ${portalCalls}`);

// остановка знает свои маршруты из каталога — без опроса всего города
const boardStop = krkStopsIndex().find((s) => krkRoutesAtStop(s.name).length > 1) ?? krkStopsIndex()[0];
const stopRoutes = krkRoutesAtStop(boardStop.name);
ok(stopRoutes.length > 0 && stopRoutes.length < krkAllRoutes().length, 'маршруты остановки берутся из каталога', `${stopRoutes.length} из ${krkAllRoutes().length}`);

const boardP = new KrskProvider();
portalCalls = 0;
await boardP.stopBoard({ id: boardStop.id, name: boardStop.name });
ok(portalCalls === stopRoutes.length, 'табло опрашивает только свои маршруты, а не весь город', `запросов: ${portalCalls}, маршрутов у остановки: ${stopRoutes.length}`);

portalCalls = 0;
await boardP.stopBoard({ id: boardStop.id, name: boardStop.name });
ok(portalCalls === 0, 'повторное открытие табло мгновенное — из кэша', `запросов: ${portalCalls}`);

// остановки обеих сторон маршрута доступны и различаются
const stopsSideA = await liveP.routeStops(routeForCache, 'A');
const stopsSideB = await liveP.routeStops(routeForCache, 'B');
ok(stopsSideA.length > 0 && stopsSideB.length > 0, 'остановки есть в обе стороны', `A: ${stopsSideA.length}, B: ${stopsSideB.length}`);
ok(stopsSideA[0]?.name !== stopsSideB[0]?.name, 'списки сторон начинаются с разных остановок', `${stopsSideA[0]?.name} / ${stopsSideB[0]?.name}`);

// дедлайн табло: медленный портал не держит экран
const slowP = new KrskProvider({ boardDeadlineMs: 120, cacheTtlMs: 0 });
setHttpImpl(async () => {
  await new Promise((r) => setTimeout(r, 1000));
  return { status: 200, text: krkSampleText, headers: {} };
});
const slowStop = krkStopsIndex().find((s) => krkRoutesAtStop(s.name).length > 4) ?? boardStop;
const t0 = Date.now();
const partial = await slowP.stopBoard({ id: slowStop.id, name: slowStop.name });
const spent = Date.now() - t0;
ok(spent < 900, 'табло отдаёт то, что успело прийти, не дожидаясь всех', `${spent} мс, прибытий ${partial.entries.length}`);
setHttpImpl(async () => ({ status: 200, text: krkSampleText, headers: {} }));


// --- табло остановки: понятно, в какую сторону едет машина ---
// Раньше строка табло показывала только конечную («→ ЛДК»), и по ней нельзя
// было понять, на какую сторону улицы идти. Теперь есть следующая остановка.
const boardPayload = {
  forecast: '12:00',
  directions: {
    A: { first: 'ЛДК', last: 'мкрн. Солнечный (конечная)' },
    B: { first: 'мкрн. Солнечный (конечная)', last: 'ЛДК' },
  },
  ts_line: {
    A: [
      { obj: 'stop', st_title: 'ЛДК', st_arrive: '11:58' },
      { obj: 'stop', st_title: 'Дворец труда', st_arrive: '12:02' },
      { obj: 'stop', st_title: 'Красная площадь', st_arrive: '12:05' },
      { obj: 'stop', st_title: 'мкрн. Солнечный (конечная)', st_arrive: '12:20' },
    ],
    B: [
      { obj: 'stop', st_title: 'мкрн. Солнечный (конечная)', st_arrive: '11:59' },
      { obj: 'stop', st_title: 'Красная площадь', st_arrive: '12:10' },
      { obj: 'stop', st_title: 'Дворец труда', st_arrive: '12:13' },
      { obj: 'stop', st_title: 'ЛДК', st_arrive: '12:17' },
    ],
  },
};
setHttpImpl(async () => ({ status: 200, text: JSON.stringify(boardPayload), headers: {} }));
const boardP2 = new KrskProvider();
const board = await boardP2.stopBoard({ id: 'stop:Дворец труда', name: 'Дворец труда' });
const sides = new Map(board.entries.map((e) => [e.dir, e]));
ok(board.entries.length >= 2, 'табло «Дворец труда» собирает прибытия', String(board.entries.length));
ok(!!sides.get('A')?.nextStop && !!sides.get('B')?.nextStop, 'у прибытия есть следующая остановка');
ok(sides.get('A')?.nextStop !== sides.get('B')?.nextStop, 'стороны различаются следующей остановкой',
  `${sides.get('A')?.nextStop} / ${sides.get('B')?.nextStop}`);
ok(sides.get('A')?.nextStop === 'Красная площадь', 'следующая остановка — соседняя по порядку', String(sides.get('A')?.nextStop));
ok(sides.get('A')?.direction === 'мкрн. Солнечный (конечная)', 'конечная направления подписана', String(sides.get('A')?.direction));
// последняя остановка направления не имеет «следующей» — и это нормально
setHttpImpl(async () => ({ status: 200, text: JSON.stringify(boardPayload), headers: {} }));
const lastP = new KrskProvider();
const lastBoard = await lastP.stopBoard({ id: 'stop:ЛДК', name: 'ЛДК' });
ok(lastBoard.entries.every((e) => e.dir !== 'B' || !e.nextStop), 'на конечной «следующей» нет, а не пустая строка');
setHttpImpl(async () => ({ status: 200, text: krkSampleText, headers: {} }));


// --- стороны остановки: табло показывает ту, где стоит человек ---
// Одна остановка стоит на двух сторонах улицы, у портала это разные номера
// (st_regnum). Раньше табло мешало обе стороны в один список.
const sidePayload = {
  forecast: '12:00',
  directions: {
    A: { first: 'ЛДК', last: 'мкрн. Солнечный (конечная)' },
    B: { first: 'мкрн. Солнечный (конечная)', last: 'ЛДК' },
  },
  ts_line: {
    A: [
      { obj: 'stop', st_title: 'ЛДК', st_regnum: 690, st_arrive: '11:58' },
      { obj: 'stop', st_title: 'Дворец труда', st_regnum: 691, st_arrive: '12:02' },
      { obj: 'stop', st_title: 'Красная площадь', st_regnum: 700, st_arrive: '12:05' },
      { obj: 'stop', st_title: 'мкрн. Солнечный (конечная)', st_regnum: 800, st_arrive: '12:20' },
    ],
    B: [
      { obj: 'stop', st_title: 'мкрн. Солнечный (конечная)', st_regnum: 800, st_arrive: '11:59' },
      { obj: 'stop', st_title: 'Красная площадь', st_regnum: 701, st_arrive: '12:10' },
      { obj: 'stop', st_title: 'Дворец труда', st_regnum: 690, st_arrive: '12:13' },
      { obj: 'stop', st_title: 'ЛДК', st_regnum: 691, st_arrive: '12:17' },
    ],
  },
};
setHttpImpl(async () => ({ status: 200, text: JSON.stringify(sidePayload), headers: {} }));
const sidesP = new KrskProvider();
const sideBoard = await sidesP.stopBoard({ id: 'stop:Дворец труда', name: 'Дворец труда' });
const sideIds = new Set(sideBoard.entries.map((e) => e.side).filter((s) => s !== undefined));
ok(sideBoard.entries.every((e) => e.side !== undefined), 'у каждого прибытия известна сторона остановки');
ok(sideIds.size === 2, 'стороны различаются номером точки в реестре', [...sideIds].join(', '));

const catalogSides = krkStopSides('Дворец труда');
ok(catalogSides.length === 2, 'у «Дворца труда» две стороны', String(catalogSides.length));
ok(
  catalogSides.every((s) => sideIds.has(s.regnum)),
  'номера сторон совпадают с ответом портала',
  catalogSides.map((s) => s.regnum).join(', '),
);
ok(
  new Set(catalogSides.map((s) => s.label)).size === 2,
  'подписи сторон различаются — по ним и выбирать',
  catalogSides.map((s) => s.label).join(' / '),
);

// фильтрация: выбранная сторона показывает только свои прибытия
for (const side of catalogSides) {
  const shown = sideBoard.entries.filter((e) => e.side === undefined || e.side === side.regnum);
  ok(shown.every((e) => e.side === side.regnum), `сторона «${side.label}» показывает только свои прибытия`);
  ok(shown.length < sideBoard.entries.length, `сторона «${side.label}» не дублирует другую`);
}

// подписи сторон по всему каталогу: должны различаться и не тащить внутренние id
const sideNames = new Set();
for (const r of krkAllRoutes()) for (const dir of ['A', 'B']) for (const st of krkStopsIndex()) sideNames.add(st.name);
let sideStops = 0;
let sideDistinct = 0;
let sideDirty = 0;
for (const name of sideNames) {
  const list = krkStopSides(name);
  if (list.length < 2) continue;
  sideStops++;
  if (new Set(list.map((s) => s.label)).size === list.length) sideDistinct++;
  if (list.some((s) => s.label.includes(':'))) sideDirty++;
}
ok(sideDirty === 0, 'в подписях сторон нет служебных id маршрутов');
ok(sideDistinct / sideStops > 0.95, 'подписи сторон различимы почти везде', `${sideDistinct} из ${sideStops}`);
setHttpImpl(async () => ({ status: 200, text: krkSampleText, headers: {} }));


// --- вид: темы и размер плиток ---
mem.clear();
store = new Store();
ok(store.get().tileScale === 0.8, 'плитки по умолчанию мелкие — 80 %', String(store.get().tileScale));
ok(store.get().theme === 'sand', 'тема по умолчанию — песочная', String(store.get().theme));
ok(THEMES.length >= 10, 'тем много на выбор', THEMES.join(', '));
const pastels = ['lavender', 'mint', 'peach', 'sky', 'blush'];
ok(pastels.every((t) => THEMES.includes(t)), 'есть нежные пастельные темы', pastels.join(', '));
ok(THEMES[THEMES.length - 1] === 'auto', '«как в системе» — последней');
const themedStore = new Store();
themedStore.set({ theme: 'lavender' });
ok(themedStore.get().theme === 'lavender', 'пастельная тема сохраняется в настройках');

ok(normalizeTileScale(0.5) === TILE_SCALE_MIN, 'слишком мелкий масштаб поднимается до минимума', String(normalizeTileScale(0.5)));
ok(normalizeTileScale(9) === TILE_SCALE_MAX, 'слишком крупный опускается до максимума', String(normalizeTileScale(9)));
ok(normalizeTileScale('abc') === 1, 'мусор в масштабе не ломает вид', String(normalizeTileScale('abc')));
ok(normalizeTileScale(undefined, 0.8) === 0.8, 'запасное значение масштаба учитывается', String(normalizeTileScale(undefined, 0.8)));
ok(normalizeTileScale(1.23) === 1.23, 'дробный масштаб сохраняется', String(normalizeTileScale(1.23)));

store.set({ tileScale: 1.3, theme: 'amoled' });
const againView = new Store();
ok(againView.get().tileScale === 1.3, 'размер плиток запоминается между запусками', String(againView.get().tileScale));
ok(againView.get().theme === 'amoled', 'выбранная тема запоминается', againView.get().theme);

mem.clear();
mem.set('busbus.settings.v2', JSON.stringify({ theme: 'чёрная-неизвестная', tileScale: 'ppp' }));
const brokenView = new Store();
ok(brokenView.get().theme === 'sand', 'неизвестная тема заменяется темой по умолчанию', brokenView.get().theme);
ok(brokenView.get().tileScale === 0.8, 'битый масштаб заменяется умолчанием — 80 %', String(brokenView.get().tileScale));

// старые сохранения без новых полей открываются с умолчаниями
mem.clear();
mem.set('busbus.settings.v2', JSON.stringify({ mode: 'live', modeDefaultedLive: true }));
const oldSave = new Store();
ok(oldSave.get().tileScale === 0.8 && oldSave.get().theme === 'sand', 'старое сохранение получает новые умолчания вида',
  `${oldSave.get().tileScale}/${oldSave.get().theme}`);
ok(oldSave.get().showReturn === false, 'старое сохранение тоже без обратных автобусов', String(oldSave.get().showReturn));


// --- обновления внутри приложения ---
ok(parseVersion('v1.3.8').join('.') === '1.3.8', 'версия разбирается из тега', parseVersion('v1.3.8').join('.'));
ok(parseVersion('1.3.8-debug').join('.') === '1.3.8', 'суффикс сборки не мешает', parseVersion('1.3.8-debug').join('.'));
ok(isNewer('1.3.9', '1.3.8'), 'новая версия определяется');
ok(!isNewer('1.3.8', '1.3.8'), 'та же версия не считается обновлением');
ok(!isNewer('1.3.7', '1.3.8'), 'старая версия не предлагается');
ok(isNewer('1.10.0', '1.9.0'), 'сравнение по числам, а не по строкам');


// --- электробус ---
// Портал отдаёт электробус по m=1 (ts_type_id=7), а с суффиксом «1э» —
// пустой ответ, поэтому маршрута не было в приложении вовсе.
ok(krkQueryOf('1', 'electro') === '1', 'электробус запрашивается без суффикса', krkQueryOf('1', 'electro'));
ok(krkKindOf('1э') === 'electro', 'суффикс «э» всё ещё распознаётся как электробус');
const electro = krkAllRoutes().find((r) => r.kind === 'electro');
ok(!!electro, 'электробус есть в каталоге', electro ? `${electro.number}: ${electro.from} → ${electro.to}` : 'нет');
const electroStops = electro ? krkStaticStops(electro.id, 'A') : [];
ok(electroStops.length > 10, 'у электробуса есть остановки', String(electroStops.length));
ok(!!KIND_LABEL.electro && !!KIND_COLOR.electro, 'у электробуса свои подпись и цвет', KIND_LABEL.electro);


// --- остановки рядом (координаты из OSM) ---
ok(hasGeoData(), 'в сборке есть координаты остановок');
// 1 градус широты ≈ 111 км — проверяем формулу на понятной величине
const oneDeg = haversineM(56.0, 92.8, 56.01, 92.8);
ok(oneDeg > 1000 && oneDeg < 1200, 'расстояние считается по земному шару', `${Math.round(oneDeg)} м на 0.01°`);
ok(haversineM(56.0, 92.8, 56.0, 92.8) === 0, 'до самой себя — ноль метров');

// «Дворец труда» в Красноярске: точка рядом должна попасть в радиус 500 м
const nearPalace = nearestStops(56.0507, 92.9567, 500);
ok(nearPalace.length > 0, 'в радиусе 500 м рядом с остановкой что-то есть', String(nearPalace.length));
ok(nearPalace.some((s) => s.name.includes('Дворец труда')), '«Дворец труда» находится по координатам',
  nearPalace.slice(0, 5).map((s) => `${s.name} ${s.meters}м`).join(', '));
ok(nearPalace.every((s) => s.meters <= 500), 'за радиус ничего не выходит');
ok(nearPalace.every((s, i) => i === 0 || s.meters >= nearPalace[i - 1].meters), 'список отсортирован по расстоянию');
ok(nearestStops(56.0507, 92.9567, 200).length <= nearPalace.length, 'меньший радиус даёт не больше остановок');
ok(nearestStops(0, 0, 500).length === 0, 'в океане остановок нет');

ok(formatDistance(270) === '270 м', 'расстояние до километра в метрах', formatDistance(270));
ok(formatDistance(1240) === '1,2 км', 'дальше километра — в километрах', formatDistance(1240));
ok(walkMinutes(400) === 5, 'пешком: 400 м ≈ 5 минут', String(walkMinutes(400)));
ok(walkMinutes(20) >= 1, 'даже 20 м — хотя бы минута', String(walkMinutes(20)));

console.log('\n== Как доехать: прямые маршруты и пересадки ==');
ok(planStops().length > 600, 'в индексе поиска все остановки города', String(planStops().length));
ok(planRoute('', 'Сопка').length === 0, 'без «откуда» вариантов нет');
ok(planRoute('Сопка', 'Сопка').length === 0, 'откуда и куда совпали — ехать некуда');
ok(planRoute('Такой остановки нет', 'Сопка').length === 0, 'неизвестная остановка — пусто');

// 2-й автобус идёт от «Дома ученых» до восточного автовокзала без пересадок
const direct = planRoute('Дом ученых', 'Автовокзал «Восточный» (площадка отстоя)', 2);
ok(direct.length > 0, 'прямой маршрут найден', `${direct.length} вариантов`);
ok(direct.some((o) => o.legs.length === 1 && o.legs[0].number === '2'), 'это автобус 2 без пересадок',
  direct.map((o) => planSummary(o)).join(', '));
ok(direct.every((o) => o.transfers.length === o.legs.length - 1), 'число пересадок совпадает с числом участков');

const groupsDirect = groupPlans(direct);
ok(groupsDirect[0].title === 'Без пересадок', 'первая группа — «Без пересадок»', groupsDirect[0].title);
ok(groupsDirect[0].options.every((o) => o.legs.length === 1), 'в группе только прямые варианты');

// Академгородок → Медицинский университет: есть и прямая «63», и пересадки
const mixed = planRoute('Академгородок', 'Медицинский университет', 2);
const groups = groupPlans(mixed);
ok(groups.some((g) => g.transfers === 0), 'есть группа без пересадок', groups.map((g) => g.title).join(', '));
ok(groups.some((g) => g.transfers >= 1), 'есть группа с пересадками', groups.map((g) => g.title).join(', '));
const transfer = groups.find((g) => g.transfers >= 1)?.options[0];
ok(!!transfer && transfer.legs.length >= 2, 'у варианта с пересадкой минимум два участка');
ok(!!transfer && transfer.transfers[0] === transfer.legs[1].from, 'пересадка указана на остановке начала второго участка',
  transfer ? transfer.transfers.join(', ') : '');
ok(mixed.every((o) => o.legs.length <= 3), 'больше двух пересадок не предлагаем');
ok(mixed.every((o) => o.legs.every((l) => l.stops > 0)), 'в каждом участке хотя бы одна остановка');
ok(mixed.length <= 12, 'список вариантов не бесконечный', String(mixed.length));
ok(planSummary(transfer) === transfer.legs.map((l) => l.number).join(' → '), 'подпись варианта — номера маршрутов');

console.log('\n== Погода ==');
const wNow = parseWeather({ current: { temperature_2m: -7.4, weather_code: 3, wind_speed_10m: 4.2 } }, 1000);
ok(wNow.tempC === -7, 'температура округляется', String(wNow.tempC));
ok(wNow.windMs === 4, 'ветер округляется', String(wNow.windMs));
ok(weatherEmoji(3) === '☁️', 'пасмурно — облако', weatherEmoji(3));
ok(weatherEmoji(61) === '🌧', 'дождь — дождь', weatherEmoji(61));
ok(weatherText(wNow).includes('−7°') || weatherText(wNow).includes('-7°'), 'в строке есть температура', weatherText(wNow));
ok(weatherText(wNow).includes('ветер 4 м/с'), 'в строке есть ветер', weatherText(wNow));
ok(weatherText({ ...wNow, tempC: 3 }).includes('+3°'), 'плюсовая температура со знаком +', weatherText({ ...wNow, tempC: 3 }));
let badWeather = false;
try { parseWeather({}); } catch { badWeather = true; }
ok(badWeather, 'пустой ответ — ошибка, а не 0 градусов');
const wUrl = weatherUrl();
ok(wUrl.includes('api.open-meteo.com'), 'источник погоды — Open-Meteo', wUrl.slice(0, 40));
ok(wUrl.includes('wind_speed_unit=ms'), 'ветер в м/с');
ok(wUrl.includes('56.0106') && wUrl.includes('92.8526'), 'запрос по центру Красноярска, а не по координатам телефона');

console.log('\n== Настройки: недавние маршруты и избранные остановки ==');
const recentStore = new Store();
for (const id of ['bus:1', 'bus:2', 'bus:3', 'bus:4', 'bus:5', 'bus:6']) recentStore.pushRecent(id);
ok(recentStore.get().recent.length === RECENT_LIMIT, `недавних не больше ${RECENT_LIMIT}`, String(recentStore.get().recent.length));
ok(recentStore.get().recent[0] === 'bus:6', 'сверху самый свежий маршрут', recentStore.get().recent.join(','));
recentStore.toggleStarredStop('Сопка');
ok(recentStore.get().starredStops.includes('Сопка'), 'остановка добавлена в избранные');
recentStore.toggleStarredStop('Сопка');
ok(!recentStore.get().starredStops.includes('Сопка'), 'и убирается повторным нажатием');

console.log('\n== Журнал сбоев и связи ==');
journalClear();
ok(journalList().length === 0, 'журнал очищается');
journalLog('error', 'сеть', 'SocketTimeoutException: Read timed out', 'https://mu-kgt.ru/?m=21 · 15012 мс');
journalLog('info', 'связь', 'источник отвечает: 200, 640 мс', 'значит связь у телефона есть');
let journal = journalText({ version: '1.11.4', platform: 'Android', mode: 'live', refreshSec: 15, online: true, connection: '4g' });
ok(journal.includes('KrasBus 1.11.4'), 'в шапке файла — версия приложения', journal.split('\n')[0]);
ok(journal.includes('Android') && journal.includes('живой режим') && journal.includes('обновление 15 с'),
  'в шапке — платформа, режим и интервал обновления');
ok(journal.includes('сеть есть') && journal.includes('4g'), 'в шапке — состояние сети');
ok(/\d\d\.\d\d \d\d:\d\d:\d\d\s+ОШИБКА\s+сеть/.test(journal), 'ошибка запроса попала в файл с временем');
ok(journal.includes('SocketTimeoutException: Read timed out'), 'текст ошибки сохранён как есть');
ok(journal.includes('mu-kgt.ru') && journal.includes('15012 мс'), 'в подробностях — адрес и длительность');
ok(journal.includes('источник отвечает: 200'), 'рядом видно, что сам сайт при этом отвечал');
ok(journalCounts().errors === 1 && journalCounts().total === 2, 'счётчики ошибок и записей верные');

// Одинаковые сбои подряд не раздувают журнал: пишем «×N».
journalLog('error', 'сеть', 'SocketTimeoutException: Read timed out', 'https://mu-kgt.ru/?m=21 · 15033 мс');
const repeated = journalList().find((e) => e.scope === 'сеть');
ok(repeated.repeat === 2 && journalList().length === 2, 'повтор того же сбоя склеивается в одну строку', String(repeated.repeat));

// Журнал не растёт бесконечно: старые записи вытесняются.
journalClear();
for (let i = 0; i < JOURNAL_LIMIT + 50; i++) journalLog('info', 'проверка', `запись ${i}`);
ok(journalList().length === JOURNAL_LIMIT, `в журнале не больше ${JOURNAL_LIMIT} записей`, String(journalList().length));
ok(journalList().at(-1).text === `запись ${JOURNAL_LIMIT + 49}`, 'остаются самые свежие записи');

// Неудачный запрос сам попадает в журнал (это и покажет пользователь).
journalClear();
setHttpImpl(async () => {
  const e = new Error('Read timed out');
  e.name = 'SocketTimeoutException';
  throw e;
});
let failed = false;
try {
  await httpGet('https://mu-kgt.ru/?m=21&action=getMarshData');
} catch {
  failed = true;
}
ok(failed, 'запрос с ошибкой падает');
const netEntry = journalList().at(-1);
ok(netEntry && netEntry.scope === 'сеть' && /SocketTimeoutException: Read timed out/.test(netEntry.text),
  'неудачный запрос записан в журнал сам', JSON.stringify(netEntry));
ok(!!netEntry.detail && netEntry.detail.includes('mu-kgt.ru'), 'в записи есть адрес запроса', String(netEntry.detail));

// Проверка связи не журналируется сама (иначе цикл «сбой → проверка → сбой»).
journalClear();
let silentFailed = false;
try {
  await httpGet('https://mu-kgt.ru/', { timeoutMs: 5000, journal: false });
} catch {
  silentFailed = true;
}
ok(silentFailed && journalList().length === 0, 'проверка связи не пишет сама себя в журнал');

rmSync(work, { recursive: true, force: true });
console.log(failures ? `\nПРОВАЛЕНО проверок: ${failures}` : '\nВсе проверки парсера пройдены');
process.exit(failures ? 1 : 0);

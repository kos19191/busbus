#!/usr/bin/env node
/**
 * UI-проверка в jsdom: собираем веб-ядро и щёлкаем по экранам, как человек.
 *
 * Зачем: tsc ловит типы, но не ловит падения при отрисовке (например, шапка
 * маршрута на экране, где маршрут ещё не выбран). Здесь проверяются те места,
 * которые легко сломать незаметно: плашка города с погодой, порядок чипов,
 * поиск «Откуда → Куда», выбор остановки и настройка виджета.
 *
 * Запуск: node core/scripts/check-ui.mjs
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
// esbuild стоит в web/ (зависимость vite) — второй экземпляр не тянем
const requireWeb = createRequire(join(root, 'web', 'package.json'));
const { buildSync } = requireWeb('esbuild');

const work = mkdtempSync(join(tmpdir(), 'busbus-ui-'));
const bundle = join(work, 'app.mjs');
buildSync({
  entryPoints: [join(root, 'core/src/ui/app.ts')],
  bundle: true,
  platform: 'browser',
  format: 'esm',
  outfile: bundle,
  logLevel: 'silent',
});

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'https://localhost/',
  pretendToBeVisual: true,
});
const { window } = dom;
window.matchMedia = window.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
// Сети в проверке нет: погода и данные должны аккуратно отсутствовать.
window.fetch = () => Promise.reject(new Error('offline'));
window.localStorage.setItem('busbus.settings.v2', JSON.stringify({ mode: 'demo', theme: 'sand' }));

globalThis.window = window;
globalThis.document = window.document;
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.HTMLElement = window.HTMLElement;
globalThis.Node = window.Node;
globalThis.Event = window.Event;
globalThis.localStorage = window.localStorage;
globalThis.history = window.history;
globalThis.location = window.location;
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);

const errors = [];
window.addEventListener('error', (e) => errors.push(String(e.message)));

const { BusApp } = await import('file://' + bundle);
const rootEl = window.document.getElementById('root');
const app = new BusApp({ platform: 'web', version: 'test' });
app.mount(rootEl);

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
// Список остановок подгружается асинхронно: на медленном раннере 60 мс мало,
// поэтому проверки ждут появления элемента, а не «спят» фиксированно.
const waitFor = async (fn, timeout = 3000) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = fn();
    if (value) return value;
    await wait(50);
  }
  return null;
};
await wait(400);

const $ = (sel) => rootEl.querySelector(sel);
const $$ = (sel) => [...rootEl.querySelectorAll(sel)];
const text = () => rootEl.textContent.replace(/\s+/g, ' ');
let failures = 0;
const ok = (cond, msg, extra) => {
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failures++;
    console.log(`  ✗ ${msg}${extra ? ' — ' + extra : ''}`);
  }
};
const typeSearch = (value) => {
  const input = $('.picker__search input');
  input.value = value;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
};
const firstRow = () => $$('.row--stop')[0];

console.log('\n== Шапка: город и погода ==');
ok(!!$('.citybar'), 'плашка города есть');
ok($('.citybar').textContent.includes('Красноярск'), 'в плашке город');
ok($('.topbar').firstElementChild.classList.contains('citybar'), 'плашка стоит выше поиска');
ok(!!$('.citybar__weather'), 'в плашке есть погода');
ok(!!$('.searchbar__input'), 'поле поиска на месте');

console.log('\n== Умолчания ==');
ok(app.store.get().showReturn === false, 'обратные автобусы по умолчанию выключены', String(app.store.get().showReturn));
ok(app.store.get().tileScale === 0.8, 'размер плиток по умолчанию 80 %', String(app.store.get().tileScale));

console.log('\n== Маршруты: чипы и поиск ==');
const chips = $$('.chip-row .chip');
ok(chips.length > 1, 'чипы видов транспорта есть', String(chips.length));
ok(chips[chips.length - 1].textContent.startsWith('Все'), '«Все» — последний чип', chips.map((c) => c.textContent).join(' | '));
ok(chips[0].classList.contains('chip--active') && chips[0].textContent.includes('Автобусы'), 'по умолчанию выбраны автобусы', chips[0].textContent);
ok($('.searchbar__input').placeholder.includes('маршрут'), 'на вкладке маршрутов поиск по номеру', $('.searchbar__input').placeholder);

console.log('\n== Вкладки и меню ==');
const tabLabels = $$('.tabbar__btn').map((b) => b.textContent.trim());
ok(tabLabels.length === 3, 'в нижнем меню три вкладки', tabLabels.join(' | '));
ok(tabLabels[0].includes('Маршруты') && tabLabels[1].includes('Остановки') && tabLabels[2].includes('Как доехать'),
  'порядок вкладок: маршруты → остановки → как доехать', tabLabels.join(' | '));
ok(tabLabels.some((t) => t.includes('Как доехать')), '«Как доехать» — отдельная вкладка');
ok(!tabLabels.some((t) => t.includes('Настройки')), 'настройки убраны из нижнего меню');
ok(!!$('.citybar__menu'), 'в правом верхнем углу есть кнопка меню');
ok($('.citybar__menu').textContent.includes('☰'), 'это три полосы');

console.log('\n== Как доехать ==');
const planTab = $$('.tabbar__btn').find((b) => b.textContent.includes('Как доехать'));
planTab.click();
await wait();
ok(text().includes('Как доехать') && text().includes('Откуда'), 'экран поездки открылся');

$$('.plan-field__value')[0].click();
await wait();
ok(!!$('.picker__search input'), 'открылся выбор остановки');
typeSearch('Дом ученых');
await wait();
const rowFrom = await waitFor(() => firstRow() && firstRow().textContent.includes('Дом ученых') ? firstRow() : null);
ok(!!rowFrom, 'поиск нашёл остановку', firstRow()?.textContent?.slice(0, 40));
rowFrom.click();
await wait();
ok(text().includes('Дом ученых'), '«Откуда» выбрано');

$$('.plan-field__value')[1].click();
await wait();
typeSearch('Восточный');
await wait();
const rowTo = await waitFor(() => firstRow() && firstRow().textContent.includes('Восточный') ? firstRow() : null);
ok(!!rowTo, 'поиск нашёл вторую остановку', firstRow()?.textContent?.slice(0, 40));
rowTo.click();
await wait();
ok(text().includes('Без пересадок'), 'есть группа «Без пересадок»');
ok(!!$('.plan-card'), 'варианты поездки отрисованы');
ok($('.plan-card').textContent.includes('Автобус'), 'в варианте указан вид транспорта', $('.plan-card').textContent.slice(0, 80));

// Очистка поездки: одна кнопка вместо ручного сброса двух полей.
const planClear = $('.plan-clear');
ok(!!planClear, 'на экране «Как доехать» есть кнопка очистки', planClear?.textContent);
planClear.click();
await wait();
ok($$('.plan-field__value--empty').length === 2, 'очистка сбрасывает обе остановки',
  String($$('.plan-field__value--empty').length));
ok(!$('.plan-card'), 'после очистки вариантов поездки нет');
ok(!$('.plan-clear'), 'когда чистить нечего, кнопка скрыта');

console.log('\n== Маршрут: направление и возврат к корню вкладки ==');
const routesTab = $$('.tabbar__btn').find((b) => b.textContent.includes('Маршруты'));
routesTab.click();
await wait();
const routeTiles = await waitFor(() => ($$('.route-tile').length ? $$('.route-tile') : null));
ok(!!routeTiles, 'плитки маршрутов на месте', String(routeTiles?.length));
// Остановки маршрута грузятся асинхронно: на медленном раннере переключатель
// направления появляется не сразу, поэтому ждём его, а не «спим» фиксированно.
const openRoute = async () => {
  for (let i = 0; i < 40; i++) {
    if (!$$('.route-tile').length && $$('.line__dir').length === 2) return $$('.line__dir');
    const tile = $$('.route-tile')[0];
    if (tile) tile.click();
    await wait(100);
    if ($$('.line__dir').length === 2) return $$('.line__dir');
  }
  return null;
};
const opened = await openRoute();
ok(!!opened, 'маршрут открылся, схема на месте');
const dirSides = opened ?? [];
ok(dirSides.length === 2, 'по краям шкалы две конечные остановки', dirSides.map((d) => d.textContent).join(' | '));
ok(dirSides[0].classList.contains('line__dir--active'), 'активна сторона «туда»', dirSides[0].className);
const swapBtn = $('.line__swap');
ok(!!swapBtn, 'между конечными есть кнопка смены направления', swapBtn?.textContent);
const order = [...$('.line__directions').children];
ok(order[1] === swapBtn, 'кнопка смены стоит ровно между конечными');
swapBtn.click();
await wait();
const sidesAfter = $$('.line__dir');
ok(sidesAfter[1].classList.contains('line__dir--active'), 'нажатие поменяло направление',
  sidesAfter.map((d) => d.className).join(' | '));
const savedDirs = JSON.parse(window.localStorage.getItem('busbus.directions') || '{}');
const savedRouteId = Object.keys(savedDirs)[0];
ok(!!savedRouteId && savedDirs[savedRouteId] === 'B', 'направление запоминается',
  JSON.stringify(savedDirs));

// Тап по активной вкладке — это возврат к её корню, а не «остаться где были».
routesTab.click();
await wait();
ok(!$('.line__dir') && $$('.route-tile').length > 0, 'тап по вкладке вернул к плиткам маршрутов',
  String($$('.route-tile').length));
const reopened = await openRoute();
ok(!!reopened && reopened[1].classList.contains('line__dir--active'),
  'после повторного открытия направление осталось прежним',
  (reopened ?? []).map((d) => d.className).join(' | ') ?? '');
routesTab.click();
await wait();
ok(!!$('.citybar__menu'), 'вернулись на главную вкладки — меню на месте');

console.log('\n== Виджет ==');
$('.citybar__menu').click();
await wait();
ok(text().includes('Настройки'), '☰ открывает настройки');
const widgetBtn = $$('.card--action').find((b) => b.textContent.includes('Виджет'));
ok(!!widgetBtn, 'в настройках есть пункт «Виджет»');
widgetBtn.click();
await wait();
ok($('.sheet__title')?.textContent === 'Виджет', 'экран виджета открылся', $('.sheet__title')?.textContent);
ok(text().includes('1. Маршрут'), 'первый шаг — маршрут');
// Кнопка добавления видна сразу и объясняет, чего не хватает.
const saveBtnEarly = $$('.btn').find((b) => b.textContent.includes('Выберите маршрут, направление и остановку'));
ok(!!saveBtnEarly, 'кнопка добавления видна сразу и объясняет, чего не хватает');
// Три размера виджета на выбор — чтобы плашка не занимала пол-экрана.
const sizeLabels = $$('.chip').map((c) => c.textContent.trim());
ok(sizeLabels.includes('компактный') && sizeLabels.includes('обычный') && sizeLabels.includes('подробный'),
  'есть три размера виджета', sizeLabels.filter((l) => ['компактный', 'обычный', 'подробный'].includes(l)).join('/'));

// ---- Оформление виджета: тема, прозрачность, акцент ----
ok(!!$('.widget-look'), 'в настройке виджета есть раздел оформления');
ok(!!$('.widget-look__card'), 'виден образец плашки виджета');
const lookChips = $$('.widget-look .chip').map((c) => c.textContent.trim());
ok(lookChips.includes('песочная') && lookChips.includes('тёмная'), 'есть выбор темы виджета', lookChips.join('/'));
ok(lookChips.includes('50%') && lookChips.includes('100%'), 'есть ступени прозрачности', lookChips.join('/'));
ok(lookChips.includes('синий') && lookChips.includes('оранжевый'), 'есть выбор акцента', lookChips.join('/'));

const chipBy = (label) => $$('.widget-look .chip').find((c) => c.textContent.trim() === label);
chipBy('50%').click();
await wait();
ok(($('.widget-look__card').style.background || '').includes('0.5'), 'прозрачность сразу видна на образце',
  $('.widget-look__card').style.background);
ok((window.localStorage.getItem('busbus.widget.look') || '').includes('"alpha":50'), 'прозрачность запоминается');
chipBy('тёмная').click();
await wait();
ok(($('.widget-look__card').style.background || '').includes('22, 28, 38'), 'тема перекрашивает плашку',
  $('.widget-look__card').style.background);
ok($$('.widget-look .chip').some((c) => c.textContent.trim() === 'крупный · 120%'), 'есть размер текста виджета');
chipBy('крупный · 120%').click();
await wait();
ok((window.localStorage.getItem('busbus.widget.look') || '').includes('"font":120'), 'размер шрифта виджета запоминается');

chipBy('синий').click();
await wait();
ok(($('.widget-look__time').style.color || '').includes('59, 130, 246'), 'акцент перекрашивает время',
  $('.widget-look__time').style.color);

const tiles = await waitFor(() => ($$('.route-tile').length ? $$('.route-tile') : null));
ok(!!tiles && tiles.length > 0, 'маршруты показаны плитками', String(tiles?.length));
// Маршрутов в городе много: они листаются в бок страницами, а не обрезаются.
ok($$('.route-scroll').length === 1, 'маршруты лежать в карусели, которую можно листать в бок');
const pages = $$('.route-page');
ok(pages.length >= 2, 'маршруты разбиты на страницы', String(pages.length));
ok(tiles.length > 12, 'в карусели все маршруты, а не первые двенадцать', String(tiles.length));
ok(pages.every((pg) => pg.querySelectorAll('.route-tile').length <= 12), 'на странице не больше 12 плиток',
  pages.map((pg) => pg.querySelectorAll('.route-tile').length).join('/'));
ok(text().includes('листайте в бок'), 'подсказка объясняет, что список листается', text().match(/\d+ маршрут[а-я]* — листайте в бок[^.]*/)?.[0]);
tiles[0].click();
await wait();
ok($$('.route-tile').length === 0, 'после выбора маршрута список маршрутов свернулся');
ok(text().includes('Маршрут'), 'свёрнутый раздел показывает выбранный маршрут');
ok(text().includes('2. Направление'), 'после маршрута — выбор направления');
const dirChips = $$('.chip-row .chip').filter((c) => c.textContent.startsWith('к «'));
ok(dirChips.length >= 1, 'направления подписаны конечными', dirChips.map((c) => c.textContent).join(' | '));
dirChips[0].click();
await wait();
ok(text().includes('3. Остановка'), 'после направления — выбор остановки');
const stopRows = await waitFor(() => ($$('.row--stop').length ? $$('.row--stop') : null));
ok(!!stopRows, 'остановки маршрута показаны списком', String(stopRows?.length));
// Остановки — в своём окне: прокручивается список, а не весь экран настроек.
ok(!!$('.stop-list'), 'остановки лежат в отдельном окне со своей прокруткой');
const insideList = $$('.stop-list .row--stop');
ok(insideList.length === stopRows.length, 'в окне остановок все остановки маршрута, без обрезки',
  `${insideList.length}/${stopRows.length}`);
const lastSub = stopRows[stopRows.length - 1].querySelector('.row__sub')?.textContent ?? '';
const total = Number((lastSub.match(/из (\d+)/) ?? [])[1] ?? 0);
ok(total > 0 && stopRows.length === total, 'до последней остановки можно долистать', lastSub);
ok(!!stopRows[3], 'в окне есть из чего выбрать остановку');
stopRows[3].click();
await wait();
ok($$('.row--stop').length === 0, 'после выбора остановки список остановок свернулся');
ok($$('.card--summary').length === 3, 'все три шага свёрнуты в строки-итог', String($$('.card--summary').length));

// Мост нативной части подменяем: проверяем, что настройка реально уходит в APK.
let widgetConfig = null;
let pinned = 0;
const pinnedSizes = [];
const lookPayloads = [];
window.BusBusWidget = {
  configure: (json) => {
    widgetConfig = JSON.parse(json);
    return 'ok';
  },
  look: (json) => {
    lookPayloads.push(JSON.parse(json));
    return 'ok';
  },
  pin: (size) => {
    pinned++;
    pinnedSizes.push(size);
    return true;
  },
  current: () => '',
};
const saveBtn = $$('.btn').find((b) => b.textContent.includes('Добавить виджет'));
ok(!!saveBtn, 'после выбора остановки кнопка готова к нажатию');
saveBtn.click();
await wait();
ok(!!widgetConfig, 'настройка ушла в нативную часть');
ok(widgetConfig && !!widgetConfig.direction && !!widgetConfig.dirLabel, 'в настройке есть направление и конечная',
  widgetConfig ? `${widgetConfig.direction}/${widgetConfig.dirLabel}` : '');
ok(widgetConfig && !!widgetConfig.stop, 'в настройке есть остановка', widgetConfig?.stop);
ok(widgetConfig && !!widgetConfig.routeNumber && !!widgetConfig.query, 'в настройке есть маршрут и запрос к порталу',
  widgetConfig ? `${widgetConfig.routeNumber}/${widgetConfig.query}` : '');
ok(widgetConfig && !!widgetConfig.theme && !!widgetConfig.bg && !!widgetConfig.accent,
  'оформление уходит вместе с настройкой',
  widgetConfig ? `${widgetConfig.theme}/${widgetConfig.alpha}%/${widgetConfig.accent}` : '');
ok(widgetConfig && widgetConfig.alpha === 50, 'в настройке та прозрачность, что выбрана', String(widgetConfig?.alpha));
ok(widgetConfig && widgetConfig.font === 120, 'размер шрифта виджета уходит в APK', String(widgetConfig?.font));
ok(widgetConfig && !!widgetConfig.ink && !!widgetConfig.muted && !!widgetConfig.line, 'в настройке вся палитра темы',
  widgetConfig ? `${widgetConfig.bg}/${widgetConfig.ink}/${widgetConfig.line}` : '');
ok(pinned === 1, 'приложение просит добавить виджет на стол', String(pinned));
ok(pinnedSizes[0] === 'normal', 'по умолчанию добавляется обычный размер', String(pinnedSizes[0]));

// Размер выбирается в приложении: компактный не занимает пол-экрана.
$$('.chip').find((c) => c.textContent.trim() === 'компактный').click();
await wait();
ok(window.localStorage.getItem('busbus.widget.size') === 'compact', 'выбранный размер запоминается');
const saveCompact = $$('.btn').find((b) => b.textContent.includes('Добавить виджет'));
ok(saveCompact.textContent.includes('компактный'), 'кнопка называет выбранный размер', saveCompact.textContent);
saveCompact.click();
await wait();
ok(pinnedSizes[pinnedSizes.length - 1] === 'compact', 'в нативный виджет уходит выбранный размер',
  String(pinnedSizes[pinnedSizes.length - 1]));

// Оформление можно менять, не перевыбирая остановку: уходит в мост look.
const alpha60 = $$('.widget-look .chip').find((c) => c.textContent.trim() === '60%');
ok(!!alpha60, 'после сохранения настройки оформление остаётся доступным');
alpha60.click();
await wait();
ok(lookPayloads.length === 1 && lookPayloads[0].alpha === 60, 'смена прозрачности уходит в нативный виджет',
  JSON.stringify(lookPayloads[0] || {}));
ok(!!lookPayloads[0].bg && !!lookPayloads[0].ink && !!lookPayloads[0].line, 'в мост уходят все цвета темы',
  JSON.stringify(lookPayloads[0] || {}));
ok(text().includes('Сохранено:'), 'на экране видно, что настройка сохранена');
ok(text().includes('Виджет доступен в приложении для Android'), 'в вебе честно сказано, что виджет — в APK');

console.log('\n== Остановки: свой поиск ==');
const stopsTab = $$('.tabbar__btn').find((b) => b.textContent.includes('Остановки'));
stopsTab.click();
await wait();
ok($('.searchbar__input').placeholder.includes('остановк'), 'на вкладке остановок поиск по названию', $('.searchbar__input').placeholder);
ok($('.searchbar__input').value === '', 'запрос не переезжает между вкладками');
const star = await waitFor(() => $('.row__star'));
ok(!!star, 'у остановок есть звёздочка в избранное');
star.click();
await wait();
ok(app.store.get().starredStops.length === 1, 'звёздочка добавляет остановку в избранное', String(app.store.get().starredStops.length));

// Листание остановок прямо в окне табло: стрелки и свайп вбок, без возврата
// к списку остановок.
await wait();
const stopRowsForBoard = $$('.row--stop');
ok(stopRowsForBoard.length > 2, 'в списке остановок есть что листать', String(stopRowsForBoard.length));
const listNames = stopRowsForBoard.map((r) => r.querySelector('.row__title').textContent);
stopRowsForBoard[1].click();
await wait();
ok($('.board-nav'), 'в окне табло есть стрелки листания');
ok(/остановка \d+ из \d+/.test($('.sheet__sub').textContent), 'видно, какая остановка открыта', $('.sheet__sub').textContent);
const openName = $('.sheet__title').textContent;
ok(openName === listNames[1], 'открылась выбранная остановка', `${openName} / ${listNames[1]}`);
$$('.board-nav .icon-btn')[1].click();
await wait();
const nextName = $('.sheet__title').textContent;
ok(nextName === listNames[2], 'стрелка «вперёд» листает на следующую остановку', `${nextName} / ${listNames[2]}`);
$$('.board-nav .icon-btn')[0].click();
await wait();
ok($('.sheet__title').textContent === openName, 'стрелка «назад» возвращает на предыдущую', $('.sheet__title').textContent);
$$('.board-nav .icon-btn')[0].click();
await wait();
ok($('.sheet__title').textContent === listNames[0], 'можно долистать до первой остановки списка');
ok($$('.board-nav .icon-btn')[0].hasAttribute('disabled'), 'на первой остановке «назад» недоступна');

// Строки — это <button>, а браузер центрирует текст в кнопке: без явного
// text-align названия остановок вставали по центру (жалоба «текст пляшет»).
const css = readFileSync(join(root, 'core/src/ui/theme.css'), 'utf8');
ok(/\.row\s*\{[^}]*text-align:\s*left/s.test(css), 'строки прижаты влево, а не по центру');
ok(/:active[^{]*\{[^}]*transform:\s*scale/s.test(css), 'у кнопок есть отклик на нажатие', 'нет :active с масштабом');
ok(/--text-scale/.test(css), 'размер текста интерфейса масштабируется через переменную');

// Размер текста приложения — отдельная от виджета настройка.
$('.citybar__menu').click();
await wait();
const appFontChip = await waitFor(() => $$('.chip').find((c) => c.textContent.includes('крупный · 115%')));
ok(!!appFontChip, 'в настройках есть размер текста приложения', appFontChip?.textContent);
appFontChip.click();
await wait();
ok(app.store.get().appFont === 115, 'размер текста приложения запоминается', String(app.store.get().appFont));
ok(window.document.documentElement.style.getPropertyValue('--text-scale') === '1.15',
  'размер текста применяется сразу', window.document.documentElement.style.getPropertyValue('--text-scale'));

// Нативная часть: шкала показывает ближайшие остановки, «вы здесь» больше не пишем,
// машина отмечена значком автобуса, а размер фона ужат под лимит Binder.
const widgetJava = readFileSync(join(root, 'apk/app/src/main/java/ru/busbus/app/BusbusWidgetProvider.java'), 'utf8');
const widgetXml = readFileSync(join(root, 'apk/app/src/main/res/layout/widget_busbus.xml'), 'utf8');
ok(!widgetJava.includes('вы здесь'), 'на шкале нет подписи «вы здесь»');
ok(widgetJava.includes('🚌'), 'место машины показывается значком автобуса на шкале');
ok(widgetJava.includes('MAX_CARD_PX'), 'фон виджета ограничен по размеру (лимит Binder)');
ok(!/<Space/.test(widgetXml), 'в разметке виджета нет Space — его принимают не все лаунчеры');
ok(/center_vertical/.test(widgetXml), 'содержимое виджета центрируется по высоте, а не растягивается');

// Три размера нативной плашки: свой провайдер, своя минимальная высота.
const infoDir = join(root, 'apk/app/src/main/res/xml');
const heights = ['widget_info_compact.xml', 'widget_info.xml', 'widget_info_full.xml'].map((f) => {
  const raw = readFileSync(join(infoDir, f), 'utf8');
  return Number((raw.match(/minHeight="(\d+)dp"/) ?? [])[1] ?? 0);
});
ok(heights[0] < heights[1] && heights[1] < heights[2], 'три размера виджета: компактный, обычный, подробный', heights.join('/'));
ok(heights[0] <= 80, 'компактный виджет — не выше одной-двух клеток', `${heights[0]}dp`);
const manifest = readFileSync(join(root, 'apk/app/src/main/AndroidManifest.xml'), 'utf8');
ok((manifest.match(/android.appwidget.action.APPWIDGET_UPDATE/g) ?? []).length === 3,
  'в списке виджетов три плашки', String((manifest.match(/APPWIDGET_UPDATE/g) ?? []).length));

// Шкала вокруг выбранной остановки: она в середине, сверху — куда едет
// ближайшая машина, снизу — где уже ушедшая, и кнопка обновления крупнее.
ok(/rail\.set\(center,/.test(widgetJava), 'выбранная остановка стоит в середине шкалы');
ok(widgetJava.includes('"bus+mine"') && widgetJava.includes('"passed"'),
  'на шкале видно и подъезжающую машину, и ту, что уже прошла остановку');
ok(/RAIL_SLOTS = 9/.test(widgetJava), 'шкала строится из девяти ячеек вокруг середины');
const layoutDir = join(root, 'apk/app/src/main/res/layout');
const rowsIn = (f) => (readFileSync(join(layoutDir, f), 'utf8').match(/WidgetStopRow/g) ?? []).length;
ok(rowsIn('widget_busbus.xml') === 5 && rowsIn('widget_busbus_full.xml') === 9,
  'в обычной плашке пять строк шкалы, в подробной — девять',
  `${rowsIn('widget_busbus.xml')}/${rowsIn('widget_busbus_full.xml')}`);
const rowDp = Number((readFileSync(join(root, 'apk/app/src/main/res/values/widget_styles.xml'), 'utf8')
  .match(/WidgetStopRow[\s\S]*?layout_height">(\d+)dp/) ?? [])[1] ?? 0);
const railDp = Number((widgetJava.match(/ROW_DP = (\d+)f/) ?? [])[1] ?? 0);
ok(rowDp > 0 && rowDp === railDp, 'высота строки в разметке совпадает со шкалой-растром', `${rowDp}/${railDp}`);
const railWidth = Number((widgetJava.match(/RAIL_DP = (\d+)f/) ?? [])[1] ?? 0);
ok(railWidth >= 16, 'шкала шире значка автобуса — эмодзи не обрезается', `${railWidth}dp`);
const railHeights = ['widget_busbus.xml', 'widget_busbus_full.xml'].map((f) => {
  const raw = readFileSync(join(layoutDir, f), 'utf8');
  const block = raw.slice(raw.indexOf('@+id/widget_rail'));
  return (block.match(/android:layout_height="([a-z_]+|\d+dp)"/) ?? [])[1] ?? '';
});
ok(railHeights.every((h) => h === 'wrap_content'),
  'высоту шкалы задаёт картинка — строк может быть меньше максимума', railHeights.join('/'));

// Число строк подстраивается под высоту клетки: на низкой плашке 3 строки,
// на высокой — все 5 (или 9 в подробной), и ничего не обрезается.
ok(/rowsFor\(variant, size\[1\]\)/.test(widgetJava), 'число строк шкалы считается по фактической высоте плашки');
ok(widgetJava.includes('CHROME_DP') && widgetJava.includes('ROW_DP'), 'высота строк и остального содержимого задана в dp');
ok(/setViewVisibility\(rowIds\[i\], i < rows/.test(widgetJava),
  'лишние строки шкалы скрываются, а не остаются пустыми');
const rowIdsOk = ['widget_busbus.xml', 'widget_busbus_full.xml'].every((f) => {
  const raw = readFileSync(join(layoutDir, f), 'utf8');
  const n = (raw.match(/WidgetStopRow/g) ?? []).length;
  for (let i = 1; i <= n; i++) if (!raw.includes(`@+id/widget_stop${i}_row`)) return false;
  return true;
});
ok(rowIdsOk, 'у каждой строки шкалы есть id, чтобы её можно было скрыть');
const refreshSizes = ['widget_busbus.xml', 'widget_busbus_compact.xml', 'widget_busbus_full.xml'].map((f) => {
  const raw = readFileSync(join(layoutDir, f), 'utf8');
  const block = raw.slice(raw.indexOf('@+id/widget_refresh'));
  return Number((block.match(/android:layout_width="(\d+)dp"/) ?? [])[1] ?? 0);
});
ok(refreshSizes.every((n) => n >= 32), 'кнопка обновления на виджете стала заметно крупнее', refreshSizes.join('/'));

// Несколько плашек: у каждой своя остановка, настройка уходит в выбранную.
ok(widgetJava.includes('widgetsList') && widgetJava.includes('Config.read'),
  'каждая плашка на столе хранит свою остановку');
window.BusBusWidget.widgets = () =>
  JSON.stringify([
    { id: 11, size: 'normal', stop: 'Красная площадь', routeNumber: '50', dirLabel: 'Столбы' },
    { id: 12, size: 'compact', stop: 'Садовая ул.', routeNumber: '50', dirLabel: 'Столбы' },
  ]);
window.busbusOpenScreen?.('widget');
await wait();
const plateChips = $$('.chip').filter((c) => c.textContent.includes('плашка'));
ok(plateChips.length === 3, 'на столе видно две плашки и вариант «ещё»',
  plateChips.map((c) => c.textContent.trim()).join(' / '));
const secondPlate = plateChips.find((c) => c.textContent.trim().startsWith('плашка 2'));
ok(!!secondPlate, 'вторая плашка выбирается', secondPlate?.textContent.trim());
secondPlate?.click();
await wait();
const saveToPlate = $$('.btn').find((b) => b.textContent.includes('Сохранить в плашку'));
ok(!!saveToPlate && saveToPlate.textContent.includes('2'), 'кнопка называет выбранную плашку',
  saveToPlate?.textContent);
const pinnedBefore = pinned;
saveToPlate?.click();
await wait();
ok(widgetConfig && widgetConfig.id === 12, 'настройка уходит именно в выбранную плашку',
  String(widgetConfig?.id));
ok(pinned === pinnedBefore, 'вторая плашка не добавляется — настройка идёт в уже стоящую',
  String(pinned - pinnedBefore));
delete window.BusBusWidget.widgets;

// Сбойная отрисовка не должна оставлять пустой экран: показываем карточку с
// объяснением и кнопкой «На главную» (жалоба «ничего не открывается»).
const routePanel = app.renderRoutesPanel;
app.renderRoutesPanel = () => {
  throw new Error('проверка сбоя отрисовки');
};
app.tab = 'routes';
app.view = 'list';
app.renderSheet();
await wait();
ok(text().includes('Экран не открылся'), 'при сбое отрисовки видно объяснение, а не пустота');
const homeBtn = $$('.btn').find((b) => b.textContent.includes('На главную'));
ok(!!homeBtn, 'из сбоя есть выход на главную');
app.renderRoutesPanel = routePanel;
homeBtn?.click();
await wait();
ok($$('.route-tile').length > 0, '«На главную» возвращает к списку маршрутов');

// Данные портала не изменились — экран не пересобирается (меньше работы
// процессору и меньше нагрева), но подпись «Обновлено» всё равно свежая.
const tileForIdle = await waitFor(() => ($$('.route-tile').length ? $$('.route-tile')[0] : null));
tileForIdle?.click();
await waitFor(() => ($$('.line__dir').length === 2 ? true : null));
const idleRoute = app.selected?.route;
if (idleRoute) {
  const dir = app.direction;
  const fixedVehicles = [
    { id: 'v-1', routeId: idleRoute.id, routeNumber: idleRoute.number, direction: dir, stopIndex: 3, meters: 120 },
  ];
  const fixedStops = [{ name: 'Первая', eta: { stop: 'Первая', minutes: 4 } },
    { name: 'Вторая', eta: { stop: 'Вторая', minutes: 7 } }];
  const fixedProvider = {
    mode: 'live',
    invalidate() {},
    async vehicles() { return fixedVehicles; },
    async routeStops() { return fixedStops; },
  };
  const busProvider = app.provider;
  app.provider = fixedProvider;
  const render = app.renderSheet.bind(app);
  let renders = 0;
  app.renderSheet = () => { renders += 1; render(); };
  await app.refresh();
  // Портим подпись вручную: если после обновления она снова про время, значит
  // текст обновился без перерисовки экрана.
  const foot = $('.sheet__foot');
  if (foot?.firstChild) foot.firstChild.textContent = 'подпись стёрта';
  renders = 0;
  await app.refresh();
  ok(renders === 0, 'если данные те же, экран не пересобирается', String(renders));
  ok((foot?.firstChild?.textContent ?? '').startsWith('Обновлено'),
    'подпись об обновлении при этом обновляется', foot?.firstChild?.textContent ?? '');
  app.renderSheet = render;
  app.provider = busProvider;
}

// Журнал: внизу настроек, копит сбои, выгружается файлом.
app.tab = 'settings';
app.view = 'list';
app.renderTabbar();
app.renderSheet();
await wait();
const journalCard = $('[data-journal]');
ok(!!journalCard, 'внизу настроек есть журнал');
ok(!!journalCard && journalCard.textContent.includes('Журнал связи и ошибок'), 'журнал подписан по-человечески');
const journalHead = app.journalFileText().split('\n')[0];
ok(journalHead.startsWith('KrasBus'), 'файл журнала начинается с версии', journalHead);
ok(app.journalFileText().includes('запуск'), 'в журнале видно запуск приложения');

// «Проверить связь» — запись в журнале появляется без ожидания плановой проверки.
const probeBtn = $$('.btn').find((b) => b.textContent.includes('Проверить связь'));
ok(!!probeBtn, 'есть кнопка «Проверить связь»');
probeBtn.click();
const loggedProbe = await waitFor(() => (/(^|\n)[^\n]*связь\s/.test(app.journalFileText()) ? true : null), 6000);
ok(!!loggedProbe, 'проверка связи попадает в журнал', app.journalFileText().trim().split('\n').at(-1));

// Выгрузка в вебе: скачивается текстовый файл с датой в имени.
let savedBlob = null;
let savedName = '';
// Ядро в jsdom берёт URL из Node, а не из window — подменяем оба.
const origCreate = globalThis.URL.createObjectURL;
const origAnchorClick = window.HTMLAnchorElement.prototype.click;
const capture = (blob) => {
  savedBlob = blob;
  return 'blob:test';
};
globalThis.URL.createObjectURL = capture;
window.URL.createObjectURL = capture;
window.HTMLAnchorElement.prototype.click = function () {
  savedName = this.download;
};
const downloadBtn = $$('.btn').find((b) => b.textContent.includes('Выгрузить файл'));
ok(!!downloadBtn, 'есть кнопка выгрузки файла');
downloadBtn.click();
await wait(120);
ok(/^krasbus-log-\d{8}-\d{4}\.txt$/.test(savedName), 'файл журнала с датой в имени', savedName);
const savedText = savedBlob && savedBlob.text ? await savedBlob.text() : '';
ok(savedText.includes('KrasBus') && savedText.includes('связь'), 'в файле есть шапка и записи о связи',
  savedText.split('\n').slice(0, 2).join(' / '));
if (origCreate) globalThis.URL.createObjectURL = origCreate;
else delete globalThis.URL.createObjectURL;
if (origCreate) window.URL.createObjectURL = origCreate;
else delete window.URL.createObjectURL;
window.HTMLAnchorElement.prototype.click = origAnchorClick;

// В APK файл уходит в системное «Поделиться» — оттуда в мессенджер.
let sharedText = '';
globalThis.BusBusAndroid = {
  shareJournal: (text) => {
    sharedText = text;
    return 'ok';
  },
};
app.renderSheet();
await wait();
const shareBtn = $$('.btn').find((b) => b.textContent.includes('Выгрузить файл'));
shareBtn.click();
await wait(120);
ok(sharedText.includes('KrasBus') && sharedText.includes('связь'), 'в APK журнал уходит в «Поделиться»',
  String(sharedText.length));
delete globalThis.BusBusAndroid;

// Темы: пастельные на месте, каждая применяется и полна переменных.
const themeCss = readFileSync(join(root, 'core/src/ui/theme.css'), 'utf8');
const themeNamesShown = $$('.theme-card__name').map((n) => n.textContent);
ok(themeNamesShown.length === 11, 'в настройках все темы', String(themeNamesShown.length));
const pastelNames = ['Лавандовая', 'Мятная', 'Персиковая', 'Небесная', 'Пудровая'];
ok(pastelNames.every((n) => themeNamesShown.includes(n)), 'нежные темы видны в списке', themeNamesShown.join(', '));
const needVars = ['--bg:', '--bg-soft:', '--panel:', '--text:', '--muted:', '--line:', '--accent:', '--accent-ink:', '--shadow:'];
for (const id of ['lavender', 'mint', 'peach', 'sky', 'blush']) {
  const block = themeCss.slice(themeCss.indexOf(`[data-theme='${id}']`));
  const body = block.slice(0, block.indexOf('}'));
  const missing = needVars.filter((v) => !body.includes(v));
  ok(!missing.length, `тема «${id}» задаёт все цвета`, missing.join(' '));
}
// Контраст: текст и приглушённый текст должны читаться на фоне каждой темы
// (WCAG AA для мелкого текста — 4.5:1). Иначе «нежная» тема окажется нежной
// настолько, что её не прочитать.
const lum = (hex) => {
  const h = hex.replace('#', '');
  const c = [0, 2, 4]
    .map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a, b) => {
  const [hi, lo] = lum(a) > lum(b) ? [lum(a), lum(b)] : [lum(b), lum(a)];
  return (hi + 0.05) / (lo + 0.05);
};
const cssVars = (text) => Object.fromEntries([...text.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const rootBlock = themeCss.slice(themeCss.indexOf(':root {'), themeCss.indexOf('}', themeCss.indexOf(':root {')));
for (const id of ['lavender', 'mint', 'peach', 'sky', 'blush']) {
  const start = themeCss.indexOf(`[data-theme='${id}']`);
  const block = cssVars(rootBlock + themeCss.slice(start, themeCss.indexOf('}', start)));
  const textRatio = contrast(block.text, block.bg);
  const mutedRatio = contrast(block.muted, block.bg);
  ok(textRatio >= 7 && mutedRatio >= 4.5, `тема «${id}» читается`, `текст ${textRatio.toFixed(1)}:1, приглушённый ${mutedRatio.toFixed(1)}:1`);
}

const lavenderCard = $$('.theme-card').find((c) => c.textContent.includes('Лавандовая'));
ok(!!lavenderCard, 'карточка лавандовой темы нажимается');
lavenderCard.click();
await wait();
ok(window.document.documentElement.dataset.theme === 'lavender', 'лавандовая тема применилась',
  window.document.documentElement.dataset.theme);
const mintCard = $$('.theme-card').find((c) => c.textContent.includes('Мятная'));
mintCard.click();
await wait();
ok(window.document.documentElement.dataset.theme === 'mint', 'мятная тема применилась',
  window.document.documentElement.dataset.theme);

// Значок города рядом с названием — кнопка на сам сайт портала.
// Плашка города есть на рабочих вкладках, в настройках её нет — возвращаемся.
app.tab = 'routes';
app.view = 'list';
app.renderTabbar();
app.renderTopbar();
app.renderSheet();
await wait();
const siteBtn = $('.citybar__site');
ok(!!siteBtn, 'значок города — кнопка');
let openedSite = '';
const origOpen = window.open;
window.open = (url) => {
  openedSite = String(url);
  return null;
};
siteBtn.click();
await wait();
ok(openedSite === 'https://mu-kgt.ru/informing/wap/marsh/', 'нажатие на значок города открывает маршруты на сайте портала', openedSite);
window.open = origOpen;

// В APK window.open не работает — ссылку открывает нативная часть.
let nativeUrl = '';
globalThis.BusBusAndroid = {
  openExternal: (url) => {
    nativeUrl = url;
  },
};
$('.citybar__site').click();
await wait();
ok(nativeUrl === 'https://mu-kgt.ru/informing/wap/marsh/', 'в APK значок города открывает браузер', nativeUrl);
delete globalThis.BusBusAndroid;

// Нативные проверки: сеть уходит из потока интерфейса, виджет не копит очереди.
const mainJava = readFileSync(join(root, 'apk/app/src/main/java/ru/busbus/app/MainActivity.java'), 'utf8');
ok(mainJava.includes('httpGetAsync'), 'сетевые запросы уходят из потока интерфейса (async-мост)');
ok(/setConnectTimeout\(8000\)/.test(mainJava), 'таймаут соединения короче — мёртвая сеть не держит минуту');
ok(/private static boolean refreshing/.test(widgetJava), 'виджет не копит обновления очередью');
ok(/TIMEOUT_MS = 8000/.test(widgetJava), 'у виджета тоже короткий таймаут');

// Энергопотребление: в фоне страница останавливается, прогнозы не запрашиваются
// чаще раза в минуту (иначе каждые 15 секунд уходило по два запроса).
const appSource = readFileSync(join(root, 'core/src/ui/app.ts'), 'utf8');
ok(/webView\.onPause\(\)/.test(mainJava), 'в фоне WebView останавливается — опрос не идёт зря');
ok(/webView\.onResume\(\)/.test(mainJava), 'при возврате страница снова оживает');
ok(/dataSignature/.test(appSource) && /touchFooter/.test(appSource),
  'если данные не изменились, экран не пересобирается');
ok(/weatherRetries < 2/.test(appSource), 'погода повторяет запрос, но не бесконечно');
ok(/probeSource/.test(appSource) && /120_000/.test(appSource), 'источник проверяется в фоне раз в две минуты');

// Журнал: файл выгружается нативной частью, папка открыта FileProvider.
ok(mainJava.includes('shareJournal') && mainJava.includes('Intent.ACTION_SEND'),
  'журнал в APK выгружается через «Поделиться»');
ok(mainJava.includes('openExternal'), 'внешние ссылки открывает нативная часть');
const providerPaths = readFileSync(join(root, 'apk/app/src/main/res/xml/update_paths.xml'), 'utf8');
ok(/cache-path name="logs"/.test(providerPaths), 'FileProvider открывает папку журнала');

ok(errors.length === 0, 'ошибок в консоли нет', errors.join('; '));

rmSync(work, { recursive: true, force: true });
console.log(failures ? `\nПРОВАЛЕНО проверок: ${failures}` : '\nВсе UI-проверки пройдены');
process.exit(failures ? 1 : 0);

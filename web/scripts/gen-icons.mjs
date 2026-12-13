/**
 * Растеризация иконок из исходного макета `assets/branding/icon-src.jpg`.
 *
 * Макет — тёмная плитка со скруглёнными углами, белым автобусом и оранжевым
 * маршрутом. Отсюда собираем:
 *   - PWA-иконки 192/512 и maskable-версию (web/public/icons);
 *   - иконку Android для старых версий (mipmap-anydpi/ic_launcher_legacy);
 *   - адаптивную иконку Android 8+: фон (сплошной тёмный) + рисунок в safe zone.
 *
 * Нужен ImageMagick (`convert`), как и для прежнего скрипта. Запуск:
 *   node web/scripts/gen-icons.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const src = join(root, 'assets', 'branding', 'icon-src.jpg');
const webIcons = join(root, 'web', 'public', 'icons');
const apkIcons = join(root, 'apk', 'app', 'src', 'main', 'assets', 'icons');
const drawable = join(root, 'apk', 'app', 'src', 'main', 'res', 'drawable');
const work = join(root, '.icon-build');

for (const dir of [webIcons, apkIcons, drawable, work]) mkdirSync(dir, { recursive: true });
if (!existsSync(src)) {
  console.error(`Нет исходника иконки: ${src}`);
  process.exit(1);
}

const run = (args) => execFileSync('convert', args, { stdio: 'pipe' });
/** Последний аргумент — путь вывода; пишем через convert и печатаем его. */
const save = (args) => {
  run(args);
  const out = String(args[args.length - 1]);
  console.log(`  ${out.replace(/^PNG8:/, '').replace(root + '/', '')}`);
};

// 1) Плитка 1024×1024 по границам скруглённого квадрата на макете.
// Кроп чуть внутрь: у макета есть тонкая светлая обводка по краю, и если
// оставить её, на иконке видна прямоугольная «рамка».
const master = join(work, 'master.png');
save([src, '-crop', '1126x1116+33+33', '+repage', '-resize', '1024x1024!', '-strip', master]);

// 2) Сборка иконки из арта и фона.
//
// Поля вокруг рисунка нужны из-за масок: у PWA-иконки срезаются только углы,
// а адаптивный слой Android показывает лишь круг 66/108 от холста — если
// положить макет во весь холст, маска режет автобус и «хвост» маршрута.
// Поэтому арт вписывается в safe zone, а его края мягко уходят в фон.
const base = join(work, 'base.png');
save(['-size', '1024x1024', 'xc:#0a0b10', base]);

/**
 * @param size сколько занимает арт от холста (доля от 1024)
 * @param name имя файла результата
 */
const compose = (size, name) => {
  const artRaw = join(work, `art-${size}.png`);
  save([master, '-resize', `${size}x${size}`, '-gravity', 'center', '-background', 'none', '-extent', '1024x1024', artRaw]);
  // мягкая кромка: арт растворяется в фоне, а не обрывается прямоугольником
  const inset = Math.round((1024 - size * 0.94) / 2);
  const radius = Math.round(inset * 0.55);
  const feather = join(work, `feather-${size}.png`);
  save([
    '-size', '1024x1024', 'xc:black', '-fill', 'white',
    '-draw', `roundrectangle ${inset},${inset} ${1024 - inset},${1024 - inset} ${radius},${radius}`,
    '-blur', '0x22', feather,
  ]);
  const art = join(work, `art-${size}-soft.png`);
  save([artRaw, feather, '-compose', 'DstIn', '-composite', '-background', 'none', '-alpha', 'on', art]);
  // фон: подложка + размытое продолжение того же макета — без шва и без плашки
  const halo = join(work, `halo-${size}.png`);
  save([base, artRaw, '-gravity', 'center', '-composite', '-blur', '0x70', halo]);
  const out = join(work, name);
  save([halo, art, '-compose', 'over', '-composite', '-background', '#0a0b10', '-alpha', 'remove', '-alpha', 'off', out]);
  return out;
};

// PWA и Android < 8.0: маска только по углам, рисунок может быть крупным
const square = compose(880, 'square.png');
// Адаптивный слой Android 8+: safe zone — круг 66/108, поэтому арт компактнее
const adaptive = compose(600, 'adaptive.png');

// 4) PWA: 192, 512 и maskable (рисунок в safe zone на фоне).
// 256 цветов: дизайн — плашки и градиент, разница незаметна, а файл в 2–4 раза легче.
save([square, '-resize', '192x192', '-strip', '-colors', '256', 'PNG8:' + join(webIcons, 'icon-192.png')]);
save([square, '-resize', '512x512', '-strip', '-colors', '256', 'PNG8:' + join(webIcons, 'icon-512.png')]);
const maskable = join(work, 'maskable.png');
save([square, '-resize', '512x512', '-strip', '-colors', '256', 'PNG8:' + join(webIcons, 'icon-maskable-512.png')]);

// 5) APK: те же файлы кладутся в assets (их открывает WebView), плюс drawable.
for (const name of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) {
  run([join(webIcons, name), join(apkIcons, name)]);
  console.log(`  ${join(apkIcons, name).replace(root + '/', '')}`);
}

// 6) Android < 8.0: одна растровая иконка 512 (mipmap-anydpi ссылается на неё).
save([square, '-resize', '512x512', '-strip', '-colors', '256', 'PNG8:' + join(drawable, 'ic_launcher_legacy.png')]);

// 7) Android 8+: два слоя. Оба собраны с расчётом на круглую/скруглённую
// маску: рисунок целиком внутри safe zone, поля — продолжение фона.
// Фон — сильно размытое поле: он виден в анимациях запуска и по краям.
save([adaptive, '-blur', '0x48', '-resize', '1024x1024!', '-strip', join(drawable, 'ic_launcher_background.png')]);
save([adaptive, '-resize', '1024x1024!', '-strip', join(drawable, 'ic_launcher_foreground.png')]);

console.log('иконки обновлены');

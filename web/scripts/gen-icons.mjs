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

// 2) Рисунок внутри safe zone. Раньше плитку клали на 1024 во весь холст,
// и маска Android срезала автобус и «хвост» маршрута — жалоба «рисунок
// выходит за края». Теперь арт занимает 86% и мягко растворяется к краю.
const artRaw = join(work, 'art-raw.png');
save([master, '-resize', '880x880', '-gravity', 'center', '-background', 'none', '-extent', '1024x1024', artRaw]);
// Мягкая кромка: края арта плавно уходят в фон, а не обрываются рамкой
const feather = join(work, 'feather.png');
save(['-size', '1024x1024', 'xc:black', '-fill', 'white', '-draw', 'roundrectangle 62,62 961,961 70,70', '-blur', '0x22', feather]);
const art = join(work, 'art.png');
save([artRaw, feather, '-compose', 'DstIn', '-composite', '-background', 'none', '-alpha', 'remove', '-alpha', 'on', art]);

// 3) Фон: тёмная подложка + размытое продолжение того же макета, чтобы
// поле вокруг арта не выглядело плоской заливкой и не было видно шва.
const base = join(work, 'base.png');
save(['-size', '1024x1024', 'xc:#0a0b10', base]);
const halo = join(work, 'halo.png');
save([base, art, '-gravity', 'center', '-composite', '-blur', '0x70', halo]);
const square = join(work, 'square.png');
save([halo, art, '-compose', 'over', '-composite', '-background', '#0a0b10', '-alpha', 'remove', '-alpha', 'off', square]);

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

// 7) Android 8+: два слоя.
// Фон — сильно размытый макет: он виден только в анимациях запуска.
save([square, '-blur', '0x48', '-resize', '1024x1024!', '-strip', join(drawable, 'ic_launcher_background.png')]);
// Передний план — сам макет во весь холст: маску Android обрезает поверх него,
// поэтому никаких внутренних границ и «плашек» не появляется.
save([square, '-resize', '1024x1024!', '-strip', join(drawable, 'ic_launcher_foreground.png')]);

console.log('иконки обновлены');

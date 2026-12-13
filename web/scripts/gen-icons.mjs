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
const master = join(work, 'master.png');
save([src, '-crop', '1153x1143+16+20', '+repage', '-resize', '1024x1024!', '-strip', master]);

// 2) Полный квадрат: скруглённые углы заливаем фоном.
const bg = join(work, 'bg.png');
save(['-size', '1024x1024', 'radial-gradient:#16171d-#0a0b0f', bg]);
const square = join(work, 'square.png');
save([bg, master, '-compose', 'over', '-composite', square]);

// Дальше используем полный квадрат: у исходника скруглённые углы плитки
// (радиус ~230 px), и любая вырезка «внутри» оставляет чёрные уголки.

// 4) PWA: 192, 512 и maskable (рисунок в safe zone на фоне).
// 256 цветов: дизайн — плашки и градиент, разница незаметна, а файл в 2–4 раза легче.
save([square, '-resize', '192x192', '-strip', '-colors', '256', 'PNG8:' + join(webIcons, 'icon-192.png')]);
save([square, '-resize', '512x512', '-strip', '-colors', '256', 'PNG8:' + join(webIcons, 'icon-512.png')]);
const maskable = join(work, 'maskable.png');
save([square, '-resize', '80%', '-gravity', 'center', '-background', '#0b0c10', '-extent', '1024x1024', maskable]);
save([maskable, '-resize', '512x512', '-strip', '-colors', '256', 'PNG8:' + join(webIcons, 'icon-maskable-512.png')]);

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

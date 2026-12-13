/**
 * Скриншоты интерфейса для CI: мобильные экраны и десктоп + ошибки в консоли.
 * Запускается после `vite preview` (http://127.0.0.1:4173).
 */
import puppeteer from 'puppeteer-core';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const URL = process.env.SHOT_URL || 'http://127.0.0.1:4173/';
const OUT = join(process.cwd(), '..', 'ci', 'shots');
mkdirSync(OUT, { recursive: true });

const candidates = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
const executablePath = candidates.find((p) => existsSync(p));
if (!executablePath) {
  console.error('Chrome не найден. Проверьте CHROME_PATH.');
  process.exit(1);
}

const clickTab = async (page, index) => {
  await page.evaluate((i) => {
    const tabs = [...document.querySelectorAll('.tabbar__btn')];
    if (tabs[i]) tabs[i].click();
  }, index);
};

const scenarios = [
  {
    name: 'mobile-routes',
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    steps: async (page) => {
      await page.waitForSelector('.route-tile', { timeout: 15000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 600));
    },
  },
  {
    name: 'mobile-route',
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    steps: async (page) => {
      await page.waitForSelector('.route-tile', { timeout: 15000 }).catch(() => {});
      // открываем маршрут 85 (первая плитка — из избранного)
      await page.evaluate(() => {
        const tile = [...document.querySelectorAll('.route-tile')].find((t) => t.textContent.includes('85'));
        if (tile) tile.click();
      });
      await page.waitForSelector('.line__stop', { timeout: 20000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1600));
    },
  },
  {
    name: 'mobile-route-vehicles',
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    steps: async (page) => {
      await page.waitForSelector('.route-tile', { timeout: 15000 }).catch(() => {});
      await page.evaluate(() => {
        const tile = [...document.querySelectorAll('.route-tile')].find((t) => t.textContent.includes('4т'));
        if (tile) tile.click();
      });
      await page.waitForSelector('.line__stop', { timeout: 20000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1800));
    },
  },
  {
    name: 'mobile-stops',
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    steps: async (page) => {
      await clickTab(page, 1);
      await page.waitForSelector('.sheet__body .row', { timeout: 20000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1500));
    },
  },
  {
    name: 'mobile-board',
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    steps: async (page) => {
      await clickTab(page, 1);
      await page.waitForSelector('.sheet__body button.row', { timeout: 20000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1200));
      await page.evaluate(() => {
        const row = document.querySelector('.sheet__body button.row');
        if (row) row.click();
      });
      await new Promise((r) => setTimeout(r, 2500));
    },
  },
  {
    name: 'mobile-settings',
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    steps: async (page) => {
      await clickTab(page, 2);
      await new Promise((r) => setTimeout(r, 500));
    },
  },
  {
    name: 'desktop-route',
    viewport: { width: 1280, height: 820, deviceScaleFactor: 1 },
    steps: async (page) => {
      await page.waitForSelector('.route-tile', { timeout: 15000 }).catch(() => {});
      await page.evaluate(() => {
        const tile = [...document.querySelectorAll('.route-tile')].find((t) => t.textContent.includes('85'));
        if (tile) tile.click();
      });
      await page.waitForSelector('.line__stop', { timeout: 20000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 1600));
    },
  },
];

// живой режим в браузере читает срез из ci/live — подсовываем локальную копию
const liveScenario = {
  name: process.env.SHOT_LIVE_NAME || 'mobile-live-route',
  viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  init: () => {
    const raw = localStorage.getItem('busbus.settings.v2');
    const base = raw ? JSON.parse(raw) : { theme: 'dark' };
    localStorage.setItem('busbus.settings.v2', JSON.stringify({ ...base, mode: 'live' }));
  },
  steps: async (page) => {
    await page.waitForSelector('.route-tile', { timeout: 25000 }).catch(() => {});
    await page.evaluate(() => {
      const tile = [...document.querySelectorAll('.route-tile')].find((t) => t.textContent.includes('85'));
      if (tile) tile.click();
    });
    await page.waitForSelector('.line__stop', { timeout: 25000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2500));
  },
};

const liveBoardScenario = {
  name: 'mobile-live-board',
  viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  init: () => {
    const raw = localStorage.getItem('busbus.settings.v2');
    const base = raw ? JSON.parse(raw) : { theme: 'dark' };
    localStorage.setItem('busbus.settings.v2', JSON.stringify({ ...base, mode: 'live' }));
  },
  steps: async (page) => {
    await clickTab(page, 1);
    await page.waitForSelector('.sheet__body button.row', { timeout: 25000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    await page.evaluate(() => {
      const row = document.querySelector('.sheet__body button.row');
      if (row) row.click();
    });
    await new Promise((r) => setTimeout(r, 2500));
  },
};

const demoScenario = {
  name: 'mobile-demo-route',
  viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  init: () => {
    localStorage.setItem('busbus.settings.v2', JSON.stringify({ mode: 'demo', theme: 'dark', showDemoNotice: false }));
  },
  steps: async (page) => {
    await page.waitForSelector('.route-tile', { timeout: 15000 }).catch(() => {});
    await page.evaluate(() => {
      const tile = [...document.querySelectorAll('.route-tile')].find((t) => t.textContent.includes('85'));
      if (tile) tile.click();
    });
    await page.waitForSelector('.line__stop', { timeout: 20000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
  },
};

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
});

// «Назад» на экране маршрута должен вернуть к списку — снимаем оба состояния
const backScenario = {
  name: 'mobile-back-to-routes',
  viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  init: () => {
    localStorage.setItem('busbus.settings.v2', JSON.stringify({ mode: 'demo', theme: 'dark', showDemoNotice: false }));
  },
  steps: async (page) => {
    await page.waitForSelector('.route-tile', { timeout: 15000 }).catch(() => {});
    await page.evaluate(() => {
      const tile = [...document.querySelectorAll('.route-tile')].find((t) => t.textContent.includes('85'));
      if (tile) tile.click();
    });
    await page.waitForSelector('.line__stop', { timeout: 20000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 900));
    await page.evaluate(() => window.busbusGoBack && window.busbusGoBack());
    await new Promise((r) => setTimeout(r, 900));
  },
};

// Демо обновляет машины каждые 2 секунды: схема не должна прыгать наверх
const scrollScenario = {
  name: 'mobile-demo-scroll',
  viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  init: () => {
    localStorage.setItem('busbus.settings.v2', JSON.stringify({ mode: 'demo', theme: 'dark', showDemoNotice: false }));
  },
  steps: async (page) => {
    await page.waitForSelector('.route-tile', { timeout: 15000 }).catch(() => {});
    await page.evaluate(() => {
      const tile = [...document.querySelectorAll('.route-tile')].find((t) => t.textContent.includes('85'));
      if (tile) tile.click();
    });
    await page.waitForSelector('.line__stop', { timeout: 20000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
    await page.evaluate(() => {
      const body = document.querySelector('.sheet__body');
      if (body) body.scrollTop = 700;
    });
    const before = await page.evaluate(() => document.querySelector('.sheet__body')?.scrollTop ?? 0);
    // запоминаем подписи машин, чтобы убедиться, что демо действительно движется
    const labelsBefore = await page.evaluate(() =>
      [...document.querySelectorAll('.veh')].map((v) => v.textContent.trim()).sort().join('|'),
    );
    // два тика демо — за это время схема перерисовывается
    await new Promise((r) => setTimeout(r, 5600));
    const after = await page.evaluate(() => document.querySelector('.sheet__body')?.scrollTop ?? 0);
    const labelsAfter = await page.evaluate(() =>
      [...document.querySelectorAll('.veh')].map((v) => v.textContent.trim()).sort().join('|'),
    );
    return {
      scrollBefore: before,
      scrollAfter: after,
      scrollKept: Math.abs(after - before) < 40,
      demoMoves: labelsBefore !== labelsAfter,
    };
  },
};

const all = [
  ...scenarios,
  demoScenario,
  backScenario,
  scrollScenario,
  ...(process.env.SHOT_LIVE ? [liveScenario, liveBoardScenario] : []),
];

const report = [];
for (const sc of all) {
  const page = await browser.newPage();
  const logs = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') logs.push(`[${m.type()}] ${m.text()}`);
  });
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
  page.on('response', (res) => {
    if (res.status() >= 400) logs.push(`[http ${res.status()}] ${res.url().slice(0, 140)}`);
  });
  page.on('requestfailed', (req) => logs.push(`[failed] ${req.url().slice(0, 140)} ${req.failure()?.errorText ?? ''}`));
  await page.setViewport(sc.viewport);
  if (process.env.BUSBUS_SNAPSHOT_LOCAL) {
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      try {
        if (req.url().includes('raw.githubusercontent.com') && req.url().endsWith('.json')) {
          const body = readFileSync(process.env.BUSBUS_SNAPSHOT_LOCAL, 'utf8');
          const headers = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
          if (req.method() === 'OPTIONS') {
            await req.respond({ status: 204, headers: { ...headers, 'access-control-allow-headers': '*' } });
          } else {
            await req.respond({ status: 200, headers, body });
          }
          return;
        }
        await req.continue();
      } catch (e) {
        logs.push(`[route] ${e.message}`);
      }
    });
  }
  if (sc.init) await page.evaluateOnNewDocument(sc.init);
  await page.goto(URL, { waitUntil: 'networkidle2', timeout: 45000 });
  await new Promise((r) => setTimeout(r, 700));
  let extra = {};
  try {
    extra = (await sc.steps(page)) ?? {};
  } catch (e) {
    logs.push(`[steps] ${e.message}`);
  }
  const file = join(OUT, `${sc.name}.png`);
  await page.screenshot({ path: file });
  const title = await page.title();
  const stats = await page.evaluate(() => ({
    stops: document.querySelectorAll('.line__stop').length,
    vehicles: document.querySelectorAll('.veh').length,
    otherWay: document.querySelectorAll('.veh--other').length,
    tiles: document.querySelectorAll('.route-tile').length,
    tabs: document.querySelectorAll('.tabbar__btn').length,
    canGoBack: typeof window.busbusCanGoBack === 'function' ? window.busbusCanGoBack() : null,
  }));
  if (sc.name === 'mobile-back-to-routes') {
    stats.backWorked = stats.tiles > 10 && stats.stops === 0;
  }
  if (sc.name === 'mobile-route' || sc.name === 'mobile-demo-route') {
    // на экране маршрута должны быть машины обеих сторон
    stats.hasBothWays = stats.vehicles > 0 && stats.otherWay > 0;
  }
  report.push({ name: sc.name, title, ...stats, ...extra, logs });
  await page.close();
}
await browser.close();

writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
const html = `<!doctype html><meta charset="utf-8"><title>BusBus UI</title>
<body style="font-family:system-ui;background:#0e1116;color:#eef2f7;padding:20px">
<h1>BusBus — скриншоты интерфейса</h1>
<p>Сгенерировано автоматически в CI.</p>
${report
  .map(
    (r) =>
      `<section style="margin:18px 0"><h2>${r.name}</h2>` +
      `<p>остановок: ${r.stops}, машин: ${r.vehicles}, плиток маршрутов: ${r.tiles}, вкладок: ${r.tabs}, ошибок: ${r.logs.length}</p>` +
      `<img src="./${r.name}.png" style="max-width:${r.name.startsWith('desktop') ? '100%' : '390px'};border-radius:14px;border:1px solid #333">` +
      (r.logs.length ? `<pre style="white-space:pre-wrap;color:#fca5a5">${r.logs.join('\n').replace(/</g, '&lt;')}</pre>` : '') +
      `</section>`,
  )
  .join('\n')}
</body>`;
writeFileSync(join(OUT, 'index.html'), html, 'utf8');
console.log(JSON.stringify(report, null, 2));

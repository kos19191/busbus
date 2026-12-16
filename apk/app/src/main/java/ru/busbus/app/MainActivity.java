package ru.busbus.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.Signature;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.ValueCallback;
import android.widget.FrameLayout;

import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.WebViewAssetLoader;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import org.json.JSONObject;


/**
 * BusBus для Android.
 *
 * Вся логика интерфейса — в общем веб-ядре, которое лежит в assets/index.html
 * (собирается из каталога web в single-file HTML). Здесь — платформенная обвязка:
 *
 *  • открываем локальную сборку через https://appassets.androidplatform.net,
 *    чтобы работали localStorage и запросы к внешним адресам;
 *  • мост BusBusAndroid.httpGet забирает данные портала мимо браузерных CORS-правил;
 *  • поддерживаем светлую/тёмную системную тему и edge-to-edge.
 */
public class MainActivity extends AppCompatActivity {

    private static final int REQ_LOCATION = 7;
    private static final String APP_ORIGIN = "https://appassets.androidplatform.net";
    private static final String ASSET_HOST = "appassets.androidplatform.net";

    private WebView webView;
    private String pendingGeoOrigin;
    private GeolocationPermissions.Callback pendingGeoCallback;
    /**
     * Экран, который надо открыть в веб-ядре (пришёл из виджета). Пока страница
     * не загрузилась, держим его здесь и отдаём после onPageFinished.
     */
    private String pendingScreen;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        applySystemBars();

        readScreenIntent(getIntent());
        webView = new WebView(this);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        webView.setBackgroundColor(Color.parseColor("#0e1116"));

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setGeolocationEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " BusBusAndroid/" + BuildConfig.VERSION_NAME);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.setSafeBrowsingEnabled(true);
        }

        FrameLayout root = new FrameLayout(this);
        root.addView(webView);
        setContentView(root);

        final WebViewAssetLoader assetLoader = new WebViewAssetLoader.Builder()
                .setDomain(ASSET_HOST)
                .addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith(APP_ORIGIN)) {
                    return assetLoader.shouldInterceptRequest(request.getUrl());
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                deliverPendingScreen();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith(APP_ORIGIN)) return false; // внутри приложения
                // Внешние ссылки (портал, лицензии) открываем в системном браузере
                try {
                    startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW,
                            android.net.Uri.parse(url)));
                } catch (Exception ignored) {
                    // нет браузера — просто игнорируем
                }
                return true;
            }
        });

        webView.addJavascriptInterface(new NativeBridge(), "BusBusAndroid");
        // Настройка виджета: веб-ядро выбирает остановку и маршрут, нативная
        // часть сохраняет их и просит Android добавить виджет на стол.
        webView.addJavascriptInterface(new WidgetBridge(), "BusBusWidget");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                if (hasLocationPermission()) {
                    callback.invoke(origin, true, false);
                } else {
                    pendingGeoOrigin = origin;
                    pendingGeoCallback = callback;
                    ActivityCompat.requestPermissions(MainActivity.this,
                            new String[]{Manifest.permission.ACCESS_FINE_LOCATION,
                                    Manifest.permission.ACCESS_COARSE_LOCATION}, REQ_LOCATION);
                }
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                request.deny();
            }
        });

        applyInsets(root);

        if (savedInstanceState == null) {
            webView.loadUrl(APP_ORIGIN + "/assets/index.html");
        } else {
            webView.restoreState(savedInstanceState);
        }
    }

    private void applySystemBars() {
        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        boolean night = (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
                == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        View decor = window.getDecorView();
        int flags = decor.getSystemUiVisibility();
        if (night) {
            flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        } else {
            flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        }
        decor.setSystemUiVisibility(flags);
    }

    private void applyInsets(View root) {
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            String css = String.format(java.util.Locale.US,
                    ":root{--safe-top:%dpx;--safe-bottom:%dpx;}", bars.top, bars.bottom);
            webView.evaluateJavascript(
                    "(function(){var s=document.getElementById('busbus-safe');" +
                            "if(!s){s=document.createElement('style');s.id='busbus-safe';(document.head||document.documentElement).appendChild(s);}" +
                            "s.textContent=" + jsString(css) + ";})();", null);
            return insets;
        });
    }

    private static String jsString(String s) {
        return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\"";
    }

    /**
     * Нативный HTTP-мост для веб-ядра.
     *
     * Портал mu-kgt.ru не отдаёт CORS-заголовки, поэтому fetch внутри WebView
     * для него блокируется. JS-ядро вызывает этот мост, получает JSON-конверт
     * {"status":..,"text":..,"headers":{..}} и работает с ним так же, как с обычным
     * fetch. Никаких посредников и прокси не нужно.
     */
    private class NativeBridge {
        /**
         * Синхронный вариант запроса — оставлен для старых сборок веб-ядра.
         *
         * Важно: вызов из JavaScript выполняется в потоке WebView, поэтому на
         * медленной сети приложение замирает до таймаута. Новое ядро ходит
         * через {@link #httpGetAsync}.
         */
        @android.webkit.JavascriptInterface
        public String httpGet(String url) {
            return fetchUrl(url);
        }

        /**
         * Асинхронный запрос: сеть — в отдельном потоке, ответ — в JS.
         *
         * Раньше синхронный httpGet блокировал поток WebView на всё время
         * запроса (до 25 секунд на чтение). На плохой связи это выглядело как
         * «приложение зависло и ничего не открывается»: пока портал не ответит,
         * интерфейс не реагирует даже на нажатия. Теперь JS получает ответ
         * через window.BusBusHttp.onResponse и остаётся живым.
         */
        @android.webkit.JavascriptInterface
        public void httpGetAsync(final String url, final String requestId) {
            new Thread(new Runnable() {
                @Override
                public void run() {
                    final String payload = fetchUrl(url);
                    if (webView == null) return;
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (webView == null) return;
                            webView.evaluateJavascript(
                                    "window.BusBusHttp&&BusBusHttp.onResponse("
                                            + jsString(requestId) + "," + jsString(payload) + ")", null);
                        }
                    });
                }
            }, "busbus-http").start();
        }

        /** Версия приложения — веб-ядру нужно сравнить её с последним релизом. */
        @android.webkit.JavascriptInterface
        public String versionName() {
            return BuildConfig.VERSION_NAME;
        }

        /** Есть ли уже разрешение ставить обновления (Android 8+). */
        @android.webkit.JavascriptInterface
        public boolean canInstall() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                return getPackageManager().canRequestPackageInstalls();
            }
            return true;
        }

        /** Скачать APK по ссылке и открыть установщик. Прогресс — в BusBusUpdate. */
        @android.webkit.JavascriptInterface
        public void downloadAndInstall(String url) {
            installUpdateFrom(url);
        }

        /**
         * Сохранить журнал в текстовый файл и открыть «Поделиться».
         *
         * Дальше человек сам выбирает мессенджер: Telegram, WhatsApp, почту.
         * Файл кладём в кэш и отдаём через FileProvider — без этого Android
         * не даёт другому приложению прочитать наш файл.
         */
        @android.webkit.JavascriptInterface
        public String shareJournal(String text) {
            try {
                java.io.File dir = new java.io.File(getCacheDir(), "logs");
                if (!dir.exists() && !dir.mkdirs()) return "Не удалось создать папку для журнала";
                // Старые выгрузки не копим: место на телефоне не бесконечное.
                java.io.File[] old = dir.listFiles();
                if (old != null) {
                    for (java.io.File f : old) {
                        if (f.isFile() && !f.delete()) break;
                    }
                }
                String stamp = new java.text.SimpleDateFormat("yyyyMMdd-HHmm", java.util.Locale.US)
                        .format(new java.util.Date());
                final java.io.File file = new java.io.File(dir, "krasbus-log-" + stamp + ".txt");
                java.io.OutputStream out = new java.io.FileOutputStream(file);
                try {
                    out.write((text == null ? "" : text).getBytes("UTF-8"));
                } finally {
                    out.close();
                }
                final android.net.Uri uri = androidx.core.content.FileProvider.getUriForFile(
                        MainActivity.this, getPackageName() + ".fileprovider", file);
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            Intent send = new Intent(Intent.ACTION_SEND);
                            send.setType("text/plain");
                            send.putExtra(Intent.EXTRA_STREAM, uri);
                            send.putExtra(Intent.EXTRA_SUBJECT, "KrasBus: журнал связи");
                            send.putExtra(Intent.EXTRA_TEXT, "Журнал KrasBus: что происходило со связью в приложении.");
                            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                            Intent chooser = Intent.createChooser(send, "Отправить журнал");
                            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                                    | Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(chooser);
                        } catch (Exception e) {
                            jsCallback("window.BusBusJournal&&BusBusJournal.onError",
                                    "Нет приложения для отправки: " + e.getMessage());
                        }
                    }
                });
                return "ok";
            } catch (Exception e) {
                return "Журнал: " + String.valueOf(e.getMessage());
            }
        }

        /** Открыть ссылку в системном браузере (значок города — сайт портала). */
        @android.webkit.JavascriptInterface
        public void openExternal(final String url) {
            if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) return;
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)));
                    } catch (Exception ignored) {
                        // браузера нет — остаёмся в приложении
                    }
                }
            });
        }
    }

    /** Один GET-запрос к порталу: общий код для sync- и async-моста. */
    private String fetchUrl(String url) {
        HttpURLConnection conn = null;
        try {
            if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
                return errorEnvelope("bad url");
            }
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setRequestMethod("GET");
            // Короче прежних 15/25 с: если сеть мертва, лучше честно сказать
            // «нет связи», чем держать запрос почти минуту.
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(15000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("Accept", "application/json, text/html, */*");
            conn.setRequestProperty("Accept-Charset", "utf-8");
            conn.setRequestProperty("User-Agent",
                    "Mozilla/5.0 (Linux; Android " + Build.VERSION.RELEASE + ") BusBus/"
                            + BuildConfig.VERSION_NAME);
            int code = conn.getResponseCode();
            InputStream stream = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String text = readAll(stream);
            StringBuilder headers = new StringBuilder("{");
            String ct = conn.getContentType();
            if (ct != null) headers.append("\"content-type\":").append(JSONObject.quote(ct));
            headers.append("}");
            return "{\"status\":" + code + ",\"text\":" + JSONObject.quote(text)
                    + ",\"headers\":" + headers + "}";
        } catch (Exception e) {
            return errorEnvelope(e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String errorEnvelope(String message) {
        return "{\"status\":0,\"text\":\"\",\"headers\":{},\"error\":" + JSONObject.quote(message) + "}";
    }

    /**
     * Мост настройки виджета.
     *
     * Вызывается из экрана «Настройки → Виджет»: приложение знает остановки,
     * стороны и маршруты, а виджет — только как опросить портал и нарисовать
     * плашку. Поэтому выбор приходит сюда готовым, а не собирается в Java.
     */
    private class WidgetBridge {
        /** Сохранить настройку: {stop, regnum, query, routeNumber, kind, dirLabel, title}. */
        @android.webkit.JavascriptInterface
        public String configure(String json) {
            String res = BusbusWidgetProvider.saveConfig(MainActivity.this, json);
            if ("ok".equals(res)) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        BusbusWidgetProvider.refreshAll(MainActivity.this);
                    }
                });
            }
            return res;
        }

        /**
         * Только оформление: тема, прозрачность, цвета и акцент.
         * Отдельно от настройки маршрута — чтобы менять вид, не выбирая заново
         * остановку и направление.
         */
        @android.webkit.JavascriptInterface
        public String look(String json) {
            String res = BusbusWidgetProvider.saveLook(MainActivity.this, json);
            if ("ok".equals(res)) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        BusbusWidgetProvider.refreshAll(MainActivity.this);
                    }
                });
            }
            return res;
        }

        /** Что настроено сейчас — приложение показывает это на экране виджета. */
        @android.webkit.JavascriptInterface
        public String current() {
            return BusbusWidgetProvider.currentConfig(MainActivity.this);
        }

        /**
         * Плашки, которые уже лежат на рабочем столе.
         *
         * Нужны, чтобы дать каждой свою остановку: приложение показывает их
         * списком, и настройка с «id» уходит только выбранной плашке.
         */
        @android.webkit.JavascriptInterface
        public String widgets() {
            try {
                return BusbusWidgetProvider.widgetsList(MainActivity.this);
            } catch (Exception e) {
                // Список плашек — вспомогательный: без него настройка не должна падать.
                return "[]";
            }
        }

        /**
         * Попросить систему добавить виджет на рабочий стол (Android 8+).
         *
         * size: compact | normal | full — какую из трёх плашек добавить:
         * компактную (1–2 клетки), обычную (2) или подробную (3).
         */
        @android.webkit.JavascriptInterface
        public boolean pin(String size) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
            final AppWidgetManager manager = AppWidgetManager.getInstance(MainActivity.this);
            if (!manager.isRequestPinAppWidgetSupported()) return false;
            Class<?> target = BusbusWidgetProvider.class;
            if ("compact".equals(size)) target = BusbusWidgetCompactProvider.class;
            else if ("full".equals(size)) target = BusbusWidgetFullProvider.class;
            final ComponentName provider = new ComponentName(MainActivity.this, target);
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    manager.requestPinAppWidget(provider, null, null);
                }
            });
            return true;
        }
    }

    /** Тап по виджету без настройки открывает экран настройки виджета. */
    private void readScreenIntent(Intent intent) {
        if (intent == null) return;
        String screen = intent.getStringExtra("busbus_screen");
        if (screen != null && !screen.isEmpty()) pendingScreen = screen;
    }

    private void deliverPendingScreen() {
        if (pendingScreen == null || webView == null) return;
        final String screen = pendingScreen;
        pendingScreen = null;
        try {
            webView.post(new Runnable() {
                @Override
                public void run() {
                    webView.evaluateJavascript(
                            "window.busbusOpenScreen&&window.busbusOpenScreen('" + screen + "')", null);
                }
            });
        } catch (Exception ignored) {
            // страница могла ещё не успеть поднять мост — не критично
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        readScreenIntent(intent);
        deliverPendingScreen();
    }

    /**
     * Открытие приложения освежает виджет: человек всё равно только что смотрел
     * те же данные, а системное обновление бывает раз в полчаса.
     */
    @Override
    protected void onResume() {
        super.onResume();
        // Живая страница: таймеры автообновления снова тикают.
        if (webView != null) webView.onResume();
        try {
            BusbusWidgetProvider.refreshIfStale(this, 5 * 60 * 1000L);
        } catch (Exception ignored) {
            // виджет — не повод падать приложению
        }
    }

    /**
     * Уход в фон останавливает страницу (и её таймеры).
     *
     * Раньше WebView продолжал жить и мог продолжать опрос портала в фоне —
     * это лишний расход батареи и трафика без всякой пользы: данных никто не
     * видит. При возврате onResume поднимает страницу, а ядро перезапускает
     * автообновление само.
     */
    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    /**
     * Скачивание обновления и передача его системному установщику.
     *
     * Android не позволяет ставить APK молча: приложение может только скачать
     * файл и открыть системный установщик, где пользователь подтверждает
     * установку поверх. Прогресс отдаём в веб-ядро через BusBusUpdate.
     */
    private void installUpdateFrom(final String url) {
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    if (url == null || !url.startsWith("https://")) {
                        jsCallback("window.BusBusUpdate&&BusBusUpdate.onError", "Некорректная ссылка");
                        return;
                    }
                    java.io.File dir = new java.io.File(getCacheDir(), "updates");
                    if (!dir.exists() && !dir.mkdirs()) throw new IOException("нет папки для загрузки");
                    // Старые файлы убираем: место на телефоне не бесконечное
                    java.io.File[] old = dir.listFiles();
                    if (old != null) for (java.io.File f : old) f.delete();

                    java.io.File apk = new java.io.File(dir, "busbus-update.apk");
                    HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(60000);
                    conn.setInstanceFollowRedirects(true);
                    conn.setRequestProperty("User-Agent", "BusBus/" + BuildConfig.VERSION_NAME);
                    int code = conn.getResponseCode();
                    if (code != 200) throw new IOException("HTTP " + code);
                    // getContentLengthLong появился только в API 24, а приложение
                    // ставится с Android 6.0 (API 23) — берём int-версию
                    long total = conn.getContentLength();
                    InputStream in = conn.getInputStream();
                    java.io.FileOutputStream out = new java.io.FileOutputStream(apk);
                    byte[] buf = new byte[32768];
                    long done = 0;
                    int n;
                    int lastPct = -1;
                    while ((n = in.read(buf)) > 0) {
                        out.write(buf, 0, n);
                        done += n;
                        if (total > 0) {
                            int pct = (int) (done * 100 / total);
                            if (pct / 5 != lastPct / 5) {
                                lastPct = pct;
                                jsCallback("window.BusBusUpdate&&BusBusUpdate.onProgress", String.valueOf(pct));
                            }
                        }
                    }
                    out.close();
                    in.close();
                    conn.disconnect();

                    if (apk.length() < 100_000) throw new IOException("файл слишком мал");
                    // Подпись: обновление ставится только поверх такой же
                    // подписи. Если ключ другой (старые сборки подписывались
                    // debug-ключом раннера), установщик скажет «конфликт с
                    // другим пакетом» и ничего не объяснит — говорим заранее.
                    if (!sameSigner(apk)) {
                        jsCallback("window.BusBusUpdate&&BusBusUpdate.onSignatureMismatch", "другой ключ подписи");
                        return;
                    }
                    launchInstaller(apk);
                } catch (Exception e) {
                    jsCallback("window.BusBusUpdate&&BusBusUpdate.onError",
                            e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage()));
                }
            }
        }).start();
    }

    /**
     * Совпадает ли подпись скачанного APK с подписью установленного приложения.
     * true — можно ставить поверх (или проверить не удалось: тогда не мешаем).
     */
    @SuppressWarnings("deprecation")
    private boolean sameSigner(final java.io.File apk) {
        try {
            android.content.pm.PackageManager pm = getPackageManager();
            PackageInfo mine = pm.getPackageInfo(getPackageName(), android.content.pm.PackageManager.GET_SIGNATURES);
            PackageInfo other = pm.getPackageArchiveInfo(apk.getAbsolutePath(), android.content.pm.PackageManager.GET_SIGNATURES);
            if (mine == null || other == null || mine.signatures == null || other.signatures == null) return true;
            for (Signature a : mine.signatures) {
                for (Signature b : other.signatures) {
                    if (a.equals(b)) return true;
                }
            }
            return false;
        } catch (Exception e) {
            return true;
        }
    }

    /** Открыть системный установщик для скачанного APK. */
    private void launchInstaller(final java.io.File apk) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    // Android 8+: установка из неизвестных источников — отдельное
                    // разрешение для приложения. Если его нет, ведём в настройки.
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                            && !getPackageManager().canRequestPackageInstalls()) {
                        jsCallback("window.BusBusUpdate&&BusBusUpdate.onNeedPermission", "1");
                        Intent settings = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                        settings.setData(android.net.Uri.parse("package:" + getPackageName()));
                        startActivity(settings);
                        return;
                    }
                    android.net.Uri uri = androidx.core.content.FileProvider.getUriForFile(
                            MainActivity.this, getPackageName() + ".fileprovider", apk);
                    Intent intent = new Intent(Intent.ACTION_VIEW);
                    intent.setDataAndType(uri, "application/vnd.android.package-archive");
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                    jsCallback("window.BusBusUpdate&&BusBusUpdate.onReady", "1");
                } catch (Exception e) {
                    jsCallback("window.BusBusUpdate&&BusBusUpdate.onError",
                            "Установщик: " + String.valueOf(e.getMessage()));
                }
            }
        });
    }

    /** Позвать функцию веб-ядра с одним строковым аргументом. */
    private void jsCallback(final String fn, final String arg) {
        if (webView == null) return;
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                webView.evaluateJavascript(fn + "(" + jsString(arg) + ")", null);
            }
        });
    }

    private static String readAll(InputStream stream) throws IOException {
        if (stream == null) return "";
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        while ((n = stream.read(buf)) > 0) out.write(buf, 0, n);
        stream.close();
        // Портал отдаёт UTF-8 (в т.ч. в заголовке content-type).
        return out.toString("UTF-8");
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_LOCATION && pendingGeoCallback != null) {
            boolean granted = false;
            for (int r : grantResults) if (r == PackageManager.PERMISSION_GRANTED) granted = true;
            pendingGeoCallback.invoke(pendingGeoOrigin, granted, false);
            pendingGeoCallback = null;
            pendingGeoOrigin = null;
        }
    }

    /**
     * Жест/кнопка «Назад».
     *
     * Веб-ядро кладёт внутренние экраны в history, поэтому сначала спрашиваем
     * у страницы, есть ли куда вернуться: если да — уходим на предыдущий экран
     * (маршрут → список маршрутов), и только с корневого выходим из приложения.
     * Так «Назад» никогда не сворачивает приложение посреди работы.
     */
    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript(
                "(function(){try{return (window.busbusCanGoBack&&window.busbusCanGoBack())?'1':'0';}catch(e){return '0';}})()",
                new ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        boolean canGoBack = value != null && value.contains("1");
                        if (canGoBack) {
                            webView.evaluateJavascript("window.busbusGoBack&&window.busbusGoBack()", null);
                        } else {
                            finish();
                        }
                    }
                });
    }

    @Override
    protected void onSaveInstanceState(@NonNull Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) webView.saveState(outState);
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.loadUrl("about:blank");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}

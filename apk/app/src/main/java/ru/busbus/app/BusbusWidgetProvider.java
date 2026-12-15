package ru.busbus.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.os.AsyncTask;
import android.os.Bundle;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.StyleSpan;
import android.util.TypedValue;
import android.graphics.Typeface;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.List;

/**
 * Виджет «когда подойдёт автобус».
 *
 * Настройку (маршрут, направление, остановка) задаёт приложение: экран
 * «Настройки → Виджет на рабочем столе» предлагает маршрут, направление
 * относительно конечных и остановку — и присылает готовые поля в
 * {@link #saveConfig}. Оформление (тема, прозрачность, акцент) — отдельно в
 * {@link #saveLook}: его можно менять, не перевыбирая остановку.
 *
 * Почему отдельный запрос, а не данные из WebView: виджет живёт на рабочем
 * столе и обновляется системой, когда приложение закрыто. Портал отдаёт ответ
 * одним JSON-запросом на маршрут (`action=getMarshData`), этого достаточно:
 * в ответе есть и прогноз времени на остановке, и серверное время, и позиция
 * машины между остановками. Погода — отдельный запрос к Open-Meteo,
 * кэшируется на полчаса.
 *
 * Оформление: фон карточки рисуется растром (скруглённый прямоугольник нужного
 * цвета с прозрачностью), потому что RemoteViews не умеет создавать
 * GradientDrawable на лету. Остальные цвета — setTextColor.
 *
 * Обновление: системное (Android не даёт чаще 30 минут), кнопка ⟳ на самом
 * виджете и обновление при открытии приложения. Фоновых опросов нет.
 */
public class BusbusWidgetProvider extends AppWidgetProvider {

    static final String ACTION_REFRESH = "ru.busbus.app.WIDGET_REFRESH";
    static final String ACTION_CONFIGURED = "ru.busbus.app.WIDGET_CONFIGURED";

    /** Настройка виджета: общая с приложением. */
    static final String PREFS = "busbus_widget";

    private static final String PORTAL = "https://mu-kgt.ru/informing/wap/marsh/?m=";
    private static final String WEATHER =
            "https://api.open-meteo.com/v1/forecast?latitude=56.0106&longitude=92.8526"
                    + "&current=temperature_2m,weather_code&timezone=Asia/Krasnoyarsk";
    /** Таймаут запроса к порталу: дольше ждать смысла нет, лучше «нет связи». */
    private static final int TIMEOUT_MS = 8000;
    /** Погода меняется медленно: чаще, чем раз в полчаса, за ней не ходим. */
    private static final long WEATHER_TTL_MS = 30 * 60 * 1000L;

    /** Варианты плашки: в списке виджетов три размера на выбор. */
    static final int VARIANT_COMPACT = 0;
    static final int VARIANT_NORMAL = 1;
    static final int VARIANT_FULL = 2;

    /**
     * Сколько ячеек в шкале остановок.
     *
     * Девять: выбранная остановка всегда стоит в середине, выше — куда едет
     * ближайшая машина и остановки до неё, ниже — где уже ушедшая и что после
     * неё. Плашки показывают окно вокруг середины: обычная пять строк,
     * подробная — все девять. Нечётное число нужно, чтобы середина была целой.
     */
    private static final int RAIL_SLOTS = 9;

    /** Высота строки шкалы в dp — совпадает с WidgetStopRow в widget_styles.xml. */
    private static final float ROW_DP = 16f;

    /** Ширина шкалы в dp: в неё должен влезать значок автобуса целиком. */
    private static final float RAIL_DP = 17f;

    /**
     * Сколько dp занимает всё, кроме шкалы: заголовок с кнопкой, крупное время,
     * строка «где машина», подвал с погодой и поля. По этой величине считается,
     * сколько строк шкалы влезет в плашку фактического размера.
     */
    private static final float CHROME_DP = 104f;

    /**
     * Предел стороны растрового фона в пикселях.
     *
     * RemoteViews передаются в лаунчер через Binder, а там лимит около 1 МБ на
     * транзакцию. Полноразмерный ARGB-фон на виджете 4×3 в трети случаев
     * превышал его, и Android вместо плашки показывал «не удаётся загрузить
     * виджет». Поэтому карточка рисуется уменьшенной и растягивается
     * ImageView — углы скругления от этого не страдают.
     */
    private static final int MAX_CARD_PX = 256;

    /** Базовые размеры текста в sp: их умножает настройка «размер шрифта». */
    private static final float FS_TITLE = 13f;
    private static final float FS_TIME = 21f;
    private static final float FS_CLOCK = 12f;
    private static final float FS_POSITION = 11f;
    private static final float FS_STOP = 10.5f;
    private static final float FS_STOP_TIME = 10f;
    private static final float FS_FOOT = 9.5f;
    private static final float FS_BADGE = 12f;

    /** Когда виджет последний раз ходил за прогнозом: чтобы не частить. */
    private static long lastRefreshAt = 0L;

    /**
     * Идёт ли уже обновление.
     *
     * Виджет обновляют сразу несколько поводов: система, кнопка ⟳, открытие
     * приложения, смена настройки. На медленной сети каждый запрос живёт до
     * таймаута, и без этого флага задания копились очередью — плашка часами
     * висела на «обновляю…». Теперь в полёте всегда только один проход.
     */
    private static boolean refreshing = false;

    /** Какой это вид плашки — переопределяют наследники (компактный/подробный). */
    int variant() {
        return VARIANT_NORMAL;
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        try {
            refreshAll(context);
        } catch (Exception ignored) {
            // виджет — не повод показывать пользователю падение приложения
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager,
                                          int appWidgetId, Bundle newOptions) {
        // Размер плашки изменился — перерисовываем фон под новый размер.
        refreshAll(context);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        String action = intent == null ? null : intent.getAction();
        if (ACTION_REFRESH.equals(action) || ACTION_CONFIGURED.equals(action)) {
            try {
                refreshAll(context);
            } catch (Exception ignored) {
                // кнопка ⟳ не должна ронять приёмник
            }
        }
    }

    /**
     * Настройка одной плашки.
     *
     * Плашек на столе может быть несколько, и у каждой — своя остановка:
     * значения лежат под ключом с номером виджета («stop@12»), а если для этой
     * плашки ничего не сохраняли — берутся общие значения, которые пишет
     * кнопка «Добавить виджет». Так уже стоящие плашки не теряют настройку.
     */
    static final class Config {
        String stop = "";
        String query = "";
        String routeNumber = "";
        String kind = "bus";
        String direction = "A";
        String dirLabel = "";
        String title = "";
        int regnum = 0;

        boolean ready() {
            return !stop.isEmpty() && !query.isEmpty();
        }

        /** Ключ группы: плашки с одинаковой остановкой обновляются одним запросом. */
        String key() {
            return query + "|" + stop + "|" + regnum + "|" + direction;
        }

        String dirText() {
            return dirLabel.isEmpty() ? null : "к «" + dirLabel + "»";
        }

        static Config read(SharedPreferences sp, int id) {
            Config c = new Config();
            c.stop = value(sp, id, "stop", "").trim();
            c.query = value(sp, id, "query", "").trim();
            c.routeNumber = value(sp, id, "routeNumber", "");
            c.kind = value(sp, id, "kind", "bus");
            c.direction = value(sp, id, "direction", "A");
            c.dirLabel = value(sp, id, "dirLabel", "");
            c.title = value(sp, id, "title", "");
            c.regnum = sp.getInt(name(id, "regnum"), sp.getInt("regnum", 0));
            return c;
        }
    }

    /** Ключ настройки: общий или для конкретной плашки. */
    private static String name(int id, String key) {
        return id > 0 ? key + "@" + id : key;
    }

    private static String value(SharedPreferences sp, int id, String key, String fallback) {
        return sp.getString(name(id, key), sp.getString(key, fallback));
    }

    /** Сохранить настройку из приложения и сразу перерисовать виджеты. */
    static String saveConfig(Context context, String json) {
        try {
            JSONObject cfg = new JSONObject(json);
            String stop = cfg.optString("stop", "").trim();
            String query = cfg.optString("query", "").trim();
            if (stop.isEmpty() || query.isEmpty()) return "Не выбраны остановка и маршрут";
            SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            // id > 0 — настройка конкретной плашки на столе; без него — общая,
            // её подхватит плашка, которую добавят следующей.
            int id = cfg.optInt("id", 0);
            SharedPreferences.Editor e = sp.edit()
                    .putString(name(id, "stop"), stop)
                    .putInt(name(id, "regnum"), cfg.optInt("regnum", 0))
                    .putString(name(id, "query"), query)
                    .putString(name(id, "routeNumber"), cfg.optString("routeNumber", ""))
                    .putString(name(id, "kind"), cfg.optString("kind", "bus"))
                    .putString(name(id, "direction"), cfg.optString("direction", "A"))
                    .putString(name(id, "dirLabel"), cfg.optString("dirLabel", ""))
                    .putString(name(id, "title"), cfg.optString("title", ""));
            putLook(e, cfg);
            e.apply();
            return "ok";
        } catch (Exception e) {
            return "Настройка виджета: " + e.getMessage();
        }
    }

    /**
     * Только оформление: тема, прозрачность, цвета и акцент.
     *
     * Отдельно от {@link #saveConfig}, чтобы можно было менять вид, не выбирая
     * заново маршрут и остановку.
     */
    static String saveLook(Context context, String json) {
        try {
            JSONObject cfg = new JSONObject(json);
            SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            SharedPreferences.Editor e = sp.edit();
            putLook(e, cfg);
            e.apply();
            return "ok";
        } catch (Exception e) {
            return "Оформление виджета: " + e.getMessage();
        }
    }

    private static void putLook(SharedPreferences.Editor e, JSONObject cfg) {
        if (cfg.has("theme")) e.putString("theme", cfg.optString("theme", "auto"));
        if (cfg.has("alpha")) e.putInt("alpha", clamp(cfg.optInt("alpha", 100), 20, 100));
        if (cfg.has("font")) e.putInt("font", clamp(cfg.optInt("font", 100), 80, 120));
        putColor(e, "bgColor", cfg, "bg");
        putColor(e, "inkColor", cfg, "ink");
        putColor(e, "mutedColor", cfg, "muted");
        putColor(e, "lineColor", cfg, "line");
        putColor(e, "accentColor", cfg, "accent");
    }

    private static void putColor(SharedPreferences.Editor e, String key, JSONObject cfg, String field) {
        String value = cfg.optString(field, "").trim();
        if (value.matches("#[0-9a-fA-F]{6}")) e.putString(key, value);
    }

    /** Текущая настройка — приложению, чтобы показать «сейчас на виджете». */
    static String currentConfig(Context context) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String stop = sp.getString("stop", "");
        if (stop.isEmpty()) return "";
        JSONObject out = new JSONObject();
        try {
            out.put("stop", stop);
            out.put("routeNumber", sp.getString("routeNumber", ""));
            out.put("dirLabel", sp.getString("dirLabel", ""));
            out.put("direction", sp.getString("direction", "A"));
            out.put("kind", sp.getString("kind", "bus"));
            out.put("theme", sp.getString("theme", "auto"));
            out.put("alpha", sp.getInt("alpha", 100));
            out.put("font", sp.getInt("font", 100));
            out.put("bg", sp.getString("bgColor", ""));
            out.put("ink", sp.getString("inkColor", ""));
            out.put("muted", sp.getString("mutedColor", ""));
            out.put("line", sp.getString("lineColor", ""));
            out.put("accent", sp.getString("accentColor", ""));
        } catch (Exception ignored) {
            return "";
        }
        return out.toString();
    }

    /**
     * Список плашек на рабочем столе.
     *
     * Приложению нужно знать, сколько их и какая остановка уже настроена:
     * тогда каждая плашка получает свою остановку, а не показывает одну и ту же.
     */
    static String widgetsList(Context context) {
        Context app = context.getApplicationContext();
        AppWidgetManager manager = AppWidgetManager.getInstance(app);
        SharedPreferences sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String[] sizes = {"compact", "normal", "full"};
        List<Integer> ids = new ArrayList<>();
        List<Integer> variants = new ArrayList<>();
        for (int variant = VARIANT_COMPACT; variant <= VARIANT_FULL; variant++) {
            int[] found = manager.getAppWidgetIds(new ComponentName(app, providerClass(variant)));
            if (found == null) continue;
            for (int id : found) {
                ids.add(id);
                variants.add(variant);
            }
        }
        // Стабильная нумерация «плашка 1, плашка 2»: по возрастанию id.
        for (int i = 1; i < ids.size(); i++) {
            for (int j = i; j > 0 && ids.get(j) < ids.get(j - 1); j--) {
                int a = ids.get(j);
                ids.set(j, ids.get(j - 1));
                ids.set(j - 1, a);
                int b = variants.get(j);
                variants.set(j, variants.get(j - 1));
                variants.set(j - 1, b);
            }
        }
        JSONArray out = new JSONArray();
        for (int i = 0; i < ids.size(); i++) {
            Config c = Config.read(sp, ids.get(i));
            try {
                JSONObject o = new JSONObject();
                o.put("id", ids.get(i));
                o.put("size", sizes[variants.get(i)]);
                o.put("stop", c.stop);
                o.put("routeNumber", c.routeNumber);
                o.put("dirLabel", c.dirLabel);
                o.put("title", c.title);
                out.put(o);
            } catch (Exception ignored) {
                // одна битая запись не должна ломать весь список
            }
        }
        return out.toString();
    }

    /** Обновить, только если прошло больше ageMs — для открытия приложения. */
    static void refreshIfStale(Context context, long ageMs) {
        if (System.currentTimeMillis() - lastRefreshAt < ageMs) return;
        refreshAll(context);
    }

    /**
     * Перерисовать все виджеты: общий вход для кнопки, приложения и системы.
     *
     * AsyncTask в Android 11 объявлен устаревшим, но для схемы «один запрос в
     * фоне и возврат в UI» он остаётся самым коротким решением без лишних
     * зависимостей — поэтому предупреждение гасим здесь.
     */
    static void refreshAll(Context context) {
        // Страховка: если флаг почему-то остался поднятым, через минуту
        // обновление всё равно пройдёт.
        if (refreshing && System.currentTimeMillis() - lastRefreshAt < 60000L) return;
        refreshing = true;
        try {
            refreshOnce(context);
        } catch (Exception e) {
            // Сбой обновления не должен ронять приёмник: плашка останется с
            // прошлыми данными и обновится в следующий раз.
            refreshing = false;
        }
    }

    /** Один проход обновления: собирает плашки и запускает запросы. */
    @SuppressWarnings("deprecation")
    private static void refreshOnce(Context context) {
        final Context app = context.getApplicationContext();
        lastRefreshAt = System.currentTimeMillis();
        final AppWidgetManager manager = AppWidgetManager.getInstance(app);
        final SharedPreferences sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);

        // Плашек может быть несколько, и у каждой — своя остановка. Собираем их
        // в группы: на одну остановку нужен один запрос к порталу, а показать
        // результат надо всем плашкам с этой остановкой.
        final List<Job> jobs = new ArrayList<>();
        for (int variant = VARIANT_COMPACT; variant <= VARIANT_FULL; variant++) {
            int[] found = manager.getAppWidgetIds(new ComponentName(app, providerClass(variant)));
            if (found == null) continue;
            for (int id : found) {
                Config cfg = Config.read(sp, id);
                Job job = null;
                for (Job candidate : jobs) {
                    if (candidate.cfg.key().equals(cfg.key())) {
                        job = candidate;
                        break;
                    }
                }
                if (job == null) {
                    job = new Job(cfg);
                    jobs.add(job);
                }
                job.ids.add(id);
                job.variants.add(variant);
            }
        }
        if (jobs.isEmpty()) {
            refreshing = false;
            return;
        }

        boolean anyReady = false;
        for (Job job : jobs) {
            if (job.cfg.ready()) {
                anyReady = true;
                continue;
            }
            for (int i = 0; i < job.ids.size(); i++) {
                renderEmpty(app, manager, job.ids.get(i), job.variants.get(i), job.cfg);
            }
        }
        if (!anyReady) {
            refreshing = false;
            return;
        }
        for (Job job : jobs) {
            if (!job.cfg.ready()) continue;
            for (int i = 0; i < job.ids.size(); i++) {
                renderLoading(app, manager, job.ids.get(i), job.variants.get(i), job.cfg);
            }
        }

        final class Fetch extends AsyncTask<Void, Void, List<Arrival>> {
            @Override
            protected List<Arrival> doInBackground(Void... voids) {
                String weather = weatherNow(app);
                List<Arrival> out = new ArrayList<>();
                for (Job job : jobs) {
                    if (!job.cfg.ready()) {
                        out.add(null);
                        continue;
                    }
                    try {
                        Arrival arrival = fetchArrival(
                                job.cfg.query, job.cfg.stop, job.cfg.regnum, job.cfg.direction);
                        arrival.weather = weather;
                        out.add(arrival);
                    } catch (Exception e) {
                        Arrival failed = new Arrival();
                        failed.weather = weather;
                        failed.human = "—";
                        failed.where = "Нет связи с порталом";
                        out.add(failed);
                    }
                }
                return out;
            }

            @Override
            protected void onPostExecute(List<Arrival> results) {
                try {
                    for (int i = 0; i < jobs.size() && i < results.size(); i++) {
                        final Arrival data = results.get(i);
                        if (data == null) continue;
                        final Job job = jobs.get(i);
                        for (int k = 0; k < job.ids.size(); k++) {
                            safeRender(app, manager, job.ids.get(k), job.variants.get(k), data, job.cfg);
                        }
                    }
                } finally {
                    // Флаг снимаем всегда: иначе одна неудача заблокирует
                    // обновления до перезапуска.
                    refreshing = false;
                }
            }
        }
        try {
            new Fetch().execute();
        } catch (Exception e) {
            refreshing = false;
        }
    }

    /** Перерисовать плашку; сбой одной не мешает остальным. */
    private static void safeRender(Context context, AppWidgetManager manager, int id, int variant,
                                   Arrival arrival, Config cfg) {
        try {
            render(context, manager, id, variant, arrival, cfg);
        } catch (Exception ignored) {
            // лаунчер мог убрать плашку между запросом и отрисовкой
        }
    }

    /** Одна остановка и плашки, которые её показывают. */
    private static final class Job {
        final Config cfg;
        final List<Integer> ids = new ArrayList<>();
        final List<Integer> variants = new ArrayList<>();

        Job(Config cfg) {
            this.cfg = cfg;
        }
    }

    /** Класс провайдера для варианта плашки. */
    private static Class<?> providerClass(int variant) {
        if (variant == VARIANT_COMPACT) return BusbusWidgetCompactProvider.class;
        if (variant == VARIANT_FULL) return BusbusWidgetFullProvider.class;
        return BusbusWidgetProvider.class;
    }

    /** Разметка и высота плашки для варианта. */
    private static int layoutOf(int variant) {
        if (variant == VARIANT_COMPACT) return R.layout.widget_busbus_compact;
        if (variant == VARIANT_FULL) return R.layout.widget_busbus_full;
        return R.layout.widget_busbus;
    }

    /**
     * Сколько строк шкалы влезает в плашку такой высоты.
     *
     * Высота клетки на разных телефонах и лаунчерах разная: в маленькой
     * плашке пять строк не помещаются и нижние обрезались бы. Поэтому строк
     * ровно столько, сколько влезает — и всегда нечётное число, чтобы
     * выбранная остановка стояла точно в середине.
     */
    private static int rowsFor(int variant, int heightDp) {
        int max = rowsOf(variant);
        if (max == 0) return 0;
        int fit = Math.round((heightDp - CHROME_DP) / ROW_DP);
        if (fit >= max) return max;
        // Меньше трёх строк шкала теряет смысл: своя остановка + соседние.
        int odd = fit % 2 == 0 ? fit - 1 : fit;
        return Math.max(3, Math.min(max, odd));
    }

    /** Id строк шкалы целиком: лишние строки скрываем, а не оставляем пустыми. */
    private static int[] rowIds(int rows) {
        int[] all = {R.id.widget_stop1_row, R.id.widget_stop2_row, R.id.widget_stop3_row,
                R.id.widget_stop4_row, R.id.widget_stop5_row, R.id.widget_stop6_row,
                R.id.widget_stop7_row, R.id.widget_stop8_row, R.id.widget_stop9_row};
        int n = Math.max(0, Math.min(rows, all.length));
        int[] out = new int[n];
        System.arraycopy(all, 0, out, 0, n);
        return out;
    }

    /** Сколько строк остановок помещается в варианте. */
    private static int rowsOf(int variant) {
        if (variant == VARIANT_COMPACT) return 0;
        if (variant == VARIANT_FULL) return RAIL_SLOTS;
        return 5;
    }

    /** Всё, что показывает виджет: время, позиция машины и шкала остановок. */
    static final class Arrival {
        /** «через 4 минуты» — крупно. */
        String human;
        /** «в 12:44» — рядом. */
        String clock;
        /** «борт 1234 · едет к «…» · через 3 остановки». */
        String where;
        /** Погода (заполняется отдельно, кэшируется). */
        String weather;
        /** Строки шкалы: имя, время, роль (bus | mine | ""). */
        final List<Row> rows = new ArrayList<>();
    }

    static final class Row {
        final String name;
        final String time;
        final String role;

        Row(String name, String time, String role) {
            this.name = name;
            this.time = time;
            this.role = role;
        }
    }

    /**
     * Запрос к порталу: ищем строку своей остановки в нужном направлении и
     * берём прогноз прибытия (`st_arrive`) вместе с серверным временем
     * (`forecast`). Если в выбранном направлении остановки нет — смотрим другое.
     */
    private static Arrival fetchArrival(String query, String stop, int regnum, String direction) throws Exception {
        String url = PORTAL + URLEncoder.encode(query, "UTF-8") + "&action=getMarshData";
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        try {
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setRequestProperty("Accept", "application/json, */*");
            conn.setRequestProperty("User-Agent", "KrasBus/" + BuildConfig.VERSION_NAME + " (widget)");
            int code = conn.getResponseCode();
            if (code != 200) throw new Exception("HTTP " + code);
            InputStream in = conn.getInputStream();
            StringBuilder sb = new StringBuilder();
            BufferedReader reader = new BufferedReader(new InputStreamReader(in, "UTF-8"));
            String line;
            while ((line = reader.readLine()) != null) sb.append(line);
            reader.close();

            JSONObject root = new JSONObject(sb.toString());
            Integer forecast = hhmm(root.optString("forecast", ""));
            JSONObject tsLine = root.optJSONObject("ts_line");
            if (tsLine == null) {
                Arrival empty = new Arrival();
                empty.where = "Портал не отдал остановки";
                return empty;
            }

            String other = "B".equals(direction) ? "A" : "B";
            Arrival found = findArrival(tsLine, direction, stop, regnum, forecast);
            if (found == null) found = findArrival(tsLine, other, stop, regnum, forecast);
            return found == null ? new Arrival() : found;
        } finally {
            conn.disconnect();
        }
    }

    /**
     * Данные для одного направления: время прибытия, позиция машины и шкала.
     *
     * Портал ставит строку машины между строками остановок, поэтому позиция
     * считается по числу stop-строк: сколько остановок осталось до нашей.
     */
    private static Arrival findArrival(JSONObject tsLine, String dir, String stop, int regnum, Integer forecast) {
        JSONArray rows = tsLine.optJSONArray(dir);
        if (rows == null) return null;

        // Первый проход: где наша остановка и что она обещает по времени.
        int ordinal = 0;
        int targetOrdinal = -1;
        int targetRow = -1;
        String arrive = null;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null || !"stop".equals(row.optString("obj"))) continue;
            String title = clean(row.optString("st_title", ""));
            boolean ours = title.equals(stop)
                    && (regnum == 0 || !row.has("st_regnum") || row.optInt("st_regnum", 0) == regnum);
            if (ours && targetOrdinal < 0) {
                targetOrdinal = ordinal;
                targetRow = i;
                arrive = row.optString("st_arrive", "");
            }
            ordinal++;
        }
        if (targetOrdinal < 0) return null;

        // Номера остановок по строкам ответа: у stop-ряда — свой номер, у
        // ts-ряда — номер той остановки, к которой машина сейчас едет.
        int total = rows.length();
        List<String> names = new ArrayList<>();
        List<String> times = new ArrayList<>();
        int[] ord = new int[total];
        for (int i = 0; i < total; i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null || !"stop".equals(row.optString("obj"))) continue;
            ord[i] = names.size();
            names.add(clean(row.optString("st_title", "")));
            times.add(clean(row.optString("st_arrive", "")));
        }
        for (int i = total - 1, next = -1; i >= 0; i--) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) continue;
            String obj = row.optString("obj");
            if ("stop".equals(obj)) next = ord[i];
            else if ("ts".equals(obj)) ord[i] = next < 0 ? names.size() : next;
        }

        // Ближайшая машина впереди — последний ts-ряд до нашей остановки:
        // следующие ts-ряды в списке стоят дальше от неё.
        int inRow = -1;
        for (int i = 0; i < targetRow; i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row != null && "ts".equals(row.optString("obj"))) inRow = i;
        }
        // Машина, которая прошла нашу остановку последней, — первый ts-ряд после неё.
        int outRow = -1;
        for (int i = targetRow + 1; i < total; i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row != null && "ts".equals(row.optString("obj"))) {
                outRow = i;
                break;
            }
        }

        Arrival out = new Arrival();

        // Время прибытия: если портал его дал — считаем минуты, иначе прочерк.
        Integer target = hhmm(arrive);
        if (target != null) {
            out.clock = "в " + arrive;
            if (forecast != null) {
                int diff = target - forecast;
                while (diff < -12 * 60) diff += 24 * 60;
                while (diff > 12 * 60) diff -= 24 * 60;
                if (diff >= -2) {
                    int minutes = Math.max(0, diff);
                    out.human = minutes == 0 ? "на остановке"
                            : (minutes == 1 ? "через 1 минуту" : "через " + minutes + " мин");
                }
            }
        }

        int inNext = inRow >= 0 ? ord[inRow] : -1;
        int outNext = outRow >= 0 ? ord[outRow] : -1;
        int dist = inNext >= 0 ? Math.max(0, targetOrdinal - inNext) : -1;
        boolean busHere = inNext == targetOrdinal;

        if (inRow >= 0) {
            String board = rows.optJSONObject(inRow).optString("ts_numb", "").trim();
            StringBuilder sb = new StringBuilder();
            if (!board.isEmpty()) sb.append("борт ").append(board).append(" · ");
            sb.append(inNext >= 0 && inNext < names.size() && !names.get(inNext).isEmpty()
                    ? "едет к «" + names.get(inNext) + "»"
                    : "машина на линии");
            sb.append(dist == 0 ? " · на подходе" : " · через " + dist + " " + stopsWord(dist));
            out.where = sb.toString();
        } else if (outRow >= 0) {
            // Машины впереди нет — так и скажем, но покажем, что предыдущая уже ушла.
            out.where = "машин впереди не видно";
        }

        // Шкала строится вокруг выбранной остановки — она всегда в середине.
        // Сверху — остановка, к которой подъезжает ближайшая машина, снизу —
        // та, к которой уже ушла предыдущая: видно и «кто придёт», и «кто
        // только что прошёл». «Вы здесь» текстом не пишем: своя остановка
        // выделена акцентным кольцом, а машины — значком автобуса.
        int center = RAIL_SLOTS / 2;
        List<Row> rail = new ArrayList<>();
        for (int i = 0; i < RAIL_SLOTS; i++) rail.add(null);
        rail.set(center, railRow(names, times, targetOrdinal, busHere ? "bus+mine" : "mine"));

        // Вверх по маршруту: первой идёт остановка, к которой подъезжает
        // ближайшая машина (или предыдущая, если она уже на перегоне к нам),
        // дальше — просто остановки подряд.
        int up = inRow >= 0 && !busHere ? inNext : targetOrdinal - 1;
        for (int i = center - 1; i >= 0; i--, up--) {
            String role = i == center - 1 && inRow >= 0 && !busHere ? "bus" : "";
            rail.set(i, railRow(names, times, up, role));
        }
        // Вниз: первой — остановка, к которой ушла машина, прошедшая нашу.
        int down = outRow >= 0 ? outNext : targetOrdinal + 1;
        for (int i = center + 1; i < RAIL_SLOTS; i++, down++) {
            String role = i == center + 1 && outRow >= 0 ? "passed" : "";
            rail.set(i, railRow(names, times, down, role));
        }

        out.rows.addAll(rail);
        return out;
    }

    /** Строка шкалы по номеру остановки в маршруте; за пределами — пустая. */
    private static Row railRow(List<String> names, List<String> times, int ordinal, String role) {
        if (ordinal < 0 || ordinal >= names.size()) return null;
        return new Row(names.get(ordinal), times.get(ordinal), role);
    }

    /** «1 остановку», «3 остановки», «5 остановок». */
    private static String stopsWord(int n) {
        int m10 = n % 10;
        int m100 = n % 100;
        if (m10 == 1 && m100 != 11) return "остановку";
        if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "остановки";
        return "остановок";
    }

    /**
     * Погода в Красноярске: «☁️ −13°». Кэш в настройках на полчаса, чтобы
     * обновление виджета не тянуло лишний запрос каждый раз.
     */
    private static String weatherNow(Context context) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String cached = sp.getString("weatherText", "");
        long at = sp.getLong("weatherAt", 0);
        if (!cached.isEmpty() && System.currentTimeMillis() - at < WEATHER_TTL_MS) return cached;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(WEATHER).openConnection();
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("User-Agent", "KrasBus/" + BuildConfig.VERSION_NAME + " (widget)");
            if (conn.getResponseCode() != 200) return cached;
            StringBuilder sb = new StringBuilder();
            BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream(), "UTF-8"));
            String line;
            while ((line = reader.readLine()) != null) sb.append(line);
            reader.close();
            JSONObject current = new JSONObject(sb.toString()).optJSONObject("current");
            if (current == null) return cached;
            int temp = (int) Math.round(current.optDouble("temperature_2m", 0));
            int code = current.optInt("weather_code", 0);
            String text = weatherEmoji(code) + " " + (temp > 0 ? "+" + temp : String.valueOf(temp)) + "°";
            sp.edit().putString("weatherText", text).putLong("weatherAt", System.currentTimeMillis()).apply();
            return text;
        } catch (Exception e) {
            return cached;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Код погоды WMO → значок. */
    private static String weatherEmoji(int code) {
        if (code == 0) return "☀️";
        if (code <= 2) return "🌤";
        if (code == 3) return "☁️";
        if (code == 45 || code == 48) return "🌫";
        if (code >= 51 && code <= 57) return "🌦";
        if (code >= 61 && code <= 67) return "🌧";
        if (code >= 71 && code <= 77) return "🌨";
        if (code >= 80 && code <= 82) return "🌧";
        if (code >= 85 && code <= 86) return "❄️";
        if (code >= 95) return "⛈";
        return "🌡";
    }

    private static String clean(String raw) {
        return raw == null ? "" : raw.replaceAll("<[^>]*>", "").replaceAll("\\s+", " ").trim();
    }

    /** «16:23» → минуты от полуночи. */
    private static Integer hhmm(String raw) {
        if (raw == null) return null;
        String[] parts = raw.trim().split(":");
        if (parts.length < 2) return null;
        try {
            return Integer.parseInt(parts[0].trim()) * 60 + Integer.parseInt(parts[1].trim());
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static int clamp(int value, int min, int max) {
        return value < min ? min : (value > max ? max : value);
    }

    // ------------------------------------------------------------------
    // Оформление
    // ------------------------------------------------------------------

    /** Палитра виджета: цвета из темы приложения плюс прозрачность. */
    static final class Look {
        int bg = 0xFFFFF6E9;
        int ink = 0xFF241D14;
        int muted = 0xFF8A7D6A;
        int line = 0xFFE6D9C4;
        int accent = 0xFF0F9D6F;
        /** Прозрачность фона, проценты: 100 — плотная плашка, 40 — почти стекло. */
        int alpha = 100;
        /** Размер шрифта виджета, проценты: 85 — мельче, 120 — крупнее. */
        int font = 100;

        static Look read(SharedPreferences sp) {
            Look look = new Look();
            look.bg = color(sp.getString("bgColor", ""), look.bg);
            look.ink = color(sp.getString("inkColor", ""), look.ink);
            look.muted = color(sp.getString("mutedColor", ""), look.muted);
            look.line = color(sp.getString("lineColor", ""), look.line);
            look.accent = color(sp.getString("accentColor", ""), look.accent);
            look.alpha = clamp(sp.getInt("alpha", 100), 20, 100);
            look.font = clamp(sp.getInt("font", 100), 80, 120);
            return look;
        }

        int cardColor() {
            return withAlpha(bg, alpha);
        }

        int lineColor() {
            return withAlpha(line, Math.min(100, alpha + 10));
        }
    }

    private static int color(String hex, int fallback) {
        try {
            return Color.parseColor(hex);
        } catch (Exception e) {
            return fallback;
        }
    }

    private static int withAlpha(int color, int percent) {
        int a = Math.round(255f * clamp(percent, 0, 100) / 100f);
        return Color.argb(a, Color.red(color), Color.green(color), Color.blue(color));
    }

    /** Скруглённая карточка нужного цвета и размера — фон виджета. */
    private static Bitmap cardBitmap(Context ctx, int widthDp, int heightDp, Look look) {
        float density = ctx.getResources().getDisplayMetrics().density;
        float wantW = Math.max(1f, widthDp * density);
        float wantH = Math.max(1f, heightDp * density);
        // Уменьшаем картинку, чтобы RemoteViews точно влезли в Binder.
        float scale = Math.min(1f, MAX_CARD_PX / Math.max(wantW, wantH));
        int w = Math.max(2, Math.round(wantW * scale));
        int h = Math.max(2, Math.round(wantH * scale));

        Bitmap bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        float radius = 20f * density * scale;
        Path path = new Path();
        path.addRoundRect(new RectF(0, 0, w, h), radius, radius, Path.Direction.CW);

        paint.setStyle(Paint.Style.FILL);
        paint.setColor(look.cardColor());
        canvas.drawPath(path, paint);

        paint.setStyle(Paint.Style.STROKE);
        paint.setStrokeWidth(Math.max(1f, density * scale));
        paint.setColor(look.lineColor());
        canvas.drawPath(path, paint);
        // Сглаживание при растяжении: ImageView масштабирует билинейно.
        paint.setFilterBitmap(true);
        return bitmap;
    }

    /**
     * Шкала остановок: вертикальная линия, точки остановок и автобусы.
     *
     * Рисуется растром, потому что RemoteViews не умеет ни градиенты, ни
     * составные фигуры на лету. Ширина взята с запасом под значок автобуса —
     * иначе эмодзи обрезается краем картинки.
     */
    private static Bitmap railBitmap(Context ctx, List<Row> rows, Look look, int visibleRows) {
        float density = ctx.getResources().getDisplayMetrics().density;
        int cell = Math.round(ROW_DP * density);
        int w = Math.max(1, Math.round(RAIL_DP * density));
        int visible = Math.max(1, Math.min(RAIL_SLOTS, visibleRows));
        int h = cell * visible;
        Bitmap bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        float cx = w / 2f;

        Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
        line.setColor(withAlpha(look.ink, 40));
        line.setStrokeWidth(Math.max(1f, density * 1.2f));
        canvas.drawLine(cx, cell / 2f, cx, h - cell / 2f, line);

        Paint dot = new Paint(Paint.ANTI_ALIAS_FLAG);
        Paint busPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        float glyphSize = cell * 0.8f;
        busPaint.setTextSize(glyphSize);
        busPaint.setTypeface(Typeface.DEFAULT);
        boolean busDrawn = false;
        for (int i = 0; i < visible; i++) {
            float cy = cell * i + cell / 2f;
            Row row = i < rows.size() ? rows.get(i) : null;
            float radius = cell * 0.17f;
            int color = withAlpha(look.ink, 34);
            if (row != null) {
                if (row.role.contains("mine")) {
                    dot.setColor(withAlpha(look.accent, 35));
                    canvas.drawCircle(cx, cy, cell * 0.36f, dot);
                    dot.setColor(look.accent);
                    canvas.drawCircle(cx, cy, cell * 0.24f, dot);
                }
                if (row.role.contains("passed")) {
                    // Машина, которая уже прошла остановку: тот же автобус, но
                    // приглушённый — она уехала, а не подъезжает.
                    String glyph = "🚌";
                    busPaint.setAlpha(110);
                    canvas.drawText(glyph, cx - busPaint.measureText(glyph) / 2f,
                            cy + glyphSize * 0.35f, busPaint);
                    busPaint.setAlpha(255);
                    busDrawn = true;
                    continue;
                }
                if (row.role.contains("bus")) {
                    // Где машина прямо сейчас: автобус стоит на шкале у той
                    // остановки, к которой он подъезжает.
                    String glyph = "🚌";
                    canvas.drawText(glyph, cx - busPaint.measureText(glyph) / 2f,
                            cy + glyphSize * 0.35f, busPaint);
                    busDrawn = true;
                    continue;
                }
                if (row.role.contains("mine")) continue;
                color = withAlpha(look.ink, 70);
            }
            dot.setColor(color);
            canvas.drawCircle(cx, cy, radius, dot);
        }
        if (!busDrawn && !rows.isEmpty()) {
            // Машины на линии нет — оставляем точку у первой остановки.
            dot.setColor(withAlpha(look.accent, 70));
            canvas.drawCircle(cx, cell / 2f, cell * 0.2f, dot);
        }
        return bitmap;
    }

    /** Id имён остановок для плашки с указанным числом строк. */
    private static int[] nameIds(int rows) {
        int[] all = {R.id.widget_stop1_name, R.id.widget_stop2_name, R.id.widget_stop3_name,
                R.id.widget_stop4_name, R.id.widget_stop5_name, R.id.widget_stop6_name,
                R.id.widget_stop7_name, R.id.widget_stop8_name, R.id.widget_stop9_name};
        int n = Math.max(0, Math.min(rows, all.length));
        int[] out = new int[n];
        System.arraycopy(all, 0, out, 0, n);
        return out;
    }

    /** Id времени остановок для плашки с указанным числом строк. */
    private static int[] timeIds(int rows) {
        int[] all = {R.id.widget_stop1_time, R.id.widget_stop2_time, R.id.widget_stop3_time,
                R.id.widget_stop4_time, R.id.widget_stop5_time, R.id.widget_stop6_time,
                R.id.widget_stop7_time, R.id.widget_stop8_time, R.id.widget_stop9_time};
        int n = Math.max(0, Math.min(rows, all.length));
        int[] out = new int[n];
        System.arraycopy(all, 0, out, 0, n);
        return out;
    }

    /** Плашка номера маршрута: цвет по виду транспорта. */
    private static int badgeRes(String kind) {
        if ("trolley".equals(kind)) return R.drawable.widget_badge_trolley;
        if ("tram".equals(kind)) return R.drawable.widget_badge_tram;
        if ("electro".equals(kind)) return R.drawable.widget_badge_electro;
        if ("minibus".equals(kind)) return R.drawable.widget_badge_minibus;
        return R.drawable.widget_badge_bus;
    }

    /** Размер виджета в dp: по нему рисуем фон под фактическую плашку. */
    private static int[] sizeDp(Context context, AppWidgetManager manager, int id) {
        int width = 320;
        int height = 180;
        try {
            Bundle options = manager.getAppWidgetOptions(id);
            if (options != null) {
                int w = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0);
                int h = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 0);
                if (w > 0) width = w;
                if (h > 0) height = h;
            }
        } catch (Exception ignored) {
            // старые лаунчеры могут не отдать размеры — рисуем по умолчанию
        }
        return new int[]{width, height};
    }

    private static void renderEmpty(Context context, AppWidgetManager manager, int id, int variant,
                                    Config cfg) {
        Arrival arrival = new Arrival();
        arrival.human = "—";
        arrival.where = "Выберите остановку: Настройки → Виджет на рабочем столе";
        render(context, manager, id, variant, arrival, cfg);
    }

    private static void renderLoading(Context context, AppWidgetManager manager, int id, int variant,
                                      Config cfg) {
        Arrival arrival = new Arrival();
        arrival.human = "обновляю…";
        arrival.where = "смотрю, где машина…";
        render(context, manager, id, variant, arrival, cfg);
    }

    /** Собрать и отправить виджет. */
    private static void render(Context context, AppWidgetManager manager, int id, int variant,
                               Arrival arrival, Config cfg) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        Look look = Look.read(sp);
        final float fontScale = look.font / 100f;

        final String dir = cfg.dirText();
        String title = cfg.title;
        String badge = cfg.routeNumber;
        String kind = cfg.kind;
        boolean configured = cfg.ready();
        if (title.isEmpty()) title = "KrasBus";

        RemoteViews views = new RemoteViews(context.getPackageName(), layoutOf(variant));
        final int maxRows = rowsOf(variant);
        final int[] size = sizeDp(context, manager, id);
        // В компактную плашку шкала не влезает вовсе, в остальные — столько
        // строк, сколько помещается по высоте клетки на этом лаунчере.
        final int rows = rowsFor(variant, size[1]);
        final boolean hasStops = rows > 0;
        final boolean hasFooter = variant != VARIANT_COMPACT;

        views.setImageViewBitmap(R.id.widget_card_bg, cardBitmap(context, size[0], size[1], look));
        if (maxRows > 0) {
            int[] rowIds = rowIds(maxRows);
            for (int i = 0; i < rowIds.length; i++) {
                views.setViewVisibility(rowIds[i], i < rows ? View.VISIBLE : View.GONE);
            }
        }

        // Заголовок и плашка маршрута
        views.setTextViewText(R.id.widget_title, title);
        views.setTextColor(R.id.widget_title, look.ink);
        views.setViewVisibility(R.id.widget_badge, badge.isEmpty() ? View.GONE : View.VISIBLE);
        if (!badge.isEmpty()) {
            views.setTextViewText(R.id.widget_badge, badge);
            views.setInt(R.id.widget_badge, "setBackgroundResource", badgeRes(kind));
        }
        views.setTextColor(R.id.widget_refresh, look.accent);

        // Крупное время и час прибытия
        views.setTextViewText(R.id.widget_time, arrival.human == null ? "—" : arrival.human);
        views.setTextColor(R.id.widget_time, look.accent);
        views.setTextViewText(R.id.widget_clock, arrival.clock == null ? "" : arrival.clock);
        views.setTextColor(R.id.widget_clock, look.ink);

        // Где машина сейчас
        views.setTextViewText(R.id.widget_position, arrival.where == null ? "" : arrival.where);
        views.setTextColor(R.id.widget_position, look.muted);

        // Шкала остановок: в компактной плашке её нет вовсе. Из полной шкалы
        // берём окно вокруг середины — там всегда наша остановка.
        int[] nameIds = hasStops ? nameIds(rows) : new int[0];
        int[] timeIds = hasStops ? timeIds(rows) : new int[0];
        List<Row> window = new ArrayList<>();
        if (hasStops) {
            int start = Math.max(0, (arrival.rows.size() - rows) / 2);
            int end = Math.min(arrival.rows.size(), start + rows);
            window = arrival.rows.subList(start, end);
            views.setImageViewBitmap(R.id.widget_rail, railBitmap(context, window, look, rows));
        }
        for (int i = 0; i < nameIds.length; i++) {
            Row row = i < window.size() ? window.get(i) : null;
            String name = row == null ? "" : row.name;
            // «Вы здесь» текстом не пишем — своя остановка выделена точкой и
            // жирным начертанием, а машину на шкале показывает автобус.
            boolean ours = row != null && row.role.contains("mine");
            views.setTextViewText(nameIds[i], ours ? bold(name) : name);
            views.setTextColor(nameIds[i], row == null ? look.muted : (ours ? look.ink : look.muted));
            views.setTextViewText(timeIds[i], row == null || row.time.isEmpty() ? "" : row.time);
            views.setTextColor(timeIds[i], look.muted);
            size(views, nameIds[i], FS_STOP, fontScale);
            size(views, timeIds[i], FS_STOP_TIME, fontScale);
        }

        // В компактной плашке те же строки, но мельче: иначе они не влезают
        // в одну-две клетки рабочего стола.
        boolean tight = variant == VARIANT_COMPACT;
        size(views, R.id.widget_title, tight ? 12f : FS_TITLE, fontScale);
        size(views, R.id.widget_time, tight ? 17f : FS_TIME, fontScale);
        size(views, R.id.widget_clock, tight ? 11f : FS_CLOCK, fontScale);
        size(views, R.id.widget_position, tight ? 9.5f : FS_POSITION, fontScale);
        size(views, R.id.widget_badge, tight ? 11f : FS_BADGE, fontScale);

        // Погода и направление — только там, где есть подвал.
        if (hasFooter) {
            views.setTextViewText(R.id.widget_weather, arrival.weather == null ? "" : arrival.weather);
            views.setTextColor(R.id.widget_weather, look.muted);
            views.setTextViewText(R.id.widget_dir, dir == null ? "" : dir);
            views.setTextColor(R.id.widget_dir, look.muted);
            size(views, R.id.widget_weather, FS_FOOT, fontScale);
            size(views, R.id.widget_dir, FS_FOOT, fontScale);
        }

        Intent open = new Intent(context, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        // Ненастроенный виджет ведёт прямо на экран настройки: иначе человек
        // видит подсказку «Настройки → Виджет» и ищет её по всему приложению.
        if (!configured) open.putExtra("busbus_screen", "widget");
        PendingIntent openPi = PendingIntent.getActivity(
                context, 1, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_root, openPi);

        Intent refresh = new Intent(context, BusbusWidgetProvider.class);
        refresh.setAction(ACTION_REFRESH);
        PendingIntent refreshPi = PendingIntent.getBroadcast(
                context, 2, refresh, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_refresh, refreshPi);

        manager.updateAppWidget(id, views);
    }

    /**
     * Размер текста с учётом настройки: базовый sp × процент / 100.
     *
     * Размеры задаются из кода, а не из XML, чтобы ползунок «размер шрифта»
     * работал и для виджета — иначе крупный текст в маленькой плашке обрезался.
     */
    private static void size(RemoteViews views, int id, float baseSp, float scale) {
        views.setTextViewTextSize(id, TypedValue.COMPLEX_UNIT_SP, baseSp * scale);
    }

    /** Жирный текст: RemoteViews пропускает StyleSpan, типографику из XML — нет. */
    private static CharSequence bold(String text) {
        if (text == null || text.isEmpty()) return "";
        SpannableString out = new SpannableString(text);
        out.setSpan(new StyleSpan(Typeface.BOLD), 0, text.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return out;
    }
}

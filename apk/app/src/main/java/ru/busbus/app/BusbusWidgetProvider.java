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
    private static final int TIMEOUT_MS = 15000;
    /** Погода меняется медленно: чаще, чем раз в полчаса, за ней не ходим. */
    private static final long WEATHER_TTL_MS = 30 * 60 * 1000L;

    /** Варианты плашки: в списке виджетов три размера на выбор. */
    static final int VARIANT_COMPACT = 0;
    static final int VARIANT_NORMAL = 1;
    static final int VARIANT_FULL = 2;

    /** Сколько строк шкалы остановок максимум (совпадает с подробным layout). */
    private static final int ROWS = 4;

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

    /** Какой это вид плашки — переопределяют наследники (компактный/подробный). */
    int variant() {
        return VARIANT_NORMAL;
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        for (int id : ids) renderLoading(context, manager, id, variant());
        refreshAll(context);
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager,
                                          int appWidgetId, Bundle newOptions) {
        // Размер плашки изменился — перерисовываем фон под новый размер.
        renderLoading(context, manager, appWidgetId, variant());
        refreshAll(context);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        String action = intent == null ? null : intent.getAction();
        if (ACTION_REFRESH.equals(action) || ACTION_CONFIGURED.equals(action)) {
            refreshAll(context);
        }
    }

    /** Сохранить настройку из приложения и сразу перерисовать виджеты. */
    static String saveConfig(Context context, String json) {
        try {
            JSONObject cfg = new JSONObject(json);
            String stop = cfg.optString("stop", "").trim();
            String query = cfg.optString("query", "").trim();
            if (stop.isEmpty() || query.isEmpty()) return "Не выбраны остановка и маршрут";
            SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            SharedPreferences.Editor e = sp.edit()
                    .putString("stop", stop)
                    .putInt("regnum", cfg.optInt("regnum", 0))
                    .putString("query", query)
                    .putString("routeNumber", cfg.optString("routeNumber", ""))
                    .putString("kind", cfg.optString("kind", "bus"))
                    .putString("direction", cfg.optString("direction", "A"))
                    .putString("dirLabel", cfg.optString("dirLabel", ""))
                    .putString("title", cfg.optString("title", ""));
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
    @SuppressWarnings("deprecation")
    static void refreshAll(Context context) {
        final Context app = context.getApplicationContext();
        lastRefreshAt = System.currentTimeMillis();
        final AppWidgetManager manager = AppWidgetManager.getInstance(app);
        // Виджетов может быть три вида (компактный, обычный, подробный) —
        // обновляем все и каждому запоминаем его вариант.
        final List<int[]> idsByVariant = new ArrayList<>();
        int total = 0;
        for (int variant = VARIANT_COMPACT; variant <= VARIANT_FULL; variant++) {
            int[] found = manager.getAppWidgetIds(new ComponentName(app, providerClass(variant)));
            int[] ids = found == null ? new int[0] : found;
            idsByVariant.add(ids);
            total += ids.length;
        }
        if (total == 0) return;

        SharedPreferences sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        final String stop = sp.getString("stop", "").trim();
        final String query = sp.getString("query", "").trim();
        if (stop.isEmpty() || query.isEmpty()) {
            forEach(idsByVariant, (variant, id) -> renderEmpty(app, manager, id, variant));
            return;
        }
        final int regnum = sp.getInt("regnum", 0);
        final String direction = sp.getString("direction", "A");
        final String dirLabel = sp.getString("dirLabel", "");
        forEach(idsByVariant, (variant, id) -> renderLoading(app, manager, id, variant));

        final class Fetch extends AsyncTask<Void, Void, Arrival> {
            @Override
            protected Arrival doInBackground(Void... voids) {
                String weather = weatherNow(app);
                try {
                    Arrival arrival = fetchArrival(query, stop, regnum, direction);
                    arrival.weather = weather;
                    return arrival;
                } catch (Exception e) {
                    Arrival failed = new Arrival();
                    failed.weather = weather;
                    failed.human = "—";
                    failed.where = "Нет связи с порталом";
                    return failed;
                }
            }

            @Override
            protected void onPostExecute(Arrival result) {
                final String dirText = dirLabel.isEmpty() ? null : "к «" + dirLabel + "»";
                final Arrival data = result;
                forEach(idsByVariant, (variant, id) -> render(app, manager, id, variant, data, dirText));
            }
        }
        new Fetch().execute();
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

    /** Сколько строк остановок помещается в варианте. */
    private static int rowsOf(int variant) {
        if (variant == VARIANT_COMPACT) return 0;
        if (variant == VARIANT_FULL) return ROWS;
        return 2;
    }

    private interface IdVisitor {
        void visit(int variant, int id);
    }

    /** Пройти по всем виджетам всех вариантов. */
    private static void forEach(List<int[]> idsByVariant, IdVisitor visitor) {
        for (int variant = 0; variant < idsByVariant.size(); variant++) {
            for (int id : idsByVariant.get(variant)) visitor.visit(variant, id);
        }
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

        // Второй проход: ближайшая машина перед нашей остановкой.
        int bestDist = Integer.MAX_VALUE;
        int bestRow = -1;
        int bestOrdinal = -1;
        String bestBoard = null;
        ordinal = 0;
        for (int i = 0; i < targetRow; i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) continue;
            String obj = row.optString("obj");
            if ("stop".equals(obj)) {
                ordinal++;
            } else if ("ts".equals(obj)) {
                // ordinal — номер остановки, к которой машина едет
                int dist = targetOrdinal - ordinal;
                if (dist >= 0 && dist < bestDist) {
                    bestDist = dist;
                    bestRow = i;
                    bestOrdinal = ordinal;
                    bestBoard = row.optString("ts_numb", "").trim();
                }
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

        if (bestRow >= 0) {
            String next = nextStopName(rows, bestRow);
            StringBuilder sb = new StringBuilder();
            if (bestBoard != null && !bestBoard.isEmpty()) sb.append("борт ").append(bestBoard).append(" · ");
            sb.append(next == null || next.isEmpty() ? "машина на линии" : "едет к «" + next + "»");
            if (bestDist == 0) {
                sb.append(" · на подходе");
            } else {
                sb.append(" · через ").append(bestDist).append(" ").append(stopsWord(bestDist));
            }
            out.where = sb.toString();
        }

        // Шкала: три остановки впереди машины (первая — та, к которой она едет).
        // «Вы здесь» текстом не пишем: своя остановка выделяется точкой, а место
        // машины на шкале показывает значок автобуса.
        int from = bestOrdinal >= 0 ? bestOrdinal : targetOrdinal;
        List<Row> window = new ArrayList<>();
        ordinal = 0;
        for (int i = 0; i < rows.length() && window.size() < ROWS; i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null || !"stop".equals(row.optString("obj"))) continue;
            if (ordinal >= from) {
                String name = clean(row.optString("st_title", ""));
                String time = clean(row.optString("st_arrive", ""));
                // Строка может быть сразу и «где машина», и «ваша остановка»:
                // тогда на шкале и автобус, и акцентное кольцо вокруг точки.
                boolean isBus = ordinal == from && bestOrdinal >= 0;
                boolean isMine = ordinal == targetOrdinal;
                String role = isBus && isMine ? "bus+mine" : isBus ? "bus" : isMine ? "mine" : "";
                window.add(new Row(name, time, role));
            }
            ordinal++;
        }
        out.rows.addAll(window);
        return out;
    }

    /** «1 остановку», «3 остановки», «5 остановок». */
    private static String stopsWord(int n) {
        int m10 = n % 10;
        int m100 = n % 100;
        if (m10 == 1 && m100 != 11) return "остановку";
        if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "остановки";
        return "остановок";
    }

    /** Следующая остановка после строки i — по ней узнаём направление. */
    private static String nextStopName(JSONArray rows, int index) {
        for (int j = index + 1; j < rows.length(); j++) {
            JSONObject next = rows.optJSONObject(j);
            if (next == null) continue;
            if ("stop".equals(next.optString("obj"))) {
                String name = clean(next.optString("st_title", ""));
                return name.isEmpty() ? null : name;
            }
        }
        return null;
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

    /** Шкала остановок: вертикальная линия и точки, у машины — акцентная. */
    private static Bitmap railBitmap(Context ctx, List<Row> rows, Look look, int visibleRows) {
        float density = ctx.getResources().getDisplayMetrics().density;
        int cell = Math.round(16f * density);
        int w = Math.max(1, Math.round(11f * density));
        int visible = Math.max(1, Math.min(ROWS, visibleRows));
        int h = cell * visible;
        Bitmap bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        float cx = w / 2f;

        Paint line = new Paint(Paint.ANTI_ALIAS_FLAG);
        line.setColor(withAlpha(look.ink, 18));
        line.setStrokeWidth(Math.max(1f, density));
        canvas.drawLine(cx, cell / 2f, cx, h - cell / 2f, line);

        Paint dot = new Paint(Paint.ANTI_ALIAS_FLAG);
        Paint busPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        busPaint.setTextSize(cell * 0.95f);
        busPaint.setTypeface(Typeface.DEFAULT);
        boolean busDrawn = false;
        for (int i = 0; i < visible; i++) {
            float cy = cell * i + cell / 2f;
            Row row = i < rows.size() ? rows.get(i) : null;
            float radius = cell * 0.16f;
            int color = withAlpha(look.ink, 30);
            if (row != null) {
                if (row.role.contains("mine")) {
                    dot.setColor(withAlpha(look.accent, 35));
                    canvas.drawCircle(cx, cy, cell * 0.36f, dot);
                    dot.setColor(look.accent);
                    canvas.drawCircle(cx, cy, cell * 0.24f, dot);
                }
                if (row.role.contains("bus")) {
                    // Где машина прямо сейчас: автобус стоит на шкале выше
                    // остановки, к которой едет.
                    String glyph = "🚌";
                    canvas.drawText(glyph, cx - busPaint.measureText(glyph) / 2f, cy + cell * 0.32f, busPaint);
                    busDrawn = true;
                    continue;
                }
                if (row.role.contains("mine")) continue;
                color = withAlpha(look.ink, 55);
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
        if (rows == 2) return new int[]{R.id.widget_stop1_name, R.id.widget_stop2_name};
        return new int[]{R.id.widget_stop1_name, R.id.widget_stop2_name, R.id.widget_stop3_name, R.id.widget_stop4_name};
    }

    /** Id времени остановок для плашки с указанным числом строк. */
    private static int[] timeIds(int rows) {
        if (rows == 2) return new int[]{R.id.widget_stop1_time, R.id.widget_stop2_time};
        return new int[]{R.id.widget_stop1_time, R.id.widget_stop2_time, R.id.widget_stop3_time, R.id.widget_stop4_time};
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

    private static void renderEmpty(Context context, AppWidgetManager manager, int id, int variant) {
        Arrival arrival = new Arrival();
        arrival.human = "—";
        arrival.where = "Выберите остановку: Настройки → Виджет на рабочем столе";
        render(context, manager, id, variant, arrival, null);
    }

    private static void renderLoading(Context context, AppWidgetManager manager, int id, int variant) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String dir = sp.getString("dirLabel", "");
        Arrival arrival = new Arrival();
        arrival.human = "обновляю…";
        arrival.where = "смотрю, где машина…";
        render(context, manager, id, variant, arrival, dir.isEmpty() ? null : "к «" + dir + "»");
    }

    /** Собрать и отправить виджет. */
    private static void render(Context context, AppWidgetManager manager, int id, int variant,
                               Arrival arrival, String dir) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        Look look = Look.read(sp);
        final float fontScale = look.font / 100f;

        String title = sp.getString("title", "");
        String badge = sp.getString("routeNumber", "");
        String kind = sp.getString("kind", "bus");
        boolean configured = !sp.getString("stop", "").isEmpty() && !sp.getString("query", "").isEmpty();
        if (title.isEmpty()) title = "KrasBus";

        RemoteViews views = new RemoteViews(context.getPackageName(), layoutOf(variant));
        final int rows = rowsOf(variant);
        final boolean hasStops = rows > 0;
        final boolean hasFooter = variant != VARIANT_COMPACT;

        int[] size = sizeDp(context, manager, id);
        views.setImageViewBitmap(R.id.widget_card_bg, cardBitmap(context, size[0], size[1], look));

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

        // Шкала остановок: в компактной плашке её нет вовсе.
        int[] nameIds = hasStops ? nameIds(rows) : new int[0];
        int[] timeIds = hasStops ? timeIds(rows) : new int[0];
        if (hasStops) {
            views.setImageViewBitmap(R.id.widget_rail, railBitmap(context, arrival.rows, look, rows));
        }
        for (int i = 0; i < nameIds.length; i++) {
            Row row = i < arrival.rows.size() ? arrival.rows.get(i) : null;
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

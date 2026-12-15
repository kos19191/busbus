package ru.busbus.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.AsyncTask;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.Calendar;

/**
 * Виджет «когда подойдёт автобус».
 *
 * Настройку (маршрут, направление, остановка) задаёт приложение: экран
 * «Настройки → Виджет на рабочем столе» сначала предлагает маршрут, потом
 * направление относительно конечных, потом остановку — и присылает готовые
 * поля в {@link #saveConfig}.
 *
 * Почему отдельный запрос, а не данные из WebView: виджет живёт на рабочем
 * столе и обновляется системой, когда приложение закрыто. Портал отдаёт ответ
 * одним JSON-запросом на маршрут (`action=getMarshData`), этого достаточно:
 * в ответе есть и прогноз времени на остановке, и серверное время. Погода —
 * отдельный запрос к Open-Meteo, кэшируется на полчаса.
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

    /** Когда виджет последний раз ходил за прогнозом: чтобы не частить. */
    private static long lastRefreshAt = 0L;

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        for (int id : ids) renderLoading(context, manager, id);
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
            sp.edit()
                    .putString("stop", stop)
                    .putInt("regnum", cfg.optInt("regnum", 0))
                    .putString("query", query)
                    .putString("routeNumber", cfg.optString("routeNumber", ""))
                    .putString("kind", cfg.optString("kind", "bus"))
                    .putString("direction", cfg.optString("direction", "A"))
                    .putString("dirLabel", cfg.optString("dirLabel", ""))
                    .putString("title", cfg.optString("title", ""))
                    .apply();
            return "ok";
        } catch (Exception e) {
            return "Настройка виджета: " + e.getMessage();
        }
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
        final int[] ids = manager.getAppWidgetIds(new ComponentName(app, BusbusWidgetProvider.class));
        if (ids == null || ids.length == 0) return;

        SharedPreferences sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        final String stop = sp.getString("stop", "").trim();
        final String query = sp.getString("query", "").trim();
        if (stop.isEmpty() || query.isEmpty()) {
            for (int id : ids) {
                render(app, manager, id, "Настройте виджет", "Настройки → Виджет на рабочем столе", null);
            }
            return;
        }
        final int regnum = sp.getInt("regnum", 0);
        final String direction = sp.getString("direction", "A");
        final String dirLabel = sp.getString("dirLabel", "");
        for (int id : ids) renderLoading(app, manager, id);

        final class Fetch extends AsyncTask<Void, Void, String[]> {
            @Override
            protected String[] doInBackground(Void... voids) {
                String weather = weatherNow(app);
                try {
                    String[] arrival = fetchArrival(query, stop, regnum, direction);
                    return new String[]{arrival[0], arrival[1], weather, arrival[2]};
                } catch (Exception e) {
                    return new String[]{null, null, weather, "Нет связи с порталом"};
                }
            }

            @Override
            protected void onPostExecute(String[] result) {
                String time = result[0];
                String error = result[3];
                String weather = result[2];
                String sub = result[1];
                if (sub == null) sub = dirLabel.isEmpty() ? stop : "к «" + dirLabel + "»";
                if (error != null) {
                    // Ошибку пишем мелким шрифтом внизу: крупная строка не
                    // должна превращаться в сообщение об ошибке вместо прогноза.
                    if (time == null) time = "—";
                    sub = sub + " · " + error;
                } else if (time == null) {
                    time = "нет прогноза";
                }
                for (int id : ids) render(app, manager, id, time, sub, weather);
            }
        }
        new Fetch().execute();
    }

    /**
     * Запрос к порталу: ищем строку своей остановки в нужном направлении и
     * берём прогноз прибытия (`st_arrive`) вместе с серверным временем
     * (`forecast`). Если в выбранном направлении остановки нет — смотрим другое.
     *
     * Возвращает {через сколько, «к «…» · в 14:32», ошибка}.
     */
    private static String[] fetchArrival(String query, String stop, int regnum, String direction) throws Exception {
        String url = PORTAL + URLEncoder.encode(query, "UTF-8") + "&action=getMarshData";
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        try {
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(TIMEOUT_MS);
            conn.setReadTimeout(TIMEOUT_MS);
            conn.setRequestProperty("Accept", "application/json, */*");
            conn.setRequestProperty("User-Agent", "BusBus/" + BuildConfig.VERSION_NAME + " (widget)");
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
            if (tsLine == null) return new String[]{null, null, "Портал не отдал остановки"};

            String other = "B".equals(direction) ? "A" : "B";
            String[] found = findArrival(tsLine, direction, stop, regnum, forecast);
            if (found == null) found = findArrival(tsLine, other, stop, regnum, forecast);
            if (found == null) return new String[]{null, null, null};
            return new String[]{found[0], found[1], null};
        } finally {
            conn.disconnect();
        }
    }

    /** {«через N мин», «к «…» · в 14:32»} для одного направления или null. */
    private static String[] findArrival(JSONObject tsLine, String dir, String stop, int regnum, Integer forecast) {
        JSONArray rows = tsLine.optJSONArray(dir);
        if (rows == null) return null;
        String best = null;
        String bestClock = null;
        String bestNext = null;
        int bestDiff = Integer.MAX_VALUE;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null || !"stop".equals(row.optString("obj"))) continue;
            String title = clean(row.optString("st_title", ""));
            if (!title.equals(stop)) continue;
            if (regnum != 0 && row.has("st_regnum") && row.optInt("st_regnum", 0) != regnum) continue;
            String arrive = row.optString("st_arrive", "");
            Integer target = hhmm(arrive);
            if (target == null) continue;
            int diff = 0;
            if (forecast != null) {
                diff = target - forecast;
                while (diff < -12 * 60) diff += 24 * 60;
                while (diff > 12 * 60) diff -= 24 * 60;
                if (diff < -2) continue; // уже прошёл
            }
            if (diff < bestDiff) {
                bestDiff = diff;
                best = arrive;
                bestClock = arrive;
                bestNext = nextStopName(rows, i);
            }
        }
        if (best == null) return null;
        int minutes = Math.max(0, bestDiff);
        String human = minutes == 0 ? "на остановке" : (minutes == 1 ? "через 1 мин" : "через " + minutes + " мин");
        String sub = bestNext == null || bestNext.isEmpty() ? "в " + bestClock : "к «" + bestNext + "» · в " + bestClock;
        return new String[]{human, sub};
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
            conn.setRequestProperty("User-Agent", "BusBus/" + BuildConfig.VERSION_NAME + " (widget)");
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

    private static String nowHhmm() {
        Calendar c = Calendar.getInstance();
        return String.format("%02d:%02d", c.get(Calendar.HOUR_OF_DAY), c.get(Calendar.MINUTE));
    }

    private static void renderLoading(Context context, AppWidgetManager manager, int id) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String title = sp.getString("title", "");
        String dir = sp.getString("dirLabel", "");
        render(context, manager, id, "обновляю…", dir.isEmpty() ? null : "к «" + dir + "»", null);
    }

    /** Собрать и отправить виджет. */
    private static void render(Context context, AppWidgetManager manager, int id,
                               String time, String sub, String weather) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String title = sp.getString("title", "");
        if (title.isEmpty()) title = "BusBus · выберите остановку";

        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_busbus);
        views.setTextViewText(R.id.widget_title, title);
        views.setTextViewText(R.id.widget_time, time == null ? "—" : time);
        views.setTextViewText(R.id.widget_dir, sub == null ? "" : sub);
        views.setTextViewText(R.id.widget_weather, weather == null ? "" : weather);

        Intent open = new Intent(context, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        // Ненастроенный виджет ведёт прямо на экран настройки: иначе человек
        // видит подсказку «Настройки → Виджет» и ищет её по всему приложению.
        if (sp.getString("stop", "").isEmpty() || sp.getString("query", "").isEmpty()) {
            open.putExtra("busbus_screen", "widget");
        }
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
}

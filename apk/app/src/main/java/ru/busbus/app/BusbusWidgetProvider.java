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
 * Настройку (остановка, направление, маршрут) задаёт приложение: экран
 * «Настройки → Виджет на рабочем столе» присылает готовые поля в
 * {@link #saveConfig}. Виджет только читает их и опрашивает портал.
 *
 * Почему отдельный запрос, а не данные из WebView: виджет живёт на рабочем
 * столе и обновляется системой, когда приложение закрыто. Портал отдаёт ответ
 * одним JSON-запросом на маршрут (`action=getMarshData`), этого достаточно:
 * в ответе есть и прогноз времени на остановке, и серверное время.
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
    private static final int TIMEOUT_MS = 15000;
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
            out.put("kind", sp.getString("kind", "bus"));
        } catch (Exception ignored) {
            return "";
        }
        return out.toString();
    }

    /**
     * Перерисовать все виджеты: общий вход для кнопки, приложения и системы.
     *
     * AsyncTask в Android 11 объявлен устаревшим, но для схемы «один запрос в
     * фоне и возврат в UI» он остаётся самым коротким решением без лишних
     * зависимостей — поэтому предупреждение гасим здесь.
     */
    /** Обновить, только если прошло больше ageMs — для открытия приложения. */
    static void refreshIfStale(Context context, long ageMs) {
        if (System.currentTimeMillis() - lastRefreshAt < ageMs) return;
        refreshAll(context);
    }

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
            for (int id : ids) render(app, manager, id, "Настройте виджет", "Настройки → Виджет на рабочем столе", null);
            return;
        }
        final int regnum = sp.getInt("regnum", 0);
        final String dirLabel = sp.getString("dirLabel", "");
        for (int id : ids) renderLoading(app, manager, id);

        final class Fetch extends AsyncTask<Void, Void, String[]> {
            @Override
            protected String[] doInBackground(Void... voids) {
                try {
                    return fetchArrival(query, stop, regnum, dirLabel);
                } catch (Exception e) {
                    return new String[]{null, null, "Нет связи с порталом"};
                }
            }

            @Override
            protected void onPostExecute(String[] result) {
                String time = result[0];
                String error = result[2];
                String sub = dirLabel.isEmpty() ? stop : "к «" + dirLabel + "»";
                String note;
                if (error != null) {
                    // Ошибку пишем мелким шрифтом внизу: крупная строка не
                    // должна превращаться в сообщение об ошибке вместо прогноза.
                    if (time == null) time = "—";
                    note = error;
                } else if (time == null) {
                    time = "нет прогноза";
                    note = "обновлено " + nowHhmm();
                } else {
                    note = result[1];
                }
                for (int id : ids) {
                    render(app, manager, id, time, sub, note);
                }
            }
        }
        new Fetch().execute();
    }

    /**
     * Запрос к порталу: ищем строку остановки в нужном направлении и берём
     * прогноз прибытия (`st_arrive`) вместе с серверным временем (`forecast`).
     * Возвращает {через сколько, подпись, ошибка}.
     */
    private static String[] fetchArrival(String query, String stop, int regnum, String dirLabel) throws Exception {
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

            String best = null;
            String bestClock = null;
            int bestDiff = Integer.MAX_VALUE;
            for (String dir : new String[]{"A", "B"}) {
                JSONArray rows = tsLine.optJSONArray(dir);
                if (rows == null) continue;
                for (int i = 0; i < rows.length(); i++) {
                    JSONObject row = rows.optJSONObject(i);
                    if (row == null || !"stop".equals(row.optString("obj"))) continue;
                    String title = clean(row.optString("st_title", ""));
                    if (!title.equals(stop)) continue;
                    if (regnum != 0 && row.has("st_regnum") && row.optInt("st_regnum", 0) != regnum) continue;
                    String next = nextStopName(rows, i);
                    if (!dirLabel.isEmpty() && next != null && !next.equals(dirLabel) && !matchesSide(rows, i, regnum)) {
                        continue;
                    }
                    String arrive = row.optString("st_arrive", "");
                    Integer target = hhmm(arrive);
                    if (target == null) continue;
                    int diff = forecast == null ? 0 : target - forecast;
                    if (forecast != null) {
                        while (diff < -12 * 60) diff += 24 * 60;
                        while (diff > 12 * 60) diff -= 24 * 60;
                        if (diff < -2) continue; // уже прошёл
                    }
                    if (diff < bestDiff) {
                        bestDiff = diff;
                        best = arrive;
                        bestClock = arrive;
                    }
                }
            }
            if (best == null) return new String[]{null, null, null};
            int minutes = Math.max(0, bestDiff);
            String human = minutes == 0 ? "на остановке" : (minutes == 1 ? "через 1 мин" : "через " + minutes + " мин");
            return new String[]{human, "в " + bestClock + " · обновлено " + nowHhmm(), null};
        } finally {
            conn.disconnect();
        }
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

    /** Есть ли у строки остановки номер стороны, совпадающий с настройкой. */
    private static boolean matchesSide(JSONArray rows, int index, int regnum) {
        if (regnum == 0) return false;
        JSONObject row = rows.optJSONObject(index);
        return row != null && row.optInt("st_regnum", 0) == regnum;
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
        render(context, manager, id, "обновляю…", title.isEmpty() ? "BusBus" : title, null);
    }

    /** Собрать и отправить виджет. */
    private static void render(Context context, AppWidgetManager manager, int id, String time, String sub, String note) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String title = sp.getString("title", "");
        if (title.isEmpty()) title = "BusBus · выберите остановку";

        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_busbus);
        views.setTextViewText(R.id.widget_time, time);
        views.setTextViewText(R.id.widget_title, title);
        views.setTextViewText(R.id.widget_sub, sub == null ? "" : sub);
        views.setTextViewText(R.id.widget_note, note == null ? "" : note);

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

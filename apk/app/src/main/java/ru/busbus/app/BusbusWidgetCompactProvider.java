package ru.busbus.app;

/**
 * Компактная плашка: тот же код, другая разметка и минимальная высота.
 *
 * В списке виджетов Android видно три размера KrasBus: компактный (одна-две
 * клетки: маршрут, время и где машина), обычный (две остановки и погода) и
 * подробный (шкала из четырёх остановок).
 */
public class BusbusWidgetCompactProvider extends BusbusWidgetProvider {

    @Override
    int variant() {
        return VARIANT_COMPACT;
    }
}

package ru.busbus.app;

/**
 * Подробная плашка: шкала из четырёх остановок, погода и направление.
 *
 * Отдельный провайдер нужен только ради своей минимальной высоты и разметки —
 * вся логика (запрос к порталу, цвета, прозрачность) общая с обычным виджетом.
 */
public class BusbusWidgetFullProvider extends BusbusWidgetProvider {

    @Override
    int variant() {
        return VARIANT_FULL;
    }
}

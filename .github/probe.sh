#!/usr/bin/env bash
# Диагностика портала: электробусы, координаты остановок, доступность OSM для GPS.
set -u
BASE="https://mu-kgt.ru/informing/wap/marsh/"
UA="BusBus/1.3.8 (probe)"
say() { echo; echo "########## $* ##########"; }

say "1. ГЛАВНАЯ WAP-СТРАНИЦА"
curl -sS -m 60 -A "$UA" "$BASE" -o page.html || true
wc -c page.html || true
echo "--- упоминания электробуса:"
grep -oiE '.{60}(электробус|электр|>э[0-9]|[0-9]э).{60}' page.html | head -20 || true
echo "--- списки маршрутов (ссылки m=):"
grep -oE 'm=[A-Za-z0-9%-]+' page.html | sort -u | head -40 || true
echo "--- найденные json/js:"
grep -oE '"[^"]+\.(json|js)[^"]*"' page.html | sort -u | head -20 || true

say "2. КАНДИДАТЫ ЭЛЕКТРОБУСА"
for q in 1э э1 2э э2 3э э3 4э э4 5э э5 6э э6 7э э7 8э э8 9э э9 10э э10; do
  enc=$(printf %s "$q" | od -An -tx1 | tr -d ' \n' | sed 's/../%&/g')
  code=$(curl -sS -m 30 -A "$UA" -o "q_$q.json" -w '%{http_code}' "$BASE?m=$enc&action=getMarshData" || echo ERR)
  size=$(wc -c < "q_$q.json" 2>/dev/null || echo 0)
  stops=$(grep -o '"obj":"stop"' "q_$q.json" 2>/dev/null | wc -l)
  title=$(grep -oE '"marsh_title":"[^"]*"' "q_$q.json" 2>/dev/null | head -1)
  echo "$q: http=$code bytes=$size стоп-строк=$stops $title"
done

say "3. КООРДИНАТЫ В ОТВЕТЕ ПОРТАЛА (маршрут 21)"
curl -sS -m 60 -A "$UA" "$BASE?m=21&action=getMarshData" -o r21.json || true
echo "есть ли lat/lon:"
grep -oiE '"(lat|lon|lng|latitude|longitude|x|y)":[0-9.]+' r21.json | sort -u | head -10 || true
echo "ключи верхнего уровня:"
grep -oE '"[a-z_]+":' r21.json | sort -u | head -40 || true

say "4. OSM (Overpass): остановки Красноярска с координатами"
QUERY='[out:json][timeout:60];area["name:ru"="Красноярск"]["admin_level"="4"]->.a;(node["highway"="bus_stop"](area.a);node["public_transport"="platform"](area.a););out tags center 5;'
curl -sS -m 90 -A "$UA" --data-urlencode "data=$QUERY" "https://overpass-api.de/api/interpreter" -o osm.json || true
wc -c osm.json || true
head -c 800 osm.json || true

say "5. NOMINATIM: геокодирование остановки по названию"
curl -sS -m 30 -A "$UA" "https://nominatim.openstreetmap.org/search?q=%D0%94%D0%B2%D0%BE%D1%80%D0%B5%D1%86%20%D1%82%D1%80%D1%83%D0%B4%D0%B0%2C%20%D0%9A%D1%80%D0%B0%D1%81%D0%BD%D0%BE%D1%8F%D1%80%D1%81%D0%BA&format=json&limit=3" -o nominatim.json || true
wc -c nominatim.json || true
head -c 600 nominatim.json || true

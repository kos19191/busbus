#!/usr/bin/env bash
# Вторая проба: список маршрутов портала (электробус) и остановки OSM по bbox.
set -u
BASE="https://mu-kgt.ru/informing/wap/marsh/"
UA="BusBus/1.4.0 (probe)"
say() { echo; echo "########## $* ##########"; }

say "1. JS ПОРТАЛА: как грузится список маршрутов"
curl -sS -m 60 -A "$UA" "https://mu-kgt.ru/informing/wap/marsh/js/marsh.min.js?1797305445" -o marsh.js || true
wc -c marsh.js || true
echo "--- action=:"
grep -oE 'action=[A-Za-z_]+' marsh.js | sort -u | head -20 || true
echo "--- url-подобные строки:"
grep -oE '"[^"]*(ajax|list|route|marsh)[^"]*"' marsh.js | sort -u | head -30 || true
echo "--- типы транспорта:"
grep -oiE '.{40}(elbus|electro|ts_type).{60}' marsh.js | head -10 || true

say "2. СТРАНИЦА С КНОПКОЙ ЭЛЕКТРОБУСА"
curl -sS -m 60 -A "$UA" "$BASE" -o page.html || true
echo "--- окружение кнопки:"
grep -oiE '.{200}elbus.{300}' page.html | head -3 || true
echo "--- data-атрибуты:"
grep -oE 'data-[a-z-]+="[^"]*"' page.html | sort -u | head -30 || true

say "3. ВОЗМОЖНЫЕ ЭНДПОИНТЫ СПИСКА"
for a in getRoutes getRouteList getMarshList getList listroute getTypeList getMarsh; do
  code=$(curl -sS -m 25 -A "$UA" -o "e_$a.json" -w '%{http_code}' "$BASE?action=$a" || echo ERR)
  echo "$a: http=$code bytes=$(wc -c < "e_$a.json" 2>/dev/null || echo 0) $(head -c 120 "e_$a.json" 2>/dev/null)"
done

say "4. OSM OVERPASS по bbox Красноярска"
Q='[out:json][timeout:120];(node["highway"="bus_stop"](55.90,92.60,56.15,93.20);node["public_transport"="platform"]["bus"="yes"](55.90,92.60,56.15,93.20);node["highway"="bus_station"](55.90,92.60,56.15,93.20););out tags center;'
curl -sS -m 150 -A "$UA" --data-urlencode "data=$Q" "https://overpass-api.de/api/interpreter" -o osm.json || true
wc -c osm.json || true
node -e '
const fs=require("fs");
try{
  const d=JSON.parse(fs.readFileSync("osm.json","utf8"));
  const els=d.elements||[];
  console.log("элементов:", els.length);
  const named=els.filter(e=>e.tags&&e.tags.name);
  console.log("с названием:", named.length);
  const names=[...new Set(named.map(e=>e.tags.name))];
  console.log("уникальных названий:", names.length);
  console.log("примеры:", names.slice(0,15).join(" | "));
  const dup=names.filter(n=>named.filter(e=>e.tags.name===n).length>1).length;
  console.log("названий, встречающихся несколько раз:", dup);
}catch(e){console.log("parse error", e.message);}
' || true

say "5. ELECTROBUS: id типов в ответе портала"
curl -sS -m 40 -A "$UA" "$BASE?m=1&action=getMarshData" -o r1.json || true
echo "m=1: bytes=$(wc -c < r1.json 2>/dev/null || echo 0) $(grep -oE '"ts_type_title":"[^"]*"|"marsh_title":"[^"]*"' r1.json 2>/dev/null | head -3)"

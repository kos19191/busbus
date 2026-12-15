#!/usr/bin/env bash
# Четвёртая проба: список маршрутов (тип 7 — электробус) и координаты остановок OSM.
set -u
BASE="https://mu-kgt.ru/informing/wap/marsh/"
UA="BusBus/1.4.0 (probe)"
say() { echo; echo "########## $* ##########"; }

say "1. СПИСОК МАРШРУТОВ ПОРТАЛА"
curl -sS -m 90 -A "$UA" "$BASE?action=getListRoute" -o list.json || true
echo "bytes=$(wc -c < list.json 2>/dev/null || echo 0)"
node -e '
const fs=require("fs");
const d=JSON.parse(fs.readFileSync("list.json","utf8"));
const TYPES={"1":"Автобус","2":"Троллейбус","3":"Трамвай","7":"Электробус"};
for (const [type, routes] of Object.entries(d)) {
  const nums=Object.keys(routes);
  console.log(`тип ${type} (${TYPES[type]||"?"}): маршрутов ${nums.length}: ${nums.slice(0,80).join(", ")}`);
}
const e7=d["7"];
if (e7) {
  console.log("--- электробусы подробно:");
  for (const [num, v] of Object.entries(e7)) {
    const a=v.A||{}, b=v.B||{};
    console.log(`  ${num}: A ${a.first} → ${a.last} | B ${b.first} → ${b.last}`);
  }
}
' 2>&1 | head -30 || true

say "2. ДАННЫЕ ЭЛЕКТРОБУСА"
for q in "1э" "1" "э1"; do
  enc=$(printf %s "$q" | od -An -tx1 | tr -d ' \n' | sed 's/../%&/g')
  curl -sS -m 40 -A "$UA" -o "em_$q.json" "$BASE?m=$enc&action=getMarshData" || continue
  echo "$q: bytes=$(wc -c < "em_$q.json") стоп-строк=$(grep -o '"obj":"stop"' "em_$q.json" | wc -l) $(grep -oE '"marsh_title":"[^"]*"|"ts_type_title":"[^"]*"' "em_$q.json" | head -2 | tr '\n' ' ')"
done

say "3. OSM: остановки Красноярска (зеркала Overpass)"
Q='[out:json][timeout:90];node["highway"="bus_stop"](55.95,92.70,56.10,93.10);out tags;'
for host in https://maps.mail.ru/osm/tools/overpass/api/interpreter https://overpass.private.coffee/api/interpreter https://overpass-api.de/api/interpreter; do
  echo "--- $host"
  code=$(curl -sS -m 100 -A "$UA" -H "Accept: application/json" --data-urlencode "data=$Q" "$host" -o osm.json -w '%{http_code}' || echo ERR)
  echo "http=$code bytes=$(wc -c < osm.json 2>/dev/null || echo 0)"
  if node -e 'const d=require("./osm.json");process.exit(Array.isArray(d.elements)?0:1)' 2>/dev/null; then
    node -e '
      const d=require("./osm.json");
      const els=d.elements||[];
      const named=els.filter(e=>e.tags&&e.tags.name);
      const names=[...new Set(named.map(e=>e.tags.name))];
      console.log("  элементов:", els.length, "| с названием:", named.length, "| уникальных названий:", names.length);
      console.log("  примеры:", names.slice(0,8).join(" | "));
      const dupNames=names.filter(n=>named.filter(e=>e.tags.name===n).length>1);
      console.log("  названий с несколькими точками:", dupNames.length, "| напр.:", dupNames.slice(0,5).join(", "));
      console.log("  пример координат:", JSON.stringify(named[0] && {name:named[0].tags.name, lat:named[0].lat, lon:named[0].lon}));
    ' || true
    break
  fi
  head -c 200 osm.json; echo
done

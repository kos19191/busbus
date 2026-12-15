#!/usr/bin/env bash
# Третья проба: параметры getListRoute (электробус) и остановки OSM.
set -u
BASE="https://mu-kgt.ru/informing/wap/marsh/"
UA="BusBus/1.4.0 (probe)"
say() { echo; echo "########## $* ##########"; }

say "1. КАК JS ЗОВЁТ СПИСОК МАРШРУТОВ"
curl -sS -m 60 -A "$UA" "https://mu-kgt.ru/informing/wap/marsh/js/marsh.min.js?1797305445" -o marsh.js || true
grep -oE '.{260}getListRoute.{160}' marsh.js | head -5 || true
echo "--- контекст getListCountTransport:"
grep -oE '.{120}getListCountTransport.{160}' marsh.js | head -3 || true

say "2. getListRoute С ПАРАМЕТРАМИ"
try() {
  local label="$1"; shift
  local code size head
  code=$(curl -sS -m 25 -A "$UA" -o "lr.json" -w '%{http_code}' "$@" || echo ERR)
  size=$(wc -c < lr.json 2>/dev/null || echo 0)
  head=$(head -c 200 lr.json 2>/dev/null | tr -d '\n')
  echo "$label: http=$code bytes=$size $head"
}
try "type=7"          "$BASE?action=getListRoute&type=7"
try "ts_type_id=7"    "$BASE?action=getListRoute&ts_type_id=7"
try "transporttypeid=7" "$BASE?action=getListRoute&transporttypeid=7"
try "ts_type=7"       "$BASE?action=getListRoute&ts_type=7"
try "POST type=7"     -X POST -d "action=getListRoute&type=7" "$BASE"
try "getMarshCrossList"  "$BASE?action=getMarshCrossList"
try "getListCountTransport" "$BASE?action=getListCountTransport"

say "3. OSM OVERPASS (зеркало, bbox)"
Q='[out:json][timeout:90];node["highway"="bus_stop"](55.95,92.70,56.10,93.10);out tags;'
for host in https://overpass.kumi.systems/api/interpreter https://overpass-api.de/api/interpreter; do
  echo "--- $host"
  code=$(curl -sS -m 120 -A "$UA" --data-urlencode "data=$Q" "$host" -o osm.json -w '%{http_code}' || echo ERR)
  echo "http=$code bytes=$(wc -c < osm.json 2>/dev/null || echo 0)"
  node -e '
    const fs=require("fs");
    try{
      const d=JSON.parse(fs.readFileSync("osm.json","utf8"));
      const els=d.elements||[];
      const named=els.filter(e=>e.tags&&e.tags.name);
      const names=[...new Set(named.map(e=>e.tags.name))];
      console.log("  элементов:", els.length, "| с названием:", named.length, "| уникальных названий:", names.length);
      console.log("  примеры:", names.slice(0,10).join(" | "));
      const dup=names.filter(n=>named.filter(e=>e.tags.name===n).length>1).length;
      console.log("  названий с несколькими точками:", dup);
    }catch(e){console.log("  parse error:", e.message);}
  ' || true
  if [ -s osm.json ] && node -e 'const d=require("./osm.json");process.exit((d.elements||[]).length?0:1)' 2>/dev/null; then break; fi
done

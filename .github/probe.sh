#!/usr/bin/env bash
# Пятая проба: точный идентификатор электробуса в getMarshData.
set -u
BASE="https://mu-kgt.ru/informing/wap/marsh/"
UA="BusBus/1.4.0 (probe)"
say() { echo; echo "########## $* ##########"; }

say "1. КАНДИДАТЫ ИДЕНТИФИКАТОРА ЭЛЕКТРОБУСА"
for q in "1" "1э" "1 э" "7-1" "1_7"; do
  enc=$(printf %s "$q" | od -An -tx1 | tr -d ' \n' | sed 's/../%&/g')
  file="m_$(echo "$q" | tr -c 'a-zA-Z0-9' '_').json"
  code=$(curl -sS -m 45 -A "$UA" -o "$file" -w '%{http_code}' "$BASE?m=$enc&action=getMarshData" || echo ERR)
  echo "--- m=$q http=$code bytes=$(wc -c < "$file" 2>/dev/null || echo 0)"
  grep -oE '"marsh_title":"[^"]*"|"ts_type_id":[0-9]+|"ts_type_title":"[^"]*"' "$file" 2>/dev/null | sort -u | head -4 | tr '\n' ' '
  echo " стоп-строк=$(grep -o '"obj":"stop"' "$file" 2>/dev/null | wc -l)"
done

say "2. СПИСОК ОСТАНОВОК ЭЛЕКТРОБУСА (первые 8)"
if [ -s m_1.json ]; then
  node -e '
    const d=require("./m_1.json");
    for (const dir of ["A","B"]) {
      const rows=(d.ts_line&&d.ts_line[dir])||[];
      const stops=rows.filter(r=>r.obj==="stop").map(r=>r.st_title);
      console.log(dir, "остановок:", stops.length, "|", stops.slice(0,6).join(" → "));
    }
    console.log("тип:", d.ts_type_id, d.ts_type_title, "| directions A:", JSON.stringify(d.directions && d.directions.A));
  ' 2>&1 | head -8
fi

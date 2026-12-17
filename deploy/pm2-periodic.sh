#!/usr/bin/env bash
# Aplicațiile periodice din pm2 («<nume>-sync», «-report», «-alerts»): le pornește dacă lipsesc și le recreează dacă orarul lor (cron_restart) diferă
# de cel din ecosystem.config.js. Pornit de deploy/deploy.sh la fiecare deploy și de deploy/auto-deploy.sh cel mult o dată la 15 minute
# (așa se corectează și fără un deploy nou). Ce face se scrie în logs/auto-deploy.log; cu QUIET=1 scrie doar când schimbă ceva.
#
# De ce «mediu curat» la `pm2 start`: scriptul rulează din aplicația pm2 «<nume>-autodeploy», iar pm2 pune setările ei în variabilele de mediu ale
# procesului (cron_restart="* * * * *", cwd, namespace, time…). Un `pm2 start` pornit de aici le trimitea mai departe, iar pm2 le ridica în configurarea
# aplicației noi: raportul și alertele primeau orarul lui autodeploy (în fiecare minut), chiar și după ștergere + repornire. Scripturile își citesc
# singure .env.local, deci nu au nevoie de mediul nostru.
# O aplicație care rulează chiar acum nu se recreează (s-ar întrerupe, ex. o sincronizare): se încearcă la următoarea verificare.
set -euo pipefail
cd "$(dirname "$0")/.."

env_get() { grep -E "^$1=" .env.local | tail -1 | cut -d= -f2- | tr -d '"' | tr -d '\r' || true; }
NAME=$(env_get PM2_NAME); NAME=${NAME:-moldovagaz}
pm2_clean() { env -i HOME="${HOME:-/root}" PATH="$PATH" LANG="${LANG:-C.UTF-8}" PM2_HOME="${PM2_HOME:-${HOME:-/root}/.pm2}" pm2 "$@"; }

# «orar|stare» unei aplicații din pm2; gol dacă lipsește sau dacă citirea a eșuat (atunci nu se schimbă nimic).
# Lista e linia care începe cu «[{» (sau «[]»): pm2 poate scrie înainte avertismente care încep și ele cu «[» (ex. «[PM2][WARN] …»).
appinfo() { pm2 jlist 2>/dev/null | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{const l=s.split("\n").reverse().find((x)=>x.startsWith("[{")||x.trim()==="[]");const p=JSON.parse(l).find((x)=>x.name===process.argv[1]);if(p)process.stdout.write((p.pm2_env.cron_restart||"")+"|"+(p.pm2_env.status||""))}catch{}})' "$1" || true; }

changed=""
for app in "$NAME-sync" "$NAME-report" "$NAME-alerts"; do
  want=$(node -e 'const a=require("./ecosystem.config.js").apps.find((x)=>x.name===process.argv[1]);process.stdout.write((a&&a.cron_restart)||"")' "$app" || true)
  if ! pm2 describe "$app" >/dev/null 2>&1; then
    echo "[$(date -Is)] pm2: $app lipsește → îl pornesc (orar «$want»)"
    pm2_clean start ecosystem.config.js --only "$app"
    changed=1
    continue
  fi
  info=$(appinfo "$app")
  have=${info%%|*}
  status=${info#*|}
  [ "${QUIET:-}" = "1" ] || echo "orar $app: pm2 «$have», ecosystem «$want»"
  if [ -n "$want" ] && [ -n "$have" ] && [ "$have" != "$want" ]; then
    # cu orarul greșit pornește în același minut cu această verificare: o rulare scurtă se așteaptă (cel mult ~10 s)
    for _ in 1 2 3 4 5; do
      [ "$status" = "online" ] || break
      sleep 2
      info=$(appinfo "$app"); status=${info#*|}
    done
    if [ "$status" = "online" ]; then
      echo "[$(date -Is)] orar greșit la $app (pm2 «$have», ecosystem «$want»), dar rulează acum → la următoarea verificare"
      continue
    fi
    echo "[$(date -Is)] orar greșit la $app (pm2 «$have», ecosystem «$want») → îl recreez cu un mediu curat"
    pm2 delete "$app" >/dev/null 2>&1 || true
    pm2_clean start ecosystem.config.js --only "$app"
    changed=1
  fi
done
if [ -n "$changed" ]; then pm2 save >/dev/null || true; fi

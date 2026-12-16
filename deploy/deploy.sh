#!/usr/bin/env bash
# Deploy pe server, din repo-ul clonat:   ./deploy/deploy.sh      (îl pornește și deploy/auto-deploy.sh la fiecare commit nou)
#  - un singur deploy odată (lock): push-uri rapide una după alta nu se calcă;
#  - `npm ci` doar dacă s-au schimbat dependențele (sau lipsește node_modules);
#  - dacă build-ul noului commit pică, revine automat la commit-ul anterior și aplicația rămâne pe versiunea care mergea.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env.local ] || { echo "Lipsește .env.local — copiază .env.example și completează DATABASE_URL."; exit 1; }
grep -Eq '^DATABASE_URL=' .env.local || { echo "DATABASE_URL lipsește din .env.local."; exit 1; }
command -v pm2 >/dev/null || { echo "pm2 nu e instalat:  npm i -g pm2"; exit 1; }

env_get() { grep -E "^$1=" .env.local | tail -1 | cut -d= -f2- | tr -d '"' | tr -d '\r' || true; }
NAME=$(env_get PM2_NAME); NAME=${NAME:-moldovagaz}
PORT_NOW=$(env_get PORT); PORT_NOW=${PORT_NOW:-3000}

exec 9>/tmp/"$NAME"-deploy.lock
flock -n 9 || { echo "Alt deploy rulează deja."; exit 0; }

# pornește / reîncarcă DOAR aplicația (nu și watcher-ul care a pornit acest script)
start_or_reload() {
  mkdir -p logs
  pm2 startOrReload ecosystem.config.js --only "$NAME" --update-env
  # Sincronizarea se pornește SEPARAT și doar dacă nu există. Cu `--only "$NAME,$NAME-sync"` pm2 i-a dat orarul altei aplicații (rula în fiecare minut
  # și se întrerupea singură), iar o repornire la fiecare deploy ar întrerupe o sincronizare în curs. Codul ei se reîncarcă oricum la fiecare rulare.
  # Ca să schimbi orarul din ecosystem.config.js:  pm2 delete "$NAME-sync"  și apoi un deploy.
  if ! pm2 describe "$NAME-sync" >/dev/null 2>&1; then
    pm2 start ecosystem.config.js --only "$NAME-sync" --update-env
  fi
  # raportul lunar către facturare: tot separat și doar dacă nu există (la creare rulează o dată, dar nu face nimic în afara zilelor 1–5 ale lunii)
  if ! pm2 describe "$NAME-report" >/dev/null 2>&1; then
    pm2 start ecosystem.config.js --only "$NAME-report" --update-env
  fi
  # verificarea problemelor + notificările push: tot separat și doar dacă nu există; citește doar din baza noastră
  if ! pm2 describe "$NAME-alerts" >/dev/null 2>&1; then
    pm2 start ecosystem.config.js --only "$NAME-alerts" --update-env
  fi
  # Orarul (cron_restart) fiecărei aplicații periodice trebuie să fie cel din ecosystem.config.js. pm2 le-a încurcat (raportul și alertele porneau în fiecare minut):
  # dacă diferă, aplicația se recreează cu orarul corect. Orarele se scriu în jurnal, ca să se vadă fără acces root. «|| true»: o citire eșuată nu oprește deploy-ul.
  for app in "$NAME-sync" "$NAME-report" "$NAME-alerts"; do
    want=$(node -e 'const a=require("./ecosystem.config.js").apps.find((x)=>x.name===process.argv[1]);process.stdout.write((a&&a.cron_restart)||"")' "$app" || true)
    have=$(pm2 jlist 2>/dev/null | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{const p=JSON.parse(s.slice(s.indexOf("["))).find((x)=>x.name===process.argv[1]);process.stdout.write((p&&p.pm2_env.cron_restart)||"")}catch{}})' "$app" || true)
    echo "orar $app: pm2 «$have», ecosystem «$want»"
    if [ -n "$want" ] && [ -n "$have" ] && [ "$have" != "$want" ]; then
      echo "orar greșit la $app → îl recreez"
      pm2 delete "$app" >/dev/null 2>&1 || true
      pm2 start ecosystem.config.js --only "$app" --update-env
    fi
  done
  # curățenie: aplicația «<nume>-msgs» (numărarea mesajelor pe zi) a fost scoasă; dacă a rămas pornită de la un deploy anterior, se șterge (nu mai are script)
  pm2 delete "$NAME-msgs" >/dev/null 2>&1 || true
  # fără SCADA: procesele care aduceau antenele și pozele de acolo se opresc (ce s-a copiat rămâne la noi)
  pm2 delete "$NAME-antennas" >/dev/null 2>&1 || true
  pm2 delete "$NAME-photos" >/dev/null 2>&1 || true
  pm2 save >/dev/null
}

install_and_build() {
  if [ ! -d node_modules ] || [ "${1:-}" = "force" ]; then npm ci; fi
  npm run build
}

PREV=$(git rev-parse HEAD)
echo "[$(date -Is)] git pull (acum: ${PREV:0:7})"
git pull --ff-only
NEW=$(git rev-parse HEAD)

NEED_CI=""
if [ "$PREV" != "$NEW" ] && git diff --name-only "$PREV" "$NEW" | grep -Eq '^package(-lock)?\.json$'; then NEED_CI=force; fi

if ! install_and_build "$NEED_CI"; then
  echo "!! Build eșuat pe ${NEW:0:7} — revin la ${PREV:0:7}"
  git reset --hard "$PREV"
  install_and_build force
  start_or_reload
  exit 1
fi

echo "pm2 reload (${NEW:0:7})"
start_or_reload
echo "Gata (${NEW:0:7}). Verifică:  pm2 status  |  pm2 logs $NAME  |  curl -I http://localhost:$PORT_NOW/login"

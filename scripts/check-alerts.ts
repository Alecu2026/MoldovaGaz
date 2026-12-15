/**
 * Verifică problemele (contoare care nu mai transmit, antene fără mesaje / cu eficiență scăzută) și trimite notificări push utilizatorilor care le primesc (lib/alert-job.ts).
 * Citește doar din baza noastră; nimic din SCADA. Din pm2 (aplicația „<nume>-alerts”) rulează la fiecare 10 minute.
 *   npm run alerts:check            → verifică (sare peste dacă ultima verificare a fost acum sub 9,5 minute)
 *   npm run alerts:check -- --now   → verifică imediat
 * Pragul de 9,5 minute: pm2 a ajuns să pornească scriptul în fiecare minut (orarul încurcat între aplicații), iar fiecare verificare citește toate contoarele;
 * așa ritmul rămâne de 10 minute oricum l-ar porni pm2.
 */
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { connectMongo } from "../lib/mongo-core";
import { runAlerts } from "../lib/alert-job";
import { webPushSender } from "../lib/push";

const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const STAMP = "logs/.alerts-last";
const MIN_GAP_MS = 9.5 * 60_000;

function ranRecently(now: number): boolean {
  try { return now - statSync(STAMP).mtimeMs < MIN_GAP_MS; } catch { return false; }
}

async function main() {
  const now = Date.now();
  if (!process.argv.includes("--now") && ranRecently(now)) return; // fără conexiune la bază și fără rând în jurnal
  try { process.loadEnvFile(".env.local"); } catch { /* variabilele pot veni din mediu */ }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL lipsește.");
  const client = await connectMongo(url);
  try {
    const db = client.db();
    await runAlerts(db, { send: await webPushSender(db), log });
  } finally {
    await client.close();
  }
  try { mkdirSync("logs", { recursive: true }); writeFileSync(STAMP, new Date(now).toISOString()); } catch { /* fără marcaj: următoarea pornire verifică din nou */ }
}

main().catch((e) => { console.error(`[${new Date().toISOString()}] verificarea alertelor a eșuat:`, e); process.exit(1); });

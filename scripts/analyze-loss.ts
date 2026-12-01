/**
 * Analiza pierderilor pe canale (MQTT / HTTP), DOAR CITIRE din baza noastră (integration_channel_stats, integration_gaps, integration_uplinks):
 *   npm run analyze:loss              → ultimele 24 de ore
 *   npm run analyze:loss -- 12        → ultimele 12 ore (1–720)
 *   npm run analyze:loss -- 12 --raw  → plus un mesaj întreg care a lipsit de pe MQTT
 * Răspunde la: CÂND lipsesc mesajele (o fereastră continuă sau răzlețe), LA CINE (contoare / antene), ȘI CE ARE MESAJUL (factor de împrăștiere, port, lungime, semnal, număr de antene,
 * întârzierea cu care a venit pe celălalt canal) față de cele care au venit pe ambele canale. Orele sunt ora Moldovei. Mediu: DATABASE_URL (din .env.local).
 */
import { connectMongo } from "../lib/mongo-core";
import { FEAT_DIMS, classify, featuresOf, type FeatDim } from "../lib/uplink-track";

const TZ = "Europe/Chisinau";
const parts = (ms: number) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
const hm = (ms: number) => { const q = parts(ms); return `${q.day}.${q.month} ${q.hour === "24" ? "00" : q.hour}:${q.minute}`; };
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");
const pad = (s: string | number, n: number) => String(s).padEnd(n);
const rpad = (s: string | number, n: number) => String(s).padStart(n);
const med = (a: number[]) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const fmtMs = (ms: number) => (!Number.isFinite(ms) ? "—" : Math.abs(ms) < 90_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`);

async function main() {
  try { process.loadEnvFile(".env.local"); } catch { /* variabilele pot veni din mediu */ }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL lipsește.");
  const args = process.argv.slice(2);
  const hours = Math.min(720, Math.max(1, Math.floor(Number(args.find((a) => /^\d+$/.test(a)))) || 24));
  const showRaw = args.includes("--raw");
  const now = Date.now(), since = now - hours * 3_600_000;
  const client = await connectMongo(url);
  try {
    const db = client.db();
    const cs = db.collection(process.env.INTEGRATION_CHANNEL_STATS_COLLECTION || "integration_channel_stats");
    const gp = db.collection(process.env.INTEGRATION_GAPS_COLLECTION || "integration_gaps");
    const up = db.collection(process.env.INTEGRATION_UPLINKS_COLLECTION || "integration_uplinks");
    const seen = db.collection(process.env.INTEGRATION_SEEN_COLLECTION || "integration_seen");
    const out: string[] = [];
    const P = (s = "") => out.push(s);

    // ── 1. Cât și când, pe oră ─────────────────────────────────────────────────────────────────────────────
    const rows = (await cs.find({ _id: { $gte: Math.floor(since / 3_600_000) * 3_600_000 } as never }).sort({ _id: 1 }).toArray()).filter((r) => typeof r._id === "number");
    const reset = await cs.findOne({ _id: "reset" as never });
    P(`ANALIZĂ PIERDERI MQTT / HTTP — ultimele ${hours} h (până la ${hm(now)}, ora Moldovei)`);
    if (typeof reset?.at === "number") P(`(comparația a fost resetată la ${hm(reset.at)}: înainte de asta nu există date)`);
    let tb = 0, tm = 0, th = 0;
    P("\n1) PE ORĂ — «lipsă MQTT» = a venit doar pe HTTP; «lipsă HTTP» = a venit doar pe MQTT");
    P(`${pad("ora", 12)}${rpad("ambele", 8)}${rpad("lipsă MQTT", 12)}${rpad("lipsă HTTP", 12)}${rpad("% lipsă MQTT", 14)}`);
    const pcts: number[] = [];
    for (const r of rows) { const t = (r.both | 0) + (r.mqtt | 0) + (r.http | 0); if (t) pcts.push(((r.http | 0) / t) * 100); }
    const base = med(pcts);
    for (const r of rows) {
      const b = Number(r.both) || 0, m = Number(r.mqtt) || 0, h = Number(r.http) || 0, t = b + m + h;
      tb += b; tm += m; th += h;
      const p = t ? (h / t) * 100 : 0;
      P(`${pad(hm(r._id as unknown as number), 12)}${rpad(b, 8)}${rpad(h, 12)}${rpad(m, 12)}${rpad(pct(h, t), 14)}${t && p > Math.max(10, base * 3) ? "  ◄ PICUL" : ""}`);
    }
    const tot = tb + tm + th;
    P(`${pad("TOTAL", 12)}${rpad(tb, 8)}${rpad(th, 12)}${rpad(tm, 12)}${rpad(pct(th, tot), 14)}`);
    if (!rows.length) P("(nu există contoare pe oră pentru perioada aleasă)");

    // ── 2. Răzlețe sau fereastră continuă ─────────────────────────────────────────────────────────────────
    const gaps = await gp.find({ fa: { $gte: since } }, { projection: { raw: 0 } }).sort({ fa: 1 }).toArray();
    const lostMqtt = gaps.filter((g) => g.missing === "mqtt"), lostHttp = gaps.filter((g) => g.missing === "http");
    P(`\n2) MESAJE SALVATE: ${lostMqtt.length} lipsă pe MQTT (au venit pe HTTP), ${lostHttp.length} lipsă pe HTTP (au venit pe MQTT)`);
    const win = (list: typeof gaps, label: string) => {
      if (!list.length) return;
      // ferestre = mesaje la mai puțin de 10 min unul de altul
      const ts = list.map((g) => Number(g.at ?? g.fa)).sort((a, b) => a - b);
      const runs: { from: number; to: number; n: number }[] = [];
      for (const t of ts) { const last = runs[runs.length - 1]; if (last && t - last.to <= 10 * 60_000) { last.to = t; last.n++; } else runs.push({ from: t, to: t, n: 1 }); }
      P(`   ${label}: ${runs.length} ferestre (mesaje la ≤10 min unul de altul):`);
      for (const r of runs.sort((a, b) => b.n - a.n).slice(0, 12)) P(`     ${hm(r.from)} → ${hm(r.to)}  (${fmtMs(r.to - r.from)})  ${r.n} mesaje`);
      const big = runs.filter((r) => r.n >= 5).reduce((s, r) => s + r.n, 0);
      P(`   → ${pct(big, ts.length)} din ele cad în ferestre cu ≥5 mesaje (cădere a legăturii), restul sunt răzlețe (pierdere izolată)`);
    };
    win(lostMqtt, "lipsă pe MQTT"); win(lostHttp, "lipsă pe HTTP");

    // ── 3. La cine ─────────────────────────────────────────────────────────────────────────────────────────
    const names = new Map<string, string>();
    const euis = [...new Set(gaps.map((g) => String(g.eui)))];
    for (let i = 0; i < euis.length; i += 500) for (const d of await db.collection(process.env.METERS_COLLECTION || "meters").find({ "s.e": { $in: euis.slice(i, i + 500) } } as never, { projection: { "s.n": 1, "s.e": 1 } } as never).toArray()) { const s = (d as unknown as { s?: { n?: string; e?: string } }).s; if (s?.e) names.set(String(s.e).toLowerCase(), s.n || String(d._id)); }
    const nameOf = (g: Record<string, unknown>) => names.get(String(g.eui)) ?? (g.dn ? String(g.dn) : String(g.eui));
    const perDev = new Map<string, { n: number; fcnts: number[] }>();
    for (const g of lostMqtt) { const k = nameOf(g); const e = perDev.get(k) ?? { n: 0, fcnts: [] }; e.n++; e.fcnts.push(Number(g.fcnt)); perDev.set(k, e); }
    P(`\n3) CONTOARE care au lipsit pe MQTT: ${perDev.size} distincte`);
    const top = [...perDev].sort((a, b) => b[1].n - a[1].n);
    const once = top.filter(([, v]) => v.n === 1).length;
    P(`   ${once} au pierdut un singur mesaj, ${perDev.size - once} au pierdut mai multe`);
    for (const [k, v] of top.slice(0, 15)) {
      const f = [...v.fcnts].sort((a, b) => a - b);
      let runs = 1; for (let i = 1; i < f.length; i++) if (f[i] - f[i - 1] > 1) runs++;
      P(`     ${pad(k, 24)} ${rpad(v.n, 4)} mesaje, fCnt ${f[0]}…${f[f.length - 1]}, ${runs} serii consecutive`);
    }
    // contoare care PIERD și contoare care nu pierd (evidența scurtă, ultimele ore): același contor trimite și bine, și rău?
    const upl = await up.find({ fa: { $gte: now - 6 * 3_600_000 } }, { projection: { eui: 1, ch: 1, fa: 1 } }).toArray();
    if (upl.length) {
      const per = new Map<string, { both: number; lost: number }>();
      for (const u of upl) { const c = classify(u.ch as never); const e = per.get(String(u.eui)) ?? { both: 0, lost: 0 }; if (c === "both" || c === "mqtt") e.both++; else e.lost++; per.set(String(u.eui), e); }
      const withLoss = [...per.values()].filter((e) => e.lost > 0);
      const mixed = withLoss.filter((e) => e.both > 0).length;
      P(`   în ultimele 6 h (evidența scurtă): ${per.size} contoare au trimis; ${withLoss.length} au pierdut pe MQTT, din care ${mixed} au trimis în aceeași perioadă și mesaje care au ajuns pe MQTT → pierderea NU ține de contor, ci de moment / drum`);
      // întârzierea dintre canale la cele ajunse pe amândouă
      const dl: number[] = []; for (const u of upl) { const c = u.ch as { mqtt?: number; http?: number } | undefined; if (c?.mqtt && c?.http) dl.push(c.http - c.mqtt); }
      if (dl.length) P(`   la mesajele ajunse pe AMBELE canale: HTTP vine mediu la ${fmtMs(med(dl))} după MQTT (min ${fmtMs(Math.min(...dl))}, max ${fmtMs(Math.max(...dl))}) — dacă HTTP e mult înaintea MQTT, MQTT are întârzieri / coadă`);
    }

    // ── 4. Antene ─────────────────────────────────────────────────────────────────────────────────────────
    const gwCount = new Map<string, [number, number]>();
    for (const g of gaps) for (const n of (g.gw as string[] | undefined)?.slice(0, 1) ?? ["?"]) { const e = gwCount.get(n) ?? [0, 0]; e[g.missing === "mqtt" ? 0 : 1]++; gwCount.set(n, e); }
    P(`\n4) ANTENA (prima receptoare) a mesajelor care au lipsit: ${gwCount.size} antene`);
    for (const [k, v] of [...gwCount].sort((a, b) => b[1][0] - a[1][0]).slice(0, 10)) P(`     ${pad(k, 28)} lipsă MQTT ${rpad(v[0], 4)}   lipsă HTTP ${rpad(v[1], 4)}`);

    // ── 5. Ce are mesajul: pierdute vs. ajunse ────────────────────────────────────────────────────────────
    P("\n5) TRĂSĂTURILE MESAJELOR — pierdut pe MQTT (din arhivă) față de ajuns pe ambele canale (din contoarele pe oră, doar după ce a pornit această versiune)");
    const dimName: Record<FeatDim, string> = { gw: "antena", sf: "factor de împrăștiere (SF)", port: "port (fPort)", len: "lungime date (octeți)", rssi: "RSSI (dB, pas 10)", snr: "SNR (dB, pas 5)", nrx: "antene care l-au auzit", conf: "confirmat", freq: "frecvență (MHz)" };
    const lostFeat: Record<string, Record<string, number>> = {};
    const rawsMqtt = await gp.find({ fa: { $gte: since }, missing: "mqtt" }, { projection: { raw: 1, gw: 1 } }).limit(20_000).toArray();
    for (const g of rawsMqtt) { const ft = featuresOf(String(g.raw ?? ""), Array.isArray(g.gw) ? String(g.gw[0] ?? "") : ""); if (ft) for (const k of FEAT_DIMS) if (ft[k] !== undefined) { (lostFeat[k] ??= {})[ft[k]!] = ((lostFeat[k] ??= {})[ft[k]!] ?? 0) + 1; } }
    const bothFeat: Record<string, Record<string, number>> = {};
    let hasBoth = false;
    for (const r of rows) { const f = (r as { f?: { both?: Record<string, Record<string, number>> } }).f?.both; if (!f) continue; hasBoth = true; for (const k of Object.keys(f)) for (const [v, n] of Object.entries(f[k])) (bothFeat[k] ??= {})[v] = ((bothFeat[k] ??= {})[v] ?? 0) + n; }
    const sum = (o?: Record<string, number>) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
    for (const k of FEAT_DIMS) {
      const L = lostFeat[k] ?? {}, B = bothFeat[k] ?? {};
      const nl = sum(L), nb = sum(B);
      if (!nl && !nb) continue;
      P(`   ${dimName[k]}:`);
      const vals = [...new Set([...Object.keys(L), ...Object.keys(B)])].sort((a, b) => (L[b] ?? 0) - (L[a] ?? 0) || (B[b] ?? 0) - (B[a] ?? 0)).slice(0, 8);
      for (const v of vals) {
        const a = nl ? ((L[v] ?? 0) / nl) * 100 : NaN, b = nb ? ((B[v] ?? 0) / nb) * 100 : NaN;
        const flag = Number.isFinite(a) && Number.isFinite(b) && (L[v] ?? 0) >= 5 && (a > b * 2 || a < b / 2) ? "  ◄ DIFERĂ" : "";
        P(`     ${pad(v, 30)} pierdute ${rpad(Number.isFinite(a) ? a.toFixed(1) + "%" : "—", 7)} (${rpad(L[v] ?? 0, 5)})   ajunse ${rpad(Number.isFinite(b) ? b.toFixed(1) + "%" : "—", 7)} (${rpad(B[v] ?? 0, 6)})${flag}`);
      }
    }
    if (!hasBoth) P("   (încă nu există trăsături pentru mesajele ajunse pe ambele canale: se adună din momentul în care rulează această versiune; ce se vede mai sus e doar partea «pierdute»)");

    // întârzierea cu care a venit pe HTTP mesajul lipsă de pe MQTT (față de ora mesajului)
    const dls = lostMqtt.map((g) => Number(g.delay)).filter((x) => Number.isFinite(x));
    if (dls.length) P(`\n6) ÎNTÂRZIEREA cu care a ajuns pe HTTP mesajul pierdut pe MQTT (sosire − ora mesajului): mediană ${fmtMs(med(dls))}, max ${fmtMs(Math.max(...dls))} — dacă e mare, mesajul a stat într-o coadă (Node-RED / ChirpStack) și a ajuns târziu, nu s-a pierdut brusc`);

    // totaluri pe contor din evidența generală
    const sn = await seen.estimatedDocumentCount();
    P(`\n(contoare cu mesaje primite prin integrare, în total: ${sn})`);
    if (showRaw && rawsMqtt[0]) { P("\nUN MESAJ PIERDUT PE MQTT (întreg):"); try { P(JSON.stringify(JSON.parse(String(rawsMqtt[0].raw)), null, 1)); } catch { P(String(rawsMqtt[0].raw)); } }
    console.log(out.join("\n"));
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(`EROARE: ${(e as Error).message}`);
  process.exit(1);
});

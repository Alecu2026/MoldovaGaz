import "server-only";
import type { Document } from "mongodb";
import { col } from "../mongo";
import { FEAT_DIMS, channelOf, classify, featuresOf, hourStart, trackOf, type Channel, type UplinkTrack } from "../uplink-track";
import { getStore } from "./meter-dataset";

/**
 * Evidența uplink-urilor pe CANALE: același uplink poate veni și prin MQTT (JSON-ul ChirpStack trimis de Node-RED, `POST /api/integration/mqtt`), și prin HTTP (integrarea HTTP a ChirpStack,
 * `POST /api/integration/http`). Un uplink se recunoaște după devEUI + fCnt + fPort + o amprentă a payload-ului: identic pe ambele canale. Un uplink primit a doua oară (pe celălalt canal sau
 * reîncercat) NU se mai prelucrează: contoarele, citirile, antenele și totalul de mesaje nu se numără dublu.
 *
 * Trei straturi, ca să se vadă PERMANENT ce se pierde pe fiecare canal și să se poată citi mesajele:
 *  1. `integration_uplinks` (scurtă durată, `INTEGRATION_UPLINKS_HOURS`, implicit 6): evidența fiecărui uplink (când a venit pe fiecare canal), pentru recunoașterea dublurilor. Cât uplink-ul e încă
 *     «deschis» (nu a trecut `INTEGRATION_SETTLE_MINUTES`, implicit 10, în care poate sosi pe celălalt canal) ține și conținutul mesajului.
 *  2. Un proces de fundal (la 1 minut) «închide» uplink-urile după timpul de așteptare: le numără în contoare PERMANENTE pe oră (`integration_channel_stats`: ambele canale / doar MQTT / doar HTTP,
 *     păstrate 90 de zile) și, pe cele rămase pe UN singur canal, le SALVEAZĂ cu tot conținutul în `integration_gaps` (se păstrează `INTEGRATION_GAPS_DAYS` zile, implicit 30; 0 = fără ștergere,
 *     cel mult `INTEGRATION_GAPS_MAX` mesaje, implicit 50.000: peste, se numără dar nu se mai salvează conținutul — grijă la spațiul bazei de date). Conținutul celor de pe ambele canale se aruncă.
 *  3. Comparația și lista mesajelor de pe un singur canal se citesc din (2): rămân vizibile oricât de mult trece, nu doar câteva ore.
 */
export const UPLINKS = process.env.INTEGRATION_UPLINKS_COLLECTION || "integration_uplinks";
export const GAPS = process.env.INTEGRATION_GAPS_COLLECTION || "integration_gaps";
export const CSTATS = process.env.INTEGRATION_CHANNEL_STATS_COLLECTION || "integration_channel_stats";
const num = (v: string | undefined, d: number, lo: number, hi: number) => { const x = Number(v); return Number.isFinite(x) && v !== undefined && v !== "" ? Math.min(hi, Math.max(lo, x)) : d; };
export const KEEP_HOURS = Math.floor(num(process.env.INTEGRATION_UPLINKS_HOURS, 6, 1, 168));
/** cât se așteaptă ca un uplink să sosească și pe celălalt canal înainte să fie socotit «pe un singur canal» */
export const SETTLE_MS = Math.round(num(process.env.INTEGRATION_SETTLE_MINUTES, 10, 0.05, 120) * 60_000);
export const GAPS_DAYS = Math.floor(num(process.env.INTEGRATION_GAPS_DAYS, 30, 0, 3650));
export const GAPS_MAX = Math.floor(num(process.env.INTEGRATION_GAPS_MAX, 50_000, 0, 5_000_000));
export { channelOf, trackOf, type Channel, type UplinkTrack };

/** Care dintre chei au mai fost primite (pe orice canal). */
export async function existingUplinks(keys: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!keys.length) return out;
  const coll = await col<Document>(UPLINKS);
  for (let i = 0; i < keys.length; i += 1000) for (const d of await coll.find({ _id: { $in: keys.slice(i, i + 1000) } as never }, { projection: { _id: 1 } }).toArray()) out.add(String(d._id));
  return out;
}

let indexed = false;
async function ensureIndexes(): Promise<void> {
  if (indexed) return;
  const [u, gp, cs] = await Promise.all([col<Document>(UPLINKS), col<Document>(GAPS), col<Document>(CSTATS)]);
  await Promise.all([
    u.createIndex({ exp: 1 }, { expireAfterSeconds: 0 }),
    u.createIndex({ fa: 1 }, { partialFilterExpression: { open: true } }), // doar uplink-urile încă «deschise»: parcurgerea de fundal nu atinge restul
    gp.createIndex({ fa: -1 }), gp.createIndex({ missing: 1, fa: -1 }), gp.createIndex({ eui: 1, fa: -1 }),
    ...(GAPS_DAYS > 0 ? [gp.createIndex({ createdAt: 1 }, { expireAfterSeconds: GAPS_DAYS * 86_400 })] : []),
    cs.createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 86_400 }),
  ]);
  indexed = true;
}

/**
 * Pune în evidență uplink-urile primite: pe fiecare canal se ține PRIMA dată când a venit (`ch.mqtt` / `ch.http`), plus conținutul mesajului cât uplink-ul e «deschis».
 * Aruncă dacă scrierea eșuează (⇒ expeditorul reîncearcă; e idempotent).
 */
type Entry = { u: UplinkTrack; at: number };
async function writeTracks(entries: Entry[]): Promise<void> {
  if (!entries.length) return;
  await ensureIndexes();
  const coll = await col<Document>(UPLINKS);
  await coll.bulkWrite(
    entries.map(({ u, at }) => ({
      updateOne: {
        filter: { _id: u.key as never },
        update: { $setOnInsert: { eui: u.eui, fcnt: u.fcnt, t: u.t || at, fa: at, open: true, raw: u.raw, gw: u.gw, rssi: u.rssi, dn: u.dn, exp: new Date(at + KEEP_HOURS * 3_600_000) }, $min: { ["ch." + u.ch]: at } },
        upsert: true,
      },
    })) as never,
    // fără așteptarea jurnalului (j): mesajele în sine sunt deja salvate durabil în cutia de intrare; la o oprire bruscă s-ar pierde cel mult evidența ultimelor ~200 ms (un mesaj reîncercat
    // ar fi atunci prelucrat încă o dată, iar aplicarea e idempotentă).
    { ordered: false, writeConcern: { w: 1 } },
  );
  // ultimul mesaj de pe fiecare canal (pentru comparație): cel mult o scriere pe secundă și pe canal, nu una la fiecare cerere
  const now = Date.now();
  const lastAt = (globalThis as unknown as { __upLast?: Record<string, number> }); lastAt.__upLast ??= {};
  const due = [...new Set(entries.map((e) => e.u.ch))].filter((ch) => now - (lastAt.__upLast![ch] ?? 0) >= 1000);
  if (due.length) {
    for (const ch of due) lastAt.__upLast[ch] = now;
    void (await col<Document>(CSTATS)).updateOne({ _id: "last" as never }, { $max: Object.fromEntries(due.map((k) => [k, now])) }, { upsert: true }).catch(() => undefined);
  }
}

/** Varianta care așteaptă scrierea (folosită de teste și scripturi). */
export async function trackUplinks(items: UplinkTrack[], now: number): Promise<void> {
  await writeTracks(items.map((u) => ({ u, at: now })));
}

/**
 * Evidența în FUNDAL: cererea nu mai așteaptă scrierea. Intrările se strâng și se scriu împreună la ~200 ms; dacă scrierea eșuează se reiau (cel mult 300.000 în așteptare).
 * Dublurile se recunosc oricum imediat, din memorie (`rememberUplinks`), deci evidența întârziată nu face ca un mesaj să fie prelucrat de două ori.
 */
const bg = globalThis as unknown as { __upBg?: { buf: Entry[]; timer: ReturnType<typeof setTimeout> | null; busy: boolean } };
const BG_MAX = 300_000;
export function enqueueTrack(items: UplinkTrack[], now: number): void {
  if (!items.length) return;
  const s = (bg.__upBg ??= { buf: [], timer: null, busy: false });
  for (const u of items) if (s.buf.length < BG_MAX) s.buf.push({ u, at: now });
  if (!s.timer && !s.busy) { s.timer = setTimeout(() => void flushTracks(), 200); s.timer.unref?.(); }
}
async function flushTracks(): Promise<void> {
  const s = bg.__upBg;
  if (!s) return;
  s.timer = null;
  if (s.busy || !s.buf.length) return;
  s.busy = true;
  const take = s.buf.splice(0, 5000);
  try {
    await writeTracks(take);
  } catch (e) {
    s.buf.unshift(...take);
    console.error("[integration] evidența canalelor nu s-a putut scrie (se reia):", (e as Error).message);
    s.busy = false;
    s.timer = setTimeout(() => void flushTracks(), 2000); s.timer.unref?.();
    return;
  }
  s.busy = false;
  if (s.buf.length) { s.timer = setTimeout(() => void flushTracks(), s.buf.length >= 5000 ? 0 : 200); s.timer.unref?.(); }
}

/**
 * Cheile uplink-urilor primite recent, ÎN MEMORIE (aplicația rulează într-un singur proces): recunoașterea dublurilor nu mai cere o citire din baza de date la fiecare cerere.
 * La pornire se încarcă din evidență cheile ultimelor `SEEN_MINUTES` minute; până se termină încărcarea (și pentru chei mai vechi decât fereastra) se citește din baza de date.
 */
export const SEEN_MINUTES = Math.floor(num(process.env.INTEGRATION_SEEN_MINUTES, 120, 5, 360));
type SeenE = { t: number; ch: Channel; both: boolean };
const seen = globalThis as unknown as { __upSeen?: { map: Map<string, SeenE>; ready: boolean; loading: Promise<void> | null; pruned: number; failedAt: number } };
const seenState = () => (seen.__upSeen ??= { map: new Map(), ready: false, loading: null, pruned: 0, failedAt: 0 });
function loadSeen(): void {
  const s = seenState();
  if (s.ready || s.loading || Date.now() - s.failedAt < 30_000) return;
  s.loading = (async () => {
    const now = Date.now();
    const coll = await col<Document>(UPLINKS);
    // indexul TTL pe `exp` (= primirea + KEEP_HOURS) face căutarea ieftină
    const from = new Date(now + KEEP_HOURS * 3_600_000 - SEEN_MINUTES * 60_000);
    for await (const d of coll.find({ exp: { $gte: from } }, { projection: { _id: 1, fa: 1, ch: 1 } })) {
      if (s.map.has(String(d._id))) continue;
      const ch = (d.ch ?? {}) as { mqtt?: number; http?: number };
      const both = typeof ch.mqtt === "number" && typeof ch.http === "number";
      s.map.set(String(d._id), { t: Number(d.fa) || now, ch: (typeof ch.http === "number" && (typeof ch.mqtt !== "number" || ch.http < ch.mqtt)) ? "http" : "mqtt", both });
    }
    s.ready = true;
  })().catch((e) => { s.failedAt = Date.now(); console.error("[integration] încărcarea cheilor recente a eșuat (se folosește baza de date):", (e as Error).message); }).finally(() => { s.loading = null; });
}
/** Care chei au mai fost primite: din memorie dacă e încărcată, altfel din baza de date. */
export async function knownUplinks(keys: string[]): Promise<Set<string>> {
  const s = seenState();
  if (!s.ready) { loadSeen(); return existingUplinks(keys); }
  const out = new Set<string>();
  for (const k of keys) if (s.map.has(k)) out.add(k);
  return out;
}
/**
 * Copiile care sosesc PE CELĂLALT CANAL după mai mult decât timpul de așteptare (`INTEGRATION_SETTLE_MINUTES`): mesajul nu s-a pierdut pe acel canal, a fost doar ÎNTÂRZIAT. Comparația îl numărase deja
 * «doar pe celălalt canal»; aici îl recunoaștem. Se apelează ÎNAINTE de `rememberUplinks`.
 */
export type LateEvent = { key: string; ch: Channel; delay: number };
export function noteArrivals(items: UplinkTrack[], now: number): LateEvent[] {
  const s = seenState();
  const out: LateEvent[] = [];
  for (const u of items) {
    const e = s.map.get(u.key);
    if (!e || e.both || e.ch === u.ch) continue;
    e.both = true;
    if (now - e.t > SETTLE_MS) out.push({ key: u.key, ch: u.ch, delay: now - e.t });
  }
  return out;
}
const lq = globalThis as unknown as { __upLate?: { buf: (LateEvent & { at: number })[]; timer: ReturnType<typeof setTimeout> | null } };
/** Notează în fundal (lot, la 1 s) mesajele sosite târziu: contoare pe oră + marcaj pe mesajul salvat în arhivă. */
export function enqueueLate(events: LateEvent[], now: number): void {
  if (!events.length) return;
  const s = (lq.__upLate ??= { buf: [], timer: null });
  for (const e of events) if (s.buf.length < 200_000) s.buf.push({ ...e, at: now });
  if (!s.timer) { s.timer = setTimeout(() => void flushLate(), 1000); s.timer.unref?.(); }
}
async function flushLate(): Promise<void> {
  const s = lq.__upLate;
  if (!s) return;
  s.timer = null;
  const take = s.buf.splice(0, 5000);
  if (!take.length) return;
  try {
    const [gp, cs] = await Promise.all([col<Document>(GAPS), col<Document>(CSTATS)]);
    const hours = new Map<number, Record<string, number>>();
    for (const e of take) {
      const h = hours.get(hourStart(e.at)) ?? {};
      h["late." + e.ch] = (h["late." + e.ch] ?? 0) + 1;
      h["lateMs." + e.ch] = (h["lateMs." + e.ch] ?? 0) + e.delay;
      hours.set(hourStart(e.at), h);
    }
    await Promise.all([
      gp.bulkWrite(take.map((e) => ({ updateOne: { filter: { _id: e.key as never }, update: { $set: { lateAt: e.at, lateMs: e.delay } } } })) as never, { ordered: false }),
      cs.bulkWrite([...hours].map(([hr, inc]) => ({ updateOne: { filter: { _id: hr as never }, update: { $inc: inc, $setOnInsert: { createdAt: new Date(hr) } }, upsert: true } })) as never, { ordered: false }),
    ]);
  } catch (e) {
    console.error("[integration] mesajele sosite târziu nu s-au putut nota (se reiau):", (e as Error).message);
    s.buf.unshift(...take);
    s.timer = setTimeout(() => void flushLate(), 3000); s.timer.unref?.();
    return;
  }
  if (s.buf.length) { s.timer = setTimeout(() => void flushLate(), 200); s.timer.unref?.(); }
}

/** Marchează cheile ca primite (după ce mesajele sunt salvate). */
export function rememberUplinks(items: UplinkTrack[], now: number): void {
  const s = seenState();
  for (const u of items) if (!s.map.has(u.key)) s.map.set(u.key, { t: now, ch: u.ch, both: false });
  if (now - s.pruned > 60_000) {
    s.pruned = now;
    const cut = now - SEEN_MINUTES * 60_000;
    for (const [k, e] of s.map) { if (e.t >= cut) break; s.map.delete(k); } // Map păstrează ordinea inserării: cele vechi sunt la început
  }
}

let settling = false;
let resetting = false;
export type SettleResult = { closed: number; both: number; onlyMqtt: number; onlyHttp: number; archived: number; capped: boolean };
/**
 * «Închide» uplink-urile al căror timp de așteptare a trecut: le numără în contoarele permanente pe oră și salvează (cu conținut) pe cele rămase pe un singur canal. Se rulează la un minut din
 * procesul care primește mesajele (o singură rulare pe moment); sigur de apelat din nou. Aruncă la eroare de bază de date (rămân deschise și se reiau).
 */
export async function settleUplinks(now: number = Date.now()): Promise<SettleResult> {
  const res: SettleResult = { closed: 0, both: 0, onlyMqtt: 0, onlyHttp: 0, archived: 0, capped: false };
  if (settling || resetting) return res;
  settling = true;
  try {
    await ensureIndexes();
    const u = await col<Document>(UPLINKS), gp = await col<Document>(GAPS), cs = await col<Document>(CSTATS);
    let stored = GAPS_MAX > 0 ? await gp.estimatedDocumentCount() : 0;
    for (let round = 0; round < 20; round++) {
      const docs = await u.find({ open: true, fa: { $lte: now - SETTLE_MS } }).limit(2000).toArray();
      if (!docs.length) break;
      const hours = new Map<number, { both: number; mqtt: number; http: number }>();
      const feats = new Map<number, Record<string, number>>(); // trăsăturile uplink-urilor pe oră: f.<clasă>.<dimensiune>.<valoare>
      const gaps: Document[] = [];
      for (const d of docs) {
        const c = classify(d.ch as { mqtt?: unknown; http?: unknown });
        const hr = hourStart(Number(d.fa) || now);
        const h = hours.get(hr) ?? { both: 0, mqtt: 0, http: 0 };
        h[c]++;
        hours.set(hr, h);
        try {
          const ft = featuresOf(String(d.raw ?? ""), Array.isArray(d.gw) ? String(d.gw[0] ?? "") : "");
          if (ft) { const m = feats.get(hr) ?? {}; for (const k of FEAT_DIMS) if (ft[k] !== undefined) { const key = `f.${c}.${k}.${ft[k]}`; m[key] = (m[key] ?? 0) + 1; } feats.set(hr, m); }
        } catch { /* trăsăturile sunt doar pentru analiză: nu opresc închiderea */ }
        if (c === "both") res.both++; else if (c === "mqtt") res.onlyMqtt++; else res.onlyHttp++;
        if (c !== "both") {
          if (stored + gaps.length < GAPS_MAX) {
            const had = c, ch = (d.ch ?? {}) as Record<string, number>;
            gaps.push({ _id: d._id, eui: d.eui, fcnt: d.fcnt, t: d.t, fa: d.fa, ch: had, missing: had === "mqtt" ? "http" : "mqtt", delay: Number(d.fa) - Number(d.t), gw: d.gw ?? [], rssi: d.rssi ?? null, dn: d.dn ?? "", raw: d.raw ?? "", at: ch[had] ?? d.fa, createdAt: new Date(now) });
          } else res.capped = true;
        }
      }
      if (gaps.length) {
        await gp.bulkWrite(gaps.map((g) => ({ updateOne: { filter: { _id: g._id }, update: { $setOnInsert: g }, upsert: true } })) as never, { ordered: false });
        stored += gaps.length; res.archived += gaps.length;
      }
      await cs.bulkWrite([...hours].map(([hr, h]) => ({ updateOne: { filter: { _id: hr as never }, update: { $inc: { both: h.both, mqtt: h.mqtt, http: h.http, ...(feats.get(hr) ?? {}) }, $setOnInsert: { createdAt: new Date(hr) } }, upsert: true } })) as never, { ordered: false });
      // abia acum se marchează închise (dacă ceva a eșuat mai sus, se reiau): conținutul se aruncă, evidența rămâne pentru recunoașterea dublurilor
      await u.updateMany({ _id: { $in: docs.map((d) => d._id) } }, { $unset: { open: "", raw: "", gw: "", rssi: "", dn: "" } });
      res.closed += docs.length;
      if (docs.length < 2000) break;
    }
    return res;
  } finally {
    settling = false;
  }
}

export type ChannelReport = {
  hours: number;
  /** uplink-uri distincte în perioadă, închise (fără cele încă în așteptare) */
  total: number;
  both: number;
  onlyMqtt: number;
  onlyHttp: number;
  /** ce parte din toate uplink-urile a primit canalul (%), null fără date */
  mqttPct: number | null;
  httpPct: number | null;
  lastMqtt: number | null;
  lastHttp: number | null;
  /** încă în așteptare (nu a trecut timpul în care pot sosi pe celălalt canal) */
  pending: number;
  /** din «doar pe celălalt canal»: câte au ajuns totuși ÎNTÂRZIAT (după timpul de așteptare) pe canalul care le lipsea, și cu cât, în medie (minute) */
  lateMqtt: number; lateHttp: number; lateMqttAvgMin: number | null; lateHttpAvgMin: number | null;
  /** contoarele cu cele mai multe diferențe în perioadă */
  byDevice: { name: string; onlyMqtt: number; onlyHttp: number }[];
  /** de când se numără (momentul ultimei resetări), null = de la început */
  resetAt: number | null;
  /** setările de păstrare, pentru afișare */
  settleMinutes: number; gapsDays: number; gapsMax: number; gapsStored: number;
};
/** perioadele de comparație (ore): contoarele permanente se păstrează 90 de zile */
export const WINDOWS = [1, 6, 24, 168, 720];

/** devEUI → numele contorului, din lista de contoare (reținută 60 s). */
const nm = globalThis as unknown as { __upNames?: { at: number; gen: string; n: number; map: Map<string, string> } };
async function namesByEui(): Promise<Map<string, string>> {
  const st = await getStore();
  const c = nm.__upNames;
  if (c && c.gen === st.gen && c.n === st.cols.id.length && Date.now() - c.at < 60_000) return c.map;
  const map = new Map<string, string>();
  for (let i = 0; i < st.cols.id.length; i++) if (st.cols.eu[i]) map.set(st.cols.eu[i], st.cols.nm[i]);
  nm.__upNames = { at: Date.now(), gen: st.gen, n: st.cols.id.length, map };
  return map;
}

const cache = new Map<number, { at: number; v: ChannelReport }>();
/** Comparația canalelor pe ultimele `hours` ore (una din WINDOWS), din contoarele permanente. Reținută 5 s. */
export async function channelReport(hours: number): Promise<ChannelReport> {
  const h = WINDOWS.includes(hours) ? hours : 24;
  const hit = cache.get(h);
  if (hit && Date.now() - hit.at < 5000) return hit.v;
  const now = Date.now(), since = now - h * 3_600_000;
  const [cs, gp, up] = await Promise.all([col<Document>(CSTATS), col<Document>(GAPS), col<Document>(UPLINKS)]);
  const [rows, last, pending, stored, names, perDev, rst] = await Promise.all([
    cs.find({ _id: { $gte: hourStart(since) as never } }).toArray(),
    cs.findOne({ _id: "last" as never }),
    up.countDocuments({ open: true }),
    gp.estimatedDocumentCount(),
    namesByEui(),
    gp.aggregate([{ $match: { fa: { $gte: since } } }, { $group: { _id: { eui: "$eui", missing: "$missing" }, n: { $sum: 1 }, dn: { $first: "$dn" } } }], { allowDiskUse: true }).toArray(),
    cs.findOne({ _id: "reset" as never }),
  ]);
  let both = 0, onlyMqtt = 0, onlyHttp = 0, lateM = 0, lateH = 0, lateMsM = 0, lateMsH = 0;
  for (const r of rows) if (typeof r._id === "number") {
    both += Number(r.both) || 0; onlyMqtt += Number(r.mqtt) || 0; onlyHttp += Number(r.http) || 0;
    const l = (r.late ?? {}) as Record<string, number>, lm = (r.lateMs ?? {}) as Record<string, number>;
    lateM += Number(l.mqtt) || 0; lateH += Number(l.http) || 0; lateMsM += Number(lm.mqtt) || 0; lateMsH += Number(lm.http) || 0;
  }
  const total = both + onlyMqtt + onlyHttp;
  const dev = new Map<string, { name: string; onlyMqtt: number; onlyHttp: number }>();
  for (const d of perDev as { _id: { eui: string; missing: Channel }; n: number; dn?: string }[]) {
    const e = dev.get(d._id.eui) ?? { name: names.get(d._id.eui) ?? (d.dn ? d.dn : d._id.eui), onlyMqtt: 0, onlyHttp: 0 };
    // «doar MQTT» = a venit pe MQTT și lipsește de pe HTTP
    if (d._id.missing === "http") e.onlyMqtt += d.n; else e.onlyHttp += d.n;
    dev.set(d._id.eui, e);
  }
  const v: ChannelReport = {
    hours: h, total, both, onlyMqtt, onlyHttp,
    mqttPct: total ? Math.round(((both + onlyMqtt) / total) * 1000) / 10 : null,
    httpPct: total ? Math.round(((both + onlyHttp) / total) * 1000) / 10 : null,
    lastMqtt: typeof last?.mqtt === "number" ? last.mqtt : null, lastHttp: typeof last?.http === "number" ? last.http : null,
    resetAt: typeof rst?.at === "number" ? rst.at : null,
    pending, lateMqtt: lateM, lateHttp: lateH, lateMqttAvgMin: lateM ? Math.round(lateMsM / lateM / 6000) / 10 : null, lateHttpAvgMin: lateH ? Math.round(lateMsH / lateH / 6000) / 10 : null,
    byDevice: [...dev.values()].sort((a, b) => b.onlyMqtt + b.onlyHttp - (a.onlyMqtt + a.onlyHttp)).slice(0, 10),
    settleMinutes: Math.round((SETTLE_MS / 60_000) * 100) / 100, gapsDays: GAPS_DAYS, gapsMax: GAPS_MAX, gapsStored: stored,
  };
  cache.set(h, { at: Date.now(), v });
  return v;
}

/**
 * «Resetează comparația»: se numără de la zero, de acum. Șterge contoarele pe oră și arhiva mesajelor de pe un singur canal; uplink-urile încă «deschise» se închid FĂRĂ să se numere
 * (altfel ce a venit înainte de resetare s-ar număra după ea). Evidența scurtă a uplink-urilor RĂMÂNE: dublurile se recunosc în continuare și nu se prelucrează de două ori.
 */
export async function resetChannels(now: number = Date.now()): Promise<{ stats: number; gaps: number; closed: number }> {
  resetting = true;
  try {
    for (let i = 0; i < 100 && settling; i++) await new Promise((r) => setTimeout(r, 100)); // o închidere în curs se termină întâi
    await ensureIndexes();
    const [u, gp, cs] = await Promise.all([col<Document>(UPLINKS), col<Document>(GAPS), col<Document>(CSTATS)]);
    const [g, s, c] = await Promise.all([gp.deleteMany({}), cs.deleteMany({}), u.updateMany({ open: true }, { $unset: { open: "", raw: "", gw: "", rssi: "", dn: "" } })]);
    await cs.insertOne({ _id: "reset" as never, at: now });
    cache.clear();
    return { stats: s.deletedCount, gaps: g.deletedCount, closed: c.modifiedCount };
  } finally {
    resetting = false;
  }
}

export type GapRow = { key: string; name: string; eui: string; fcnt: number; /** ora mesajului (de la contor / rețea) */ t: number; /** ora la care a venit pe canalul care l-a primit */ at: number; /** întârzierea: sosire − ora mesajului (ms) */ delay: number; /** canalul care l-a primit */ had: Channel; /** canalul de pe care lipsește */ missing: Channel; gw: string[]; rssi: number | null };
export type GapPage = { total: number; skip: number; rows: GapRow[] };
/** Mesajele rămase pe un singur canal (salvate), cele mai noi primele; filtru după canalul de pe care lipsesc, după contor (nume sau devEUI) și după perioadă. */
export async function gapsPage(opt: { missing: Channel | null; q: string; hours: number; skip: number; limit: number }): Promise<GapPage> {
  const gp = await col<Document>(GAPS);
  const names = await namesByEui();
  const filter: Document = { fa: { $gte: Date.now() - Math.max(1, opt.hours) * 3_600_000 } };
  if (opt.missing) filter.missing = opt.missing;
  const q = opt.q.trim().toLowerCase();
  if (q) {
    const euis = [...names].filter(([, n]) => n.toLowerCase().includes(q)).map(([e]) => e).slice(0, 500);
    const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, (m) => "\\" + m), $options: "i" };
    filter.$or = [{ eui: { $in: euis } }, { dn: rx }, ...(/^[0-9a-f]{4,16}$/.test(q) ? [{ eui: { $regex: `^${q}` } }] : [])];
  }
  const skip = Math.max(0, Math.min(1_000_000, Math.floor(opt.skip) || 0)), limit = Math.max(1, Math.min(100, Math.floor(opt.limit) || 50));
  const [total, docs] = await Promise.all([gp.countDocuments(filter), gp.find(filter, { projection: { raw: 0 } }).sort({ fa: -1 }).skip(skip).limit(limit).toArray()]);
  return {
    total, skip,
    rows: docs.map((d) => ({ key: String(d._id), name: names.get(String(d.eui)) ?? (d.dn ? String(d.dn) : String(d.eui)), eui: String(d.eui), fcnt: Number(d.fcnt), t: Number(d.t), at: Number(d.at ?? d.fa), delay: Number(d.delay) || 0, had: d.ch as Channel, missing: d.missing as Channel, gw: (d.gw as string[]) ?? [], rssi: typeof d.rssi === "number" ? d.rssi : null })),
  };
}
/** Conținutul salvat al unui mesaj rămas pe un singur canal (formatat). */
export async function gapRaw(key: string): Promise<string | null> {
  const d = await (await col<Document>(GAPS)).findOne({ _id: key as never }, { projection: { raw: 1 } });
  if (!d) return null;
  const raw = String(d.raw ?? "");
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; }
}

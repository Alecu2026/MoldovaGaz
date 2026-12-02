import "server-only";
import { allowsMeter, scopeKey, type Viewer } from "../access";
import { gwPosition } from "../integration-uplink";
import { listAntennas } from "./antennas";
import type { Document } from "mongodb";
import type { IntegrationMsg } from "../integration";
import { distanceKm } from "../geo";
import { DAY, buildStats, dayOf, foldDays, type DayAgg, type Hit, type Stats, type StatQuery } from "../gateway-stats";
import { KM_EDGES, NO_QUERY, bandOf, passes, queryActive, queryString, type GwQuery } from "../gw-filter";
import { col } from "../mongo";
import { getStore } from "./meter-dataset";

/**
 * ANTENE (gateway-uri LoRaWAN) — ce antene ne-au trimis mesaje și ce contoare aude fiecare, din `rxInfo`-ul uplink-urilor primite prin integrare.
 *
 *  - `integration_gateways`: { _id: id antenă, name, la, lo (poziție validă în Moldova, altfel lipsesc), n: mesaje, first, last, rc: ultimele 20 de cereri }
 *  - `integration_gw_dev`: o pereche antenă × contor: { _id: "antenă|contor", g, m, n, nr, rs: suma RSSI, ss: suma SNR, last, rl, sl: ultimul RSSI / SNR }
 * Ora folosită peste tot este ora mesajului din rețea (`decodeTime`), nu ceasul antenei (unele antene au ceasul greșit cu zile).
 * Scrierea se face din procesul care golește cutia de intrare, ÎNAINTE ca mesajele să se șteargă; o eroare aici nu blochează aplicarea mesajelor.
 */
export const GATEWAYS = process.env.INTEGRATION_GATEWAYS_COLLECTION || "integration_gateways";
export const GW_DEV = process.env.INTEGRATION_GW_DEV_COLLECTION || "integration_gw_dev";
/** agregate pe (antenă, zi UTC): mesaje, sume RSSI / SNR, contoare-zile; ținute 400 de zile */
export const GW_DAY = process.env.INTEGRATION_GW_DAY_COLLECTION || "integration_gw_day";
const RECENT = 20;
const ONLINE_MS = 3_600_000; // activă: a auzit ceva în ultima oră
const SLOW_MS = 24 * 3_600_000; // lentă: în ultimele 24 h; mai mult = offline

export type Recent = { m: string; t: number; rssi: number | null; snr: number | null; p: number | null; ie: string | null };
type InDoc = { id: string; at: number; m: IntegrationMsg };

let indexed = false;
async function ensureIndexes(): Promise<void> {
  if (indexed) return;
  const dev = await col<Document>(GW_DEV);
  const day = await col<Document>(GW_DAY);
  await Promise.all([dev.createIndex({ g: 1 }), dev.createIndex({ m: 1 }), dev.createIndex({ last: 1 }), day.createIndex({ d: 1 }), day.createIndex({ createdAt: 1 }, { expireAfterSeconds: 400 * 86_400 })]);
  indexed = true;
}

/** Apelat de procesul care golește cutia: un lot de mesaje → o scriere în bloc pe antene și una pe perechile antenă × contor. */
export async function recordGateways(docs: InDoc[], now: number): Promise<void> {
  type G = { name: string; la: number | null; lo: number | null; n: number; last: number; first: number; recent: Recent[] };
  type P = { g: string; m: string; n: number; nr: number; rs: number; ss: number; ns: number; last: number; rl: number | null; sl: number | null };
  const gws = new Map<string, G>(), pairs = new Map<string, P>();
  const hitsAll: Hit[] = [];
  for (const d of docs) {
    const hits = d.m.gws;
    if (!hits?.length) continue;
    const t = Math.min(now, d.m.pulse?.t ?? Math.max(0, ...Object.values(d.m.tel).map((x) => x.t)) ?? d.at) || d.at;
    const ie = d.m.tel.ieType?.v ?? null;
    for (const h of hits) {
      let g = gws.get(h.id);
      if (!g) gws.set(h.id, (g = { name: h.name, la: h.la, lo: h.lo, n: 0, last: 0, first: t, recent: [] }));
      g.n++;
      g.last = Math.max(g.last, t);
      g.first = Math.min(g.first, t);
      if (h.la !== null) { g.la = h.la; g.lo = h.lo; }
      g.recent.push({ m: d.id, t, rssi: h.rssi, snr: h.snr, p: d.m.pulse?.v ?? null, ie });
      hitsAll.push({ g: h.id, m: d.id, t, rssi: h.rssi, snr: h.snr });
      const k = `${h.id}|${d.id}`;
      let p = pairs.get(k);
      if (!p) pairs.set(k, (p = { g: h.id, m: d.id, n: 0, nr: 0, rs: 0, ss: 0, ns: 0, last: 0, rl: null, sl: null }));
      p.n++;
      if (h.rssi !== null) { p.nr++; p.rs += h.rssi; }
      if (h.snr !== null) { p.ns++; p.ss += h.snr; }
      if (t >= p.last) { p.last = t; p.rl = h.rssi; p.sl = h.snr; }
    }
  }
  if (!gws.size) return;
  await ensureIndexes();
  // zilele deja numărate pentru fiecare pereche (ca un contor să se numere o singură dată pe zi la o antenă)
  const pairKeys = [...pairs.keys()];
  const ldMap = new Map<string, number>();
  const devColl = await col<Document>(GW_DEV);
  for (let i = 0; i < pairKeys.length; i += 1000) {
    for (const x of await devColl.find({ _id: { $in: pairKeys.slice(i, i + 1000) } as never }, { projection: { ld: 1 } }).toArray()) if (typeof x.ld === "number") ldMap.set(String(x._id), x.ld);
  }
  const { days, pairLd } = foldDays(hitsAll, ldMap);
  await (await col<Document>(GW_DAY)).bulkWrite(
    [...days].map(([k, a]) => ({ updateOne: { filter: { _id: k as never }, update: { $inc: { n: a.n, nr: a.nr, rs: a.rs, ns: a.ns, ss: a.ss, dv: a.dv }, $set: { g: a.g, d: a.d }, $setOnInsert: { createdAt: new Date(now) } }, upsert: true } })) as never,
    { ordered: false },
  );
  await (await col<Document>(GATEWAYS)).bulkWrite(
    [...gws].map(([id, g]) => {
      g.recent.sort((a, b) => a.t - b.t);
      const set: Document = { name: g.name };
      if (g.la !== null) { set.la = g.la; set.lo = g.lo; }
      return { updateOne: { filter: { _id: id as never }, update: { $inc: { n: g.n }, $max: { last: g.last }, $min: { first: g.first }, $set: set, $push: { rc: { $each: g.recent.slice(-RECENT), $slice: -RECENT } } }, upsert: true } };
    }) as never,
    { ordered: false },
  );
  await (await col<Document>(GW_DEV)).bulkWrite(
    [...pairs].map(([k, p]) => ({
      updateOne: {
        filter: { _id: k as never },
        update: { $inc: { n: p.n, nr: p.nr, rs: p.rs, ss: p.ss, ns: p.ns }, $max: { last: p.last, ...(pairLd.has(k) ? { ld: pairLd.get(k) } : {}) }, $set: { g: p.g, m: p.m, ...(p.rl !== null ? { rl: p.rl } : {}), ...(p.sl !== null ? { sl: p.sl } : {}) } },
        upsert: true,
      },
    })) as never,
    { ordered: false },
  );
}

/* ───────── citire ───────── */
const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;

export type GwState = "on" | "slow" | "off";
export type GwRow = { id: string; name: string; la: number | null; lo: number | null; n: number; last: number; state: GwState; devices: number; primary: number; exclusive: number; rssi: number | null; snr: number | null; /** doar în lista de antene din SCADA: încă n-a trimis niciun mesaj la noi */ silent?: boolean };
export type GwSummary = { total: number; located: number; on: number; slow: number; off: number; rows: GwRow[]; at: number };

const stateOf = (last: number, now: number): GwState => (now - last < ONLINE_MS ? "on" : now - last < SLOW_MS ? "slow" : "off");

type Pair = { g: string; m: string; n: number; nr: number; rs: number; ns: number; ss: number; last: number; rl?: number; sl?: number };
/** o pereche antenă × contor în memorie: `mi` = poziția contorului în lista de contoare (-1 = necunoscut), `km` = distanța antenă ↔ contor, calculată O SINGURĂ DATĂ */
type PairRow = Pair & { mi: number; km: number | null };
type PairIdx = { at: number; full: number; wm: number; sig: string; rows: Map<string, PairRow>; list: PairRow[]; byG: Map<string, PairRow[]> };
const g0 = globalThis as unknown as { __gwSum?: { at: number; v: GwSummary }; __gwIdx?: { gen: string; n: number; map: Map<string, number> }; __gwPx?: PairIdx; __gwPxBusy?: Promise<PairIdx> | null };

async function meterIndex() {
  const store = await getStore();
  if (!g0.__gwIdx || g0.__gwIdx.gen !== store.gen || g0.__gwIdx.n !== store.cols.id.length) {
    const map = new Map<string, number>();
    store.cols.id.forEach((id, i) => map.set(id, i));
    g0.__gwIdx = { gen: store.gen, n: store.cols.id.length, map };
  }
  return { c: store.cols, map: g0.__gwIdx.map, gen: store.gen, dict: store.dict };
}

/** Distanța antenă ↔ contor (km), sau null când lipsește poziția uneia. */
function kmBetween(gw: { la: number | null; lo: number | null } | undefined, c: { la: ArrayLike<number | null>; lo: ArrayLike<number | null> }, i: number | undefined): number | null {
  if (!gw || gw.la === null || gw.lo === null || i === undefined) return null;
  const la = c.la[i], lo = c.lo[i];
  return la !== null && lo !== null && Number.isFinite(la) && Number.isFinite(lo) ? r2(distanceKm(gw.la, gw.lo, la, lo)) : null;
}

/**
 * INDEXUL PERECHILOR (antenă × contor) în memorie — baza tuturor citirilor de mai jos (listă, detalii, filtre, statistici):
 *  - prima dată se citește tot (o singură dată); apoi doar perechile cu `last` mai nou decât ultima citire (index pe `last`), adică ce a venit de atunci, și se îmbină (incremental);
 *    o citire completă la fiecare 5 minute prinde mesajele întârziate (cu ora mai veche decât ultima citire) și orice schimbare de poziții;
 *  - distanța `km` a fiecărei perechi se calculează când intră în index (și din nou doar dacă se schimbă lista de contoare sau pozițiile antenelor), deci un filtru pe rază înseamnă
 *    doar comparații, fără baza de date și fără trigonometrie;
 *  - reîmprospătarea se face în fundal: o cerere primește imediat indexul (cel mult 15 s vechi) și nu așteaptă citirea.
 */
const FRESH_MS = 15_000, FULL_MS = 5 * 60_000;
async function refreshPairs(): Promise<PairIdx> {
  const prev = g0.__gwPx, now = Date.now();
  const [gdocs, idx] = await Promise.all([(await col<Document>(GATEWAYS)).find({}, { projection: { la: 1, lo: 1 } }).toArray(), meterIndex()]);
  const loc = new Map<string, { la: number | null; lo: number | null }>();
  for (const d of gdocs) loc.set(String(d._id), { la: typeof d.la === "number" ? d.la : null, lo: typeof d.lo === "number" ? d.lo : null });
  const sig = `${idx.gen}|${idx.c.id.length}|${[...loc].map(([id, l]) => `${id}:${l.la},${l.lo}`).join(";")}`;
  const full = !prev || prev.sig !== sig || now - prev.full > FULL_MS;
  const docs = (await (await col<Pair>(GW_DEV)).find(full || !prev ? {} : { last: { $gte: prev.wm } }, { projection: { g: 1, m: 1, n: 1, nr: 1, rs: 1, ns: 1, ss: 1, last: 1, rl: 1, sl: 1 } }).toArray()) as unknown as (Pair & { _id: unknown })[];
  const rows = full || !prev ? new Map<string, PairRow>() : prev.rows;
  let wm = full || !prev ? 0 : prev.wm;
  for (const d of docs) {
    const mi = idx.map.get(d.m) ?? -1;
    rows.set(String(d._id), { g: d.g, m: d.m, n: d.n, nr: d.nr, rs: d.rs, ns: d.ns, ss: d.ss, last: d.last, rl: d.rl, sl: d.sl, mi, km: kmBetween(loc.get(d.g), idx.c, mi >= 0 ? mi : undefined) });
    if (d.last > wm) wm = d.last;
  }
  let list = prev?.list ?? [], byG = prev?.byG ?? new Map<string, PairRow[]>();
  if (full || docs.length > 0 || !prev) {
    list = [...rows.values()];
    byG = new Map();
    for (const p of list) { const a = byG.get(p.g); if (a) a.push(p); else byG.set(p.g, [p]); }
  }
  return { at: Date.now(), full: full || !prev ? now : prev.full, wm, sig, rows, list, byG };
}
async function pairIndex(): Promise<PairIdx> {
  const cur = g0.__gwPx, now = Date.now();
  if (cur && now - cur.at < FRESH_MS) return cur;
  if (!g0.__gwPxBusy) {
    const p = refreshPairs().then((v) => { g0.__gwPx = v; return v; });
    g0.__gwPxBusy = p;
    void p.then(() => undefined, () => undefined).then(() => { g0.__gwPxBusy = null; });
  }
  return cur ?? g0.__gwPxBusy; // cu un index mai vechi la îndemână, nu se așteaptă citirea
}

/** Lista antenelor cu eficiența fiecăreia. Se reține 15 s (un singur calcul pentru toți utilizatorii). */
export async function gatewaySummary(): Promise<GwSummary> {
  const now = Date.now();
  if (g0.__gwSum && now - g0.__gwSum.at < 15_000) return g0.__gwSum.v;
  const [gdocs, px] = await Promise.all([gatewayDocs(), pairIndex()]);
  const v = summarize(gdocs, px.list, now);
  g0.__gwSum = { at: now, v };
  return v;
}
const gatewayDocs = async () => (await col<Document>(GATEWAYS)).find({}, { projection: { rc: 0 } }).toArray();
const totalsOf = (rows: GwRow[], at: number): GwSummary => ({ total: rows.length, located: rows.filter((r) => r.la !== null).length, on: rows.filter((r) => r.state === "on").length, slow: rows.filter((r) => r.state === "slow").length, off: rows.filter((r) => r.state === "off").length, rows, at });
function summarize(gdocs: Document[], pdocs: PairRow[], now: number): GwSummary {
  // pentru fiecare contor: antena cu cel mai bun semnal mediu și câte antene îl aud
  const best = new Map<string, { g: string; r: number; k: number }>();
  const heard = new Map<string, number>();
  for (const p of pdocs) {
    heard.set(p.m, (heard.get(p.m) ?? 0) + 1);
    const r = p.nr > 0 ? p.rs / p.nr : -999;
    const b = best.get(p.m);
    if (!b || r > b.r) best.set(p.m, { g: p.g, r, k: 0 });
  }
  const acc = new Map<string, { devices: number; primary: number; exclusive: number; rs: number; nr: number; ss: number; ns: number }>();
  for (const p of pdocs) {
    let a = acc.get(p.g);
    if (!a) acc.set(p.g, (a = { devices: 0, primary: 0, exclusive: 0, rs: 0, nr: 0, ss: 0, ns: 0 }));
    a.devices++;
    if (best.get(p.m)?.g === p.g) a.primary++;
    if (heard.get(p.m) === 1) a.exclusive++;
    a.rs += p.rs ?? 0; a.nr += p.nr ?? 0; a.ss += p.ss ?? 0; a.ns += p.ns ?? 0;
  }
  const rows: GwRow[] = gdocs.map((d) => {
    const a = acc.get(String(d._id));
    const last = Number(d.last) || 0;
    return {
      id: String(d._id), name: String(d.name ?? d._id), la: typeof d.la === "number" ? d.la : null, lo: typeof d.lo === "number" ? d.lo : null,
      n: Number(d.n) || 0, last, state: stateOf(last, now), devices: a?.devices ?? 0, primary: a?.primary ?? 0, exclusive: a?.exclusive ?? 0,
      rssi: a && a.nr ? r1(a.rs / a.nr) : null, snr: a && a.ns ? r1(a.ss / a.ns) : null,
    };
  });
  rows.sort((a, b) => b.devices - a.devices);
  return totalsOf(rows, now);
}

/** Perechile antenă × contor pe care le poate vedea contul: toate pentru cine are toate filialele; altfel doar contoarele din zona lui (filială / oraș). */
async function pairFilter(v?: Viewer): Promise<((p: PairRow) => boolean) | null> {
  if (!v || scopeKey(v) === "") return null;
  const { c, dict } = await meterIndex();
  const verdict = new Map<string, boolean>();
  return (p) => {
    if (p.mi < 0) return false; // contor necunoscut: nu i se poate stabili zona
    const br = c.br[p.mi], ct = c.ct[p.mi], k = `${br}|${ct}`;
    let ok = verdict.get(k);
    if (ok === undefined) { ok = allowsMeter(v, br >= 0 ? dict.br[br] : "", ct >= 0 ? dict.ct[ct] : ""); verdict.set(k, ok); }
    return ok;
  };
}

/**
 * Lista antenelor pentru HARTĂ, aceeași pentru toți cei care văd antenele: cele din mesajele primite la noi plus cele care există doar în lista de antene din SCADA (n-au trimis încă nimic:
 * marcate `silent`). Pentru un cont limitat pe zonă, numărătorile și semnalul se calculează doar din contoarele zonei lui.
 */
export async function mapSummary(v?: Viewer): Promise<GwSummary> {
  const keep = await pairFilter(v);
  let base: GwSummary;
  if (!keep) base = await gatewaySummary();
  else { const [gdocs, px] = await Promise.all([gatewayDocs(), pairIndex()]); base = summarize(gdocs, px.list.filter(keep), Date.now()); }
  const known = new Set(base.rows.map((r) => r.id.toLowerCase()));
  let extra: GwRow[] = [];
  try {
    extra = (await listAntennas()).rows.filter((r) => !known.has(r.id.toLowerCase())).map((r) => {
      const pos = gwPosition(r.latitude, r.longitude); // coordonatele din SCADA în afara Moldovei (greșite) nu se pun pe hartă
      return { id: r.id, name: r.name || r.id, la: pos ? pos[0] : null, lo: pos ? pos[1] : null, n: 0, last: r.last ?? 0, state: r.state, devices: 0, primary: 0, exclusive: 0, rssi: null, snr: null, silent: true };
    });
  } catch (e) {
    console.error("[gateways] lista de antene din SCADA nu s-a putut citi:", (e as Error).message);
  }
  return extra.length ? totalsOf([...base.rows, ...extra], base.at) : base;
}

const matchCache = new Map<string, { list: PairRow[]; v: Record<string, number> }>();
/** Câte contoare din filtru (rază + perioadă) are fiecare antenă. Antenele fără niciun contor în filtru lipsesc din rezultat. Un singur parcurs prin index (~câteva ms); reținut cât timp indexul nu se schimbă. */
export async function gatewayMatches(q: GwQuery, v?: Viewer): Promise<Record<string, number>> {
  const key = `${v ? scopeKey(v) : ""}|${queryString(q)}`;
  const px = await pairIndex();
  const keep = await pairFilter(v);
  const hit = matchCache.get(key);
  if (hit && hit.list === px.list) return hit.v;
  const out: Record<string, number> = {};
  for (const p of px.list) if ((!keep || keep(p)) && passes(q, p.km, p.last)) out[p.g] = (out[p.g] ?? 0) + 1;
  matchCache.set(key, { list: px.list, v: out });
  if (matchCache.size > 60) matchCache.delete(matchCache.keys().next().value as string);
  return out;
}

const statCache = new Map<string, { at: number; v: Stats }>();
/** Eficiența antenelor pe o perioadă (pe zile): vezi lib/gateway-stats.ts. Contoarele auzite = perechile antenă × contor cu ultimul moment în perioadă. Reținut 15 s. */
export async function gatewayStats(q: StatQuery): Promise<Stats> {
  const key = JSON.stringify(q);
  const hit = statCache.get(key);
  if (hit && Date.now() - hit.at < 15_000) return hit.v;
  const sum = await gatewaySummary();
  // contoarele auzite = perechile al căror ultim mesaj cade în perioadă (până la sfârșitul ultimei zile) și, când raza e restrânsă, aflate în rază
  const pf = q.from, pt = dayOf(Math.max(q.from, q.to)) + DAY - 1;
  const rq: GwQuery = { kmin: q.kmin ?? 0, kmax: q.kmax ?? null, pf, pt };
  const [dayDocs, devicesIn] = await Promise.all([
    (await col<Document>(GW_DAY)).find({ d: { $gte: dayOf(Math.min(q.from, q.to)), $lte: dayOf(Math.max(q.from, q.to)) } }).toArray(),
    gatewayMatches(rq).then((o) => new Map(Object.entries(o))),
  ]);
  const v = buildStats(sum.rows, dayDocs as unknown as DayAgg[], devicesIn, q);
  statCache.set(key, { at: Date.now(), v });
  if (statCache.size > 40) statCache.delete(statCache.keys().next().value as string);
  return v;
}

export type GwDevice = { id: string; name: string; branch: string | null; la: number | null; lo: number | null; km: number | null; rssi: number | null; snr: number | null; n: number; last: number; ts: number; volume: number | null };
/** Tablouri paralele (fără obiecte): coordonate la ~1 m și RSSI întreg (0 = necunoscut). 10 000 de contoare ≈ 250 KB brut, mult mai puțin comprimat. */
export type GwLines = { la: number[]; lo: number[]; rs: number[] };
export const MAX_LINES = 10_000;

export type GwDetail = {
  gateway: GwRow; devicesTotal: number;
  /** câte dintre ele trec de filtru (rază + perioadă); fără filtru = devicesTotal */
  devicesIn: number;
  /** contoare pe grupe de distanță (KM_EDGES), doar cele care trec de perioadă (raza nu se aplică aici: graficul arată toată distribuția) + câte nu au distanță cunoscută */
  bands: number[]; bandsUnknown: number;
  recent: (Recent & { name: string })[];
  nearest: GwDevice | null; farthest: GwDevice | null; strongest: GwDevice | null; weakest: GwDevice | null;
  /** liniile de pe hartă: contoarele cu coordonate, cele mai apropiate primele, în tablouri paralele compacte (cel mult MAX_LINES; `linesTotal` = câte au poziție în total) */
  lines: GwLines; linesTotal: number;
  /** TOATE contoarele auzite de antenă (și cele fără coordonate), cele mai recente întâi, cel mult 3000 (pentru popup-ul din Grafice) */
  list: GwDevice[];
};

/** Tablourile pentru linii din contoarele cu poziție, deja sortate după distanță (cele mai apropiate primele). */
function linesOf(byKm: GwDevice[]): GwLines {
  const n = Math.min(byKm.length, MAX_LINES), la = new Array<number>(n), lo = new Array<number>(n), rs = new Array<number>(n);
  for (let i = 0; i < n; i++) { const d = byKm[i]; la[i] = Math.round((d.la as number) * 1e5) / 1e5; lo[i] = Math.round((d.lo as number) * 1e5) / 1e5; rs[i] = d.rssi === null ? 0 : Math.round(d.rssi); }
  return { la, lo, rs };
}

/** `lite` = pentru hartă: fără lista completă a contoarelor (`list`), doar ce trebuie ca să se deseneze antena și liniile ei. */
export async function gatewayDetail(id: string, lite = false, q: GwQuery = NO_QUERY, v?: Viewer): Promise<GwDetail | null> {
  const [sum, gdoc, px, idx] = await Promise.all([
    v ? mapSummary(v) : gatewaySummary(),
    (await col<Document>(GATEWAYS)).findOne({ _id: id as never }, { projection: { rc: 1 } }),
    pairIndex(),
    meterIndex(),
  ]);
  const keep = await pairFilter(v);
  const pairs = keep ? (px.byG.get(id) ?? []).filter(keep) : px.byG.get(id) ?? [];
  const row = sum.rows.find((r) => r.id === id);
  if (!row || (!gdoc && !row.silent)) return null; // antenă doar în lista din SCADA: fișă goală (încă n-a trimis nimic la noi)
  const { c } = idx;
  const devices: GwDevice[] = pairs.map((p) => {
    const i = p.mi >= 0 ? p.mi : undefined;
    // coordonate lipsă în listă = NaN: se tratează ca «fără poziție» (altfel contorul ar intra în clasament cu distanță NaN și n-ar avea linie pe hartă)
    const la = i !== undefined && Number.isFinite(c.la[i]) ? c.la[i] : null, lo = i !== undefined && Number.isFinite(c.lo[i]) ? c.lo[i] : null;
    const kmv = p.km;
    return {
      id: p.m, name: i !== undefined ? c.nm[i] : p.m, branch: null, la, lo, km: kmv,
      rssi: p.nr ? r1(p.rs / p.nr) : typeof p.rl === "number" ? p.rl : null, snr: p.ns ? r1(p.ss / p.ns) : null,
      n: p.n, last: p.last, ts: i !== undefined ? c.ts[i] : 0, volume: i !== undefined ? c.val[i] : null,
    };
  });
  // filtrul (rază + perioadă) se aplică la tot ce se desenează și se numără; `devicesTotal` rămâne totalul
  const all = devices;
  const inF = queryActive(q) ? all.filter((d) => passes(q, d.km, d.last)) : all;
  const bands = new Array<number>(KM_EDGES.length + 1).fill(0);
  let bandsUnknown = 0;
  const pq: GwQuery = { ...q, kmin: 0, kmax: null };
  for (const d of all) { if (!passes(pq, d.km, d.last)) continue; if (d.km === null) bandsUnknown++; else bands[bandOf(d.km)]++; }
  const withKm = inF.filter((d) => d.km !== null);
  const byKm = [...withKm].sort((a, b) => (a.km as number) - (b.km as number));
  const withRssi = inF.filter((d) => d.rssi !== null).sort((a, b) => (b.rssi as number) - (a.rssi as number));
  const names = new Map(devices.map((d) => [d.id, d.name]));
  const recent = ((gdoc?.rc as Recent[] | undefined) ?? []).filter((x) => !keep || names.has(x.m)).reverse().map((x) => ({ ...x, name: names.get(x.m) ?? x.m }));
  return {
    gateway: row, devicesTotal: all.length, devicesIn: inF.length, bands, bandsUnknown, recent,
    nearest: byKm[0] ?? null, farthest: byKm.length ? byKm[byKm.length - 1] : null,
    strongest: withRssi[0] ?? null, weakest: withRssi.length ? withRssi[withRssi.length - 1] : null,
    lines: linesOf(byKm), linesTotal: byKm.length,
    list: lite ? [] : [...inF].sort((a, b) => b.last - a.last).slice(0, 3000),
  };
}

export type DevGateway = { id: string; name: string; la: number | null; lo: number | null; km: number | null; rssi: number | null; snr: number | null; n: number; last: number; state: GwState; primary: boolean };

/** Antenele care aud un contor, cu cea mai bună marcată „principală”. */
export async function deviceGateways(meterId: string): Promise<DevGateway[]> {
  const [sum, pairs, idx] = await Promise.all([gatewaySummary(), (await col<Pair>(GW_DEV)).find({ m: meterId } as never).toArray() as Promise<Pair[]>, meterIndex()]);
  const i = idx.map.get(meterId);
  const mla = i !== undefined ? idx.c.la[i] : null, mlo = i !== undefined ? idx.c.lo[i] : null;
  const by = new Map(sum.rows.map((r) => [r.id, r]));
  const out: DevGateway[] = pairs.map((p) => {
    const g = by.get(p.g);
    const kmv = g && g.la !== null && g.lo !== null && mla !== null && mlo !== null ? r2(distanceKm(g.la, g.lo, mla, mlo)) : null;
    return { id: p.g, name: g?.name ?? p.g, la: g?.la ?? null, lo: g?.lo ?? null, km: kmv, rssi: p.nr ? r1(p.rs / p.nr) : null, snr: p.ns ? r1(p.ss / p.ns) : null, n: p.n, last: p.last, state: g?.state ?? "off", primary: false };
  });
  out.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999) || b.n - a.n);
  if (out.length) out[0].primary = true;
  return out;
}

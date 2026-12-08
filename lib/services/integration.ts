import "server-only";
import type { Document, ObjectId } from "mongodb";
import { appendReadingsFor } from "../meter-readings";
import { saveHours, type HourPoint } from "../meter-hours";
import { SETTINGS_COLLECTION, litresOf, mergeDerive, mergeMsgs, parseMessage, type IntegrationMsg, type MeterDocIng, type MeterSetting } from "../integration";
import { nameKey, uplinkVia } from "../integration-uplink";
import { COLLECTIONS, col, getDb } from "../mongo";
import { trackCounters } from "./counters";
import { recordGateways } from "./gateways";
import { bumpMeterEpoch, getStore } from "./meter-dataset";
import { coalescer } from "../coalesce";
import { noteAccept, noteArrival, noteError, noteInflight } from "./minutes";
import { enqueueLate, enqueueTrack, knownUplinks, noteArrivals, rememberUplinks, settleUplinks, trackOf, type Channel, type UplinkTrack } from "./uplinks";

/**
 * INTEGRARE — primirea mesajelor de contor direct de la rețeaua LoRaWAN / antene, FĂRĂ să se piardă niciunul.
 *
 *  1. `accept`: mesajele validate se salvează DURABIL într-o „cutie de intrare” (colecția `integration_inbox`, scriere cu jurnal) și abia APOI se răspunde „primit”.
 *     Dacă salvarea eșuează, nu se răspunde cu succes ⇒ expeditorul reîncearcă. Dacă cutia e prea plină, se răspunde 503 + Retry-After (presiune înapoi, nu pierdere).
 *  2. Un proces de fundal (pornit din instrumentation.ts) golește cutia în pachete: îmbină mesajele aceluiași contor în ordinea sosirii, le aplică pe `meters`
 *     (aceeași derivare ca la sincronizarea din SCADA), adaugă citirea în istoricul propriu (`meter_readings`) și abia apoi șterge mesajele din cutie.
 *  3. Aplicarea e IDEMPOTENTĂ (telemetria cu momentul cel mai nou câștigă, citirile se adaugă doar dacă sunt mai noi, același conținut nu se rescrie): dacă serverul
 *     cade între aplicare și ștergere, mesajele se aplică din nou la repornire fără efecte duble. Ce nu se poate aplica (eroare de date) merge în `integration_dead`,
 *     nu blochează restul. Eroare de bază de date ⇒ pauză cu întârziere crescătoare, mesajele rămân în cutie.
 */
export const INBOX = process.env.INTEGRATION_INBOX_COLLECTION || "integration_inbox";
export const DEAD = process.env.INTEGRATION_DEAD_COLLECTION || "integration_dead";
/** tot ce nu se potrivește cu formatul de contor (sau contorul nu se cunoaște), păstrat pentru procesare ulterioară */
export const RAW = process.env.INTEGRATION_RAW_COLLECTION || "integration_raw";
const RAW_MAX_CHARS = 256 * 1024;
/** evidența contoarelor care au trimis date prin integrare: { _id: contor, n: câte mesaje, last: ultimul moment, name } */
export const SEEN = process.env.INTEGRATION_SEEN_COLLECTION || "integration_seen";
const MAX_INBOX = Number(process.env.INTEGRATION_MAX_INBOX) > 0 ? Number(process.env.INTEGRATION_MAX_INBOX) : 500_000;
const BATCH = 1000;
const IDLE_MS = 250;

type InboxDoc = { _id: ObjectId; id: string; at: number; m: IntegrationMsg };
type Ev = { at: number; id: string; name: string; status: string };
type State = {
  started: boolean; running: boolean; reprocessing: boolean; timer: ReturnType<typeof setTimeout> | null; failDelay: number; lastError: string | null;
  received: number; rejected: number; kept: number; processed: number; created: number; updated: number; unchanged: number; dead: number; busy: number; errors: number;
  /** mesaje primite pe canale (după rută / antet / format) și uplink-uri primite a doua oară (celălalt canal sau reîncercate): salvate în evidență, neprelucrate încă o dată */
  rxMqtt: number; rxHttp: number; duplicates: number;
  sec: Map<number, { rx: number; ok: number; mq: number; ht: number }>; events: Ev[]; lastBatch: { n: number; ms: number; at: number } | null; batchMs: number[];
  /** cât a durat primirea unei cereri (de la intrare în `accept` până la răspuns), ultimele 200, în ms: de asta depinde cât așteaptă expeditorul */
  accMs: number[];
  depth: { at: number; n: number }; maps: { gen: string; n: number; names: Map<string, string>; euis: Map<string, string>; keys: Map<string, string | null> } | null; indexed: boolean;
};
const g = globalThis as unknown as { __integ?: State };
function st(): State {
  return (g.__integ ??= {
    started: false, running: false, reprocessing: false, timer: null, failDelay: 0, lastError: null,
    received: 0, rejected: 0, kept: 0, processed: 0, created: 0, updated: 0, unchanged: 0, dead: 0, busy: 0, errors: 0, rxMqtt: 0, rxHttp: 0, duplicates: 0,
    sec: new Map(), events: [], lastBatch: null, batchMs: [], accMs: [], depth: { at: 0, n: 0 }, maps: null, indexed: false,
  });
}
const bucket = (s: State, now: number) => {
  const k = Math.floor(now / 1000);
  let b = s.sec.get(k);
  if (!b) {
    b = { rx: 0, ok: 0, mq: 0, ht: 0 };
    s.sec.set(k, b);
    if (s.sec.size > 180) for (const x of s.sec.keys()) if (x < k - 150) s.sec.delete(x);
  }
  return b;
};
const pushEv = (s: State, e: Ev) => {
  s.events.push(e);
  if (s.events.length > 100) s.events.splice(0, s.events.length - 100);
};

/* ───────── identificarea contorului: id din UUID, sau după nume / devEUI ───────── */
type Resolver = { byName: (n: string) => string | null; byEui: (e: string) => string | null; byKey: (k: string) => string | null };
type ResMaps = { names: Map<string, string>; euis: Map<string, string>; keys: Map<string, string | null> };
const rg = globalThis as unknown as { __integRes?: { at: number; maps: ResMaps | null; loading: Promise<void> | null } };
const RES_TTL_MS = 60_000;
/** Nume / devEUI / „model_serie_an” → id, citite DOAR cu câmpurile necesare (≈1 s la 75.000 de contoare), reîmprospătate la un minut; doar prima dată se așteaptă. */
async function loadResMaps(): Promise<ResMaps> {
  const names = new Map<string, string>(), euis = new Map<string, string>(), keys = new Map<string, string | null>();
  const coll = await col<Document>(COLLECTIONS.meters);
  for await (const d of coll.find({}, { projection: { "s.n": 1, "s.e": 1 } }).batchSize(5000)) {
    const id = String(d._id), n = typeof d.s?.n === "string" ? d.s.n : "", e = typeof d.s?.e === "string" ? d.s.e : "";
    if (n) names.set(n, id);
    if (e) euis.set(e, id);
    const k = nameKey(n);
    if (k) keys.set(k, keys.has(k) ? null : id); // același model_serie_an la mai multe dispozitive ⇒ ambiguu, nu se folosește
  }
  return { names, euis, keys };
}
async function resolver(): Promise<Resolver> {
  const r = (rg.__integRes ??= { at: 0, maps: null, loading: null });
  if ((!r.maps || Date.now() - r.at > RES_TTL_MS) && !r.loading) {
    r.loading = loadResMaps().then((m) => { r.maps = m; r.at = Date.now(); }).finally(() => { r.loading = null; });
    r.loading.catch(() => undefined);
  }
  if (!r.maps) await r.loading;
  const m = r.maps as ResMaps;
  return { byName: (n) => m.names.get(n) ?? null, byEui: (e) => m.euis.get(e) ?? null, byKey: (k) => m.keys.get(k) ?? null };
}

/** Contorul unui mesaj: id (UUID) → devEUI (cel mai sigur) → nume exact → „model_serie_an”. null = necunoscut. */
const resolveId = (msg: IntegrationMsg, r: Resolver | null): string | null =>
  msg.id ?? (r ? (msg.eui && r.byEui(msg.eui)) || (msg.name && r.byName(msg.name)) || (msg.nameKey && r.byKey(msg.nameKey)) || null : null);

/**
 * `accepted` = TOATE mesajele primite (toate sunt salvate durabil: de aplicat, dubluri sau păstrate pentru mai târziu); `kept` e mereu 0 în răspuns, iar cele păstrate pentru procesare ulterioară
 * (contor necunoscut, alt format) se numără în `later`. Altfel un expeditor care reîncearcă tot ce nu e «acceptat» se blochează pe un singur mesaj necunoscut și nu mai trimite nimic după el
 * (s-a întâmplat 2026-12-08: coada expeditorului a stat ~6 h). `duplicates` = uplink-uri primite deja (pe celălalt canal sau reîncercate): salvate în evidența canalelor, neprelucrate încă o dată.
 */
export type AcceptResult = { received: number; accepted: number; kept: 0; later?: number; duplicates?: number; reasons?: string[] };
export class BusyError extends Error {
  constructor(public retryAfter: number) { super("cutia de intrare e plină"); }
}

async function depth(): Promise<number> {
  const s = st(), now = Date.now();
  if (now - s.depth.at < 1000) return s.depth.n;
  const n = await (await col(INBOX)).estimatedDocumentCount();
  s.depth = { at: now, n };
  return n;
}

/** Un element păstrat pentru procesare ulterioară: conținutul original (tăiat dacă e foarte mare) și motivul. */
function keptDoc(raw: unknown, reason: string, at: number): { at: number; reason: string; raw: unknown; truncated?: true } {
  let body: unknown = raw;
  let truncated = false;
  try {
    const t = typeof raw === "string" ? raw : JSON.stringify(raw);
    if (t !== undefined && t.length > RAW_MAX_CHARS) { body = t.slice(0, RAW_MAX_CHARS); truncated = true; }
  } catch {
    body = String(raw).slice(0, RAW_MAX_CHARS);
    truncated = true;
  }
  return { at, reason, raw: body, ...(truncated ? { truncated: true as const } : {}) };
}

/**
 * Salvează DURABIL tot ce a primit. Mesajele valide merg în cutia de intrare (se aplică pe contoare); orice altceva (alt format, contor necunoscut, text) se păstrează
 * în `integration_raw`, cu motivul, pentru procesare ulterioară — nu se refuză. Aruncă (⇒ fără răspuns de succes) doar dacă salvarea eșuează sau cutia e plină.
 */
/** Salvarea în cutia de intrare: o singură scriere cu jurnal (j) pentru toate cererile care sosesc cât timp o scriere e în curs (vezi lib/coalesce.ts). 200 = salvat durabil. */
const saveInbox = coalescer<{ id: string; at: number; m: IntegrationMsg }>(async (docs) => {
  const inbox = await col<Document>(INBOX);
  for (let i = 0; i < docs.length; i += 1000) await inbox.insertMany(docs.slice(i, i + 1000) as never, { ordered: false, writeConcern: { w: 1, j: true } });
});

/** O cerere la care am răspuns cu eroare (se vede în pagina Integrare). */
export const countError = (): void => { st().errors++; noteError(Date.now()); };

/**
 * Uplink-urile aflate ACUM în prelucrare, pe chei: același uplink poate sosi pe MQTT și pe HTTP în aceeași clipă (ChirpStack le publică deodată), înainte ca prima cerere să-l fi salvat și să-l fi
 * pus în evidență. A doua cerere așteaptă prima (nu salvează încă o dată); dacă prima a eșuat, a doua îl prelucrează ea.
 */
type Claims = { keys: string[]; done: Promise<void>; release: () => void };
const cl = globalThis as unknown as { __integClaims?: Map<string, Promise<void>> };
export async function accept(items: unknown[], channel: Channel | null = null): Promise<AcceptResult> {
  const claims = (cl.__integClaims ??= new Map());
  noteInflight(1, Date.now());
  let release!: () => void;
  const ctx: Claims = { keys: [], done: new Promise<void>((r) => { release = r; }), release: () => release() };
  try {
    return await acceptInner(items, channel, ctx, claims);
  } finally {
    noteInflight(-1, Date.now());
    for (const k of ctx.keys) if (claims.get(k) === ctx.done) claims.delete(k);
    ctx.release();
  }
}

async function acceptInner(items: unknown[], channel: Channel | null, ctx: Claims, claims: Map<string, Promise<void>>): Promise<AcceptResult> {
  const s = st();
  const now = Date.now();
  const t0 = performance.now();
  const b = bucket(s, now);
  s.received += items.length;
  b.rx += items.length;
  // pe canale (MQTT / HTTP): canalul impus de rută / antet, altfel cel din format
  let nHttp = 0;
  for (const it of items) if ((channel ?? (typeof it === "object" && it !== null && !Array.isArray(it) ? uplinkVia(it as Record<string, unknown>) : "mqtt")) === "http") nHttp++;
  s.rxHttp += nHttp;
  s.rxMqtt += items.length - nHttp;
  noteArrival(items.length - nHttp, nHttp, now);
  b.ht += nHttp;
  b.mq += items.length - nHttp;
  const kept: { at: number; reason: string; raw: unknown; truncated?: true }[] = [];
  const parsed: { msg: IntegrationMsg; raw: unknown }[] = [];
  for (const it of items) {
    const p = parseMessage(it, now);
    if (p.ok) parsed.push({ msg: p.msg, raw: it });
    else kept.push(keptDoc(it, p.error, now));
  }
  // dublurile: același uplink (devEUI + fCnt + fPort + payload) primit deja, pe celălalt canal sau reîncercat, se prelucrează O SINGURĂ DATĂ; evidența lui pe canale se ține oricum
  const tracked: UplinkTrack[] = [];
  const keyOf = new Map<{ msg: IntegrationMsg; raw: unknown }, string>();
  for (const p of parsed) {
    const tr = trackOf(p.msg, p.raw, channel);
    if (tr) { tracked.push(tr); keyOf.set(p, tr.key); }
  }
  const already = tracked.length ? await knownUplinks([...new Set(tracked.map((x) => x.key))]) : new Set<string>();
  const inRequest = new Set<string>();
  let duplicates = 0;
  const waiting: { p: { msg: IntegrationMsg; raw: unknown }; k: string; other: Promise<void> }[] = [];
  const fresh = parsed.filter((p) => {
    const k = keyOf.get(p);
    if (!k) return true;
    if (already.has(k) || inRequest.has(k)) { duplicates++; return false; }
    inRequest.add(k);
    const other = claims.get(k);
    if (other) { waiting.push({ p, k, other }); return false; } // îl prelucrează deja o altă cerere
    claims.set(k, ctx.done);
    ctx.keys.push(k);
    return true;
  });
  if (waiting.length) {
    // cel mult 3 s (două cereri în lot, cu chei încrucișate, s-ar putea aștepta reciproc; după timp, îl prelucrăm noi: aplicarea e idempotentă)
    let tm: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(waiting.map((w) => w.other)), new Promise<void>((r) => { tm = setTimeout(r, 3000); })]);
    clearTimeout(tm);
    const nowKnown = await knownUplinks(waiting.map((w) => w.k));
    for (const w of waiting) { if (nowKnown.has(w.k)) duplicates++; else fresh.push(w.p); } // prima cerere a eșuat: îl prelucrăm noi
  }
  const docs: { id: string; at: number; m: IntegrationMsg }[] = [];
  if (fresh.length) {
    const r = fresh.some((x) => !x.msg.id) ? await resolver() : null;
    for (const { msg, raw } of fresh) {
      const id = resolveId(msg, r);
      if (!id) kept.push(keptDoc(raw, "contor necunoscut (nu există în aplicație după id, nume sau devEUI)", now));
      else docs.push({ id, at: now, m: { ...msg, id } });
    }
  }
  if (docs.length || kept.length) {
    if (docs.length && (await depth()) + docs.length > MAX_INBOX) {
      s.busy++;
      throw new BusyError(Math.min(30, 2 + Math.floor((await depth()) / 20_000)));
    }
    const wc = { w: 1 as const, j: true };
    if (docs.length) {
      await saveInbox(docs); // cererile concurente se salvează ÎMPREUNĂ, cu o singură scriere cu jurnal
      s.depth.n += docs.length;
    }
    if (kept.length) {
      const raw = await col<Document>(RAW);
      for (let i = 0; i < kept.length; i += 1000) await raw.insertMany(kept.slice(i, i + 1000).map((k) => ({ ...k, createdAt: new Date(now) })) as never, { ordered: false, writeConcern: wc });
      s.kept += kept.length;
    }
    if (docs.length) kick();
  }
  // evidența pe canale (abia după ce mesajele sunt salvate: o dublură nu trebuie să dispară dacă salvarea a eșuat) și numerele de pe mesaje (verificarea continuității)
  enqueueLate(noteArrivals(tracked, now), now); // copia sosită pe celălalt canal după timpul de așteptare = mesaj ÎNTÂRZIAT, nu pierdut
  rememberUplinks(tracked, now); // dublurile se recunosc imediat, din memorie
  enqueueTrack(tracked, now); // evidența pe canale se scrie în fundal, în lot: cererea nu o așteaptă
  await trackCounters(items, now);
  s.duplicates += duplicates;
  s.rejected += kept.length;
  b.ok += docs.length;
  for (const d of docs.slice(0, 20)) pushEv(s, { at: now, id: d.id, name: d.m.name ?? "", status: "primit" });
  for (const k of kept.slice(0, 5)) pushEv(s, { at: now, id: "", name: k.reason.slice(0, 60), status: "păstrat" });
  const reasons = [...new Set(kept.map((k) => k.reason))].slice(0, 5);
  noteAccept(performance.now() - t0, s.depth.n, Date.now());
  s.accMs.push(Math.round((performance.now() - t0) * 10) / 10);
  if (s.accMs.length > 200) s.accMs.shift();
  return { received: items.length, accepted: items.length, kept: 0, ...(kept.length ? { later: kept.length } : {}), ...(duplicates ? { duplicates } : {}), ...(reasons.length ? { reasons } : {}) };
}

export type PreviewItem = { index: number; ok: boolean; meter: string | null; devEUI: string | null; fCnt: number | null; duplicate: boolean; reason?: string };
export type PreviewResult = { test: true; saved: 0; received: number; accepted: number; kept: number; duplicates: number; items: PreviewItem[] };
/**
 * TEST («probă» pentru Node-RED): verifică fiecare obiect dintr-o listă exact ca la primire (format, contor, dublură), dar NU salvează nimic și nu schimbă nicio numărătoare.
 * «accepted» / «kept» / «duplicates» sunt cele pe care le-ar da primirea adevărată; `items` arată pe fiecare obiect (primele 500) ce s-ar întâmpla.
 */
export async function previewItems(items: unknown[]): Promise<PreviewResult> {
  const now = Date.now();
  const parsed = items.map((it) => ({ it, p: parseMessage(it, now) }));
  const keys = parsed.map(({ it, p }) => (p.ok ? trackOf(p.msg, it, null)?.key ?? null : null));
  const known = await knownUplinks([...new Set(keys.filter((k): k is string => !!k))]);
  const r = parsed.some((x) => x.p.ok && !x.p.msg.id) ? await resolver() : null;
  const seen = new Set<string>();
  let accepted = 0, kept = 0, duplicates = 0;
  const out: PreviewItem[] = parsed.map(({ p }, index) => {
    if (!p.ok) { kept++; return { index, ok: false, meter: null, devEUI: null, fCnt: null, duplicate: false, reason: p.error }; }
    const k = keys[index], dup = !!k && (known.has(k) || seen.has(k));
    if (k) seen.add(k);
    const base = { index, meter: p.msg.name ?? p.msg.id ?? null, devEUI: p.msg.eui ?? null, fCnt: p.msg.fcnt ?? null, duplicate: dup };
    if (dup) { duplicates++; accepted++; return { ...base, ok: true, reason: "dublură: uplink primit deja (nu se prelucrează încă o dată)" }; }
    if (!resolveId(p.msg, r)) { kept++; return { ...base, ok: false, reason: "contor necunoscut (nu există în aplicație după id, nume sau devEUI): s-ar păstra pentru mai târziu" }; }
    accepted++;
    return { ...base, ok: true };
  });
  return { test: true, saved: 0, received: items.length, accepted, kept, duplicates, items: out.slice(0, 500) };
}

/**
 * Reia din `integration_raw` ce se poate aplica acum (de ex. după ce a apărut contorul sau am adaptat formatul): ce trece validarea merge în cutia de intrare și se
 * șterge din păstrare; restul rămâne. Parcurge TOT ce e păstrat, pagină cu pagină (nu doar primele mesaje: cele de la contoare necunoscute rămân în față și nu au voie
 * să blocheze restul). O singură rulare pe moment. Întoarce câte s-au mutat și câte au rămas.
 */
const PAGE = 2000;
export async function reprocessKept(maxScan = 200_000): Promise<{ moved: number; remaining: number }> {
  const s = st();
  const raw = await col<Document>(RAW);
  if (s.reprocessing) return { moved: 0, remaining: await raw.estimatedDocumentCount() };
  s.reprocessing = true;
  let moved = 0;
  try {
    const now = Date.now();
    const r = await resolver();
    const inbox = await col<Document>(INBOX);
    let after: unknown = null, scanned = 0;
    while (scanned < maxScan) {
      const page = await raw.find(after ? { _id: { $gt: after } as never } : {}).sort({ _id: 1 }).limit(PAGE).toArray();
      if (!page.length) break;
      after = page[page.length - 1]._id;
      scanned += page.length;
      const moveIds: unknown[] = [];
      const docs: { id: string; at: number; m: IntegrationMsg }[] = [];
      for (const k of page) {
        const p = parseMessage(k.raw, now);
        if (!p.ok) continue;
        const id = resolveId(p.msg, r);
        if (!id) continue;
        docs.push({ id, at: now, m: { ...p.msg, id } });
        moveIds.push(k._id);
      }
      if (docs.length) {
        await inbox.insertMany(docs as never, { ordered: false, writeConcern: { w: 1, j: true } });
        await raw.deleteMany({ _id: { $in: moveIds } as never });
        s.depth.n += docs.length;
        moved += docs.length;
        kick();
      }
    }
  } finally {
    s.reprocessing = false;
  }
  return { moved, remaining: await raw.estimatedDocumentCount() };
}

/* ───────── procesul care golește cutia ───────── */
async function drainOnce(): Promise<number> {
  const s = st();
  const inbox = await col<InboxDoc>(INBOX);
  const t0 = Date.now();
  const docs = await inbox.find({}).sort({ _id: 1 }).limit(BATCH).toArray();
  if (docs.length === 0) return 0;

  // același contor de mai multe ori în pachet: se îmbină în ordinea sosirii
  const by = new Map<string, IntegrationMsg>();
  for (const d of docs) by.set(d.id, by.has(d.id) ? mergeMsgs(by.get(d.id)!, d.m) : d.m);

  const meters = await col<MeterDocIng>(COLLECTIONS.meters);
  const existing = new Map<string, MeterDocIng>();
  for await (const x of meters.find({ _id: { $in: [...by.keys()] } as never })) existing.set(String(x._id), x);

  // ce au cerut instalatorii pentru contoarele din pachet (litri de instalare, calibrare)
  const settingsColl = await col<MeterSetting>(SETTINGS_COLLECTION);
  const settings = new Map((await settingsColl.find({ _id: { $in: [...by.keys()] } }).toArray()).map((x) => [x._id, x]));
  const used: { set: MeterSetting; litres: boolean; calibration: boolean }[] = [];

  const now = new Date();
  const writes: MeterDocIng[] = [];
  const readings: MeterDocIng[] = [];
  const hours: { id: string; points: HourPoint[] }[] = [];
  const dead: { id: string; error: string; m: IntegrationMsg; at: number }[] = [];
  let created = 0, updated = 0, unchanged = 0;
  for (const [id, msg] of by) {
    try {
      const set = settings.get(id);
      const r = mergeDerive(existing.get(id) ?? null, id, msg, now, set);
      if (set && r.used) used.push({ set, ...r.used });
      readings.push(r.doc);
      // istoricul pe ore: valorile orare din mesaj + valoarea curentă, în litri
      // la un volum care nu se potrivește nu se scriu nici valorile pe ore
      const points = r.held ? [] : [...(msg.hrs ?? []), ...(msg.pulse ? [[msg.pulse.t, msg.pulse.v] as [number, number]] : [])]
        .filter(([t]) => t >= (r.calibratedAt ?? 0))
        .map(([t, p]) => [t, litresOf(r.doc.attrs, p, r.doc.tb.name)] as const).filter((x): x is readonly [number, number] => x[1] !== null).map(([t, l]) => [t, l] as HourPoint);
      if (points.length) hours.push({ id, points });
      if (r.status === "unchanged") { unchanged++; continue; }
      r.doc.ing = now.getTime();
      writes.push(r.doc);
      if (r.status === "created") created++; else updated++;
      pushEv(s, { at: now.getTime(), id, name: r.doc.tb.name, status: r.status === "created" ? "nou" : "actualizat" });
    } catch (e) {
      dead.push({ id, error: (e as Error).message.slice(0, 300), m: msg, at: Date.now() });
    }
  }
  if (writes.length) {
    for (let i = 0; i < writes.length; i += 500) {
      await meters.bulkWrite(writes.slice(i, i + 500).map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d as never, upsert: true } })), { ordered: false });
    }
  }
  // abia după scrierea contoarelor: ce s-a aplicat iese din coadă (o cerere mai nouă, cu alt `at`, rămâne)
  const done = used.filter((u) => u.litres || u.calibration);
  if (done.length) {
    await settingsColl.bulkWrite(done.map((u) => ({ updateOne: { filter: { _id: u.set._id, at: u.set.at }, update: { $unset: { ...(u.litres ? { litres: "" as const } : {}), ...(u.calibration ? { calibrateAt: "" as const, initial: "" as const, initialAt: "" as const } : {}) } } } })), { ordered: false });
    await settingsColl.deleteMany({ _id: { $in: done.map((u) => u.set._id) }, litres: { $exists: false }, calibrateAt: { $exists: false }, initial: { $exists: false } });
  }
  await appendReadingsFor(await getDb(), readings);
  // o eroare în istoricul pe ore nu oprește aplicarea mesajelor
  await saveHours(await getDb(), hours).catch((e: Error) => console.error("[integrare] istoricul pe ore:", e.message));
  if (dead.length) await (await col<Document>(DEAD)).insertMany(dead.map((d) => ({ ...d, createdAt: new Date() })) as never);
  if (writes.length) bumpMeterEpoch();
  // evidența contoarelor care trimit date (pentru pagina /integration): un $inc pe contor, într-o singură scriere în bloc
  const per = new Map<string, { n: number; last: number }>();
  for (const d of docs) {
    const e = per.get(d.id) ?? { n: 0, last: 0 };
    e.n++;
    e.last = Math.max(e.last, ...Object.values(d.m.tel).map((x) => x.t), d.m.pulse?.t ?? 0);
    per.set(d.id, e);
  }
  await (await col<Document>(SEEN)).bulkWrite(
    [...per].map(([id, e]) => ({ updateOne: { filter: { _id: id as never }, update: { $inc: { n: e.n }, $max: { last: e.last }, $set: { name: existing.get(id)?.tb.name ?? by.get(id)?.name ?? "", at: Date.now() } }, upsert: true } })) as never,
    { ordered: false },
  );
  // antenele care au auzit mesajele (pentru harta antenelor); o eroare aici nu oprește aplicarea mesajelor
  try {
    await recordGateways(docs, Date.now());
  } catch (e) {
    console.error("[integration] evidența antenelor a eșuat:", (e as Error).message);
  }
  // abia acum se șterg din cutie (dacă ceva a eșuat mai sus, mesajele rămân și se reiau)
  await inbox.deleteMany({ _id: { $in: docs.map((d) => d._id) } });

  const ms = Date.now() - t0;
  s.processed += docs.length; s.created += created; s.updated += updated; s.unchanged += unchanged; s.dead += dead.length;
  s.lastBatch = { n: docs.length, ms, at: Date.now() };
  s.batchMs.push(ms);
  if (s.batchMs.length > 100) s.batchMs.shift();
  s.depth.n = Math.max(0, s.depth.n - docs.length);
  return docs.length;
}

async function loop(): Promise<void> {
  const s = st();
  if (s.running) return;
  s.running = true;
  try {
    for (;;) {
      const n = await drainOnce();
      s.failDelay = 0;
      s.lastError = null;
      if (n < BATCH) break; // cutia e (aproape) goală; mesajele noi trezesc procesul prin kick()
    }
  } catch (e) {
    s.lastError = (e as Error).message;
    s.failDelay = Math.min(30_000, s.failDelay ? s.failDelay * 2 : 1000);
    console.error("[integration] aplicarea mesajelor a eșuat, reîncerc:", (e as Error).message);
  } finally {
    s.running = false;
    schedule(s.failDelay || IDLE_MS * 4);
  }
}
function schedule(ms: number) {
  const s = st();
  if (s.timer) clearTimeout(s.timer);
  s.timer = setTimeout(() => {
    s.timer = null;
    void loop();
  }, ms);
  s.timer.unref?.();
}
/** Trezește procesul acum (apelat după ce mesaje noi au intrat în cutie). */
export function kick(): void {
  const s = st();
  if (!s.running) schedule(0);
}

/** Pornește procesul de fundal (o singură dată pe proces). La pornire golește și ce a rămas în cutie dinainte de o repornire. */
export function startIntegrationWorker(): void {
  const s = st();
  if (s.started) return;
  s.started = true;
  void (async () => {
    try {
      const inbox = await col<Document>(INBOX);
      await inbox.createIndex({ id: 1 }); // pentru diagnostic; golirea se face după _id
      await (await col<Document>(DEAD)).createIndex({ createdAt: 1 }, { expireAfterSeconds: 30 * 86_400 });
      await (await col<Document>(RAW)).createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 86_400 });
      s.indexed = true;
    } catch (e) {
      console.error("[integration] indecși:", (e as Error).message);
    }
    kick();
    // datele păstrate (alt format / contor necunoscut) se reiau automat: la 5 s după pornire și apoi în fiecare minut: contorul poate apărea între timp
    const retry = () => void reprocessKept().catch((e) => console.error("[integration] reluarea datelor păstrate:", (e as Error).message));
    setTimeout(retry, 5_000).unref?.();
    setInterval(retry, 60_000).unref?.();
    // uplink-urile primite pe canale se «închid» la un minut: contoarele permanente pe oră și salvarea mesajelor rămase pe un singur canal (vezi uplinks.ts)
    const settle = () => void settleUplinks().catch((e) => console.error("[integration] închiderea uplink-urilor:", (e as Error).message));
    setTimeout(settle, 20_000).unref?.();
    setInterval(settle, 60_000).unref?.();
  })();
}

export type IntegrationStats = {
  enabled: boolean; startedWorker: boolean; depth: number; oldestAgeMs: number | null; lastError: string | null;
  totals: { received: number; kept: number; rejected: number; processed: number; created: number; updated: number; unchanged: number; dead: number; busy: number; /** cereri la care am răspuns cu eroare (503 / 500): expeditorul le reîncearcă */ errors: number; rxMqtt: number; rxHttp: number; duplicates: number };
  /** mesaje primite pe secundă, în total și pe canale (MQTT / HTTP), ultimele 60 de secunde */
  perSecond: { rx: number[]; ok: number[]; mqtt: number[]; http: number[] }; rateRx10: number; rateOk10: number; rateMqtt10: number; rateHttp10: number;
  lastBatch: { n: number; ms: number; at: number } | null; batchP50: number | null; batchP95: number | null;
  /** durata primirii unei cereri (p50 / p95 / max, ms) pe ultimele 200: cât așteaptă expeditorul răspunsul */
  acceptP50: number | null; acceptP95: number | null; acceptMax: number | null;
  events: Ev[]; maxInbox: number; deadCount: number; keptCount: number;
};
export async function integrationStats(): Promise<IntegrationStats> {
  const s = st();
  const inbox = await col<InboxDoc>(INBOX);
  const [n, oldest, deadCount, keptCount] = await Promise.all([inbox.estimatedDocumentCount(), inbox.find({}, { projection: { at: 1 } }).sort({ _id: 1 }).limit(1).next(), (await col<Document>(DEAD)).estimatedDocumentCount(), (await col<Document>(RAW)).estimatedDocumentCount()]);
  const nowK = Math.floor(Date.now() / 1000);
  const rx: number[] = [], ok: number[] = [], mqtt: number[] = [], http: number[] = [];
  for (let k = nowK - 59; k <= nowK; k++) {
    const b = s.sec.get(k);
    rx.push(b?.rx ?? 0);
    ok.push(b?.ok ?? 0);
    mqtt.push(b?.mq ?? 0);
    http.push(b?.ht ?? 0);
  }
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const sorted = [...s.batchMs].sort((a, b) => a - b);
  const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null);
  const acc = [...s.accMs].sort((a, b) => a - b);
  const apct = (p: number) => (acc.length ? Math.round(acc[Math.min(acc.length - 1, Math.floor(acc.length * p))]) : null);
  return {
    enabled: (process.env.INTEGRATION_TOKEN ?? "").trim().length >= 24, startedWorker: s.started, depth: n, oldestAgeMs: oldest?.at ? Date.now() - oldest.at : null, lastError: s.lastError,
    totals: { received: s.received, kept: s.kept, rejected: s.rejected, processed: s.processed, created: s.created, updated: s.updated, unchanged: s.unchanged, dead: s.dead, busy: s.busy, errors: s.errors, rxMqtt: s.rxMqtt, rxHttp: s.rxHttp, duplicates: s.duplicates },
    perSecond: { rx, ok, mqtt, http }, rateRx10: Math.round((sum(rx.slice(-10)) / 10) * 10) / 10, rateOk10: Math.round((sum(ok.slice(-10)) / 10) * 10) / 10,
    rateMqtt10: Math.round((sum(mqtt.slice(-10)) / 10) * 10) / 10, rateHttp10: Math.round((sum(http.slice(-10)) / 10) * 10) / 10,
    lastBatch: s.lastBatch, batchP50: pct(0.5), batchP95: pct(0.95), acceptP50: apct(0.5), acceptP95: apct(0.95), acceptMax: apct(1), events: s.events.slice(-40).reverse(), maxInbox: MAX_INBOX, deadCount, keptCount,
  };
}

export type SeenRow = { id: string; name: string; branch: string | null; n: number; last: number };
export type KeptRow = { key: string; deviceName: string; app: string; n: number; last: number; meter: string | null; branch: string | null };
export type IntegrationDevices = { seenTotal: number; seen: SeenRow[]; keptDevices: number; keptMatched: number; keptMessages: number; kept: KeptRow[] };

/** „De la care contoare ia date”: contoarele care au trimis prin integrare (cu număr de mesaje și ultimul moment) + ce s-a păstrat, grupat pe dispozitiv, cu contorul cu care se potrivește. */
export async function integrationDevices(limit = 1000): Promise<IntegrationDevices> {
  const store = await getStore();
  const meterInfo = (id: string): { name: string; branch: string | null } | null => {
    const i = store.idx.get(id);
    return i === undefined ? null : { name: store.cols.nm[i], branch: store.cols.br[i] >= 0 ? store.dict.br[store.cols.br[i]] : null };
  };
  const seenColl = await col<Document>(SEEN);
  const seenTotal = await seenColl.estimatedDocumentCount();
  const seen: SeenRow[] = []; // lista completă, pe pagini, vine din /api/integration/devices?skip=… (lib/services/seen.ts)

  const raw = await col<Document>(RAW);
  // agregarea parcurge tot ce e păstrat: se reține 10 s, ca interogările la 10 s ale mai multor utilizatori să nu o repete
  const gc = (globalThis as unknown as { __keptGroups?: { at: number; v: Document[] } });
  if (!gc.__keptGroups || Date.now() - gc.__keptGroups.at > 10_000) {
    gc.__keptGroups = {
      at: Date.now(),
      v: await raw.aggregate([
        { $match: { "raw.devEUI": { $exists: true } } },
        { $group: { _id: { $toLower: "$raw.devEUI" }, n: { $sum: 1 }, deviceName: { $first: "$raw.deviceName" }, app: { $first: "$raw.applicationName" }, last: { $max: "$at" } } },
        { $sort: { n: -1 } },
      ]).toArray(),
    };
  }
  const groups = gc.__keptGroups.v;
  const r = await resolver();
  let keptMatched = 0, keptMessages = 0;
  const kept: KeptRow[] = [];
  for (const g of groups) {
    const id = r.byEui(String(g._id)) ?? (nameKey(g.deviceName) ? r.byKey(nameKey(g.deviceName) as string) : null);
    const info = id ? meterInfo(id) : null;
    if (info) keptMatched++;
    keptMessages += g.n;
    if (kept.length < limit) kept.push({ key: String(g._id), deviceName: String(g.deviceName ?? ""), app: String(g.app ?? ""), n: g.n, last: g.last ?? 0, meter: info?.name ?? null, branch: info?.branch ?? null });
  }
  return { seenTotal, seen, keptDevices: groups.length, keptMatched, keptMessages, kept };
}

/** Verificare fără scriere: validează mesajul și arată ce document ar rezulta (rezumatul derivat). */
export async function checkMessage(x: unknown): Promise<{ ok: true; id: string | null; status: string; summary: unknown } | { ok: false; error: string }> {
  const p = parseMessage(x);
  if (!p.ok) return p;
  const r = p.msg.id ? null : await resolver();
  const id = resolveId(p.msg, r);
  if (!id) return { ok: false, error: "contor necunoscut: trimite id (UUID) sau un nume / devEUI existent în aplicație" };
  const meters = await col<MeterDocIng>(COLLECTIONS.meters);
  const existing = await meters.findOne({ _id: id as never });
  const d = mergeDerive(existing, id, p.msg, new Date());
  return { ok: true, id, status: d.status, summary: d.doc.s };
}

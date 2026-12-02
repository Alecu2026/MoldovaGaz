import "server-only";
import { ObjectId, type Document } from "mongodb";
import { getDb } from "../mongo";
import { pokConfig, verifyItem, verifyUrlOf } from "../oracle-pok";
import { pokBatches, type PokItem } from "../report-pok";
import { REPORTS_COLLECTION, collectionNames } from "../report-job";

/**
 * Trimiterea citirilor unui raport către Oracle (facturare): fiecare contor devine o interogare `insert into TMP_DATA_POK …` (lib/oracle-pok.ts) trimisă ca `{ "query": "…" }`
 * către serviciul `postmgdb` (ORACLE_POST_URL, implicit http://192.168.77.11:3880/postmgdb). E o SCRIERE în baza de facturare, deci:
 *  - trimiterea reală e oprită dacă nu e `ORACLE_POST_WRITE=1` în .env.local; «Simulare» generează aceleași interogări și le numără, fără nicio cerere;
 *  - o citire trimisă (contor + zi + indicație) se notează în `oracle_posts` și NU se mai trimite a doua oară (reluarea după o eroare trimite doar ce n-a ajuns);
 *  - se trimite câte puțin odată (4 cereri deodată), cu oprire automată după multe eșecuri la rând și buton de oprire;
 *  - contoarele cu date esențiale lipsă se omit și se numără ca «cu probleme» (nu se trimit pe jumătate).
 * Rulează în fundal, în procesul aplicației; progresul stă în `oracle_sends`.
 *
 * VERIFICARE («verify», înainte de Oracle): aceleași date, ca LISTĂ de obiecte (lib/oracle-pok.ts verifyItem), în pachete de câte 500, către o adresă aleasă (ex. un flux Node-RED). Nu scrie în
 * Oracle, nu cere ORACLE_POST_WRITE, nu marchează nimic ca trimis (se poate repeta); intră și contoarele cu probleme (ok: false). Adresa se reține în `app_settings`.
 */
export const POSTS = process.env.ORACLE_POSTS_COLLECTION || "oracle_posts";
export const SENDS = process.env.ORACLE_SENDS_COLLECTION || "oracle_sends";
const CONCURRENCY = 4;
const MAX_FAILS_IN_ROW = 25;
const HEARTBEAT_STALE_MS = 2 * 60_000;
const TIMEOUT_MS = 20_000;

export const postUrl = (): string => process.env.ORACLE_POST_URL?.trim() || "http://192.168.77.11:3880/postmgdb";
export const writeEnabled = (): boolean => process.env.ORACLE_POST_WRITE === "1";

export const SETTINGS = process.env.SETTINGS_COLLECTION || "app_settings";
const VERIFY_BATCH = 500;
/** adresa de verificare reținută (sau REPORT_VERIFY_URL din mediu) */
export async function verifyUrl(): Promise<string> {
  const d = await (await getDb()).collection(SETTINGS).findOne({ _id: "report_verify" as never });
  return verifyUrlOf(d?.url) ?? verifyUrlOf(process.env.REPORT_VERIFY_URL) ?? "";
}
export async function saveVerifyUrl(url: string, by: string): Promise<void> {
  await (await getDb()).collection(SETTINGS).updateOne({ _id: "report_verify" as never }, { $set: { url, by, at: new Date() } }, { upsert: true });
}
/** Un pachet (listă de obiecte) către adresa de verificare. Succes = răspuns 2xx. */
export async function postList(url: string, list: unknown[], headers: Record<string, string>): Promise<{ ok: boolean; status: number; text: string }> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(list), signal: AbortSignal.timeout(60_000), redirect: "error" });
  const text = (await res.text().catch(() => "")).slice(0, 300);
  return { ok: res.ok, status: res.status, text };
}

export type OracleInfo = { url: string; writeEnabled: boolean; config: { dataSource: string; externalSuffix: string; photoBase: string; numField: string } };
export const oracleInfo = (): OracleInfo => { const c = pokConfig(); return { url: postUrl(), writeEnabled: writeEnabled(), config: { dataSource: c.dataSource, externalSuffix: c.externalSuffix, photoBase: c.photoBase, numField: c.numField } }; };

export type Mode = "simulate" | "send" | "verify";
export type SendRow = {
  id: string; reportId: string; mode: Mode; by: string; status: "running" | "done" | "error" | "stopped"; startedAt: number; finishedAt: number | null;
  /** contoare cu citire în raport / cu interogare gata / cu probleme (omise) */
  total: number; ready: number; problems: number;
  /** trimise acum / deja trimise înainte (sărite) / eșuate */
  sent: number; skipped: number; failed: number; error: string | null; errors: string[]; problemSamples: { name: string; problems: string[] }[];
};
const rowOf = (d: Document): SendRow => ({
  id: String(d._id), reportId: String(d.reportId), mode: d.mode === "send" || d.mode === "verify" ? d.mode : "simulate", by: String(d.by ?? ""), status: (["running", "done", "error", "stopped"].includes(d.status) ? d.status : "error") as SendRow["status"],
  startedAt: d.startedAt instanceof Date ? d.startedAt.getTime() : 0, finishedAt: d.finishedAt instanceof Date ? d.finishedAt.getTime() : null,
  total: Number(d.total) || 0, ready: Number(d.ready) || 0, problems: Number(d.problems) || 0, sent: Number(d.sent) || 0, skipped: Number(d.skipped) || 0, failed: Number(d.failed) || 0,
  error: typeof d.error === "string" ? d.error : null, errors: Array.isArray(d.errors) ? d.errors.map(String).slice(0, 10) : [], problemSamples: Array.isArray(d.problemSamples) ? (d.problemSamples as SendRow["problemSamples"]).slice(0, 10) : [],
});

const g = globalThis as unknown as { __oraSend?: { stop: boolean; id: string | null } };
const state = () => (g.__oraSend ??= { stop: false, id: null });

async function reportParams(id: string): Promise<{ at: number; onlyBilled: boolean } | null> {
  if (!/^[0-9a-f]{24}$/i.test(id)) return null;
  const d = await (await getDb()).collection(REPORTS_COLLECTION).findOne({ _id: new ObjectId(id) });
  if (!d || d.status !== "done") return null;
  return { at: Number(d.at) || Number(d.to) || 0, onlyBilled: d.onlyBilled !== false };
}

export async function lastSend(reportId: string): Promise<SendRow | null> {
  const d = await (await getDb()).collection(SENDS).find({ reportId }).sort({ startedAt: -1 }).limit(1).next();
  return d ? rowOf(d) : null;
}

export type OraclePreview = { totalMeters: number; scanned: number; withReading: number; ready: number; problems: number; alreadySent: number; samples: { name: string; reading: number; readAt: number; query: string }[]; problemSamples: { name: string; problems: string[] }[] };
/** Previzualizare pe primele `limit` contoare: câte sunt gata, câte au probleme, câte s-au trimis deja și câteva interogări de probă (conțin date personale: doar pentru cine are dreptul de trimitere). */
export async function oraclePreview(reportId: string, limit = 300): Promise<OraclePreview | null> {
  const p = await reportParams(reportId);
  if (!p) return null;
  const db = await getDb(), names = collectionNames();
  const out: OraclePreview = { totalMeters: await db.collection(names.meters).countDocuments(p.onlyBilled ? { "s.fl": { $bitsAllSet: 128 } } : {}), scanned: 0, withReading: 0, ready: 0, problems: 0, alreadySent: 0, samples: [], problemSamples: [] };
  const keys: string[] = [];
  for await (const b of pokBatches(db, p, names, pokConfig(), { limit, batch: 100 })) {
    out.scanned = b.scanned;
    for (const it of b.items) {
      out.withReading++;
      if (it.query && it.key) { out.ready++; keys.push(it.key); if (out.samples.length < 5) out.samples.push({ name: it.name, reading: it.reading, readAt: it.readAt, query: it.query }); }
      else { out.problems++; if (out.problemSamples.length < 8) out.problemSamples.push({ name: it.name, problems: it.problems }); }
    }
  }
  if (keys.length) out.alreadySent = await db.collection(POSTS).countDocuments({ _id: { $in: keys } as never, ok: true });
  return out;
}

/** Cererea către postmgdb. Succes = răspuns 2xx fără o eroare Oracle în text. */
export async function postQuery(query: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; text: string }> {
  const res = await fetch(postUrl(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query }), signal: signal ?? AbortSignal.timeout(TIMEOUT_MS) });
  const text = (await res.text().catch(() => "")).slice(0, 300);
  return { ok: res.ok && !/ORA-\d{4,5}|\berror\b/i.test(text), status: res.status, text };
}

/** Pornește simularea sau trimiterea în fundal; întoarce id-ul. Aruncă dacă trimiterea e oprită în configurare sau o altă trimitere rulează. */
export async function startOracleSend(reportId: string, by: string, mode: Mode, send: (q: string) => Promise<{ ok: boolean; status: number; text: string }> = postQuery, target = ""): Promise<string> {
  if (mode === "verify" && !verifyUrlOf(target)) throw new Error("Scrie adresa unde trimiți pentru verificare (http:// sau https://).");
  if (mode === "send" && !writeEnabled()) throw new Error("Trimiterea către Oracle e oprită: pune ORACLE_POST_WRITE=1 în .env.local de pe server și repornește aplicația. Până atunci poți face Simulare.");
  const p = await reportParams(reportId);
  if (!p) throw new Error("Raportul nu există sau nu e terminat.");
  const db = await getDb();
  const coll = db.collection(SENDS);
  await coll.updateMany({ status: "running", heartbeat: { $lte: new Date(Date.now() - HEARTBEAT_STALE_MS) } }, { $set: { status: "error", error: "întrerupt (procesul s-a oprit)", finishedAt: new Date() } });
  if (await coll.findOne({ status: "running" })) throw new Error("O trimitere se face deja. Așteaptă să se termine sau oprește-o.");
  const _id = new ObjectId();
  await coll.insertOne({ _id, reportId, mode, by, status: "running", startedAt: new Date(), heartbeat: new Date(), total: 0, ready: 0, problems: 0, sent: 0, skipped: 0, failed: 0, errors: [], problemSamples: [] });
  const s = state();
  s.stop = false; s.id = String(_id);
  void run(String(_id), reportId, p, mode, send, target).catch(() => undefined);
  return String(_id);
}

export function stopOracleSend(): boolean {
  const s = state();
  if (!s.id) return false;
  s.stop = true;
  return true;
}

async function run(id: string, reportId: string, p: { at: number; onlyBilled: boolean }, mode: Mode, send: (q: string) => Promise<{ ok: boolean; status: number; text: string }>, target: string): Promise<void> {
  const db = await getDb();
  const coll = db.collection(SENDS), posts = db.collection(POSTS);
  const _id = new ObjectId(id), s = state();
  const st = { total: 0, ready: 0, problems: 0, sent: 0, skipped: 0, failed: 0 };
  const errors: string[] = [], problemSamples: { name: string; problems: string[] }[] = [];
  let inRow = 0, lastSave = 0, batchNo = 0, aborted: string | null = null;
  const save = async (extra: Document = {}) => { lastSave = Date.now(); await coll.updateOne({ _id }, { $set: { ...st, errors: errors.slice(0, 10), problemSamples, heartbeat: new Date(), ...extra } }); };
  try {
    await posts.createIndex({ createdAt: 1 }, { expireAfterSeconds: 400 * 86_400 });
    for await (const b of pokBatches(db, p, collectionNames(), pokConfig(), { batch: mode === "verify" ? VERIFY_BATCH : 200 })) {
      const todo: PokItem[] = [];
      for (const it of b.items) {
        st.total++;
        if (!it.query || !it.key) { st.problems++; if (problemSamples.length < 10) problemSamples.push({ name: it.name, problems: it.problems }); continue; }
        st.ready++;
        todo.push(it);
      }
      if (mode === "verify" && b.items.length && !s.stop) {
        batchNo++;
        const list = b.items.map((it) => verifyItem(reportId, it, it.row));
        try {
          const r = await postList(target, list, { "X-Report-Id": reportId, "X-Batch": String(batchNo), "X-Batch-Size": String(list.length) });
          if (!r.ok) throw new Error(`HTTP ${r.status}${r.text ? ` · ${r.text}` : ""}`);
          st.sent += list.length; inRow = 0;
        } catch (e) {
          st.failed += list.length; inRow++;
          const msg = `pachetul ${batchNo}: ${(e as Error).message}`.slice(0, 240);
          if (errors.length < 10) errors.push(msg);
          if (inRow >= 3) aborted = `oprit automat: 3 pachete eșuate la rând (ultimul: ${msg})`;
        }
        await save();
      }
      if (mode === "send" && todo.length) {
        const done = new Set((await posts.find({ _id: { $in: todo.map((t) => t.key as string) } as never, ok: true }, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id)));
        const queue = todo.filter((t) => !done.has(t.key as string));
        st.skipped += todo.length - queue.length;
        let next = 0;
        const worker = async () => {
          while (next < queue.length && !s.stop && !aborted) {
            const it = queue[next++];
            try {
              const r = await send(it.query as string);
              if (r.ok) { st.sent++; inRow = 0; await posts.updateOne({ _id: it.key as never }, { $set: { ok: true, at: Date.now(), reportId, status: r.status, name: it.name }, $setOnInsert: { createdAt: new Date() } }, { upsert: true }); }
              else throw new Error(`HTTP ${r.status}${r.text ? ` · ${r.text}` : ""}`);
            } catch (e) {
              st.failed++; inRow++;
              const msg = `${it.name}: ${(e as Error).message}`.slice(0, 240);
              if (errors.length < 10) errors.push(msg);
              await posts.updateOne({ _id: it.key as never }, { $set: { ok: false, at: Date.now(), reportId, err: msg }, $setOnInsert: { createdAt: new Date() } }, { upsert: true }).catch(() => undefined);
              if (inRow >= MAX_FAILS_IN_ROW) aborted = `oprit automat: ${MAX_FAILS_IN_ROW} eșecuri la rând (ultimul: ${msg})`;
            }
          }
        };
        await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      }
      if (Date.now() - lastSave > 2000) await save();
      if (aborted || s.stop) break;
    }
    await save({ status: aborted ? "error" : s.stop ? "stopped" : "done", finishedAt: new Date(), error: aborted });
  } catch (e) {
    await save({ status: "error", finishedAt: new Date(), error: (e as Error).message.slice(0, 300) }).catch(() => undefined);
  } finally {
    s.id = null; s.stop = false;
  }
}

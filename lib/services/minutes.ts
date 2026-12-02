import "server-only";
import type { Document } from "mongodb";
import { col } from "../mongo";
import { MinuteAcc, incidentsOf, type Incident, type MinuteRow } from "../integration-minutes";

/**
 * Diagnosticul pierderilor, minut cu minut (vezi lib/integration-minutes.ts): ce a sosit pe fiecare canal, cât de repede am răspuns, cât de blocat a fost procesul, cât era cutia de intrare.
 * În memorie se acumulează, iar la 15 s minutele modificate se scriu în `integration_minutes` (se păstrează 14 zile). O cerere nu așteaptă nimic din asta.
 */
export const MINUTES = process.env.INTEGRATION_MINUTES_COLLECTION || "integration_minutes";
const g = globalThis as unknown as { __intMin?: { acc: MinuteAcc; inflight: number; started: boolean; indexed: boolean } };
const st = () => (g.__intMin ??= { acc: new MinuteAcc(), inflight: 0, started: false, indexed: false });

function start(): void {
  const s = st();
  if (s.started) return;
  s.started = true;
  // blocarea buclei principale: cât întârzie un cronometru de 1 s
  let prev = Date.now();
  const tick = setInterval(() => { const now = Date.now(); s.acc.loop(now - prev - 1000, now); prev = now; }, 1000);
  tick.unref?.();
  const flush = setInterval(() => void flushMinutes(), 15_000);
  flush.unref?.();
}

export async function flushMinutes(): Promise<void> {
  const s = st();
  const rows = s.acc.take(Date.now());
  if (!rows.length) return;
  try {
    const c = await col<Document>(MINUTES);
    if (!s.indexed) { await c.createIndex({ createdAt: 1 }, { expireAfterSeconds: 14 * 86_400 }); s.indexed = true; }
    await c.bulkWrite(rows.map((r) => ({ updateOne: { filter: { _id: r.m as never }, update: { $set: { ...r }, $setOnInsert: { createdAt: new Date(r.m) } }, upsert: true } })) as never, { ordered: false });
  } catch (e) {
    for (const r of rows) s.acc.dirty.add(r.m); // se reia
    console.error("[integration] diagnosticul pe minute nu s-a putut scrie (se reia):", (e as Error).message);
  }
}

/** Mesaje sosite pe canale (apelat la primirea fiecărei cereri). */
export function noteArrival(mqtt: number, http: number, now: number): void { start(); const a = st().acc; a.arrive("mq", mqtt, now); a.arrive("ht", http, now); }
/** Durata primirii unei cereri și mărimea cutiei de intrare. */
export function noteAccept(ms: number, depth: number, now: number): void { st().acc.accept(ms, depth, now); }
/** O cerere a intrat (+1) / a ieșit (−1): numărul de cereri simultane. */
export function noteInflight(delta: 1 | -1, now: number): void { const s = st(); s.inflight = Math.max(0, s.inflight + delta); s.acc.inflight(s.inflight, now); }
export function noteError(now: number): void { st().acc.error(now); }

export type MinutesReport = { hours: number; incidents: Incident[]; recent: MinuteRow[]; minutesStored: number };
export async function minutesReport(hours: number): Promise<MinutesReport> {
  const h = Math.min(336, Math.max(1, Math.floor(hours) || 24));
  await flushMinutes();
  const since = Date.now() - h * 3_600_000;
  const docs = await (await col<Document>(MINUTES)).find({ _id: { $gte: since as never } }).sort({ _id: 1 }).toArray();
  const rows = docs.map((d) => ({ ...(d as unknown as MinuteRow), m: Number(d._id) }));
  return { hours: h, incidents: incidentsOf(rows).slice(0, 100), recent: rows.slice(-30), minutesStored: rows.length };
}

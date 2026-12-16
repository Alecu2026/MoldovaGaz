import "server-only";
import type { Document } from "mongodb";
import { COLLECTIONS, col } from "../mongo";
import { SETTINGS_COLLECTION, type MeterSetting } from "../integration";
import { stuckOf, type Stuck, type StuckDoc } from "../volume-check";

/**
 * «Volume de verificat» (pagina Integrare, doar administratorii; vezi lib/volume-check.ts):
 *  - contoarele care transmit în ultimele DAYS zile, dar al căror volum total nu se mai actualizează (protecția volumului sau lipsa litrilor de instalare);
 *  - devEUI-urile folosite de mai multe contoare (mesajele unui modul ajung la unul singur; celălalt nu primește nimic).
 * Rezultatul se ține în memorie TTL ms: lista cere o parcurgere a contoarelor (câteva secunde), iar pagina se poate deschide des.
 */
const DAYS = 30;
const TTL = 5 * 60_000;
const DAY = 86_400_000;

export type StuckRow = Stuck & { id: string; name: string; branch: string; city: string; /** are o cerere a instalatorului (litri / calibrare) care se aplică la următorul mesaj */ pending: boolean };
export type DupMeter = { id: string; name: string; branch: string; last: number | null };
export type DupRow = { eui: string; meters: DupMeter[] };
export type VolumeChecks = { at: number; days: number; stuck: StuckRow[]; dupEui: DupRow[] };

const g = globalThis as unknown as { __volChk?: VolumeChecks; __volChkBusy?: Promise<VolumeChecks> | null };

export async function volumeChecks(fresh = false): Promise<VolumeChecks> {
  if (!fresh && g.__volChk && Date.now() - g.__volChk.at < TTL) return g.__volChk;
  if (g.__volChkBusy) return g.__volChkBusy;
  const run = compute().then((v) => (g.__volChk = v)).finally(() => { g.__volChkBusy = null; });
  g.__volChkBusy = run;
  return run;
}

type MeterDoc = StuckDoc & { _id: unknown; s?: { br?: string; ct?: string; e?: string; t?: number } };

async function compute(): Promise<VolumeChecks> {
  const now = Date.now();
  const meters = await col<Document>(COLLECTIONS.meters);
  // impulsuri mai noi decât volumul total, primite în ultimele DAYS zile (contoarele tăcute de mult nu sunt de verificat aici)
  const docs = (await meters.find(
    { "tel.Volume_Liters.t": { $gte: now - DAYS * DAY }, $expr: { $gt: ["$tel.Volume_Liters.t", { $ifNull: ["$tel.Volume_m3_Total.t", 0] }] } },
    { projection: { "tb.name": 1, "s.br": 1, "s.ct": 1, "attrs.Instalation_Litres": 1, "attrs.ModuleInitialValue": 1, "attrs.c_couterPulse": 1, "tel.Volume_m3_Total": 1, "tel.Volume_Liters": 1 } },
  ).toArray()) as unknown as MeterDoc[];
  const found: { d: MeterDoc; s: Stuck }[] = [];
  for (const d of docs) { const s = stuckOf(d); if (s) found.push({ d, s }); }
  const pend = new Set(
    (await (await col<MeterSetting>(SETTINGS_COLLECTION)).find({ _id: { $in: found.map((x) => String(x.d._id)) } }, { projection: { _id: 1, litres: 1, calibrateAt: 1, initial: 1 } }).toArray())
      .filter((x) => x.litres !== undefined || x.calibrateAt !== undefined || x.initial !== undefined).map((x) => String(x._id)),
  );
  const stuck: StuckRow[] = found
    .map(({ d, s }) => ({ ...s, id: String(d._id), name: String(d.tb?.name ?? d._id), branch: String(d.s?.br ?? ""), city: String(d.s?.ct ?? ""), pending: pend.has(String(d._id)) }))
    .sort((a, b) => b.last - a.last);

  // același devEUI la mai multe contoare
  const groups = await meters.aggregate<{ _id: string; m: { id: unknown; name?: string; br?: string; t?: number }[] }>([
    { $match: { "s.e": { $type: "string", $ne: "" } } },
    { $group: { _id: { $toLower: "$s.e" }, n: { $sum: 1 }, m: { $push: { id: "$_id", name: "$tb.name", br: "$s.br", t: "$s.t" } } } },
    { $match: { n: { $gt: 1 } } },
    { $limit: 500 },
  ]).toArray();
  const dupEui: DupRow[] = groups
    .filter((x) => /^[0-9a-f]{16}$/.test(x._id))
    .map((x) => ({ eui: x._id, meters: x.m.map((m) => ({ id: String(m.id), name: String(m.name ?? m.id), branch: String(m.br ?? ""), last: typeof m.t === "number" && m.t > 0 ? m.t : null })).sort((a, b) => (b.last ?? 0) - (a.last ?? 0)) }))
    .sort((a, b) => a.eui.localeCompare(b.eui));

  return { at: now, days: DAYS, stuck, dupEui };
}

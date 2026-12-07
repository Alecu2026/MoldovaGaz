import type { Db } from "mongodb";
import type { Pts } from "./meter-history";

/**
 * Istoricul NOSTRU pe ore (colecția `meter_hours`), din mesajele primite direct: valorile orare pe care contorul le trimite (cadrele «HoursDataMul») și valoarea curentă a fiecărui mesaj.
 * Un document pe contor și lună: { _id: "<contor>|AAAALL", p: { "<ora din lună>": litri (întreg) }, at: începutul lunii }. O oră = o singură valoare (volumul la ora aceea sau
 * ultimul dinaintea ei); se scrie cu `$max`, deci reluările și mesajele sosite în altă ordine nu strică nimic (volumul scade doar la recalibrare).
 * Se păstrează `HISTORY_KEEP_DAYS` zile (implicit 92 = 3 luni, ca să nu se umple discul); ora este UTC.
 */
export const HOURS_COLLECTION = process.env.HOURS_COLLECTION || "meter_hours";
const HOUR = 3_600_000;
const keepDays = () => Math.max(7, Math.min(1100, Number(process.env.HISTORY_KEEP_DAYS) || 92));

export type HourPoint = [t: number, litres: number];
type Doc = { _id: string; p: Record<string, number>; at: Date };

const monthStart = (t: number) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const monthKey = (id: string, m: number) => { const d = new Date(m); return `${id}|${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };

/** Punctele unui contor, grupate pe lună: ora = prima oră întreagă de la momentul valorii încolo (valoarea de la 10:45 se pune la 11:00). */
export function hourBuckets(id: string, points: HourPoint[]): { _id: string; at: number; p: Record<string, number> }[] {
  const out = new Map<string, { _id: string; at: number; p: Record<string, number> }>();
  for (const [t, litres] of points) {
    if (!Number.isFinite(t) || !Number.isFinite(litres) || litres < 0 || litres > 2_000_000_000) continue;
    const h = Math.ceil(t / HOUR) * HOUR, m = monthStart(h), key = monthKey(id, m);
    let b = out.get(key);
    if (!b) out.set(key, (b = { _id: key, at: m, p: {} }));
    const slot = String((h - m) / HOUR), v = Math.round(litres);
    if (b.p[slot] === undefined || v > b.p[slot]) b.p[slot] = v;
  }
  return [...out.values()];
}

let indexed = false;
export async function saveHours(db: Db, items: { id: string; points: HourPoint[] }[]): Promise<number> {
  const ops = items.flatMap((x) => hourBuckets(x.id, x.points)).map((b) => ({
    updateOne: { filter: { _id: b._id }, update: { $max: Object.fromEntries(Object.entries(b.p).map(([k, v]) => [`p.${k}`, v])), $setOnInsert: { at: new Date(b.at) } }, upsert: true },
  }));
  if (!ops.length) return 0;
  const coll = db.collection<Doc>(HOURS_COLLECTION);
  if (!indexed) {
    // `at` = începutul lunii: luna se șterge după ce ultima ei zi iese din perioada păstrată
    await coll.createIndex({ at: 1 }, { expireAfterSeconds: (keepDays() + 31) * 86_400 }).catch((e: Error) => console.error("[ore] index:", e.message));
    indexed = true;
  }
  await coll.bulkWrite(ops as never, { ordered: false });
  return ops.length;
}

/** Valorile pe ore ale unui contor din `since` încoace, în m³. */
export async function readHours(db: Db, id: string, since: number, now: number = Date.now()): Promise<Pts> {
  const keys: string[] = [];
  for (let m = monthStart(since); m <= now + HOUR && keys.length < 40; m = monthStart(m + 32 * 86_400_000)) keys.push(monthKey(id, m));
  const docs = await db.collection<Doc>(HOURS_COLLECTION).find({ _id: { $in: keys } }).toArray();
  const out: Pts = [];
  for (const d of docs) for (const [slot, litres] of Object.entries(d.p ?? {})) {
    const t = new Date(d.at).getTime() + Number(slot) * HOUR;
    if (t >= since) out.push([t, litres / 1000]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/**
 * Completează seria de bază (arhiva locală) cu punctele noastre: un punct se adaugă doar unde baza nu are unul la mai puțin de 30 de minute și doar dacă se potrivește
 * între vecinii din bază (volumul doar crește) — altfel diferența dintre surse ar apărea ca un consum fals. Punctele noastre de după sfârșitul bazei se adaugă fără scăderile izolate.
 */
export function completeSeries(base: Pts, extra: Pts): Pts {
  const a = [...base].sort((x, y) => x[0] - y[0]);
  const b = [...extra].sort((x, y) => x[0] - y[0]);
  if (!a.length) return monotonic(b);
  const end = a[a.length - 1];
  const out: Pts = [...a], tail: Pts = [];
  let i = 0;
  for (const [t, v] of b) {
    while (i < a.length && a[i][0] <= t) i++;
    const prev = i > 0 ? a[i - 1] : null, next = i < a.length ? a[i] : null;
    if ((prev && t - prev[0] < HOUR / 2) || (next && next[0] - t < HOUR / 2)) continue;
    if (!next) { tail.push([t, v]); continue; } // după sfârșitul bazei: aceleași reguli ca fără bază
    if ((prev && v < prev[1] - 0.0005) || v > next[1] + 0.0005) continue;
    out.push([t, v]);
  }
  return [...out, ...monotonic([end, ...tail]).slice(1)].sort((x, y) => x[0] - y[0]);
}
/** scoate scăderile izolate (citire întârziată / greșită); o scădere care se menține (contor înlocuit sau resetat) rămâne */
function monotonic(a: Pts): Pts {
  const out: Pts = [];
  for (let i = 0; i < a.length; i++) {
    const p = a[i], last = out[out.length - 1], next = a[i + 1];
    if (last && p[0] === last[0]) continue;
    if (last && p[1] < last[1] - 0.0005 && (!next || next[1] >= last[1] - 0.0005)) continue;
    out.push(p);
  }
  return out;
}

/** Istoricul din grafic: SCADA (cât răspunde) e baza, ce lipsește acolo se completează cu ce avem la noi (arhivă, valori pe ore, citiri); fără SCADA rămâne doar ce e la noi. */
export function historySeries(scada: Pts, archive: Pts, hours: Pts, readings: Pts): Pts {
  const own = completeSeries(hours, readings);
  const local = archive.length ? completeSeries(archive, own) : own;
  return scada.length >= 2 ? completeSeries(scada, local) : local;
}

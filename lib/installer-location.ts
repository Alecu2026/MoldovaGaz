import type { Db } from "mongodb";
import type { MeterDocIng } from "./integration";
import { hashBody } from "./meter-sync";
import { validCoords } from "./meter-shared";

/**
 * Locația introdusă de instalator (în aplicație sau în SCADA, adusă de «Preluare din SCADA») ajunge pe CONTOR: `attrs.latitude/longitude` (de unde o recalculează
 * fiecare mesaj și sincronizarea) și `s.la/s.lo` (din care citesc harta și lista). Până acum rămânea doar în `installer_data`, deci contorul nu apărea pe hartă.
 *
 * Locația instalatorului se pune ÎNTOTDEAUNA (indiferent de dată): ea e cea introdusă de om la montaj și înlocuiește coordonatele avute de contor.
 * Folosit la salvarea din ecranul instalatorului, la preluarea din SCADA și la sincronizarea orară (care completează tot ce a rămas, ex. după o scriere concurentă).
 */
export const INSTALLER_DATA = "installer_data";

type Loc = { latitude?: unknown; longitude?: unknown; updatedAt?: Date | null };
type Doc = Pick<MeterDocIng, "s" | "tb" | "bill" | "attrs" | "tel" | "h">;

/** Pur: contorul cu locația instalatorului aplicată, sau null dacă nu se schimbă nimic (locație invalidă sau deja aceeași). */
export function withInstallerLocation<T extends Doc>(doc: T, loc: Loc, now: Date): (T & { updatedAt: Date; h: string }) | null {
  const geo = validCoords(loc.latitude, loc.longitude);
  if (!geo) return null;
  const has = validCoords(doc.s?.la, doc.s?.lo) ?? validCoords(doc.attrs?.latitude, doc.attrs?.longitude);
  if (has && has[0] === geo[0] && has[1] === geo[1] && Number(doc.attrs?.latitude) === geo[0] && Number(doc.attrs?.longitude) === geo[1]) return null;
  const s = { ...doc.s, la: geo[0], lo: geo[1] };
  const attrs = { ...doc.attrs, latitude: geo[0], longitude: geo[1] };
  const h = hashBody({ s, tb: doc.tb, bill: doc.bill, attrs, tel: doc.tel });
  return { ...doc, s, attrs, updatedAt: now, h };
}

/**
 * Aplică pe contoare locațiile din `installer_data` (toate, sau doar pentru `ids`). Scrie doar dacă documentul nu s-a schimbat între timp (filtru pe `h`):
 * dacă integrarea l-a rescris chiar atunci, se reia la sincronizarea următoare. Întoarce câte contoare s-au actualizat.
 */
export async function applyInstallerLocations(db: Db, ids?: string[], now = new Date()): Promise<number> {
  const filter = { latitude: { $ne: null }, longitude: { $ne: null }, ...(ids ? { _id: { $in: ids } } : {}) };
  const locs = await db.collection<Loc & { _id: string }>(INSTALLER_DATA).find(filter as never, { projection: { latitude: 1, longitude: 1, updatedAt: 1 } }).toArray();
  if (!locs.length) return 0;
  const byId = new Map(locs.map((l) => [String(l._id), l]));
  const meters = db.collection<MeterDocIng>(process.env.METERS_COLLECTION || "meters");
  const all = [...byId.keys()];
  let n = 0;
  for (let i = 0; i < all.length; i += 500) {
    const docs = await meters.find({ _id: { $in: all.slice(i, i + 500) } } as never, { projection: { s: 1, tb: 1, bill: 1, attrs: 1, tel: 1, h: 1 } }).toArray();
    const ops = [];
    for (const d of docs) {
      const nd = withInstallerLocation(d, byId.get(String(d._id))!, now);
      if (nd) ops.push({ updateOne: { filter: { _id: d._id, h: d.h }, update: { $set: { s: nd.s, attrs: nd.attrs, updatedAt: nd.updatedAt, h: nd.h } } } });
    }
    if (ops.length) n += (await meters.bulkWrite(ops as never, { ordered: false })).modifiedCount;
  }
  return n;
}

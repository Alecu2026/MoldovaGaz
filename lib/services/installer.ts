import "server-only";
import fs from "node:fs";
import path from "node:path";
import { getDb, COLLECTIONS } from "../mongo";
import type { Viewer } from "../access";
import { allowedIds, meterAllowed } from "./meter-dataset";
import { SETTINGS_COLLECTION, type MeterSetting } from "../integration";
import { ALL_ROWS_MAX, cleanPatch, settingChange, type ImportItem, type InstEdits, type InstallerList, type InstallerRecord, type InstallerRow, type Patch } from "../installer";
import { decodeImage, photoDir, photoPath, processImage, validId } from "../photos";
import { stuckOf } from "../volume-check";
import { applyInstallerLocations } from "../installer-location";

/**
 * Ecranul instalatorului (vezi lib/installer.ts): datele introduse se salvează în `installer_data` (un document per contor), poza instalatorului ca fișier în
 * `<PHOTO_DIR>/installer/…` (separat de pozele copiate din SCADA). Litrii de instalare și calibrarea modulului ajung și pe contor, la următorul lui mesaj (vezi settingChange).
 */
export const DATA_COLLECTION = "installer_data";
export const PREFS_COLLECTION = "installer_prefs";
const MAX_PHOTO_BYTES = 25_000_000;

type MeterLite = { _id: string; tb?: { name?: string }; s?: { n?: string; br?: string; e?: string }; attrs?: Record<string, unknown>; tel?: Record<string, { t: number; v: string } | undefined> };
type DataDoc = Patch & { _id: string; updatedAt?: Date; by?: string; photoAt?: Date };

const n = (v: unknown): number | null => { if (v === null || v === undefined || v === "") return null; const x = Number(String(v).replace(",", ".")); return Number.isFinite(x) ? x : null; };
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const installerPhotoPath = (id: string, thumb = false): string => photoPath(id, thumb, path.join(photoDir(), "installer"));
const nameOf = (m: MeterLite) => String(m.tb?.name ?? m.s?.n ?? m._id);

function rowOf(m: MeterLite, d?: DataDoc): InstallerRow {
  const a = m.attrs ?? {}, tel = m.tel ?? {};
  return {
    id: String(m._id), name: nameOf(m), lastActivityTime: n(a.lastActivityTime),
    Volume_m3_Total: n(tel.Volume_m3_Total?.v), Instalation_Litres: d?.Instalation_Litres !== undefined ? d.Instalation_Litres : n(a.Instalation_Litres),
    Volume_Liters: n(tel.Volume_Liters?.v), ModuleInitialValue: n(a.ModuleInitialValue),
  };
}

const PROJ = { _id: 1, "tb.name": 1, "s.n": 1, attrs: 1, "tel.Volume_m3_Total": 1, "tel.Volume_Liters": 1 } as const;
const SORTS: Record<string, string> = { name: "tb.name", active: "attrs.lastActivityTime", ActiveTime: "attrs.lastActivityTime", lastActivityTime: "attrs.lastActivityTime", Instalation_Litres: "attrs.Instalation_Litres", ModuleInitialValue: "attrs.ModuleInitialValue", Volume_m3_Total: "tel.Volume_m3_Total.v", Volume_Liters: "tel.Volume_Liters.v" };

/** Lista „Localitate” (locationModule) a unei filiale: la Orhei exact lista din SCADA, la celelalte valorile folosite la cel puțin 20 de contoare ale filialei (fără „na”). */
const ORHEI = ["Orhei", "Soldanesti", "Rezina", "Telenesti"];
const gOpt = globalThis as unknown as { __instOpt?: { at: number; by: Map<string, string[]> } };
async function localityOptions(branch: string): Promise<string[]> {
  if (/^20/.test(branch)) return ORHEI;
  if (!gOpt.__instOpt || Date.now() - gOpt.__instOpt.at > 600_000) {
    const g = await (await getDb()).collection(COLLECTIONS.meters).aggregate<{ _id: { br: string; v: string }; n: number }>([
      { $match: { "attrs.locationModule": { $nin: [null, "", "na"] } } }, { $group: { _id: { br: "$s.br", v: "$attrs.locationModule" }, n: { $sum: 1 } } }, { $match: { n: { $gte: 20 } } }, { $sort: { n: -1 } },
    ]).toArray();
    const by = new Map<string, string[]>();
    for (const x of g) { const l = by.get(String(x._id.br)) ?? []; l.push(String(x._id.v)); by.set(String(x._id.br), l); }
    gOpt.__instOpt = { at: Date.now(), by };
  }
  return gOpt.__instOpt.by.get(branch) ?? [];
}

/** Lista paginată (căutare după nume, sortare, pagină) — ca „Device admin table”. */
export async function listMeters(v: Viewer, o: { q: string; page: number; size: number; sort: string; dir: 1 | -1 }): Promise<InstallerList> {
  const db = await getDb();
  const meters = db.collection<MeterLite>(COLLECTIONS.meters);
  const q = o.q.trim().slice(0, 80);
  const rx = { $regex: esc(q), $options: "i" };
  const ids = await allowedIds(v); // utilizator limitat: doar contoarele din zona lui
  const base = ids ? { _id: { $in: ids as never[] } } : {};
  const filter = q ? { ...base, $or: [{ "tb.name": rx }, { "attrs.ContorNr": rx }] } : base;
  const key = SORTS[o.sort] ?? "tb.name";
  const [total, docs] = await Promise.all([
    q || ids ? meters.countDocuments(filter) : meters.estimatedDocumentCount(),
    // size 0 = toate (cu o limită de siguranță); altfel o pagină
    meters.find(filter, { projection: PROJ }).sort({ [key]: o.dir, _id: 1 }).skip(o.size ? Math.max(0, o.page) * o.size : 0).limit(o.size || ALL_ROWS_MAX).toArray(),
  ]);
  const data = new Map((await db.collection<DataDoc>(DATA_COLLECTION).find({ _id: { $in: docs.map((d) => String(d._id)) } }).toArray()).map((d) => [d._id, d]));
  return { total, rows: docs.map((m) => rowOf(m, data.get(String(m._id)))) };
}

/** Ce au introdus instalatorii la noi, pentru contoarele din zona utilizatorului (puține documente): { id: { l: Instalation_Litres, c: ContorNr } }. */
export async function listEdits(v: Viewer): Promise<InstEdits> {
  const docs = await (await getDb()).collection<DataDoc>(DATA_COLLECTION).find({ $or: [{ Instalation_Litres: { $exists: true } }, { ContorNr: { $exists: true } }] }, { projection: { Instalation_Litres: 1, ContorNr: 1 } }).toArray();
  const ids = await allowedIds(v);
  const ok = ids ? new Set(ids) : null;
  const out: InstEdits = {};
  for (const d of docs) {
    if (ok && !ok.has(d._id)) continue;
    const e: InstEdits[string] = {};
    if (d.Instalation_Litres !== undefined) e.l = d.Instalation_Litres;
    if (d.ContorNr !== undefined) e.c = d.ContorNr;
    out[d._id] = e;
  }
  return out;
}

export const countMeters = async (v: Viewer): Promise<number> => (await allowedIds(v))?.length ?? (await getDb()).collection(COLLECTIONS.meters).estimatedDocumentCount();

/** Contorul după un nume exact (din codul QR): întoarce id-ul și numele, sau null. */
export async function findByName(name: string, v: Viewer): Promise<{ id: string; name: string } | null> {
  const m = await (await getDb()).collection<MeterLite>(COLLECTIONS.meters).findOne({ "tb.name": name }, { projection: { _id: 1, "tb.name": 1 } });
  if (!m || !(await meterAllowed(v, String(m._id)))) return null; // un contor din afara zonei apare ca „negăsit”
  return { id: String(m._id), name: nameOf(m) };
}

/** Datele unui contor pentru formular: ce a introdus instalatorul, altfel valorile din SCADA. */
export async function getRecord(id: string): Promise<InstallerRecord | null> {
  if (!validId(id)) return null;
  const db = await getDb();
  const meters = db.collection<MeterLite>(COLLECTIONS.meters);
  const m = await meters.findOne({ _id: id } as never, { projection: { _id: 1, "tb.name": 1, "s.n": 1, "s.br": 1, "s.e": 1, attrs: 1, "tel.Volume_m3_Total": 1, "tel.Volume_Liters": 1 } });
  if (!m) return null;
  // volumul care nu se mai actualizează (aceeași regulă ca la aplicarea mesajelor) și alte contoare cu același devEUI: instalatorul le vede în formular
  const stuck = stuckOf(m);
  const eui = typeof m.s?.e === "string" && /^[0-9a-f]{16}$/i.test(m.s.e) ? m.s.e : null;
  const dupWith = eui ? (await meters.find({ "s.e": eui, _id: { $ne: id } } as never, { projection: { "tb.name": 1, "s.n": 1 } }).limit(5).toArray()).map(nameOf) : [];
  const d = await db.collection<DataDoc>(DATA_COLLECTION).findOne({ _id: id });
  const a = m.attrs ?? {};
  const has = async (f: string) => fs.promises.stat(f).then(() => true, () => false);
  const own = await has(installerPhotoPath(id));
  const sc = !own && (await has(photoPath(id)));
  const b = (k: "Aragaz" | "Cazan" | "Incalzire") => (d?.[k] !== undefined ? d[k] === true : a[k] === true || a[k] === "true");
  // bifa de calibrare = cererea încă în așteptare: dispare când un mesaj de după ea a calibrat modulul sau când vine un mesaj la peste 7 h după ea
  // (după ora MESAJULUI, nu după ceas: mesajele pot sosi întârziat, vezi mergeDerive)
  const pending = await db.collection<MeterSetting>(SETTINGS_COLLECTION).findOne({ _id: id });
  const calibrating = pending?.calibrateAt !== undefined;
  const loc = d?.locationModule !== undefined ? d.locationModule : a.locationModule === undefined || a.locationModule === null || a.locationModule === "na" ? "" : String(a.locationModule);
  const options = await localityOptions(String(m.s?.br ?? ""));
  return {
    id, name: nameOf(m),
    ContorNr: d?.ContorNr ?? (a.ContorNr === undefined || a.ContorNr === null ? "" : String(a.ContorNr)),
    Instalation_Litres: d?.Instalation_Litres !== undefined ? d.Instalation_Litres : n(a.Instalation_Litres),
    latitude: d?.latitude !== undefined ? d.latitude : n(a.latitude), longitude: d?.longitude !== undefined ? d.longitude : n(a.longitude),
    Aragaz: b("Aragaz"), Cazan: b("Cazan"), Incalzire: b("Incalzire"), ModuleWriteInitial: calibrating,
    locationModule: loc, options: loc && !options.includes(loc) ? [...options, loc] : options, Comments: d?.Comments ?? "",
    lastActivityTime: n(a.lastActivityTime), hasPhoto: own || sc, photoSource: own ? "installer" : sc ? "scada" : null,
    updatedAt: d?.updatedAt ? d.updatedAt.getTime() : null, by: d?.by ?? null,
    // cu litri / calibrare în așteptare corecția vine la următorul mesaj: formularul o spune, în loc să ceară din nou
    ...(stuck ? { volStuck: { kind: stuck.kind, since: stuck.since, known: stuck.known, formula: stuck.formula, pending: !!pending && (pending.litres !== undefined || pending.calibrateAt !== undefined || pending.initial !== undefined) } } : {}),
    ...(dupWith.length ? { dupWith } : {}),
  };
}

/** Salvează câmpurile trimise (doar cele cunoscute). Întoarce înregistrarea actualizată, sau o eroare pentru utilizator. */
export async function saveFields(id: string, body: unknown, by: string): Promise<{ record: InstallerRecord } | { error: string; status: number }> {
  if (!validId(id)) return { error: "Id invalid.", status: 400 };
  const c = cleanPatch(body);
  if ("error" in c) return { error: c.error, status: 400 };
  const db = await getDb();
  const before = await getRecord(id);
  if (!before) return { error: "Contorul nu există.", status: 404 };
  await db.collection<DataDoc>(DATA_COLLECTION).updateOne({ _id: id }, { $set: { ...c.patch, updatedAt: new Date(), by } }, { upsert: true });
  const change = settingChange(before, c.patch, Date.now());
  if (change) await db.collection<MeterSetting>(SETTINGS_COLLECTION).updateOne({ _id: id }, { $set: change.set, ...(change.unset.calibrateAt === "" ? { $unset: change.unset } : {}) }, { upsert: true });
  // locația ajunge și pe contor (harta, lista), nu doar în datele de montaj
  if ("latitude" in c.patch || "longitude" in c.patch) await applyInstallerLocations(db, [id]).catch((e: Error) => console.error("[installer] locația pe contor:", e.message));
  const record = await getRecord(id);
  return record ? { record } : { error: "Contorul nu există.", status: 404 };
}

/**
 * Preluarea datelor de montaj din SCADA (vezi cleanImport): cererea pe contor (`meter_settings`, aplicată de următorul mesaj, ca orice cerere de la instalator) și
 * datele din formular (`installer_data`: ContorNr, Instalation_Litres, cine și când). Ce a introdus între timp un instalator direct la noi (mai nou) NU se suprascrie.
 */
export async function importFromScada<T extends ImportItem & { form?: Patch }>(items: T[], now = Date.now()): Promise<{ applied: T[]; skipped: { id: string; name?: string; why: string }[] }> {
  const db = await getDb();
  const ids = items.map((x) => x.id);
  const known = new Set((await db.collection(COLLECTIONS.meters).find({ _id: { $in: ids } } as never, { projection: { _id: 1 } }).toArray()).map((d) => String(d._id)));
  const ours = new Map((await db.collection<DataDoc>(DATA_COLLECTION).find({ _id: { $in: ids } }, { projection: { updatedAt: 1, by: 1 } }).toArray()).map((d) => [d._id, d]));
  const applied: T[] = [], skipped: { id: string; name?: string; why: string }[] = [];
  const settingOps: object[] = [], dataOps: object[] = [];
  for (const it of items) {
    if (!known.has(it.id)) { skipped.push({ id: it.id, name: it.name, why: "contorul nu există la noi" }); continue; }
    const d = ours.get(it.id);
    // mai nou = introdus între timp la noi: nu se calcă nimic. La fel de nou = aceeași modificare din SCADA, preluată deja: formularul nu se rescrie,
    // dar calibrarea se mai poate cere (o preluare repetată cu reguli noi; planPull nu o cere din nou dacă s-a aplicat)
    const same = !!d?.updatedAt && d.updatedAt.getTime() === it.at && String(d.by ?? "").endsWith("(SCADA)");
    const hasSetting = it.litres !== undefined || it.initial !== undefined || it.calibrateAt !== undefined;
    if (d?.updatedAt && d.updatedAt.getTime() >= it.at && !(same && hasSetting)) { skipped.push({ id: it.id, name: it.name, why: same ? "preluat deja" : `modificat mai nou la noi (${d.by ?? "?"})` }); continue; }
    if (hasSetting) {
      const set = { ...(it.litres !== undefined ? { litres: it.litres } : {}), ...(it.initial !== undefined ? { initial: it.initial, initialAt: it.initialAt } : {}), ...(it.calibrateAt !== undefined ? { calibrateAt: it.calibrateAt } : {}), at: now };
      const unset = it.initial !== undefined ? { calibrateAt: "" } : it.calibrateAt !== undefined ? { initial: "", initialAt: "" } : {};
      settingOps.push({ updateOne: { filter: { _id: it.id }, update: { $set: set, ...(Object.keys(unset).length ? { $unset: unset } : {}) }, upsert: true } });
    }
    const data = { ...(it.form ?? {}), ...(it.contorNr !== undefined ? { ContorNr: it.contorNr } : {}), ...(it.litres !== undefined ? { Instalation_Litres: it.litres } : {}) };
    if (!same) dataOps.push({ updateOne: { filter: { _id: it.id }, update: { $set: { ...data, updatedAt: new Date(it.at), by: `${it.by} (SCADA)` } }, upsert: true } });
    applied.push(it);
  }
  if (settingOps.length) await db.collection<MeterSetting>(SETTINGS_COLLECTION).bulkWrite(settingOps as never, { ordered: false });
  if (dataOps.length) await db.collection<DataDoc>(DATA_COLLECTION).bulkWrite(dataOps as never, { ordered: false });
  // locațiile preluate ajung și pe contor (harta)
  if (applied.length) await applyInstallerLocations(db, applied.map((x) => x.id)).catch((e: Error) => console.error("[scada-pull] locațiile pe contor:", e.message));
  return { applied, skipped };
}

/** Poza făcută de instalator: se decodează, se micșorează (fără metadate / locație) și se scrie ca fișier (poză + miniatură). */
export async function savePhoto(id: string, bytes: Buffer, by: string): Promise<{ record: InstallerRecord } | { error: string; status: number }> {
  if (!validId(id)) return { error: "Id invalid.", status: 400 };
  if (bytes.length < 1000 || bytes.length > MAX_PHOTO_BYTES) return { error: bytes.length < 1000 ? "Fișierul nu e o poză." : "Poza e prea mare (cel mult 25 MB).", status: 413 };
  const img = decodeImage("data:image/jpeg;base64," + bytes.toString("base64"));
  if (!img) return { error: "Fișierul nu e o poză (JPEG / PNG / WebP).", status: 415 };
  const db = await getDb();
  if (!(await db.collection(COLLECTIONS.meters).findOne({ _id: id } as never, { projection: { _id: 1 } }))) return { error: "Contorul nu există.", status: 404 };
  let p;
  try { p = await processImage(img); } catch { return { error: "Poza nu poate fi citită.", status: 415 }; }
  for (const [thumb, data] of [[false, p.full], [true, p.thumb]] as const) {
    const f = installerPhotoPath(id, thumb);
    await fs.promises.mkdir(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, data);
    await fs.promises.rename(tmp, f);
  }
  await db.collection<DataDoc>(DATA_COLLECTION).updateOne({ _id: id }, { $set: { photoAt: new Date(), updatedAt: new Date(), by } }, { upsert: true });
  const record = await getRecord(id);
  return record ? { record } : { error: "Contorul nu există.", status: 404 };
}

/** „FilterDevices”: ce a scris utilizatorul în „Select Device” (se păstrează între sesiuni, per utilizator). */
export async function getFilter(userId: string): Promise<string> {
  const d = await (await getDb()).collection<{ _id: string; filter?: string }>(PREFS_COLLECTION).findOne({ _id: userId });
  return d?.filter ?? "";
}
export async function setFilter(userId: string, filter: string): Promise<void> {
  await (await getDb()).collection<{ _id: string; filter?: string; at?: Date }>(PREFS_COLLECTION).updateOne({ _id: userId }, { $set: { filter: filter.slice(0, 80), at: new Date() } }, { upsert: true });
}

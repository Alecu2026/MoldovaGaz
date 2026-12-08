import "server-only";
import { COLLECTIONS, col, getDb } from "../mongo";
import { mergeDerive, type MeterDocIng } from "../integration";
import { FLAG } from "../meter-shared";
import { PULL_KEYS, newMeterMsg, planPull, type OurMeter, type PullItem, type PullReview, type ScadaAttrs, type ScadaDevice, type ScadaEvent } from "../scada-pull";
import { tbConfigured, tbGet } from "../thingsboard";
import { logAudit, logAuditMany, type AuditActor } from "./audit";
import { importFromScada } from "./installer";

/**
 * «Preluare din SCADA»: cât timp instalatorii mai lucrează în SCADA, aducem de acolo (DOAR CITIRE) contoarele noi create acolo și ce au introdus ei
 * (litri, calibrare, serie, coordonate, bife, localitate, comentariu) de la ultima preluare. Volumul NU se ia din SCADA: îl calculăm noi din mesaje.
 * Pornire manuală (butonul din pagina Integrare) sau automată (comutator + interval), doar administratorii. Starea e în colecția `scada_pull`.
 * Repetarea nu strică nimic: ce e deja la noi se sare (vezi planPull / importFromScada).
 */
const STATE = process.env.SCADA_PULL_COLLECTION || "scada_pull";
/** prima preluare începe imediat înaintea preluării manuale din 2026-12-07 15:41 (ce era înainte s-a adus atunci) */
const FIRST_FROM = Date.parse("2026-12-07T15:30:00+02:00");
const OVERLAP_MS = 2 * 60_000;
const LEASE_MS = 15 * 60_000;
const SCADA_API_USER = "api_tenant@scada.md"; // lanțurile SCADA scriu atribute cu acest cont: nu sunt modificări făcute de oameni
export const PULL_EVERY = [15, 30, 60, 120, 360] as const;

export type PullRun = {
  at: number; ms: number; trigger: "auto" | "manual"; by: string; from: number; to: number;
  events: number; devices: number;
  newMeters: { id: string; name: string }[];
  applied: number; appliedList: { name: string; what: string }[];
  review: PullReview[]; newerHere: number;
  error?: string;
};
export type PullState = { auto: boolean; everyMin: number; cursor: number | null; devCursor: number | null; lastRun: PullRun | null; changedBy?: string; changedAt?: number; running: boolean; configured: boolean };
type StateDoc = { _id: string; auto?: boolean; everyMin?: number; cursor?: number; devCursor?: number; lastRun?: PullRun; changedBy?: string; changedAt?: number; lease?: number };

const g = globalThis as unknown as { __scadaPull?: { running: boolean; timer?: ReturnType<typeof setInterval> } };
const mem = () => (g.__scadaPull ??= { running: false });
const stateColl = () => col<StateDoc>(STATE);

export async function getPullState(): Promise<PullState> {
  const d = await (await stateColl()).findOne({ _id: "state" });
  return {
    auto: d?.auto === true, everyMin: d?.everyMin ?? 60, cursor: d?.cursor ?? null, devCursor: d?.devCursor ?? null, lastRun: d?.lastRun ?? null,
    changedBy: d?.changedBy, changedAt: d?.changedAt, running: mem().running || (d?.lease ?? 0) > Date.now(), configured: tbConfigured(),
  };
}

export async function setPullAuto(auto: boolean, everyMin: number, by: string): Promise<PullState> {
  const every = (PULL_EVERY as readonly number[]).includes(everyMin) ? everyMin : 60;
  await (await stateColl()).updateOne({ _id: "state" }, { $set: { auto, everyMin: every, changedBy: by, changedAt: Date.now() } }, { upsert: true });
  return getPullState();
}

type AuditLog = { createdTime: number; userName?: string; entityName?: string; entityId?: { id?: string; entityType?: string }; actionData?: { attributes?: Record<string, unknown>; scope?: string } };
type Page<T> = { data?: T[]; hasNext?: boolean };
type TbDevice = { id: { id: string }; name: string; type: string; label?: string | null; customerId?: { id?: string }; createdTime: number };

/** modificările făcute de oameni în SCADA în [from, to], doar cheile care ne interesează */
async function scadaEvents(from: number, to: number): Promise<ScadaEvent[]> {
  const out: ScadaEvent[] = [];
  const keys = new Set<string>(PULL_KEYS);
  for (let page = 0; page < 60; page++) {
    const a = await tbGet<Page<AuditLog>>(`/api/audit/logs?pageSize=1000&page=${page}&sortProperty=createdTime&sortOrder=ASC&startTime=${from}&endTime=${to}&actionTypes=ATTRIBUTES_UPDATED`);
    for (const x of a.data ?? []) {
      if (x.userName === SCADA_API_USER || x.entityId?.entityType !== "DEVICE" || !x.entityId.id || x.actionData?.scope === "CLIENT_SCOPE") continue;
      const pick = Object.fromEntries(Object.entries(x.actionData?.attributes ?? {}).filter(([k]) => keys.has(k)));
      if (Object.keys(pick).length) out.push({ t: x.createdTime, user: String(x.userName ?? "?"), id: x.entityId.id, name: String(x.entityName ?? x.entityId.id), keys: pick });
    }
    if (!a.hasNext) break;
  }
  return out;
}

/** dispozitivele create în SCADA după `from` (lista e în ordinea creării, cele mai noi primele) */
async function scadaNewDevices(from: number): Promise<ScadaDevice[]> {
  const out: ScadaDevice[] = [];
  for (let page = 0; page < 40; page++) {
    const a = await tbGet<Page<TbDevice>>(`/api/tenant/devices?pageSize=500&page=${page}&sortProperty=createdTime&sortOrder=DESC`);
    let older = false;
    for (const d of a.data ?? []) {
      if (d.createdTime <= from) { older = true; break; }
      out.push({ id: d.id.id, name: d.name, type: d.type, customerId: d.customerId?.id ?? null, createdTime: d.createdTime, label: d.label ?? null });
    }
    if (older || !a.hasNext) break;
  }
  return out;
}

async function scadaAttrs(ids: string[], keys: readonly string[]): Promise<Map<string, ScadaAttrs>> {
  const out = new Map<string, ScadaAttrs>();
  for (let i = 0; i < ids.length; i += 6) {
    await Promise.all(ids.slice(i, i + 6).map(async (id) => {
      try {
        const a = await tbGet<{ key: string; value: unknown; lastUpdateTs: number }[]>(`/api/plugins/telemetry/DEVICE/${id}/values/attributes/SERVER_SCOPE?keys=${keys.join(",")}`);
        out.set(id, Object.fromEntries((Array.isArray(a) ? a : []).map((x) => [x.key, { v: x.value, t: x.lastUpdateTs }])));
      } catch (e) {
        if ((e as { status?: number }).status !== 404) throw e; // șters între timp din SCADA: se sare
      }
    }));
  }
  return out;
}

const nOf = (v: unknown): number | null => { if (v === null || v === undefined || String(v).trim() === "") return null; const x = Number(String(v).replace(",", ".")); return Number.isFinite(x) ? x : null; };
const iso = (ms: number) => new Date(ms).toISOString();

function describe(it: PullItem): string {
  const p: string[] = [];
  if (it.initial !== undefined) p.push(`calibrat în SCADA (pornire ${it.initial})`);
  if (it.calibrateAt !== undefined) p.push("calibrare cerută");
  if (it.litres !== undefined) p.push(`litri ${it.litres}`);
  if (it.form?.ContorNr !== undefined) p.push(`contor ${it.form.ContorNr}`);
  const rest = Object.keys(it.form ?? {}).filter((k) => k !== "ContorNr");
  if (rest.length) p.push(rest.join(", "));
  return p.join(" · ");
}

/** O preluare. `actor` = cine a pornit-o (null = automat). Aruncă doar dacă alta e în curs; erorile SCADA intră în rezultat. */
export async function runPull(trigger: "auto" | "manual", actor: AuditActor | null, fromOverride?: number): Promise<PullRun> {
  const m = mem();
  if (m.running) throw Object.assign(new Error("O preluare e deja în curs."), { busy: true });
  const now = Date.now();
  const st = await stateColl();
  // o singură preluare deodată, și între procese (de ex. în timpul unei publicări): «lease» în documentul de stare
  await st.updateOne({ _id: "state" }, { $setOnInsert: { auto: false } }, { upsert: true });
  const leased = await st.findOneAndUpdate({ _id: "state", $or: [{ lease: { $exists: false } }, { lease: { $lt: now } }] }, { $set: { lease: now + LEASE_MS } }, { returnDocument: "after" });
  if (!leased) throw Object.assign(new Error("O preluare e deja în curs."), { busy: true });
  m.running = true;
  // `fromOverride`: reia o perioadă deja citită (de ex. după o schimbare de reguli); repetarea nu strică nimic
  const from = fromOverride !== undefined ? Math.max(FIRST_FROM, Math.min(now - 60_000, fromOverride)) : leased.cursor ?? FIRST_FROM, devFrom = leased.devCursor ?? FIRST_FROM, to = now;
  const run: PullRun = { at: now, ms: 0, trigger, by: actor?.name ?? "automat", from, to, events: 0, devices: 0, newMeters: [], applied: 0, appliedList: [], review: [], newerHere: 0 };
  let nextDev = devFrom;
  try {
    if (!tbConfigured()) throw new Error("SCADA nu e configurată pe server (TB_URL / TB_USER / TB_PASS).");
    const db = await getDb();
    const meters = db.collection<MeterDocIng>(COLLECTIONS.meters);

    // 1) contoarele noi create în SCADA
    const devs = await scadaNewDevices(devFrom - OVERLAP_MS);
    if (devs.length) nextDev = Math.max(devFrom, ...devs.map((d) => d.createdTime));
    const known = new Set((await meters.find({ $or: [{ _id: { $in: devs.map((d) => d.id) } }, { "s.n": { $in: devs.map((d) => d.name.trim()) } }] } as never, { projection: { _id: 1, "s.n": 1 } }).toArray()).flatMap((d) => [String(d._id), String(d.s?.n ?? "")]));
    const fresh = devs.filter((d) => !known.has(d.id) && !known.has(d.name.trim()));
    if (fresh.length) {
      const fa = await scadaAttrs(fresh.map((d) => d.id), ["devEUI"]);
      const created: MeterDocIng[] = [];
      for (const d of fresh) {
        const msg = newMeterMsg(d, fa.get(d.id));
        if (!msg) continue; // nu e contor de gaz (alt fel de dispozitiv)
        const other = await meters.findOne({ "s.e": msg.eui } as never, { projection: { _id: 1, "s.n": 1 } });
        if (other) { run.review.push({ id: d.id, name: d.name, why: `contor nou în SCADA, dar devEUI ${msg.eui} e deja al contorului ${other.s?.n ?? other._id}: necreat` }); continue; }
        const doc = mergeDerive(null, msg.id!, msg, new Date(now)).doc;
        doc.s.fl &= ~(FLAG.ACTIVE | FLAG.INACTIVE); // starea se știe abia după primul mesaj
        created.push(doc);
      }
      if (created.length) {
        await meters.bulkWrite(created.map((d) => ({ updateOne: { filter: { _id: d._id }, update: { $setOnInsert: d }, upsert: true } })) as never, { ordered: false });
        run.newMeters = created.map((d) => ({ id: d._id, name: String(d.tb?.name ?? d._id) }));
      }
    }

    // 2) ce au introdus instalatorii
    const events = await scadaEvents(from - OVERLAP_MS, to);
    run.events = events.length;
    const ids = [...new Set(events.map((e) => e.id))];
    run.devices = ids.length;
    if (ids.length) {
      const [attrs, docs] = await Promise.all([
        scadaAttrs(ids, PULL_KEYS),
        meters.find({ _id: { $in: ids } } as never, { projection: { _id: 1, "attrs.Instalation_Litres": 1, "attrs.ModuleInitialValue": 1, "attrs.Data_Calibrarii": 1, "attrs.c_couterPulse": 1, "tel.Volume_m3_Total": 1, "tel.Volume_Liters": 1 } }).toArray(),
      ]);
      const ours = new Map<string, OurMeter>(docs.map((d) => [String(d._id), {
        litres: nOf(d.attrs?.Instalation_Litres), mi: nOf(d.attrs?.ModuleInitialValue), hasVolume: !!d.tel?.Volume_m3_Total, calibratedAt: nOf(d.attrs?.Data_Calibrarii),
        // ultimul mesaj cu impulsuri: Volume_Liters = impulsuri × 10, cu ora mesajului
        lastAt: d.tel?.Volume_Liters?.t ?? null, pulse: d.tel?.Volume_Liters ? nOf(d.tel.Volume_Liters.v)! / 10 : nOf(d.attrs?.c_couterPulse),
      }]));
      const plan = planPull(events, attrs, ours);
      run.review.push(...plan.review);
      const r = await importFromScada(plan.items, now);
      run.applied = r.applied.length;
      run.appliedList = r.applied.slice(0, 100).map((it) => ({ name: it.name ?? it.id, what: describe(it) }));
      run.newerHere = r.skipped.filter((s) => s.why !== "preluat deja").length;
      const who = actor ?? SYSTEM;
      await logAuditMany(who, r.applied.map((it) => ({
        action: "installer.import_scada", objectId: it.id, objectName: it.name ?? it.id,
        extra: [
          { label: "Introdus în SCADA de", value: `${it.by}, ${iso(it.at)}` },
          { label: "Preluat", value: describe(it) },
          ...(it.initial !== undefined ? [{ label: "Calibrat în SCADA (ModuleInitialValue)", value: `${it.initial}, ${iso(it.initialAt!)}` }] : []),
          ...(it.calibrateAt !== undefined ? [{ label: "Calibrare cerută în SCADA", value: iso(it.calibrateAt) }] : []),
        ],
      })));
    }
    if (run.newMeters.length) await logAuditMany(actor ?? SYSTEM, run.newMeters.map((x) => ({ action: "scada.new_meter", objectId: x.id, objectName: x.name })));
  } catch (e) {
    run.error = (e as Error).message.slice(0, 300);
    console.error("[scada-pull] eșuat:", run.error);
  } finally {
    run.ms = Date.now() - now;
    run.review = run.review.slice(0, 200);
    // cursorul avansează doar dacă preluarea a reușit: altfel data viitoare se reia aceeași perioadă
    await st.updateOne({ _id: "state" }, { $set: { lastRun: run, ...(run.error ? {} : { cursor: to, devCursor: nextDev }) }, $unset: { lease: "" } }).catch((e: Error) => console.error("[scada-pull] starea:", e.message));
    m.running = false;
  }
  await logAudit(actor ?? SYSTEM, {
    action: "scada.pull", ok: !run.error, ms: run.ms, objectName: trigger === "auto" ? "preluare automată din SCADA" : "preluare din SCADA",
    extra: [
      { label: "Perioada", value: `${iso(run.from)} – ${iso(run.to)}` },
      { label: "Rezultat", value: run.error ? `eroare: ${run.error}` : `${run.newMeters.length} contoare noi, ${run.applied} preluate, ${run.review.length} de verificat, ${run.newerHere} modificate mai nou la noi` },
    ],
  });
  return run;
}

const SYSTEM: AuditActor = { id: "system", name: "Preluare automată din SCADA", email: "", admin: true };

/** Rularea automată: verifică la un minut dacă e pornită și dacă a trecut intervalul. Pornită o singură dată (instrumentation.ts). */
export function startScadaPull(): void {
  const m = mem();
  if (m.timer) return;
  const tick = async () => {
    if (m.running || !tbConfigured()) return;
    try {
      const d = await (await stateColl()).findOne({ _id: "state" });
      if (!d?.auto) return;
      const every = (d.everyMin ?? 60) * 60_000;
      if (d.lastRun && Date.now() - d.lastRun.at < every) return;
      await runPull("auto", null);
    } catch (e) {
      if (!(e as { busy?: boolean }).busy) console.error("[scada-pull] automat:", (e as Error).message);
    }
  };
  m.timer = setInterval(() => void tick(), 60_000);
  m.timer.unref?.();
}


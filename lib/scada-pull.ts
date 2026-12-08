import { CALIBRATION_WAIT_MS, type IntegrationMsg } from "./integration";
import type { ImportItem, InstallerData } from "./installer";
import { METER_NAME } from "./meter-shared";

/**
 * «Preluare din SCADA» (logica, fără rețea / bază de date; vezi lib/services/scada-pull.ts): ce au făcut instalatorii în SCADA de la ultima preluare devine
 * cerere la noi, exact ca la preluarea manuală din 2026-12-07 (vezi importFromScada):
 *  - calibrare aplicată deja de SCADA (ModuleInitialValue schimbat după cerere) ⇒ valoarea de pornire EXACTĂ din SCADA (`initial`);
 *  - calibrare cerută, neaplicată de SCADA ⇒ după ULTIMUL MESAJ primit de noi (ora mesajului, nu ora preluării: mesajele pot sosi întârziat):
 *      niciun mesaj de după cerere încă ⇒ cerere la noi cu ora din SCADA (`calibrateAt`; o aplică primul mesaj de după ea, dacă e în 7 h);
 *      mesaj de după cerere, în 7 h, primit deja la noi ⇒ impulsurile lui devin valoarea de pornire; abia după 7 h fără mesaj ⇒ «de verificat»;
 *  - litri schimbați FĂRĂ calibrare la un contor care are deja volum ⇒ NU se aplică singur (volumul s-ar schimba brusc): «de verificat»;
 *  - seria contorului, coordonatele, bifele, localitatea, comentariul ⇒ în datele de montaj (installer_data).
 * Repetarea aceleiași preluări nu schimbă nimic (ce e deja la noi se sare).
 */
export const PULL_KEYS = ["Instalation_Litres", "ModuleWriteInitial", "ModuleInitialValue", "ContorNr", "latitude", "longitude", "Aragaz", "Cazan", "Incalzire", "locationModule", "Comments"] as const;
const FORM_KEYS = ["ContorNr", "latitude", "longitude", "Aragaz", "Cazan", "Incalzire", "locationModule", "Comments"] as const;

/** o modificare făcută de un om în SCADA (jurnalul ATTRIBUTES_UPDATED), doar cheile de mai sus */
export type ScadaEvent = { t: number; user: string; id: string; name: string; keys: Record<string, unknown> };
/** atributele de server ale dispozitivului, acum: valoarea și momentul ultimei schimbări */
export type ScadaAttrs = Record<string, { v: unknown; t: number }>;
/** starea contorului la noi */
export type OurMeter = { litres: number | null; mi: number | null; hasVolume: boolean; calibratedAt: number | null; /** ora ultimului mesaj cu impulsuri primit la noi și impulsurile lui */ lastAt?: number | null; pulse?: number | null };
export type PullItem = ImportItem & { form?: Partial<InstallerData> };
export type PullReview = { id: string; name: string; why: string };

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const x = Number(String(v).replace(",", "."));
  return Number.isFinite(x) ? x : null;
};
const bool = (v: unknown): boolean => v === true || String(v).toLowerCase() === "true";

/** Valorile din formularul de montaj, așa cum le are acum SCADA, doar pentru câmpurile atinse de instalator. */
function formOf(touched: Set<string>, a: ScadaAttrs): Partial<InstallerData> {
  const f: Partial<InstallerData> = {};
  for (const k of FORM_KEYS) {
    if (!touched.has(k) || !a[k]) continue;
    const v = a[k].v;
    if (k === "ContorNr") f.ContorNr = String(v ?? "").trim().slice(0, 40);
    else if (k === "latitude" || k === "longitude") { const x = num(v); if (x !== null && Math.abs(x) <= (k === "latitude" ? 90 : 180) && x !== 0) f[k] = x; }
    else if (k === "Aragaz" || k === "Cazan" || k === "Incalzire") f[k] = bool(v);
    else if (k === "locationModule") { const s = String(v ?? "").trim(); f.locationModule = s === "na" ? "" : s.slice(0, 80); }
    else f.Comments = String(v ?? "").slice(0, 500);
  }
  return f;
}

export function planPull(events: ScadaEvent[], attrs: Map<string, ScadaAttrs>, ours: Map<string, OurMeter>): { items: PullItem[]; review: PullReview[] } {
  const byId = new Map<string, ScadaEvent[]>();
  for (const e of [...events].sort((x, y) => x.t - y.t)) { const l = byId.get(e.id); if (l) l.push(e); else byId.set(e.id, [e]); }
  const items: PullItem[] = [], review: PullReview[] = [];
  for (const [id, evs] of byId) {
    const a = attrs.get(id), o = ours.get(id), name = evs[evs.length - 1].name;
    if (!a || !o) continue; // nu există la noi (contoarele noi se creează înainte) sau SCADA nu a răspuns pentru el
    const last = evs[evs.length - 1];
    const it: PullItem = { id, name, by: last.user, at: last.t };
    const touched = new Set(evs.flatMap((e) => Object.keys(e.keys)));
    const L = num(a.Instalation_Litres?.v), MI = a.ModuleInitialValue, mi = MI ? num(MI.v) : null;
    const lastReq = evs.filter((e) => "ModuleWriteInitial" in e.keys && bool(e.keys.ModuleWriteInitial)).at(-1)?.t ?? null;
    if (lastReq !== null) {
      if (L === null) review.push({ id, name, why: "calibrare cerută fără litri în SCADA" });
      else if (MI && MI.t > lastReq && mi !== null && Number.isInteger(mi)) {
        if (!(o.mi === mi && o.litres === L)) Object.assign(it, { litres: L, initial: mi, initialAt: MI.t });
      } else if (o.calibratedAt !== null && o.calibratedAt >= lastReq) {
        // calibrat deja la noi după cerere
      } else if (o.lastAt === null || o.lastAt === undefined || o.lastAt < lastReq) Object.assign(it, { litres: L, calibrateAt: lastReq });
      else if (o.lastAt - lastReq <= CALIBRATION_WAIT_MS && o.pulse !== null && o.pulse !== undefined && Number.isInteger(o.pulse)) Object.assign(it, { litres: L, initial: o.pulse, initialAt: o.lastAt });
      else review.push({ id, name, why: "calibrare cerută în SCADA, fără niciun mesaj în cele 7 ore de după cerere: de cerut din nou" });
    } else if (touched.has("ModuleInitialValue") && mi !== null && Number.isInteger(mi) && mi !== o.mi) {
      // valoarea de pornire scrisă de mână în SCADA: SCADA calculează imediat cu ea
      Object.assign(it, { initial: mi, initialAt: MI!.t, ...(L !== null ? { litres: L } : {}) });
    } else if (touched.has("Instalation_Litres") && L !== null && L !== o.litres) {
      if (!o.hasVolume) it.litres = L;
      else review.push({ id, name, why: `litri schimbați în SCADA ${o.litres ?? "—"} → ${L} fără calibrare: nepreluați (volumul s-ar schimba brusc), de verificat cu instalatorul` });
    }
    const form = formOf(touched, a);
    if (Object.keys(form).length) it.form = form;
    if (it.litres !== undefined || it.initial !== undefined || it.calibrateAt !== undefined || it.form) items.push(it);
  }
  return { items, review };
}

/** un dispozitiv din lista SCADA */
export type ScadaDevice = { id: string; name: string; type: string; customerId: string | null; createdTime: number; label: string | null };
const NULL_ID = "13814000-1dd2-11b2-8080-808080808080";

/** Mesajul care creează la noi un contor nou din SCADA (null = nu e contor de gaz: nume sau devEUI nepotrivit). Datele de montaj vin apoi prin planPull. */
export function newMeterMsg(d: ScadaDevice, a: ScadaAttrs | undefined): IntegrationMsg | null {
  const eui = String(a?.devEUI?.v ?? "").trim().toLowerCase();
  if (!METER_NAME.test(d.name.trim()) || !/^[0-9a-f]{16}$/.test(eui) || !/^[0-9a-f-]{36}$/.test(d.id)) return null;
  return {
    id: d.id, name: d.name.trim(), eui,
    tb: { type: d.type, customerId: d.customerId && d.customerId !== NULL_ID ? d.customerId : null, createdTime: d.createdTime, label: d.label ?? null },
    bill: null, attrs: { devEUI: eui }, tel: {},
  };
}

import { createHash } from "node:crypto";
import { latestOf, mergeDerive, type IntegrationMsg, type MeterDocIng } from "./integration";
import { nameKey } from "./integration-uplink";
import { GAS_CUSTOMERS } from "./meter-scope";
import { buildDocs, hashBody, indexBilling, type Bill, type Dev } from "./meter-sync";
import { FLAG, METER_NAME } from "./meter-shared";

/**
 * Întreținerea contoarelor DOAR din datele noastre (fără SCADA), rulată din oră în oră (scripts/sync-meters.ts). Funcții pure, testate în `npm run check`:
 *  - «Inactiv»: fără niciun mesaj de 7 zile (între 24 h și 7 zile contorul e doar galben în tabel, după vechimea citirii);
 *  - facturarea nouă din getmgdb ajunge pe contoare;
 *  - contoarele NOI apar din mesajele păstrate ca «contor necunoscut», doar dacă numărul radio din nume există în facturarea de gaz.
 */
export const INACTIVE_AFTER_MS = 7 * 24 * 3_600_000;

/**
 * Atributele după trecerea timpului: «inactiv» doar după 7 zile fără mesaje. Cel marcat inactiv mai devreme (regula veche, de 24 h) redevine activ.
 * Un mesaj nou îl face oricum activ (mergeDerive).
 */
export function markInactive(attrs: MeterDocIng["attrs"], now: number): MeterDocIng["attrs"] {
  const last = Number(attrs.lastActivityTime);
  if (!Number.isFinite(last) || last <= 0) return attrs;
  if (now - last > INACTIVE_AFTER_MS) return attrs.active === false ? attrs : { ...attrs, active: false, inactivityAlarmTime: last + INACTIVE_AFTER_MS };
  if (attrs.active !== false) return attrs;
  const back: MeterDocIng["attrs"] = { ...attrs, active: true };
  delete back.inactivityAlarmTime;
  return back;
}

const dateOf = (v: unknown): number => {
  const s = String(v ?? "").trim();
  const t = /^\d{11,13}$/.test(s) ? Number(s) : Date.parse(s);
  return Number.isFinite(t) ? t : 0;
};

/**
 * Facturarea e de încredere doar dacă acoperă cel puțin 80% din contoarele care au deja facturare: o listă goală sau tăiată nu are voie să șteargă conturile și adresele.
 */
export function billingUsable(docs: Pick<MeterDocIng, "tb" | "bill">[], billing: Bill[]): boolean {
  if (billing.length === 0) return false;
  const { byRadio } = indexBilling(billing);
  let had = 0, still = 0;
  for (const d of docs) {
    if (!d.bill) continue;
    had++;
    const serial = METER_NAME.exec(d.tb.name)?.[2];
    if (serial && byRadio.has(serial)) still++;
  }
  return had === 0 || still >= had * 0.8;
}

/** Recalculează toate contoarele și întoarce DOAR documentele schimbate. `billing` null = facturarea de acum rămâne. */
export function rebuildLocal(docs: MeterDocIng[], billing: Bill[] | null, now: Date): MeterDocIng[] {
  const devices: Dev[] = docs.map((d) => ({ id: { id: d._id }, name: d.tb.name, type: d.tb.type, label: d.tb.label, createdTime: d.tb.createdTime, customerId: d.tb.customerId ? { id: d.tb.customerId } : null }));
  const fresh = billing ? indexBilling(billing).byRadio : null;
  const attrsById = new Map<string, MeterDocIng["attrs"]>();
  const latest = new Map(docs.map((d) => {
    const attrs = { ...markInactive(d.attrs, now.getTime()) };
    // «CC&B update»: data veche păstrată ca atribut nu are voie să ascundă una mai nouă din facturare
    const serial = METER_NAME.exec(d.tb.name)?.[2];
    const row = serial ? fresh?.get(serial) : undefined;
    if (row && attrs.UPDATED_DATE !== undefined && dateOf(row.UPDATED_DATE) > dateOf(attrs.UPDATED_DATE)) delete attrs.UPDATED_DATE;
    attrsById.set(d._id, attrs);
    return [d._id, latestOf(d.tel, attrs)] as const;
  }));
  const built = buildDocs(devices, billing ?? [], latest, now, billing ? undefined : { billById: new Map(docs.map((d) => [d._id, d.bill as Bill])) }).docs;
  const out: MeterDocIng[] = [];
  built.forEach((b, i) => {
    const old = docs[i];
    if ((b.s.cl ?? null) === null && old.s.cl) b.s.cl = old.s.cl; // data calibrării nu se poate recalcula: rămâne
    const body = { s: b.s, tb: b.tb, bill: b.bill, attrs: { ...attrsById.get(old._id), ...b.attrs }, tel: b.tel };
    const h = hashBody(body);
    if (h !== old.h) out.push({ _id: old._id, updatedAt: now, h, ...body, ...(old.ing !== undefined ? { ing: old.ing } : {}) });
  });
  return out;
}

export type UnknownDevice = { eui: string; name: string; profile: string };

/** Id-ul unui contor nou: UUID stabil din devEUI (aceeași formă ca id-urile existente). */
export function meterIdFor(eui: string): string {
  const h = createHash("sha1").update(`meter:${eui.toLowerCase()}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Contoarele noi: dispozitive care trimit mesaje, nu există în aplicație (nici după devEUI, nici după nume) și al căror număr radio e în facturarea de gaz.
 * Ce nu e în facturare (alte tipuri de dispozitive, teste) NU devine contor; mesajele lui rămân păstrate.
 */
export function newMeters(unknown: UnknownDevice[], docs: Pick<MeterDocIng, "tb" | "s">[], billing: Bill[], now: Date): MeterDocIng[] {
  const { byRadio } = indexBilling(billing);
  const euis = new Set(docs.map((d) => d.s.e).filter(Boolean));
  const names = new Set(docs.map((d) => nameKey(d.tb.name)).filter(Boolean));
  const out = new Map<string, MeterDocIng>();
  for (const u of unknown) {
    const eui = u.eui.trim().toLowerCase(), key = nameKey(u.name);
    if (!/^[0-9a-f]{16}$/.test(eui) || !key || euis.has(eui) || names.has(key)) continue;
    const row = byRadio.get(METER_NAME.exec(u.name.trim())![2]);
    if (!row) continue;
    const fil = String(row.FIL ?? "").trim();
    const msg: IntegrationMsg = {
      id: meterIdFor(eui), name: u.name.trim(), eui,
      tb: { type: u.profile, customerId: GAS_CUSTOMERS.find((c) => c.fil === fil)?.id ?? null, createdTime: now.getTime(), label: null },
      bill: row, attrs: { devEUI: eui, ...(row.SP_ID ? { SPID: String(row.SP_ID) } : {}) }, tel: {},
    };
    const doc = mergeDerive(null, msg.id!, msg, now).doc;
    doc.s.fl &= ~(FLAG.ACTIVE | FLAG.INACTIVE); // starea se știe abia după primul mesaj aplicat
    names.add(key);
    euis.add(eui);
    out.set(doc._id, doc);
  }
  return [...out.values()];
}

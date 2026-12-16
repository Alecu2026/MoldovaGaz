import { FLAG } from "./meter-shared";
import { CLIENT_KEYS, SERVER_KEYS, buildDocs, hashBody, type Bill, type Dev, type MeterDoc, type TbLatest } from "./meter-sync";
import { eventToMsg, looksLikeEvent, looksLikeUplink, normTs, uplinkToMsg } from "./integration-uplink";

export { normTs };

/**
 * INTEGRARE: mesaje de contor primite DIRECT de la rețeaua LoRaWAN / antene (nu din SCADA), în aceeași formă ca documentul unui contor din aplicație:
 *   { id?, tb: { name, type, customerId, createdTime, label }, bill?, attrs?, tel: { <cheie>: { t: <moment ms>, v: <valoare> } } }
 * `s` (rezumatul) NU se ia din mesaj: se DERIVĂ ca la sincronizarea din SCADA (aceeași funcție `buildDocs`), deci stările, filiala, căutarea etc. ies identic.
 * Fără rețea, fără baze de date: funcții pure, testate în `npm run check`.
 */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_BATCH = 1000;
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_TEL = 100, MAX_ATTRS = 200, MAX_BILL = 60, MAX_STR = 512;
const KEY = /^[A-Za-z0-9_:. -]{1,64}$/;
/** chei care nu se păstrează niciodată (chei de rețea LoRaWAN, secrete) */
const SENSITIVE = /key|secret|token|pass|credential|nwk|appskey/i;
const FUTURE_MS = 36 * 3_600_000;

/** O antenă care a auzit un mesaj: id (devine cheia), nume, poziție (grade, sau null), semnal. */
export type GwHit = { id: string; name: string; la: number | null; lo: number | null; rssi: number | null; snr: number | null };

export type IntegrationMsg = {
  id: string | null;
  name: string | null;
  eui: string | null;
  tb: { type?: string; customerId?: string | null; createdTime?: number; label?: string | null };
  bill: Bill | null;
  attrs: Record<string, string | number | boolean>;
  tel: Record<string, { t: number; v: string }>;
  /** cheia de nume „model_serie_an” (fără prefixul S / SN): potrivire de rezervă a contorului pentru uplink-uri (vezi integration-uplink.ts) */
  nameKey?: string | null;
  /** antenele (gateway-uri) care au auzit mesajul, din `rxInfo` (vezi lib/services/gateways.ts); coordonatele lipsesc când antena nu are poziție validă */
  gws?: GwHit[];
  /** contorul de impulsuri al uplink-ului (1 impuls = 10 L); volumul total se calculează la aplicare din atributele contorului */
  pulse?: { t: number; v: number } | null;
  /** contorul de cadre LoRaWAN al uplink-ului: un mesaj cu fCnt mai mic decât cel deja primit e vechi și nu are voie să dea valorile înapoi */
  fcnt?: number | null;
  /** valorile pe ore din mesaj: [momentul, impulsuri]; se salvează în istoricul nostru pe ore (lib/meter-hours.ts) */
  hrs?: [number, number][];
  /** canalul după formă: «http» = integrarea HTTP a ChirpStack (objectJSON / devEUI în base64), «mqtt» = JSON-ul trimis de Node-RED */
  via?: "mqtt" | "http";
};
export type Parsed = { ok: true; msg: IntegrationMsg } | { ok: false; error: string };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

function scalar(v: unknown): string | null {
  if (typeof v === "string") return v.length <= MAX_STR ? v : null;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : null;
  if (typeof v === "boolean") return String(v);
  if (isObj(v) || Array.isArray(v)) {
    const s = JSON.stringify(v);
    return s.length <= MAX_STR ? s : null;
  }
  return null;
}

export function parseMessage(x: unknown, now: number = Date.now()): Parsed {
  if (looksLikeUplink(x)) return uplinkToMsg(x, now); // uplink brut de la serverul LoRaWAN (ChirpStack / Jooby)
  if (looksLikeEvent(x)) return eventToMsg(x, now); // eveniment de stare / eroare al serverului LoRaWAN (fără uplink)
  if (!isObj(x)) return { ok: false, error: "mesajul trebuie să fie un obiect JSON" };
  const tbIn = isObj(x.tb) ? x.tb : {};
  const idRaw = typeof x.id === "string" ? x.id.trim() : typeof tbIn.id === "string" ? tbIn.id.trim() : "";
  if (idRaw && !UUID.test(idRaw)) return { ok: false, error: "id invalid (se așteaptă UUID-ul dispozitivului)" };
  const nameRaw = typeof tbIn.name === "string" ? tbIn.name : typeof x.name === "string" ? x.name : "";
  const name = nameRaw.trim().slice(0, 128) || null;
  const attrsIn = isObj(x.attrs) ? x.attrs : {};
  const euiRaw = typeof attrsIn.devEUI === "string" ? attrsIn.devEUI : typeof x.eui === "string" ? x.eui : isObj(x.s) && typeof x.s.e === "string" ? x.s.e : "";
  const eui = /^[0-9a-f]{16}$/i.test(euiRaw.trim()) ? euiRaw.trim().toLowerCase() : null;
  if (!idRaw && !name && !eui) return { ok: false, error: "lipsește identificarea contorului (id, tb.name sau attrs.devEUI)" };

  // momentul mesajului (pentru valorile date simplu, fără {t, v})
  const msgTs = normTs(x.ts ?? x.t ?? x.updatedAt ?? x.time) ?? now;

  const tel: IntegrationMsg["tel"] = {};
  const telIn = isObj(x.tel) ? x.tel : {};
  const telKeys = Object.keys(telIn);
  if (telKeys.length > MAX_TEL) return { ok: false, error: `prea multe chei în tel (maximum ${MAX_TEL})` };
  for (const k of telKeys) {
    if (!KEY.test(k) || SENSITIVE.test(k)) continue;
    const e = telIn[k];
    let t: number | null = msgTs, raw: unknown = e;
    // „intrare cu moment” = obiect cu `t` (sau `ts`) ȘI `v` (sau `value`); orice alt obiect (ex. battery: { remCapacity: 80 }) e o valoare, cu momentul mesajului
    if (isObj(e) && ("t" in e || "ts" in e) && ("v" in e || "value" in e)) {
      t = normTs(e.t ?? e.ts);
      raw = e.v ?? e.value;
    }
    if (t === null) return { ok: false, error: `tel.${k}: moment invalid (se așteaptă milisecunde sau text ISO)` };
    if (t > now + FUTURE_MS) return { ok: false, error: `tel.${k}: momentul e în viitor` };
    const v = scalar(raw);
    if (v === null) return { ok: false, error: `tel.${k}: valoare invalidă (text, număr, boolean sau obiect scurt)` };
    tel[k] = { t, v };
  }

  const attrs: IntegrationMsg["attrs"] = {};
  const aKeys = Object.keys(attrsIn);
  if (aKeys.length > MAX_ATTRS) return { ok: false, error: `prea multe atribute (maximum ${MAX_ATTRS})` };
  for (const k of aKeys) {
    if (!KEY.test(k) || SENSITIVE.test(k)) continue;
    const v = attrsIn[k];
    if (typeof v === "string") { if (v.length <= MAX_STR) attrs[k] = v; }
    else if (typeof v === "number") { if (Number.isFinite(v)) attrs[k] = v; }
    else if (typeof v === "boolean") attrs[k] = v;
  }

  let bill: Bill | null = null;
  if (isObj(x.bill)) {
    bill = {};
    const bk = Object.keys(x.bill);
    if (bk.length > MAX_BILL) return { ok: false, error: `bill: prea multe câmpuri (maximum ${MAX_BILL})` };
    for (const k of bk) {
      if (!KEY.test(k)) continue;
      const v = x.bill[k];
      bill[k] = typeof v === "string" ? v.trim().slice(0, MAX_STR) : typeof v === "number" && Number.isFinite(v) ? v : null;
    }
  }

  const createdTime = normTs(tbIn.createdTime);
  const msg: IntegrationMsg = {
    id: idRaw ? idRaw.toLowerCase() : null,
    name,
    eui,
    tb: {
      ...(typeof tbIn.type === "string" ? { type: tbIn.type.trim().slice(0, 128) } : {}),
      ...(typeof tbIn.customerId === "string" && UUID.test(tbIn.customerId) ? { customerId: tbIn.customerId.toLowerCase() } : tbIn.customerId === null ? { customerId: null } : {}),
      ...(createdTime !== null ? { createdTime } : {}),
      ...(typeof tbIn.label === "string" ? { label: tbIn.label.trim().slice(0, 128) || null } : tbIn.label === null ? { label: null } : {}),
    },
    bill,
    attrs,
    tel,
    nameKey: null,
    pulse: null,
    fcnt: null,
  };
  if (aKeysEmpty(msg) && Object.keys(tel).length === 0 && !bill) return { ok: false, error: "mesaj fără date (tel, attrs sau bill)" };
  return { ok: true, msg };
}
const aKeysEmpty = (m: IntegrationMsg) => Object.keys(m.attrs).length === 0;

/** Îmbină două mesaje ale aceluiași contor, `b` fiind cel mai nou: pentru fiecare cheie de telemetrie rămâne valoarea cu momentul cel mai mare. */
/** „Mai vechi” după contorul de cadre LoRaWAN: aceeași sesiune (diferența sub 30000, ca să nu confundăm o repornire a contorului de cadre). */
export const isStaleFcnt = (incoming: number | null | undefined, known: number | null | undefined): boolean =>
  incoming !== null && incoming !== undefined && known !== null && known !== undefined && Number.isFinite(known) && incoming < known && known - incoming < 30_000;

/**
 * Un uplink e „vechi” (reluare / retransmitere întârziată) doar dacă: are fCnt mai mic decât cel cunoscut (aceeași sesiune), ora lui (decodeTime) NU e mai nouă decât a celui
 * cunoscut și NU aduce mai multe impulsuri decât cele cunoscute. O reluare își păstrează ora (veche), deci rămâne recunoscută.
 * Un fCnt mai mic cu oră MAI NOUĂ se acceptă: modulul și-a repornit contorul de cadre (reconectare / reactivare la montaj) sau cadrul cunoscut era unul anormal
 * (ex. un singur fCnt 1588 între 734 și 742). Înainte se aruncau astfel de mesaje până la 48 h: volumul stătea, iar litrii și calibrarea instalatorului expirau nefăcute
 * (240 de contoare la 2026-12-16). În SCADA regula nu există: acolo se aplică orice mesaj.
 */
export function isStaleUplink(inc: { fcnt: number | null | undefined; pulse?: number | null; t: number }, known: { fcnt: number; t: number; pulse: number | null }): boolean {
  if (!isStaleFcnt(inc.fcnt, known.fcnt)) return false;
  if (inc.t > known.t) return false;
  if (inc.pulse !== null && inc.pulse !== undefined && known.pulse !== null && inc.pulse > known.pulse) return false;
  return true;
}

/** Ora unui mesaj: a impulsurilor, altfel cea mai nouă valoare din telemetrie (0 = necunoscută). */
const msgTime = (m: IntegrationMsg): number => m.pulse?.t ?? Math.max(0, ...Object.values(m.tel).map((e) => e.t).filter((t) => Number.isFinite(t)));

/** La aceste două contoare regula din SCADA înmulțește Instalation_Litres cu 10 (verificat pe valorile lor). */
const LITRES_X10 = new Set(["S4154_00316107_2025", "S4154_00315947_2025"]);

/**
 * Volumul total în litri, regula din SCADA (1 impuls = 10 L): Instalation_Litres + (impulsuri − ModuleInitialValue) × 10; ModuleInitialValue lipsă = 0.
 * null când lipsește Instalation_Litres sau rezultatul ar fi negativ.
 */
export function litresOf(attrs: Record<string, unknown>, pulse: number, name = ""): number | null {
  const raw = String(attrs.Instalation_Litres ?? "").trim();
  const inst = Number(raw), init = Number(String(attrs.ModuleInitialValue ?? "0").trim());
  if (raw === "" || !Number.isFinite(inst) || !Number.isFinite(init)) return null;
  const litres = (LITRES_X10.has(name) ? inst * 10 : inst) + (pulse - init) * 10;
  return litres >= 0 ? litres : null;
}

/** Cu cât poate depăși volumul calculat pe cel știut plus impulsurile noi, înainte să fie socotit o greșeală în atributele contorului (100 m³). */
const MAX_UNEXPLAINED_L = 100_000;

/**
 * Protecția volumului (vezi mergeDerive): de ce NU se aplică volumul calculat din atribute, sau null dacă se aplică.
 * „scade” = ar da un volum mai mic decât cel știut; „salt” = ar crește cu peste 100 m³ mai mult decât impulsurile noi. `counted` = litrii impulsurilor noi.
 * Aceeași regulă o folosește și lista «Volume de verificat» (lib/volume-check.ts), ca să arate exact contoarele pe care aplicarea le reține.
 */
export type VolumeHold = "scade" | "salt";
export function volumeHold(litres: number, known: number, counted: number): VolumeHold | null {
  if (litres < known - 0.5) return "scade";
  if (litres - known - counted > MAX_UNEXPLAINED_L) return "salt";
  return null;
}
/** Cu atâtea impulsuri în urmă poate veni un mesaj (valoarea de la ora întreagă, după una curentă) fără să fie o nepotrivire: 10 m³. */
const LATE_PULSES = 1000;

/** Cât timp rămâne valabilă o cerere de calibrare («Module Calibration»), ca în SCADA: 7 ore. */
export const CALIBRATION_WAIT_MS = 7 * 3_600_000;
/** Ce a cerut instalatorul și încă n-a ajuns pe contor: un document pe contor, aplicat de următorul mesaj al lui (scris separat de contor, ca un pachet în lucru să nu-l suprascrie). */
export const SETTINGS_COLLECTION = "meter_settings";
export type MeterSetting = {
  _id: string; litres?: number; calibrateAt?: number;
  /** valoarea de pornire a modulului stabilită deja în altă parte (calibrare făcută în SCADA): se pune întocmai, cu momentul ei, la următorul mesaj cu impulsuri */
  initial?: number; initialAt?: number;
  at: number;
};

/** Cât poate fi de veche citirea dinaintea unei zile / luni noi ca să servească drept punct de plecare. */
const BASE_MAX_AGE_MS = 36 * 3_600_000;

/**
 * Consumul zilei, săptămânii (de luni), lunii și anului curent (litri, ora UTC: aceleași chei și aceeași formă ca în SCADA: `t` = începutul perioadei), ținut la fiecare citire nouă:
 * în aceeași perioadă se adună diferența față de citirea anterioară; într-o perioadă nouă se pornește de la citirea anterioară, doar dacă e destul de recentă.
 * Fără punct de plecare de încredere valoarea lipsește (mai bine «—» decât un consum greșit).
 */
export function addConsumption(tel: MeterDoc["tel"], prev: { t: number; litres: number } | null, next: { t: number; litres: number }): void {
  if (!prev || !Number.isFinite(prev.litres) || !(prev.t > 0) || next.t < prev.t) return;
  const delta = Math.max(0, Math.round(next.litres - prev.litres));
  const d = new Date(next.t);
  const periods = [
    ["dailyConsumption", Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())],
    ["weeklyConsumption", Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7))],
    ["monthlyConsumption", Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)],
    ["yearlyConsumption", Date.UTC(d.getUTCFullYear(), 0, 1)],
  ] as const;
  for (const [key, start] of periods) {
    const cur = tel[key];
    if (cur && cur.t === start && Number.isFinite(Number(cur.v))) tel[key] = { t: start, v: String(Number(cur.v) + delta) };
    else if (prev.t < start && start - prev.t <= BASE_MAX_AGE_MS) tel[key] = { t: start, v: String(delta) };
    else delete tel[key];
  }
}

/** Telemetria și atributele unui document, în forma pe care o citește `buildDocs` (aceeași derivare la fiecare scriere). */
export function latestOf(tel: MeterDoc["tel"], attrs: MeterDoc["attrs"]): TbLatest {
  const latest: TbLatest = { TIME_SERIES: {}, SERVER_ATTRIBUTE: {}, CLIENT_ATTRIBUTE: {} };
  for (const [k, e] of Object.entries(tel)) latest.TIME_SERIES![k] = { ts: e.t, value: e.v };
  for (const k of SERVER_KEYS) {
    const a = k.replace(/:$/, "");
    if (a in attrs && attrs[a] !== null) latest.SERVER_ATTRIBUTE![k] = { ts: 0, value: String(attrs[a]) };
  }
  for (const k of CLIENT_KEYS) {
    const a = `c_${k}`;
    if (a in attrs && attrs[a] !== null) latest.CLIENT_ATTRIBUTE![k] = { ts: 0, value: String(attrs[a]) };
  }
  return latest;
}

export function mergeMsgs(a: IntegrationMsg, b: IntegrationMsg): IntegrationMsg {
  // valorile pe ore se păstrează din ambele mesaje, și când al doilea e un cadru mai vechi
  const hrs = a.hrs || b.hrs ? [...(a.hrs ?? []), ...(b.hrs ?? [])] : undefined;
  // b a sosit după a, dar e un cadru mai vechi (fCnt mai mic și ora lui nu e mai nouă); un fCnt mai mic cu oră mai nouă = contor de cadre repornit, se îmbină normal
  if (isStaleFcnt(b.fcnt, a.fcnt) && msgTime(b) <= msgTime(a) && !(b.pulse && a.pulse && b.pulse.v > a.pulse.v)) return hrs ? { ...a, hrs } : a;
  const tel = { ...a.tel };
  for (const [k, e] of Object.entries(b.tel)) if (!tel[k] || e.t >= tel[k].t) tel[k] = e;
  // contorul de impulsuri cu momentul cel mai nou
  const pulse = a.pulse && b.pulse ? (b.pulse.t >= a.pulse.t ? b.pulse : a.pulse) : b.pulse ?? a.pulse ?? null;
  return { id: b.id ?? a.id, name: b.name ?? a.name, eui: b.eui ?? a.eui, nameKey: b.nameKey ?? a.nameKey ?? null, tb: { ...a.tb, ...b.tb }, bill: b.bill ?? a.bill, attrs: { ...a.attrs, ...b.attrs }, tel, pulse, fcnt: b.fcnt ?? a.fcnt ?? null, ...(b.gws ?? a.gws ? { gws: b.gws ?? a.gws } : {}), ...(hrs ? { hrs } : {}) };
}

export type MeterDocIng = MeterDoc & { ing?: number };
export type Derived = {
  doc: MeterDocIng;
  status: "created" | "updated" | "unchanged";
  /** ce s-a consumat din cererea instalatorului: litrii puși pe contor / calibrarea făcută sau expirată */
  used?: { litres: boolean; calibration: boolean };
  /** volumul calculat nu se potrivește cu cel știut (atribute greșite sau o calibrare nefăcută): n-a fost aplicat */
  held?: boolean;
  /** momentul mesajului care a calibrat modulul (valorile pe ore dinaintea lui se calculau cu alt punct de pornire) */
  calibratedAt?: number;
};

/**
 * Documentul contorului după mesaj: îmbină mesajul peste documentul existent (telemetria cu momentul cel mai nou câștigă, atributele se suprascriu,
 * facturarea rămâne dacă mesajul nu o aduce) și DERIVĂ rezumatul cu aceeași funcție ca la sincronizarea din SCADA.
 * „unchanged” = același conținut ca înainte (nu se scrie nimic). `set` = ce a cerut instalatorul pentru acest contor.
 */
export function mergeDerive(existing: MeterDocIng | null, id: string, msg: IntegrationMsg, now: Date, set?: MeterSetting): Derived {
  // uplink mai vechi decât ce s-a primit deja (retransmitere / reluare): nu are voie să dea volumul sau starea înapoi
  if (existing && existing.tel.fCnt) {
    const exF = Number(existing.tel.fCnt.v), exP = existing.attrs.c_couterPulse !== undefined && existing.attrs.c_couterPulse !== null ? Number(existing.attrs.c_couterPulse) : NaN;
    if (Number.isFinite(exF) && isStaleUplink({ fcnt: msg.fcnt, pulse: msg.pulse?.v ?? null, t: msg.tel.fCnt?.t ?? now.getTime() }, { fcnt: exF, t: existing.tel.fCnt.t, pulse: Number.isFinite(exP) ? exP : null })) return { doc: existing, status: "unchanged" };
  }
  const tel: Record<string, { t: number; v: string }> = { ...(existing?.tel ?? {}) };
  for (const [k, e] of Object.entries(msg.tel)) if (!tel[k] || e.t >= tel[k].t) tel[k] = e;
  const attrs: Record<string, string | number | boolean | null> = { ...(existing?.attrs ?? {}), ...msg.attrs };

  // ca în SCADA: litrii de pe cadran se pun pe contor, iar calibrarea ia impulsurile acestui mesaj drept valoare de pornire a modulului
  const name = msg.name ?? existing?.tb.name ?? "";
  const before = existing?.tel.Volume_m3_Total;
  const pulse = msg.pulse && !(before && msg.pulse.t < before.t) ? msg.pulse : null; // o citire mai veche decât cea cunoscută nu se aplică
  if (set?.litres !== undefined) attrs.Instalation_Litres = String(set.litres);
  // cererea de calibrare se judecă după ORA MESAJULUI (decodeTime), nu după ora sosirii: un mesaj întârziat (coada unui expeditor) de dinaintea cererii nu o consumă,
  // iar cel de după ea o aplică, ca în SCADA (primul mesaj după cerere, cel mult 7 h după ea)
  const reqAt = set?.calibrateAt;
  const msgAt = pulse?.t ?? (Math.max(0, ...Object.values(msg.tel).map((e) => e.t).filter((t) => Number.isFinite(t))) || now.getTime());
  const expired = reqAt !== undefined && msgAt - reqAt > CALIBRATION_WAIT_MS;
  const calibration = reqAt !== undefined && !expired && pulse && pulse.t >= reqAt ? pulse : null;
  if (calibration) {
    attrs.ModuleInitialValue = String(calibration.v);
    attrs.Data_Calibrarii = String(calibration.t);
  }
  // calibrare făcută deja (în SCADA): valoarea de pornire știută se pune întocmai; un mesaj cu mai puține impulsuri decât ea (mai vechi) n-o consumă
  const preset = !calibration && set?.initial !== undefined && Number.isFinite(set.initial) && pulse && pulse.v >= set.initial ? set : null;
  if (preset) {
    attrs.ModuleInitialValue = String(preset.initial);
    attrs.Data_Calibrarii = String(preset.initialAt ?? pulse!.t);
  }

  // volumul total din contorul de impulsuri (vezi litresOf). Verificat pe date reale.
  // Singur, volumul nu scade și nu sare: la unele contoare atributele nu se potrivesc cu volumul știut (calibrare nefăcută, litri greșiți), iar rezultatul ar strica citirea
  // pentru facturare. Se schimbă așa doar printr-o calibrare sau prin litrii introduși la noi.
  let held = false, behind = false;
  if (pulse) {
    const litres = litresOf(attrs, pulse.v, name);
    const last = existing?.attrs.c_couterPulse;
    const prevPulse = last === undefined || last === null || last === "" ? NaN : Number(last);
    const known = before ? Number(before.v) * 1000 : NaN;
    if (litres !== null && Number.isFinite(known) && !calibration && !preset && set?.litres === undefined) {
      const counted = Number.isFinite(prevPulse) ? Math.max(0, pulse.v - prevPulse) * 10 : 0;
      // puțin mai puține impulsuri decât data trecută, iar atributele se potrivesc cu volumul știut: volumul rămâne, dar contorul a citit (nu e «fără date»)
      behind = pulse.v < prevPulse && prevPulse - pulse.v <= LATE_PULSES && Math.abs((litresOf(attrs, prevPulse, name) ?? NaN) - known) <= 0.5;
      held = !behind && volumeHold(litres, known, counted) !== null;
    }
    // ca în SCADA: litrii numărați de modul (coloana instalatorului) și consumul din diferența lor, și când volumul total nu se poate calcula.
    // O calibrare sau alți litri de instalare schimbă volumul, dar nu sunt gaz consumat.
    const seen = existing?.tel.Volume_Liters;
    const prevModule = seen && (!before || seen.t >= before.t) ? { t: seen.t, litres: Number(seen.v) } : before && Number.isFinite(prevPulse) ? { t: before.t, litres: prevPulse * 10 } : null;
    if (!behind && !(seen && pulse.t < seen.t)) {
      addConsumption(tel, prevModule, { t: pulse.t, litres: pulse.v * 10 });
      tel.Volume_Liters = { t: pulse.t, v: String(pulse.v * 10) };
    }
    if (behind && before) {
      tel.Volume_m3_Total = { t: pulse.t, v: before.v };
      tel.Volume_m3_Total_ts = { t: pulse.t, v: before.v };
    } else if (litres !== null && !held) {
      tel.Volume_m3_Total = { t: pulse.t, v: (litres / 1000).toFixed(3) };
      tel.Volume_m3_Total_ts = { t: pulse.t, v: tel.Volume_m3_Total.v }; // activitatea (citirea) se țese după aceeași valoare, ca să nu rămână în urma unei valori vechi
      attrs.c_couterPulse = String(pulse.v);
      attrs.c_Volume_m3 = (pulse.v / 100).toFixed(2);
    }
  }

  const customerId = msg.tb.customerId !== undefined ? msg.tb.customerId : existing?.tb.customerId ?? null;
  const dev: Dev = {
    id: { id },
    name,
    type: msg.tb.type ?? existing?.tb.type ?? "",
    label: msg.tb.label !== undefined ? msg.tb.label : existing?.tb.label ?? null,
    createdTime: msg.tb.createdTime ?? existing?.tb.createdTime ?? 0,
    customerId: customerId ? { id: customerId } : null,
  };

  const latest = latestOf(tel, attrs);
  const bill = msg.bill ?? existing?.bill ?? null;
  const built = buildDocs([dev], [], new Map([[id, latest]]), now, { billById: new Map([[id, bill as Bill | null]]) as Map<string, Bill> }).docs[0];

  // „Serie repetată” se stabilește din lista tuturor dispozitivelor (la sincronizare), nu din mesaj: se păstrează ce era
  if (existing && (existing.s.fl & FLAG.DUP) !== 0) {
    built.s.fl |= FLAG.DUP;
    if (existing.tb.dupWith) built.tb.dupWith = existing.tb.dupWith;
  }
  // data calibrării = momentul atributului ModuleInitialValue din SCADA; din mesaj nu se știe (atributele vin fără moment), deci se păstrează cea de la sincronizare
  if ((built.s.cl ?? null) === null && existing?.s.cl) built.s.cl = existing.s.cl;
  // atributele pe care mesajul nu le conține rămân (buildDocs păstrează doar cheile cunoscute)
  const body = { s: built.s, tb: built.tb, bill: built.bill, attrs: { ...(existing?.attrs ?? {}), ...built.attrs }, tel: built.tel };
  const doc: MeterDocIng = { _id: id, updatedAt: now, h: hashBody(body), ...body };
  const status = !existing ? "created" : existing.h === doc.h ? "unchanged" : "updated";
  return {
    doc, status,
    // litrii rămân în așteptare până îi folosește un mesaj cu impulsuri
    ...(set ? { used: { litres: set.litres !== undefined && pulse !== null, calibration: calibration !== null || expired || preset !== null } } : {}),
    ...(held ? { held } : {}),
    ...(calibration ? { calibratedAt: calibration.t } : preset ? { calibratedAt: preset.initialAt ?? pulse!.t } : {}),
  };
}

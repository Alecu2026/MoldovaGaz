import { METER_NAME } from "./meter-shared";
import type { GwHit, IntegrationMsg, Parsed } from "./integration";

/**
 * Adaptor pentru uplink-urile BRUTE ale serverului LoRaWAN (ChirpStack, decodor Jooby), așa cum le trimite rețeaua:
 *   { applicationName, deviceName, devEUI, rxInfo: [{ name, rssi, loRaSNR, … }], txInfo: { frequency }, fCnt, fPort,
 *     object: { decodeTime, decoded: [ { ieType: "CurrentDataMul" | "LastEventSeq" | "DeviceStatus" | "HoursDataMul" | …, … } ] } }
 * Le transformă în același `IntegrationMsg` ca mesajul în forma documentului de contor, deci intră pe același drum (îmbinare, derivare, istoric). Fără rețea, fără baze de date.
 *
 * Reguli (verificate pe datele reale):
 *  - contorul: `devEUI` (nume `deviceName` fără prefixul S / SN, deci se normalizează la `model_serie_an`);
 *  - momentul mesajului: `object.decodeTime` (ca `decodeTime` din SCADA), nu `rxInfo.time` (ceasul antenei poate fi greșit);
 *  - impulsuri (contorul de volum), ca în SCADA: cadrul CurrentDataMul / CurrentData; fără el, ULTIMA valoare din HoursDataMul / HoursData (cele mai multe mesaje sunt așa;
 *    se ia și când ceasul contorului e greșit, cu momentul mesajului); modulele ACC: `object.CounterVal` (canalul 0). Volumul total se calculează la aplicare, din atributele contorului
 *    (volum total [L] = Instalation_Litres + (impulsuri − ModuleInitialValue) × 10), vezi mergeDerive;
 *  - stare: cadrul LastEventSeq (batteryTooLowVoltage, buttonPressed, magnet, offline); baterie și temperatură: cadrul DeviceStatus;
 *  - `ieType` = tipul ULTIMULUI cadru, ca în SCADA.
 */
/** Moment în ms: număr în ms (sau în secunde) ori text ISO. null = invalid. */
export function normTs(x: unknown): number | null {
  let t: number;
  if (typeof x === "number") t = x;
  else if (typeof x === "string" && x.trim() !== "") t = /^\d+(\.\d+)?$/.test(x.trim()) ? Number(x) : Date.parse(x);
  else return null;
  if (!Number.isFinite(t)) return null;
  if (t >= 1e9 && t < 1e11) t *= 1000; // secunde
  return t >= 1e11 && t <= 4e12 ? Math.round(t) : null;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** 8 octeți în base64 (12 caractere, cu un «=») → 16 cifre hex; 16 cifre hex rămân hex (litere mici). Altceva ⇒ null. Integrarea HTTP a ChirpStack trimite devEUI și gatewayID în base64. */
export function euiOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (/^[0-9a-f]{16}$/i.test(t)) return t.toLowerCase();
  if (/^[A-Za-z0-9+/]{11}=$/.test(t)) {
    const b = Buffer.from(t, "base64");
    return b.length === 8 ? b.toString("hex") : null;
  }
  return null;
}

/** Id-ul unei antene (gatewayID): base64 de 8 octeți → hex (ca pe MQTT, ca aceeași antenă să fie una singură pe ambele canale); orice altceva rămâne cum e. */
export const hexId = (v: string): string => euiOf(v) ?? v;

/** Obiectul decodat al uplink-ului: `object` (MQTT) sau `objectJSON` (integrarea HTTP a ChirpStack: același obiect, ca text JSON). */
export function objectOf(x: Record<string, unknown>): Record<string, unknown> {
  if (isObj(x.object)) return x.object;
  if (typeof x.objectJSON === "string" && x.objectJSON.length <= 100_000) {
    try {
      const o: unknown = JSON.parse(x.objectJSON);
      if (isObj(o)) return o;
    } catch {
      /* text care nu e JSON: se ignoră */
    }
  }
  return {};
}

/** Canalul uplink-ului după format: integrarea HTTP are `objectJSON` și devEUI / gatewayID în base64; JSON-ul din MQTT are devEUI hex. */
export const uplinkVia = (x: Record<string, unknown>): "mqtt" | "http" =>
  typeof x.objectJSON === "string" || (typeof x.devEUI === "string" && !/^[0-9a-f]{16}$/i.test(x.devEUI.trim())) ? "http" : "mqtt";

export const looksLikeUplink = (x: unknown): x is Record<string, unknown> =>
  isObj(x) && typeof x.devEUI === "string" && (isObj(x.object) || typeof x.objectJSON === "string" || Array.isArray(x.rxInfo)) && x.tel === undefined && x.tb === undefined;

const EVENT_META = new Set(["applicationID", "applicationName", "deviceName", "devEUI", "devAddr", "deviceProfileName", "tags", "time", "publishedAt", "timestamp"]);

/**
 * Evenimentele serverului LoRaWAN care NU sunt uplink-uri (stare de dispozitiv: { devEUI, margin, batteryLevel, externalPowerSource, … }, erori / jurnal: { devEUI, type, error }):
 * au devEUI și câmpuri simple, dar nu au nici `object`, nici `rxInfo`, nici forma documentului de contor.
 */
export const looksLikeEvent = (x: unknown): x is Record<string, unknown> =>
  isObj(x) && typeof x.devEUI === "string" && euiOf(x.devEUI) !== null && x.object === undefined && x.objectJSON === undefined && x.rxInfo === undefined && x.tel === undefined && x.tb === undefined && x.attrs === undefined &&
  Object.keys(x).some((k) => !EVENT_META.has(k));

/** Eveniment → telemetrie simplă (margin, batteryLevel, …; type / error ⇒ evType / evError). Nu atinge volumul și nu schimbă starea „activ” (nu e un mesaj al contorului). */
export function eventToMsg(x: Record<string, unknown>, now: number = Date.now()): Parsed {
  const eui = euiOf(x.devEUI);
  if (!eui) return { ok: false, error: "eveniment: devEUI invalid (se așteaptă 16 cifre hexazecimale sau 8 octeți în base64)" };
  const t = Math.min(now, normTs(x.time ?? x.publishedAt ?? x.timestamp) ?? now);
  const tel: IntegrationMsg["tel"] = {};
  for (const [k, v] of Object.entries(x)) {
    if (EVENT_META.has(k)) continue;
    const key = k === "type" ? "evType" : k === "error" ? "evError" : k;
    if (!/^[A-Za-z0-9_]{1,64}$/.test(key)) continue;
    if (typeof v === "number" && Number.isFinite(v)) tel[key] = { t, v: String(v) };
    else if (typeof v === "boolean") tel[key] = { t, v: String(v) };
    else if (typeof v === "string" && v.length <= 512) tel[key] = { t, v };
  }
  const dev = typeof x.deviceName === "string" ? x.deviceName.trim() : "";
  return { ok: true, msg: { id: null, name: null, eui, nameKey: nameKey(dev), tb: {}, bill: null, attrs: { devEUI: eui }, tel, pulse: null, fcnt: null } };
}

/** „2154_00073058_2022”, „S2154_00073058_2022” și „SN2154_00073058_2022” → „2154_00073058_2022”; alt nume ⇒ null. */
export function nameKey(name: string | null | undefined): string | null {
  const m = name ? METER_NAME.exec(name.trim()) : null;
  return m ? `${m[1]}_${m[2]}_${m[3]}` : null;
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x)) ? Number(x) : null);

export function uplinkToMsg(x: Record<string, unknown>, now: number = Date.now()): Parsed {
  const euiRaw = euiOf(x.devEUI);
  if (!euiRaw) return { ok: false, error: "uplink: devEUI invalid (se așteaptă 16 cifre hexazecimale sau 8 octeți în base64)" };
  const obj = objectOf(x);
  const t = normTs(obj.decodeTime) ?? now;
  if (t > now + 36 * 3_600_000) return { ok: false, error: "uplink: decodeTime în viitor" };
  const rx = Array.isArray(x.rxInfo) && isObj(x.rxInfo[0]) ? (x.rxInfo[0] as Record<string, unknown>) : null;
  const tx = isObj(x.txInfo) ? x.txInfo : null;
  const frames = Array.isArray(obj.decoded) ? obj.decoded.filter(isObj) : [];

  const tel: IntegrationMsg["tel"] = {};
  const put = (k: string, v: unknown) => {
    if (v === null || v === undefined) return;
    const s = typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
    if (s.length <= 512) tel[k] = { t, v: s };
  };
  if (rx) {
    put("rssi", num(rx.rssi));
    put("loRaSNR", num(rx.loRaSNR));
    if (typeof rx.name === "string" && rx.name) put("Concentrator", rx.name);
  }
  const fr = num(tx?.frequency);
  if (fr !== null) put("Frequency", Math.round((fr / 1e6) * 10) / 10);
  const fCnt = num(x.fCnt);
  put("fCnt", fCnt);
  put("fPort", num(x.fPort));
  if (typeof x.applicationName === "string") put("applicationName", x.applicationName);
  if (typeof obj.decodeTime === "string") put("decodeTime", obj.decodeTime);

  let pulse: number | null = null;
  let hourly: number | null = null; // ultima valoare orară din mesaj, în ordinea trimisă
  const sent: [number | null, number][] = []; // valorile pe ore cu ora CEASULUI contorului
  for (const f of frames) {
    if ((f.ieType === "HoursDataMul" || f.ieType === "HoursData") && Array.isArray(f.values)) {
      for (const e of f.values.slice(0, 200)) {
        if (!isObj(e) || !(e.channel === 0 || e.channel === undefined)) continue;
        const ht = normTs(e.time), n = num(e.value);
        if (n !== null && n >= 0 && sent.length < 200) {
          hourly = n;
          sent.push([ht, n]);
        }
      }
      continue;
    }
    if (f.ieType === "CurrentDataMul" && Array.isArray(f.values)) {
      const v = f.values.find((e) => isObj(e) && (e.channel === 0 || e.channel === undefined));
      const n = isObj(v) ? num(v.value) : null;
      if (n !== null && n >= 0) pulse = n;
    } else if (f.ieType === "CurrentData") {
      const n = num(f.value);
      if (n !== null && n >= 0) pulse = n;
    } else if (f.ieType === "LastEventSeq" && isObj(f.status)) {
      for (const k of ["batteryTooLowVoltage", "buttonPressed", "magnet", "offline"]) if (typeof f.status[k] === "boolean") put(k, f.status[k]);
    } else if (f.ieType === "DeviceStatus") {
      if (isObj(f.battery)) put("battery", f.battery);
      put("temp", num(f.temp));
    }
  }
  // ceasul multor contoare e greșit (ex. 2002); SCADA îl corectează cu decalajul contorului. Aici: ultima valoare trimisă e a ultimei ore întregi dinaintea mesajului,
  // deci dacă ceasul e departe de ea, toate orele se mută împreună. Se păstrează cel mult 14 zile înaintea mesajului și cel mult 1 h după.
  const HOUR = 3_600_000, thisHour = Math.floor(t / HOUR) * HOUR, lastSent = sent.length ? sent[sent.length - 1][0] : null;
  const shift = lastSent !== null && Math.abs(thisHour - lastSent) > HOUR ? thisHour - lastSent : 0;
  const hrs: [number, number][] = [];
  for (const [ht, n] of sent) if (ht !== null && ht + shift <= t + HOUR && ht + shift >= t - 14 * 86_400_000) hrs.push([ht + shift, n]);
  // modulele ACC (alt decodor): contorul de impulsuri e direct în obiect
  const acc = frames.length || !(obj.CounterID === undefined || num(obj.CounterID) === 0) ? null : num(obj.CounterVal);
  pulse ??= hourly ?? (acc !== null && acc >= 0 ? acc : null);
  const last = frames.length ? frames[frames.length - 1].ieType : null;
  if (typeof last === "string") put("ieType", last);

  const dev = typeof x.deviceName === "string" ? x.deviceName.trim() : "";
  const attrs: IntegrationMsg["attrs"] = { devEUI: euiRaw, active: true, lastActivityTime: t };
  if (fCnt !== null) attrs.c_fCnt = String(fCnt);
  if (typeof x.applicationName === "string") attrs.c_applicationName = x.applicationName;

  const gws = gatewaysOf(x.rxInfo);
  return {
    ok: true,
    msg: { id: null, name: null, eui: euiRaw, nameKey: nameKey(dev), tb: {}, bill: null, attrs, tel, pulse: pulse !== null ? { t, v: pulse } : null, fcnt: fCnt, via: uplinkVia(x), ...(gws.length ? { gws } : {}), ...(hrs.length ? { hrs } : {}) },
  };
}

/** Poziție validă în Moldova (cu puțină rezervă); (0, 0) și orice în afară = fără poziție. */
export const gwPosition = (la: unknown, lo: unknown): [number, number] | null => {
  const a = num(la), b = num(lo);
  return a !== null && b !== null && a > 45.3 && a < 48.7 && b > 26.5 && b < 30.4 ? [a, b] : null;
};

/** Antenele din `rxInfo` (ChirpStack): id = gatewayID (sau numele), cel mult 16 pe mesaj, fără dubluri. */
export function gatewaysOf(rxInfo: unknown): GwHit[] {
  if (!Array.isArray(rxInfo)) return [];
  const out = new Map<string, GwHit>();
  for (const r of rxInfo.slice(0, 16)) {
    if (!isObj(r)) continue;
    const name = typeof r.name === "string" ? r.name.trim().slice(0, 80) : "";
    const rawId = typeof r.gatewayID === "string" ? r.gatewayID : typeof r.gatewayId === "string" ? r.gatewayId : "";
    const id = (rawId ? hexId(rawId) : name).trim().slice(0, 80);
    if (!id || id.includes("$") || id.includes(".")) continue;
    const loc = isObj(r.location) ? r.location : null;
    const pos = loc ? gwPosition(loc.latitude, loc.longitude) : null;
    out.set(id, { id, name: name || id, la: pos ? pos[0] : null, lo: pos ? pos[1] : null, rssi: num(r.rssi), snr: num(r.loRaSNR) });
  }
  return [...out.values()];
}

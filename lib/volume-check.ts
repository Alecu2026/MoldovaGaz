import { litresOf, volumeHold, type VolumeHold } from "./integration";

/**
 * «Volume de verificat» — partea PURĂ (testată în `npm run check`; datele vin din lib/services/volume-check.ts).
 * Un contor e aici când TRANSMITE, dar volumul lui total nu se mai actualizează: impulsurile primite (`Volume_Liters`) sunt mai noi decât volumul total
 * (la orice mesaj aplicat cele două se scriu cu aceeași oră). Motivul se calculează cu ACEEAȘI regulă ca la aplicarea mesajelor (volumeHold), pe impulsurile de acum:
 *  - „fara_litri”: lipsește Instalation_Litres (sau nu e un număr), deci volumul nu se poate calcula;
 *  - „scade” / „salt”: atributele (Instalation_Litres, ModuleInitialValue) nu se potrivesc cu volumul știut; volumul stă pe loc până la o calibrare
 *    (indexul de pe cadran la Instalation_Litres + «Module Calibration») sau până la litri corectați.
 * Dacă următorul mesaj ar aplica volumul (de ex. o valoare rămasă din perioada SCADA), contorul NU e în listă: se corectează singur.
 */
export type StuckKind = VolumeHold | "fara_litri";
export type Stuck = {
  kind: StuckKind;
  /** volumul știut, rămas pe loc (m³); null = contorul n-a avut niciodată volum */
  known: number | null;
  /** volumul după formula SCADA cu impulsurile de acum (m³); null fără Instalation_Litres sau când ar ieși negativ */
  formula: number | null;
  /** impulsurile de acum și cele folosite ultima dată la volum */
  pulse: number;
  applied: number | null;
  /** de când stă volumul (ora ultimei valori aplicate; null = niciodată) și ora ultimului mesaj cu impulsuri */
  since: number | null;
  last: number;
};
type Tv = { t: number; v: string } | undefined;
export type StuckDoc = { tb?: { name?: string }; attrs?: Record<string, unknown>; tel?: Record<string, Tv> };

const num = (v: unknown): number => (v === undefined || v === null || v === "" ? NaN : Number(v));

export function stuckOf(doc: StuckDoc): Stuck | null {
  const tel = doc.tel ?? {}, attrs = doc.attrs ?? {}, name = doc.tb?.name ?? "";
  const vl = tel.Volume_Liters, vt = tel.Volume_m3_Total;
  if (!vl || !Number.isFinite(vl.t)) return null;
  if (vt && vl.t <= vt.t) return null; // volumul e la zi cu impulsurile
  const pulse = num(vl.v) / 10;
  if (!Number.isFinite(pulse)) return null;
  const applied = num(attrs.c_couterPulse);
  const known = vt ? num(vt.v) : NaN;
  const base = { known: Number.isFinite(known) ? known : null, pulse, applied: Number.isFinite(applied) ? applied : null, since: vt ? vt.t : null, last: vl.t };
  const il = String(attrs.Instalation_Litres ?? "").trim();
  if (il === "" || !Number.isFinite(Number(il))) return { kind: "fara_litri", formula: null, ...base };
  const litres = litresOf(attrs, pulse, name);
  if (litres === null) return { kind: "scade", formula: null, ...base }; // ModuleInitialValue mai mare decât impulsurile: volumul ar ieși negativ
  if (!Number.isFinite(known)) return null; // fără volum știut: următorul mesaj îl pune
  const counted = Number.isFinite(applied) ? Math.max(0, pulse - applied) * 10 : 0;
  const hold = volumeHold(litres, known * 1000, counted);
  return hold ? { kind: hold, formula: Math.round(litres) / 1000, ...base } : null;
}

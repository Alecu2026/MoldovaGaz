import { FLAG } from "./meter-shared";

/**
 * «Raport Activitate» și «Raport Module: Active / Instalate», EXACT ca în dashboard-ul MoldovaGaz din SCADA (widgeturile `moldovagaz.last1_7days` și `moldovagaz.raport_active`):
 *  - raportul din SCADA numără doar dispozitivele din aliasul «MoldovaGaz»: profilurile din REPORT_PROFILES (grupurile «Defectate_*» nu intră);
 *  - Total Module = dintre ele, cele al căror nume începe cu «S» și care NU sunt defectate (atributul `defected` ≠ "true");
 *  - Instalate = din ele, cele cu SPID valid (nu gol, fără «na») și metodă de citire DIST sau KONT (atributul `METCITIRE:`); DIST și KONT se numără separat;
 *  - activitatea = lastActivityTime (atributul din SCADA): activ 24 h (diferență ≤ 1 zi) · avertizare 1–7 zile · critic peste 7 zile; «Active / Săptămână» = activ 24 h + avertizare;
 *    instalatele fără nicio activitate nu intră în niciuna dintre trepte.
 * Condițiile pe nume / SPID / metodă / defect se evaluează la sincronizare și ajung în rezumat ca biți (FLAG.RPT_*); aici rămâne doar numărarea, pe orice mulțime de contoare (filtrele din tabel).
 */
export type ActivityReport = {
  /** Total Module (nume «S…», nedefectate) */
  total: number;
  installed: number; dist: number; kont: number;
  active24: number; warn: number; crit: number; activeWeek: number;
  /** Suma inactive = avertizare + critice */
  inactive: number;
  /** % activi pe săptămână / instalate și % activi azi / instalate (null fără instalate) */
  pctWeek: number | null; pctToday: number | null;
};

const DAY = 86_400_000;
type Cols = { n: number; fl: ArrayLike<number>; ac: ArrayLike<number> };

/** Numără raportul pe `idx` (sau pe toate rândurile). `ac` = lastActivityTime (ms), NaN dacă lipsește. */
export function activityReport(st: Cols, idx: ArrayLike<number> | null, now: number): ActivityReport {
  const r: ActivityReport = { total: 0, installed: 0, dist: 0, kont: 0, active24: 0, warn: 0, crit: 0, activeWeek: 0, inactive: 0, pctWeek: null, pctToday: null };
  const n = idx ? idx.length : st.n;
  for (let k = 0; k < n; k++) {
    const i = idx ? idx[k] : k;
    const fl = st.fl[i];
    if (!(fl & FLAG.RPT_S)) continue;
    r.total++;
    if (!(fl & FLAG.RPT_INST)) continue;
    r.installed++;
    if (fl & FLAG.RPT_DIST) r.dist++; else r.kont++;
    const ac = st.ac[i];
    if (!(ac > 0)) continue; // fără activitate: instalat, dar în nicio treaptă
    const diff = now - ac;
    if (diff <= DAY) r.active24++;
    else if (diff >= 7 * DAY) r.crit++;
    else r.warn++;
  }
  r.activeWeek = r.active24 + r.warn;
  r.inactive = r.warn + r.crit;
  if (r.installed > 0) {
    r.pctWeek = Math.round((r.activeWeek / r.installed) * 10_000) / 100;
    r.pctToday = Math.round((r.active24 / r.installed) * 10_000) / 100;
  }
  return r;
}

/** Profilurile de dispozitiv din aliasul «MoldovaGaz» al dashboard-ului din SCADA (filtrul deviceTypes al raportului). */
export const REPORT_PROFILES: readonly string[] = [
  "Comrat_Gas_Meter_DP", "Chisinau_Gas_Meter_DP", "Cahul_Gas_Meter_DP", "Cimislia_Gas_Meter_DP", "Edinet_Gas_Meter_DP", "Taraclia_Gas_Meter_DP", "Jooby_Gas_Meter_DP", "Floresti_Gas_Meter_DP", "StefanVoda_Gas_Meter_DP", "Ialoveni_Gas_Meter_DP",
];

/** Biții raportului pentru un contor (calculați la sincronizare din profil, nume și atributele SCADA). */
export function reportBits(name: string, profile: string, attrs: { defected: string | null; spid: string | null; metcitire: string | null }): number {
  if (!REPORT_PROFILES.includes(profile)) return 0;
  const startsWithS = name.toLowerCase().startsWith("s");
  const notDefected = (attrs.defected ?? "").toLowerCase().trim() !== "true";
  if (!startsWithS || !notDefected) return 0;
  let bits: number = FLAG.RPT_S;
  const spid = (attrs.spid ?? "").trim();
  const met = (attrs.metcitire ?? "").toLowerCase();
  const dist = met.includes("dist"), kont = met.includes("kont");
  if (spid !== "" && !spid.toLowerCase().includes("na") && (dist || kont)) {
    bits |= FLAG.RPT_INST;
    if (dist) bits |= FLAG.RPT_DIST; // ca în SCADA: dacă conține și «dist», se numără la DIST
  }
  return bits;
}

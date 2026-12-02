import { fmtLocal } from "./report-readings";

/**
 * Citirile către Oracle (facturare): pentru fiecare contor, o interogare `insert into TMP_DATA_POK (...) values (...)`, trimisă ca `{ "query": "..." }` către serviciul `postmgdb`
 * (http://192.168.77.11:3880/postmgdb). Logică PURĂ (fără rețea și fără baze de date), testată în `npm run check`: formatul interogării e cel din exemplul primit, caracter cu caracter.
 *
 * De unde vine fiecare câmp (rândul din facturare = documentul contorului din `bill`, seria = numele dispozitivului, citirea = ultima citire până la momentul raportului):
 *   ID             seq_tmp_data_pok.nextval (secvența Oracle)
 *   EXTERNAL_ID    model + serie (8 cifre) + an din numele dispozitivului (S2154_00109747_2023 → 2154 00109747 2023) + sufixul `ORACLE_EXTERNAL_SUFFIX` (implicit 02)
 *   DATA_SOURCE    `ORACLE_DATA_SOURCE` (implicit 21)
 *   NEIGH_NAME     ENTITY_NAME (consumatorul)
 *   OBJEC_NAME     STREET, HOUSE, APARTMENT despre virgulă
 *   SLAVE_ID       NUM_RADIO (8 cifre)         COUNT_ID   CONTOR_ID
 *   COUNTLUE_1     indicația în litri (m³ × 1000, rotunjit)     COUNTLUE_0 / COUNTLUE_2   partea întreagă a indicației în m³
 *   D_DATE         ziua citirii (ora Moldovei, zz-ll-aaaa)      LAST_READ  momentul citirii (ora Moldovei, fără zerouri în față)
 *   OSB_STATUS     NEW      MEASR_COMP_ID, ID_IMD, IMD_STATUS, PRICHIN   null
 *   FILIAL FIL · OTDELEN OTDELEN · NUM `ORACLE_NUM_FIELD` (implicit NUM_CAR) · KOD_AB KOD_AB completat cu spații la 8 caractere · SP_ID SP_ID · ACCT_ID ACCT_ID
 *   PHOTO          `ORACLE_PHOTO_BASE` + numele dispozitivului + .jpg (gol = null)
 */
export const POK_COLUMNS = [
  "ID", "EXTERNAL_ID", "DATA_SOURCE", "NEIGH_NAME", "OBJEC_NAME", "SLAVE_ID", "COUNT_ID", "COUNTLUE_1", "COUNTLUE_0", "D_DATE", "MEASR_COMP_ID", "OSB_STATUS", "ID_IMD", "IMD_STATUS", "PRICHIN",
  "FILIAL", "OTDELEN", "NUM", "KOD_AB", "PHOTO", "COUNTLUE_2", "SP_ID", "ACCT_ID", "LAST_READ",
] as const;

export type PokConfig = { dataSource: string; externalSuffix: string; photoBase: string; numField: string; kodAbWidth: number };
export const pokConfig = (env: Record<string, string | undefined> = process.env): PokConfig => ({
  dataSource: (env.ORACLE_DATA_SOURCE ?? "21").trim(),
  externalSuffix: (env.ORACLE_EXTERNAL_SUFFIX ?? "02").trim(),
  photoBase: env.ORACLE_PHOTO_BASE ?? "DIST/link/catre/ftp/",
  numField: (env.ORACLE_NUM_FIELD ?? "NUM_CAR").trim() || "NUM_CAR",
  kodAbWidth: Math.max(0, Math.min(40, Math.floor(Number(env.ORACLE_KOD_AB_WIDTH ?? 8)) || 0)),
});

export type PokSource = { name: string; bill: Record<string, unknown> | null; /** indicația, m³ */ reading: number; /** momentul citirii (ms UTC) */ readAt: number };
export type PokRow = {
  externalId: string; dataSource: string; neighName: string | null; objecName: string | null; slaveId: string; countId: string; countlue1: string; countlue0: string;
  dDate: string; filial: string; otdelen: string | null; num: string | null; kodAb: string | null; photo: string | null; countlue2: string; spId: string; acctId: string; lastRead: string;
};

const SERIES = /^(?:S|SN)?(\d{4})_(\d{8})_(\d{4})$/;
const text = (x: unknown): string => (x === null || x === undefined ? "" : String(x).replace(/[\u0000-\u001f]+/g, " ").trim());

/** Rândul pentru Oracle, sau motivele pentru care nu se poate (contorul se omite, nu se trimite pe jumătate). */
export function pokRowOf(src: PokSource, cfg: PokConfig = pokConfig()): { row: PokRow | null; problems: string[] } {
  const problems: string[] = [];
  const b = src.bill;
  if (!b) return { row: null, problems: ["fără rând de facturare"] };
  const m = SERIES.exec(text(src.name));
  if (!m) problems.push("nume de dispozitiv nestandard (nu se poate face EXTERNAL_ID)");
  const radioRaw = text(b.NUM_RADIO) || (m ? m[2] : "");
  const radio = /^\d{1,8}$/.test(radioRaw) ? radioRaw.padStart(8, "0") : "";
  if (!radio) problems.push("fără număr radio valid (NUM_RADIO)");
  const countId = text(b.CONTOR_ID), filial = text(b.FIL), spId = text(b.SP_ID), acctId = text(b.ACCT_ID);
  if (!countId) problems.push("fără CONTOR_ID");
  if (!filial) problems.push("fără FIL");
  if (!spId) problems.push("fără SP_ID");
  if (!acctId) problems.push("fără ACCT_ID");
  if (!Number.isFinite(src.reading) || src.reading < 0) problems.push("indicație invalidă");
  if (!(src.readAt > 0)) problems.push("fără data citirii");
  if (problems.length || !m) return { row: null, problems };
  const [date, time] = fmtLocal(src.readAt).split(" ");
  const [y, mo, d] = date.split("-").map(Number), [h, mi, s] = time.split(":").map(Number);
  const whole = Math.floor(src.reading + 1e-9);
  const street = [text(b.STREET), text(b.HOUSE), text(b.APARTMENT)].filter(Boolean).join(", ");
  const kod = text(b.KOD_AB);
  return {
    problems,
    row: {
      externalId: `${m[1]}${radio}${m[3]}${cfg.externalSuffix}`, dataSource: cfg.dataSource,
      neighName: text(b.ENTITY_NAME) || null, objecName: street || null, slaveId: radio, countId,
      countlue1: String(Math.round(src.reading * 1000)), countlue0: String(whole),
      dDate: `${String(d).padStart(2, "0")}-${String(mo).padStart(2, "0")}-${y}`,
      filial, otdelen: text(b.OTDELEN) || null, num: text(b[cfg.numField]) || null, kodAb: kod ? kod.padEnd(cfg.kodAbWidth, " ") : null,
      photo: cfg.photoBase ? `${cfg.photoBase}${text(src.name)}.jpg` : null, countlue2: String(whole), spId, acctId,
      lastRead: `${d}-${mo}-${y} ${h}:${mi}:${s}`,
    },
  };
}

/** Literal SQL de tip text: între apostrofuri, cu apostrofurile dublate (null când lipsește). */
export const sqlStr = (v: string | null): string => (v === null ? "null" : `'${v.split("'").join("''")}'`);

/** Interogarea, în formatul exact din exemplu (după `values` fără spațiu înainte de paranteză, EXTERNAL_ID fără apostrofuri, to_date cu spațiu după virgulă). */
export function pokQuery(r: PokRow): string {
  const cols = "ID, EXTERNAL_ID, DATA_SOURCE, NEIGH_NAME, OBJEC_NAME, SLAVE_ID, COUNT_ID, COUNTLUE_1,COUNTLUE_0, D_DATE, MEASR_COMP_ID, OSB_STATUS, ID_IMD, IMD_STATUS, PRICHIN, FILIAL, OTDELEN, NUM, KOD_AB, PHOTO, COUNTLUE_2, SP_ID, ACCT_ID, LAST_READ";
  const vals = [
    "seq_tmp_data_pok.nextval", r.externalId, sqlStr(r.dataSource), sqlStr(r.neighName), sqlStr(r.objecName), sqlStr(r.slaveId), sqlStr(r.countId), sqlStr(r.countlue1), sqlStr(r.countlue0),
    `to_date('${r.dDate}', 'dd-mm-yyyy')`, "null", "'NEW'", "null", "null", "null", sqlStr(r.filial), sqlStr(r.otdelen), sqlStr(r.num), sqlStr(r.kodAb), sqlStr(r.photo), sqlStr(r.countlue2),
    sqlStr(r.spId), sqlStr(r.acctId), `to_date('${r.lastRead}', 'dd-mm-yyyy hh24:mi:ss')`,
  ];
  return `insert into TMP_DATA_POK (${cols}) values (${vals.join(",")})`;
}

/** Cheia unei citiri trimise (contor + ziua + indicația): aceeași citire nu se trimite de două ori către Oracle. */
export const pokKey = (r: PokRow): string => `${r.countId}|${r.dDate}|${r.countlue1}`;

/** Valorile rândului sub numele coloanelor din TMP_DATA_POK (pentru verificarea în Node-RED, înainte de Oracle). */
export const pokColumns = (r: PokRow): Record<string, string | null> => ({
  EXTERNAL_ID: r.externalId, DATA_SOURCE: r.dataSource, NEIGH_NAME: r.neighName, OBJEC_NAME: r.objecName, SLAVE_ID: r.slaveId, COUNT_ID: r.countId, COUNTLUE_1: r.countlue1, COUNTLUE_0: r.countlue0, D_DATE: r.dDate,
  OSB_STATUS: "NEW", FILIAL: r.filial, OTDELEN: r.otdelen, NUM: r.num, KOD_AB: r.kodAb, PHOTO: r.photo, COUNTLUE_2: r.countlue2, SP_ID: r.spId, ACCT_ID: r.acctId, LAST_READ: r.lastRead,
});

export type VerifyItem = {
  raport: string; contor: string; serie_radio: string; indicatie_m3: number; data_citirii: string;
  /** true = toate datele necesare pentru Oracle există */
  ok: boolean; probleme: string[];
  coloane: Record<string, string | null> | null; query: string | null;
};
/** Un contor din raport ca obiect pentru verificare (lista trimisă la Node-RED). */
export function verifyItem(raport: string, it: { name: string; radio: string; reading: number; readAt: number; problems: string[] }, row: PokRow | null): VerifyItem {
  return { raport, contor: it.name, serie_radio: it.radio, indicatie_m3: it.reading, data_citirii: new Date(it.readAt).toISOString(), ok: !!row, probleme: it.problems, coloane: row ? pokColumns(row) : null, query: row ? pokQuery(row) : null };
}

/** Adresa pentru verificare: doar http / https, cel mult 500 de caractere. */
export function verifyUrlOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 500) return null;
  try { const u = new URL(s); return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null; } catch { return null; }
}

/** Corpul cererii către postmgdb. */
export const pokBody = (query: string): string => JSON.stringify({ query });

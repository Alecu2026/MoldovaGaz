import { createHash } from "node:crypto";
import type { IntegrationMsg } from "./integration";

/** Partea PURĂ a evidenței uplink-urilor pe canale (fără baze de date; testată în `npm run check`). Vezi lib/services/uplinks.ts. */
export type Channel = "mqtt" | "http";
export const channelOf = (v: unknown): Channel | null => (v === "mqtt" || v === "http" ? v : null);

/** cât din conținutul unui mesaj se păstrează (caractere) pentru cele primite pe un singur canal */
export const RAW_MAX = 8000;

export type UplinkTrack = {
  key: string; ch: Channel; eui: string; fcnt: number; t: number;
  /** conținutul mesajului ca text JSON (tăiat la RAW_MAX): se păstrează numai dacă mesajul rămâne pe UN singur canal */
  raw: string;
  /** antenele care au auzit mesajul (nume, cel mult 4) și semnalul primei */
  gw: string[]; rssi: number | null;
  /** numele dispozitivului din mesaj (deviceName), ca să se vadă contorul și când devEUI nu e în lista de contoare */
  dn: string;
};

/** Evidența unui uplink: null dacă mesajul nu e un uplink (nu are devEUI și fCnt). */
export function trackOf(msg: IntegrationMsg, raw: unknown, channel: Channel | null): UplinkTrack | null {
  if (!msg.eui || msg.fcnt === null || msg.fcnt === undefined) return null;
  const data = typeof raw === "object" && raw !== null && typeof (raw as Record<string, unknown>).data === "string" ? ((raw as Record<string, unknown>).data as string) : "";
  const fport = msg.tel.fPort?.v ?? "";
  const eui = msg.eui.toLowerCase();
  const key = `${eui}:${msg.fcnt}:${fport}:${createHash("sha1").update(data).digest("hex").slice(0, 8)}`;
  const t = Math.max(0, ...Object.values(msg.tel).map((x) => x.t));
  let text = "";
  try { text = JSON.stringify(raw) ?? ""; } catch { /* conținut care nu se poate serializa: se păstrează fără text */ }
  const dn = typeof raw === "object" && raw !== null && typeof (raw as Record<string, unknown>).deviceName === "string" ? ((raw as Record<string, unknown>).deviceName as string).trim().slice(0, 80) : "";
  return { key, ch: channel ?? msg.via ?? "mqtt", eui, fcnt: msg.fcnt, t, dn, raw: text.slice(0, RAW_MAX), gw: (msg.gws ?? []).map((g) => g.name).slice(0, 4), rssi: msg.gws?.[0]?.rssi ?? null };
}

/** Clasa unui uplink după canalele pe care a venit: ambele / doar MQTT (lipsește de pe HTTP) / doar HTTP (lipsește de pe MQTT). */
export type Class = "both" | "mqtt" | "http";
export function classify(ch: { mqtt?: unknown; http?: unknown } | null | undefined): Class {
  const m = ch?.mqtt !== undefined && ch.mqtt !== null, h = ch?.http !== undefined && ch.http !== null;
  return m && h ? "both" : m ? "mqtt" : "http";
}

/** Începutul orei (ms) în care cade momentul dat: unitatea contoarelor permanente. */
export const hourStart = (ms: number): number => Math.floor(ms / 3_600_000) * 3_600_000;

/**
 * Trăsăturile unui uplink (pentru a vedea DE CE un mesaj nu vine pe un canal): antena, factorul de împrăștiere, portul, lungimea datelor, semnalul, numărul de antene care l-au auzit.
 * Se numără pe oră și pe clasă (ambele canale / doar MQTT / doar HTTP) în `integration_channel_stats`, ca să se poată compara ce a venit cu ce nu a venit. Citește atât JSON-ul MQTT, cât și pe cel HTTP (ChirpStack v3 / v4).
 */
export const FEAT_DIMS = ["gw", "sf", "port", "len", "rssi", "snr", "nrx", "conf", "freq"] as const;
export type FeatDim = (typeof FEAT_DIMS)[number];
const bucket = (n: number, step: number) => `${Math.floor(n / step) * step}`;
const fkey = (s: string) => s.replace(/[.$\s\u0000]+/g, "_").slice(0, 60) || "_";
export function featuresOf(raw: string, gw: string | undefined): Partial<Record<FeatDim, string>> | null {
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
  if (typeof o !== "object" || o === null) return null;
  const rx = Array.isArray(o.rxInfo) ? (o.rxInfo as Record<string, unknown>[]) : [];
  const tx = (typeof o.txInfo === "object" && o.txInfo !== null ? o.txInfo : {}) as Record<string, unknown>;
  const lora = ((tx.modulation as Record<string, unknown> | undefined)?.lora ?? tx.dataRate ?? {}) as Record<string, unknown>;
  const sf = lora.spreadingFactor ?? lora.spreadFactor;
  const data = typeof o.data === "string" ? o.data : "";
  const rssi = Number(rx[0]?.rssi), snr = Number(rx[0]?.snr ?? rx[0]?.loRaSNR);
  const out: Partial<Record<FeatDim, string>> = {};
  if (gw) out.gw = fkey(gw);
  if (sf !== undefined) out.sf = fkey(String(sf));
  if (o.fPort !== undefined) out.port = fkey(String(o.fPort));
  if (data) out.len = bucket(Math.floor((data.length * 3) / 4), 4);
  if (Number.isFinite(rssi)) out.rssi = bucket(rssi, 10);
  if (Number.isFinite(snr)) out.snr = bucket(snr, 5);
  if (rx.length) out.nrx = String(Math.min(rx.length, 6));
  if (o.confirmed !== undefined) out.conf = o.confirmed ? "1" : "0";
  const fr = Number(tx.frequency);
  if (Number.isFinite(fr) && fr > 0) out.freq = fkey(String(Math.round(fr / 1e5) / 10));
  return out;
}

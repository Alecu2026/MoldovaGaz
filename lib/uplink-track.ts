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

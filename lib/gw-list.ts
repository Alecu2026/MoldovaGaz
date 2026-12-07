/**
 * Filtrul ANTENELOR după datele lor (nume / EUI, stare, mesaje la noi, locație) — folosit pe harta de contoare și pe «Antene: date și hartă».
 * (Raza și perioada contor ↔ antenă sunt alt filtru: lib/gw-filter.ts.)
 */
export type GwListFilter = { q: string; state: "all" | "on" | "slow" | "off"; heard: "all" | "yes" | "no"; pos: "all" | "yes" | "no" };
export const ALL_ANTENNAS: GwListFilter = { q: "", state: "all", heard: "all", pos: "all" };

export const listFilterOn = (f: GwListFilter): boolean => f.q.trim() !== "" || f.state !== "all" || f.heard !== "all" || f.pos !== "all";

/** `text` = unde se caută; `heard` = a trimis măcar un mesaj la noi; `hasPos` = are locație (se poate pune pe hartă) */
export function inList(f: GwListFilter, a: { text: string; state: "on" | "slow" | "off"; heard: boolean; hasPos: boolean }): boolean {
  if (f.state !== "all" && a.state !== f.state) return false;
  if (f.heard !== "all" && a.heard !== (f.heard === "yes")) return false;
  if (f.pos !== "all" && a.hasPos !== (f.pos === "yes")) return false;
  const needle = f.q.trim().toLowerCase();
  return !needle || a.text.toLowerCase().includes(needle);
}

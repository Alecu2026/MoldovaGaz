"use client";

import { useEffect, useMemo, useState } from "react";
import { activityReport } from "@/lib/meter-activity-report";
import type { MeterStore } from "@/lib/meter-store";

const nf = new Intl.NumberFormat("ro-RO");
const pc = (v: number | null) => (v === null ? "—" : `${v.toFixed(2).replace(".", ",")}%`);
const p2 = (n: number) => String(n).padStart(2, "0");

/**
 * Raportul de activitate din SCADA (dashboard-ul MoldovaGaz): «Raport Module Active (Săptămână) / Instalate» și «Raport Activitate». Definițiile sunt cele din widgeturile SCADA
 * (lib/meter-activity-report.ts); cifrele sunt pe contoarele FILTRATE din tabel, deci cu filtrul de filială se obține raportul fiecărei filiale, ca în SCADA.
 */
export default function ActivityReport({ store, idx, rev, busy }: { store: MeterStore; idx: Int32Array | null; rev: number; busy?: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  const r = useMemo(() => activityReport(store, idx, now), [store, idx, now, rev]); // eslint-disable-line react-hooks/exhaustive-deps -- `rev` = lista s-a modificat pe loc
  const d = new Date(now);
  const tone = r.pctWeek === null ? "var(--muted)" : r.pctWeek < 70 ? "var(--danger)" : r.pctWeek < 90 ? "var(--warn)" : "var(--ok)";
  const cell = (v: number, label: string, color: string, big = false) => (
    <div style={{ textAlign: "center", minWidth: 96 }}>
      <div style={{ fontSize: big ? 28 : 22, fontWeight: 700, color, lineHeight: 1.15 }}>{nf.format(v)}</div>
      <div className="cell-sub" style={{ whiteSpace: "normal", textTransform: "uppercase", fontSize: 10.5, letterSpacing: 0.3 }}>{label}</div>
    </div>
  );
  return (
    <section aria-label="Raport activitate" style={{ display: "flex", gap: 12, flexWrap: "wrap", margin: "0 0 12px", opacity: busy ? 0.6 : 1 }}>
      <div style={{ flex: "1 1 280px", maxWidth: 420, background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 12, padding: "12px 16px", textAlign: "center", boxShadow: "var(--shadow)" }}>
        <div className="cell-sub" style={{ whiteSpace: "normal" }}>Raport Module Active (Săptămână) / Instalate</div>
        <div style={{ fontSize: 24, fontWeight: 700 }}>{nf.format(r.activeWeek)}/{nf.format(r.installed)}</div>
        <div style={{ fontSize: 44, fontWeight: 800, color: tone, lineHeight: 1.1 }}>{pc(r.pctWeek)}</div>
        <div className="cell-sub">{pc(r.pctToday)} (Azi)</div>
        <div className="cell-sub">Ultima actualizare: {p2(d.getHours())}:{p2(d.getMinutes())}:{p2(d.getSeconds())}</div>
      </div>
      <div style={{ flex: "2 1 460px", background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 12, padding: "12px 16px", boxShadow: "var(--shadow)" }}>
        <div style={{ fontWeight: 600, marginBottom: 8 }}>Raport Activitate</div>
        <div style={{ display: "flex", gap: 20, flexWrap: "wrap", alignItems: "flex-start" }}>
          <div style={{ display: "grid", gap: 10 }}>
            {cell(r.active24, "Active / 24h", "#2e9e4f")}
            {cell(r.activeWeek, "Active / Săptămână", "#783f04")}
          </div>
          <div style={{ display: "grid", gap: 10, borderLeft: "1px solid var(--border)", paddingLeft: 20 }}>
            {cell(r.warn, "Avertizare (1–7 zile)", "#e08a00")}
            {cell(r.crit, "Critice (>7 zile)", "#c62828")}
            {cell(r.inactive, "Suma inactive", "#546e7a")}
          </div>
          <div style={{ display: "grid", gap: 10, borderLeft: "1px solid var(--border)", paddingLeft: 20 }}>
            {cell(r.installed, "Total instalate", "#673ab7")}
            {cell(r.dist, "Citire DIST", "#1e88e5")}
            {cell(r.kont, "Citire KONT", "#8e24aa")}
          </div>
          <div style={{ borderLeft: "1px solid var(--border)", paddingLeft: 20, alignSelf: "center" }}>{cell(r.total, "Total module", "#2d9cdb", true)}</div>
        </div>
      </div>
    </section>
  );
}

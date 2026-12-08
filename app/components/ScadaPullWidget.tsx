"use client";

import { useEffect, useState } from "react";
import type { PullRun, PullState } from "@/lib/services/scada-pull";
import Widget from "./Widget";

const nf = new Intl.NumberFormat("ro-RO");
const p2 = (n: number) => String(n).padStart(2, "0");
const when = (ms: number | null | undefined) => {
  if (!ms) return "—";
  const d = new Date(ms);
  return `${p2(d.getDate())}.${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
const EVERY: [number, string][] = [[15, "15 min"], [30, "30 min"], [60, "1 oră"], [120, "2 ore"], [360, "6 ore"]];

/**
 * «Preluare din SCADA» (doar administratorii): butonul «Preia acum» și comutatorul pentru preluarea automată. Se aduc DOAR contoarele noi create în SCADA și ce introduc
 * instalatorii acolo (litri, calibrare, serie, coordonate); volumul îl calculăm noi din mesaje, deci aplicația merge și fără SCADA.
 */
export default function ScadaPullWidget() {
  const [st, setSt] = useState<PullState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch("/api/integration/scada", { cache: "no-store" });
        const j = (await r.json()) as PullState & { error?: string };
        if (!alive) return;
        if (r.ok) { setSt(j); setErr(null); } else setErr(j.error ?? "Nu am putut citi starea.");
      } catch {
        if (alive) setErr("Nu am putut citi starea.");
      }
    };
    void load();
    const t = setInterval(() => document.visibilityState === "visible" && void load(), 15_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const post = async (body: object) => {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch("/api/integration/scada", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = (await r.json()) as { state?: PullState; error?: string };
      if (j.state) setSt(j.state);
      if (!r.ok) setErr(j.error ?? "Nu am putut prelua.");
    } catch {
      setErr("Nu am putut prelua.");
    } finally {
      setBusy(false);
    }
  };

  const run: PullRun | null = st?.lastRun ?? null;
  return (
    <Widget id="scadapull" defaultH={0} minH={200} ariaLabel="Preluare din SCADA">
      <header className="card-h">
        <div>
          <h3>Preluare din SCADA: contoare noi și date de montaj</h3>
          <p>
            Cât timp instalatorii lucrează în SCADA, de acolo se aduc <b>doar</b> contoarele noi și ce introduc ei (litri, calibrare, seria contorului, coordonate).
            Volumul îl calculăm noi din mesaje, deci aplicația merge și dacă SCADA se oprește. Din SCADA doar se citește.
          </p>
        </div>
      </header>
      {st && !st.configured && <p className="form-error" role="alert">SCADA nu e configurată pe server (TB_URL / TB_USER / TB_PASS).</p>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
        <button type="button" className="btn btn-primary" disabled={busy || !st || st.running || !st.configured} onClick={() => void post({ action: "run" })}>
          {busy || st?.running ? "Se preia…" : "Preia din SCADA acum"}
        </button>
        <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <input type="checkbox" checked={!!st?.auto} disabled={busy || !st || !st.configured} onChange={(e) => void post({ action: "auto", on: e.target.checked, everyMin: st?.everyMin ?? 60 })} />
          Preluare automată
        </label>
        <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          la fiecare
          <select className="input" value={st?.everyMin ?? 60} disabled={busy || !st || !st.configured} onChange={(e) => void post({ action: "auto", on: !!st?.auto, everyMin: Number(e.target.value) })}>
            {EVERY.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </label>
        <span className={`badge ${st?.auto ? "ok" : ""}`}>{st ? (st.auto ? "automată: pornită" : "automată: oprită") : "se încarcă…"}</span>
        {st?.changedBy && <span className="cell-sub">schimbat de {st.changedBy}, {when(st.changedAt)}</span>}
      </div>
      {err && <p className="form-error" role="alert">{err}</p>}
      {run && (
        <div style={{ marginTop: 10 }}>
          <p className="cell-sub" style={{ whiteSpace: "normal" }}>
            Ultima preluare: {when(run.at)} ({run.trigger === "auto" ? "automată" : `pornită de ${run.by}`}, {nf.format(Math.round(run.ms / 100) / 10)} s) · modificări din SCADA {when(run.from)} – {when(run.to)}
          </p>
          {run.error ? (
            <p className="form-error" role="alert">Eroare: {run.error}. Data viitoare se reia aceeași perioadă.</p>
          ) : (
            <div className="gw-stats" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))" }}>
              <div><b>{nf.format(run.newMeters.length)}</b><span>contoare noi</span></div>
              <div><b>{nf.format(run.applied)}</b><span>contoare cu date de montaj preluate</span></div>
              <div><b style={{ color: run.review.length ? "#d03b3b" : undefined }}>{nf.format(run.review.length)}</b><span>de verificat</span></div>
              <div><b>{nf.format(run.newerHere)}</b><span>modificate mai nou la noi (nepreluate)</span></div>
              <div><b>{nf.format(run.events)}</b><span>modificări citite din SCADA</span></div>
            </div>
          )}
          {(run.newMeters.length > 0 || run.appliedList.length > 0 || run.review.length > 0) && (
            <div className="card-table" style={{ maxHeight: 260 }}>
              <table className="mini">
                <thead><tr><th>Contor</th><th>Ce s-a întâmplat</th></tr></thead>
                <tbody>
                  {run.newMeters.map((x) => <tr key={`n-${x.id}`}><td className="mono">{x.name}</td><td><span className="badge ok">contor nou</span></td></tr>)}
                  {run.review.map((x, i) => <tr key={`r-${x.id}-${i}`}><td className="mono">{x.name}</td><td><span className="badge warn">de verificat</span> {x.why}</td></tr>)}
                  {run.appliedList.map((x, i) => <tr key={`a-${i}`}><td className="mono">{x.name}</td><td>{x.what}</td></tr>)}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Widget>
  );
}

"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { STUCK_WHY } from "@/lib/installer";
import type { VolumeChecks } from "@/lib/services/volume-check";
import Widget from "./Widget";

const nf = new Intl.NumberFormat("ro-RO", { maximumFractionDigits: 3 });
const p2 = (n: number) => String(n).padStart(2, "0");
const when = (ms: number | null | undefined) => {
  if (!ms) return "—";
  const d = new Date(ms);
  return `${p2(d.getDate())}.${p2(d.getMonth() + 1)}.${d.getFullYear()} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
const m3 = (v: number | null) => (v === null ? "—" : nf.format(v));
const KIND: Record<string, string> = { fara_litri: "fără litri", scade: "ar scădea", salt: "salt neexplicat" };
/** câte rânduri se desenează (lista «fără litri» poate avea peste o mie) */
const MAX_ROWS = 300;

async function fetchChecks(fresh: boolean): Promise<{ v?: VolumeChecks; err: string | null }> {
  try {
    const r = await fetch(`/api/integration/volume-check${fresh ? "?fresh=1" : ""}`, { cache: "no-store" });
    const j = (await r.json()) as VolumeChecks & { error?: string };
    return r.ok ? { v: j, err: null } : { err: j.error ?? "Nu am putut calcula lista." };
  } catch {
    return { err: "Nu am putut calcula lista." };
  }
}

/**
 * «Volume de verificat» (doar administratorii): contoarele care transmit, dar al căror volum total nu se mai actualizează, și devEUI-urile folosite de mai multe contoare.
 * Din listă se deschide contorul în ecranul instalatorului, unde se corectează: indexul de pe cadran la Instalation_Litres + «Module Calibration».
 */
export default function VolumeCheckWidget() {
  const [v, setV] = useState<VolumeChecks | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetchChecks(false).then((r) => { if (alive) { if (r.v) setV(r.v); setErr(r.err); } });
    return () => { alive = false; };
  }, []);
  const refresh = useCallback(async () => {
    setBusy(true);
    const r = await fetchChecks(true);
    if (r.v) setV(r.v);
    setErr(r.err);
    setBusy(false);
  }, []);

  // implicit: doar volumele reținute de protecție (atribute nepotrivite); contoarele fără litri sunt de obicei montaje neterminate (nici SCADA nu le are volumul)
  const [show, setShow] = useState<"hold" | "fara_litri" | "all">("hold");
  const count = (k: string) => v?.stuck.filter((x) => x.kind === k).length ?? 0;
  const shown = v ? v.stuck.filter((x) => (show === "all" ? true : show === "hold" ? x.kind !== "fara_litri" : x.kind === "fara_litri")) : [];
  return (
    <Widget id="volcheck" defaultH={0} minH={200} ariaLabel="Volume de verificat">
      <header className="card-h">
        <div>
          <h3>Volume de verificat</h3>
          <p>
            Contoare care transmit, dar al căror volum total <b>nu se mai actualizează</b>: lipsesc litrii de instalare sau atributele nu se potrivesc cu volumul știut
            (aplicația nu lasă volumul să scadă sau să sară singur). Se corectează din ecranul instalatorului: indexul de pe cadran la Instalation_Litres și «Module Calibration».
          </p>
        </div>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void refresh()}>{busy ? "Se calculează…" : "Recalculează"}</button>
      </header>
      {err && <p className="form-error" role="alert">{err}</p>}
      {v && (
        <>
          <div className="gw-stats" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))" }}>
            <div><b style={{ color: count("scade") + count("salt") ? "#d03b3b" : undefined }}>{nf.format(count("scade") + count("salt"))}</b><span>volume blocate</span></div>
            <div><b>{nf.format(count("scade"))}</b><span>ar scădea</span></div>
            <div><b>{nf.format(count("salt"))}</b><span>salt neexplicat</span></div>
            <div><b>{nf.format(count("fara_litri"))}</b><span>fără litri (montaj neterminat)</span></div>
            <div><b style={{ color: v.dupEui.length ? "#d03b3b" : undefined }}>{nf.format(v.dupEui.length)}</b><span>devEUI la mai multe contoare</span></div>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", margin: "6px 0" }}>
            <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              Arată
              <select className="input" value={show} onChange={(e) => setShow(e.target.value as typeof show)}>
                <option value="hold">volumele blocate (ar scădea / salt)</option>
                <option value="fara_litri">contoarele fără litri</option>
                <option value="all">toate</option>
              </select>
            </label>
            <span className="cell-sub" style={{ whiteSpace: "normal" }}>Contoare cu mesaje în ultimele {v.days} zile · calculat {when(v.at)}</span>
          </div>
          {shown.length === 0 && <p className="cell-sub">Nimic de verificat aici.</p>}
          {shown.length > MAX_ROWS && <p className="cell-sub">Se arată primele {MAX_ROWS} (cele cu mesaj mai recent).</p>}
          {shown.length > 0 && (
            <div className="card-table" style={{ maxHeight: 340 }}>
              <table className="mini">
                <thead>
                  <tr><th>Contor</th><th>Filiala · oraș</th><th>Motiv</th><th className="num">Volum știut (m³)</th><th className="num">După formulă (m³)</th><th className="num">Impulsuri neaplicate (m³)</th><th>Volum fix din</th><th>Ultimul mesaj</th></tr>
                </thead>
                <tbody>
                  {shown.slice(0, MAX_ROWS).map((x) => (
                    <tr key={x.id}>
                      <td className="mono"><Link href={`/instalator?q=${encodeURIComponent(x.name)}`}>{x.name}</Link></td>
                      <td>{x.branch}{x.city ? ` · ${x.city}` : ""}</td>
                      <td title={STUCK_WHY[x.kind]}><span className={`badge ${x.kind === "fara_litri" ? "" : "warn"}`}>{KIND[x.kind] ?? x.kind}</span>{x.pending && <> <span className="badge ok" title="Instalatorul a introdus litri / calibrare: se aplică la următorul mesaj">cerere în așteptare</span></>}</td>
                      <td className="num">{m3(x.known)}</td>
                      <td className="num">{m3(x.formula)}</td>
                      <td className="num">{x.applied === null ? "—" : nf.format(Math.max(0, x.pulse - x.applied) / 100)}</td>
                      <td>{when(x.since)}</td>
                      <td>{when(x.last)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {v.dupEui.length > 0 && (
            <>
              <p className="cell-sub" style={{ whiteSpace: "normal", marginTop: 10 }}>
                <b>Același devEUI la mai multe contoare:</b> mesajele modulului ajung la un singur contor, celălalt nu primește nimic. De verificat modulul și codul QR.
              </p>
              <div className="card-table" style={{ maxHeight: 220 }}>
                <table className="mini">
                  <thead><tr><th>devEUI</th><th>Contoare (ultimul mesaj)</th></tr></thead>
                  <tbody>
                    {v.dupEui.map((d) => (
                      <tr key={d.eui}>
                        <td className="mono">{d.eui}</td>
                        <td>
                          {d.meters.map((m, i) => (
                            <span key={m.id}>{i > 0 && " · "}<Link className="mono" href={`/instalator?q=${encodeURIComponent(m.name)}`}>{m.name}</Link> ({m.last ? when(m.last) : "niciun mesaj"})</span>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
      {!v && !err && <p className="cell-sub">Se calculează…</p>}
    </Widget>
  );
}

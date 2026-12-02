"use client";

import { useCallback, useEffect, useState } from "react";
import type { OracleInfo, OraclePreview, SendRow } from "@/lib/services/oracle";

/**
 * Trimiterea citirilor unui raport către Oracle (facturare), prin postmgdb: interogări `insert into TMP_DATA_POK …`, câte una pe contor (lib/oracle-pok.ts, lib/services/oracle.ts).
 * Pașii: «Previzualizează» (interogările de probă și contoarele cu probleme), «Simulare» (generează și numără, fără nicio cerere) și abia apoi «Trimite» (scrie în baza de facturare;
 * pornește doar dacă serverul are ORACLE_POST_WRITE=1). O citire trimisă nu se trimite a doua oară; o trimitere se poate opri.
 */
const nf = new Intl.NumberFormat("ro-RO");
const p2 = (n: number) => String(n).padStart(2, "0");
const dt = (ms: number | null) => { if (!ms) return "—"; const d = new Date(ms); return `${p2(d.getDate())}.${p2(d.getMonth() + 1)}.${d.getFullYear()} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; };

export default function OraclePost({ id }: { id: string }) {
  const [info, setInfo] = useState<OracleInfo | null>(null);
  const [last, setLast] = useState<SendRow | null>(null);
  const [pv, setPv] = useState<OraclePreview | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState<string | null>(null); // adresa de verificare (Node-RED); null = necunoscută încă / fără drept

  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/reports/${id}/oracle`, { cache: "no-store" });
      if (!r.ok) return;
      const j = (await r.json()) as { info: OracleInfo; last: SendRow | null; verifyUrl?: string };
      setInfo(j.info); setLast(j.last);
      if (j.verifyUrl !== undefined) setUrl((u) => u ?? j.verifyUrl ?? "");
    } catch { /* se reîncearcă */ }
  }, [id]);
  useEffect(() => {
    const t0 = setTimeout(() => void load(), 0);
    const t = setInterval(() => document.visibilityState === "visible" && void load(), 2000);
    return () => { clearTimeout(t0); clearInterval(t); };
  }, [load]);

  const preview = async () => {
    setBusy(true); setMsg(null); setPv(null);
    try {
      const r = await fetch(`/api/reports/${id}/oracle?preview=1`, { cache: "no-store" });
      const j = (await r.json()) as { preview?: OraclePreview; error?: string };
      if (!r.ok || !j.preview) setMsg({ ok: false, text: j.error ?? "Nu am putut face previzualizarea." }); else setPv(j.preview);
    } catch { setMsg({ ok: false, text: "Nu am putut contacta serverul." }); } finally { setBusy(false); }
  };
  const act = async (action: "simulate" | "send" | "stop") => {
    if (action === "send" && !window.confirm(`Trimiți citirile acestui raport către Oracle?\n\nSe scrie în baza de facturare (${info?.url}), câte o interogare pe contor. O citire deja trimisă nu se trimite a doua oară. Poți opri oricând.`)) return;
    setBusy(true); setMsg(null);
    try {
      const r = await fetch(`/api/reports/${id}/oracle`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) setMsg({ ok: false, text: j.error ?? "Eroare." }); else { setMsg({ ok: true, text: action === "stop" ? "Se oprește…" : action === "send" ? "Trimiterea a pornit; progresul apare mai jos." : "Simularea a pornit; fără nicio cerere către Oracle." }); void load(); }
    } catch { setMsg({ ok: false, text: "Nu am putut contacta serverul." }); } finally { setBusy(false); }
  };

  const verify = async () => {
    if (!url?.trim()) return;
    if (!window.confirm("Trimiți datele acestui raport la adresa de verificare? Pleacă lista contoarelor cu datele lor (inclusiv consumator și adresă). Nu se scrie nimic în Oracle.")) return;
    setBusy(true); setMsg(null);
    try {
      const r = await fetch(`/api/reports/${id}/oracle`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "verify", url: url.trim() }) });
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) setMsg({ ok: false, text: j.error ?? "Eroare." }); else { setMsg({ ok: true, text: "Trimiterea pentru verificare a pornit; progresul apare mai jos." }); void load(); }
    } catch { setMsg({ ok: false, text: "Nu am putut contacta serverul." }); } finally { setBusy(false); }
  };
  const running = last?.status === "running";
  const done = last ? last.sent + last.skipped + last.failed : 0;
  return (
    <div style={{ padding: "8px 4px" }}>
      {url !== null && (
        <div style={{ margin: "0 0 12px", paddingBottom: 10, borderBottom: "1px solid var(--border)" }}>
          <b>Verificare în Node-RED (înainte de Oracle)</b>
          <p className="cell-sub" style={{ whiteSpace: "normal", margin: "4px 0 6px" }}>
            Datele raportului pleacă la adresa de mai jos ca listă de obiecte, câte 500 de contoare într-o cerere (POST, JSON). Nu se scrie nimic în Oracle și poți trimite de câte ori vrei.
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input className="input" style={{ flex: "1 1 320px", maxWidth: 520 }} type="url" inputMode="url" placeholder="http://192.168.77.11:1880/verificare-raport" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Adresa de verificare" />
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void verify()} disabled={busy || running || !url.trim()}>Trimite spre verificare</button>
          </div>
        </div>
      )}
      <p className="cell-sub" style={{ whiteSpace: "normal", margin: "0 0 6px" }}>
        Fiecare contor devine o interogare <span className="mono">insert into TMP_DATA_POK (…)</span> trimisă ca <span className="mono">{`{ "query": "…" }`}</span> la <span className="mono">{info?.url ?? "…"}</span>.
        {info && <> EXTERNAL_ID = model + serie + an + <span className="mono">{info.config.externalSuffix}</span> · DATA_SOURCE <span className="mono">{info.config.dataSource}</span> · NUM din <span className="mono">{info.config.numField}</span> · poza <span className="mono">{info.config.photoBase || "(fără)"}</span>…</>}
      </p>
      {info && !info.writeEnabled && <p className="gwf-note">Trimiterea reală e <b>oprită</b> pe server (lipsește <span className="mono">ORACLE_POST_WRITE=1</span> din .env.local). Poți face <b>Previzualizare</b> și <b>Simulare</b>; nu pleacă nicio cerere către Oracle.</p>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: "6px 0" }}>
        <button type="button" className="btn btn-sm" onClick={() => void preview()} disabled={busy}>Previzualizează interogările</button>
        <button type="button" className="btn btn-sm" onClick={() => void act("simulate")} disabled={busy || running}>Simulare (fără cereri)</button>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => void act("send")} disabled={busy || running || !info?.writeEnabled} title={info?.writeEnabled ? "Scrie în baza de facturare" : "Oprit pe server: ORACLE_POST_WRITE=1"}>Trimite către Oracle</button>
        {running && <button type="button" className="btn btn-sm" onClick={() => void act("stop")}>Oprește</button>}
      </div>
      {msg && <p className={msg.ok ? "cell-sub" : "form-error"} role={msg.ok ? "status" : "alert"} style={{ whiteSpace: "normal" }}>{msg.text}</p>}

      {pv && (
        <div style={{ marginBottom: 8 }}>
          <p className="cell-sub" style={{ whiteSpace: "normal", margin: "4px 0" }}>
            Din primele {nf.format(pv.scanned)} de contoare ({nf.format(pv.totalMeters)} în raport): {nf.format(pv.withReading)} cu citire, <b>{nf.format(pv.ready)}</b> gata de trimis, <b>{nf.format(pv.problems)}</b> cu probleme (nu se trimit)
            {pv.alreadySent > 0 ? `, ${nf.format(pv.alreadySent)} deja trimise` : ""}.
          </p>
          {pv.samples.map((s, i) => (
            <div key={i} style={{ marginBottom: 6 }}>
              <div className="cell-sub">{s.name} · {s.reading.toFixed(3).replace(".", ",")} m³ · {dt(s.readAt)}</div>
              <pre className="json" style={{ maxHeight: 120, margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{s.query}</pre>
            </div>
          ))}
          {pv.problemSamples.length > 0 && (
            <div className="card-table" style={{ maxHeight: 160 }}>
              <table className="mini"><thead><tr><th>Contor cu probleme</th><th>Ce lipsește</th></tr></thead>
                <tbody>{pv.problemSamples.map((p, i) => <tr key={i}><td className="mono">{p.name || "—"}</td><td>{p.problems.join("; ")}</td></tr>)}</tbody></table>
            </div>
          )}
        </div>
      )}

      {last && (
        <div>
          <p style={{ margin: "4px 0" }}>
            <b>{last.mode === "send" ? "Trimitere" : last.mode === "verify" ? "Verificare" : "Simulare"}</b>{" "}
            <span className={`badge ${last.status === "done" ? "ok" : last.status === "running" ? "warn" : last.status === "stopped" ? "warn" : "danger"}`}>{last.status === "running" ? "în curs" : last.status === "done" ? "gata" : last.status === "stopped" ? "oprită" : "eroare"}</span>{" "}
            <span className="cell-sub">pornită {dt(last.startedAt)} de {last.by}{last.finishedAt ? ` · terminată ${dt(last.finishedAt)}` : ""}</span>
          </p>
          <div className="stats auto" style={{ marginBottom: 6 }}>
            <div className="stat"><div className="k">Contoare cu citire</div><div className="v">{nf.format(last.total)}</div></div>
            <div className="stat"><div className="k">Gata de trimis</div><div className="v">{nf.format(last.ready)}</div></div>
            <div className="stat"><div className="k">Cu probleme (omise)</div><div className="v">{nf.format(last.problems)}</div></div>
            {last.mode !== "simulate" && <>
              <div className="stat"><div className="k">Trimise acum</div><div className="v">{nf.format(last.sent)}</div></div>
              <div className="stat"><div className="k">Deja trimise (sărite)</div><div className="v">{nf.format(last.skipped)}</div></div>
              <div className="stat"><div className="k">Eșuate</div><div className="v" style={{ color: last.failed ? "#d03b3b" : undefined }}>{nf.format(last.failed)}</div><div className="s">{running ? `${nf.format(done)} procesate` : ""}</div></div>
            </>}
          </div>
          {last.error && <p className="form-error" style={{ whiteSpace: "normal" }}>{last.error}</p>}
          {last.errors.length > 0 && <pre className="json" style={{ maxHeight: 120, whiteSpace: "pre-wrap" }}>{last.errors.join("\n")}</pre>}
          {last.problemSamples.length > 0 && <p className="cell-sub" style={{ whiteSpace: "normal" }}>Exemple cu probleme: {last.problemSamples.slice(0, 5).map((p) => `${p.name} (${p.problems.join(", ")})`).join(" · ")}</p>}
        </div>
      )}
    </div>
  );
}

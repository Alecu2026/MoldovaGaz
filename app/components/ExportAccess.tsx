"use client";

import { useCallback, useEffect, useState } from "react";
import type { TokenInfo } from "@/lib/services/report-export";

const p2 = (n: number) => String(n).padStart(2, "0");
const dt = (ms: number | null) => { if (!ms) return "—"; const d = new Date(ms); return `${p2(d.getDate())}.${p2(d.getMonth() + 1)}.${d.getFullYear()} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };

/** «Acces pentru Node-RED (GET)»: adresa de la care un sistem extern citește datele unui raport (ca pentru Oracle) și tokenul lui (arătat o singură dată). */
export default function ExportAccess() {
  const [info, setInfo] = useState<TokenInfo | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [origin, setOrigin] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { const r = await fetch("/api/reports/export-token", { cache: "no-store" }); if (r.ok) setInfo((await r.json()) as TokenInfo); } catch { /* se reîncearcă la următoarea acțiune */ }
  }, []);
  useEffect(() => { const t = setTimeout(() => { setOrigin(window.location.origin); void load(); }, 0); return () => clearTimeout(t); }, [load]);

  const act = async (action: "create" | "revoke") => {
    if (action === "create" && info?.exists && !window.confirm("Generezi un token nou? Cel vechi nu va mai merge.")) return;
    if (action === "revoke" && !window.confirm("Revoci tokenul? Sistemul extern nu va mai putea citi datele.")) return;
    setBusy(true); setMsg(null); setToken(null);
    try {
      const r = await fetch("/api/reports/export-token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
      const j = (await r.json()) as { token?: string; info?: TokenInfo; error?: string };
      if (!r.ok) setMsg(j.error ?? "Eroare."); else { setToken(j.token ?? null); if (j.info) setInfo(j.info); }
    } catch { setMsg("Nu am putut contacta serverul."); } finally { setBusy(false); }
  };
  const copy = (s: string) => { void navigator.clipboard?.writeText(s).then(() => setMsg("Copiat."), () => setMsg("Nu am putut copia — selectează textul și copiază-l manual.")); };
  const url = `${origin}/api/export/report`;
  const curl = `curl -H "Authorization: Bearer ${token ?? "<token>"}" "${url}" -o raport.json`;

  return (
    <section className="card" aria-label="Acces pentru Node-RED (GET)">
      <header className="card-h"><div><h3>Acces pentru Node-RED (GET)</h3><p>un sistem extern citește datele celui mai nou raport, pregătite ca pentru Oracle; nu se scrie nimic nicăieri</p></div></header>
      <p className="cell-sub" style={{ whiteSpace: "normal", margin: "0 0 6px" }}>
        Adresa: <span className="mono" data-no-i18n>{url}</span> · antet <span className="mono" data-no-i18n>Authorization: Bearer &lt;token&gt;</span>
      </p>
      <p className="cell-sub" style={{ whiteSpace: "normal", margin: "0 0 8px" }}>
        {info?.exists ? <>Token activ (se termină în <span className="mono" data-no-i18n>…{info.ending}</span>), generat la {dt(info.createdAt)} de {info.by}.</> : info ? "Nu există token: accesul e oprit." : "Se încarcă…"}
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => void act("create")} disabled={busy}>{info?.exists ? "Generează alt token" : "Generează token"}</button>
        {info?.exists && <button type="button" className="btn btn-sm" onClick={() => void act("revoke")} disabled={busy}>Revocă</button>}
        <button type="button" className="btn btn-sm" onClick={() => copy(curl)}>Copiază comanda de probă</button>
      </div>
      {token && (
        <div style={{ marginTop: 10 }}>
          <p style={{ margin: "0 0 4px" }}><b>Tokenul nou — se arată doar acum, copiază-l:</b></p>
          <pre className="json" data-no-i18n style={{ margin: "0 0 6px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{token}</pre>
          <button type="button" className="btn btn-sm" onClick={() => copy(token)}>Copiază tokenul</button>
        </div>
      )}
      {msg && <p className="cell-sub" role="status" style={{ whiteSpace: "normal" }}>{msg}</p>}
    </section>
  );
}

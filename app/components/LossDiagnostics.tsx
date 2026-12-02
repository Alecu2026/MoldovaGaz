"use client";

import { useCallback, useEffect, useState } from "react";
import type { MinutesReport } from "@/lib/services/minutes";
import Widget from "./Widget";

const nf = new Intl.NumberFormat("ro-RO");
const p2 = (n: number) => String(n).padStart(2, "0");
const hm = (ms: number) => { const d = new Date(ms); return `${p2(d.getDate())}.${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const HOURS: [number, string][] = [[6, "Ultimele 6 ore"], [24, "Ultimele 24 de ore"], [72, "Ultimele 3 zile"], [168, "Ultimele 7 zile"], [336, "Ultimele 14 zile"]];
const KIND: Record<string, string> = { "mqtt-tace": "MQTT a tăcut", "http-tace": "HTTP a tăcut", "noi-lenti": "răspuns lent la noi", erori: "cereri cu eroare" };

/**
 * «Diagnostic pierderi»: minut cu minut, ce a sosit pe MQTT și pe HTTP și cum am răspuns noi (durata răspunsului, cereri deodată, blocarea procesului, cutia de intrare, erori).
 * Un incident = minute consecutive cu o problemă. Concluzia spune de ce parte e problema: dacă un canal a TĂCUT cât timp celălalt a venit normal și noi am răspuns repede, problema e înaintea
 * noastră (Node-RED / broker / rețea); dacă am răspuns lent sau cu erori, e la noi. Datele se păstrează 14 zile (lib/services/minutes.ts).
 */
export default function LossDiagnostics() {
  const [hours, setHours] = useState(24);
  const [r, setR] = useState<MinutesReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/integration/minutes?hours=${hours}`, { cache: "no-store" });
      if (!res.ok) { setErr("Nu am putut citi diagnosticul."); return; }
      setR((await res.json()) as MinutesReport); setErr(null);
    } catch { setErr("Nu am putut contacta serverul."); }
  }, [hours]);
  useEffect(() => {
    const t0 = setTimeout(() => void load(), 0);
    const t = setInterval(() => document.visibilityState === "visible" && void load(), 30_000);
    return () => { clearTimeout(t0); clearInterval(t); };
  }, [load]);

  return (
    <Widget id="lossdiag" defaultH={0} minH={200} ariaLabel="Diagnostic pierderi">
      <header className="card-h">
        <div>
          <h3>Diagnostic pierderi: minut cu minut</h3>
          <p>Un incident = minute la rând cu o problemă. Concluzia arată de ce parte e: dacă un canal a tăcut și noi am răspuns repede, problema e înaintea noastră; dacă am răspuns lent sau cu erori, e la noi. Se păstrează 14 zile.</p>
        </div>
        <select className="select" aria-label="Perioada" value={hours} onChange={(e) => setHours(Number(e.target.value))} style={{ height: 34, width: 190 }}>
          {HOURS.map(([h, l]) => <option key={h} value={h}>{l}</option>)}
        </select>
      </header>
      {err && <p className="form-error" role="alert">{err}</p>}
      {r && r.minutesStored === 0 && <p className="cell-sub">Încă nu s-a adunat nimic (diagnosticul pornește odată cu această versiune și se scrie la 15 secunde).</p>}
      {r && r.minutesStored > 0 && r.incidents.length === 0 && <p className="cell-sub" style={{ whiteSpace: "normal" }}>Niciun incident în perioadă ({nf.format(r.minutesStored)} de minute înregistrate): ambele canale au sosit normal și am răspuns rapid.</p>}
      {r && r.incidents.length > 0 && (
        <div className="card-table" style={{ maxHeight: 360 }}>
          <table className="mini">
            <thead><tr><th>Interval</th><th>Min.</th><th>Ce</th><th className="num">MQTT</th><th className="num">HTTP</th><th className="num">Răspuns max</th><th className="num">Cereri deodată</th><th className="num">Buclă blocată</th><th>Concluzie</th></tr></thead>
            <tbody>
              {r.incidents.map((i) => (
                <tr key={i.from}>
                  <td className="mono">{hm(i.from)} → {hm(i.to)}</td>
                  <td className="num mono">{i.minutes}</td>
                  <td>{i.kinds.map((k) => KIND[k] ?? k).join(", ")}</td>
                  <td className="num mono">{nf.format(i.mq)}</td>
                  <td className="num mono">{nf.format(i.ht)}</td>
                  <td className="num mono">{Math.round(i.accMax)} ms</td>
                  <td className="num mono">{i.inf}</td>
                  <td className="num mono">{Math.round(i.loop)} ms</td>
                  <td style={{ whiteSpace: "normal", minWidth: 260 }}>{i.verdict}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {r && r.recent.length > 0 && (
        <details style={{ marginTop: 8 }}>
          <summary className="cell-sub" style={{ cursor: "pointer" }}>Ultimele {r.recent.length} de minute</summary>
          <div className="card-table" style={{ maxHeight: 260 }}>
            <table className="mini">
              <thead><tr><th>Minut</th><th className="num">MQTT</th><th className="num">HTTP</th><th className="num">Pauză MQTT</th><th className="num">Pauză HTTP</th><th className="num">Răspuns max</th><th className="num">Lente (&gt;250 ms)</th><th className="num">Deodată</th><th className="num">Buclă</th><th className="num">Cutie</th><th className="num">Erori</th></tr></thead>
              <tbody>{[...r.recent].reverse().map((m) => (
                <tr key={m.m}><td className="mono">{hm(m.m)}</td><td className="num mono">{nf.format(m.mq)}</td><td className="num mono">{nf.format(m.ht)}</td><td className="num mono">{(m.mqGap / 1000).toFixed(1)} s</td><td className="num mono">{(m.htGap / 1000).toFixed(1)} s</td><td className="num mono">{Math.round(m.accMax)} ms</td><td className="num mono">{m.accSlow}</td><td className="num mono">{m.inf}</td><td className="num mono">{Math.round(m.loop)} ms</td><td className="num mono">{m.depth}</td><td className="num mono">{m.err}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </details>
      )}
    </Widget>
  );
}

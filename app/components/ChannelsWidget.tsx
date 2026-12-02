"use client";

import { useCallback, useEffect, useState } from "react";
import type { ChannelReport, GapPage, GapRow } from "@/lib/services/uplinks";
import Widget from "./Widget";

const nf = new Intl.NumberFormat("ro-RO");
const p2 = (n: number) => String(n).padStart(2, "0");
const when = (ms: number | null) => {
  if (!ms) return "—";
  const d = new Date(ms);
  return `${p2(d.getDate())}.${p2(d.getMonth() + 1)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
};
/** întârzierea (ms): sosire − ora mesajului */
const lag = (ms: number) => {
  const a = Math.abs(ms) / 1000, sign = ms < 0 ? "−" : "";
  return a < 90 ? `${sign}${Math.round(a)} s` : a < 5400 ? `${sign}${Math.round(a / 60)} min` : `${sign}${(a / 3600).toFixed(1).replace(".", ",")} h`;
};
const HOURS: [number, string][] = [[1, "Ultima oră"], [6, "Ultimele 6 ore"], [24, "Ultimele 24 de ore"], [168, "Ultimele 7 zile"], [720, "Ultimele 30 de zile"]];
const PAGE = 50;
type Miss = "mqtt" | "http" | "";

/**
 * «Comparație canale»: același uplink poate veni și prin MQTT (Node-RED → /api/integration/mqtt), și prin HTTP (integrarea HTTP a ChirpStack → /api/integration/http). Se potrivesc după
 * devEUI + fCnt + fPort + payload. Cifrele vin din contoare PERMANENTE (pe oră, 90 de zile), iar mesajele rămase pe UN singur canal sunt SALVATE cu tot conținutul și se pot citi aici oricând
 * (cât se păstrează arhiva), ca să se vadă ce se pierde pe fiecare canal și de ce: ora mesajului, întârzierea, antenele, semnalul, conținutul. Un uplink se socotește «pe un singur canal» după
 * ce a trecut timpul de așteptare (implicit 10 minute) fără să fi sosit și pe celălalt.
 */
export default function ChannelsWidget() {
  const [hours, setHours] = useState(24);
  const [r, setR] = useState<ChannelReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [origin, setOrigin] = useState("https://<server>");
  // lista mesajelor rămase pe un singur canal (salvate)
  const [miss, setMiss] = useState<Miss>("mqtt");
  const [qIn, setQIn] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState<GapPage | null>(null);
  const [rows, setRows] = useState<GapRow[]>([]);
  const [open, setOpen] = useState<{ key: string; text: string | null } | null>(null);

  useEffect(() => { const t = setTimeout(() => setQ(qIn.trim()), 350); return () => clearTimeout(t); }, [qIn]);
  useEffect(() => {
    const t0 = setTimeout(() => setOrigin(window.location.origin), 0);
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`/api/integration/channels?hours=${hours}`, { cache: "no-store" });
        if (!res.ok) throw new Error("Nu am putut calcula comparația canalelor.");
        const j = (await res.json()) as ChannelReport;
        if (alive) { setR(j); setErr(null); }
      } catch (e) {
        if (alive) setErr((e as Error).message);
      }
    };
    void load();
    const id = setInterval(() => document.visibilityState === "visible" && void load(), 10_000);
    return () => { alive = false; clearTimeout(t0); clearInterval(id); };
  }, [hours]);

  const loadGaps = useCallback(async (skip: number, reset: boolean) => {
    try {
      const res = await fetch(`/api/integration/gaps?missing=${miss}&q=${encodeURIComponent(q)}&hours=${hours}&skip=${skip}&limit=${PAGE}`, { cache: "no-store" });
      if (!res.ok) return;
      const j = (await res.json()) as GapPage;
      setPage(j);
      setRows((cur) => (reset ? j.rows : [...cur, ...j.rows]));
    } catch { /* se reîncearcă la următoarea reîmprospătare */ }
  }, [miss, q, hours]);
  useEffect(() => {
    const t0 = setTimeout(() => void loadGaps(0, true), 0);
    const id = setInterval(() => document.visibilityState === "visible" && void loadGaps(0, true), 15_000);
    return () => { clearTimeout(t0); clearInterval(id); };
  }, [loadGaps]);

  const reset = async () => {
    if (!window.confirm("Resetezi comparația? Cifrele se numără de la zero, de acum, iar mesajele salvate de pe un singur canal se șterg. Mesajele deja primite NU se șterg din aplicație, iar dublurile se recunosc în continuare.")) return;
    try {
      const res = await fetch("/api/integration/channels", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reset: true }) });
      if (!res.ok) { const j = (await res.json().catch(() => ({}))) as { error?: string }; setErr(j.error ?? "Nu am putut reseta comparația."); return; }
      setErr(null); setRows([]); setPage(null); setOpen(null);
      const r2 = await fetch(`/api/integration/channels?hours=${hours}`, { cache: "no-store" });
      if (r2.ok) setR((await r2.json()) as ChannelReport);
      void loadGaps(0, true);
    } catch { setErr("Nu am putut reseta comparația."); }
  };

  const show = async (key: string) => {
    if (open?.key === key) { setOpen(null); return; }
    setOpen({ key, text: null });
    try {
      const res = await fetch(`/api/integration/gaps?key=${encodeURIComponent(key)}`, { cache: "no-store" });
      const j = (await res.json()) as { raw?: string; error?: string };
      setOpen({ key, text: j.raw ?? j.error ?? "—" });
    } catch { setOpen({ key, text: "Nu am putut citi mesajul." }); }
  };

  const pct = (v: number | null) => (v === null ? "—" : `${v.toLocaleString("ro-RO")} %`);
  const verdict = !r || r.total === 0
    ? "Încă nu s-au închis uplink-uri în această perioadă."
    : r.onlyMqtt === 0 && r.onlyHttp === 0
      ? "Canalele sunt la fel: nicio diferență în această perioadă."
      : `Pe MQTT n-au ajuns la timp ${nf.format(r.onlyHttp)} uplink-uri (le-a primit doar HTTP)${r.lateMqtt > 0 ? `; din ele ${nf.format(r.lateMqtt)} au ajuns totuși ÎNTÂRZIAT pe MQTT (în medie după ${r.lateMqttAvgMin} min), deci nu s-au pierdut` : ""}. Pe HTTP n-au ajuns la timp ${nf.format(r.onlyMqtt)}${r.lateHttp > 0 ? `; din ele ${nf.format(r.lateHttp)} au ajuns întârziat` : ""}.`;

  return (
    <Widget id="channels" defaultH={0} minH={220} ariaLabel="Comparație canale">
      <header className="card-h">
        <div>
          <h3>Comparație canale: MQTT / HTTP</h3>
          <p>Cifrele sunt permanente (pe oră, 90 de zile). Mesajele rămase pe un singur canal se salvează cu tot conținutul și se pot citi mai jos. Un uplink se socotește pe un singur canal după {r ? r.settleMinutes.toLocaleString("ro-RO") : "10"} minute fără să fi sosit și pe celălalt.</p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select className="select" aria-label="Perioada" value={hours} onChange={(e) => setHours(Number(e.target.value))} style={{ height: 34, width: 190 }}>
            {HOURS.map(([h, l]) => <option key={h} value={h}>{l}</option>)}
          </select>
          <button type="button" className="btn btn-sm" onClick={() => void reset()} title="Începe numărătoarea de la zero, de acum (șterge și mesajele salvate de pe un singur canal)">Resetează comparația</button>
        </div>
      </header>
      {err && <p className="form-error" role="alert">{err}</p>}
      <div className="stats auto" style={{ marginBottom: 8 }}>
        <div className="stat"><div className="k">Uplink-uri distincte</div><div className="v">{r ? nf.format(r.total) : "—"}</div>{r && r.pending > 0 && <div className="s">{nf.format(r.pending)} încă în așteptare</div>}</div>
        <div className="stat"><div className="k">Pe ambele canale</div><div className="v">{r ? nf.format(r.both) : "—"}</div></div>
        <div className="stat"><div className="k">Doar HTTP</div><div className="v" style={{ color: r && r.onlyHttp ? "#d03b3b" : undefined }}>{r ? nf.format(r.onlyHttp) : "—"}</div><div className="s">n-au ajuns pe MQTT la timp{r && r.lateMqtt > 0 ? ` · ${nf.format(r.lateMqtt)} au venit târziu (~${r.lateMqttAvgMin} min), pierdute: ${nf.format(Math.max(0, r.onlyHttp - r.lateMqtt))}` : ""}</div></div>
        <div className="stat"><div className="k">Doar MQTT</div><div className="v" style={{ color: r && r.onlyMqtt ? "#d03b3b" : undefined }}>{r ? nf.format(r.onlyMqtt) : "—"}</div><div className="s">lipsesc de pe HTTP</div></div>
        <div className="stat"><div className="k">A primit MQTT</div><div className="v">{r ? pct(r.mqttPct) : "—"}</div></div>
        <div className="stat"><div className="k">A primit HTTP</div><div className="v">{r ? pct(r.httpPct) : "—"}</div></div>
      </div>
      <p className="cell-sub" style={{ whiteSpace: "normal", margin: "4px 0" }}>
        <b>{verdict}</b> {r && `Ultimul mesaj: MQTT ${when(r.lastMqtt)} · HTTP ${when(r.lastHttp)}`}{r?.resetAt ? ` · Numărat de la ${when(r.resetAt)} (resetare)` : ""}
      </p>
      {r && (r.lastHttp === null || r.lastMqtt === null) && (
        <p className="gwf-note">
          {r.lastHttp === null
            ? <>Canalul HTTP nu a trimis încă nimic. În ChirpStack, la integrarea HTTP a aplicației, pune adresa <span className="mono">{origin}/api/integration/http</span> și antetul <span className="mono">Authorization: Bearer &lt;INTEGRATION_TOKEN&gt;</span>.</>
            : <>Canalul MQTT nu a trimis încă nimic. În Node-RED trimite la <span className="mono">{origin}/api/integration/mqtt</span>.</>}
        </p>
      )}

      <h4 style={{ margin: "14px 0 6px" }}>Mesaje rămase pe un singur canal (salvate)</h4>
      <div className="toolbar-row2" role="group" aria-label="Filtre mesaje pe un singur canal" style={{ marginBottom: 8 }}>
        <label className="field"><span>Lipsesc de pe</span>
          <select className="select" value={miss} onChange={(e) => setMiss(e.target.value as Miss)}>
            <option value="mqtt">MQTT (au venit doar pe HTTP)</option>
            <option value="http">HTTP (au venit doar pe MQTT)</option>
            <option value="">Oricare canal</option>
          </select>
        </label>
        <label className="field"><span>Caută contor</span><input className="input" type="search" value={qIn} placeholder="nume sau devEUI" onChange={(e) => setQIn(e.target.value)} /></label>
        <span className="cell-sub" style={{ alignSelf: "flex-end", paddingBottom: 6 }}>{page ? `${nf.format(rows.length)} din ${nf.format(page.total)}` : "se încarcă…"}</span>
      </div>
      <div className="card-table" style={{ maxHeight: 460 }}>
        <table className="mini">
          <thead><tr><th>A sosit</th><th>Contor</th><th className="num">fCnt</th><th>Ora mesajului</th><th className="num">Întârziere</th><th>Antene</th><th>Lipsește de pe</th><th /></tr></thead>
          <tbody>
            {rows.map((x) => (
              <GapLine key={x.key} x={x} openKey={open?.key ?? null} text={open?.key === x.key ? open.text : null} onShow={() => void show(x.key)} />
            ))}
            {page && rows.length === 0 && <tr><td colSpan={8} className="cell-sub" style={{ padding: 14 }}>Niciun mesaj rămas pe un singur canal în perioada aleasă{miss ? ` care să lipsească de pe ${miss === "mqtt" ? "MQTT" : "HTTP"}` : ""}.</td></tr>}
          </tbody>
        </table>
      </div>
      {page && rows.length < page.total && <div style={{ marginTop: 6 }}><button type="button" className="btn btn-sm" onClick={() => void loadGaps(rows.length, false)}>Mai multe</button></div>}

      {r && r.byDevice.length > 0 && (
        <>
          <h4 style={{ margin: "14px 0 6px" }}>Contoare cu cele mai multe diferențe</h4>
          <div className="card-table" style={{ maxHeight: 180 }}>
            <table className="mini">
              <thead><tr><th>Contor</th><th className="num">doar MQTT</th><th className="num">doar HTTP (lipsesc de pe MQTT)</th></tr></thead>
              <tbody>{r.byDevice.map((d) => <tr key={d.name}><td className="mono">{d.name}</td><td className="num mono">{nf.format(d.onlyMqtt)}</td><td className="num mono">{nf.format(d.onlyHttp)}</td></tr>)}</tbody>
            </table>
          </div>
        </>
      )}
      {r && (
        <p className="cell-sub" style={{ whiteSpace: "normal", margin: "8px 0 0" }}>
          Arhiva are {nf.format(r.gapsStored)} mesaje (cel mult {nf.format(r.gapsMax)}{r.gapsDays > 0 ? `, păstrate ${r.gapsDays} de zile` : ", fără ștergere"}; setări: INTEGRATION_GAPS_MAX, INTEGRATION_GAPS_DAYS, INTEGRATION_SETTLE_MINUTES în .env.local). Peste limită, mesajele se numără, dar conținutul nu se mai salvează.
        </p>
      )}
    </Widget>
  );
}

function GapLine({ x, openKey, text, onShow }: { x: GapRow; openKey: string | null; text: string | null; onShow: () => void }) {
  const isOpen = openKey === x.key;
  return (
    <>
      <tr aria-expanded={isOpen}>
        <td className="mono">{when(x.at)}</td>
        <td className="mono">{x.name}</td>
        <td className="num mono">{nf.format(x.fcnt)}</td>
        <td className="mono">{when(x.t)}</td>
        <td className="num mono" title="Sosirea − ora mesajului: o întârziere mare arată că mesajul a stat undeva pe drum">{lag(x.delay)}</td>
        <td className="cell-sub">{x.gw.length ? x.gw.join(", ") : "—"}{x.rssi !== null ? ` · ${x.rssi} dBm` : ""}</td>
        <td><span className="badge warn">{x.missing === "mqtt" ? "MQTT" : "HTTP"}</span></td>
        <td><button type="button" className="btn btn-sm" onClick={onShow}>{isOpen ? "Ascunde" : "Conținut"}</button></td>
      </tr>
      {isOpen && (
        <tr><td colSpan={8} style={{ whiteSpace: "normal" }}>
          {text === null ? <span className="cell-sub">se încarcă…</span> : <pre className="json" style={{ maxHeight: 260, margin: 0 }}>{text}</pre>}
        </td></tr>
      )}
    </>
  );
}

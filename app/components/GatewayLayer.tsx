"use client";

import L from "leaflet";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { mercX as worldX, mercY as worldY, worldSize } from "@/lib/geo";
import MapCard, { IcoTower, type CardMode } from "./MapCard";
import GwFilterBar, { IcoFunnel, useGwFilter } from "./GwFilterBar";
import GwAntennaFilter from "./GwAntennaFilter";
import { ALL_ANTENNAS, inList, listFilterOn, type GwListFilter } from "@/lib/gw-list";
import { gwGet } from "./gw-fetch";
import { passes, queryString } from "@/lib/gw-filter";
import type { DevGateway, GwDetail, GwDevice, GwRow, GwState, GwSummary } from "@/lib/services/gateways";
import type { AntennaList } from "@/lib/antennas";

/**
 * Antenele (gateway-uri LoRaWAN) pe hartă, desenate deasupra hărții de contoare:
 *  - fiecare antenă cu poziție este un marcaj colorat după activitate (verde = a auzit ceva în ultima oră, galben = în ultimele 24 h, roșu = offline);
 *  - click pe antenă ⇒ panou cu eficiența ei, ultimele cereri primite prin ea, cel mai apropiat / îndepărtat contor și linii spre contoarele auzite;
 *  - un contor ales pe hartă ⇒ panou cu antenele care îl aud și linii spre ele (cea principală = semnalul cel mai bun).
 * Datele vin din mesajele primite prin integrare (/api/integration/gateways); ora este ora mesajului din rețea, nu ceasul antenei.
 */
const nf = new Intl.NumberFormat("ro-RO");
const STATE_LABEL: Record<GwState, string> = { on: "activă (a auzit ceva în ultima oră)", slow: "lentă (ultimul mesaj acum 1–24 h)", off: "offline (nimic de peste 24 h)" };
const STATE_COLOR: Record<GwState, string> = { on: "#0ca30c", slow: "#fab219", off: "#d03b3b" };

const pad = (n: number) => String(n).padStart(2, "0");
const when = (ms: number) => {
  if (!(ms > 0)) return "—";
  const d = new Date(ms);
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const ago = (ms: number, now: number) => {
  if (!(ms > 0)) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 90 ? `acum ${s} s` : s < 5400 ? `acum ${Math.round(s / 60)} min` : s < 129_600 ? `acum ${Math.round(s / 3600)} h` : `acum ${Math.round(s / 86_400)} zile`;
};
const km = (x: number | null) => (x === null ? "—" : x < 1 ? `${Math.round(x * 1000)} m` : `${x.toFixed(1).replace(".", ",")} km`);

/** Unghiul (grade, în sensul acelor de ceasornic, 0 = spre est) al segmentului a → b pe ecran. Proiecție Mercator: nu depinde de zoom. */
const mercY = (latDeg: number) => Math.log(Math.tan(Math.PI / 4 + (latDeg * Math.PI) / 360));
function arrowAngle(a: L.LatLngTuple, b: L.LatLngTuple): number {
  const dx = ((b[1] - a[1]) * Math.PI) / 180;
  const dy = -(mercY(b[0]) - mercY(a[0]));
  return (Math.atan2(dy, dx) * 180) / Math.PI;
}
/** Săgeată (triunghi) la mijlocul liniei contor → antenă, îndreptată spre antenă. */
function arrowMarker(a: L.LatLngTuple, b: L.LatLngTuple, color: string, size: number): L.Marker {
  const mid: L.LatLngTuple = [a[0] + (b[0] - a[0]) * 0.55, a[1] + (b[1] - a[1]) * 0.55];
  const html = `<svg width="${size}" height="${size}" viewBox="0 0 20 20" style="transform:rotate(${arrowAngle(a, b).toFixed(1)}deg);filter:drop-shadow(0 0 2px rgba(0,0,0,.55))"><path d="M3 3 L18 10 L3 17 Z" fill="${color}" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
  return L.marker(mid, { icon: L.divIcon({ className: "gw-arrow", html, iconSize: [size, size], iconAnchor: [size / 2, size / 2] }), interactive: false, keyboard: false });
}

/** citire cu memorie în browser + ETag / 304 (vezi gw-fetch.ts) */
const getJson = <T,>(url: string, signal: AbortSignal): Promise<T | null> => gwGet<T>(url, signal);

/** Lista antenelor instalatorului (/api/antennas) în forma rezumatului de antene: doar ce se vede pe hartă (poziție, stare, ultima activitate). */
function summaryOf(l: AntennaList): GwSummary {
  const rows: GwRow[] = l.rows.map((a) => {
    const ok = a.latitude !== null && a.longitude !== null && !(a.latitude === 0 && a.longitude === 0);
    return { id: a.id, name: a.name || a.id, la: ok ? a.latitude : null, lo: ok ? a.longitude : null, n: a.msgs, last: a.last ?? 0, state: a.state, devices: 0, primary: 0, exclusive: 0, rssi: null, snr: null };
  });
  const c = (s: GwState) => rows.filter((r) => r.state === s).length;
  return { total: rows.length, located: rows.filter((r) => r.la !== null).length, on: c("on"), slow: c("slow"), off: c("off"), rows, at: l.now };
}

/** Evantaiul de linii al antenei alese: coordonatele în tablouri tipizate, culoarea (0 verde · 1 galben · 2 roșu · 3 necunoscut) și proiecția reținută pentru ultimul zoom. */
type Fan = { n: number; la: Float64Array; lo: Float64Array; col: Uint8Array; alat: number; alon: number; z: number; px: Float64Array; py: Float64Array; ax: number; ay: number };
const FAN_COLOR = ["#0ca30c", "#fab219", "#d03b3b", "#898781"];
const fanColor = (r: number): number => (r === 0 ? 3 : r >= -105 ? 0 : r >= -115 ? 1 : 2);

type Props = {
  map: L.Map | null;
  enabled: boolean;
  /** contorul ales pe hartă (id, nume, poziție); fără id = niciun contor ales */
  meterId: string | null; meterName: string; meterLa: number | null; meterLo: number | null;
  onOpen: (id: string) => void;
  /** a fost aleasă o antenă: harta închide popup-ul contorului */
  onPickGateway: () => void;
  /** legenda antenelor se vede / se poate închide */
  legend: boolean;
  onCloseLegend: () => void;
  /** coloana din dreapta sus a hărții (acolo stă și cardul contorului): panoul „contor → antene” se pune în ea, sub card */
  sideEl: HTMLElement | null;
  /** instalator de antene: fără drept la datele din integrare (contoare auzite, linii, filtru) — se arată doar antenele din lista lui (poziție, stare, ultima activitate) */
  basic?: boolean;
};

export default function GatewayLayer({ map, enabled, meterId, meterName, meterLa, meterLo, onOpen, onPickGateway, legend, onCloseLegend, sideEl, basic = false }: Props) {
  const [sum, setSum] = useState<GwSummary | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [det, setDet] = useState<GwDetail | null>(null);
  const [detFor, setDetFor] = useState<string | null>(null);
  const [dev, setDev] = useState<{ id: string; list: DevGateway[] } | null>(null);
  /** panoul „contor → antene” strâns / deschis (nu schimbă contorul ales; se păstrează între contoare) */
  // pe telefon (foaia din josul ecranului) lista antenelor pornește strânsă, ca să rămână loc pentru hartă; la fel de ușor de deschis
  /** panoul antenei alese strâns / deschis (antena rămâne aleasă, liniile rămân; se păstrează între antene) */
  // pe telefon cardurile sunt o foaie jos: legenda rămâne în colțul hărții (nu acoperă harta din foaie); pe calculator stă în coloana din dreapta sus, deasupra cardurilor
  const [phone] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 640px)").matches);
  const [selMode, setSelMode] = useState<CardMode>("open");
  /** filtrul antenelor (rază + perioadă): card pe hartă; pe telefon pornește ca pictogramă */
  const gf = useGwFilter();
  const [filterMode, setFilterMode] = useState<CardMode>(() => (typeof window === "undefined" || !window.matchMedia("(max-width: 640px)").matches ? "bar" : "icon"));
  /** câte contoare din filtru are fiecare antenă (doar când filtrul e pornit) */
  const [counts, setCounts] = useState<{ key: string; v: Record<string, number> } | null>(null);
  const qs = queryString(gf.q);
  const match = gf.on && counts && counts.key === qs ? counts.v : null;
  /** filtrul antenelor după datele lor (nume, stare, mesaje, locație); nu se ține minte: la deschidere se văd toate */
  const [lf, setLf] = useState<GwListFilter>(ALL_ANTENNAS);
  const setList = (p: Partial<GwListFilter>) => setLf((v) => ({ ...v, ...p }));
  const lfOn = listFilterOn(lf);
  /** antenele care trec de ambele filtre */
  const rows = useMemo(() => (sum?.rows ?? []).filter((g) => (!match || (match[g.id] ?? 0) > 0) && inList(lf, { text: `${g.name} ${g.id}`, state: g.state, heard: !g.silent, hasPos: g.la !== null })), [sum, match, lf]);
  /** pe telefon cardurile stau într-o foaie jos: deschiderea unuia strânge pe celelalte, ca foaia să încapă pe ecran */
  const fold = (m: CardMode) => (m === "open" ? "bar" : m);
  const openFilter = (m: CardMode) => { setFilterMode(m); if (phone && m === "open") { setSelMode(fold); setPanelMode(fold); } };
  const openSel = (m: CardMode) => { setSelMode(m); if (phone && m === "open") setFilterMode(fold); };
  const openPanel = (m: CardMode) => { setPanelMode(m); if (phone && m === "open") setFilterMode(fold); };
  const pickGw = (id: string) => { setSel(id); onPickGateway(); if (phone) setFilterMode(fold); };
  const [panelMode, setPanelMode] = useState<CardMode>(() => (typeof window === "undefined" || !window.matchMedia("(max-width: 640px)").matches ? "open" : "bar"));
  const [now, setNow] = useState(() => Date.now());
  const meter = useMemo(() => (meterId !== null && meterLa !== null && meterLo !== null ? { id: meterId, name: meterName, la: meterLa, lo: meterLo } : null), [meterId, meterName, meterLa, meterLo]);
  // când se alege alt contor, antena aleasă se închide (ajustare în timpul randării, nu în efect)
  const [prevMeterId, setPrevMeterId] = useState<string | null>(null);
  if (prevMeterId !== meterId) {
    setPrevMeterId(meterId);
    if (meterId) setSel(null);
  }
  const overlay = useRef<HTMLDivElement>(null);
  const lines = useRef<L.LayerGroup | null>(null);
  /** liniile antenă → contoare (până la 10 000) se desenează pe UN canvas, în câte o trecere pe culoare: fără obiecte Leaflet pe linie */
  const cvRef = useRef<HTMLCanvasElement>(null);
  const fan = useRef<Fan | null>(null);
  const redraw = useRef<() => void>(() => undefined);

  /* lista antenelor, reîmprospătată la un minut */
  useEffect(() => {
    if (!enabled) return;
    const ac = new AbortController();
    const load = async () => {
      if (basic) {
        const l = await getJson<AntennaList>("/api/antennas", ac.signal);
        if (l) { setSum(summaryOf(l)); setNow(l.now); }
        return;
      }
      const s = await getJson<GwSummary>("/api/integration/gateways", ac.signal);
      if (s) { setSum(s); setNow(Date.now()); }
    };
    void load();
    const t = setInterval(load, 60_000);
    return () => { ac.abort(); clearInterval(t); };
  }, [enabled, basic]);

  /* marcajele antenelor: butoane într-un strat propriu, DEASUPRA canvasului cu contoare, repoziționate direct în DOM la fiecare mișcare a hărții */
  useEffect(() => {
    const box = overlay.current;
    if (!map || !enabled || !sum || !box) return;
    const place = () => {
      const size = map.getSize();
      for (const el of Array.from(box.children) as HTMLElement[]) {
        const p = map.latLngToContainerPoint([Number(el.dataset.la), Number(el.dataset.lo)]);
        el.style.transform = `translate(${Math.round(p.x - 12)}px, ${Math.round(p.y - 12)}px)`;
        el.style.visibility = p.x < -20 || p.y < -20 || p.x > size.x + 20 || p.y > size.y + 20 ? "hidden" : "visible";
      }
    };
    place();
    map.on("move zoom zoomend resize", place);
    return () => { map.off("move zoom zoomend resize", place); };
  }, [map, enabled, sum, rows]);

  /* antenele care au măcar un contor în filtru */
  useEffect(() => {
    if (!enabled || basic || !gf.on) return;
    const ac = new AbortController();
    void getJson<{ counts: Record<string, number> }>(`/api/integration/gateways?match=1&${qs}`, ac.signal).then((d) => { if (d) setCounts({ key: qs, v: d.counts }); });
    return () => ac.abort();
  }, [enabled, basic, gf.on, qs]);

  /* detaliile antenei alese (cu filtrul: liniile și numărătorile se restrâng) */
  useEffect(() => {
    if (!enabled || basic || !sel) return;
    const ac = new AbortController();
    void getJson<GwDetail>(`/api/integration/gateways?id=${encodeURIComponent(sel)}&lite=1${qs ? `&${qs}` : ""}`, ac.signal).then((d) => { if (d) { setDet(d); setDetFor(sel); setNow(Date.now()); } });
    return () => ac.abort();
  }, [enabled, basic, sel, qs]);

  /* antenele contorului ales: cu filtrul pornit rămân doar cele aflate în rază și care l-au auzit în perioadă */
  // cele mai recente întâi (ultimul mesaj primit de antenă, descrescător), ca în fereastra contorului; la aceeași oră, semnalul mai bun întâi
  const devList = useMemo(() => (dev ? (gf.on ? dev.list.filter((g) => passes(gf.q, g.km, g.last)) : [...dev.list]).sort((x, y) => (y.last || 0) - (x.last || 0) || (y.rssi ?? -999) - (x.rssi ?? -999)) : []), [dev, gf.on, gf.q]);
  useEffect(() => {
    if (!meterId || !enabled || basic) return;
    const ac = new AbortController();
    void getJson<{ gateways: DevGateway[] }>(`/api/integration/gateways?device=${encodeURIComponent(meterId)}`, ac.signal).then((d) => { if (d) { setDev({ id: meterId, list: d.gateways }); setNow(Date.now()); } });
    return () => ac.abort();
  }, [enabled, basic, meterId]);

  /* canvasul liniilor antenei: se redesenează la mișcarea / zoom-ul hărții (o singură trecere pe culoare, ~câteva ms și la 10 000 de linii) */
  useEffect(() => {
    const cv = cvRef.current;
    if (!map || !enabled || !cv) return;
    let raf = 0;
    const clear = () => { const c = cv.getContext("2d"); if (c) { c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, cv.width, cv.height); } };
    const draw = () => {
      raf = 0;
      const size = map.getSize(), dpr = window.devicePixelRatio || 1;
      if (cv.width !== Math.round(size.x * dpr) || cv.height !== Math.round(size.y * dpr)) {
        cv.width = Math.round(size.x * dpr); cv.height = Math.round(size.y * dpr); cv.style.width = `${size.x}px`; cv.style.height = `${size.y}px`;
      }
      const ctx = cv.getContext("2d"), f = fan.current;
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size.x, size.y);
      if (!f || f.n === 0) return;
      const z = map.getZoom();
      if (f.z !== z) { // proiecția în pixeli de «lume» se recalculează doar când se schimbă zoom-ul; la deplasare se scade doar colțul ferestrei
        const w = worldSize(z);
        for (let i = 0; i < f.n; i++) { f.px[i] = worldX(f.lo[i], w); f.py[i] = worldY(f.la[i], w); }
        f.ax = worldX(f.alon, w); f.ay = worldY(f.alat, w); f.z = z;
      }
      const tl = map.getPixelBounds().min as L.Point, ox = tl.x, oy = tl.y, ax = f.ax - ox, ay = f.ay - oy, W = size.x, H = size.y;
      ctx.lineWidth = 1.3; ctx.globalAlpha = 0.6; ctx.lineCap = "butt";
      for (let c = 0; c < 4; c++) {
        ctx.beginPath();
        for (let i = 0; i < f.n; i++) {
          if (f.col[i] !== c) continue;
          const x = f.px[i] - ox, y = f.py[i] - oy;
          if ((x < 0 && ax < 0) || (x > W && ax > W) || (y < 0 && ay < 0) || (y > H && ay > H)) continue; // capetele de aceeași parte, în afara ecranului
          ctx.moveTo(ax, ay); ctx.lineTo(x, y);
        }
        ctx.strokeStyle = FAN_COLOR[c]; ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(draw); };
    redraw.current = schedule;
    map.on("move zoom viewreset resize zoomend", schedule);
    map.on("zoomstart", clear);
    schedule();
    return () => { map.off("move zoom viewreset resize zoomend", schedule); map.off("zoomstart", clear); if (raf) cancelAnimationFrame(raf); redraw.current = () => undefined; clear(); };
  }, [map, enabled]);

  /* datele evantaiului: la alegerea unei antene (sau când sosesc detaliile ei) */
  useEffect(() => {
    const ok = enabled && sel && det && detFor === sel && det.gateway.la !== null && det.gateway.lo !== null;
    if (!ok) { fan.current = null; redraw.current(); return; }
    const n = det.lines.la.length;
    const la = Float64Array.from(det.lines.la), lo = Float64Array.from(det.lines.lo), col = new Uint8Array(n);
    for (let i = 0; i < n; i++) col[i] = fanColor(det.lines.rs[i]);
    fan.current = { n, la, lo, col, alat: det.gateway.la as number, alon: det.gateway.lo as number, z: NaN, px: new Float64Array(n), py: new Float64Array(n), ax: 0, ay: 0 };
    redraw.current();
    return () => { fan.current = null; redraw.current(); };
  }, [enabled, sel, det, detFor]);

  /* liniile: antenă → contoare, sau contor → antene */
  useEffect(() => {
    if (!map || !enabled) return;
    const grp = L.layerGroup().addTo(map);
    lines.current = grp;
    const bounds: L.LatLngTuple[] = [];
    // zoom-ul / poziția hărții se schimbă DOAR când alegi o antenă; click-ul pe un contor lasă harta exact cum e (liniile se desenează peste vederea curentă)
    let fitIt = false;
    if (sel && det && detFor === sel && det.gateway.la !== null && det.gateway.lo !== null) {
      fitIt = true;
      const a: L.LatLngTuple = [det.gateway.la, det.gateway.lo];
      bounds.push(a);
      // liniile spre contoare se desenează pe canvas (vezi mai sus); aici doar încadrarea: ține cont de cele mai apropiate 90 % dintre contoare (sunt deja sortate după distanță),
      // ca să nu depărteze harta câteva contoare foarte îndepărtate (liniile spre ele se desenează oricum)
      const nl = det.lines.la.length;
      for (let i = 0, k = Math.max(1, Math.ceil(nl * 0.9)); i < Math.min(k, nl); i++) bounds.push([det.lines.la[i], det.lines.lo[i]]);
      const ring = (d: GwDevice | null, label: string, color: string) => {
        if (!d || d.la === null || d.lo === null) return;
        L.circleMarker([d.la, d.lo], { radius: 9, color, weight: 3, fillOpacity: 0, interactive: true })
          .bindTooltip(`${label}: ${d.name} · ${km(d.km)}`, { direction: "top" })
          .addTo(grp);
      };
      ring(det.nearest, "Cel mai apropiat", "#2a78d6");
      ring(det.farthest, "Cel mai îndepărtat", "#7a3fc9");
      // contorul ales rămâne legat de antenă printr-o linie groasă, chiar dacă nu e printre contoarele desenate (sau e mai îndepărtat decât restul)
      if (meter) {
        const mp: L.LatLngTuple = [meter.la, meter.lo];
        L.polyline([mp, a], { color: "#2a78d6", weight: 4, opacity: 0.95, interactive: false }).addTo(grp);
        arrowMarker(mp, a, "#2a78d6", 24).addTo(grp);
        L.circleMarker(mp, { radius: 10, color: "#2a78d6", weight: 3, fillOpacity: 0, interactive: false }).addTo(grp);
        bounds.push(mp);
      }
    } else if (meter && dev && dev.id === meter.id) {
      const a: L.LatLngTuple = [meter.la, meter.lo];
      bounds.push(a);
      for (const g of devList) {
        if (g.la === null || g.lo === null) continue;
        L.polyline([a, [g.la, g.lo]], { color: STATE_COLOR[g.state], weight: g.primary ? 3.5 : 2, opacity: g.primary ? 0.95 : 0.7, dashArray: g.primary ? undefined : "6 6", interactive: false }).addTo(grp);
        arrowMarker(a, [g.la, g.lo], STATE_COLOR[g.state], g.primary ? 26 : 20).addTo(grp);
        bounds.push([g.la, g.lo]);
      }
    }
    if (fitIt && bounds.length > 1) {
      // harta se depărtează doar cât să cuprindă contoarele antenei, dar cel mult 2 niveluri față de cum e acum și niciodată nu se apropie
      const b = L.latLngBounds(bounds), cur = map.getZoom();
      const target = map.getBoundsZoom(b, false, L.point(60, 60));
      const z = Math.max(cur - 2, Math.min(cur, target));
      if (z !== cur || !map.getBounds().contains(b)) map.setView(b.getCenter(), z, { animate: true });
    }
    return () => { grp.remove(); lines.current = null; };
  }, [map, enabled, sel, det, detFor, meter, dev, devList]);

  if (!enabled) return null;
  // cât timp panoul „contor → antene” e deschis (sus în dreapta), legenda antenelor stă ÎN el, nu pe dedesubt
  const showMeterPanel = !sel && !!meter && !!dev && dev.id === meter.id;
  const narrowed = !!match || lfOn;
  const inF = (st: GwState) => rows.filter((g) => g.state === st).length;
  const legendEl = sum && legend && !meterId ? (
    <div className="gw-legend" aria-label="Legenda antenelor">
            <button type="button" className="map-x" aria-label="Închide legenda" onClick={onCloseLegend}>×</button>
            <div className="gw-leg-t">{narrowed ? `Antene în filtru: ${nf.format(rows.filter((g) => g.la !== null).length)} pe hartă din ${nf.format(sum.total)}` : `Antene: ${nf.format(sum.located)} pe hartă din ${nf.format(sum.total)}`}</div>
            {(["on", "slow", "off"] as const).map((s) => (
              <div key={s} className="map-leg-row">
                <span className={`gw-dot gw-${s}`} aria-hidden="true" />
                <span>{s === "on" ? "Activă (< 1 h)" : s === "slow" ? "Lentă (< 24 h)" : "Offline (> 24 h)"}</span>
                <span className="mono">{nf.format(narrowed ? inF(s) : sum[s])}</span>
              </div>
            ))}
            {!narrowed && sum.total > sum.located && <div className="cell-sub">{nf.format(sum.total - sum.located)} antene fără poziție validă (0, 0) nu pot fi puse pe hartă.</div>}
          </div>
  ) : null;
  const close = () => setSel(null);
  const focus = (la: number | null, lo: number | null) => { if (map && la !== null && lo !== null) map.setView([la, lo], Math.max(map.getZoom(), 14)); };

  const devBlock = (title: string, d: GwDevice | null, color: string) => (
    <div className="gw-dev" style={{ borderLeftColor: color }}>
      <div className="gw-dev-t">{title}</div>
      {d ? (
        <>
          <div className="cell-main">{d.name}</div>
          <div className="gw-kv">
            <span>Distanță</span><b>{km(d.km)}</b>
            <span>Semnal</span><b>{d.rssi !== null ? `${d.rssi} dBm` : "—"}{d.snr !== null ? ` · SNR ${d.snr}` : ""}</b>
            <span>Mesaje prin antenă</span><b>{nf.format(d.n)}</b>
            <span>Ultimul mesaj</span><b>{when(d.last)}</b>
            <span>Volum</span><b>{d.volume !== null ? `${nf.format(d.volume)} m³` : "—"}</b>
          </div>
          <div className="map-btns">
            <button type="button" className="btn btn-sm" onClick={() => onOpen(d.id)}>Detalii</button>
            <button type="button" className="btn btn-sm" onClick={() => focus(d.la, d.lo)} disabled={d.la === null}>Pe hartă</button>
          </div>
        </>
      ) : (
        <div className="cell-sub">Nu se poate calcula (lipsesc coordonatele antenei sau ale contoarelor).</div>
      )}
    </div>
  );

  return (
    <>
      <canvas ref={cvRef} className="gw-lines" aria-hidden="true" />
      {sum && (
        <div ref={overlay} className="gw-overlay">
          {rows.filter((g) => g.la !== null && g.lo !== null).map((g) => (
            <button key={g.id} type="button" data-la={g.la ?? 0} data-lo={g.lo ?? 0} className={`gw-pin gw-${g.state}${g.id === sel ? " gw-sel" : ""}`} title={g.silent ? `${g.name} · fără mesaje la noi` : basic ? `${g.name} · ${ago(g.last, now) || "fără activitate"}` : match ? `${g.name} · ${nf.format(match[g.id] ?? 0)} din ${nf.format(g.devices)} contoare în filtru` : `${g.name} · ${nf.format(g.devices)} contoare`} aria-label={basic ? `Antenă ${g.name}` : `Antenă ${g.name}, ${nf.format(match ? match[g.id] ?? 0 : g.devices)} contoare${match ? " în filtru" : ""}`} onClick={() => pickGw(g.id)}>
              <span />
            </button>
          ))}
        </div>
      )}
      {legendEl && (phone || !sideEl ? legendEl : createPortal(legendEl, sideEl))}

      {sum && sideEl && !basic && createPortal(
        <MapCard mode={filterMode} setMode={openFilter} tag="aside" icon={<IcoFunnel />} badge={gf.on || lfOn} label="Filtru antene" className="gw-panel gw-panel-sm gwf-card"
          title="Filtru antene" sub={narrowed ? `${nf.format(rows.length)} din ${nf.format(sum.total)} antene` : gf.on ? gf.text : "toate antenele"}>
          <GwAntennaFilter f={lf} set={setList} rows={rows} total={sum.total} selected={sel} onPick={(g) => { pickGw(g.id); if (g.devices === 0) focus(g.la, g.lo); }} />
          <GwFilterBar f={gf.f} set={gf.set} reset={gf.reset} on={gf.on} compact />
          <div className="cell-sub gwf-hint" style={{ marginTop: 6, whiteSpace: "normal" }}>
            Se aplică antenelor: care se văd pe hartă, câte contoare au, liniile spre contoare și antenele unui contor. {gf.on && !match ? "Se calculează…" : match ? `${nf.format(rows.length)} din ${nf.format(sum.total)} antene au contoare în filtru.` : ""}
          </div>
        </MapCard>,
        sideEl,
      )}

      {sel && basic && sideEl && (() => {
        const g = sum?.rows.find((r) => r.id === sel);
        if (!g) return null;
        return createPortal(
          <MapCard mode={selMode} setMode={openSel} tag="aside" icon={<IcoTower />} label={`Antena ${g.name}`} className="gw-panel gw-panel-sm" title={g.name} sub={STATE_LABEL[g.state]}>
            <div className="cell-sub"><span className={`gw-dot gw-${g.state}`} aria-hidden="true" /> {STATE_LABEL[g.state]}</div>
            <div className="gw-kv" style={{ marginTop: 6 }}>
              <span>Id</span><b className="mono">{g.id}</b>
              <span>Ultima activitate</span><b>{g.last > 0 ? `${when(g.last)} (${ago(g.last, now)})` : "fără activitate"}</b>
              <span>Mesaje primite la noi</span><b>{nf.format(g.n)}</b>
            </div>
            <div className="map-btns">
              <button type="button" className="btn btn-sm" onClick={() => focus(g.la, g.lo)} disabled={g.la === null}>Pe hartă</button>
              <button type="button" className="btn btn-sm" onClick={close}>Deselectează antena</button>
            </div>
          </MapCard>,
          sideEl,
        );
      })()}

      {sel && !basic && sideEl && createPortal(
        <MapCard mode={selMode} setMode={openSel} tag="aside" icon={<IcoTower />} label={`Antena ${det && detFor === sel ? det.gateway.name : ""}`.trim()} className="gw-panel"
          title={det && detFor === sel ? det.gateway.name : "Antenă"} sub={det && detFor === sel ? `${gf.on ? `${nf.format(det.devicesIn)} din ${nf.format(det.devicesTotal)} contoare în filtru` : `${nf.format(det.gateway.devices)} contoare auzite`} · ${STATE_LABEL[det.gateway.state]}` : "se încarcă…"}>
          {det && detFor === sel ? (
            <>
              <div className="cell-sub">
                <span className={`gw-dot gw-${det.gateway.state}`} aria-hidden="true" /> {STATE_LABEL[det.gateway.state]} · ultimul mesaj {when(det.gateway.last)} ({ago(det.gateway.last, now)})
              </div>
              <div className="gw-stats">
                <div><b>{nf.format(gf.on ? det.devicesIn : det.gateway.devices)}</b><span>{gf.on ? `contoare în filtru (din ${nf.format(det.devicesTotal)})` : "contoare auzite"}</span></div>
                <div><b>{nf.format(det.gateway.primary)}</b><span>pentru care e principală</span></div>
                <div><b>{nf.format(det.gateway.exclusive)}</b><span>auzite doar de ea</span></div>
                <div><b>{nf.format(det.gateway.n)}</b><span>mesaje</span></div>
                <div><b>{det.gateway.rssi ?? "—"}</b><span>RSSI mediu (dBm)</span></div>
                <div><b>{det.gateway.snr ?? "—"}</b><span>SNR mediu</span></div>
              </div>
              {det.gateway.la === null && <div className="cell-sub" style={{ margin: "6px 0" }}>Antena nu are poziție validă, deci distanțele nu se pot calcula.</div>}

              {devBlock("Cel mai apropiat contor", det.nearest, "#2a78d6")}
              {devBlock("Cel mai îndepărtat contor", det.farthest, "#7a3fc9")}
              {det.strongest && det.weakest && det.strongest.id !== det.nearest?.id && (
                <div className="cell-sub" style={{ margin: "6px 0" }}>
                  Cel mai bun semnal: {det.strongest.name} ({det.strongest.rssi} dBm) · cel mai slab: {det.weakest.name} ({det.weakest.rssi} dBm)
                </div>
              )}

              <div className="gw-sec">Ultimele cereri primite prin antenă</div>
              <div className="gw-recent">
                <table>
                  <thead><tr><th>Ora</th><th>Contor</th><th>RSSI</th><th>SNR</th><th>Tip</th></tr></thead>
                  <tbody>
                    {det.recent.map((r, k) => (
                      <tr key={k}>
                        <td className="mono">{when(r.t).slice(11)}<div className="cell-sub">{when(r.t).slice(0, 10)}</div></td>
                        <td><button type="button" className="link-btn" onClick={() => onOpen(r.m)}>{r.name}</button></td>
                        <td className="mono">{r.rssi ?? "—"}</td>
                        <td className="mono">{r.snr ?? "—"}</td>
                        <td>{r.ie ?? "—"}</td>
                      </tr>
                    ))}
                    {det.recent.length === 0 && <tr><td colSpan={5} className="cell-sub">Nicio cerere încă.</td></tr>}
                  </tbody>
                </table>
              </div>
              {gf.on && <div className="gwf-note">Filtru: <b>{gf.text}</b> — {nf.format(det.devicesIn)} din {nf.format(det.devicesTotal)} contoare auzite de antenă.{det.devicesIn === 0 ? " Niciun contor nu trece de filtru; resetează-l ca să vezi liniile." : ""}</div>}
              <div className="cell-sub">Liniile de pe hartă merg spre {nf.format(det.lines.la.length)}{det.linesTotal > det.lines.la.length ? ` din ${nf.format(det.linesTotal)}` : ""} contoare (verde = semnal bun, galben = mediu, roșu = slab).</div>
              <div className="map-btns"><button type="button" className="btn btn-sm" onClick={close}>Deselectează antena</button></div>
            </>
          ) : (
            <div className="cell-sub">Se încarcă…</div>
          )}
        </MapCard>,
        sideEl,
      )}

      {showMeterPanel && meter && dev && sideEl && createPortal(
        <MapCard mode={panelMode} setMode={openPanel} tag="aside" icon={<IcoTower />} label="Antene care aud contorul" className="gw-panel gw-panel-sm" title={gf.on ? `Antene care aud contorul (${devList.length} din ${dev.list.length}, în filtru)` : `Antene care aud contorul (${dev.list.length})`}>
          {legend && (
            <div className="gw-linegen" aria-label="Legenda antenelor și a liniilor">
              {devList.length > 0 && <span><i className="gw-ln gw-ln-main" />principală (semnalul cel mai bun)</span>}
              {devList.length > 1 && <span><i className="gw-ln gw-ln-alt" />alte antene care îl aud</span>}
              {(["on", "slow", "off"] as const).map((s) => (
                <span key={s}><span className={`gw-dot gw-${s}`} aria-hidden="true" />{s === "on" ? "activă (< 1 h)" : s === "slow" ? "lentă (< 24 h)" : "offline (> 24 h)"}</span>
              ))}
            </div>
          )}
          {dev.list.length === 0 ? (
            <div className="cell-sub">Nu avem încă mesaje primite prin integrare pentru acest contor, deci nu știm ce antene îl aud.</div>
          ) : devList.length === 0 ? (
            <div className="cell-sub">Nicio antenă din filtru ({gf.text}) nu aude acest contor; {nf.format(dev.list.length)} îl aud în afara filtrului. Resetează filtrul ca să le vezi.</div>
          ) : (
            <ul className="gw-list">
              {devList.map((g) => (
                <li key={g.id}>
                  <span aria-hidden="true">→ </span><button type="button" className="link-btn" onClick={() => pickGw(g.id)}>{g.name}</button>
                  {g.primary && <span className="gw-badge">principală</span>}
                  <div className="cell-sub">
                    <span className={`gw-dot gw-${g.state}`} aria-hidden="true" /> {km(g.km)} · {g.rssi !== null ? `${g.rssi} dBm` : "fără RSSI"}{g.snr !== null ? ` · SNR ${g.snr}` : ""} · {nf.format(g.n)} mesaje · ultimul {when(g.last)}
                    {g.la === null ? " · fără poziție" : ""}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </MapCard>,
        sideEl,
      )}
    </>
  );
}

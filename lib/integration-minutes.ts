/**
 * Diagnosticul pierderilor, partea PURĂ (testată în `npm run check`): ce s-a întâmplat MINUT CU MINUT la primirea mesajelor, ca să se vadă DE CE nu au ajuns mesaje, nu doar CÂTE.
 * Pentru fiecare minut și canal (MQTT / HTTP): câte mesaje au sosit, cea mai lungă pauză între două sosiri; și, la noi: cât a durat răspunsul (maxim), câte cereri au fost deodată, cât a fost
 * blocată bucla principală a procesului, cât era cutia de intrare, câte cereri au primit eroare. Din ele se deduc «incidentele» și o concluzie: tăcere a unui canal (problema e ÎNAINTEA noastră)
 * sau răspuns lent / eroare la noi (problema e la noi).
 */
export type MinuteRow = {
  /** începutul minutului (ms UTC) */
  m: number;
  mq: number; ht: number;
  /** cea mai lungă pauză (ms) între două sosiri consecutive pe canal, măsurată la sosire (după o tăcere lungă apare aici) */
  mqGap: number; htGap: number;
  /** cereri primite: număr, suma duratelor, maximul (ms), câte au durat peste SLOW_MS */
  accN: number; accSum: number; accMax: number; accSlow: number;
  /** cereri simultane (maxim), blocarea buclei (ms, maxim), cutia de intrare (maxim), erori (cereri cu răspuns 5xx / 503) */
  inf: number; loop: number; depth: number; err: number;
};
export const SLOW_MS = 250;
export const emptyMinute = (m: number): MinuteRow => ({ m, mq: 0, ht: 0, mqGap: 0, htGap: 0, accN: 0, accSum: 0, accMax: 0, accSlow: 0, inf: 0, loop: 0, depth: 0, err: 0 });

export type Kind = "mqtt-tace" | "http-tace" | "noi-lenti" | "erori";
export type Incident = {
  from: number; to: number; minutes: number; kinds: Kind[];
  mq: number; ht: number; maxMqGapMin: number; maxHtGapMin: number; accMax: number; loop: number; inf: number; depth: number; err: number;
  verdict: string;
};

const flagsOf = (r: MinuteRow): Kind[] => {
  const k: Kind[] = [];
  if (r.ht >= 30 && r.mq <= r.ht * 0.2) k.push("mqtt-tace");
  if (r.mq >= 30 && r.ht <= r.mq * 0.2) k.push("http-tace");
  if (r.accMax >= 1000 || r.loop >= 1000 || r.inf >= 200) k.push("noi-lenti");
  if (r.err > 0) k.push("erori");
  return k;
};

/** Incidentele: minute consecutive (pauză de cel mult 2 minute) cu cel puțin un semn de problemă. */
export function incidentsOf(rows: MinuteRow[]): Incident[] {
  const sorted = [...rows].sort((a, b) => a.m - b.m);
  const out: (Incident & { _k: Set<Kind> })[] = [];
  for (const r of sorted) {
    const f = flagsOf(r);
    if (!f.length) continue;
    const cur = out[out.length - 1];
    if (cur && r.m - cur.to <= 3 * 60_000) {
      cur.to = r.m; cur.minutes++;
      for (const k of f) cur._k.add(k);
      cur.mq += r.mq; cur.ht += r.ht; cur.maxMqGapMin = Math.max(cur.maxMqGapMin, r.mqGap / 60_000); cur.maxHtGapMin = Math.max(cur.maxHtGapMin, r.htGap / 60_000);
      cur.accMax = Math.max(cur.accMax, r.accMax); cur.loop = Math.max(cur.loop, r.loop); cur.inf = Math.max(cur.inf, r.inf); cur.depth = Math.max(cur.depth, r.depth); cur.err += r.err;
    } else {
      out.push({ from: r.m, to: r.m, minutes: 1, kinds: [], _k: new Set(f), mq: r.mq, ht: r.ht, maxMqGapMin: r.mqGap / 60_000, maxHtGapMin: r.htGap / 60_000, accMax: r.accMax, loop: r.loop, inf: r.inf, depth: r.depth, err: r.err, verdict: "" });
    }
  }
  return out.map(({ _k, ...i }) => {
    const kinds = [..._k];
    return { ...i, kinds, to: i.to + 60_000, maxMqGapMin: Math.round(i.maxMqGapMin * 10) / 10, maxHtGapMin: Math.round(i.maxHtGapMin * 10) / 10, verdict: verdictOf(kinds, i) };
  }).reverse();
}

function verdictOf(kinds: Kind[], i: { accMax: number; loop: number; inf: number; err: number; maxMqGapMin: number; maxHtGapMin: number }): string {
  const ours = kinds.includes("noi-lenti") || kinds.includes("erori");
  const silent = kinds.includes("mqtt-tace") ? "MQTT" : kinds.includes("http-tace") ? "HTTP" : null;
  const gap = silent === "MQTT" ? i.maxMqGapMin : i.maxHtGapMin;
  if (ours) return `Probabil LA NOI: răspunsul a durat până la ${Math.round(i.accMax)} ms, bucla procesului a fost blocată până la ${Math.round(i.loop)} ms, până la ${i.inf} cereri deodată${i.err ? `, ${i.err} cereri cu eroare` : ""}.${silent ? ` Canalul ${silent} a și tăcut.` : ""}`;
  if (silent) return `ÎNAINTEA NOASTRĂ: ${silent} nu a mai trimis aproape nimic către noi (pauză de până la ${gap} min) cât timp celălalt canal a sosit normal, iar răspunsurile noastre au fost rapide (maxim ${Math.round(i.accMax)} ms). Verifică ce trimite pe ${silent}: Node-RED / broker / rețea / coada lui.`;
  return "Fără o cauză clară în datele noastre.";
}

/** Acumulatorul în memorie (un minut = un rând). Pur: ceasul vine din parametri. */
export class MinuteAcc {
  rows = new Map<number, MinuteRow>();
  dirty = new Set<number>();
  last: { mq: number; ht: number } = { mq: 0, ht: 0 };
  private row(now: number): MinuteRow {
    const m = Math.floor(now / 60_000) * 60_000;
    let r = this.rows.get(m);
    if (!r) { r = emptyMinute(m); this.rows.set(m, r); }
    this.dirty.add(m);
    return r;
  }
  arrive(ch: "mq" | "ht", n: number, now: number): void {
    if (n <= 0) return;
    const r = this.row(now);
    r[ch] += n;
    const gap = this.last[ch] ? now - this.last[ch] : 0;
    const k = ch === "mq" ? "mqGap" : "htGap";
    if (gap > r[k]) r[k] = gap;
    this.last[ch] = now;
  }
  accept(ms: number, depth: number, now: number): void {
    const r = this.row(now);
    r.accN++; r.accSum += ms; if (ms > r.accMax) r.accMax = ms; if (ms > SLOW_MS) r.accSlow++;
    if (depth > r.depth) r.depth = depth;
  }
  inflight(n: number, now: number): void { const r = this.row(now); if (n > r.inf) r.inf = n; }
  loop(ms: number, now: number): void { if (ms < 50) return; const r = this.row(now); if (ms > r.loop) r.loop = ms; }
  error(now: number): void { this.row(now).err++; }
  /** minutele de scris (cele modificate); minutele foarte vechi se scot din memorie */
  take(now: number): MinuteRow[] {
    const out = [...this.dirty].map((m) => this.rows.get(m)).filter((x): x is MinuteRow => !!x);
    this.dirty.clear();
    for (const m of this.rows.keys()) if (m < now - 10 * 60_000) this.rows.delete(m);
    return out;
  }
}

import "server-only";
import type { Document } from "mongodb";
import { countersOf, lostOf, newStream, observe, summarize, type CStream, type PrevRun } from "../integration-counter";
import { col } from "../mongo";

/**
 * Verificarea continuității (vezi lib/integration-counter.ts): numerele de pe mesaje se înregistrează la PRIMIRE, după ce mesajele au fost salvate durabil și
 * înainte de răspunsul „primit”. Starea fluxurilor e în memorie și în colecția `integration_counters` (un document pe flux). Scrierea pe disc NU mai blochează cererea: se strâng
 * fluxurile modificate și se scriu împreună, cu starea CEA MAI NOUĂ, cel mult o dată la 500 ms (altfel fiecare cerere aștepta o scriere cu jurnal, în coadă, în spatele tuturor celorlalte,
 * și la zeci de mesaje pe secundă coada creștea). Numerele sunt doar pentru verificarea continuității, nu pentru mesaje: dacă scrierea eșuează, fluxurile rămân marcate și se reîncearcă.
 */
export const COUNTERS = process.env.INTEGRATION_COUNTERS_COLLECTION || "integration_counters";
const FLUSH_MS = 500;
const g = globalThis as unknown as { __counters?: { map: Map<string, CStream> | null; loading: Promise<Map<string, CStream>> | null; chain: Promise<unknown>; dirty: Set<string>; timer: ReturnType<typeof setTimeout> | null } };
const st = () => (g.__counters ??= { map: null, loading: null, chain: Promise.resolve(), dirty: new Set(), timer: null });

/** Scrie fluxurile modificate (starea de acum a fiecăruia) într-o singură operație; la eroare rămân marcate și se reiau. */
function flush(): void {
  const s = st();
  s.timer = null;
  if (!s.dirty.size || !s.map) return;
  const ids = [...s.dirty];
  s.dirty.clear();
  const map = s.map;
  s.chain = s.chain.then(async () => {
    try {
      const coll = await col<Document>(COUNTERS);
      const ops = ids.flatMap((id) => { const cur = map.get(id); if (!cur) return []; const { id: _id, ...rest } = cur; return [{ replaceOne: { filter: { _id: _id as never }, replacement: rest as never, upsert: true } }]; });
      if (ops.length) await coll.bulkWrite(ops as never, { ordered: false, writeConcern: { w: 1, j: true } });
    } catch (e) {
      console.error("[integration] scrierea numerelor de pe mesaje a eșuat (se reia):", (e as Error).message);
      for (const id of ids) s.dirty.add(id);
      s.timer ??= setTimeout(flush, 2000);
      s.timer.unref?.();
    }
  });
}
function scheduleFlush(): void {
  const s = st();
  if (s.timer) return;
  s.timer = setTimeout(flush, FLUSH_MS);
  s.timer.unref?.();
}

async function streams(): Promise<Map<string, CStream>> {
  const s = st();
  if (s.map) return s.map;
  s.loading ??= (async () => {
    const m = new Map<string, CStream>();
    for (const d of await (await col<Document>(COUNTERS)).find({}).toArray()) m.set(String(d._id), { ...(d as unknown as CStream), id: String(d._id) });
    s.map = m;
    return m;
  })().finally(() => { s.loading = null; });
  return s.loading;
}

/** Înregistrează numerele din mesajele tocmai salvate (în memorie; scrierea pe disc se face în lot, vezi flush). Aruncă doar dacă starea nu se poate încărca. */
export async function trackCounters(items: unknown[], now: number): Promise<void> {
  const found = items.flatMap(countersOf); // fiecare număr al mesajului (msg_counter, msg_mg_http_counter…) e un flux independent
  if (!found.length) return;
  const map = await streams();
  const touched = new Set<string>();
  for (const f of found) { // fără await aici: tot lotul se înregistrează într-o singură bucată, în ordinea sosirii
    const cur = map.get(f.stream);
    if (!cur) map.set(f.stream, newStream(f.stream, f.field, f.value, now));
    else if (observe(cur, f.value, now) === "restart") {
      // expeditorul și-a șters contorul și o ia de la capăt: seria veche rămâne ca rezumat, seria nouă începe de la acest număr
      const fresh = newStream(f.stream, f.field, f.value, now);
      fresh.prev = [...(cur.prev ?? []), summarize(cur)].slice(-5);
      map.set(f.stream, fresh);
    }
    touched.add(f.stream);
  }
  const s = st();
  for (const id of touched) s.dirty.add(id);
  scheduleFlush();
}

export type CounterRow = {
  id: string; field: string; first: number; last: number; expected: number; received: number; lost: number; dup: number; late: number;
  gaps: { from: number; to: number; size: number; at: number }[]; hiddenGaps: number; firstAt: number; lastAt: number;
  /** seriile anterioare (repornite automat când numărul a scăzut) */
  prev: PrevRun[];
};

export async function counterReport(): Promise<{ streams: CounterRow[] }> {
  const map = await streams();
  const rows = [...map.values()].map((s): CounterRow => {
    const gaps = s.missing.slice(-100).reverse().map(([from, to, at]) => ({ from, to, size: to - from + 1, at }));
    return {
      id: s.id, field: s.field, first: s.first, last: s.max, expected: s.max - s.first + 1, received: s.received, lost: lostOf(s), dup: s.dup, late: s.late,
      gaps, hiddenGaps: Math.max(0, s.missing.length - gaps.length) + (s.dropped ? 1 : 0), firstAt: s.firstAt, lastAt: s.lastAt, prev: s.prev ?? [],
    };
  });
  rows.sort((a, b) => b.lastAt - a.lastAt);
  return { streams: rows };
}

/** „Test nou”: șterge un flux (sau toate). */
export async function resetCounters(id: string | "all"): Promise<void> {
  const s = st();
  if (id === "all") s.dirty.clear(); else s.dirty.delete(id);
  const write = s.chain.then(async () => {
    const coll = await col<Document>(COUNTERS);
    if (id === "all") await coll.deleteMany({});
    else await coll.deleteOne({ _id: id as never });
  });
  s.chain = write.catch(() => undefined);
  await write;
  s.map = null;
}

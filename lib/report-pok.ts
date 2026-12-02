import type { Db } from "mongodb";
import { pokQuery, pokKey, pokRowOf, type PokConfig, type PokRow } from "./oracle-pok";
import { BILLED_BIT, latestReadings, meterFilter, radioOf, type Names, type ReportMeterDoc, type ReportParams } from "./report-readings";

/**
 * Citirile raportului sub forma de interogări Oracle (lib/oracle-pok.ts): același conținut ca raportul CSV (ultima citire a fiecărui contor până la momentul ales), dar cu rândul complet
 * de facturare al contorului. Generator pe loturi (nu ține totul în memorie). Un contor fără citire până atunci sau fără serie de radiomodul nu apare; unul cu date esențiale lipsă apare
 * cu `problems` și fără interogare (nu se trimite).
 */
export type PokItem = { id: string; name: string; radio: string; reading: number; readAt: number; query: string | null; key: string | null; problems: string[]; row: PokRow | null };
export type PokBatch = { items: PokItem[]; scanned: number; /** ultimul contor parcurs: de aici continuă pagina următoare */ lastId: string | null };
void BILLED_BIT;

export async function* pokBatches(db: Db, p: ReportParams, names: Names, cfg: PokConfig, o: { batch?: number; limit?: number; /** doar contoarele cu _id mai mare decât acesta */ after?: string } = {}): AsyncGenerator<PokBatch> {
  const size = o.batch ?? 500;
  const cur = db.collection(names.meters).find(o.after ? { $and: [meterFilter(p.onlyBilled), { _id: { $gt: o.after } as never }] } : meterFilter(p.onlyBilled), { projection: { "s.n": 1, "s.v": 1, "s.t": 1, bill: 1 } }).sort({ _id: 1 }).batchSize(1000);
  let docs: ReportMeterDoc[] = [];
  let scanned = 0;
  const run = async (): Promise<PokBatch> => {
    const last = await latestReadings(db, names, docs, p.at);
    const items: PokItem[] = [];
    for (const d of docs) {
      const radio = radioOf(d);
      const l = last.get(d._id);
      if (!radio || !l) continue;
      const name = String(d.s?.n ?? "");
      const { row, problems } = pokRowOf({ name, bill: (d.bill as Record<string, unknown> | null) ?? null, reading: l[1], readAt: l[0] }, cfg);
      items.push({ id: d._id, name, radio, reading: l[1], readAt: l[0], query: row ? pokQuery(row) : null, key: row ? pokKey(row) : null, problems, row });
    }
    return { items, scanned, lastId: docs.length ? String(docs[docs.length - 1]._id) : null };
  };
  for await (const d of cur) {
    docs.push(d as unknown as ReportMeterDoc);
    scanned++;
    if (docs.length >= size) { const b = await run(); docs = []; yield b; }
    if (o.limit && scanned >= o.limit) break;
  }
  if (docs.length) yield await run();
}

import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ObjectId } from "mongodb";
import { getDb } from "../mongo";
import { pokConfig, verifyItem, type VerifyItem } from "../oracle-pok";
import { pokBatches } from "../report-pok";
import { REPORTS_COLLECTION, collectionNames } from "../report-job";
import { SETTINGS } from "./oracle";

/**
 * Datele unui raport, pregătite exact ca pentru Oracle, de CITIT cu GET de un sistem extern (ex. un flux Node-RED care le verifică): `GET /api/export/report`, cu un token separat.
 * Tokenul se generează din «Rapoarte» (de cine are dreptul de trimitere), se arată O SINGURĂ DATĂ, iar în baza de date stă doar amprenta lui; se poate regenera sau revoca oricând.
 * Implicit se dau TOATE datele într-un singur răspuns, scris în flux (pachet cu pachet, ca să nu se țină tot raportul în memorie); cu `limit` se pot cere și pe pagini. Doar citire: nu scrie în
 * Oracle și nu marchează nimic ca trimis.
 */
const ID = "report_export_token" as never;
const sha = (s: string) => createHash("sha256").update(s).digest();

export type TokenInfo = { exists: boolean; createdAt: number | null; by: string | null; ending: string | null };
export async function tokenInfo(): Promise<TokenInfo> {
  const d = await (await getDb()).collection(SETTINGS).findOne({ _id: ID });
  return d ? { exists: true, createdAt: d.createdAt instanceof Date ? d.createdAt.getTime() : null, by: String(d.by ?? ""), ending: String(d.ending ?? "") } : { exists: false, createdAt: null, by: null, ending: null };
}
/** Generează un token nou (cel vechi încetează să meargă). Întoarce tokenul: doar acum se poate vedea. */
export async function createToken(by: string): Promise<string> {
  const token = "mgx_" + randomBytes(32).toString("base64url");
  await (await getDb()).collection(SETTINGS).updateOne({ _id: ID }, { $set: { hash: sha(token).toString("hex"), ending: token.slice(-4), by, createdAt: new Date() } }, { upsert: true });
  return token;
}
export async function revokeToken(): Promise<void> {
  await (await getDb()).collection(SETTINGS).deleteOne({ _id: ID });
}
export async function checkToken(header: string | null): Promise<"ok" | "none" | "bad"> {
  const d = await (await getDb()).collection(SETTINGS).findOne({ _id: ID });
  if (!d || typeof d.hash !== "string") return "none";
  const given = /^Bearer\s+(\S+)$/i.exec((header ?? "").trim())?.[1];
  if (!given) return "bad";
  return timingSafeEqual(sha(given), Buffer.from(d.hash, "hex")) ? "ok" : "bad";
}

/** Raportul cerut (`id` gol = cel mai nou gata); null = nu există sau nu e terminat. */
async function reportOf(id: string): Promise<{ id: string; at: number; onlyBilled: boolean } | null> {
  const coll = (await getDb()).collection(REPORTS_COLLECTION);
  const d = id ? (/^[0-9a-f]{24}$/i.test(id) ? await coll.findOne({ _id: new ObjectId(id), status: "done" }) : null) : await coll.find({ status: "done" }).sort({ _id: -1 }).limit(1).next();
  return d ? { id: String(d._id), at: Number(d.at) || Number(d.to) || 0, onlyBilled: d.onlyBilled !== false } : null;
}
const headOf = (r: { id: string; at: number; onlyBilled: boolean }) => ({ id: r.id, citire_la: new Date(r.at).toISOString(), doar_facturare: r.onlyBilled });

/**
 * TOATE datele raportului într-un singur JSON `{ raport, items: [ … ], count, next: null }`, scris în flux. Dacă citirea eșuează la mijloc, fluxul se întrerupe (JSON incomplet ⇒ clientul
 * vede eroarea și cere din nou, nu primește pe jumătate fără să știe).
 */
export async function exportAll(id: string): Promise<{ id: string; body: ReadableStream<Uint8Array> } | null> {
  const r = await reportOf(id);
  if (!r) return null;
  const db = await getDb(), enc = new TextEncoder();
  async function* text(): AsyncGenerator<string> {
    yield `{"raport":${JSON.stringify(headOf(r!))},"items":[`;
    let count = 0;
    for await (const b of pokBatches(db, { at: r!.at, onlyBilled: r!.onlyBilled }, collectionNames(), pokConfig(), { batch: 500 })) {
      if (!b.items.length) continue;
      yield (count ? "," : "") + b.items.map((it) => JSON.stringify(verifyItem(r!.id, it, it.row))).join(",");
      count += b.items.length;
    }
    yield `],"count":${count},"next":null}`;
  }
  const it = text();
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) { try { const n = await it.next(); if (n.done) ctl.close(); else ctl.enqueue(enc.encode(n.value)); } catch (e) { console.error("[export/report] flux întrerupt:", (e as Error).message); ctl.error(e); } },
    async cancel() { await it.return(undefined); },
  });
  return { id: r.id, body };
}

export type ExportPage = { raport: { id: string; citire_la: string; doar_facturare: boolean }; count: number; next: string | null; items: VerifyItem[] };
/** O pagină din raport (când se cere cu `limit`): `id` gol = cel mai nou raport gata; `after` = unde a rămas pagina dinainte; `limit` = câte contoare se parcurg (1–2000). */
export async function exportPage(o: { id: string; after: string; limit: number }): Promise<ExportPage | null> {
  const r = await reportOf(o.id);
  if (!r) return null;
  const db = await getDb(), { id, at, onlyBilled } = r;
  const limit = Math.max(1, Math.min(2000, Math.floor(o.limit) || 500));
  let items: VerifyItem[] = [], lastId: string | null = null, scanned = 0;
  for await (const b of pokBatches(db, { at, onlyBilled }, collectionNames(), pokConfig(), { batch: limit, limit, after: o.after })) {
    items = b.items.map((it) => verifyItem(id, it, it.row));
    lastId = b.lastId;
    scanned = b.scanned;
    break;
  }
  const next = lastId && scanned >= limit ? `/api/export/report?id=${id}&after=${encodeURIComponent(lastId)}&limit=${limit}` : null;
  return { raport: headOf(r), count: items.length, next, items };
}

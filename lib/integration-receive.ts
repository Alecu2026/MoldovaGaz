import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { MAX_BODY_BYTES } from "@/lib/integration";
import { BusyError, accept, countError, previewItems, startIntegrationWorker } from "@/lib/services/integration";
import { channelOf, type Channel } from "@/lib/services/uplinks";

/**
 * Primirea mesajelor de integrare (folosită de TOATE rutele de primire):
 *   POST /api/integration         — canalul se deduce din format (integrarea HTTP a ChirpStack are `objectJSON` și devEUI în base64, JSON-ul din Node-RED are devEUI hex);
 *                                   se poate impune cu antetul `X-Integration-Channel: mqtt|http` sau cu `?channel=mqtt|http`;
 *   POST /api/integration/mqtt    — canalul MQTT (JSON-ul ChirpStack trimis de Node-RED): canalul e impus de rută;
 *   POST /api/integration/http    — canalul HTTP (integrarea HTTP a ChirpStack, direct aici): canalul e impus de rută.
 * Același token (`INTEGRATION_TOKEN`), același format de răspuns; rutele separate fac canalele distincte în «Comparație canale» (pagina Integrare API).
 *
 * GARANȚIE: 200 = datele sunt salvate DURABIL. Dacă nu s-au putut salva (503 / eroare / fără răspuns), expeditorul REÎNCEARCĂ: aplicarea e idempotentă.
 * Mesajele orice format se salvează: în forma documentului unui contor ({ id?, tb: { name, … }, bill?, attrs?, tel: { <cheie>: { t, v } } }) se aplică pe contoare în câteva secunde;
 * orice altceva (alt format, contor necunoscut, text care nu e JSON) se PĂSTREAZĂ pentru procesare ulterioară (colecția `integration_raw`, cu motivul) și NU dă eroare.
 * Un uplink primit a doua oară (pe celălalt canal sau reîncercat) se salvează în evidența canalelor, dar nu se prelucrează încă o dată (`duplicates` în răspuns).
 * Autentificare: `Authorization: Bearer <INTEGRATION_TOKEN>` (sau antetul `X-Integration-Token`). Corpul poate fi comprimat (`Content-Encoding: gzip`), maximum 8 MB.
 * Răspunsuri: 200 {received, accepted = received, kept: 0, later?, duplicates?} (tot ce s-a salvat e «acceptat»; `later` = păstrate pentru procesare ulterioară) · 401 token lipsă / greșit (cu motivul) · 413 mai mare de 8 MB · 503 ocupat / dezactivat (cu Retry-After).
 * Nu există blocare pe adresă: un token corect trece oricând.
 */
const digest = (s: string) => createHash("sha256").update(s).digest();
const json = (body: unknown, status = 200, headers?: Record<string, string>) => Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

/** Verifică tokenul. Dacă nu e corect, spune CE e greșit (fără să dezvăluie tokenul), ca expeditorul să-și poată repara cererea. */
function check(req: Request, token: string): { ok: true } | { ok: false; why: string } {
  const h = req.headers.get("authorization");
  const x = req.headers.get("x-integration-token");
  if (!h && !x) return { ok: false, why: "lipsește antetul Authorization (se așteaptă: Authorization: Bearer <token>)" };
  const given = (h ? (/^Bearer\s+/i.test(h) ? h.replace(/^Bearer\s+/i, "") : "") : x ?? "").trim().replace(/^"(.*)"$/, "$1");
  if (!given) return { ok: false, why: 'antetul Authorization nu are forma "Bearer <token>"' };
  if (given.length !== token.length) return { ok: false, why: `tokenul are ${given.length} caractere, iar cel așteptat ${token.length}: verifică dacă a fost copiat întreg, fără spații sau ghilimele` };
  return timingSafeEqual(digest(given), digest(token)) ? { ok: true } : { ok: false, why: "tokenul nu e cel corect" };
}

/** Citește corpul cu limită de dimensiune (și după decomprimare, ca să nu fie „bombă” gzip). */
async function readBody(req: Request): Promise<string | "too-large"> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return "too-large";
  if (!req.body) return "";
  const gz = (req.headers.get("content-encoding") ?? "").toLowerCase().includes("gzip");
  const stream = gz ? req.body.pipeThrough(new DecompressionStream("gzip")) : req.body;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return "too-large";
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Pașii comuni: token, corp (cu gzip, cel mult 8 MB), lista de obiecte. Întoarce fie lista, fie răspunsul de eroare / gol. */
async function readItems(req: Request): Promise<{ items: unknown[] } | { res: Response }> {
  const token = (process.env.INTEGRATION_TOKEN ?? "").trim();
  if (token.length < 24) return { res: json({ error: "Integrarea nu e activată (INTEGRATION_TOKEN lipsește sau e prea scurt: minimum 24 de caractere)." }, 503) };
  const auth = check(req, token);
  if (!auth.ok) return { res: json({ error: "Token invalid.", reason: auth.why }, 401) };

  let text: string | "too-large";
  try {
    text = await readBody(req);
  } catch {
    text = ""; // gzip stricat: nu e o eroare a expeditorului pe care s-o refuzăm; păstrăm ce avem (nimic) și răspundem normal
  }
  if (text === "too-large") return { res: json({ error: "Cererea e prea mare (maximum 8 MB).", maxBytes: MAX_BODY_BYTES }, 413) };

  // orice conținut: JSON (obiect sau listă) sau text oarecare, care se păstrează ca atare
  let items: unknown[];
  try {
    const data: unknown = JSON.parse(text);
    items = Array.isArray(data) ? data : [data];
  } catch {
    items = text.trim() === "" ? [] : [{ __raw: text }];
  }
  if (items.length === 0) return { res: json({ received: 0, accepted: 0, kept: 0 }) };
  return { items };
}

export async function receive(req: Request, forced: Channel | null = null): Promise<Response> {
  const r = await readItems(req);
  if ("res" in r) return r.res;
  startIntegrationWorker(); // sigur de apelat din nou: pornește procesul doar o dată
  const items = r.items;
  try {
    const ch = forced ?? channelOf(req.headers.get("x-integration-channel")?.trim().toLowerCase()) ?? channelOf(new URL(req.url).searchParams.get("channel")?.trim().toLowerCase());
    return json(await accept(items, ch));
  } catch (e) {
    countError();
    if (e instanceof BusyError) return json({ error: "Server ocupat: reîncearcă.", retryAfter: e.retryAfter }, 503, { "Retry-After": String(e.retryAfter) });
    console.error("[integration] salvarea a eșuat:", (e as Error).message);
    return json({ error: "Nu am putut salva datele: reîncearcă." }, 503, { "Retry-After": "2" });
  }
}

/** «Probă» (POST /api/integration/test): aceeași autentificare și același corp, dar nu se salvează nimic; răspunsul spune pe fiecare obiect ce s-ar întâmpla. */
export async function testReceive(req: Request): Promise<Response> {
  const r = await readItems(req);
  if ("res" in r) return r.res;
  try {
    return json(await previewItems(r.items));
  } catch (e) {
    console.error("[integration/test] eșuat:", (e as Error).message);
    return json({ error: "Nu am putut verifica lista." }, 500);
  }
}

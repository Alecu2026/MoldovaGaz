/**
 * Întreținerea contoarelor, din oră în oră, DOAR din datele noastre + facturarea (getmgdb) și lorawandb. SCADA nu mai este întrebată.
 *   npm run sync:meters           → actualizează facturarea, starea «inactiv», adaugă contoarele noi, istoricul de citiri și analiza nopților
 *   npm run sync:meters -- --dry  → doar calculează și afișează statistici (nu scrie nimic)
 * Rulează periodic din pm2 (`<nume>-sync`, vezi ecosystem.config.js). Dacă facturarea nu răspunde, restul se face oricum.
 * Mediu: DATABASE_URL (+ opțional MG_DB_URL, LORAWAN_DB_URL, METERS_COLLECTION).
 * Nu șterge contoare: un contor rămâne în aplicație chiar dacă nu mai transmite.
 */
import { connectMongo } from "../lib/mongo-core";
import { fetchBilling, fetchLorawan, type Bill } from "../lib/meter-sync";
import { billingUsable, newMeters, rebuildLocal, type UnknownDevice } from "../lib/meter-local";
import { writeSources } from "../lib/source-sync";
import { appendReadings } from "../lib/meter-readings";
import type { MeterDocIng } from "../lib/integration";
import { maybeAnalyze } from "../lib/night-job";
import { applyInstallerLocations } from "../lib/installer-location";

const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);

async function main() {
  try { process.loadEnvFile(".env.local"); } catch { /* fără fișier: variabilele vin din mediu */ }
  const dry = process.argv.includes("--dry");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL lipsește.");
  const t0 = Date.now();

  const optional = async <T>(what: string, f: () => Promise<T>): Promise<T | null> => {
    try { return await f(); } catch (e) { log(`ATENȚIE: ${what} nu răspunde — ${(e as Error).message}`); return null; }
  };
  const billing: Bill[] | null = await optional("facturarea (getmgdb)", fetchBilling);
  if (billing) log(`facturare: ${billing.length} rânduri`);
  const lorawan = await optional("lorawandb", fetchLorawan);

  const client = await connectMongo(url);
  try {
    const db = client.db();
    if (!dry && billing && lorawan) {
      const errors = await writeSources(db, lorawan, billing, log);
      if (errors.length) log(`ATENȚIE: sursele brute nu s-au scris complet — ${errors.join(" | ")}`);
    }

    const coll = db.collection<MeterDocIng>(process.env.METERS_COLLECTION || "meters");
    await Promise.all([coll.createIndex({ updatedAt: -1 }), coll.createIndex({ "s.t": -1 })]);
    const docs = await coll.find({}).toArray();
    const now = new Date();

    const usable = billing !== null && billingUsable(docs, billing);
    if (billing && !usable) log("ATENȚIE: facturarea pare incompletă (acoperă sub 80% din contoarele facturate) — rămâne cea de acum");

    const changed = rebuildLocal(docs, usable ? billing : null, now);

    // contoarele noi: din mesajele păstrate ca «contor necunoscut»; integrarea le reia singură în cel mult un minut după ce contorul există
    let added: MeterDocIng[] = [];
    if (usable) {
      const unknown = await db.collection(process.env.INTEGRATION_RAW_COLLECTION || "integration_raw").aggregate<{ _id: string; name: string | null; profile: string | null }>([
        { $match: { "raw.devEUI": { $type: "string" }, "raw.deviceName": { $type: "string" } } },
        { $group: { _id: "$raw.devEUI", name: { $last: "$raw.deviceName" }, profile: { $last: "$raw.deviceProfileName" } } },
      ], { allowDiskUse: true }).toArray();
      const found: UnknownDevice[] = unknown.map((u) => ({ eui: String(u._id), name: String(u.name ?? ""), profile: String(u.profile ?? "") }));
      added = newMeters(found, docs, billing!, now);
    }

    if (dry) {
      log(`DRY: ${docs.length} contoare, ${changed.length} de actualizat, ${added.length} noi — nimic scris (${Math.round((Date.now() - t0) / 1000)} s)`);
      return;
    }
    const previous = new Map(docs.map((d) => [d._id, d.h]));
    let written = 0;
    for (let i = 0; i < changed.length; i += 1000) {
      // filtrul pe `h`: dacă între timp a venit un mesaj și integrarea a rescris contorul, nu îl călcăm; se reia la rularea următoare
      written += (await coll.bulkWrite(changed.slice(i, i + 1000).map((d) => ({ replaceOne: { filter: { _id: d._id, h: previous.get(d._id) }, replacement: d } })), { ordered: false })).modifiedCount;
    }
    for (let i = 0; i < added.length; i += 1000) {
      await coll.bulkWrite(added.slice(i, i + 1000).map((d) => ({ updateOne: { filter: { _id: d._id }, update: { $setOnInsert: d }, upsert: true } })), { ordered: false });
    }
    log(`gata: ${written} contoare actualizate, ${added.length} noi, total ${await coll.estimatedDocumentCount()} (${Math.round((Date.now() - t0) / 1000)} s)`);

    // locațiile introduse de instalatori (aplicație sau SCADA) care n-au ajuns încă pe contor (ex. o scriere concurentă a integrării)
    try {
      const loc = await applyInstallerLocations(db);
      if (loc) log(`locații de la instalatori puse pe contoare: ${loc}`);
    } catch (e) {
      log(`ATENȚIE: locațiile instalatorilor — ${(e as Error).message}`);
    }

    // istoricul propriu de citiri (pentru „Consum nemăsurat”) și analiza nopților (o dată pe zi); o eroare aici NU strică restul
    try {
      await appendReadings(db, docs, log);
      await maybeAnalyze(db, log);
    } catch (e) {
      log(`ATENȚIE: istoricul / analiza nopților — ${(e as Error).message}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(`[${new Date().toISOString()}] EROARE: ${(e as Error).message}`);
  process.exit(1);
});

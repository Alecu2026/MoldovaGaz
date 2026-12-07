import { apiGuard } from "@/lib/guard";
import { actorOf } from "@/lib/audit-actor";
import { cleanImport } from "@/lib/installer";
import { logAudit, logAuditMany } from "@/lib/services/audit";
import { importFromScada } from "@/lib/services/installer";

/**
 * Preluarea, o singură dată, a datelor de montaj introduse de instalatori în SCADA (litri, seria contorului, calibrarea): doar administratorii.
 *   POST /api/installer/import  { items: [{ id, name?, litres?, initial?, initialAt?, calibrateAt?, contorNr?, by, at }] }
 * Se aplică la următorul mesaj al fiecărui contor, ca o cerere făcută de instalator la noi. Fiecare contor intră în jurnalul de audit.
 */
export async function POST(req: Request) {
  const guard = await apiGuard("admin");
  if ("res" in guard) return guard.res;
  const body = await req.json().catch(() => null);
  const c = cleanImport(body, Date.now());
  if ("error" in c) return Response.json({ error: c.error }, { status: 400 });
  try {
    const r = await importFromScada(c.items);
    const actor = actorOf(guard.user);
    const t = (ms: number) => new Date(ms).toISOString();
    await logAuditMany(actor, r.applied.map((it) => ({
      action: "installer.import_scada", objectId: it.id, objectName: it.name ?? it.id,
      extra: [
        { label: "Introdus în SCADA de", value: `${it.by}, ${t(it.at)}` },
        ...(it.contorNr !== undefined ? [{ label: "ContorNr", value: it.contorNr }] : []),
        ...(it.litres !== undefined ? [{ label: "Instalation_Litres", value: String(it.litres) }] : []),
        ...(it.initial !== undefined ? [{ label: "Calibrat în SCADA (ModuleInitialValue)", value: `${it.initial}, ${t(it.initialAt!)}` }] : []),
        ...(it.calibrateAt !== undefined ? [{ label: "Calibrare cerută în SCADA", value: t(it.calibrateAt) }] : []),
      ],
    })));
    await logAudit(actor, { action: "installer.import_scada", req, objectName: "preluare din SCADA", summary: `${r.applied.length} preluate, ${r.skipped.length} sărite` });
    return Response.json({ applied: r.applied.length, skipped: r.skipped }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    console.error("[installer/import] eșuat:", e);
    return Response.json({ error: "Nu am putut prelua." }, { status: 500 });
  }
}

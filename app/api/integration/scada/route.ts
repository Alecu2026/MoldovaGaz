import { apiGuard } from "@/lib/guard";
import { actorOf } from "@/lib/audit-actor";
import { logAudit } from "@/lib/services/audit";
import { PULL_EVERY, getPullState, runPull, setPullAuto } from "@/lib/services/scada-pull";

/**
 * «Preluare din SCADA» (doar administratorii): contoarele noi și ce introduc instalatorii în SCADA (doar citire din SCADA; volumul nu se ia de acolo).
 *   GET  /api/integration/scada                                   → starea: pornită automat?, intervalul, ultima preluare
 *   POST /api/integration/scada { "action": "run", "from"?: ms }  → preia acum (`from`: reia de la acest moment o perioadă deja citită, cel mai devreme 07.12.2026 15:30)
 *   POST /api/integration/scada { "action": "auto", "on": true|false, "everyMin": 15|30|60|120|360 } → pornește / oprește preluarea automată
 */
const headers = { "Cache-Control": "private, no-store" };

export async function GET() {
  const guard = await apiGuard("admin");
  if ("res" in guard) return guard.res;
  try {
    return Response.json(await getPullState(), { headers });
  } catch (e) {
    console.error("[integration/scada] starea:", e);
    return Response.json({ error: "Nu am putut citi starea." }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const guard = await apiGuard("admin");
  if ("res" in guard) return guard.res;
  const body = (await req.json().catch(() => null)) as { action?: string; on?: unknown; everyMin?: unknown; from?: unknown } | null;
  const actor = actorOf(guard.user);
  try {
    if (body?.action === "run") {
      const from = typeof body.from === "number" && Number.isFinite(body.from) ? body.from : undefined;
      const run = await runPull("manual", actor, from);
      return Response.json({ run, state: await getPullState() }, { headers });
    }
    if (body?.action === "auto" && typeof body.on === "boolean") {
      const every = Number(body.everyMin);
      if (body.everyMin !== undefined && !(PULL_EVERY as readonly number[]).includes(every)) return Response.json({ error: "Interval invalid." }, { status: 400 });
      const before = await getPullState();
      const state = await setPullAuto(body.on, body.everyMin === undefined ? before.everyMin : every, actor.name);
      await logAudit(actor, {
        action: "scada.pull_auto", req, objectName: "preluare automată din SCADA",
        oldValue: before.auto ? `pornită, la ${before.everyMin} min` : "oprită", newValue: state.auto ? `pornită, la ${state.everyMin} min` : "oprită",
      });
      return Response.json({ state }, { headers });
    }
    return Response.json({ error: "Cerere invalidă." }, { status: 400 });
  } catch (e) {
    if ((e as { busy?: boolean }).busy) return Response.json({ error: "O preluare e deja în curs." }, { status: 409 });
    console.error("[integration/scada] eșuat:", e);
    return Response.json({ error: "Nu am putut prelua." }, { status: 500 });
  }
}

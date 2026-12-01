import { apiGuard } from "@/lib/guard";
import { actorOf } from "@/lib/audit-actor";
import { logAudit } from "@/lib/services/audit";
import { lastSend, oracleInfo, oraclePreview, startOracleSend, stopOracleSend } from "@/lib/services/oracle";

/**
 * Trimiterea citirilor unui raport către Oracle (facturare), prin serviciul `postmgdb` (vezi lib/services/oracle.ts). E o SCRIERE în baza de facturare: cere dreptul «Trimite către Oracle»
 * (acțiunea «run» la Rapoarte), iar trimiterea reală mai cere `ORACLE_POST_WRITE=1` pe server.
 *   GET  /api/reports/<id>/oracle                → { info, last }  starea configurării și ultima simulare / trimitere a raportului (cine vede Rapoartele)
 *   GET  /api/reports/<id>/oracle?preview=1      → + previzualizarea: interogări de probă (cu date personale: doar cu dreptul de trimitere)
 *   POST /api/reports/<id>/oracle { action: "simulate" | "send" | "stop" }
 */
const H = { "Cache-Control": "private, no-store" };

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const wantPreview = new URL(req.url).searchParams.get("preview") === "1";
  const guard = await apiGuard("reports", wantPreview ? "run" : "view");
  if ("res" in guard) return guard.res;
  const { id } = await ctx.params;
  try {
    const [last, preview] = await Promise.all([lastSend(id), wantPreview ? oraclePreview(id) : Promise.resolve(undefined)]);
    if (wantPreview && !preview) return Response.json({ error: "Raportul nu există sau nu e terminat." }, { status: 404 });
    return Response.json({ info: oracleInfo(), last, ...(preview ? { preview } : {}) }, { headers: H });
  } catch (e) {
    console.error("[reports/oracle] citire eșuată:", e);
    return Response.json({ error: "Nu am putut citi starea." }, { status: 500 });
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await apiGuard("reports", "run");
  if ("res" in guard) return guard.res;
  const { id } = await ctx.params;
  const b = (await req.json().catch(() => null)) as { action?: unknown } | null;
  const action = b?.action;
  if (action !== "simulate" && action !== "send" && action !== "stop") return Response.json({ error: 'Trimite { "action": "simulate" | "send" | "stop" }.' }, { status: 400 });
  try {
    if (action === "stop") {
      const ok = stopOracleSend();
      await logAudit(actorOf(guard.user), { action: "report.oracle_stop", req, objectId: id, ok });
      return Response.json({ ok }, { headers: H });
    }
    const sendId = await startOracleSend(id, guard.user.email, action);
    const what = { req, objectId: id, objectName: `${oracleInfo().url} · trimitere ${sendId}` };
    if (action === "send") await logAudit(actorOf(guard.user), { action: "report.oracle_send", ...what });
    else await logAudit(actorOf(guard.user), { action: "report.oracle_simulate", ...what });
    return Response.json({ id: sendId }, { headers: H });
  } catch (e) {
    return Response.json({ error: (e as Error).message || "Nu am putut porni trimiterea." }, { status: 400 });
  }
}

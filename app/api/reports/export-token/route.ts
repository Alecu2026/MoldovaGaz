import { apiGuard } from "@/lib/guard";
import { actorOf } from "@/lib/audit-actor";
import { logAudit } from "@/lib/services/audit";
import { createToken, revokeToken, tokenInfo } from "@/lib/services/report-export";

/** Tokenul pentru `GET /api/export/report` (doar cu dreptul de trimitere de la Rapoarte): GET starea, POST { action: "create" | "revoke" }. Tokenul nou se întoarce o singură dată. */
const H = { "Cache-Control": "private, no-store" };

export async function GET() {
  const guard = await apiGuard("reports", "run");
  if ("res" in guard) return guard.res;
  try {
    return Response.json(await tokenInfo(), { headers: H });
  } catch (e) {
    console.error("[reports/export-token] citire eșuată:", e);
    return Response.json({ error: "Nu am putut citi starea." }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const guard = await apiGuard("reports", "run");
  if ("res" in guard) return guard.res;
  const b = (await req.json().catch(() => null)) as { action?: unknown } | null;
  try {
    if (b?.action === "create") {
      const token = await createToken(guard.user.email);
      await logAudit(actorOf(guard.user), { action: "report.token_create", req });
      return Response.json({ token, info: await tokenInfo() }, { headers: H });
    }
    if (b?.action === "revoke") {
      await revokeToken();
      await logAudit(actorOf(guard.user), { action: "report.token_revoke", req });
      return Response.json({ info: await tokenInfo() }, { headers: H });
    }
    return Response.json({ error: "Cerere invalidă." }, { status: 400 });
  } catch (e) {
    console.error("[reports/export-token] acțiune eșuată:", e);
    return Response.json({ error: "Nu am putut face asta." }, { status: 500 });
  }
}

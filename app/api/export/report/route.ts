import { logAudit } from "@/lib/services/audit";
import { checkToken, exportAll, exportPage } from "@/lib/services/report-export";

/**
 * Datele unui raport, ca pentru Oracle, pentru un sistem extern (Node-RED). Doar citire, fără sesiune: se cere `Authorization: Bearer <token>` (tokenul din «Rapoarte»).
 *   GET /api/export/report                         → TOATE datele celui mai nou raport gata, într-un singur răspuns (scris în flux)
 *   GET /api/export/report?id=<raport>             → toate datele raportului cerut
 *   GET /api/export/report?limit=500               → opțional pe pagini (1–2000 contoare): cât timp `next` nu e null, se cere adresa din `next`
 *   răspuns: { raport: { id, citire_la, doar_facturare }, items: [ … ], count, next }
 */
const H = { "Cache-Control": "private, no-store" };

export async function GET(req: Request) {
  try {
    const t = await checkToken(req.headers.get("authorization"));
    if (t === "none") return Response.json({ error: "Accesul nu e activat: generează un token în pagina Rapoarte." }, { status: 503, headers: H });
    if (t === "bad") return Response.json({ error: "Token invalid. Antetul: Authorization: Bearer <token>." }, { status: 401, headers: H });
    const q = new URL(req.url).searchParams;
    const id = (q.get("id") ?? "").slice(0, 40);
    if (!q.has("limit") && !q.has("after")) {
      const all = await exportAll(id);
      if (!all) return Response.json({ error: "Raportul nu există sau nu e terminat." }, { status: 404, headers: H });
      await logAudit(null, { action: "report.export_read", req, objectId: all.id });
      return new Response(all.body, { headers: { ...H, "Content-Type": "application/json; charset=utf-8" } });
    }
    const page = await exportPage({ id, after: (q.get("after") ?? "").slice(0, 80), limit: Number(q.get("limit")) });
    if (!page) return Response.json({ error: "Raportul nu există sau nu e terminat." }, { status: 404, headers: H });
    if (!q.get("after")) await logAudit(null, { action: "report.export_read", req, objectId: page.raport.id });
    return Response.json(page, { headers: H });
  } catch (e) {
    console.error("[export/report] eșuat:", e);
    return Response.json({ error: "Nu am putut pregăti datele." }, { status: 500, headers: H });
  }
}

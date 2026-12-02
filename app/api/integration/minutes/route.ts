import { apiGuard } from "@/lib/guard";
import { minutesReport } from "@/lib/services/minutes";

/**
 * Diagnosticul pierderilor, minut cu minut: incidentele (tăcerea unui canal = problema e înaintea noastră; răspuns lent / eroare = la noi) și ultimele 30 de minute.
 *   GET /api/integration/minutes?hours=24   (1–336). Doar cine are Integrare API.
 */
export async function GET(req: Request) {
  const guard = await apiGuard("integration");
  if ("res" in guard) return guard.res;
  try {
    return Response.json(await minutesReport(Number(new URL(req.url).searchParams.get("hours"))), { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    console.error("[integration/minutes] eșuat:", e);
    return Response.json({ error: "Nu am putut citi diagnosticul." }, { status: 500 });
  }
}

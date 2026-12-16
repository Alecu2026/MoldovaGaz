import { apiGuard } from "@/lib/guard";
import { volumeChecks } from "@/lib/services/volume-check";

/**
 * «Volume de verificat» (doar administratorii, doar citire): contoarele care transmit, dar al căror volum nu se mai actualizează, și devEUI-urile folosite de mai multe contoare.
 *   GET /api/integration/volume-check            → lista (ținută în memorie 5 minute)
 *   GET /api/integration/volume-check?fresh=1    → recalculată acum
 */
export async function GET(req: Request) {
  const guard = await apiGuard("admin");
  if ("res" in guard) return guard.res;
  try {
    const fresh = new URL(req.url).searchParams.get("fresh") === "1";
    return Response.json(await volumeChecks(fresh), { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    console.error("[integration/volume-check]", e);
    return Response.json({ error: "Nu am putut calcula lista." }, { status: 500 });
  }
}

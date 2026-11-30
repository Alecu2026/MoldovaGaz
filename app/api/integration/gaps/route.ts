import { apiGuard } from "@/lib/guard";
import { channelOf } from "@/lib/uplink-track";
import { gapRaw, gapsPage } from "@/lib/services/uplinks";

/**
 * Mesajele rămase pe UN singur canal (MQTT / HTTP), salvate ca să se poată citi mai târziu și să se vadă ce se pierde pe fiecare canal și de ce. Doar cine are Integrare API.
 *   GET /api/integration/gaps?missing=mqtt|http&q=&hours=&skip=&limit=   → { total, skip, rows }  (missing = canalul de pe care LIPSEȘTE mesajul; fără = ambele)
 *   GET /api/integration/gaps?key=<cheie>                                  → { raw }  conținutul salvat al mesajului
 */
export async function GET(req: Request) {
  const guard = await apiGuard("integration");
  if ("res" in guard) return guard.res;
  const q = new URL(req.url).searchParams;
  try {
    const key = q.get("key");
    if (key) {
      const raw = await gapRaw(key.slice(0, 200));
      return raw === null ? Response.json({ error: "Mesajul nu mai există." }, { status: 404 }) : Response.json({ raw }, { headers: { "Cache-Control": "private, no-store" } });
    }
    const hours = Math.min(24 * 90, Math.max(1, Math.floor(Number(q.get("hours"))) || 24 * 7));
    return Response.json(await gapsPage({ missing: channelOf(q.get("missing")), q: (q.get("q") ?? "").slice(0, 60), hours, skip: Number(q.get("skip")), limit: Number(q.get("limit")) }), { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    console.error("[integration/gaps] eșuat:", e);
    return Response.json({ error: "Nu am putut citi mesajele." }, { status: 500 });
  }
}

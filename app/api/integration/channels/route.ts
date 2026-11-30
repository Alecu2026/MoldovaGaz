import { apiGuard } from "@/lib/guard";
import { channelReport } from "@/lib/services/uplinks";

/** Comparația canalelor MQTT / HTTP (câte uplink-uri au venit pe ambele, doar pe MQTT, doar pe HTTP), pe ultimele `?hours=` ore (1, 3, 6, 24 sau 168, cel mult cât se păstrează evidența). Doar cine are Integrare API. */
export async function GET(req: Request) {
  const guard = await apiGuard("integration");
  if ("res" in guard) return guard.res;
  try {
    return Response.json(await channelReport(Number(new URL(req.url).searchParams.get("hours"))), { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    console.error("[integration/channels] eșuat:", e);
    return Response.json({ error: "Nu am putut calcula comparația canalelor." }, { status: 500 });
  }
}

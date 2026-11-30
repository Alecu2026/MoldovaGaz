import { apiGuard } from "@/lib/guard";
import { actorOf } from "@/lib/audit-actor";
import { logAudit } from "@/lib/services/audit";
import { channelReport, resetChannels } from "@/lib/services/uplinks";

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

/** «Resetează comparația»: { "reset": true } — se numără de la zero, de acum (șterge contoarele pe oră și arhiva mesajelor de pe un singur canal; dublurile se recunosc în continuare). Cere dreptul de ștergere la Integrare. */
export async function POST(req: Request) {
  const guard = await apiGuard("integration", "delete");
  if ("res" in guard) return guard.res;
  try {
    const b = (await req.json().catch(() => null)) as { reset?: unknown } | null;
    if (b?.reset !== true) return Response.json({ error: 'Trimite { "reset": true }.' }, { status: 400 });
    const r = await resetChannels();
    await logAudit(actorOf(guard.user), { action: "integration.channels_reset", req, objectName: `${r.stats} ore, ${r.gaps} mesaje salvate` });
    return Response.json({ ok: true, ...r }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    console.error("[integration/channels] resetare eșuată:", e);
    return Response.json({ error: "Nu am putut reseta comparația." }, { status: 500 });
  }
}

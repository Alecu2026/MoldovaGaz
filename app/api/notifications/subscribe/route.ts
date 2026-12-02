import { getCurrentUser } from "@/lib/dal";
import { actorOf } from "@/lib/audit-actor";
import { describeAgent } from "@/lib/audit-meta";
import { logAudit } from "@/lib/services/audit";
import { cleanSub } from "@/lib/push";
import { removeSub, saveSub, setSubLang } from "@/lib/services/notifications";
import { isLang } from "@/lib/i18n/core";

/** Abonamentul push al unui dispozitiv (browser / telefon) al utilizatorului: POST { subscription, lang } îl salvează, PATCH { endpoint, lang } schimbă limba notificărilor, DELETE { endpoint } îl scoate. */
const H = { "Cache-Control": "private, no-store" };
async function who() {
  const user = await getCurrentUser();
  if (!user) return { res: Response.json({ error: "Autentificare necesară." }, { status: 401 }) };
  if (!user.notify.length) return { res: Response.json({ error: "Contul nu primește notificări." }, { status: 403 }) };
  if (user.impersonation) return { res: Response.json({ error: "Indisponibil în simulare de login." }, { status: 403 }) };
  return { user };
}

export async function POST(req: Request) {
  const w = await who();
  if ("res" in w) return w.res;
  const b = (await req.json().catch(() => null)) as { subscription?: unknown; lang?: unknown } | null;
  const sub = cleanSub(b?.subscription);
  if (!sub) return Response.json({ error: "Abonament invalid." }, { status: 400 });
  await saveSub(w.user.id, sub, req.headers.get("user-agent") ?? "", isLang(b?.lang) ? b.lang : "ro");
  const ag = describeAgent(req.headers.get("user-agent"));
  await logAudit(actorOf(w.user), { action: "notify.subscribe", req, objectName: ag ? `${ag.browser} · ${ag.os} · ${ag.device}` : "dispozitiv", extra: [{ label: "Serviciu push", value: (() => { try { return new URL(sub.endpoint).host; } catch { return "—"; } })() }] });
  return Response.json({ ok: true }, { headers: H });
}

export async function PATCH(req: Request) {
  const w = await who();
  if ("res" in w) return w.res;
  const b = (await req.json().catch(() => null)) as { endpoint?: unknown; lang?: unknown } | null;
  if (typeof b?.endpoint !== "string" || !isLang(b.lang)) return Response.json({ error: "Cerere invalidă." }, { status: 400 });
  await setSubLang(w.user.id, b.endpoint, b.lang);
  return Response.json({ ok: true }, { headers: H });
}

export async function DELETE(req: Request) {
  const w = await who();
  if ("res" in w) return w.res;
  const b = (await req.json().catch(() => null)) as { endpoint?: unknown } | null;
  if (typeof b?.endpoint !== "string") return Response.json({ error: "Cerere invalidă." }, { status: 400 });
  await removeSub(w.user.id, b.endpoint);
  await logAudit(actorOf(w.user), { action: "notify.unsubscribe", req, objectName: (() => { try { return new URL(b.endpoint as string).host; } catch { return "dispozitiv"; } })() });
  return Response.json({ ok: true }, { headers: H });
}

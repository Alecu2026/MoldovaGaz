import { apiMeterGuard } from "@/lib/guard";
import { unpack, type Pts } from "@/lib/meter-history";
import { historySeries, readHours } from "@/lib/meter-hours";
import { READINGS_COLLECTION } from "@/lib/meter-readings";
import { COLLECTIONS, col, getDb } from "@/lib/mongo";
import { tbSeries, type TsPoint } from "@/lib/thingsboard";

/**
 * Istoricul „Volume (m3)” al unui contor (vezi historySeries):
 *  - din SCADA, live și doar citire, cât timp răspunde (are anul întreg);
 *  - completat cu ce avem la noi: valorile pe ore de la contor (meter_hours), citirile salvate (meter_readings) și arhiva mai veche (meter_history).
 * Fără SCADA se arată doar ce e la noi (`scadaDown` spune că e configurată, dar nu răspunde). `?days=` (1–400, implicit 30). Se păstrează 60 s în memorie pe contor + perioadă.
 */
const CACHE_MS = 60_000;
const LIVE_MS = 6_000;
/** după un eșec, SCADA nu mai e întrebată un timp: altfel fiecare deschidere de contor ar aștepta degeaba */
const DOWN_MS = 5 * 60_000;
const g = globalThis as unknown as { __mtHist?: Map<string, { at: number; body: unknown }>; __scadaDownUntil?: number };
const cache = (g.__mtHist ??= new Map());

/** Seria din SCADA: valorile cu momentul citirii (Volume_m3_Total_ts), altfel cele de la transmisii. `down` = e configurată, dar nu răspunde. */
async function fromScada(id: string, since: number, now: number): Promise<{ points: Pts; down: boolean }> {
  if (!process.env.TB_URL?.trim()) return { points: [], down: false };
  if (now < (g.__scadaDownUntil ?? 0)) return { points: [], down: true };
  try {
    const r = await Promise.race([
      tbSeries(id, ["Volume_m3_Total_ts", "Volume_m3_Total"], since, now, 20_000, LIVE_MS),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), LIVE_MS + 500)),
    ]);
    const pick = (a: TsPoint[] | undefined): Pts => (a ?? []).map((p) => [p.ts, Number(p.value)] as [number, number]).filter((p) => Number.isFinite(p[1]));
    const hourly = pick(r.Volume_m3_Total_ts);
    return { points: hourly.length >= 2 ? hourly : pick(r.Volume_m3_Total), down: false };
  } catch (e) {
    const status = (e as { status?: number }).status;
    // 4xx = doar acest contor (de exemplu unul adăugat de noi, necunoscut în SCADA)
    if (status && status < 500 && status !== 401) return { points: [], down: false };
    g.__scadaDownUntil = Date.now() + DOWN_MS;
    console.warn("[meters/history] SCADA nu răspunde:", (e as Error).message);
    return { points: [], down: true };
  }
}

type Stored = { h: { n: number; t: never; v: never }; x: { n: number; t: never; v: never } };

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const guard = await apiMeterGuard("any", id);
  if ("res" in guard) return guard.res;
  if (!/^[0-9a-f-]{36}$/.test(id)) return Response.json({ error: "Id invalid." }, { status: 400 });
  const days = Math.max(1, Math.min(400, Number(new URL(req.url).searchParams.get("days")) || 30));
  const key = `${id}:${days}`;
  const hit = cache.get(key);
  const headers = { "Cache-Control": "private, max-age=30", Vary: "Cookie" };
  if (hit && Date.now() - hit.at < CACHE_MS) return Response.json(hit.body, { headers });

  const now = Date.now(), since = now - days * 86_400_000;
  try {
    const db = await getDb();
    const [scada, hours, rd, stored] = await Promise.all([
      fromScada(id, since, now),
      readHours(db, id, since, now),
      db.collection<{ _id: string; t: number[]; v: number[] }>(READINGS_COLLECTION).findOne({ _id: id }, { projection: { t: 1, v: 1 } }),
      (await col<Stored & { _id: string }>(COLLECTIONS.history)).findOne({ _id: id }),
    ]);
    const cut = (p: Pts) => p.filter((x) => x[0] >= since && x[0] <= now + 3_600_000);
    const readings = cut((rd?.t ?? []).map((t, i) => [t, rd!.v[i]] as [number, number]).filter((p) => Number.isFinite(p[1])));
    const archHours = stored ? cut(unpack(stored.h)) : [];
    const archive = archHours.length >= 2 ? archHours : stored ? cut(unpack(stored.x)) : [];
    const hourly = historySeries(cut(scada.points), archive, hours, readings);
    const body = { id, days, hourly, transmissions: [] as Pts, fetchedAt: now, from: hourly[0]?.[0] ?? null, scadaDown: scada.down };
    cache.set(key, { at: now, body });
    if (cache.size > 300) cache.delete(cache.keys().next().value as string);
    return Response.json(body, { headers });
  } catch (e) {
    console.error("[meters/history] eșuat:", (e as Error).message);
    return Response.json({ error: "Nu am putut citi istoricul." }, { status: 500 });
  }
}

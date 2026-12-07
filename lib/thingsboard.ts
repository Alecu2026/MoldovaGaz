/**
 * Client ThingsBoard (SCADA) redus la UN singur lucru: citirea istoricului de volum pentru graficul unui contor (app/api/meters/[id]/history), cât timp SCADA mai răspunde.
 * Restul aplicației nu depinde de SCADA. Se scoate cu totul după ce istoricul va fi copiat la noi.
 * Credențialele vin DOAR din mediu: TB_URL / TB_USER / TB_PASS. Jetonul JWT se ține în memorie și se reînnoiește singur (înainte de expirare sau după un 401).
 */
const g = globalThis as unknown as { __tbTok?: { token: string; exp: number; pending?: Promise<string> } };

/** Adresa SCADA vine DOAR din mediu (TB_URL), fără valoare implicită: fără ea nu pleacă nicio cerere. */
export const tbUrl = (): string => {
  const u = process.env.TB_URL?.trim();
  if (!u) throw new Error("TB_URL lipsește din mediu.");
  return u.replace(/\/$/, "");
};

/**
 * DOAR CITIRE. Singurele apeluri permise: autentificarea și citirea seriilor de timp (GET). Orice altceva e refuzat ÎNAINTE să plece vreo cerere.
 * Verificat în `npm run check`.
 */
const ALLOWED: { method: string; path: RegExp }[] = [
  { method: "POST", path: /^\/api\/auth\/login$/ },
  { method: "GET", path: /^\/api\/plugins\/telemetry\/DEVICE\/[0-9a-f-]{36}\/values\/timeseries\?[^#]*$/ },
];
export function assertReadOnly(method: string, path: string): void {
  if (!ALLOWED.some((a) => a.method === method.toUpperCase() && a.path.test(path))) {
    throw new Error(`ThingsBoard: apel refuzat (doar citire permisă): ${method} ${path.split("?")[0]}`);
  }
}

function jwtExp(token: string): number {
  try {
    const p = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) as { exp?: number };
    return (p.exp ?? 0) * 1000;
  } catch {
    return 0;
  }
}

async function login(): Promise<string> {
  const user = process.env.TB_USER, pass = process.env.TB_PASS;
  if (!user || !pass) throw new Error("TB_USER / TB_PASS lipsesc din mediu.");
  assertReadOnly("POST", "/api/auth/login");
  const res = await fetch(`${tbUrl()}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: user, password: pass }), signal: AbortSignal.timeout(6_000) });
  if (!res.ok) throw new Error(`ThingsBoard login: HTTP ${res.status}`);
  const j = (await res.json()) as { token?: string };
  if (!j.token) throw new Error("ThingsBoard login: fără token");
  return j.token;
}

async function token(force = false): Promise<string> {
  const c = g.__tbTok;
  if (!force && c && c.exp - Date.now() > 120_000) return c.token;
  if (c?.pending) return c.pending;
  const pending = login().then((t) => {
    g.__tbTok = { token: t, exp: jwtExp(t) || Date.now() + 3_000_000 };
    return t;
  });
  g.__tbTok = { token: c?.token ?? "", exp: 0, pending };
  try {
    return await pending;
  } catch (e) {
    g.__tbTok = undefined;
    throw e;
  }
}

export type TsPoint = { ts: number; value: string };

/** Serii de timp ale unui dispozitiv (valori brute, fără agregare), cele mai vechi primele; un singur re-login la 401. Erorile HTTP au `status`. */
export async function tbSeries(deviceId: string, keys: string[], startTs: number, endTs: number, limit: number, timeoutMs = 6_000): Promise<Record<string, TsPoint[]>> {
  const q = new URLSearchParams({ keys: keys.join(","), startTs: String(startTs), endTs: String(endTs), limit: String(limit), agg: "NONE", orderBy: "ASC" });
  const path = `/api/plugins/telemetry/DEVICE/${encodeURIComponent(deviceId)}/values/timeseries?${q}`;
  assertReadOnly("GET", path);
  for (let relogged = false; ; relogged = true) {
    const res = await fetch(`${tbUrl()}${path}`, { headers: { "X-Authorization": `Bearer ${await token(relogged)}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 401 && !relogged) continue;
    if (!res.ok) throw Object.assign(new Error(`ThingsBoard: HTTP ${res.status}`), { status: res.status });
    return (await res.json()) as Record<string, TsPoint[]>;
  }
}

/**
 * Traducerea interfeței (română → engleză / rusă). Textele din aplicație sunt scrise în română; dicționarul (lib/i18n/dict.json) are cheia = textul românesc (spațiile comasate),
 * valoarea = [engleză, rusă]. Textele cu variabile se scriu în dicționar cu «{}» în locul variabilei (în traducere «{}» în aceeași ordine, sau «{0}», «{1}» ca să schimbi ordinea).
 * Ce nu se găsește rămâne în română. Logică PURĂ (testată în `npm run check`).
 */
export type Lang = "ro" | "en" | "ru";
export const LANGS: readonly { id: Lang; label: string; name: string }[] = [
  { id: "ro", label: "RO", name: "Română" },
  { id: "en", label: "EN", name: "English" },
  { id: "ru", label: "RU", name: "Русский" },
];
export const LANG_KEY = "mg:lang";
export const isLang = (v: unknown): v is Lang => v === "ro" || v === "en" || v === "ru";
export type Dict = Record<string, [en: string, ru: string]>;

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
type Pattern = { re: RegExp; out: string; weight: number; head: string };
/** pentru șabloanele cu puține litere (ex. «{} din {}») variabilele trebuie să fie cifre sau termeni cunoscuți: altfel ar «traduce» date (adrese, nume) */
const WEAK = 6;
const NUMERIC = /^[\d\s.,:%+\-–−/()≈~]*$/;

/** Traducătorul pentru o limbă: întoarce textul tradus (cu spațiile de la capete păstrate) sau null dacă nu are traducere. */
export function makeTranslator(dict: Dict, lang: "en" | "ru"): (text: string) => string | null {
  const col = lang === "en" ? 0 : 1;
  const exact = new Map<string, string>();
  const patterns: Pattern[] = [];
  for (const [key, val] of Object.entries(dict)) {
    const out = val[col];
    if (!out) continue;
    if (!key.includes("{}")) { exact.set(key, out); continue; }
    const parts = key.split("{}");
    const weight = parts.join("").replace(/[^\p{L}]/gu, "").length;
    if (weight < 3) continue; // șablon prea vag: ar prinde date, nu texte
    patterns.push({ re: new RegExp("^" + parts.map(esc).join("([\\s\\S]*?)") + "$"), out, weight, head: parts[0] });
  }
  patterns.sort((a, b) => b.weight - a.weight);
  const cache = new Map<string, string | null>();

  const lookup = (core: string, depth: number): string | null => {
    const hit = exact.get(core);
    if (hit !== undefined) return hit;
    // același text cu semne la capăt («Contor:», «Se încarcă…», «Filtre ▾», «* Parolă»)
    const edge = /^([^\p{L}\p{N}]*)([\s\S]*?)(\s*(?:\([\d.,\s]+\))?[^\p{L}\p{N})»”"]*)$/u.exec(core);
    if (edge && (edge[1] || edge[3]) && edge[2]) { const mid = exact.get(edge[2]); if (mid !== undefined) return edge[1] + mid + edge[3]; }
    if (depth > 1) return null;
    for (const p of patterns) {
      if (p.head && !core.startsWith(p.head)) continue;
      const m = p.re.exec(core);
      if (!m) continue;
      if (p.weight < WEAK && m.slice(1).some((v) => !NUMERIC.test(v) && !exact.has(collapse(v)))) continue;
      let i = 0;
      return p.out.replace(/\{(\d*)\}/g, (_, n: string) => { const v = m[(n === "" ? i++ : Number(n)) + 1] ?? ""; if (!v) return v; const t = lookup(collapse(v), depth + 1); return t === null ? v : (/^\s/.test(v) ? " " : "") + t + (/\s$/.test(v) ? " " : ""); });
    }
    // texte lipite cu « · » sau « — » (ex. titlul din meniu: «Contoare — descriere»): se traduc bucățile care există
    for (const sep of [" · ", " — "]) {
      if (!core.includes(sep)) continue;
      let any = false;
      const out = core.split(sep).map((x) => { const t = lookup(x, depth + 1); if (t !== null) any = true; return t ?? x; });
      if (any) return out.join(sep);
    }
    return null;
  };

  return (text: string): string | null => {
    if (!/\p{L}/u.test(text)) return null;
    let r = cache.get(text);
    if (r === undefined) {
      const core = collapse(text);
      const t = core.length > 1200 ? null : lookup(core, 0);
      r = t === null ? null : (/^\s/.test(text) ? " " : "") + t + (/\s$/.test(text) ? " " : "");
      if (cache.size > 20_000) cache.clear();
      cache.set(text, r);
    }
    return r;
  };
}

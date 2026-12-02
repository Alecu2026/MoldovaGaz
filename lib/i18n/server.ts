/**
 * Traducerea textelor trimise de SERVER (notificările push): aceeași dicționar ca interfața, în limba aleasă pe dispozitiv (salvată cu abonamentul). Ce nu are traducere rămâne în română.
 */
import dict from "./dict.json";
import { isLang, makeTranslator, type Dict, type Lang } from "./core";

const cache = new Map<"en" | "ru", (s: string) => string | null>();
export function localize(text: string, lang: Lang | string | null | undefined): string {
  if (!isLang(lang) || lang === "ro") return text;
  let tr = cache.get(lang);
  if (!tr) cache.set(lang, (tr = makeTranslator(dict as unknown as Dict, lang)));
  return tr(text) ?? text;
}

"use client";

import { useEffect, useState } from "react";
import { LANGS, LANG_KEY, isLang, type Lang } from "@/lib/i18n/core";
import { syncPushLang } from "./notify-client";

/** Alegerea limbii interfeței: RO / EN / RU. Se reține în browser; la schimbare pagina se reîncarcă. */
export default function LangSwitcher({ style }: { style?: React.CSSProperties }) {
  const [lang, setLang] = useState<Lang>("ro");
  useEffect(() => {
    const t = setTimeout(() => { try { const v = localStorage.getItem(LANG_KEY); if (isLang(v)) setLang(v); } catch { /* rămâne română */ } }, 0);
    return () => clearTimeout(t);
  }, []);
  const pick = (l: Lang) => {
    if (l === lang) return;
    try { localStorage.setItem(LANG_KEY, l); } catch { return; }
    // și notificările push de pe acest dispozitiv trec pe limba nouă (cel mult 1,5 s de așteptare)
    void Promise.race([syncPushLang(l).catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]).then(() => window.location.reload());
  };
  return (
    <div className="seg" role="group" aria-label="Limba" data-no-i18n style={style}>
      {LANGS.map((l) => (
        <button key={l.id} type="button" lang={l.id} title={l.name} aria-pressed={lang === l.id} onClick={() => pick(l.id)}>{l.label}</button>
      ))}
    </div>
  );
}

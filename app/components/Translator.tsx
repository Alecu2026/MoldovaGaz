"use client";

import { useEffect } from "react";
import { LANG_KEY, isLang, makeTranslator, type Dict } from "@/lib/i18n/core";

const ATTRS = ["title", "placeholder", "aria-label", "alt"] as const;
const SKIP = "script,style,textarea,code,pre,[data-no-i18n],[contenteditable='true']";

/**
 * Traduce interfața în limba aleasă (EN / RU): textele din pagină și atributele vizibile (title, placeholder, aria-label, alt), inclusiv ce apare după aceea (liste, ferestre, harta).
 * Pornește după ce pagina s-a încărcat (React și-a terminat hidratarea), modifică doar textul nodurilor (nu structura) și urmărește schimbările cu MutationObserver.
 * În română nu face nimic și nu încarcă dicționarul. Vezi lib/i18n/core.ts.
 */
export default function Translator() {
  useEffect(() => {
    let lang: string | null = null;
    try { lang = localStorage.getItem(LANG_KEY); } catch { /* fără stocare: română */ }
    const reveal = () => document.documentElement.classList.remove("i18n-wait");
    if (!isLang(lang) || lang === "ro") { reveal(); return; }
    const target = lang;
    let stop = false;
    let observer: MutationObserver | null = null;
    const sweeps: ReturnType<typeof setTimeout>[] = [];
    const native = { confirm: window.confirm, alert: window.alert, prompt: window.prompt };

    const start = async () => {
      const dict = (await import("@/lib/i18n/dict.json")).default as unknown as Dict;
      if (stop) return;
      const tr = makeTranslator(dict, target);
      const done = new WeakMap<Node, string>(); // ce am pus noi: ca să nu retraducem la propria noastră modificare
      /**
       * Se traduce doar ce React a preluat deja (hidratat): altfel textul schimbat înainte de hidratare (de ex. o bucată de pagină venită în flux, într-un Suspense) ar da nepotrivire și React ar
       * reface bucata. Excepție: harta Leaflet, care își creează singură elementele. Ce nu e încă hidratat se prinde la una din trecerile următoare.
       */
      const hydrated = new WeakSet<Element>();
      const ready = (el: Element | null): boolean => {
        if (!el) return false;
        if (hydrated.has(el)) return true;
        if (Object.keys(el).some((k) => k.startsWith("__reactFiber")) || el.closest(".leaflet-container")) { hydrated.add(el); return true; }
        return false;
      };
      const skipped = (el: Element | null) => !ready(el) || !!el?.closest(SKIP);
      const text = (n: Text) => {
        const v = n.nodeValue;
        if (!v || done.get(n) === v || skipped(n.parentElement)) return;
        const t = tr(v);
        if (t !== null && t !== v) { done.set(n, t); n.nodeValue = t; }
      };
      const attrs = (el: Element) => {
        if (skipped(el) && !el.matches("textarea")) return;
        for (const a of ATTRS) { const v = el.getAttribute(a); if (v) { const t = tr(v); if (t !== null && t !== v) el.setAttribute(a, t); } }
        if (el instanceof HTMLInputElement && (el.type === "submit" || el.type === "button")) { const t = tr(el.value); if (t !== null) el.value = t; }
      };
      const tree = (root: Node) => {
        if (root.nodeType === Node.TEXT_NODE) { text(root as Text); return; }
        if (!(root instanceof Element)) return;
        attrs(root);
        const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) { if (n.nodeType === Node.TEXT_NODE) text(n as Text); else attrs(n as Element); }
      };
      const title = () => { const t = tr(document.title.replace(/ · Moldovagaz$/, "")); if (t !== null) { const next = t + (/ · Moldovagaz$/.test(document.title) ? " · Moldovagaz" : ""); if (next !== document.title) document.title = next; } };

      document.documentElement.lang = target;
      tree(document.body);
      title();
      observer = new MutationObserver((list) => {
        for (const m of list) {
          if (m.type === "characterData") text(m.target as Text);
          else if (m.type === "attributes") attrs(m.target as Element);
          else m.addedNodes.forEach(tree);
        }
        title();
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [...ATTRS] });
      // hidratarea nu modifică pagina, deci observatorul nu o vede: treceri repetate la început, apoi rar
      const sweep = () => { tree(document.body); title(); };
      for (const ms of [250, 700, 1500, 3000, 6000, 12000]) sweeps.push(setTimeout(sweep, ms));
      sweeps.push(setInterval(sweep, 5000));
      const say = (s: unknown) => String(s ?? "").split("\n").map((l) => tr(l) ?? l).join("\n");
      window.confirm = (m) => native.confirm.call(window, say(m));
      window.alert = (m) => native.alert.call(window, say(m));
      window.prompt = (m, d) => native.prompt.call(window, say(m), d);
      reveal();
    };
    // după încărcare și un pas de liniște: hidratarea (inclusiv a bucăților transmise în flux) s-a terminat
    let timer: ReturnType<typeof setTimeout>;
    const go = () => { timer = setTimeout(() => void start().catch(reveal), 60); };
    if (document.readyState === "complete") go(); else window.addEventListener("load", go, { once: true });
    return () => { stop = true; clearTimeout(timer); sweeps.forEach((t) => { clearTimeout(t); clearInterval(t); }); window.removeEventListener("load", go); observer?.disconnect(); Object.assign(window, native); };
  }, []);
  return null;
}

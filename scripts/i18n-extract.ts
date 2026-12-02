/**
 * Textele din interfață care trebuie să aibă traducere (lib/i18n/dict.json): extrase din cod cu compilatorul TypeScript. Folosit de testul din `npm run check` și de
 * `npm run i18n:missing` (arată ce a rămas netradus). Ce nu e text pentru oameni (nume de câmpuri, coduri) se trece în lib/i18n/ignore.json.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const walk = (d: string, out: string[] = []): string[] => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name).split(String.fromCharCode(92)).join("/"); if (e.isDirectory()) walk(p, out); else if (/\.tsx?$/.test(e.name)) out.push(p); } return out; };
/** biblioteci ale căror texte ajung pe ecran */
const LIBUI = ["lib/access.ts", "lib/audit-meta.ts", "lib/meter-filter.ts", "lib/meter-shared.ts", "lib/source-schemas.ts", "lib/source-shared.ts", "lib/gw-filter.ts", "lib/gateway-stats.ts", "lib/installer.ts", "lib/integration-minutes.ts", "lib/lorawan/flows.ts", "lib/meter-aggregate.ts", "lib/notify.ts", "lib/alert-job.ts", "lib/services/notifications.ts"];
const RO = /[ăâîșțĂÂÎȘȚ]|\b(si|sau|nu|de|la|cu|pentru|din|contor|contoare|antene|toate|data|ora|ore|zi|zile|lun[ai]|utilizator|parola|mesaje|este|sunt|pe|un|acum|sub|peste|noaptea)\b/i;
const SKIPATTR = new Set(["className", "id", "key", "role", "type", "href", "src", "name", "htmlFor", "autoComplete", "inputMode", "d", "viewBox", "fill", "stroke", "rel", "target", "method", "action", "accept", "pattern", "as", "form", "list", "style"]);
const UIATTR = /^(title|aria-label|placeholder|alt|label|k|s|v|help|hint)$/;

export type Found = { s: string; file: string };
export function uiStrings(root = "."): Found[] {
  const files = [...walk(join(root, "app")), ...LIBUI.map((f) => join(root, f).split(String.fromCharCode(92)).join("/")).filter((f) => existsSync(f))];
  const out = new Map<string, string>();
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  for (const f of files) {
    if (/\/app\/api\//.test("/" + f) && !/route\.ts$/.test(f)) continue;
    const isApi = /(^|\/)app\/api\//.test(f);
    const sf = ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const skip = (n: ts.Node): boolean => {
      let p: ts.Node | undefined = n.parent;
      if (p && (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isLiteralTypeNode(p))) return true;
      if (p && ts.isPropertyAssignment(p) && p.name === n) return true;
      for (let i = 0; p && i < 6; i++, p = p.parent) {
        if (ts.isCallExpression(p) && /^console\.|\blogAudit|querySelector|localStorage|matchMedia|^require$|createIndex/.test(p.expression.getText(sf))) return true;
        if (ts.isJsxAttribute(p) && SKIPATTR.has(p.name.getText(sf))) return true;
      }
      return false;
    };
    const add = (s: string) => { if (s && !out.has(s)) out.set(s, f); };
    const visit = (n: ts.Node) => {
      if (ts.isJsxText(n)) { const s = norm(n.text.replace(/&nbsp;/g, " ")); if (/\p{L}{2}/u.test(s)) add(s); }
      else if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && !skip(n)) {
        const s = norm(n.text);
        const jsxUi = !!n.parent && ts.isJsxAttribute(n.parent) && UIATTR.test(n.parent.name.getText(sf));
        const looks = /\p{L}{2}/u.test(s) && !/^[a-z0-9_\-./:#?=&%[\]]+$/.test(s) && !/^(\/|https?:|\$|--|[A-Z_0-9]+$)/.test(s) && !/\b(px|var\(|rgb)\b/.test(s);
        if (looks && (jsxUi || /[ăâîșțĂÂÎȘȚ]/.test(s) || (/\s/.test(s) && RO.test(s)) || (!isApi && /^[A-ZĂÂÎȘȚ][a-zăâîșț]{2,}/.test(s)) || (!isApi && /^[A-ZĂÂÎȘȚ]/.test(s) && /s/.test(s) && /[a-zăâîșț]{3,}/.test(s)))) add(s);
      } else if (ts.isTemplateExpression(n) && !skip(n)) {
        const s = norm(n.head.text + n.templateSpans.map((x) => "{}" + x.literal.text).join(""));
        const lit = s.replace(/\{\}/g, " ");
        if ((/[ăâîșțĂÂÎȘȚ]/.test(lit) || RO.test(lit)) && /\p{L}{3}/u.test(lit) && !/^(\/|https?:|translate|rgb|M\d)/.test(s) && !/(px|var\()/.test(s)) add(s);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return [...out].map(([s, file]) => ({ s, file }));
}

/** textele fără traducere (și neignorate) */
export function missingTranslations(root = "."): Found[] {
  const dict = JSON.parse(readFileSync(join(root, "lib/i18n/dict.json"), "utf8")) as Record<string, unknown>;
  const ignore = new Set(JSON.parse(readFileSync(join(root, "lib/i18n/ignore.json"), "utf8")) as string[]);
  return uiStrings(root).filter((x) => !(x.s in dict) && !ignore.has(x.s));
}

if (process.argv[1] && /i18n-extract/.test(process.argv[1])) {
  const m = missingTranslations();
  for (const x of m) console.log(`${x.file}\t${x.s}`);
  console.log(`${m.length} texte fără traducere`);
}

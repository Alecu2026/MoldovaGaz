import type { Metadata } from "next";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/dal";
import BrandMark from "@/app/components/BrandMark";
import LoginForm from "./LoginForm";
import LangSwitcher from "@/app/components/LangSwitcher";

export const metadata: Metadata = { title: "Autentificare" };

/** Cine are deja o sesiune VALIDĂ e trimis în aplicație (verificată în baza de date, nu doar după prezența cookie-ului). */
async function SignedIn() {
  if (await getCurrentUser()) redirect("/");
  return null;
}

/** Pagina intră în shell-ul prerandat și se afișează instant; verificarea sesiunii vine separat (Suspense). */
export default function LoginPage() {
  return (
    <main className="login-wrap">
      <div className="login-card">
        <div className="brand" style={{ marginBottom: 22 }}>
          <div className="brand-mark">
            <BrandMark size={24} />
          </div>
          <div>
            <div className="brand-name">Moldovagaz</div>
            <div className="brand-sub">Monitorizare contoare de gaz</div>
          </div>
        </div>
        <LoginForm />
        <Suspense fallback={null}><SignedIn /></Suspense>
        <div style={{ display: "flex", justifyContent: "center", marginTop: 18 }}><LangSwitcher /></div>
      </div>
    </main>
  );
}

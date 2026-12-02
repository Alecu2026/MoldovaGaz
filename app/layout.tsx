import type { Metadata, Viewport } from "next";
import "./globals.css";
import Translator from "./components/Translator";

/** ascunde pagina pentru o clipă când limba aleasă nu e româna, ca să nu se vadă textul românesc înainte de traducere (cel mult 2,5 s) */
const I18N_WAIT = "try{var l=localStorage.getItem('mg:lang');if(l==='en'||l==='ru'){var h=document.documentElement;h.classList.add('i18n-wait');setTimeout(function(){h.classList.remove('i18n-wait')},2500)}}catch(e){}";

export const metadata: Metadata = {
  title: { default: "Moldovagaz", template: "%s · Moldovagaz" },
  description: "Monitorizare contoare de gaz Moldovagaz (SCADA).",
  robots: { index: false, follow: false },
  applicationName: "Moldovagaz",
  appleWebApp: { capable: true, title: "Moldovagaz", statusBarStyle: "default" },
  icons: { icon: "/icons/icon-192.png", apple: "/icons/apple-touch-icon.png" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f3f5f8" },
    { media: "(prefers-color-scheme: dark)", color: "#0c1118" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ro" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: I18N_WAIT }} />
      </head>
      <body>
        {children}
        <Translator />
      </body>
    </html>
  );
}

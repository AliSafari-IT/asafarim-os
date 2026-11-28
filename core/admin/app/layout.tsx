import { CentralSession } from "@asafarim/app-sdk/react";
import { signIn, ADMIN_CLIENT_ID } from "@/lib/auth";
import { safeNext } from "@asafarim/app-sdk";
import { getLocale } from "@asafarim/locale/next";
import { parseTheme, THEME_COOKIE } from "@asafarim/theme";
import { LegalFooter } from "@asafarim/theme/react";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import "@asafarim/theme/theme.css";
import "./globals.css";

export const metadata: Metadata = { title: "Admin · ASafariM OS", description: "The ASafariM OS Admin console" };

async function centralSignIn(form: FormData) {
  "use server";
  await signIn("asafarim", { redirectTo: safeNext(String(form.get("next") ?? "/admin")) });
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The light/dark choice made with the toggle on any *.asafarim.site page; none = follow the system.
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  const locale = await getLocale();
  return (
    <html lang={locale} data-theme={theme}>
      <body>
        <CentralSession
          issuer={process.env.OIDC_ISSUER ?? "http://localhost:4010"}
          clientId={ADMIN_CLIENT_ID}
          signIn={centralSignIn}
        />
        {children}
        <LegalFooter app="Admin" locale={locale} />
      </body>
    </html>
  );
}

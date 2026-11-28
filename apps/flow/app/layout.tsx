import { CentralSession } from "@asafarim/app-sdk/react";
import { signInAction } from "./actions";
import { getLocale } from "@asafarim/locale/next";
import { parseTheme, THEME_COOKIE } from "@asafarim/theme";
import { LegalFooter } from "@asafarim/theme/react";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import "@asafarim/theme/theme.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Flow · ASafariM",
  description:
    "Connect work across ASafariM OS with event-driven workflows, human approvals and a visible history of every run.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The light/dark choice made with the toggle on any *.asafarim.site page; none = follow the system.
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  const locale = await getLocale();
  return (
    <html lang={locale} data-theme={theme}>
      <body>
        <CentralSession
          issuer={process.env.OIDC_ISSUER ?? "http://localhost:4010"}
          clientId={process.env.ASAFARIM_APP_ID ?? "flow"}
          signIn={signInAction}
        />
        {children}
        <LegalFooter app="Flow" locale={locale} />
      </body>
    </html>
  );
}

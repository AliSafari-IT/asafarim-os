import { signInAction } from "./actions";
import { KnowledgeCentralSession } from "./central-session";
import { authMode } from "@/lib/auth-mode";
import { parseTheme, THEME_COOKIE } from "@asafarim/theme";
import { Toaster } from "@asafarim/notify/react";
import { LegalFooter } from "@asafarim/theme/react";
import { EnvironmentBanner, environmentBanner } from "@asafarim/env-banner";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import manifest from "../platform.app";
import { RssLink } from "@/components/RssLink";
import { Umami } from "@/components/Umami";
import { feedAlternates } from "@/lib/feed";
import { publicOrigin } from "@/lib/site";
import "@asafarim/theme/theme.css";
import "@asafarim/engagement/styles.css";
import "@asafarim/notify/notify.css";
import "./globals.css";
import "./thread.css";

export const metadata: Metadata = {
  // Relative addresses in metadata (the share image) resolve against the real site, not the request's Host.
  metadataBase: new URL(publicOrigin()),
  title: { default: "ASafariM Knowledge", template: "%s · ASafariM Knowledge" },
  description: "Write, learn, and share technical knowledge.",
  openGraph: { siteName: "ASafariM Knowledge", type: "website", locale: "en_GB" },
  twitter: { card: "summary_large_image" },
  // Feed readers and browsers discover the feed from any page.
  alternates: { types: feedAlternates() },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The light/dark choice made with the toggle on any *.asafarim.site page; none = follow the system.
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  // The QA copy (qa.asafarim.dev, ASAFARIM_ENVIRONMENT=qa) says so in a strip along the bottom; production shows none.
  const banner = environmentBanner(process.env, {
    appName: "ASafariM Knowledge",
    publicOrigin: publicOrigin(),
    productionUrl: `https://${manifest.domains?.primary ?? "asafarim.dev"}`,
  });
  // English first (proposal §3): the public pages and the studio are English in Phase 0.
  return (
    <html lang="en" data-theme={theme}>
      <head>
        {/* Umami page views (analytics.asafarim.site) on the public pages; never the studio (lib/umami.ts). */}
        <Umami />
      </head>
      <body>
        {/* The ASafariM central-session probe exists only with identity sign-in; app-auth (#481) has no other origin. */}
        {authMode() === "oidc" ? (
          <KnowledgeCentralSession
            issuer={process.env.OIDC_ISSUER ?? "http://localhost:4010"}
            clientId={process.env.ASAFARIM_APP_ID ?? "knowledge"}
            signIn={signInAction}
          />
        ) : null}
        {children}
        <nav className="site-foot" aria-label="More on this site">
          <span data-testid="app-version">ASafariM Knowledge {manifest.version}</span>
          <Link href="/courses">All courses</Link>
          <Link href="/assessments">Assessments</Link>
          <RssLink />
        </nav>
        <LegalFooter app="ASafariM Knowledge" />
        {/* The OS notification centre: every saved / failed message pops up here (components/Notices.tsx). */}
        <Toaster />
        {banner ? <EnvironmentBanner {...banner} /> : null}
      </body>
    </html>
  );
}

import { asafarimCentralAuth, centralAuth } from "@asafarim/app-sdk/central-auth";
/** Sign-in through core/identity (Auth.js generic OIDC, via @asafarim/app-sdk). */
import { endSessionUrl, visitorOrigin } from "@asafarim/app-sdk";
import NextAuth from "next-auth";
import { headers } from "next/headers";
import { redirectWithin } from "./return-path";
import { publicOrigin, signInOrigins } from "./site";

const issuer = process.env.OIDC_ISSUER ?? "http://localhost:4010";
const clientId = process.env.ASAFARIM_APP_ID ?? "knowledge";

// One runtime for sign-in, sessions and back-channel logout: same store, prefix (central-auth:knowledge) and client.
const central = asafarimCentralAuth({
  // The app's own address (KNOWLEDGE_PUBLIC_ORIGIN, else the manifest's asafarim.dev), so a QA copy's sessions stay on QA.
  // This is the session runtime's OIDC client; Auth.js's own sign-in derives its redirect_uri from the request.
  origin: publicOrigin(),
  issuer,
  clientId,
  clientSecret: process.env.OIDC_CLIENT_SECRET || undefined,
  secret: process.env.AUTH_SECRET,
});
const nextAuth = NextAuth({
  ...central.config,
  // P2c (AUTH-P2-R01 § 4): any sign-in error (a refused or cancelled sign-in, a missing or mismatched state, a
  // replayed callback) lands on Knowledge's own page, which shows generic copy and never reads the query.
  // P2 closeout (AUTH-P2-R13 option A): a provider refusal with a VALID state is Auth.js's OAuthCallbackError, whose
  // kind is "signIn", so it goes to `pages.signIn`, not `pages.error`. Knowledge's own sign-in page shows the same
  // generic copy for it (only whether `error` is present, never its value), so no refusal reaches Auth.js's page.
  pages: { signIn: "/auth/sign-in", error: "/auth/denied" },
  // Only a validated path, on the request's origin when it is a configured one (Auth.js's redirect_uri, and so the
  // session cookie, follow the request), else on publicOrigin(); keeps Auth.js's own stored callback URL, so the
  // return path survives the round trip through identity. Local dev and gateway origins: lib/site.ts signInOrigins.
  callbacks: { ...central.config.callbacks, redirect: redirectWithin(signInOrigins()) },
});

/**
 * P2b: identity's signed back-channel logout (POST, form `logout_token`). Ends the named Knowledge session (by `sid`) in
 * the shared store; the browser is signed out on its next request. Answered by app/api/auth/backchannel-logout/route.ts.
 */
export const backchannelLogout = central.backchannelLogout;

/**
 * Where sign-out continues once this app's session is cleared: identity's end-session page, which ends the
 * ASafariM session too (so the next sign-in asks who you are) and comes back to this app's home page.
 */
export async function endSessionHref(): Promise<string> {
  const origin = visitorOrigin(await headers());
  return endSessionUrl({ issuer, clientId, postLogoutRedirectUri: origin ? `${origin}/` : null });
}

export const { handlers, signIn, signOut } = nextAuth;
export const auth = centralAuth(() => nextAuth.auth());

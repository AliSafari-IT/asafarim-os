import { asafarimCentralAuth, centralAuth } from "@asafarim/app-sdk/central-auth";
/**
 * Who is signed in, in either mode (lib/auth-mode.ts):
 *  - `oidc` (default): core/identity through Auth.js generic OIDC (via @asafarim/app-sdk);
 *  - `app-auth` (#481): Knowledge's own accounts (lib/app-auth.ts), entirely on Knowledge's origin.
 * Callers use `auth()` and the sign-in/out helpers below and never need to know which.
 */
import { endSessionUrl, visitorOrigin } from "@asafarim/app-sdk";
import NextAuth from "next-auth";
import { cookies, headers } from "next/headers";
import { authMode } from "./auth-mode";
import { redirectWithin } from "./return-path";
import { publicOrigin, signInOrigins } from "./site";

const issuer = process.env.OIDC_ISSUER ?? "http://localhost:4010";
const clientId = process.env.ASAFARIM_APP_ID ?? "knowledge";

/** The signed-in person as Knowledge's pages see it (Auth.js's session shape, in both modes). */
export interface KnowledgeSession {
  user: { id: string; name?: string | null; email?: string | null; image?: string | null };
  expires: string;
}

function makeOidc() {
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
    // P2c (AUTH-P2-R01 § 4): any sign-in error lands on Knowledge's own page, which shows generic copy and never reads
    // the query. P2 closeout (AUTH-P2-R13 option A): a provider refusal with a VALID state goes to `pages.signIn`.
    pages: { signIn: "/auth/sign-in", error: "/auth/denied" },
    // Only a validated path, on the request's origin when it is a configured one, else on publicOrigin().
    callbacks: { ...central.config.callbacks, redirect: redirectWithin(signInOrigins()) },
  });
  return { central, nextAuth, session: centralAuth(() => nextAuth.auth()) };
}

let oidcRuntime: ReturnType<typeof makeOidc> | undefined;

/** The OIDC runtime, built on first use (an app-auth deploy never builds it, so it needs no OIDC settings). */
export function oidc() {
  return (oidcRuntime ??= makeOidc());
}

export async function auth(): Promise<KnowledgeSession | null> {
  if (authMode() === "app-auth") {
    const [{ currentUser }, { knowledgeAppAuth }] = await Promise.all([
      import("@asafarim/app-auth/next"),
      import("./app-auth"),
    ]);
    const user = await currentUser(knowledgeAppAuth().auth);
    // No display name in app-auth accounts yet: bylines and comments fall back to their generic label.
    return user
      ? {
          user: { id: user.id, email: user.email, name: null },
          expires: new Date(Date.now() + 3_600_000).toISOString(),
        }
      : null;
  }
  return (await oidc().session()) as KnowledgeSession | null;
}

/**
 * P2b: identity's signed back-channel logout (POST, form `logout_token`). OIDC mode only; app-auth has no identity
 * service to hear from, so the route answers 404 there.
 */
export async function backchannelLogout(request: Request): Promise<Response> {
  if (authMode() === "app-auth") return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  return oidc().central.backchannelLogout(request);
}

/** Where "Sign in" goes: Knowledge's own login page (app-auth), or the identity round trip (OIDC). */
export async function startSignIn(next: string): Promise<string | void> {
  if (authMode() === "app-auth") return `/login?next=${encodeURIComponent(next)}`;
  await oidc().nextAuth.signIn("asafarim", { redirectTo: next });
}

/**
 * Ends this app's session; returns where to go next. OIDC: identity's end-session page (it ends the ASafariM session
 * too, so the next sign-in asks who you are). app-auth: Knowledge's own home page.
 */
export async function endSession(): Promise<string> {
  if (authMode() === "app-auth") {
    const { knowledgeAppAuth } = await import("./app-auth");
    const a = knowledgeAppAuth().auth;
    const jar = await cookies();
    const token = jar.get(a.cookieNames.session)?.value;
    if (token) {
      const origin = publicOrigin();
      // The package's own logout handler, same origin, so the session row is revoked, not just the cookie dropped.
      await a
        .handle(
          new Request(`${origin}${a.basePath}/logout`, {
            method: "POST",
            headers: { origin, "content-type": "application/json", cookie: `${a.cookieNames.session}=${token}` },
            body: "{}",
          }),
        )
        .catch(() => undefined);
    }
    jar.set(a.cookieNames.session, "", { maxAge: 0, path: "/", secure: true, httpOnly: true, sameSite: "lax" });
    return "/";
  }
  await oidc().nextAuth.signOut({ redirect: false });
  const origin = visitorOrigin(await headers());
  return endSessionUrl({ issuer, clientId, postLogoutRedirectUri: origin ? `${origin}/` : null });
}

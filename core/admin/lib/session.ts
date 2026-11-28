import { auth, ADMIN_CLIENT_ID } from "./auth";
/**
 * Who is looking at the console, and may they? Resolved once per request:
 *   signed-out  no session, or the ID token has expired → sign-in starts (/signin/start)
 *   forbidden   signed in, but core-api says they don't hold core.admin → a real 403
 *   ok          an administrator
 * The ID token stays on the server: it is read from the encrypted session cookie, never from
 * the session object that Auth.js sends to the browser.
 */
import { centralSessionCookieName } from "@asafarim/app-sdk/central-auth";
import { cookies } from "next/headers";
import { forbidden, redirect } from "next/navigation";
import { getToken } from "next-auth/jwt";
import { cache } from "react";
import { CoreApiError, coreApi } from "./core-api";
import { idTokenExpired } from "./util";

export type AdminState =
  | { state: "ok"; idToken: string; subject: string; name: string; email?: string }
  | { state: "signed-out" }
  | { state: "forbidden"; subject: string };

export const adminState = cache(async (): Promise<AdminState> => {
  const jar = await cookies();
  if (!(await auth())?.user) return { state: "signed-out" };
  const token = await getToken({
    req: { headers: new Headers({ cookie: jar.toString() }) },
    secret: process.env.AUTH_SECRET,
    cookieName: centralSessionCookieName(ADMIN_CLIENT_ID),
  });
  const idToken = typeof token?.idToken === "string" ? token.idToken : undefined;
  if (!token || !idToken || idTokenExpired(idToken)) return { state: "signed-out" };
  const subject = String(token.sub ?? "");
  try {
    await coreApi(idToken).session();
  } catch (err) {
    if (err instanceof CoreApiError && err.status === 401) return { state: "signed-out" };
    if (err instanceof CoreApiError && err.status === 403) return { state: "forbidden", subject };
    throw err; // core-api down: the error page, not a wrong answer
  }
  return {
    state: "ok",
    idToken,
    subject,
    name: typeof token.name === "string" ? token.name : subject,
    email: typeof token.email === "string" ? token.email : undefined,
  };
});

/**
 * For pages, layouts and server actions: an administrator, or a 403, or a redirect that starts sign-in
 * (no click needed for someone already signed in to identity).
 */
export async function requireAdmin() {
  const s = await adminState();
  if (s.state === "signed-out") redirect("/signin/start");
  if (s.state === "forbidden") forbidden();
  return s;
}

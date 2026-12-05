import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { authMode } from "@/lib/auth-mode";
import { signInAction } from "@/app/actions";
import { signInReturnPath } from "@/lib/return-path";
import { signInLabel } from "@/lib/signup";
import { signInOrigins } from "@/lib/site";
import { SignInNotCompleted } from "../not-completed";

export const metadata: Metadata = { title: "Sign in", robots: { index: false, follow: false } };

type Query = Record<string, string | string[] | undefined>;

/**
 * Knowledge's `pages.signIn` (AUTH-P2-R13 option A). Auth.js sends two kinds of request here:
 *
 *  - `?error=…`: a sign-in that identity refused with a VALID state (Auth.js's OAuthCallbackError, kind "signIn"),
 *    e.g. Back on identity's "no access" page. Shows the same generic page as /auth/denied. Only the presence of
 *    `error` matters; its value is never read or shown.
 *  - `?callbackUrl=…` (GET /api/auth/signin, where a guest is sent for a protected route): one button that starts
 *    the sign-in. The return path is reduced to a path on this site ({@link signInReturnPath}), and the sign-in
 *    action and Auth.js's redirect callback check it again.
 */
export default async function SignInPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  if (query.error !== undefined) return <SignInNotCompleted />;
  const callbackUrl = Array.isArray(query.callbackUrl) ? undefined : query.callbackUrl;
  // app-auth (#481): Knowledge's own sign-in page, same origin.
  if (authMode() === "app-auth")
    redirect(`/login?next=${encodeURIComponent(signInReturnPath(callbackUrl, signInOrigins()))}`);
  return (
    <main className="signin" data-testid="sign-in-start">
      <div className="card">
        <h1>ASafariM Knowledge</h1>
        <p className="muted">Sign in with your ASafariM account to continue.</p>
        <form action={signInAction}>
          <input type="hidden" name="next" value={signInReturnPath(callbackUrl, signInOrigins())} />
          <button type="submit">{signInLabel()}</button>
        </form>
      </div>
    </main>
  );
}

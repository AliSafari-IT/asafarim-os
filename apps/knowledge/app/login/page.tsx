import { SignIn } from "@asafarim/app-auth/react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { authMode } from "@/lib/auth-mode";
import { safeReturnPath } from "@/lib/return-path";

export const metadata: Metadata = { title: "Sign in", robots: { index: false, follow: false } };

type Query = Record<string, string | string[] | undefined>;

/**
 * Knowledge's own sign-in (#481, KNOWLEDGE_AUTH_MODE=app-auth): an e-mail code or a passkey, entirely on this origin
 * (@asafarim/app-auth). With identity sign-in this page hands over to /auth/sign-in.
 */
export default async function LoginPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const next = safeReturnPath(Array.isArray(query.next) ? undefined : query.next);
  if (authMode() !== "app-auth") redirect(`/auth/sign-in?callbackUrl=${encodeURIComponent(next)}`);
  if (await auth()) redirect(next);
  return (
    <main className="signin" data-testid="app-auth-login">
      <div className="card">
        <h1>
          <Link href="/">ASafariM Knowledge</Link>
        </h1>
        <p className="muted">Sign in with an e-mail code or a passkey.</p>
        <SignIn returnTo={next} signInHref="/login" registerHref={`/register?next=${encodeURIComponent(next)}`} />
      </div>
    </main>
  );
}

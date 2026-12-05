import { Register } from "@asafarim/app-auth/react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { authMode } from "@/lib/auth-mode";
import { safeReturnPath } from "@/lib/return-path";

export const metadata: Metadata = { title: "Create an account", robots: { index: false, follow: false } };

type Query = Record<string, string | string[] | undefined>;

/** Knowledge's own registration (#481): an e-mail code on this origin, then an account in Knowledge's database. */
export default async function RegisterPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const next = safeReturnPath(Array.isArray(query.next) ? undefined : query.next);
  if (authMode() !== "app-auth") redirect(`/auth/sign-in?callbackUrl=${encodeURIComponent(next)}`);
  if (await auth()) redirect(next);
  return (
    <main className="signin" data-testid="app-auth-register">
      <div className="card">
        <h1>
          <Link href="/">ASafariM Knowledge</Link>
        </h1>
        <p className="muted">
          Create your Knowledge account with your e-mail address. Then add a passkey under Account.
        </p>
        <Register returnTo={next} signInHref={`/login?next=${encodeURIComponent(next)}`} registerHref="/register" />
      </div>
    </main>
  );
}

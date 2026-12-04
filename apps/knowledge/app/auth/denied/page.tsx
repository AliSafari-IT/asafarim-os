import type { Metadata } from "next";
import Link from "next/link";
import { signInAction } from "@/app/actions";

export const metadata: Metadata = { title: "Sign-in not completed", robots: { index: false, follow: false } };

/**
 * P2c (AUTH-P2-R01 § 4): Auth.js's error page for Knowledge (`pages.error`). Every sign-in that did not finish ends
 * here: refused by identity, cancelled, a missing, mismatched or replayed state, a provider error.
 *
 * Generic on purpose. The page never reads its query: Auth.js's `?error=` is a coarse category anyone can type into
 * a link, so it is no evidence about an account (suspended, not admitted). A specific reason needs identity to send a
 * fixed, validated code through the sign-in transaction itself; until that is built and reviewed (P2c-2), there is
 * none. No session is created on the way here.
 */
export default function SignInDenied() {
  return (
    <main className="signin" data-testid="sign-in-denied">
      <div className="card">
        <h1>Sign-in not completed</h1>
        <p className="muted">
          We couldn&apos;t sign you in to ASafariM Knowledge. If your account should have access, try again, or ask an
          administrator.
        </p>
        <form action={signInAction}>
          <input type="hidden" name="next" value="/" />
          <button type="submit">Try again</button>
        </form>
        <p>
          <Link href="/">Read the published articles</Link>
        </p>
      </div>
    </main>
  );
}

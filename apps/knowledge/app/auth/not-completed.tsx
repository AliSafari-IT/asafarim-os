import Link from "next/link";
import { signInAction } from "@/app/actions";

/**
 * P2c (AUTH-P2-R01 § 4): the one page for a sign-in that did not finish, shown by /auth/denied (Auth.js's
 * `pages.error`) and by /auth/sign-in when Auth.js sends a refusal there (`pages.signIn` with `?error=`).
 *
 * Generic on purpose. It takes nothing from the query: Auth.js's `?error=` is a coarse category anyone can type into
 * a link, so it is no evidence about an account (suspended, not admitted). Identity's own outcome page, before the
 * browser comes back, is where a person is told why. No session is created on the way here.
 */
export function SignInNotCompleted() {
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

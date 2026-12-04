import type { Metadata } from "next";
import { SignInNotCompleted } from "../not-completed";

export const metadata: Metadata = { title: "Sign-in not completed", robots: { index: false, follow: false } };

/**
 * P2c (AUTH-P2-R01 § 4): Auth.js's error page for Knowledge (`pages.error`): a cancelled sign-in, a missing,
 * mismatched or replayed state, a provider error. A refusal with a valid state goes to /auth/sign-in instead
 * (`pages.signIn`), which shows the same page. Generic, and never reads its query: see {@link SignInNotCompleted}.
 */
export default function SignInDenied() {
  return <SignInNotCompleted />;
}

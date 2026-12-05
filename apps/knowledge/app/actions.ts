"use server";

import { ACCESS_COOKIE_NAME } from "@asafarim/app-sdk";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { endSession, startSignIn } from "@/lib/auth";
import { safeReturnPath } from "@/lib/return-path";

export async function signInAction(formData?: FormData) {
  // OIDC: Auth.js redirects to identity itself. app-auth (#481): Knowledge's own /login, on this origin.
  const target = await startSignIn(safeReturnPath(formData?.get("next")));
  if (target) redirect(target);
}

export async function signOutAction() {
  // Drop the gateway's access token with the session. A __Host- cookie is only accepted (or removed)
  // with Secure, Path=/ and no Domain, so it's set expired with exactly those attributes.
  (await cookies()).set(ACCESS_COOKIE_NAME, "", {
    maxAge: 0,
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
  });
  // OIDC: then out of identity too, otherwise "Sign in" goes straight back into the same account without asking.
  // app-auth: the session is revoked in Knowledge's own database; back to the home page.
  redirect(await endSession());
}

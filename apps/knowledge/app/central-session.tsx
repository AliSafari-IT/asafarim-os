"use client";

import { CentralSession } from "@asafarim/app-sdk/react";
import { usePathname } from "next/navigation";

/**
 * Knowledge's central-session probe (AUTH-P2-R13: an app-aware policy, not a global one). On its own sign-in outcome
 * pages (/auth/denied, /auth/sign-in) the probe never starts a sign-in; it records the tab's one attempt instead, so a
 * refused sign-in, whether the button or the probe started it, is not followed by an automatic second round trip.
 */
export function KnowledgeCentralSession(props: {
  issuer: string;
  clientId: string;
  signIn: (form: FormData) => Promise<void>;
}) {
  const pathname = usePathname() ?? "";
  return <CentralSession {...props} autoSignIn={!pathname.startsWith("/auth/")} />;
}

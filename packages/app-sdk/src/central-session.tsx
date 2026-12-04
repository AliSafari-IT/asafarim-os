"use client";

import { useEffect } from "react";

/**
 * A status probe is never authorization. Only the server's validated OIDC session can grant app access.
 *
 * `autoSignIn` (default true): whether this page may start the tab's one automatic sign-in. An app passes false on its
 * explicit sign-in outcome pages: there the probe records the central session as already tried in this tab instead,
 * so a refusal the person started with the app's own button is not followed by an automatic second attempt, on that
 * page or the next. Everything else (signed-out reload, outage handling) is unchanged.
 */
export function CentralSession({
  issuer,
  clientId,
  signIn,
  autoSignIn = true,
}: {
  issuer: string;
  clientId: string;
  signIn: (form: FormData) => Promise<void>;
  autoSignIn?: boolean;
}) {
  useEffect(() => {
    let stopped = false;
    let busy = false;
    const key = `asafarim-sso:${clientId}`;
    async function check() {
      if (busy || stopped || document.visibilityState === "hidden") return;
      busy = true;
      try {
        const response = await fetch(
          `${issuer.replace(/\/$/, "")}/sso/session?client_id=${encodeURIComponent(clientId)}`,
          {
            credentials: "include",
            cache: "no-store",
            signal: AbortSignal.timeout(5000),
          },
        );
        if (!response.ok) return;
        const central = (await response.json()) as { signedIn?: boolean; sessionKey?: string };
        const localResponse = await fetch("/api/auth/session", {
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        });
        if (!localResponse.ok || stopped) return;
        // Auth.js answers `null` (not `{}`) when nobody is signed in to this app.
        const local = (await localResponse.json()) as { user?: unknown; error?: string } | null;
        if (local?.error) return; // Outage: do not create a login loop or discard the session.
        if (!central.signedIn) {
          sessionStorage.removeItem(key);
          // Protected server requests already reject the ended session. Update an open tab that still shows it,
          // but only once the server agrees: while this app's session is valid, a reload would render the same
          // page again, and a probe that cannot see Identity's cookie (another site in development) would make
          // every check reload the tab.
          if (!local?.user && document.querySelector('[data-asafarim-session="active"]')) location.reload();
          return;
        }
        if (local?.user) {
          sessionStorage.removeItem(key);
          return;
        }
        if (typeof central.sessionKey !== "string" || sessionStorage.getItem(key) === central.sessionKey) return;
        // Once per central browser session per tab, including denied admission/cancelled OIDC.
        sessionStorage.setItem(key, central.sessionKey);
        if (!autoSignIn) return;
        const form = new FormData();
        form.set("next", location.pathname + location.search);
        await signIn(form);
      } catch {
        /* Offline / denied CORS / storage unavailable: the visible Sign in button remains usable. */
      } finally {
        busy = false;
      }
    }
    void check();
    const timer = setInterval(() => void check(), 30_000);
    const onFocus = () => void check();
    window.addEventListener("pageshow", onFocus);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("pageshow", onFocus);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [issuer, clientId, signIn, autoSignIn]);
  return null;
}

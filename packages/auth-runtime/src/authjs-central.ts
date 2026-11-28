/** Auth.js handles the OIDC exchange; the shared runtime owns subsequent session validity and refresh. */
import { asafarimAuthConfig, IDENTITY_SESSION_SECONDS, SESSION_COOKIE_NAME, type AuthConfigOptions } from "./authjs.js";
import { IdentityUnavailableError, StoreUnavailableError } from "./errors.js";
import type { SessionRuntime } from "./session.js";

/** Also isolate clients served on different localhost ports (cookies do not distinguish ports). */
export const centralSessionCookieName = (clientId: string) => `${SESSION_COOKIE_NAME}.${encodeURIComponent(clientId)}`;

export function centralAuthConfig(opts: AuthConfigOptions, runtime: () => SessionRuntime) {
  const base = asafarimAuthConfig(opts);
  return {
    ...base,
    cookies: {
      ...base.cookies,
      sessionToken: { ...base.cookies.sessionToken, name: centralSessionCookieName(opts.clientId) },
    },
    providers: base.providers.map((p) => ({
      ...p,
      authorization: {
        params: {
          scope: "openid email profile roles offline_access",
          prompt: "consent",
          max_age: opts.sessionMaxAgeSeconds ?? IDENTITY_SESSION_SECONDS,
        },
      },
    })),
    callbacks: {
      ...base.callbacks,
      async jwt({
        token,
        profile,
        account,
      }: {
        token: Record<string, unknown>;
        profile?: {
          sub?: string | null;
          roles?: unknown;
          iss?: string;
          auth_time?: number;
          iat?: number;
          sid?: string;
          email?: string | null;
        };
        account?: {
          id_token?: string | null;
          access_token?: string;
          refresh_token?: string;
          expires_at?: number;
          expires_in?: number;
        } | null;
      }) {
        const t = base.callbacks.jwt({ token, profile, account });
        if (!t) return null;
        // Pre-migration cookies cannot become trusted central sessions without an OIDC exchange.
        if (!account && typeof t.centralSessionId !== "string") return null;
        try {
          if (account) {
            if (
              !profile?.sub ||
              profile.iss !== opts.issuer.replace(/\/$/, "") ||
              !account.access_token ||
              typeof profile.auth_time !== "number" ||
              typeof profile.iat !== "number"
            )
              return null;
            const adopted = await runtime().adopt(
              {
                identityKey: { iss: profile.iss, sub: profile.sub },
                authTime: profile.auth_time,
                issuedAt: profile.iat,
                ...(profile.sid ? { sid: profile.sid } : {}),
                ...(profile.email ? { emailHint: profile.email } : {}),
                accessToken: account.access_token,
                ...(account.refresh_token ? { refreshToken: account.refresh_token } : {}),
                expiresIn: account.expires_at
                  ? account.expires_at - Math.floor(Date.now() / 1000)
                  : (account.expires_in ?? 0),
              },
              typeof t.centralSessionId === "string" ? t.centralSessionId : undefined,
            );
            t.centralSessionId = adopted.sessionId;
          }
          const current = await runtime().current(t.centralSessionId as string);
          if (!current || current.view.identityKey.sub !== t.sub) return null;
          delete t.centralUnavailable;
          return t;
        } catch (err) {
          if (!(err instanceof IdentityUnavailableError || err instanceof StoreUnavailableError)) throw err;
          // Keep the encrypted cookie during an outage, but expose no authenticated user.
          t.centralUnavailable = true;
          return t;
        }
      },
      session<S extends { user?: object | null }>({
        session,
        token,
      }: {
        session: S;
        token: Record<string, unknown>;
      }): S {
        if (token.centralUnavailable) {
          return { ...session, user: undefined, error: "IdentityUnavailable" };
        }
        return base.callbacks.session({ session, token });
      },
    },
    events: {
      async signOut(message: { token?: Record<string, unknown> | null; session?: unknown }) {
        if (typeof message.token?.centralSessionId === "string") {
          try {
            await runtime().logoutLocal(message.token.centralSessionId);
          } catch (err) {
            // The action must still reach central logout if the app-session store is unavailable.
            if (!(err instanceof StoreUnavailableError)) throw err;
          }
        }
      },
    },
  };
}

/** Server guards must distinguish an unavailable Identity from a signed-out visitor. */
export function centralAuth<A extends () => Promise<unknown>>(read: A) {
  return async (): Promise<Awaited<ReturnType<A>>> => {
    const session = await read();
    if (session && typeof session === "object" && "error" in session && session.error === "IdentityUnavailable")
      throw new IdentityUnavailableError();
    return session as Awaited<ReturnType<A>>;
  };
}

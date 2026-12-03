/** OS server integration: separate encrypted app-session storage, never Identity's private Redis. */
import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import { centralAuthConfig, centralBackchannelLogoutHandler } from "@asafarim/auth-runtime/authjs-central";
import { IDENTITY_SESSION_SECONDS, type AuthConfigOptions } from "@asafarim/auth-runtime/authjs";
import { createOidcClient } from "@asafarim/auth-runtime/oidc";
import { createSessionRuntime, type SessionRuntime } from "@asafarim/auth-runtime/session";
import { createRedisStore } from "@asafarim/auth-runtime/stores/redis";
export { centralAuth, centralSessionCookieName } from "@asafarim/auth-runtime/authjs-central";

/**
 * The Auth.js config AND the back-channel logout handler of an OS app, over ONE lazily created runtime: the handler
 * writes revocations to the same encrypted store, prefix (`central-auth:<clientId>`), client and bounds the app's
 * sessions use (AUTH-P2-R01 § 3). Mount `backchannelLogout` at the `backchannel_logout_uri` the app's client registers
 * with identity (for example `app/api/auth/backchannel-logout/route.ts`) and export it for EVERY method (POST, GET,
 * HEAD, PUT, PATCH, DELETE, OPTIONS): otherwise Next.js answers OPTIONS itself and HEAD from GET, not the handler's 405.
 */
export function asafarimCentralAuth(opts: AuthConfigOptions & { origin: string }) {
  let instance: SessionRuntime | undefined;
  const runtime = () => {
    if (instance) return instance;
    const url = process.env.AUTH_SESSION_REDIS_URL;
    if (!url || !opts.secret) throw new Error("Central session storage is not configured");
    const redis = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 3000 });
    // No connection details/tokens in logs. Store errors are translated by the shared runtime.
    redis.on("error", () => {});
    const store = createRedisStore({
      redis,
      secret: createHash("sha256").update(opts.secret).digest(),
      prefix: `central-auth:${opts.clientId}`,
    });
    const oidc = createOidcClient({
      issuer: opts.issuer,
      clientId: opts.clientId,
      clientSecret: opts.clientSecret,
      redirectUri: `${opts.origin}/api/auth/callback/asafarim`,
      allowInsecureHttp: new URL(opts.issuer).protocol === "http:",
    });
    instance = createSessionRuntime({
      origin: opts.origin,
      oidc,
      store,
      flows: store,
      bounds: {
        absoluteMs: (opts.sessionMaxAgeSeconds ?? IDENTITY_SESSION_SECONDS) * 1000,
        idleMs: null,
        freshMs: 300_000,
        revalidateMs: 1,
      },
    });
    return instance;
  };
  return {
    config: centralAuthConfig(opts, runtime),
    backchannelLogout: centralBackchannelLogoutHandler(runtime),
  };
}

/** The Auth.js config alone (unchanged contract for apps without a back-channel route). */
export function asafarimCentralAuthConfig(opts: AuthConfigOptions & { origin: string }) {
  return asafarimCentralAuth(opts).config;
}

/**
 * #443 against the REAL identity provider: `hooks.refreshAuthorization` fed by oidc-provider's userinfo for the
 * session's access token (createProvider + Postgres + Redis + real HTTP, the runtime's plain Node adapter as the app).
 *
 * The roles here are core/identity's OWN local-mode roles (`identity.admin`, from `principals.is_admin`): the only role a
 * local principal has. They stand in for "a role the provider asserts" to prove the mechanism end to end. They are NOT
 * Testora's platform roles; mapping local identities to those needs the D1 identity/grant decision (#339, AUTH-P1-R01).
 *
 * What is NOT real (as in the other auth-runtime integration files): the mail transport (CapturingMailer); the
 * provider's back-channel fetch is a passthrough without the loopback SSRF guard; the app transport can be switched
 * "down"; the runtime's clock is real time plus an offset the test moves, the provider keeps real time.
 *
 * Needs IDENTITY_TEST_REDIS_URL and IDENTITY_TEST_DATABASE_URL (CI sets both; under CI a missing one is a failure).
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createNodeAuth, type NodeAuth } from "@asafarim/auth-runtime/node";
import { createRedisStore } from "@asafarim/auth-runtime/stores/redis";
import { rolesClaim } from "@asafarim/auth-runtime";
import { Redis } from "ioredis";
import { exportJWK, generateKeyPair } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisAuthSessions, RedisEphemeral, RedisLoginFlows } from "../src/auth-session.ts";
import { admissionPolicies, appLinks, loadClients } from "../src/clients.ts";
import { createLogger } from "../src/log.ts";
import { RedisOtpChallenges, RedisRateLimiter } from "../src/otp.ts";
import { createProvider, endBrowserSession } from "../src/provider.ts";
import { KEY_PREFIX, endSessionsOfAccount, redisAdapterFactory } from "../src/redis-adapter.ts";
import { notifySessionLogout } from "../src/logout.ts";
import { createSignIn } from "../src/sign-in.ts";
import { PgIdentityStore, PrincipalAccounts } from "../src/store.ts";
import { CapturingMailer, CapturingSender, FakeGoogle } from "./fakes.ts";

const REDIS_URL = process.env.IDENTITY_TEST_REDIS_URL;
const DATABASE_URL = process.env.IDENTITY_TEST_DATABASE_URL;
const CONFIGURED = Boolean(REDIS_URL && DATABASE_URL);
if (process.env.CI && !CONFIGURED)
  throw new Error("IDENTITY_TEST_REDIS_URL and IDENTITY_TEST_DATABASE_URL must be set in CI");

/** Logical Redis DB 9: the external file uses 10, auth-runtime.integration 11, the other identity files 12 to 15. */
function redisDb9(url: string) {
  const u = new URL(url);
  u.pathname = "/9";
  return u.href;
}

const SECRET = randomBytes(32).toString("base64url");
const STORE_SECRET = randomBytes(32).toString("base64url");
const ADMIN = "authz-admin@example.test";
const APP = "authzapp";
const COOKIE = "__Host-asafarim.sid";
const REVALIDATE_MS = 60_000;

class Jar {
  private readonly cookies = new Map<string, string>();
  take(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i);
      const value = pair!.slice(i + 1);
      if (!value || /max-age=0/i.test(c) || /expires=Thu, 01 Jan 1970/i.test(c)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  get(name: string) {
    return this.cookies.get(name);
  }
}

describe.skipIf(!CONFIGURED)("#443 authorization refresh against the real provider", { timeout: 60_000 }, () => {
  const dbName = `identity_authz_${randomBytes(4).toString("hex")}`;
  let admin: pg.Pool;
  let db: pg.Pool;
  let redis: Redis;
  let store: PgIdentityStore;
  let op: Server;
  let issuer = "";
  let adminId = "";
  let app: { base: string; server: Server; auth: NodeAuth };
  const mailer = new CapturingMailer();
  const clock = { offset: 0, now: () => Date.now() + clock.offset };
  const transport = { down: false, tokenRequests: 0, userinfoRequests: 0 };
  const backchannelSent: { url: string; body: string; status?: number }[] = [];
  let liveness = 0;

  const appFetch: typeof fetch = async (input, init) => {
    if (transport.down) throw new TypeError("fetch failed");
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/token")) transport.tokenRequests++;
    if (url.endsWith("/me")) transport.userinfoRequests++;
    return fetch(input, init);
  };

  function handler(req: IncomingMessage, res: ServerResponse) {
    app.auth.handle(req, res).then(
      async (handled) => {
        if (handled) return;
        const url = new URL(req.url ?? "/", app.base);
        if (url.pathname === "/guarded" || url.pathname === "/page") {
          try {
            const h = await app.auth.require(req, url.pathname === "/guarded" ? { policy: "admin" } : {});
            const roles = (h.view.authz as { roles?: string[] } | undefined)?.roles ?? [];
            res.writeHead(200).end(JSON.stringify(roles));
          } catch (e) {
            const err = e as { status?: number; code?: string };
            res.writeHead(err.status ?? 500).end(err.code ?? "error");
          }
          return;
        }
        res.writeHead(200, { "content-type": "text/plain" }).end("page");
      },
      () => res.writeHead(500).end(),
    );
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const u = new URL(DATABASE_URL!);
    u.pathname = `/${dbName}`;
    store = new PgIdentityStore(u.href);
    await store.migrate();
    db = new pg.Pool({ connectionString: u.href, max: 2 });
    db.on("error", () => undefined);
    redis = new Redis(redisDb9(REDIS_URL!));
    await redis.flushdb();
    await store.bootstrapAdmin([{ method: "email", identifier: ADMIN }]);
    adminId = (await store.connections()).find((c) => c.label === ADMIN)!.principalId;

    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, "localhost", r));
    app = {
      base: `http://localhost:${(server.address() as AddressInfo).port}`,
      server,
      auth: undefined as unknown as NodeAuth,
    };

    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const signing = { ...(await exportJWK(privateKey)), kid: "k1", alg: "ES256", use: "sig" };
    op = createServer();
    await new Promise<void>((r) => op.listen(0, "localhost", r));
    issuer = `http://localhost:${(op.address() as AddressInfo).port}`;

    const file = {
      clients: [
        {
          client_id: APP,
          name: "Authorization test app",
          primary_domain: "authz.example",
          redirect_uris: [`${app.base}/auth/callback`],
          post_logout_redirect_uris: [`${app.base}/`],
          backchannel_logout_uri: `${app.base}/auth/backchannel-logout`,
          client_secret_env: "AUTHZ_SECRET",
          admission: "public" as const,
        },
      ],
    };
    const policies = admissionPolicies(file);
    const log = createLogger((l) => process.env.IDENTITY_TEST_LOG && console.log(l));
    const late: { provider?: ReturnType<typeof createProvider> } = {};
    const signIn = createSignIn({
      issuer,
      homeUrl: `${app.base}/`,
      apps: appLinks(file),
      admission: policies,
      otpSecret: "o".repeat(40),
      email: { mailer, dailyLimit: 10_000 },
      sms: { sender: new CapturingSender(), allowedPrefixes: ["+32"], dailyLimit: 1000 },
      google: new FakeGoogle(),
      ephemeral: new RedisEphemeral(redis),
      store,
      challenges: new RedisOtpChallenges(redis),
      limits: new RedisRateLimiter(redis),
      sessions: new RedisAuthSessions(redis),
      flows: new RedisLoginFlows(redis),
      endProviderSessions: (id) =>
        endSessionsOfAccount(redis, id, async (ended) => {
          if (late.provider) await notifySessionLogout(late.provider, ended, log);
        }),
      endBrowserProviderSession: async (ctx) => {
        if (late.provider) await endBrowserSession(late.provider, ctx);
      },
      log,
    });
    const provider = createProvider({
      issuer,
      jwks: { keys: [signing] },
      cookieKeys: [randomBytes(32).toString("hex")],
      clients: loadClients(file, { AUTHZ_SECRET: SECRET }, { allowLocalhost: true }),
      admission: policies,
      loginMethod: "local",
      signIn,
      trustProxy: false,
      adapter: redisAdapterFactory(redis),
      accounts: new PrincipalAccounts(store),
      readiness: async () => ({ redis: true, database: true }),
      // PURE PASSTHROUGH: oidc-provider's SSRF guard refuses loopback back-channel targets by default.
      testOnlyFetch: async (url, options) => {
        const entry: { url: string; body: string; status?: number } = {
          url: String(url),
          body: typeof options?.body === "string" ? options.body : String(options?.body ?? ""),
        };
        backchannelSent.push(entry);
        try {
          const { dispatcher: _guard, ...forwarded } = (options ?? {}) as RequestInit & { dispatcher?: unknown };
          void _guard;
          const res = await fetch(url, forwarded);
          entry.status = res.status;
          return res;
        } catch (error) {
          entry.status = 0;
          throw error;
        }
      },
      log,
    });
    late.provider = provider;
    op.on("request", provider.callback());

    const s = createRedisStore({ redis, secret: STORE_SECRET, prefix: `authz-${APP}` });
    app.auth = createNodeAuth({
      issuer,
      clientId: APP,
      clientSecret: SECRET,
      origin: app.base,
      allowInsecureHttp: true,
      fetch: appFetch,
      scope: ["openid", "email", "profile", "roles", "offline_access"],
      postLogoutRedirectUri: `${app.base}/`,
      store: s,
      flows: s,
      bounds: { absoluteMs: 12 * 3600_000, idleMs: 30 * 60_000, freshMs: 5 * 60_000, revalidateMs: REVALIDATE_MS },
      policies: ["admin"],
      hooks: {
        refreshAuthorization: async ({ claims }) => ({ roles: rolesClaim(claims) }),
        authorize: async (session, policy) =>
          policy === "access" ||
          (policy === "admin" &&
            ((session.authz as { roles?: string[] } | undefined)?.roles ?? []).includes("identity.admin")),
        revalidate: async () => {
          liveness++;
          return { active: true };
        },
      },
      deps: { now: clock.now },
    });
  });

  afterAll(async () => {
    op?.closeAllConnections?.();
    op?.close();
    app?.server.closeAllConnections?.();
    app?.server.close();
    await redis?.flushdb();
    await redis?.quit();
    await store?.close();
    await db?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  // ---- browser helpers ---------------------------------------------------------------------------------------------

  async function get(url: string, jar: Jar) {
    const res = await fetch(url, { redirect: "manual", headers: { cookie: jar.header() } });
    jar.take(res);
    return res;
  }
  async function post(url: string, jar: Jar, form: Record<string, string>) {
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      headers: { cookie: jar.header(), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    });
    jar.take(res);
    return res;
  }
  const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const refreshOf = (html: string) => /content="0;url=([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");

  /**
   * Start at the app, sign in with an e-mail code at the provider, and stop at the app's callback URL WITHOUT
   * visiting it, so a test can tamper with it or replay it. Returns the jars and the callback URL.
   */
  async function toCallback(email: string) {
    const opJar = new Jar();
    const appJar = new Jar();
    const start = await get(`${app.base}/auth/start?return=%2Fguarded`, appJar);
    expect(start.status, "start").toBe(303);
    let res = await get(start.headers.get("location")!, opJar);
    let loginUrl: string | undefined;
    for (let i = 0; i < 12 && !loginUrl; i++) {
      const loc = res.headers.get("location");
      if (!loc) break;
      const next = new URL(loc, issuer);
      if (next.pathname === "/login" && next.searchParams.has("uid")) loginUrl = next.href;
      else res = await get(next.href, opJar);
    }
    expect(loginUrl, "the provider shows its login page").toBeDefined();
    await redis.del(...(await redis.keys(`${KEY_PREFIX}sms-*`)), "none");
    const page = await get(loginUrl!, opJar);
    const csrf = csrfOf(await page.text());
    const started = await post(`${issuer}/login/start`, opJar, { csrf, via: "email", identifier: email });
    expect(started.status, "code sent").toBe(303);
    const verified = await post(`${issuer}/login/verify`, opJar, { csrf, code: mailer.lastCode(email) });
    let location =
      verified.status === 200 ? refreshOf(await verified.text()) : (verified.headers.get("location") ?? undefined);
    for (let i = 0; i < 10 && location; i++) {
      const next = new URL(location, issuer);
      if (next.href.startsWith(`${app.base}/auth/callback`)) return { opJar, appJar, callback: next };
      const r = await get(next.href, opJar);
      location = r.headers.get("location") ?? undefined;
    }
    throw new Error("the provider never sent the browser to the app's callback");
  }

  async function signIn(email: string) {
    const r = await toCallback(email);
    const final = await get(r.callback.href, r.appJar);
    return { ...r, final };
  }

  const guarded = (jar: Jar) => get(`${app.base}/guarded`, jar);
  const page = (jar: Jar) => get(`${app.base}/page`, jar);
  const setAdmin = (on: boolean) => db.query("UPDATE principals SET is_admin = $2 WHERE id = $1", [adminId, on]);

  // ---- tests ---------------------------------------------------------------------------------------------------------

  it("initialization: the first protected request is decided on roles the provider has just answered (no blind interval)", async () => {
    clock.offset = 0;
    await setAdmin(true);
    const r = await signIn(ADMIN);
    expect(r.final.status).toBe(303);
    const before = transport.userinfoRequests;
    const res = await guarded(r.appJar);
    expect(res.status).toBe(200);
    expect(JSON.parse(await res.text())).toEqual(["identity.admin"]);
    expect(transport.userinfoRequests - before).toBe(1);
  });

  it("A1 role removed while the account stays active: allowed inside revalidateMs, refused (403) after it; the session and ordinary access remain", async () => {
    clock.offset = 0;
    await setAdmin(true);
    const r = await signIn(ADMIN);
    expect((await guarded(r.appJar)).status).toBe(200);
    await setAdmin(false);
    clock.offset += REVALIDATE_MS - 5_000;
    expect((await guarded(r.appJar)).status, "inside the documented window").toBe(200);
    clock.offset += 5_001;
    const denied = await guarded(r.appJar);
    expect(denied.status).toBe(403);
    const ordinary = await page(r.appJar);
    expect(ordinary.status).toBe(200);
    expect(JSON.parse(await ordinary.text())).toEqual([]);
    // The account is still active at identity: the session continues.
    expect(r.appJar.get(COOKIE)).toBeTruthy();
  });

  it("A2 role granted while signed in: appears after one revalidation, without a new sign-in", async () => {
    clock.offset = 0;
    await setAdmin(false);
    const r = await signIn(ADMIN);
    expect((await guarded(r.appJar)).status).toBe(403);
    await setAdmin(true);
    clock.offset += REVALIDATE_MS + 1;
    expect((await guarded(r.appJar)).status).toBe(200);
  });

  it("role removal coincident with an access-token refresh: one request refreshes the token and applies the removal", async () => {
    clock.offset = 0;
    await setAdmin(true);
    const r = await signIn(ADMIN);
    expect((await guarded(r.appJar)).status).toBe(200);
    await setAdmin(false);
    const tokens = transport.tokenRequests;
    clock.offset += 11 * 60_000; // past the 600 s access token AND the authorization window
    expect((await guarded(r.appJar)).status).toBe(403);
    expect(transport.tokenRequests).toBeGreaterThan(tokens);
    expect((await page(r.appJar)).status).toBe(200);
  });

  it("A3 identity outage during the check: denied (503), session kept; back up, the current roles apply", async () => {
    clock.offset = 0;
    await setAdmin(true);
    const r = await signIn(ADMIN);
    expect((await guarded(r.appJar)).status).toBe(200);
    clock.offset += REVALIDATE_MS + 1;
    transport.down = true;
    try {
      expect((await guarded(r.appJar)).status).toBe(503);
      expect((await page(r.appJar)).status).toBe(503);
    } finally {
      transport.down = false;
    }
    expect((await guarded(r.appJar)).status).toBe(200);
  });

  it("suspension at identity ends the session at the next check (the provider rejects userinfo)", async () => {
    clock.offset = 0;
    await setAdmin(true);
    const r = await signIn(ADMIN);
    expect((await guarded(r.appJar)).status).toBe(200);
    await db.query("UPDATE connections SET status = 'revoked', revoked_at = now() WHERE principal_id = $1", [adminId]);
    try {
      clock.offset += REVALIDATE_MS + 1;
      expect((await page(r.appJar)).status).toBe(401);
    } finally {
      await db.query("UPDATE connections SET status = 'active', revoked_at = NULL WHERE principal_id = $1", [adminId]);
    }
  });

  it("the per-request liveness hook still runs on every request between authorization checks", async () => {
    clock.offset = 0;
    await setAdmin(true);
    const r = await signIn(ADMIN);
    await page(r.appJar);
    const before = liveness;
    const calls = transport.userinfoRequests;
    for (let i = 0; i < 4; i++) {
      clock.offset += 1000;
      expect((await page(r.appJar)).status).toBe(200);
    }
    expect(liveness - before).toBe(4);
    expect(transport.userinfoRequests - calls).toBe(0);
  });
});

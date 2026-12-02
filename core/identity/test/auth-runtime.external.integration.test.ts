/**
 * The PACKED @asafarim/auth-runtime, installed outside the workspace, against the REAL identity provider (#441).
 *
 * `packages/auth-runtime/scripts/external-fixture.mjs` builds and packs the package and installs the tarball with plain
 * `npm` into a temporary directory outside this repository (no workspace links, no OS source, its own jose and
 * openid-client from the registry). This file loads the runtime FROM THAT INSTALL by its resolved file path and drives it
 * like a consumer app against `createProvider` (oidc-provider), the real sign-in routes, Postgres, Redis and real HTTP.
 * The workspace copy of the runtime is not imported at all (type-only imports are erased).
 *
 * What is NOT real, said plainly (the same stand-ins as auth-runtime.integration.test.ts):
 *  - the mail transport (CapturingMailer: the e-mail code is read from the captured message);
 *  - the provider's back-channel fetch is a PASSTHROUGH that drops only oidc-provider's loopback SSRF guard; the logout
 *    tokens are produced and signed by oidc-provider;
 *  - the app's transport can be switched "down" to simulate an identity outage;
 *  - the runtime's clock is real time plus an offset the test moves; the provider keeps real time. Since P1d
 *    (AUTH-P1-R09 F2) createNodeAuth passes that clock to the adapter's jose checks too (the ID token's extra signature
 *    check and the whole logout-token check), so an offset is a real app/provider skew for them. openid-client's own
 *    code-exchange checks (exp, nbf, auth_time + max_age) always read the wall clock, which here IS the provider's.
 *
 * Needs IDENTITY_TEST_REDIS_URL and IDENTITY_TEST_DATABASE_URL (CI sets both; under CI a missing one is a failure), and the
 * npm registry to build the fixture. AUTH_RUNTIME_FIXTURE_DIR reuses a fixture made with `external-fixture.mjs --keep`.
 */
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as NodeModule from "@asafarim/auth-runtime/node";
import type * as RedisStoreModule from "@asafarim/auth-runtime/stores/redis";
import type * as CoreModule from "@asafarim/auth-runtime";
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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const fixtureScript = path.join(repoRoot, "packages", "auth-runtime", "scripts", "external-fixture.mjs");

/** Logical Redis DB 10: auth-runtime.integration uses 11, the other identity integration files 12 to 15. */
function redisDb10(url: string) {
  const u = new URL(url);
  u.pathname = "/10";
  return u.href;
}

const SECRET = randomBytes(32).toString("base64url");
const STORE_SECRET = randomBytes(32).toString("base64url");
const ADMIN = "ext-admin@example.test";
const APP = "extapp";
const COOKIE = "__Host-asafarim.sid";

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

describe.skipIf(!CONFIGURED)(
  "packed auth-runtime, installed outside the workspace, against the real provider",
  { timeout: 60_000 },
  () => {
    let fixture: { dir: string; packageDir: string; version: string; remove?: () => void };
    let rt: { node: typeof NodeModule; redisStore: typeof RedisStoreModule; core: typeof CoreModule };
    const resolved: Record<string, string> = {};

    const dbName = `identity_ext_${randomBytes(4).toString("hex")}`;
    let admin: pg.Pool;
    let db: pg.Pool;
    let redis: Redis;
    let store: PgIdentityStore;
    let op: Server;
    let issuer = "";
    let app: { base: string; server: Server; auth: NodeModule.NodeAuth };
    const mailer = new CapturingMailer();
    const clock = { offset: 0, now: () => Date.now() + clock.offset };
    const transport = { down: false, tokenRequests: 0 };
    const backchannelSent: { url: string; body: string; status?: number }[] = [];
    const logLines: string[] = [];
    const auditLines: string[] = [];

    /** Load one subpath from the installed fixture by its resolved file path, recording where it came from. */
    async function load<T>(subpath: string): Promise<T> {
      const req = createRequire(path.join(fixture.dir, "package.json"));
      const file = req.resolve(`@asafarim/auth-runtime${subpath}`);
      resolved[subpath || "."] = realpathSync(file);
      return (await import(pathToFileURL(file).href)) as T;
    }

    const appFetch: typeof fetch = async (input, init) => {
      if (transport.down) throw new TypeError("fetch failed");
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/token")) transport.tokenRequests++;
      return fetch(input, init);
    };

    function handler(req: IncomingMessage, res: ServerResponse) {
      app.auth.handle(req, res).then(
        async (handled) => {
          if (handled) return;
          const url = new URL(req.url ?? "/", app.base);
          if (url.pathname === "/guarded") {
            try {
              const h = await app.auth.require(req, { policy: "member" });
              res.writeHead(200).end(`ok ${h.view.identityKey.sub}`);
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
      if (process.env.AUTH_RUNTIME_FIXTURE_DIR) {
        const dir = process.env.AUTH_RUNTIME_FIXTURE_DIR;
        fixture = { dir, packageDir: path.join(dir, "node_modules", "@asafarim", "auth-runtime"), version: "" };
      } else {
        const mod = (await import(pathToFileURL(fixtureScript).href)) as {
          createExternalFixture: (o?: { build?: boolean }) => {
            dir: string;
            packageDir: string;
            version: string;
            remove: () => void;
          };
        };
        // turbo's ^build already built auth-runtime's dist/ (identity depends on it); pack that, do not rebuild it.
        fixture = mod.createExternalFixture({ build: false });
      }
      rt = {
        node: await load<typeof NodeModule>("/node"),
        redisStore: await load<typeof RedisStoreModule>("/stores/redis"),
        core: await load<typeof CoreModule>(""),
      };

      admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
      await admin.query(`CREATE DATABASE ${dbName}`);
      const u = new URL(DATABASE_URL!);
      u.pathname = `/${dbName}`;
      store = new PgIdentityStore(u.href);
      await store.migrate();
      db = new pg.Pool({ connectionString: u.href, max: 2 });
      db.on("error", () => undefined);
      redis = new Redis(redisDb10(REDIS_URL!));
      await redis.flushdb();
      await store.bootstrapAdmin([{ method: "email", identifier: ADMIN }]);

      const server = createServer(handler);
      await new Promise<void>((r) => server.listen(0, "localhost", r));
      app = {
        base: `http://localhost:${(server.address() as AddressInfo).port}`,
        server,
        auth: undefined as unknown as NodeModule.NodeAuth,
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
            name: "External fixture app",
            primary_domain: "ext.example",
            redirect_uris: [`${app.base}/auth/callback`],
            post_logout_redirect_uris: [`${app.base}/`],
            backchannel_logout_uri: `${app.base}/auth/backchannel-logout`,
            client_secret_env: "EXT_SECRET",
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
        clients: loadClients(file, { EXT_SECRET: SECRET }, { allowLocalhost: true }),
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

      const s = rt.redisStore.createRedisStore({ redis, secret: STORE_SECRET, prefix: `ext-${APP}` });
      app.auth = rt.node.createNodeAuth({
        issuer,
        clientId: APP,
        clientSecret: SECRET,
        origin: app.base,
        allowInsecureHttp: true,
        fetch: appFetch,
        postLogoutRedirectUri: `${app.base}/`,
        store: s,
        flows: s,
        bounds: { absoluteMs: 12 * 3600_000, idleMs: 30 * 60_000, freshMs: 5 * 60_000, revalidateMs: 60_000 },
        policies: ["member"],
        hooks: { authorize: async (_session, policy) => policy === "access" || policy === "member" },
        deps: {
          now: clock.now,
          log: (l) => logLines.push(JSON.stringify(l)),
          audit: (e, d) => auditLines.push(JSON.stringify([e, d])),
        },
      });
    }, 240_000); // the fixture build: tsc, pnpm pack, npm install from the registry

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
      fixture?.remove?.();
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
    async function until(cond: () => boolean, what: string, ms = 8000) {
      const end = Date.now() + ms;
      while (!cond()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    }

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

    // ---- tests ---------------------------------------------------------------------------------------------------------

    it("0. the runtime under test is the installed tarball: every module resolved inside the fixture, outside the repository", () => {
      expect(Object.keys(resolved).sort()).toEqual([".", "/node", "/stores/redis"]);
      const fixtureDir = realpathSync(fixture.dir);
      for (const [sub, file] of Object.entries(resolved)) {
        expect(path.relative(fixtureDir, file).startsWith(".."), `${sub} is inside the fixture`).toBe(false);
        expect(path.relative(realpathSync(repoRoot), file).startsWith(".."), `${sub} is outside the repo`).toBe(true);
      }
      // Its own OIDC libraries, from the fixture's node_modules, not the workspace's.
      const req = createRequire(resolved["/node"]!);
      for (const dep of ["openid-client", "jose"]) {
        const depFile = realpathSync(req.resolve(dep));
        expect(path.relative(fixtureDir, depFile).startsWith(".."), `${dep} from the fixture`).toBe(false);
      }
    });

    it("1. sign-in: the real provider authenticates an e-mail code; the installed runtime validates the tokens, opens a host-only opaque session and serves a guarded route", async () => {
      const email = "ext-1@example.test";
      const r = await signIn(email);
      expect(r.final.status).toBe(303);
      expect(r.final.headers.get("location")).toBe(`${app.base}/guarded`);
      const set = r.final.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`))!;
      expect(set).toMatch(
        /^__Host-asafarim\.sid=[A-Za-z0-9_-]{43}; Max-Age=\d+; Path=\/; Secure; HttpOnly; SameSite=Lax$/,
      );

      const res = await guarded(r.appJar);
      expect(res.status).toBe(200);
      const principal = (
        await db.query("SELECT principal_id FROM identities WHERE method = 'email' AND identifier = $1", [email])
      ).rows[0].principal_id as string;
      expect(await res.text()).toBe(`ok ${principal}`);

      // Tokens stay on the server: nothing JWT-shaped in the cookie, and no access token in logs or audit lines.
      expect(r.appJar.get(COOKIE)).not.toMatch(/^eyJ/);
      const h = await app.auth.current(new Request(app.base, { headers: { cookie: r.appJar.header() } }), {
        touch: false,
      });
      expect(h).not.toBeNull();
      expect(h!.view.identityKey).toEqual({ iss: issuer, sub: principal });
      const access = h!.accessToken();
      expect([logLines.join("\n"), auditLines.join("\n")].join("\n")).not.toContain(access);
    });

    it("2. callback attacks: a tampered state is refused and opens no session; a replayed authorization code is refused", async () => {
      const r = await toCallback("ext-2@example.test");
      const bad = new URL(r.callback.href);
      bad.searchParams.set("state", randomBytes(16).toString("base64url"));
      const tampered = await get(bad.href, r.appJar);
      expect(tampered.status).toBeGreaterThanOrEqual(400);
      expect(r.appJar.get(COOKIE)).toBeUndefined();

      const r2 = await toCallback("ext-2b@example.test");
      const ok = await get(r2.callback.href, r2.appJar);
      expect(ok.status).toBe(303);
      const session = r2.appJar.get(COOKIE);
      expect(session).toBeTruthy();
      // The same callback URL again, from a fresh browser: the flow is consumed and the code is single-use.
      const replayJar = new Jar();
      const replay = await get(r2.callback.href, replayJar);
      expect(replay.status).toBeGreaterThanOrEqual(400);
      expect(replayJar.get(COOKIE)).toBeUndefined();
      // The legitimate session is untouched by the replay attempt.
      expect((await guarded(r2.appJar)).status).toBe(200);
    });

    it("3. revalidation and refresh: past revalidateMs the provider is asked again; past the access token's 600 s the refresh token is used; the session continues", async () => {
      const r = await signIn("ext-3@example.test");
      expect((await guarded(r.appJar)).status).toBe(200);
      clock.offset += 61_000;
      expect((await guarded(r.appJar)).status, "after one revalidation").toBe(200);
      const before = transport.tokenRequests;
      clock.offset += 11 * 60_000;
      expect((await guarded(r.appJar)).status, "after a refresh").toBe(200);
      expect(transport.tokenRequests).toBeGreaterThan(before);
    });

    it("4. identity outage: past revalidateMs with identity unreachable the guarded route is refused (503) and the session is kept; when identity is back the same session works", async () => {
      const r = await signIn("ext-4@example.test");
      expect((await guarded(r.appJar)).status).toBe(200);
      transport.down = true;
      try {
        clock.offset += 61_000;
        const down = await guarded(r.appJar);
        expect(down.status).toBe(503);
        expect(await down.text()).toBe(new rt.core.IdentityUnavailableError().code);
      } finally {
        transport.down = false;
      }
      expect((await guarded(r.appJar)).status).toBe(200);
    });

    it("5. logout everywhere: the provider's RP-initiated logout emits a signed back-channel token; the installed runtime validates it, revokes the session, and refuses its replay", async () => {
      // #444 regression, kept: with the app's clock AHEAD of the provider's, a delivered logout applies, because
      // revocation compares provider timestamps, not the store's app timestamps. P1d: the validator now shares the app's
      // clock, so the offset must stay inside the logout token's accepted age (120 s + 60 s); 59 s ahead does. Far ahead
      // is test 7 (the token is then refused as too old).
      clock.offset = 59_000;
      const r = await signIn("ext-5@example.test");
      expect((await guarded(r.appJar)).status).toBe(200);

      const from = backchannelSent.length;
      const end = await get(
        `${issuer}/session/end?client_id=${APP}&post_logout_redirect_uri=${encodeURIComponent(`${app.base}/`)}`,
        r.opJar,
      );
      expect(end.status).toBe(200);
      const html = await end.text();
      const xsrf = /name="xsrf" value="([^"]+)"/.exec(html)![1]!;
      const action = /action="([^"]+)"/.exec(html)![1]!;
      const confirm = await post(new URL(action, issuer).href, r.opJar, { xsrf, logout: "yes" });
      expect([200, 302, 303]).toContain(confirm.status);

      await until(() => backchannelSent.slice(from).some((e) => e.status !== undefined), "a back-channel delivery");
      const sent = backchannelSent.slice(from);
      expect(sent.map((e) => e.url)).toEqual([`${app.base}/auth/backchannel-logout`]);
      expect(sent[0]!.status).toBe(200);

      // The session is gone: the guard refuses it with no provider call needed.
      expect((await guarded(r.appJar)).status).toBe(401);

      const replay = await fetch(sent[0]!.url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: sent[0]!.body,
      });
      expect(replay.status).toBe(400);
    });

    it("6. #444 two browsers of one person: logging out in one ends only that browser's app session (the token carries sid and sub)", async () => {
      const email = "ext-6@example.test";
      const one = await signIn(email);
      const two = await signIn(email); // a separate browser: its own provider session, its own sid
      expect((await guarded(one.appJar)).status).toBe(200);
      expect((await guarded(two.appJar)).status).toBe(200);

      const from = backchannelSent.length;
      const end = await get(
        `${issuer}/session/end?client_id=${APP}&post_logout_redirect_uri=${encodeURIComponent(`${app.base}/`)}`,
        one.opJar,
      );
      const html = await end.text();
      const xsrf = /name="xsrf" value="([^"]+)"/.exec(html)![1]!;
      const action = /action="([^"]+)"/.exec(html)![1]!;
      await post(new URL(action, issuer).href, one.opJar, { xsrf, logout: "yes" });
      await until(() => backchannelSent.slice(from).some((e) => e.status !== undefined), "a back-channel delivery");
      const token = new URLSearchParams(backchannelSent.slice(from)[0]!.body).get("logout_token")!;
      const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
      expect(typeof claims.sid).toBe("string");
      expect(typeof claims.sub).toBe("string");

      expect((await guarded(one.appJar)).status).toBe(401);
      expect((await guarded(two.appJar)).status, "the other browser is not signed out").toBe(200);
    });

    /** RP-initiated logout at the provider for this browser; resolves with the app's answer to the back-channel token. */
    async function rpLogout(opJar: Jar): Promise<number> {
      const from = backchannelSent.length;
      const end = await get(
        `${issuer}/session/end?client_id=${APP}&post_logout_redirect_uri=${encodeURIComponent(`${app.base}/`)}`,
        opJar,
      );
      const html = await end.text();
      const xsrf = /name="xsrf" value="([^"]+)"/.exec(html)![1]!;
      const action = /action="([^"]+)"/.exec(html)![1]!;
      await post(new URL(action, issuer).href, opJar, { xsrf, logout: "yes" });
      await until(() => backchannelSent.slice(from).some((e) => e.status !== undefined), "a back-channel delivery");
      return backchannelSent.slice(from).find((e) => e.status !== undefined)!.status!;
    }
    const auditsSince = (from: number) =>
      auditLines.slice(from).map((l) => JSON.parse(l) as [string, Record<string, unknown>]);

    it("7. P1d app 13 min AHEAD: the provider's fresh logout token is expired/too old for this validator and is refused; identity's grant revocation still ends the session at the next revalidation", async () => {
      clock.offset = 13 * 60_000;
      const r = await signIn("ext-7@example.test");
      expect((await guarded(r.appJar)).status).toBe(200);
      const a = auditLines.length;
      expect(await rpLogout(r.opJar)).toBe(400);
      // oidc-provider sets a short `exp` on logout tokens, and jose checks it before the age: "expired" (no magnitude:
      // an old token is not evidence of skew, R09 F4).
      expect(auditsSince(a)).toContainEqual(["logout.rejected", { category: "expired" }]);
      clock.offset += 61_000; // past revalidateMs: the provider is asked and the revoked grant ends the session
      expect((await guarded(r.appJar)).status).toBe(401);
    });

    it("8. P1d app 59 s BEHIND identity (runtime and adapter clocks): sign-in is accepted with a bounded diagnostic, and a delivered logout applies", async () => {
      clock.offset = -59_000;
      const a = auditLines.length;
      const r = await signIn("ext-8@example.test");
      expect(r.final.status).toBe(303);
      expect((await guarded(r.appJar)).status).toBe(200);
      expect(auditsSince(a)).toContainEqual([
        "clock.future_claim",
        expect.objectContaining({ gate: "adopt", outcome: "accepted" }),
      ]);
      expect(await rpLogout(r.opJar)).toBe(200);
      expect((await guarded(r.appJar)).status).toBe(401);
    });

    it("9. P1d app 61.5 s BEHIND identity: sign-in is refused at adopt() (no session) with a diagnostic; a logout token from that far ahead is refused", async () => {
      clock.offset = -61_500;
      const a = auditLines.length;
      const r = await signIn("ext-9@example.test");
      expect(r.final.status).toBeGreaterThanOrEqual(400);
      expect(r.appJar.get(COOKIE)).toBeUndefined();
      expect(auditsSince(a)).toContainEqual([
        "clock.future_claim",
        expect.objectContaining({ gate: "adopt", outcome: "refused" }),
      ]);
      // A session made on time, then the app's clock falls 61.5 s behind before the provider's logout arrives.
      clock.offset = 0;
      const ok = await signIn("ext-9b@example.test");
      expect((await guarded(ok.appJar)).status).toBe(200);
      clock.offset = -61_500;
      const b = auditLines.length;
      expect(await rpLogout(ok.opJar)).toBe(400);
      expect(auditsSince(b)).toContainEqual([
        "clock.future_claim",
        { gate: "logout", claim: "iat", outcome: "refused", seconds: expect.any(Number) },
      ]);
      clock.offset = 0;
    });
  },
);

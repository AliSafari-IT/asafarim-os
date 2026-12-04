/**
 * Public admission (#341), against the real thing: Postgres (PgIdentityStore + PrincipalAccounts), Redis, and
 * the real oidc-provider with the real sign-in routes. Only the mail transport and Google's token exchange are
 * stand-ins. Nothing here is proven against MemoryStore.
 *
 * Skipped without IDENTITY_TEST_REDIS_URL and IDENTITY_TEST_DATABASE_URL; in CI a skip is a failure.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Redis } from "ioredis";
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedisAuthSessions, RedisEphemeral, RedisLoginFlows } from "../src/auth-session.ts";
import { loadClients } from "../src/clients.ts";
import { createLogger } from "../src/log.ts";
import { RedisOtpChallenges, RedisRateLimiter } from "../src/otp.ts";
import { createProvider, endBrowserSession } from "../src/provider.ts";
import { KEY_PREFIX, endSessionsOfAccount, redisAdapterFactory } from "../src/redis-adapter.ts";
import { createSignIn } from "../src/sign-in.ts";
import { PgIdentityStore, PrincipalAccounts } from "../src/store.ts";
import { CapturingMailer, CapturingSender, FakeGoogle, pid } from "./fakes.ts";

const REDIS_URL = process.env.IDENTITY_TEST_REDIS_URL;
const DATABASE_URL = process.env.IDENTITY_TEST_DATABASE_URL;
if (process.env.CI && (!REDIS_URL || !DATABASE_URL)) {
  throw new Error("IDENTITY_TEST_REDIS_URL and IDENTITY_TEST_DATABASE_URL must be set in CI");
}

/** Logical Redis DB 13: the other integration files use 12, 14 and 15. */
function redisDb13(url: string) {
  const u = new URL(url);
  u.pathname = "/13";
  return u.href;
}

const ADMIN = "admin@example.test";
const NEWBIE = "newbie@example.test";
const SECRET = randomBytes(32).toString("base64url");
const PUB = "pubapp";
const PUB2 = "pubtwo";
const RES = "resapp";
/** #458: a second named restricted app, and a restricted client with no configured name. */
const RES_B = "resbee";
const RES_UNNAMED = "resnoname";

describe.skipIf(!REDIS_URL || !DATABASE_URL)("public admission, real provider + Postgres + Redis", () => {
  const dbName = `identity_pub_${randomBytes(4).toString("hex")}`;
  let admin: pg.Pool;
  let db: pg.Pool;
  let redis: Redis;
  let store: PgIdentityStore;
  let op: Server;
  let rp: Server;
  let issuer: string;
  let rpBase: string;
  let adminId: string;
  let jwks: ReturnType<typeof createLocalJWKSet>;
  let oidc: ReturnType<typeof createProvider>;
  const mailer = new CapturingMailer();
  const google = new FakeGoogle();
  const sms = new CapturingSender();
  /** Every findAccount call the real provider makes: which gate, and which client it carried. */
  const findAccountCalls: { clientId: string | null; gate: string }[] = [];

  class Jar {
    private readonly cookies = new Map<string, string>();
    take(res: Response) {
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";");
        const i = pair!.indexOf("=");
        const name = pair!.slice(0, i);
        const value = pair!.slice(i + 1);
        if (!value || /expires=Thu, 01 Jan 1970/i.test(c)) this.cookies.delete(name);
        else this.cookies.set(name, value);
      }
    }
    header() {
      return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    get(name: string) {
      return this.cookies.get(name);
    }
    set(name: string, value: string | undefined) {
      if (value === undefined) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    /** This browser's cookies as they are now (a second tab's view, or a copy for another browser). */
    clone() {
      const copy = new Jar();
      for (const [k, v] of this.cookies) copy.set(k, v);
      return copy;
    }
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const u = new URL(DATABASE_URL!);
    u.pathname = `/${dbName}`;
    store = new PgIdentityStore(u.href);
    await store.migrate();
    db = new pg.Pool({ connectionString: u.href, max: 2 });
    db.on("error", () => undefined); // the database is dropped with FORCE while idle clients close
    redis = new Redis(redisDb13(REDIS_URL!));
    await redis.flushdb();
    await store.bootstrapAdmin([{ method: "email", identifier: ADMIN }]);
    adminId = (await store.connections()).find((c) => c.label === ADMIN)!.principalId;

    rp = createServer((_req, res) => {
      res.statusCode = 200;
      res.end("rp");
    });
    await new Promise<void>((r) => rp.listen(0, r));
    rpBase = `http://localhost:${(rp.address() as AddressInfo).port}`;

    const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
    const signing = { ...(await exportJWK(privateKey)), kid: "k1", alg: "ES256", use: "sig" };
    jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" }] });
    op = createServer();
    await new Promise<void>((r) => op.listen(0, r));
    issuer = `http://localhost:${(op.address() as AddressInfo).port}`;

    const file = {
      clients: [
        {
          client_id: PUB,
          name: "Public app",
          primary_domain: "pub.example",
          redirect_uris: [`${rpBase}/cb`],
          client_secret_env: "PUB_SECRET",
          admission: "public" as const,
        },
        {
          client_id: PUB2,
          name: "Second public app",
          primary_domain: "pub2.example",
          redirect_uris: [`${rpBase}/cb`],
          client_secret_env: "PUB2_SECRET",
          admission: "public" as const,
        },
        {
          client_id: RES,
          name: "Restricted app",
          primary_domain: "res.example",
          redirect_uris: [`${rpBase}/cb`],
          client_secret_env: "RES_SECRET",
        },
        {
          client_id: RES_B,
          name: "Second restricted app",
          primary_domain: "resb.example",
          redirect_uris: [`${rpBase}/cb`],
          client_secret_env: "RES_SECRET",
        },
        {
          client_id: RES_UNNAMED,
          primary_domain: "resnoname.example",
          redirect_uris: [`${rpBase}/cb`],
          client_secret_env: "RES_SECRET",
        },
      ],
    };
    const { admissionPolicies, appLinks } = await import("../src/clients.ts");
    const policies = admissionPolicies(file);
    const log = createLogger((l) => process.env.IDENTITY_TEST_LOG && console.log(l));
    const late: { provider?: ReturnType<typeof createProvider> } = {};
    const signIn = createSignIn({
      issuer,
      homeUrl: `${rpBase}/`,
      apps: appLinks(file),
      admission: policies,
      otpSecret: "o".repeat(40),
      email: { mailer, dailyLimit: 1000 },
      sms: { sender: sms, allowedPrefixes: ["+32"], dailyLimit: 1000 },
      google,
      ephemeral: new RedisEphemeral(redis),
      store,
      challenges: new RedisOtpChallenges(redis),
      limits: new RedisRateLimiter(redis),
      sessions: new RedisAuthSessions(redis),
      flows: new RedisLoginFlows(redis),
      endProviderSessions: (id) => endSessionsOfAccount(redis, id),
      endBrowserProviderSession: async (ctx) => {
        if (late.provider) await endBrowserSession(late.provider, ctx);
      },
      log,
    });
    const provider = createProvider({
      issuer,
      jwks: { keys: [signing] },
      cookieKeys: [randomBytes(32).toString("hex")],
      clients: loadClients(
        file,
        { PUB_SECRET: SECRET, PUB2_SECRET: SECRET, RES_SECRET: SECRET },
        { allowLocalhost: true },
      ),
      admission: policies,
      loginMethod: "local",
      signIn,
      trustProxy: false,
      adapter: redisAdapterFactory(redis),
      accounts: new PrincipalAccounts(store),
      readiness: async () => ({ redis: true, database: true }),
      onFindAccount: (call) => findAccountCalls.push(call),
      log,
    });
    late.provider = provider;
    oidc = provider;
    op.on("request", provider.callback());
  });

  afterAll(async () => {
    op?.close();
    rp?.close();
    await redis?.flushdb();
    await redis?.quit();
    await store?.close();
    await db?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  // ---- helpers ------------------------------------------------------------------------------------

  const pkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
  };

  async function get(url: string, jar: Jar, headers: Record<string, string> = {}) {
    const res = await fetch(new URL(url, issuer), {
      redirect: "manual",
      headers: { cookie: jar.header(), ...headers },
    });
    jar.take(res);
    return res;
  }

  async function post(url: string, jar: Jar, form: Record<string, string> | URLSearchParams) {
    const res = await fetch(new URL(url, issuer), {
      method: "POST",
      redirect: "manual",
      headers: { cookie: jar.header(), "content-type": "application/x-www-form-urlencoded" },
      body: form instanceof URLSearchParams ? form : new URLSearchParams(form),
    });
    jar.take(res);
    return res;
  }

  /** No resend cooldown and a fresh budget between steps: every request here comes from one address. */
  const resetLimits = async () =>
    redis.del(...(await redis.keys(`${KEY_PREFIX}sms-cd:*`)), ...(await redis.keys(`${KEY_PREFIX}sms-rl:*`)), "none");

  const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const refreshOf = (html: string) => /content="0;url=([^"]+)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");

  function authUrl(client: string, challenge: string, extra: Record<string, string> = {}) {
    const u = new URL(`${issuer}/auth`);
    for (const [k, v] of Object.entries({
      client_id: client,
      redirect_uri: `${rpBase}/cb`,
      response_type: "code",
      scope: "openid email roles offline_access",
      prompt: "consent",
      state: "st",
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...extra,
    }))
      u.searchParams.set(k, v);
    return u.href;
  }

  /**
   * Follow redirects until the callback, a login page, or a page that is not a redirect. `url` is the page it
   * stopped on; `deniedUrl` is set when that is an interaction's outcome page (AUTH-P2-R10).
   */
  async function follow(
    res: Response,
    jar: Jar,
    from?: string,
  ): Promise<{ res: Response; url?: string; callback?: URL; loginUrl?: string; deniedUrl?: string }> {
    let url = from;
    for (let i = 0; i < 10; i++) {
      const loc = res.headers.get("location");
      if (!loc || res.status < 300 || res.status > 399) {
        const path = url ? new URL(url, issuer).pathname : "";
        return { res, url, ...(/^\/interaction\/[\w-]+\/denied$/.test(path) ? { deniedUrl: path } : {}) };
      }
      const next = new URL(loc, issuer);
      if (next.href.startsWith(`${rpBase}/cb`)) return { res, url, callback: next };
      if (next.pathname === "/login" && next.searchParams.has("uid"))
        return { res, url, loginUrl: next.pathname + next.search };
      url = next.href;
      res = await get(next.href, jar);
    }
    throw new Error("too many redirects");
  }

  async function authorize(client: string, jar: Jar, extra: Record<string, string> = {}, query = "") {
    const { verifier, challenge } = pkce();
    const first = await get(authUrl(client, challenge, extra) + query, jar);
    return { verifier, ...(await follow(first, jar)) };
  }

  /** The email-code step on a login page; returns where the browser ends up (the callback, or the access page). */
  async function codeSignIn(loginUrl: string, email: string, jar: Jar) {
    await resetLimits();
    let res = await get(loginUrl, jar);
    const csrf = csrfOf(await res.text());
    res = await post("/login/start", jar, { csrf, via: "email", identifier: email });
    expect(res.status).toBe(303);
    const code = mailer.lastCode(email);
    res = await post("/login/verify", jar, { csrf, code });
    return { res, code, csrf };
  }

  /** From /auth through the code to the end. `callback` is set when the app got its code. */
  async function signInAt(client: string, email: string, jar: Jar, extra: Record<string, string> = {}) {
    const a = await authorize(client, jar, extra);
    if (a.callback) return { ...a, callback: a.callback, next: undefined as string | undefined };
    expect(a.loginUrl, "expected the login page").toBeTruthy();
    const { res } = await codeSignIn(a.loginUrl!, email, jar);
    // A proof for an app's sign-in continues by a page that navigates back to the interaction, admitted or not.
    expect(res.status).toBe(200);
    const next = refreshOf(await res.text())!;
    expect(next).toMatch(/^\/interaction\/[\w-]+$/);
    const end = await follow(await get(next, jar), jar, next);
    return { ...end, verifier: a.verifier, next };
  }

  async function token(client: string, body: Record<string, string>) {
    const res = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${client}:${SECRET}`).toString("base64")}`,
      },
      body: new URLSearchParams(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  const exchange = (client: string, callback: URL, verifier: string) =>
    token(client, {
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: `${rpBase}/cb`,
      code_verifier: verifier,
    });

  const refresh = (client: string, refreshToken: string) =>
    token(client, { grant_type: "refresh_token", refresh_token: refreshToken });

  const userinfo = (accessToken: string) =>
    fetch(`${issuer}/me`, { headers: { authorization: `Bearer ${accessToken}` } });

  const count = async (table: string, where = "true") =>
    Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)).rows[0].n);
  const admissionsOf = async (principalId: string) =>
    (
      await db.query("SELECT client_id FROM client_admissions WHERE principal_id = $1 ORDER BY 1", [principalId])
    ).rows.map((r) => r.client_id as string);
  const principalOf = async (email: string) =>
    (await db.query("SELECT principal_id FROM identities WHERE method = 'email' AND identifier = $1", [email])).rows[0]
      ?.principal_id as string | undefined;

  // ---- the observable result ----------------------------------------------------------------------

  it("a fresh person signs up at a public app with no admin: valid ID token, refresh, userinfo, no role", async () => {
    const pendingBefore = await count("connection_requests", "status = 'pending'");
    const connectionsBefore = await count("connections");
    const jar = new Jar();
    const { callback, verifier } = await signInAt(PUB, NEWBIE, jar);
    expect(callback, "the public app got its code").toBeDefined();

    const t = await exchange(PUB, callback!, verifier);
    expect(t.status).toBe(200);
    const { payload } = await jwtVerify(t.json.id_token as string, jwks, { issuer, audience: PUB });
    const sub = await principalOf(NEWBIE);
    expect(payload.sub).toBe(sub);
    expect(payload.email).toBe(NEWBIE);
    expect(payload.email_verified).toBe(true);
    expect(payload.roles).toEqual([]); // signup never grants a role

    // Exactly one admission for this app, and no global connection and no pending request.
    expect(await admissionsOf(sub!)).toEqual([PUB]);
    expect(await count("connections")).toBe(connectionsBefore);
    expect(await count("connections", `principal_id = '${sub}'`)).toBe(0);
    expect(await count("connection_requests", "status = 'pending'")).toBe(pendingBefore);
    expect(await count("audit_log", `event = 'connection.admitted' AND principal_id = '${sub}'`)).toBe(1);

    // Userinfo works, and the refresh token works and rotates.
    const me = await userinfo(t.json.access_token as string);
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ sub, email: NEWBIE, email_verified: true });
    const r1 = await refresh(PUB, t.json.refresh_token as string);
    expect(r1.status).toBe(200);
    expect(r1.json.refresh_token).not.toBe(t.json.refresh_token);
    // The rotated-away token is dead (reuse fails).
    expect((await refresh(PUB, t.json.refresh_token as string)).status).toBe(400);
  });

  it("the same person at a restricted app still sees the request-access page and gets no code", async () => {
    const sub = (await principalOf(NEWBIE))!;
    const pendingBefore = await count("connection_requests", "status = 'pending'");
    const jar = new Jar();
    // A cold sign-in at the restricted app.
    const cold = await signInAt(RES, NEWBIE, jar);
    expect(cold.callback).toBeUndefined();
    // Back to the app's interaction, which shows why (AUTH-P2-R10), not identity's generic access page.
    expect(cold.deniedUrl).toBe(`${cold.next}/denied`);
    expect(await cold.res.text()).toContain("No access to Restricted app yet");
    // Signed in to the public app first, then the restricted app: same answer, from the existing session.
    const jar2 = new Jar();
    expect((await signInAt(PUB, NEWBIE, jar2)).callback).toBeDefined();
    const again = await authorize(RES, jar2);
    expect(again.callback).toBeUndefined();
    expect(again.deniedUrl).toBeDefined();
    expect(await admissionsOf(sub)).toEqual([PUB]);
    expect(await count("connection_requests", "status = 'pending'")).toBe(pendingBefore);
  });

  it("an existing session at the public app needs no code the second time (SSO), still without any role", async () => {
    const jar = new Jar();
    const first = await signInAt(PUB, NEWBIE, jar);
    expect(first.callback).toBeDefined();
    const second = await authorize(PUB, jar);
    expect(second.callback).toBeDefined();
  });

  // ---- a refused sign-in: the outcome page and Back to the app (AUTH-P2-R10) ------------------------

  /** The app's outcome page in this browser: after a fresh code sign-in (`email`), or from its existing session. */
  async function outcomePage(client: string, jar: Jar, email?: string, extra: Record<string, string> = {}) {
    let page: Awaited<ReturnType<typeof follow>>;
    if (email) {
      const a = await authorize(client, jar, extra);
      expect(a.loginUrl, "expected the login page").toBeTruthy();
      const { res } = await codeSignIn(a.loginUrl!, email, jar);
      // The same navigating page as an admitted proof (no redirect under form-action 'self'), to the interaction.
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("form-action 'none'");
      const next = refreshOf(await res.text())!;
      expect(next).toBe(
        new URL(a.loginUrl!, issuer).searchParams.get("uid") &&
          `/interaction/${new URL(a.loginUrl!, issuer).searchParams.get("uid")}`,
      );
      page = await follow(await get(next, jar), jar, next);
    } else {
      page = await authorize(client, jar, extra);
    }
    expect(page.callback, "no callback before Back").toBeUndefined();
    expect(page.deniedUrl, "the outcome page").toBeDefined();
    expect(page.res.status).toBe(200);
    const html = await page.res.text();
    const path = page.deniedUrl!;
    return { path, uid: path.split("/")[2]!, html, csrf: csrfOf(html), res: page.res };
  }

  /**
   * Back to the app: POST the outcome page's form. On success that answers with a page (not a redirect: the form's
   * `form-action 'self'` would block the hop to the app) that navigates to oidc-provider's resume URL; follow it.
   */
  async function back(path: string, jar: Jar, csrf: string) {
    const res = await post(path, jar, { csrf });
    if (res.status !== 200) return { res };
    return leave(res, jar);
  }

  /** The page Back answers with: no redirect, a script-free and form-free CSP, then on to the app's callback. */
  async function leave(res: Response, jar: Jar) {
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const href = refreshOf(await res.text())!;
    expect(new URL(href).origin, "the resume URL is on the issuer").toBe(issuer);
    expect(new URL(href).pathname).toMatch(/^\/auth\/[\w-]+$/);
    return follow(await get(href, jar), jar);
  }

  /** What the app's callback received after Back: a bare access_denied with its own state and the issuer. */
  function expectBareDenial(callback: URL | undefined, state = "st") {
    expect(callback, "the app's registered callback").toBeDefined();
    expect(`${callback!.origin}${callback!.pathname}`).toBe(`${rpBase}/cb`);
    const q = callback!.searchParams;
    expect(q.get("error")).toBe("access_denied");
    expect(q.get("state")).toBe(state);
    expect(q.get("iss")).toBe(issuer);
    for (const k of ["error_description", "error_uri", "code", "id_token", "access_token"])
      expect(q.has(k), k).toBe(false);
  }

  const sessions = () => new RedisAuthSessions(redis);
  /** The words a page shows (tags removed): its language links repeat its own URL, query included, escaped. */
  const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<[^>]*>/g, " ");
  const pendingOf = (sub: string) => count("connection_requests", `principal_id = '${sub}' AND status = 'pending'`);

  it("R10 restricted, fresh proof: why, the request form for this app, and Back ends the app's sign-in with a bare access_denied", async () => {
    const email = "r10-restricted@example.test";
    const jar = new Jar();
    const page = await outcomePage(RES, jar, email, { state: "s-fresh" });
    expect(page.html).toContain("No access to Restricted app yet");
    expect(page.html).toContain(`action="/interaction/${page.uid}/request"`);
    expect(page.html).toMatch(new RegExp(`name="app" value="${RES}" checked`));
    expect(page.html).toContain(`action="/interaction/${page.uid}/denied"`);
    expect(page.html).toContain('action="/logout"');
    expect(page.res.headers.get("cache-control")).toBe("no-store");
    expect(page.res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.res.headers.get("content-security-policy")).toContain("default-src");
    expect(page.html).toContain('<meta name="robots" content="noindex">');
    // One audit row for the refusal, as before; nothing about the account in the page's URL.
    const sub = (await principalOf(email))!;
    expect(await count("audit_log", `event = 'login.not_authorized' AND principal_id = '${sub}'`)).toBe(1);
    expect(page.path).toBe(`/interaction/${page.uid}/denied`);

    const { callback } = await back(page.path, jar, page.csrf);
    expectBareDenial(callback, "s-fresh");
    // The identity session stays: a later sign-in at a public app needs no code.
    expect((await authorize(PUB, jar)).callback).toBeDefined();
    expect(await count("audit_log", `event = 'login.not_authorized' AND principal_id = '${sub}'`)).toBe(1);
  });

  it("R10 restricted, existing session: the same page from SSO, a reload is stable, Back works once", async () => {
    const jar = new Jar();
    expect((await signInAt(PUB, "r10-sso@example.test", jar)).callback).toBeDefined();
    const page = await outcomePage(RES, jar, undefined, { state: "s-sso" });
    expect(page.html).toContain("No access to Restricted app yet");
    // A reload shows the same page.
    const reload = await get(page.path, jar);
    expect(reload.status).toBe(200);
    expect(await reload.text()).toContain("No access to Restricted app yet");

    // Back, and the same POST again before the browser follows the first answer to oidc-provider's resume: the
    // context was taken by the first, so the second finishes nothing (the interaction itself is still there).
    const first = await post(page.path, jar, { csrf: page.csrf });
    expect(first.status).toBe(200);
    const early = await post(page.path, jar, { csrf: page.csrf });
    expect(early.status).toBe(400);
    expect(early.headers.get("location")).toBeNull();
    expectBareDenial((await leave(first, jar)).callback, "s-sso");
    // And after the resume: the interaction is gone too.
    const replay = await post(page.path, jar, { csrf: page.csrf });
    expect(replay.status).toBe(400);
    expect(replay.headers.get("location")).toBeNull();
  });

  it("R10 the request form keeps the app's context: pending, requested and reload stay on the outcome page", async () => {
    const email = "r10-request@example.test";
    const jar = new Jar();
    const page = await outcomePage(RES, jar, email, { state: "s-req" });
    const sub = (await principalOf(email))!;
    const mails = mailer.notices(ADMIN).length;
    const sent = await post(`/interaction/${page.uid}/request`, jar, { csrf: page.csrf, app: RES, note: "please" });
    expect(sent.status).toBe(303);
    expect(sent.headers.get("location")).toBe(page.path);
    expect(await pendingOf(sub)).toBe(1);
    expect(mailer.notices(ADMIN).length).toBe(mails + 1);
    const pending = await (await get(page.path, jar)).text();
    expect(pending).toContain("already asked for access.");
    expect(pending).toContain(`action="/interaction/${page.uid}/denied"`);
    // Reload, then Back still ends this sign-in.
    expect((await get(page.path, jar)).status).toBe(200);
    expectBareDenial((await back(page.path, jar, page.csrf)).callback, "s-req");
    expect(await pendingOf(sub)).toBe(1);
  });

  it("R10 a grant after the page: the page completes the sign-in; Back still cancels its own interaction", async () => {
    const email = "r10-grant@example.test";
    const jarA = new Jar();
    const a = await outcomePage(RES, jarA, email, { state: "s-a" });
    const jarB = jarA.clone();
    const b = await outcomePage(RES, jarB, undefined, { state: "s-b" });
    const sub = (await principalOf(email))!;
    await store.requestConnection(sub, { apps: [RES], note: null });
    const [request] = (await store.pendingRequests()).filter((r) => r.principalId === sub);
    await store.decideRequest(request!.id, "approved", adminId);

    // Tab A reloads: admitted now, so the interaction completes with a code.
    const reload = await follow(await get(a.path, jarA), jarA, a.path);
    expect(reload.callback?.searchParams.get("code")).toBeTruthy();
    expect(reload.callback?.searchParams.get("state")).toBe("s-a");
    // Tab B presses Back: it cancels its own interaction, whatever changed.
    expectBareDenial((await back(b.path, jarB, b.csrf)).callback, "s-b");
  });

  it("R10 two tabs: each Back ends only its own interaction; a swapped uid or another browser finishes nothing", async () => {
    const jar = new Jar();
    expect((await signInAt(PUB, "r10-tabs@example.test", jar)).callback).toBeDefined();
    const one = await outcomePage(RES, jar, undefined, { state: "tab-1" });
    const tab1 = jar.clone();
    const two = await outcomePage(RES, jar, undefined, { state: "tab-2" });
    const tab2 = jar;
    expect(one.uid).not.toBe(two.uid);

    // Tab 2's interaction cookie on tab 1's path: the interaction read is tab 2's, not this uid's.
    const swapped = await post(one.path, tab2.clone(), { csrf: one.csrf });
    expect(swapped.status).toBe(400);
    expect(await swapped.text()).toContain("This sign-in has expired");
    // Another browser: no interaction cookie, no session.
    for (const res of [await get(one.path, new Jar()), await post(one.path, new Jar(), { csrf: one.csrf })]) {
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    // Another principal's session with this browser's interaction cookie: refused, the context stays.
    const other = new Jar();
    expect((await signInAt(PUB, "r10-tabs-other@example.test", other)).callback).toBeDefined();
    const thief = tab1.clone();
    thief.set("identity_auth", other.get("identity_auth"));
    const otherCsrf = csrfOf(await (await get("/account", other)).text());
    expect((await post(one.path, thief, { csrf: otherCsrf })).status).toBe(400);

    expectBareDenial((await back(one.path, tab1, one.csrf)).callback, "tab-1");
    expectBareDenial((await back(two.path, tab2, two.csrf)).callback, "tab-2");
  });

  it("R10 invalid CSRF never uses up the context; logout between page and POST finishes nothing", async () => {
    const jar = new Jar();
    const page = await outcomePage(RES, jar, "r10-csrf@example.test", { state: "s-csrf" });
    for (const csrf of ["", "forged", page.csrf.slice(1)]) {
      const res = await post(page.path, jar, { csrf });
      expect(res.status).toBe(403);
      expect(res.headers.get("location")).toBeNull();
    }
    expect((await post(page.path, jar, {} as Record<string, string>)).status).toBe(403);
    // The valid context is still there: a valid Back works after all those.
    expectBareDenial((await back(page.path, jar, page.csrf)).callback, "s-csrf");

    // Logout between the page and Back: the old CSRF belongs to no session, nothing is finished, and the
    // interaction is still waiting for a sign-in.
    const jar2 = new Jar();
    const page2 = await outcomePage(RES, jar2, "r10-csrf@example.test", { state: "s-out" });
    expect((await post("/logout", jar2, { csrf: page2.csrf })).status).toBe(200);
    const res = await post(page2.path, jar2, { csrf: page2.csrf });
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    const still = await get(`/interaction/${page2.uid}`, jar2);
    expect(still.headers.get("location")).toBe(`/login?uid=${page2.uid}`);
  });

  it("R10 suspended: the suspension, no request form, and a request POST writes nothing and mails nobody", async () => {
    const email = "r10-suspended@example.test";
    const jar = new Jar();
    // Admitted to the public app (something to suspend), refused at the restricted one, then suspended.
    expect((await signInAt(PUB, email, jar)).callback).toBeDefined();
    const page = await outcomePage(RES, jar, undefined, { state: "s-susp" });
    const sub = (await principalOf(email))!;
    expect(await store.revoke(sub, adminId)).toBe(true);
    const html = await (await get(page.path, jar)).text();
    expect(html).toContain("Your access is suspended");
    expect(html).toContain("Restricted app");
    expect(html).not.toContain("/request");

    const mails = mailer.sent.length;
    const audits = await count("audit_log", `principal_id = '${sub}'`);
    const viaPage = await post(`/interaction/${page.uid}/request`, jar, { csrf: page.csrf, app: RES, note: "x" });
    expect(viaPage.status).toBe(303);
    expect(viaPage.headers.get("location")).toBe(page.path);
    const direct = await post("/login/request", jar, { csrf: page.csrf, app: RES, note: "x" });
    expect(direct.status).toBe(403);
    const directHtml = await direct.text();
    expect(directHtml).toContain("Your account is suspended, so you can&#39;t ask for access.");
    expect(directHtml).not.toContain('action="/login/request"');
    // The standalone page agrees.
    const standalone = await (await get("/login", jar)).text();
    expect(standalone).toContain("Your access is suspended");
    expect(standalone).not.toContain('action="/login/request"');
    expect(await pendingOf(sub)).toBe(0);
    expect(await count("connection_requests", `principal_id = '${sub}'`)).toBe(0);
    expect(mailer.sent.length).toBe(mails);
    expect(await count("audit_log", `principal_id = '${sub}'`)).toBe(audits);
    expect(await store.requestConnection(sub, { apps: [RES], note: null })).toBe("suspended");
    expect(await count("connection_requests", `principal_id = '${sub}'`)).toBe(0);

    // Back still ends the sign-in, bare.
    expectBareDenial((await back(page.path, jar, page.csrf)).callback, "s-susp");
  });

  it("R10 needs_verification: honest instructions, Back and sign-out, and still no admission", async () => {
    const p = await db.query("INSERT INTO principals DEFAULT VALUES RETURNING id");
    const id = p.rows[0].id as string;
    await db.query(
      "INSERT INTO identities (method, identifier, principal_id) VALUES ('email', 'r10-unproved@example.test', $1)",
      [id],
    );
    const jar = new Jar();
    jar.set("identity_auth", (await sessions().create(id)).token);
    const page = await outcomePage(PUB, jar, undefined, { state: "s-verify" });
    expect(page.html).toContain("Public app needs a confirmed email address or phone number");
    expect(page.html).toContain("sign in again with a code sent to your email address or phone");
    expect(page.html).not.toContain("/request");
    expect(page.html).toContain('action="/logout"');
    expect(await admissionsOf(id)).toEqual([]);
    expectBareDenial((await back(page.path, jar, page.csrf)).callback, "s-verify");
    expect(await admissionsOf(id)).toEqual([]);
  });

  it("R10/R11 F1 a principal deleted after the page was issued can't finish Back: no resume, no result", async () => {
    const email = "r11-deleted@example.test";
    const jar = new Jar();
    const page = await outcomePage(RES, jar, email, { state: "s-deleted" });
    const sub = (await principalOf(email))!;
    // The page and its bound context were issued; now the principal goes, while the Redis session and context stay.
    for (const table of ["identities", "client_admissions", "connection_requests", "connections", "passkeys"])
      await db.query(`DELETE FROM ${table} WHERE principal_id = $1`, [sub]);
    await db.query("DELETE FROM principals WHERE id = $1", [sub]);
    expect(await store.principal(sub)).toBeNull();
    expect(await sessions().get(jar.get("identity_auth")!)).not.toBeNull();
    expect(await new RedisEphemeral(redis).peek(`interaction-denial:${page.uid}`)).not.toBeNull();

    // Back with the real CSRF and cookies: refused, no navigating page to the resume URL.
    const res = await post(page.path, jar, { csrf: page.csrf });
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    const html = await res.text();
    expect(refreshOf(html)).toBeUndefined();
    expect(html).not.toContain("/auth/");
    // No interaction result was written, and the context was not used up.
    const interaction = await oidc.Interaction.find(page.uid);
    expect(interaction).toBeDefined();
    expect(interaction!.result).toBeUndefined();
    expect(await new RedisEphemeral(redis).peek(`interaction-denial:${page.uid}`)).not.toBeNull();
    // The interaction now treats the browser as signed out: the ordinary sign-in.
    const again = await get(`/interaction/${page.uid}`, jar);
    expect(again.headers.get("location")).toBe(`/login?uid=${page.uid}`);
  });

  const denialRaw = (uid: string) => new RedisEphemeral(redis).peek(`interaction-denial:${uid}`);

  it("#458-1 POST Back, then a GET of the interaction before the resume, then Back again: refused, nothing reissued", async () => {
    const jar = new Jar();
    const page = await outcomePage(RES, jar, "i458-one@example.test", { state: "s-458-1" });
    const first = await post(page.path, jar, { csrf: page.csrf });
    expect(first.status).toBe(200);
    // Before the browser follows the resume URL: the interaction GET (and a /denied reload) must not issue a new
    // context; both answer with the finished page, no redirect to /denied.
    for (const path of [`/interaction/${page.uid}`, page.path]) {
      const res = await get(path, jar);
      expect(res.status, path).toBe(400);
      expect(res.headers.get("location"), path).toBeNull();
    }
    expect(await denialRaw(page.uid)).toBe('{"consumed":true}');
    const second = await post(page.path, jar, { csrf: page.csrf });
    expect(second.status).toBe(400);
    expect(refreshOf(await second.text())).toBeUndefined();
    // The first Back still ends the app's sign-in exactly once.
    expectBareDenial((await leave(first, jar)).callback, "s-458-1");
  });

  it("#458-1 concurrent GETs and Backs: exactly one Back proceeds, and no GET reissues a context", async () => {
    const jar = new Jar();
    const page = await outcomePage(RES, jar, "i458-race@example.test", { state: "s-458-r" });
    const results = await Promise.all([
      post(page.path, jar, { csrf: page.csrf }),
      get(`/interaction/${page.uid}`, jar),
      post(page.path, jar, { csrf: page.csrf }),
      get(`/interaction/${page.uid}`, jar),
      post(page.path, jar, { csrf: page.csrf }),
      get(page.path, jar),
    ]);
    const backs = [results[0], results[2], results[4]];
    expect(backs.filter((r) => r!.status === 200)).toHaveLength(1);
    // Whatever the GETs did, the context ends consumed: a further Back finds nothing.
    expect(await denialRaw(page.uid)).toBe('{"consumed":true}');
    expect((await post(page.path, jar, { csrf: page.csrf })).status).toBe(400);
    expectBareDenial(
      (
        await leave(
          backs.find((r) => r!.status === 200)!,
          jar,
        )
      ).callback,
      "s-458-r",
    );
  });

  it("#458-2 a pending request for app A, then refused at app B: B is checked with A, and an update keeps both", async () => {
    const email = "i458-two@example.test";
    const jar = new Jar();
    const a = await outcomePage(RES, jar, email, { state: "s-a" });
    expect((await post(`/interaction/${a.uid}/request`, jar, { csrf: a.csrf, app: RES })).status).toBe(303);
    const sub = (await principalOf(email))!;
    const b = await outcomePage(RES_B, jar, undefined, { state: "s-b" });
    expect(b.html).toContain("already asked for access.");
    // The update form, submitted as it is, asks for both.
    expect(b.html).toMatch(new RegExp(`name="app" value="${RES}" checked`));
    expect(b.html).toMatch(new RegExp(`name="app" value="${RES_B}" checked`));
    const checked = [...b.html.matchAll(/name="app" value="([^"]+)" checked/g)].map((m) => m[1]);
    const form = new URLSearchParams({ csrf: b.csrf });
    for (const v of checked) form.append("app", v!);
    const update = await post(`/interaction/${b.uid}/request`, jar, form);
    expect(update.status).toBe(303);
    const row = await db.query("SELECT apps FROM connection_requests WHERE principal_id = $1 AND status = 'pending'", [
      sub,
    ]);
    expect(row.rows).toHaveLength(1);
    expect([...(row.rows[0].apps as string[])].sort()).toEqual([RES, RES_B].sort());
    // Reload: both still checked.
    const reload = await (await get(b.path, jar)).text();
    expect(reload).toMatch(new RegExp(`name="app" value="${RES}" checked`));
    expect(reload).toMatch(new RegExp(`name="app" value="${RES_B}" checked`));
  });

  it("#458-3 an unnamed registered client: offered under the generic label, requestable, and only that verified id", async () => {
    const email = "i458-three@example.test";
    const jar = new Jar();
    const page = await outcomePage(RES_UNNAMED, jar, email, { state: "s-unnamed" });
    expect(page.html).toMatch(new RegExp(`name="app" value="${RES_UNNAMED}" checked`));
    expect(visible(page.html)).not.toContain(RES_UNNAMED);
    const sub = (await principalOf(email))!;
    const form = new URLSearchParams({ csrf: page.csrf });
    form.append("app", RES_UNNAMED);
    form.append("app", "made-up-client");
    expect((await post(`/interaction/${page.uid}/request`, jar, form)).status).toBe(303);
    const row = await db.query("SELECT apps FROM connection_requests WHERE principal_id = $1 AND status = 'pending'", [
      sub,
    ]);
    expect(row.rows[0].apps).toEqual([RES_UNNAMED]);
  });

  it("R10 a session whose principal is gone gets the ordinary sign-in, and its outcome page sends it there", async () => {
    const jar = new Jar();
    jar.set("identity_auth", (await sessions().create("00000000-0000-4000-8000-000000000000")).token);
    const a = await authorize(RES, jar);
    expect(a.loginUrl).toMatch(/^\/login\?uid=/);
    expect(a.loginUrl).not.toContain("fresh=1");
    const uid = new URL(a.loginUrl!, issuer).searchParams.get("uid")!;
    const page = await get(`/interaction/${uid}/denied`, jar);
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe(`/interaction/${uid}`);
    expect((await post(`/interaction/${uid}/denied`, jar, { csrf: "x" })).status).toBe(403);
  });

  it("R10 the page decides from the server only: forged query values change nothing", async () => {
    const jar = new Jar();
    const page = await outcomePage(RES, jar, "r10-forged@example.test");
    const forged = await get(`${page.path}?reason=suspended&app=Evil%20App&client_id=${PUB}&uid=x`, jar);
    const html = visible(await forged.text());
    expect(html).toContain("No access to Restricted app yet");
    expect(html).not.toContain("Evil");
    expect(html).not.toContain("suspended");
    // A forged context (another client) for this interaction is not this interaction's: refused, nothing finished.
    const sub = (await principalOf("r10-forged@example.test"))!;
    await new RedisEphemeral(redis).put(
      `interaction-denial:${page.uid}`,
      JSON.stringify({ p: sub, c: PUB, s: "forged" }),
      60,
    );
    expect((await post(page.path, jar, { csrf: page.csrf })).status).toBe(400);
    // The interaction decides afresh on the next view, and a new context is bound to this session.
    const again = await get(page.path, jar);
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe(`/interaction/${page.uid}`);
    const fixed = await follow(await get(`/interaction/${page.uid}`, jar), jar, `/interaction/${page.uid}`);
    expect(fixed.deniedUrl).toBe(page.path);
    expectBareDenial((await back(page.path, jar, page.csrf)).callback);
  });

  it("R10 a lapsed remembered client: the proof goes back to the interaction, which admits at a public app", async () => {
    const email = "r10-slow@example.test";
    const jar = new Jar();
    const a = await authorize(PUB, jar, { state: "s-slow" });
    const uid = new URL(a.loginUrl!, issuer).searchParams.get("uid")!;
    // The 10-minute record of which app asked is gone; the interaction (its own client_id) is not.
    expect(await new RedisEphemeral(redis).take(`interaction-client:${uid}`)).toBe(PUB);
    const { res } = await codeSignIn(a.loginUrl!, email, jar);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("form-action 'none'");
    const next = refreshOf(await res.text())!;
    expect(next).toBe(`/interaction/${uid}`);
    const end = await follow(await get(next, jar), jar, next);
    expect(end.callback?.searchParams.get("code")).toBeTruthy();
    expect(end.callback?.searchParams.get("state")).toBe("s-slow");
    const sub = (await principalOf(email))!;
    expect(await admissionsOf(sub)).toEqual([PUB]);
    const audit = await db.query(
      "SELECT event, detail FROM audit_log WHERE principal_id = $1 AND event LIKE 'login.%' ORDER BY id",
      [sub],
    );
    expect(audit.rows.map((r) => r.event)).toEqual(["login.not_authorized", "login.granted"]);
    expect(audit.rows[0].detail).not.toHaveProperty("clientId");
    expect(audit.rows[1].detail).toMatchObject({ clientId: PUB, via: "session" });
  });

  it("R10 an expired interaction: identity's own sign-in, no callback made up, no app link", async () => {
    const jar = new Jar();
    const page = await outcomePage(RES, jar, "r10-expired@example.test");
    const interaction = await oidc.Interaction.find(page.uid);
    await interaction!.destroy();
    for (const res of [await get(page.path, jar), await post(page.path, jar, { csrf: page.csrf })]) {
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("This sign-in has expired");
      expect(html).toContain('href="/login"');
      expect(html).not.toContain(rpBase);
      expect(html).not.toContain("res.example");
    }
  });

  it("R10 before a proof, nothing differs by account: the login page and the code step answer alike", async () => {
    const suspended = "r10-pre-susp@example.test";
    const restricted = "r10-pre-res@example.test";
    await store.revoke(await pid(store.verifiedLogin("email", suspended)), adminId);
    await pid(store.verifiedLogin("email", restricted));
    const answers: string[] = [];
    for (const email of ["r10-pre-unknown@example.test", suspended, restricted]) {
      const jar = new Jar();
      const a = await authorize(RES, jar, {}, "&reason=suspended&app=Evil");
      await resetLimits();
      const login = await get(`${a.loginUrl!}&reason=suspended&app=Evil`, jar);
      const html = await login.text();
      expect(visible(html)).not.toContain("Evil");
      const start = await post("/login/start", jar, { csrf: csrfOf(html), via: "email", identifier: email });
      answers.push(`${login.status} ${start.status} ${start.headers.get("location")}`);
    }
    expect(new Set(answers).size).toBe(1);
  });

  // ---- suspension wins ----------------------------------------------------------------------------

  async function gatesAfterSuspension(client: string, email: string, suspend: (sub: string) => Promise<void>) {
    const jar = new Jar();
    const { callback, verifier } = await signInAt(client, email, jar);
    const t = await exchange(client, callback!, verifier);
    expect(t.status).toBe(200);
    // A second code, issued before the suspension and exchanged after it.
    const pending = await authorize(client, jar);
    expect(pending.callback, "SSO issues a code").toBeDefined();
    const sub = (await principalOf(email))!;

    await suspend(sub);

    // Token: the pre-issued code is refused.
    expect((await exchange(client, pending.callback!, pending.verifier)).status).toBe(400);
    // Refresh: refused.
    expect((await refresh(client, t.json.refresh_token as string)).status).toBe(400);
    // Userinfo with a token issued before: refused.
    expect((await userinfo(t.json.access_token as string)).status).toBe(401);
    // A new authorization from the same browser (the provider session is still there): no code.
    const again = await authorize(client, jar);
    expect(again.callback).toBeUndefined();
    expect(again.res.status, "a clean refusal, not a server error").not.toBe(500);
    // A cold sign-in with a fresh code: no code either, and signing in again creates nothing.
    const coldJar = new Jar();
    const cold = await signInAt(client, email, coldJar);
    expect(cold.callback).toBeUndefined();
    // Both refusals show the suspension, with no request form (AUTH-P2-R10).
    for (const page of [again, cold]) {
      expect(page.deniedUrl).toBeDefined();
      const html = await page.res.text();
      expect(html).toContain("Your access is suspended");
      expect(html).not.toContain("/request");
    }
    return sub;
  }

  it("suspended public-only person: denied at login, code, token, refresh and userinfo; signup can't reactivate", async () => {
    const email = "suspend-pub@example.test";
    const sub = await gatesAfterSuspension(PUB, email, async (s) => {
      expect(await store.revoke(s, adminId)).toBe(true);
    });
    // Still exactly the one admission, still suspended, no second connection row, one admitted audit row.
    expect(await admissionsOf(sub)).toEqual([PUB]);
    expect((await store.principal(sub))!.connection).toBe("revoked");
    expect(await count("connections", `principal_id = '${sub}' AND source = 'suspension'`)).toBe(1);
    expect(await count("audit_log", `event = 'connection.admitted' AND principal_id = '${sub}'`)).toBe(1);

    // The admin can find them (a person with no connection row), and lifting the suspension restores
    // the admission and NOTHING more: they are not global.
    const row = (await store.connections()).find((c) => c.principalId === sub)!;
    expect(row).toMatchObject({ status: "revoked", global: false, clients: [PUB] });
    expect(await store.reconnect(sub, adminId)).toBe(true);
    const after = await store.principal(sub);
    expect(after).toMatchObject({ connection: "none", admittedClients: [PUB] });
    const jar = new Jar();
    expect((await signInAt(PUB, email, jar)).callback).toBeDefined();
    expect((await signInAt(RES, email, new Jar())).callback).toBeUndefined();
  });

  it("suspended person with a global connection: denied at every gate, at a public and a restricted app", async () => {
    const email = "suspend-global@example.test";
    const sub = await store.addConnection("email", email, adminId);
    await store.admitPublic(sub, PUB); // "global" outcome: no row is needed
    expect(await admissionsOf(sub)).toEqual([]);
    for (const client of [PUB, RES]) {
      const conn = await db.query("SELECT status FROM connections WHERE principal_id = $1", [sub]);
      if (conn.rows[0].status === "revoked") await store.reconnect(sub, adminId);
      await gatesAfterSuspension(client, email, async (s) => {
        expect(await store.revoke(s, adminId)).toBe(true);
      });
    }
  });

  it("a person who is both admitted and later suspended stays suspended after a Google link", async () => {
    const email = "linked-susp@gmail.com";
    const sub = await pid(store.verifiedLogin("email", email));
    await store.admitPublic(sub, PUB);
    await store.revoke(sub, adminId);
    const linked = await store.verifiedGoogleLogin("900000000000000000001", email, true);
    expect(linked).toMatchObject({ kind: "ok", principalId: sub, linked: true, created: false });
    expect((await store.principal(sub))!.connection).toBe("revoked");
    expect(await store.admitPublic(sub, "otherapp")).toBe("suspended");
    expect(await admissionsOf(sub)).toEqual([PUB]);
  });

  // ---- race and replay ----------------------------------------------------------------------------

  it("two parallel first sign-ins make one principal, one identity, one admission, one audit row", async () => {
    const email = "race@example.test";
    const results = await Promise.all([store.verifiedLogin("email", email), store.verifiedLogin("email", email)]);
    expect(results.every((r) => r.kind === "ok")).toBe(true);
    const ids = new Set(results.map((r) => (r.kind === "ok" ? r.principalId : "")));
    expect(ids.size).toBe(1);
    const sub = [...ids][0]!;
    expect(results.filter((r) => r.kind === "ok" && r.created)).toHaveLength(1);
    expect(await count("identities", `method = 'email' AND identifier = '${email}'`)).toBe(1);
    expect(await count("principals", `id = '${sub}'`)).toBe(1);

    const admits = await Promise.all(Array.from({ length: 6 }, () => store.admitPublic(sub, PUB)));
    expect(admits.filter((o) => o === "admitted")).toHaveLength(1);
    expect(admits.filter((o) => o === "already")).toHaveLength(5);
    expect(await admissionsOf(sub)).toEqual([PUB]);
    expect(await count("audit_log", `event = 'connection.admitted' AND principal_id = '${sub}'`)).toBe(1);
  });

  it("an admission racing a suspension never leaves an admitted-and-active person after the suspension", async () => {
    const sub = await pid(store.verifiedLogin("email", "race-susp@example.test"));
    await store.admitPublic(sub, PUB); // so there is something to suspend
    await Promise.all([store.admitPublic(sub, "app-two"), store.revoke(sub, adminId)]);
    expect((await store.principal(sub))!.connection).toBe("revoked");
  });

  it("two browsers finishing a Google sign-up at once end with one principal and one admission", async () => {
    google.next = { subject: "940000000000000000001", email: "twin@gmail.com", authoritative: true };
    const jars = [new Jar(), new Jar()];
    const starts = await Promise.all(jars.map((j) => googleStart(j)));
    const done = await Promise.all(
      starts.map((st, i) =>
        get(`/login/google/callback?${new URLSearchParams({ code: "abc", state: st.state })}`, jars[i]!),
      ),
    );
    expect(done.map((r) => r.status)).toEqual([303, 303]);
    const codes = await Promise.all(done.map((r, i) => follow(r, jars[i]!)));
    expect(codes.every((c) => c.callback)).toBe(true);
    expect(await count("identities", "method = 'google' AND identifier = '940000000000000000001'")).toBe(1);
    const sub = (await db.query("SELECT principal_id FROM identities WHERE identifier = '940000000000000000001'"))
      .rows[0].principal_id as string;
    expect(await count("identities", `principal_id = '${sub}'`)).toBeLessThanOrEqual(2);
    expect(await admissionsOf(sub)).toEqual([PUB]);
    expect(await count("audit_log", `event = 'connection.admitted' AND principal_id = '${sub}'`)).toBe(1);
  });

  it("a replayed authorization code is refused and adds nothing", async () => {
    const email = "replay@example.test";
    const { callback, verifier } = await signInAt(PUB, email, new Jar());
    const principals = await count("principals");
    const first = await exchange(PUB, callback!, verifier);
    expect(first.status).toBe(200);
    const second = await exchange(PUB, callback!, verifier);
    expect(second.status).toBe(400);
    expect(second.json.error).toBe("invalid_grant");
    // oidc-provider revokes what the code produced when it is replayed.
    expect((await userinfo(first.json.access_token as string)).status).toBe(401);
    expect(await count("principals")).toBe(principals);
    expect(await admissionsOf((await principalOf(email))!)).toEqual([PUB]);
  });

  it("a replayed email code is refused", async () => {
    const jar = new Jar();
    const a = await authorize(PUB, jar);
    const { res, code, csrf } = await codeSignIn(a.loginUrl!, "otp-replay@example.test", jar);
    expect(res.status).toBe(200);
    const again = await post("/login/verify", jar, { csrf, code });
    expect(again.status).not.toBe(200);
    expect(await count("identities", "identifier = 'otp-replay@example.test'")).toBe(1);
  });

  /** From /auth to Google's start: the state Identity sent Google, with the browser's live flow. */
  async function googleStart(jar: Jar) {
    const a = await authorize(PUB, jar);
    await get(a.loginUrl!, jar);
    const start = await get("/login/google", jar);
    return { a, state: new URL(start.headers.get("location")!).searchParams.get("state")! };
  }

  it("a replayed or wrong Google state is refused and creates nothing", async () => {
    google.next = { subject: "910000000000000000001", email: "g-replay@gmail.com", authoritative: true };
    // Wrong state on a live flow: refused and audited, nothing created.
    const jar = new Jar();
    const { state } = await googleStart(jar);
    const principals = await count("principals");
    const wrong = await get(`/login/google/callback?${new URLSearchParams({ code: "abc", state: "not-it" })}`, jar);
    expect(wrong.status).toBe(400);
    expect(
      await count("audit_log", "event = 'google.failed' AND detail->>'reason' = 'state_mismatch'"),
    ).toBeGreaterThan(0);
    expect(await count("principals")).toBe(principals);
    // The real state works once; replaying it afterwards is refused and adds nothing.
    const back = `/login/google/callback?${new URLSearchParams({ code: "abc", state })}`;
    // (the wrong attempt used up the stored state: single use, so the person must start again)
    expect((await get(back, jar)).status).toBe(400);
    const j2 = new Jar();
    const fresh = await googleStart(j2);
    const ok = await get(`/login/google/callback?${new URLSearchParams({ code: "abc", state: fresh.state })}`, j2);
    expect(ok.status).toBe(303);
    const after = await count("principals");
    expect(after).toBe(principals + 1);
    const replay = await get(`/login/google/callback?${new URLSearchParams({ code: "abc", state: fresh.state })}`, j2);
    expect(replay.status).not.toBe(303);
    expect(await count("principals")).toBe(after);
    expect(await count("identities", "method = 'google' AND identifier = '910000000000000000001'")).toBe(1);
  });

  // ---- policy cannot be chosen by the browser -----------------------------------------------------

  it("no query, form field or header from a browser can make a restricted app public", async () => {
    const email = "sneaky@example.test";
    const jar = new Jar();
    const a = await authorize(RES, jar, { admission: "public" }, "&admission=public&policy=public");
    expect(a.callback).toBeUndefined();
    const extraHeaders = { "x-admission": "public", "x-forwarded-admission": "public" };
    await get(a.loginUrl!, jar, extraHeaders);
    await resetLimits();
    const page = await get(a.loginUrl!, jar);
    const csrf = csrfOf(await page.text());
    await post("/login/start", jar, { csrf, via: "email", identifier: email, admission: "public", client_id: PUB });
    const res = await post("/login/verify", jar, {
      csrf,
      code: mailer.lastCode(email),
      admission: "public",
      client_id: PUB,
    });
    // Not authorized: back to the interaction (a navigating page), which shows the outcome page for RES.
    expect(res.status).toBe(200);
    const next = refreshOf(await res.text())!;
    expect((await follow(await get(next, jar), jar, next)).deniedUrl).toBe(`${next}/denied`);
    expect(await admissionsOf((await principalOf(email))!)).toEqual([]);
  });

  it("a person who is not admitted gets nothing from /admin", async () => {
    const jar = new Jar();
    expect((await signInAt(PUB, "noadmin@example.test", jar)).callback).toBeDefined();
    const res = await get("/admin", jar);
    expect(res.status).not.toBe(200);
  });

  // ---- email_verified ----------------------------------------------------------------------------

  it("email_verified is true only with stored evidence", async () => {
    // An address an admin typed in has none.
    const typed = await store.addConnection("email", "typed@example.test", adminId);
    expect((await store.principal(typed))!).toMatchObject({ label: "typed@example.test", emailVerified: false });
    // Proving it with a code stores it.
    await store.verifiedLogin("email", "typed@example.test");
    expect((await store.principal(typed))!.emailVerified).toBe(true);
    // A phone-only person has no email to verify.
    const phone = await pid(store.verifiedLogin("phone", "+32470000009"));
    expect((await store.principal(phone))!).toMatchObject({ emailVerified: false });
    const account = await new PrincipalAccounts(store).find(phone);
    expect(account!.email).toBeNull();
    expect(account!.emailVerified).toBeUndefined();
    // A Google account Google verified the address for.
    const g = await pid(store.verifiedGoogleLogin("920000000000000000001", "who@gmail.com", true));
    expect((await store.principal(g))!).toMatchObject({ label: "who@gmail.com", emailVerified: true });
  });

  // ---- linking ------------------------------------------------------------------------------------

  it("Google linking: an authoritative address joins the email principal; any other gets its own", async () => {
    const holder = await pid(store.verifiedLogin("email", "holder@gmail.com"));
    const joined = await store.verifiedGoogleLogin("930000000000000000001", "holder@gmail.com", true);
    expect(joined).toEqual({ kind: "ok", principalId: holder, created: false, linked: true });
    const other = await pid(store.verifiedLogin("email", "holder@corp.test"));
    const separate = await store.verifiedGoogleLogin("930000000000000000002", "holder@corp.test", false);
    expect(separate).toMatchObject({ kind: "ok", created: true });
    expect(separate.kind === "ok" && separate.principalId).not.toBe(other);
    // The same identifier twice never makes a second principal.
    expect(await store.verifiedGoogleLogin("930000000000000000002", "holder@corp.test", false)).toMatchObject({
      kind: "ok",
      principalId: separate.kind === "ok" ? separate.principalId : "",
      created: false,
    });
  });

  // ---- what the previous version would do ---------------------------------------------------------

  it("the previous version, reading only `connections`, finds a public-only person inactive (fails closed)", async () => {
    const sub = (await principalOf(NEWBIE))!;
    const old = await db.query("SELECT status FROM connections WHERE principal_id = $1", [sub]);
    // Old PrincipalAccounts.find: isActive = (connection.status === 'active'); no row means no access.
    expect(old.rows[0]?.status === "active").toBe(false);
    expect(await store.principal(sub)).toMatchObject({ connection: "none", admittedClients: [PUB] });
  });

  // ---- one account, per-client admission (addendum B, F13) --------------------------------------

  it("one account across clients: A registers, B joins by SSO with no second registration, C stays denied", async () => {
    const email = "one-account@example.test";
    const jar = new Jar();
    const a = await signInAt(PUB, email, jar);
    const ta = await exchange(PUB, a.callback!, a.verifier);
    expect(ta.status).toBe(200);
    const sub = (await principalOf(email))!;
    const principals = await count("principals");
    const identities = await count("identities", `principal_id = '${sub}'`);
    const mails = mailer.sent.length;

    // B, same browser, still-valid auth session: no code is asked for, no email is sent.
    const b = await authorize(PUB2, jar);
    expect(b.loginUrl, "no credential challenge").toBeUndefined();
    expect(b.callback).toBeDefined();
    const tb = await exchange(PUB2, b.callback!, b.verifier);
    expect(tb.status).toBe(200);
    expect(mailer.sent.length).toBe(mails);

    const idA = (await jwtVerify(ta.json.id_token as string, jwks, { issuer, audience: PUB })).payload;
    const idB = (await jwtVerify(tb.json.id_token as string, jwks, { issuer, audience: PUB2 })).payload;
    expect(idA.sub).toBe(sub);
    expect(idB.sub).toBe(sub); // one canonical sub, never pairwise
    expect(await count("principals")).toBe(principals);
    expect(await count("identities", `principal_id = '${sub}'`)).toBe(identities);
    expect(await admissionsOf(sub)).toEqual([PUB, PUB2].sort());
    expect(await count("audit_log", `event = 'connection.admitted' AND principal_id = '${sub}'`)).toBe(2);
    // A's tokens are untouched by B's admission.
    expect((await userinfo(ta.json.access_token as string)).status).toBe(200);

    // C (restricted), same browser: no code, no admission row, no connection row.
    const c = await authorize(RES, jar);
    expect(c.callback).toBeUndefined();
    expect(c.res.status, "a clean refusal, not a server error").not.toBe(500);
    expect(await admissionsOf(sub)).toEqual([PUB, PUB2].sort());
    expect(await count("connections", `principal_id = '${sub}'`)).toBe(0);
    expect(await count("principals")).toBe(principals);
  });

  it("the client reaches every OIDC gate, a code is bound to its client, and one client's admission can be dropped alone", async () => {
    const email = "gates@example.test";
    findAccountCalls.length = 0;
    const jar = new Jar();
    const a = await signInAt(PUB, email, jar);
    const ta = await exchange(PUB, a.callback!, a.verifier);
    expect(ta.status).toBe(200);
    expect((await userinfo(ta.json.access_token as string)).status).toBe(200);
    const ra = await refresh(PUB, ta.json.refresh_token as string);
    expect(ra.status).toBe(200);
    // The spy: never a null client at the gates the real provider uses.
    const gates = new Set(findAccountCalls.map((c) => c.gate));
    expect([...gates].sort()).toEqual(
      expect.arrayContaining(["AccessToken", "AuthorizationCode", "RefreshToken", "session"]),
    );
    expect(findAccountCalls.length).toBeGreaterThan(4);
    expect(findAccountCalls.filter((c) => c.clientId === null)).toEqual([]);
    expect(new Set(findAccountCalls.map((c) => c.clientId))).toEqual(new Set([PUB]));

    // A code issued to A cannot be redeemed by C (or B).
    const second = await authorize(PUB, jar);
    const stolen = await token(RES, {
      grant_type: "authorization_code",
      code: second.callback!.searchParams.get("code")!,
      redirect_uri: `${rpBase}/cb`,
      code_verifier: second.verifier,
    });
    expect(stolen.status).toBe(400);

    // Join B, then drop only A's admission: A's refresh and userinfo fail, B keeps working.
    const b = await authorize(PUB2, jar);
    const tb = await exchange(PUB2, b.callback!, b.verifier);
    expect(tb.status).toBe(200);
    const sub = (await principalOf(email))!;
    await db.query("DELETE FROM client_admissions WHERE principal_id = $1 AND client_id = $2", [sub, PUB]);
    expect((await refresh(PUB, ra.json.refresh_token as string)).status).toBe(400);
    expect((await userinfo(ra.json.access_token as string)).status).toBe(401);
    expect((await refresh(PUB2, tb.json.refresh_token as string)).status).toBe(200);
    expect((await userinfo(tb.json.access_token as string)).status).toBe(200);
  });

  it("a client switched back to restricted stops honouring the admissions it handed out", async () => {
    // Same data, a provider that reads PUB as restricted: simulated by the policy filter every gate applies.
    const { underPolicies, decide } = await import("../src/admission.ts");
    const sub = (await principalOf(NEWBIE))!;
    const account = (await new PrincipalAccounts(store).find(sub))!;
    expect(
      decide(
        underPolicies(account, () => "public"),
        PUB,
      ).allow,
    ).toBe(true);
    expect(
      decide(
        underPolicies(account, () => "restricted"),
        PUB,
      ).allow,
    ).toBe(false);
  });

  // ---- typed outcomes in the audit (F15) ----------------------------------------------------------

  it("sign-in outcomes are audited with the typed reason, and the finer cause beside it", async () => {
    const email = "outcomes@example.test";
    const denied = await signInAt(RES, email, new Jar());
    expect(denied.callback).toBeUndefined();
    const sub = (await principalOf(email))!;
    const last = async (event: string, where = "true") =>
      (
        await db.query(
          `SELECT detail FROM audit_log WHERE principal_id = $1 AND event = $2 AND ${where} ORDER BY id DESC LIMIT 1`,
          [sub, event],
        )
      ).rows[0].detail as Record<string, unknown>;
    expect(await last("login.not_authorized")).toMatchObject({
      clientId: RES,
      reason: "restricted_client_denied",
      cause: "no_access",
    });

    const granted = await signInAt(PUB, email, new Jar());
    expect(granted.callback).toBeDefined();
    expect(await last("login.granted", "detail ? 'target'")).toMatchObject({
      clientId: PUB,
      via: "public_admission",
      subject: "existing",
    });

    await store.revoke(sub, adminId);
    expect((await signInAt(PUB, email, new Jar())).callback).toBeUndefined();
    expect(await last("login.not_authorized")).toMatchObject({
      clientId: PUB,
      reason: "suspended",
      cause: "suspended",
    });

    // A brand-new person is `new`.
    const fresh = "outcomes-new@example.test";
    expect((await signInAt(PUB, fresh, new Jar())).callback).toBeDefined();
    const row = await db.query("SELECT detail FROM audit_log WHERE event = 'login.granted' AND principal_id = $1", [
      (await principalOf(fresh))!,
    ]);
    expect(row.rows[0].detail).toMatchObject({ subject: "new" });
  });

  it("an identifier nobody proved can't earn a public admission (needs_verification)", async () => {
    const p = await db.query("INSERT INTO principals DEFAULT VALUES RETURNING id");
    const id = p.rows[0].id as string;
    await db.query(
      "INSERT INTO identities (method, identifier, principal_id) VALUES ('email', 'unproved@example.test', $1)",
      [id],
    );
    expect(await store.admitPublic(id, PUB)).toBe("needs_verification");
    expect(await admissionsOf(id)).toEqual([]);
    await store.verifiedLogin("email", "unproved@example.test");
    expect(await store.admitPublic(id, PUB)).toBe("admitted");
  });

  // ---- Google exception to the linking rule, pinned (addendum E, F17) --------------------------

  async function googleFinish(identity: {
    subject: string;
    email: string | null;
    authoritative: boolean;
    workspace?: boolean;
  }) {
    google.next = identity;
    const jar = new Jar();
    const { state } = await googleStart(jar);
    const res = await get(`/login/google/callback?${new URLSearchParams({ code: "abc", state })}`, jar);
    expect(res.status).toBe(303);
    return identity.subject;
  }
  const lastGoogleAudit = async (principalId: string) =>
    (
      await db.query(
        "SELECT detail FROM audit_log WHERE event = 'google.verified' AND principal_id = $1 ORDER BY id DESC LIMIT 1",
        [principalId],
      )
    ).rows[0].detail as Record<string, unknown>;

  it("Google links by verified address only where Google is the authority, and says so in the audit", async () => {
    // Gmail: joins the principal that holds the address (proved earlier by a code).
    const gm = await pid(store.verifiedLogin("email", "pinned@gmail.com"));
    await googleFinish({
      subject: "950000000000000000001",
      email: "pinned@gmail.com",
      authoritative: true,
      workspace: false,
    });
    expect(await lastGoogleAudit(gm)).toEqual({ linked: true, joinedExisting: true, hd: false });
    expect((await store.principal(gm))!.methods).toEqual(["email", "google"]);

    // Workspace (`hd`): same exception, flagged.
    const ws = await pid(store.verifiedLogin("email", "pinned@workspace.test"));
    await googleFinish({
      subject: "950000000000000000002",
      email: "pinned@workspace.test",
      authoritative: true,
      workspace: true,
    });
    expect(await lastGoogleAudit(ws)).toEqual({ linked: true, joinedExisting: true, hd: true });

    // Not the authority (no hd, not Gmail): its own principal; the address-holder is untouched.
    const holder = await pid(store.verifiedLogin("email", "pinned@elsewhere.test"));
    await googleFinish({
      subject: "950000000000000000003",
      email: "pinned@elsewhere.test",
      authoritative: false,
      workspace: false,
    });
    const own = (
      await db.query(
        "SELECT principal_id FROM identities WHERE method = 'google' AND identifier = '950000000000000000003'",
      )
    ).rows[0].principal_id as string;
    expect(own).not.toBe(holder);
    expect(await lastGoogleAudit(own)).toEqual({ linked: false, joinedExisting: false, hd: false });
    expect((await store.principal(holder))!.methods).toEqual(["email"]);

    // Authority but nobody held the address: a new principal, address now a verified email identity.
    await googleFinish({
      subject: "950000000000000000004",
      email: "brand-new@gmail.com",
      authoritative: true,
      workspace: false,
    });
    const fresh = (
      await db.query(
        "SELECT principal_id FROM identities WHERE identifier = 'brand-new@gmail.com' AND method = 'email'",
      )
    ).rows[0].principal_id as string;
    expect(await lastGoogleAudit(fresh)).toEqual({ linked: true, joinedExisting: false, hd: false });
    expect((await store.principal(fresh))!.emailVerified).toBe(true);
  });

  it("linking never lifts a suspension, grants a role or an admission by itself", async () => {
    const email = "link-susp2@gmail.com";
    const sub = await pid(store.verifiedLogin("email", email));
    await store.admitPublic(sub, PUB);
    await store.revoke(sub, adminId);
    await googleFinish({ subject: "950000000000000000005", email, authoritative: true, workspace: false });
    expect((await store.principal(sub))!).toMatchObject({
      connection: "revoked",
      isAdmin: false,
      admittedClients: [PUB],
    });
    // A person linked in by Google gets no admission to a client they never reached.
    const other = await pid(store.verifiedLogin("email", "link-plain@gmail.com"));
    await googleFinish({
      subject: "950000000000000000006",
      email: "link-plain@gmail.com",
      authoritative: true,
      workspace: false,
    });
    expect(await admissionsOf(other)).toEqual([PUB]); // only the client the sign-in was for (googleStart uses PUB)
    expect(await admissionsOf(other)).not.toContain(PUB2);
  });

  it("a role chosen in a form is not a role: the account gets none", async () => {
    const email = "role-form@example.test";
    const jar = new Jar();
    const a = await authorize(PUB, jar);
    await resetLimits();
    const page = await get(a.loginUrl!, jar);
    const csrf = csrfOf(await page.text());
    await post("/login/start", jar, {
      csrf,
      via: "email",
      identifier: email,
      role: "identity.admin",
      is_admin: "true",
    });
    const res = await post("/login/verify", jar, {
      csrf,
      code: mailer.lastCode(email),
      role: "identity.admin",
      is_admin: "true",
    });
    expect(res.status).toBe(200);
    const sub = (await principalOf(email))!;
    expect((await store.principal(sub))!).toMatchObject({ isAdmin: false, connection: "none" });
    expect((await new PrincipalAccounts(store).find(sub))!.roles).toEqual([]);
  });

  it("a phone number proved by SMS is admitted to a public client too, with no email claim", async () => {
    const phone = "+32470000123";
    const jar = new Jar();
    const a = await authorize(PUB, jar);
    await resetLimits();
    const page = await get(a.loginUrl!, jar);
    const csrf = csrfOf(await page.text());
    const sent = await post("/login/start", jar, { csrf, via: "sms", identifier: phone });
    expect(sent.status).toBe(303);
    const code = /(\d{6})/.exec(sms.sent.at(-1)!.body)![1]!;
    const res = await post("/login/verify", jar, { csrf, code });
    expect(res.status).toBe(200);
    let location = refreshOf(await res.text())!;
    let callback: URL | undefined;
    for (let i = 0; i < 8 && !callback; i++) {
      const step = await get(location, jar);
      location = new URL(step.headers.get("location") ?? "/", issuer).href;
      if (location.startsWith(`${rpBase}/cb`)) callback = new URL(location);
    }
    expect(callback).toBeDefined();
    const t = await exchange(PUB, callback!, a.verifier);
    expect(t.status).toBe(200);
    const { payload } = await jwtVerify(t.json.id_token as string, jwks, { issuer, audience: PUB });
    const sub = (
      await db.query("SELECT principal_id FROM identities WHERE method = 'phone' AND identifier = $1", [phone])
    ).rows[0].principal_id as string;
    expect(payload.sub).toBe(sub);
    expect(payload.email).toBeUndefined();
    expect(payload.email_verified).toBeUndefined();
    expect(payload.roles).toEqual([]);
    expect(await admissionsOf(sub)).toEqual([PUB]);
  });

  // ---- no extra registration fields (addendum A7) ------------------------------------------------

  it("the sign-in forms collect no app fields", async () => {
    const jar = new Jar();
    const a = await authorize(PUB, jar);
    const html = await (await get(a.loginUrl!, jar)).text();
    const names = [...html.matchAll(/<(?:input|select|textarea)[^>]*\bname="([^"]+)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const n of names) expect(["csrf", "via", "identifier", "code"], n).toContain(n);
  });

  // ---- counts -------------------------------------------------------------------------------------

  it("the summary counts public admissions apart from admin connections", async () => {
    const counts = await store.auditCounts(new Date(0));
    const globalActive = await count("connections", "status = 'active'");
    expect(counts.activeConnections).toBe(globalActive);
    expect(counts.publicAdmissions).toBe(
      Number((await db.query("SELECT count(DISTINCT principal_id) n FROM client_admissions")).rows[0].n),
    );
    expect(counts.publicAdmissions).toBeGreaterThan(0);
  });
});

// ---- the migration, on data from before it ---------------------------------------------------------

describe.skipIf(!DATABASE_URL)("migration 006 on a database from before it", () => {
  const dbName = `identity_mig_${randomBytes(4).toString("hex")}`;
  let admin: pg.Pool;
  let pool: pg.Pool;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const u = new URL(DATABASE_URL!);
    u.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: u.href, max: 2 });
    pool.on("error", () => undefined); // the database is dropped with FORCE while idle clients close
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("leaves pending requests, connections and suspensions exactly as they were, and runs once", async () => {
    const dir = path.join(import.meta.dirname, "../migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(files.at(-1)).toBe("006_public_admission.sql");
    await pool.query(
      "CREATE TABLE schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const f of files.slice(0, -1)) {
      await pool.query(readFileSync(path.join(dir, f), "utf8"));
      await pool.query("INSERT INTO schema_migrations (version) VALUES ($1)", [f]);
    }
    // Data from before: pending, approved and rejected requests; an active, a revoked and a bootstrap connection.
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = await pool.query("INSERT INTO principals DEFAULT VALUES RETURNING id");
      ids.push(p.rows[0].id);
      await pool.query(
        "INSERT INTO identities (method, identifier, principal_id, verified_at) VALUES ('email', $1, $2, now())",
        [`old${i}@example.test`, ids[i]],
      );
    }
    await pool.query("INSERT INTO connections (principal_id, status) VALUES ($1, 'active')", [ids[0]]);
    await pool.query("INSERT INTO connections (principal_id, status, revoked_at) VALUES ($1, 'revoked', now())", [
      ids[1],
    ]);
    await pool.query("INSERT INTO connection_requests (principal_id) VALUES ($1), ($2), ($3)", [
      ids[2],
      ids[3],
      ids[4],
    ]);
    await pool.query(
      "INSERT INTO connection_requests (principal_id, status, decided_at) VALUES ($1, 'rejected', now())",
      [ids[5]],
    );
    const snap = async () => ({
      requests: (await pool.query("SELECT id, principal_id, status FROM connection_requests ORDER BY id")).rows,
      connections: (
        await pool.query(
          "SELECT principal_id, status, granted_by, revoked_at IS NOT NULL AS revoked FROM connections ORDER BY principal_id",
        )
      ).rows,
    });
    const before = await snap();
    expect(before.requests.filter((r) => r.status === "pending")).toHaveLength(3);

    const store = new PgIdentityStore(pool.options.connectionString!);
    try {
      expect(await store.migrate()).toEqual(["006_public_admission.sql"]);
      expect(await snap()).toEqual(before);
      expect(await store.migrate()).toEqual([]);
      // Legacy connections have no source (an admin's); nobody is admitted to anything.
      expect((await pool.query("SELECT count(*) n FROM connections WHERE source IS NOT NULL")).rows[0].n).toBe("0");
      expect((await pool.query("SELECT count(*) n FROM client_admissions")).rows[0].n).toBe("0");
      expect(await store.pendingRequests()).toHaveLength(3);
    } finally {
      await store.close();
    }
  });
});

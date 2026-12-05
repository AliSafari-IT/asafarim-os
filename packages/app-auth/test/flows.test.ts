/**
 * End-to-end flows through `auth.handle()` against a real PostgreSQL (APP_AUTH_TEST_DATABASE_URL, an admin URL: each
 * run creates and drops its own database). Skipped when the variable is unset.
 */
import { randomBytes } from "node:crypto";

import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { MailMessage, Queryable } from "../src/config.ts";
import { migrate } from "../src/migrations.ts";
import { type AppAuth, createAppAuth } from "../src/server.ts";

const ADMIN = process.env.APP_AUTH_TEST_DATABASE_URL;
const ORIGIN = "https://testora.test";

describe.skipIf(!ADMIN)("app-auth flows (PostgreSQL)", () => {
  const dbName = `app_auth_test_${randomBytes(4).toString("hex")}`;
  let admin: pg.Client;
  let pool: pg.Pool;
  let now = Date.parse("2026-12-05T12:00:00Z");
  let failing = false;
  const mail: MailMessage[] = [];

  /** The pool, but every query fails while `failing` is set (a database outage). */
  const db: Queryable = {
    query: (text, params) => {
      if (failing) return Promise.reject(Object.assign(new Error("connection refused"), { name: "ConnectionError" }));
      return pool.query(text, params) as never;
    },
  };

  const make = (patch: Partial<Parameters<typeof createAppAuth>[0]> = {}): AppAuth =>
    createAppAuth({
      origin: ORIGIN,
      appName: "Testora",
      db,
      secret: "test-secret-".repeat(4),
      mailer: { send: async (m) => void mail.push(m) },
      trustProxy: true,
      now: () => now,
      ...patch,
    });

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN });
    admin.on("error", () => undefined);
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    // DROP DATABASE … WITH (FORCE) in afterAll terminates idle clients (57P01); that is expected, not a test error.
    pool.on("error", () => undefined);
    expect(await migrate(pool)).toEqual([1]);
    expect(await migrate(pool)).toEqual([]); // idempotent
  });

  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 50)); // let fire-and-forget audit writes finish
    await pool?.end();
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  beforeEach(async () => {
    failing = false;
    mail.length = 0;
    now += 24 * 3600 * 1000; // a fresh day: no rate-limit windows carry over
    await pool.query(
      "TRUNCATE app_auth_users, app_auth_codes, app_auth_sessions, app_auth_challenges, app_auth_limits CASCADE",
    );
  });

  /** A tiny browser: one cookie jar, always same-origin. */
  function browser(auth: AppAuth, ip = "203.0.113.7") {
    const jar = new Map<string, string>();
    async function call(method: "GET" | "POST", route: string, body?: unknown, headers: Record<string, string> = {}) {
      const h = new Headers({ origin: ORIGIN, "x-forwarded-for": `198.51.100.1, ${ip}`, ...headers });
      if (jar.size) h.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
      if (body !== undefined) h.set("content-type", "application/json");
      const res = await auth.handle(
        new Request(`${ORIGIN}/api/auth${route}`, {
          method,
          headers: h,
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      for (const sc of res.headers.getSetCookie()) {
        const [pair, ...attrs] = sc.split(";");
        const [k, v] = pair!.split("=") as [string, string];
        if (attrs.some((a) => a.trim() === "Max-Age=0")) jar.delete(k);
        else jar.set(k, v);
      }
      return { status: res.status, body: (await res.json()) as Record<string, unknown>, res };
    }
    return { jar, call, post: (r: string, b: unknown = {}) => call("POST", r, b), get: (r: string) => call("GET", r) };
  }

  const lastCode = () => /\b(\d{6})\b/.exec(mail.at(-1)?.text ?? "")?.[1] ?? "";

  async function registerAndSignIn(auth: AppAuth, email = "new@example.com") {
    const b = browser(auth);
    expect((await b.post("/email/start", { email, intent: "register" })).status).toBe(202);
    const r = await b.post("/email/verify", { code: lastCode(), returnTo: "/runs" });
    expect(r.status).toBe(200);
    return { b, r };
  }

  it("registers with an e-mail code and starts a session on the app origin", async () => {
    const auth = make();
    const { b, r } = await registerAndSignIn(auth);
    expect(r.body).toMatchObject({ created: true, returnTo: "/runs", user: { email: "new@example.com" } });
    expect(mail).toHaveLength(1);
    expect(mail[0]!.subject).toContain("Testora");
    const sid = r.res.headers.getSetCookie().find((c) => c.startsWith("__Host-app-auth.sid="))!;
    expect(sid).toMatch(/HttpOnly/);
    expect(sid).toMatch(/Secure/);
    expect(sid).toMatch(/SameSite=Lax/);
    expect(sid).not.toMatch(/Domain=/);
    const s = await b.get("/session");
    expect(s.body.user).toMatchObject({ email: "new@example.com", fresh: true });
  });

  it("signs an existing account in, and rotates the session id", async () => {
    const auth = make();
    const { b } = await registerAndSignIn(auth);
    const before = b.jar.get("__Host-app-auth.sid");
    now += 61_000;
    await b.post("/email/start", { email: "new@example.com" });
    const r = await b.post("/email/verify", { code: lastCode() });
    expect(r.body.created).toBe(false);
    expect(b.jar.get("__Host-app-auth.sid")).not.toBe(before);
    const stale = browser(auth);
    stale.jar.set("__Host-app-auth.sid", before!);
    expect((await stale.get("/session")).body.user).toBeNull();
  });

  it("answers the same for an unknown address and sends nothing", async () => {
    const auth = make();
    const b = browser(auth);
    const r = await b.post("/email/start", { email: "nobody@example.com" });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ ok: true, expiresIn: 600 });
    expect(mail).toHaveLength(0);
    const v = await b.post("/email/verify", { code: "123456" });
    expect(v.body.error).toBe("invalid_code");
  });

  it("voids a code after five wrong attempts", async () => {
    const auth = make();
    const b = browser(auth);
    await b.post("/email/start", { email: "new@example.com", intent: "register" });
    const good = lastCode();
    const wrong = good === "000000" ? "111111" : "000000";
    for (let left = 4; left >= 0; left--) {
      const r = await b.post("/email/verify", { code: wrong });
      expect(r.body).toEqual({ error: "invalid_code", attemptsLeft: left });
    }
    const r = await b.post("/email/verify", { code: good });
    expect(r.status).toBe(429);
    expect(r.body.error).toBe("too_many");
  });

  it("refuses an expired code", async () => {
    const auth = make();
    const b = browser(auth);
    await b.post("/email/start", { email: "new@example.com", intent: "register" });
    now += 11 * 60_000;
    expect((await b.post("/email/verify", { code: lastCode() })).body.error).toBe("expired");
  });

  it("refuses a replayed code", async () => {
    const auth = make();
    const b = browser(auth);
    await b.post("/email/start", { email: "new@example.com", intent: "register" });
    const pending = b.jar.get("__Host-app-auth.pending")!;
    const code = lastCode();
    expect((await b.post("/email/verify", { code })).status).toBe(200);
    const attacker = browser(auth);
    attacker.jar.set("__Host-app-auth.pending", pending);
    expect((await attacker.post("/email/verify", { code })).body.error).toBe("used");
  });

  it("limits code e-mails per address and per IP", async () => {
    const auth = make({ limits: { sendPerIp: 3 } });
    const b = browser(auth);
    expect((await b.post("/email/start", { email: "a@example.com", intent: "register" })).status).toBe(202);
    const again = await b.post("/email/start", { email: "a@example.com", intent: "register" });
    expect(again.status).toBe(429);
    expect(again.body.retryAfter).toBeGreaterThan(0);
    await b.post("/email/start", { email: "b@example.com" });
    await b.post("/email/start", { email: "c@example.com" });
    expect((await b.post("/email/start", { email: "d@example.com" })).status).toBe(429);
    // Another client (the proxy's right-most entry differs) isn't affected; a spoofed left entry changes nothing.
    const other = browser(auth, "203.0.113.99");
    expect((await other.post("/email/start", { email: "e@example.com" })).status).toBe(202);
  });

  it("refuses cross-origin and non-JSON POSTs", async () => {
    const auth = make();
    const b = browser(auth);
    expect(
      (await b.call("POST", "/email/start", { email: "a@example.com" }, { origin: "https://evil.example" })).status,
    ).toBe(403);
    const res = await auth.handle(
      new Request(`${ORIGIN}/api/auth/email/start`, { method: "POST", headers: { origin: ORIGIN }, body: "email=a" }),
    );
    expect(res.status).toBe(415);
  });

  it("signs out here, or everywhere", async () => {
    const auth = make();
    const { b } = await registerAndSignIn(auth);
    now += 61_000;
    const second = browser(auth, "203.0.113.8");
    await second.post("/email/start", { email: "new@example.com" });
    await second.post("/email/verify", { code: lastCode() });
    expect((await b.post("/logout")).status).toBe(200);
    expect((await b.get("/session")).body.user).toBeNull();
    expect((await second.get("/session")).body.user).not.toBeNull();
    await second.post("/logout", { everywhere: true });
    expect((await second.get("/session")).body.user).toBeNull();
  });

  it("ends a session after the idle and absolute bounds", async () => {
    const auth = make({ session: { idleDays: 1, absoluteDays: 3 } });
    const { b } = await registerAndSignIn(auth);
    now += 25 * 3600 * 1000;
    expect((await b.get("/session")).body.user).toBeNull();
    const fresh = await registerAndSignIn(auth, "other@example.com");
    for (let i = 0; i < 3; i++) {
      now += 20 * 3600 * 1000;
      await fresh.b.get("/session");
    }
    now += 20 * 3600 * 1000; // 80 h > 3 days, though never idle for a day
    expect((await fresh.b.get("/session")).body.user).toBeNull();
  });

  it("keeps a session for at most 15 minutes while the database is unreachable (D3)", async () => {
    const auth = make();
    const { b } = await registerAndSignIn(auth);
    expect((await b.get("/session")).body.user).not.toBeNull();
    failing = true;
    now += 10 * 60_000;
    expect((await b.get("/session")).body.user).not.toBeNull();
    now += 6 * 60_000;
    expect((await b.get("/session")).body.user).toBeNull();
    failing = false;
  });

  it("needs a recent sign-in to add a passkey, and creates options for the app's own host", async () => {
    const auth = make();
    const { b } = await registerAndSignIn(auth);
    const ok = await b.post("/passkey/register/options");
    expect(ok.status).toBe(200);
    expect(ok.body.options).toMatchObject({ rp: { id: "testora.test", name: "Testora" } });
    expect(b.jar.has("__Host-app-auth.challenge")).toBe(true);
    now += 6 * 60_000;
    expect((await b.post("/passkey/register/options")).body.error).toBe("fresh_required");
  });

  it("offers passkey sign-in and refuses a forged response", async () => {
    const auth = make();
    const b = browser(auth);
    const o = await b.post("/passkey/login/options");
    expect(o.body.options).toMatchObject({ rpId: "testora.test", userVerification: "required" });
    const v = await b.post("/passkey/login/verify", {
      response: { id: "forged", rawId: "forged", type: "public-key", response: {} },
    });
    expect(v.body.error).toBe("passkey_failed");
    // The challenge is single use.
    expect((await b.post("/passkey/login/verify", { response: {} })).body.error).toBe("no_challenge");
  });

  it("locks out a disabled account and its sessions", async () => {
    const auth = make();
    const { b } = await registerAndSignIn(auth);
    await pool.query("UPDATE app_auth_users SET disabled_at = now()");
    expect((await b.get("/session")).body.user).toBeNull();
    now += 61_000;
    const c = browser(auth);
    await c.post("/email/start", { email: "new@example.com" });
    expect(mail).toHaveLength(1); // no code for a disabled account
  });

  it("sends no code to a new address when sign-up is closed", async () => {
    const auth = make({ allowSignup: false });
    const b = browser(auth);
    expect((await b.post("/email/start", { email: "new@example.com", intent: "register" })).status).toBe(202);
    expect(mail).toHaveLength(0);
  });

  it("answers 401 for account routes without a session", async () => {
    const auth = make();
    const b = browser(auth);
    expect((await b.get("/passkeys")).status).toBe(401);
    expect((await b.post("/logout")).status).toBe(401);
  });
});

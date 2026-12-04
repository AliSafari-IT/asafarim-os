/**
 * Shared helpers for the real-identity acceptance specs (P2d). The services, ports and the env read here are set by
 * scripts/dev/knowledge-identity-e2e.mjs.
 */
import { createHash, randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { expect, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import pg from "pg";

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set: run these specs through pnpm e2e:knowledge-identity`);
  return v;
};

export const KNOWLEDGE = process.env.KIE2E_BASE_URL ?? "http://localhost:4340";
export const ISSUER = () => env("KIE2E_ISSUER");
export const SESSION_COOKIE = "__Host-asafarim.session-token.knowledge";
/** Knowledge's runtime session keys (central-auth's store, prefix central-auth:knowledge) live in this Redis db. */
export const KNOWLEDGE_REDIS_DB = 12;

/** A synthetic address unique to this run and label: specs never share a person by accident. */
export const person = (label: string) => `${label}-${randomBytes(4).toString("hex")}@e2e.test`;

let pools: Record<string, pg.Pool> = {};
export function db(which: "knowledge" | "identity" | "core"): pg.Pool {
  const name = {
    knowledge: "KIE2E_KNOWLEDGE_DATABASE_URL",
    identity: "KIE2E_IDENTITY_DATABASE_URL",
    core: "KIE2E_CORE_DATABASE_URL",
  }[which];
  return (pools[which] ??= new pg.Pool({ connectionString: env(name), max: 2 }));
}
export async function closePools() {
  await Promise.all(Object.values(pools).map((p) => p.end()));
  pools = {};
}

/** The sign-in codes sent to `email` since `since` (ms), newest last. */
async function codesFor(email: string, since: number): Promise<string[]> {
  const res = await fetch(`${env("KIE2E_MAIL_URL")}/messages?to=${encodeURIComponent(email)}`);
  const all = (await res.json()) as { text: string; at: number }[];
  return all
    .filter((m) => m.at >= since)
    .map((m) => /\b(\d{6})\b/.exec(m.text)?.[1] ?? "")
    .filter(Boolean);
}

export async function latestCode(email: string, since: number): Promise<string> {
  let codes: string[] = [];
  await expect.poll(async () => (codes = await codesFor(email, since)).length, { timeout: 15_000 }).toBeGreaterThan(0);
  return codes.at(-1)!;
}

/** On identity's sign-in page: the email, then the code from the sink. Ends wherever identity sends the browser. */
export async function enterEmailAndCode(page: Page, email: string) {
  await expect(page).toHaveURL(new RegExp(`^${ISSUER()}/login`));
  await clearCodeLimits();
  const since = Date.now();
  await page.locator("#email").fill(email);
  await page.locator('form[action="/login/start"] button[type="submit"]').first().click();
  await page.locator("#code").fill(await latestCode(email, since));
  await page.locator("#code").locator("xpath=ancestor::form").locator('button[type="submit"]').click();
}

/** identity's own Redis db (the orchestrator's REDIS_DB.identity). */
export const IDENTITY_REDIS_DB = 11;

/**
 * identity limits codes to one per address a minute and ten per IP an hour, and every spec signs in from loopback.
 * Those limits are identity's own protections, tested in its suite (core/identity/test); here the harness clears the
 * send and verify counters before each code so one run can sign many synthetic people in, and the same person twice.
 */
export async function clearCodeLimits() {
  for (const pattern of ["oidc:sms-cd:*", "oidc:sms-rl:send-*", "oidc:sms-rl:verify-*"]) {
    const keys = (await redis(IDENTITY_REDIS_DB, "KEYS", pattern)) as string[];
    if (keys.length) await redis(IDENTITY_REDIS_DB, "DEL", ...keys);
  }
}

/** From any Knowledge page: Sign in, through identity's real email-code sign-in, back to Knowledge. */
export async function signInAtKnowledge(page: Page, email: string, from = "/") {
  await page.goto(from);
  await page.getByTestId("sign-in").click();
  await enterEmailAndCode(page, email);
  await page.waitForURL((u) => u.origin === KNOWLEDGE && !u.pathname.startsWith("/api/auth"), { timeout: 30_000 });
}

/** Signed in at Knowledge: its session cookie is set and the page offers no Sign in (the account menu renders only when opened). */
export async function isSignedIn(page: Page): Promise<boolean> {
  await page.waitForLoadState("load");
  const cookie = (await page.context().cookies(KNOWLEDGE)).some((c) => c.name === SESSION_COOKIE);
  return cookie && (await page.getByTestId("sign-in").count()) === 0;
}

/** identity's principal id (= the OIDC subject Knowledge sees) for an email, or null. */
export async function subjectOf(email: string): Promise<string | null> {
  const r = await db("identity").query<{ principal_id: string }>(
    "SELECT principal_id::text FROM identities WHERE method = 'email' AND identifier = $1",
    [email.toLowerCase()],
  );
  return r.rows[0]?.principal_id ?? null;
}

export async function sessionCookie(context: BrowserContext) {
  return (await context.cookies(KNOWLEDGE)).find((c) => c.name === SESSION_COOKIE);
}

/** One RESP command against the harness's Redis; returns the decoded reply. */
export function redis(dbIndex: number, ...cmd: string[]): Promise<unknown> {
  const u = new URL(env("KIE2E_REDIS_URL"));
  const encode = (parts: string[]) =>
    `*${parts.length}\r\n${parts.map((p) => `$${Buffer.byteLength(p)}\r\n${p}\r\n`).join("")}`;
  return new Promise((resolve, reject) => {
    const s = createConnection({ host: u.hostname, port: Number(u.port || 6379) });
    let buf = Buffer.alloc(0);
    const parse = (b: Buffer, at: number): [unknown, number] | null => {
      const end = b.indexOf("\r\n", at);
      if (end < 0) return null;
      const type = String.fromCharCode(b[at]!);
      const line = b.toString("utf8", at + 1, end);
      if (type === "+") return [line, end + 2];
      if (type === "-") return [new Error(line), end + 2];
      if (type === ":") return [Number(line), end + 2];
      if (type === "$") {
        const n = Number(line);
        if (n < 0) return [null, end + 2];
        if (b.length < end + 2 + n + 2) return null;
        return [b.toString("utf8", end + 2, end + 2 + n), end + 2 + n + 2];
      }
      if (type === "*") {
        const n = Number(line);
        const out: unknown[] = [];
        let pos = end + 2;
        for (let i = 0; i < n; i++) {
          const r = parse(b, pos);
          if (!r) return null;
          out.push(r[0]);
          pos = r[1];
        }
        return [out, pos];
      }
      return [new Error(`unexpected reply ${type}`), end + 2];
    };
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      const sel = parse(buf, 0);
      if (!sel) return;
      const reply = parse(buf, sel[1]);
      if (!reply) return;
      s.end();
      if (reply[0] instanceof Error) reject(reply[0]);
      else resolve(reply[0]);
    });
    s.on("error", reject);
    s.write(encode(["SELECT", String(dbIndex)]) + encode(cmd));
  });
}

/** Knowledge's session keys in its store (central-auth's prefix; `:s:` sessions, not sign-in flows). */
export async function knowledgeSessionKeys(): Promise<string[]> {
  return (await redis(KNOWLEDGE_REDIS_DB, "KEYS", "central-auth:knowledge:s:*")) as string[];
}

/** core-api's admin API with the harness's admin token. */
export async function coreAdmin(method: string, route: string, body?: unknown) {
  const res = await fetch(`${env("KIE2E_CORE_API_URL")}${route}`, {
    method,
    headers: { authorization: `Bearer ${env("KIE2E_CORE_ADMIN_TOKEN")}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** Every role_grants row in core-api for a subject. */
export async function grantRows(subject: string) {
  return (
    await db("core").query<{ role_key: string; granted_by: string }>(
      "SELECT role_key, granted_by FROM role_grants WHERE subject = $1 ORDER BY role_key",
      [subject],
    )
  ).rows;
}

/**
 * An ID token for the identity admin, issued to the Admin console's client (`core-admin`), through the real
 * authorization-code flow with PKCE and the same email-code sign-in. Identity's admin API (suspend) accepts only that.
 */
export async function adminIdToken(page: Page, request: APIRequestContext): Promise<string> {
  const callback = env("KIE2E_ADMIN_CALLBACK");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(8).toString("hex");
  const authorize = new URL(`${ISSUER()}/auth`);
  for (const [k, v] of Object.entries({
    client_id: "core-admin",
    response_type: "code",
    scope: "openid",
    redirect_uri: callback,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    nonce: randomBytes(8).toString("hex"),
  }))
    authorize.searchParams.set(k, v);
  // Nothing serves the callback: the code is read from the browser's request for it, which is made whether or not
  // it loads (route interception alone missed this navigation with CI's Chromium, which then showed an error page).
  let code = "";
  const seen = (url: string) => {
    if (url.startsWith(callback)) code ||= new URL(url).searchParams.get("code") ?? "";
  };
  page.on("request", (r) => seen(r.url()));
  page.on("framenavigated", (f) => seen(f.url()));
  await page.route(`${callback}**`, (route) => route.fulfill({ status: 200, body: "ok" }));
  await page.goto(authorize.href);
  await enterEmailAndCode(page, env("KIE2E_ADMIN_EMAIL"));
  await expect
    .poll(() => code, {
      timeout: 30_000,
      message: "core-admin's callback never came",
    })
    .not.toBe("")
    .catch(async (e: unknown) => {
      const text = (
        await page
          .locator("body")
          .innerText()
          .catch(() => "")
      )
        .replace(/\s+/g, " ")
        .slice(0, 400);
      throw new Error(`${String(e)}\nadmin browser at ${page.url()}: ${text}`);
    });
  const token = await request.post(`${ISSUER()}/token`, {
    form: {
      grant_type: "authorization_code",
      code,
      redirect_uri: callback,
      client_id: "core-admin",
      code_verifier: verifier,
    },
  });
  expect(token.status()).toBe(200);
  return ((await token.json()) as { id_token: string }).id_token;
}

/**
 * Row counts of every table in Knowledge's database, so "authentication wrote nothing" is checked against the whole
 * schema, not a list someone has to keep up to date.
 */
export async function knowledgeTableCounts(): Promise<Record<string, number>> {
  const k = db("knowledge");
  const tables = (
    await k.query<{ t: string }>(
      `SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS t FROM information_schema.tables
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_type = 'BASE TABLE' ORDER BY 1`,
    )
  ).rows.map((r) => r.t);
  const out: Record<string, number> = {};
  // analytics_daily is left out: anonymous daily counts (a page view, a search) with no column for a person
  // (test/analytics.integration.test.ts pins that), written by any visit, a guest's included, not by signing in.
  for (const t of tables.filter((t) => t !== "public.analytics_daily"))
    out[t] = Number((await k.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n);
  return out;
}

/**
 * Every row in Knowledge's database with `needle` in any text, varchar or json column, as `table: row` strings
 * (sorted). A whole-schema scan, so "nothing rewritten" or "not stored anywhere" needs no list of tables.
 */
export async function knowledgeRowsContaining(needle: string): Promise<string[]> {
  const k = db("knowledge");
  const cols = (
    await k.query<{ t: string; c: string }>(
      `SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS t, quote_ident(column_name) AS c
       FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
         AND data_type IN ('text', 'character varying', 'json', 'jsonb')
         AND (table_schema, table_name) IN (SELECT table_schema, table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE')
       ORDER BY 1, 2`,
    )
  ).rows;
  const out = new Set<string>();
  for (const { t, c } of cols) {
    const rows = await k.query(`SELECT * FROM ${t} WHERE position(lower($1) in lower(${c}::text)) > 0`, [needle]);
    for (const r of rows.rows) out.add(`${t}: ${JSON.stringify(r)}`);
  }
  return [...out].sort();
}

/** core-api: grant a role to a subject (the admin path, as `platform role grant`). */
export async function grantRole(role: string, subject: string) {
  const r = await coreAdmin("PUT", `/admin/v1/roles/${role}/grants/${encodeURIComponent(subject)}`);
  expect(r.status, `grant ${role}`).toBeLessThan(300);
}

/** Take the seeded course's assessment once: start, answer three questions, submit. */
export async function takeAssessment(page: Page, course: string) {
  await page.goto(`/courses/${course}/assessment`);
  await page.getByTestId("start-attempt").click();
  await expect(page).toHaveURL(/\/assessment\/attempts\/[0-9a-f-]{36}$/);
  for (let i = 0; i < 3; i++) {
    await page.getByTestId("runner-option").first().click();
    if (i < 2) await page.getByTestId("next-question").click();
  }
  await page.getByTestId("review-attempt").click();
  await page.getByTestId("submit-attempt").click();
  await expect(page.getByTestId("attempt-result")).toBeVisible();
}

/**
 * Knowledge's session dropped while identity's is alive: Knowledge's central-session probe (app-sdk CentralSession)
 * sees identity signed in and starts a sign-in on its own, which identity answers without a code. New tokens.
 */
export async function renewKnowledgeSession(page: Page) {
  const before = new Set(await knowledgeSessionKeys());
  await page.context().clearCookies({ name: SESSION_COOKIE });
  await page.goto("/");
  await expect.poll(() => isSignedIn(page), { timeout: 30_000 }).toBe(true);
  const added = (await knowledgeSessionKeys()).filter((k) => !before.has(k));
  expect(added, "a new Knowledge session in the store").toHaveLength(1);
}

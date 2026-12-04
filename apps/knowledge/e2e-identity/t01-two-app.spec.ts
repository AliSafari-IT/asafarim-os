/**
 * P5 (#463), STAGED two-app proof: the real Knowledge and the real Testora (its production server, on the packed
 * @asafarim/auth-runtime) as two clients of ONE real identity (local mode, email codes), in one browser, synthetic people
 * only. Selected only in phase 3 of scripts/dev/knowledge-identity-e2e.mjs, which runs only with KIE2E_TESTORA_DIR.
 *
 * This is staged evidence (loopback, packed artifact). It is NOT registry-installation proof and NOT final-domain
 * production proof; those are separate columns of the acceptance matrix.
 */
import { expect, test, type Page } from "@playwright/test";
import {
  closePools,
  db,
  enterEmailAndCode,
  isSignedIn,
  ISSUER,
  KNOWLEDGE,
  person,
  redis,
  signInAtKnowledge,
  subjectOf,
} from "./harness";

/** Read when a two-app spec runs, never at import: Playwright loads this file in every phase, also where it is not selected. */
function testoraUrl(): string {
  const v = process.env.KIE2E_TESTORA_URL;
  if (!v) throw new Error("KIE2E_TESTORA_URL is not set: the two-app specs run in phase 3 with KIE2E_TESTORA_DIR");
  return v;
}
const TESTORA_COOKIE = "__Host-asafarim.session-token.testora";
const TESTORA_REDIS_DB = 13;

test.afterAll(closePools);

/** Auth.js's session endpoint of an app, read in the browser's own context (its cookies). */
async function sessionAt(page: Page, origin: string): Promise<{ user?: { id?: string; roles?: string[] } } | null> {
  const res = await page.request.get(`${origin}/api/auth/session`);
  expect(res.status()).toBe(200);
  const body = await res.json();
  return body && Object.keys(body).length ? body : null;
}

/** Start Testora's sign-in; with a live identity session it returns signed in without asking for anything. */
async function enterTestora(page: Page, path = "/") {
  await page.goto(`${testoraUrl()}/sign-in?callbackUrl=${encodeURIComponent(path)}`);
  await page.waitForURL((u) => u.origin === testoraUrl() && !u.pathname.startsWith("/api/auth"), { timeout: 30_000 });
}

test("T1 @two-app one account, SSO into the second app: same subject, no second sign-in, a session in each app's own store", async ({
  page,
}) => {
  const email = person("t1");
  await signInAtKnowledge(page, email);
  expect(await isSignedIn(page)).toBe(true);
  const sub = await subjectOf(email);
  expect(sub).toBeTruthy();

  // Testora: SSO. identity's login page must never be shown on the way.
  const seen: string[] = [];
  page.on("framenavigated", (f) => f === page.mainFrame() && seen.push(f.url()));
  await enterTestora(page);
  expect(seen.some((u) => u.startsWith(`${ISSUER()}/login`))).toBe(false);

  const k = await sessionAt(page, KNOWLEDGE);
  const t = await sessionAt(page, testoraUrl());
  expect(k?.user?.id).toBe(sub);
  expect(t?.user?.id).toBe(sub);
  // One account: one principal for this address, never a second one created by the second app.
  const principals = await db("identity").query("SELECT count(*)::int AS n FROM identities WHERE identifier = $1", [
    email,
  ]);
  expect(principals.rows[0].n).toBe(1);
  // Each app keeps its own session: Testora's cookie and runtime store, separate from Knowledge's.
  expect((await page.context().cookies(testoraUrl())).some((c) => c.name === TESTORA_COOKIE)).toBe(true);
  const testoraKeys = (await redis(TESTORA_REDIS_DB, "KEYS", "central-auth:testora:*")) as string[];
  expect(testoraKeys.length).toBeGreaterThan(0);
});

test("T2 @two-app app-specific authorization: a fresh account has no Testora role, so tester-only writes and direct protected API calls are denied", async ({
  page,
  request,
}) => {
  const email = person("t2");
  await signInAtKnowledge(page, email);
  await enterTestora(page);
  const t = await sessionAt(page, testoraUrl());
  expect(t?.user?.roles).toEqual([]);

  // Signed in, but not a tester: Testora's own rule refuses a run, whatever the other app allows.
  const run = await page.request.post(`${testoraUrl()}/api/run`, {
    data: {},
    headers: { "content-type": "application/json" },
  });
  expect(run.status()).toBe(403);

  // No session at all (a fresh request context, no cookies): a protected API is refused, not served.
  const anonymous = await request.get(`${testoraUrl()}/api/projects`, { maxRedirects: 0 });
  expect([401, 302, 307]).toContain(anonymous.status());
  expect(anonymous.status()).not.toBe(200);
});

test("T3 @two-app logout at identity ends both apps: Knowledge at its next check, Testora within its 60 s bound without a delivered notice", async ({
  page,
}) => {
  test.setTimeout(180_000); // waits up to the 60 s revalidation bound
  const email = person("t3");
  await signInAtKnowledge(page, email);
  await enterTestora(page);
  expect((await sessionAt(page, testoraUrl()))?.user?.id).toBeTruthy();
  expect((await sessionAt(page, KNOWLEDGE))?.user?.id).toBeTruthy();

  // RP-initiated logout from Knowledge's client, confirmed on identity's page.
  await page.goto(
    `${ISSUER()}/session/end?client_id=knowledge&post_logout_redirect_uri=${encodeURIComponent(`${KNOWLEDGE}/`)}`,
  );
  await page.locator('button[name="logout"][value="yes"]').click();
  await page.waitForURL((u) => u.origin === KNOWLEDGE, { timeout: 30_000 });

  // Knowledge checks identity on every request (revalidateMs 1): signed out at once.
  await expect.poll(async () => (await sessionAt(page, KNOWLEDGE))?.user ?? null, { timeout: 15_000 }).toBeNull();
  // Testora: identity's back-channel notice cannot reach a loopback client here (oidc-provider's SSRF guard refuses it;
  // identity logs `oidc.backchannel_error` for testora), so this proves the MISSED-notice bound: the grant was revoked,
  // the next revalidation's userinfo is rejected, and the session ends within revalidateMs (60 s, src/lib/auth/central.ts
  // in Testora). Delivered notices are covered by the runtime's own real-provider tests, not by this spec.
  const loggedOutAt = Date.now();
  await expect
    .poll(async () => (await sessionAt(page, testoraUrl()))?.user ?? null, { timeout: 75_000, intervals: [2_000] })
    .toBeNull();
  expect(Date.now() - loggedOutAt).toBeLessThanOrEqual(62_000 + 4_000);

  // Testora again: identity asks who you are (no silent re-entry after a global logout).
  await page.goto(`${testoraUrl()}/sign-in?callbackUrl=%2F`);
  await page.waitForURL((u) => u.href.startsWith(`${ISSUER()}/login`), { timeout: 30_000 });
  await enterEmailAndCode(page, email);
  await page.waitForURL((u) => u.origin === testoraUrl() && !u.pathname.startsWith("/api/auth"), { timeout: 30_000 });
  expect((await sessionAt(page, testoraUrl()))?.user?.id).toBe(await subjectOf(email));
});

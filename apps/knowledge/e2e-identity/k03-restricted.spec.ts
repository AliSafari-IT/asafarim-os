/**
 * Phase 2 (@restricted): the same identity, Knowledge's client on `restricted` admission.
 *
 * K3 (AUTH-P2-R01 § 5): a proven person with no admission (the code is proved first, so the answer says nothing about
 * whether an address has an account) is refused before any Knowledge session: identity's outcome page (R10), whose
 * Back ends Knowledge's sign-in with access_denied and returns the browser to Knowledge. No Knowledge cookie and no
 * Knowledge session in its store, at any point.
 *
 * FINDING 1 (P2d, reported in AUTH-P2-R13-request): that return lands on Auth.js's built-in sign-in page
 * (/api/auth/signin?error=OAuthCallbackError), not Knowledge's branded /auth/denied. A provider error with a VALID
 * state is Auth.js's OAuthCallbackError, whose kind is "signIn", so it goes to `pages.signIn`, which Knowledge does not
 * set (P2c set only `pages.error`; the UI-only spec forged the state, which takes the `error` path). The test that
 * asks for the branded page is marked as an expected failure until a reviewed fix lands.
 *
 * Returning session and cross-tab (R12 handoff): a person already signed in at identity is refused WITHOUT a code;
 * Knowledge's central-session probe (app-sdk CentralSession) starts that sign-in by itself, once per tab per identity
 * session, so opening Knowledge sends the tab to identity's refusal page once, never in a loop; Back returns it; a
 * second tab is sent once too. The same outcome page open twice finishes once (the second Back resumes nothing).
 *
 * FINDING 2: Auth.js keeps one state/PKCE/nonce cookie set per browser, so of two sign-ins started in two tabs only the
 * later can finish; the earlier tab's Back lands on /auth/denied?error=Configuration (fail closed, misleading code).
 * FINDING 3: the probe's once-per-tab guard is set only by the probe, so after a refused sign-in started by the
 * button, the next Knowledge page in that tab (including /auth/denied) makes one more automatic attempt: one extra
 * refusal round trip, then it stops. Both are asserted as observed, so a change to either shows up here.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  closePools,
  enterEmailAndCode,
  ISSUER,
  KNOWLEDGE,
  knowledgeSessionKeys,
  person,
  sessionCookie,
} from "./harness";

test.afterAll(closePools);

/** Start a sign-in at Knowledge by its button and wait until the browser is on identity. */
async function startAtKnowledge(page: Page) {
  await page.goto("/");
  await page.getByTestId("sign-in").click();
  await page.waitForURL((u) => u.href.startsWith(ISSUER()));
}

/** On identity's refusal page for Knowledge: Back; the navigating page takes the browser back to Knowledge. */
async function back(page: Page): Promise<URL> {
  await page.getByTestId("denied-back").locator('button[type="submit"]').click();
  await page.waitForURL((u) => u.origin === KNOWLEDGE && !u.pathname.startsWith("/api/auth/callback"), {
    timeout: 30_000,
  });
  await page.waitForLoadState("load");
  return new URL(page.url());
}

async function noKnowledgeSession(context: BrowserContext, sessions: number) {
  expect(await sessionCookie(context)).toBeUndefined();
  expect((await knowledgeSessionKeys()).length).toBe(sessions);
}

/** Signed in at identity itself (its own sign-in page, no app), so the browser has a central session. */
async function signInAtIdentity(page: Page, email: string) {
  await page.goto(`${ISSUER()}/login`);
  await enterEmailAndCode(page, email);
  await page.waitForLoadState("load");
}

test("K3 @restricted a proven person with no admission is refused before any Knowledge session; Back returns to Knowledge", async ({
  page,
  context,
}) => {
  const sessions = (await knowledgeSessionKeys()).length;
  await startAtKnowledge(page);
  await enterEmailAndCode(page, person("k3"));
  await expect(page.getByTestId("denied-back")).toBeVisible();
  expect(page.url().startsWith(ISSUER())).toBe(true);
  await noKnowledgeSession(context, sessions);

  const landed = await back(page);
  expect(landed.origin).toBe(KNOWLEDGE);
  await noKnowledgeSession(context, sessions);
});

test("K3 @restricted Back lands on Knowledge's own branded page (/auth/denied)", async ({ page }) => {
  await startAtKnowledge(page);
  await enterEmailAndCode(page, person("k3-branded"));
  await expect(page.getByTestId("denied-back")).toBeVisible();
  const landed = await back(page);
  // What happens today (FINDING 1), asserted as an ordinary expectation, so a setup failure is never masked:
  expect(`${landed.pathname}${landed.search}`).toBe("/api/auth/signin?error=OAuthCallbackError");
  // Only the branded-page expectation below is the known failure; it is not counted as branded-denial acceptance.
  test.fail(true, "P2d finding 1: a valid-state refusal goes to pages.signIn, unset in Knowledge; see the header");
  expect(`${landed.pathname}${landed.search}`).toBe("/auth/denied");
  await expect(page.getByTestId("sign-in-denied")).toBeVisible();
});

test("@restricted a returning identity session: refused without a code, once per tab, and Back returns to Knowledge", async ({
  page,
  context,
}) => {
  const sessions = (await knowledgeSessionKeys()).length;
  await signInAtIdentity(page, person("k3-returning"));

  // Opening Knowledge: the probe starts the sign-in by itself; identity refuses at once, no code asked.
  await page.goto("/");
  await page.waitForURL((u) => u.href.startsWith(ISSUER()), { timeout: 30_000 });
  await expect(page.getByTestId("denied-back")).toBeVisible();
  await expect(page.locator("#code")).toHaveCount(0);
  await noKnowledgeSession(context, sessions);

  expect((await back(page)).origin).toBe(KNOWLEDGE);
  // Back on Knowledge in the same tab: no second automatic attempt, no loop.
  await page.goto("/");
  await page.waitForTimeout(3_000);
  expect(new URL(page.url()).origin).toBe(KNOWLEDGE);
  await expect(page.getByTestId("sign-in")).toBeVisible();
  await noKnowledgeSession(context, sessions);
});

test("@restricted cross-tab: each tab is refused and returns to Knowledge, never into a loop; a finished page finishes nothing", async ({
  context,
}) => {
  const sessions = (await knowledgeSessionKeys()).length;
  const one = await context.newPage();
  await startAtKnowledge(one);
  await enterEmailAndCode(one, person("k3-tabs"));
  await expect(one.getByTestId("denied-back")).toBeVisible();
  const onePage = one.url();

  // Tab two opens Knowledge: identity's session now exists, so the probe sends it to its own refusal page.
  const two = await context.newPage();
  await two.goto("/");
  await two.waitForURL((u) => u.href.startsWith(ISSUER()), { timeout: 30_000 });
  await expect(two.getByTestId("denied-back")).toBeVisible();
  expect(two.url()).not.toBe(onePage);

  // A third tab with tab one's very page.
  const three = await context.newPage();
  await three.goto(onePage);
  await expect(three.getByTestId("denied-back")).toBeVisible();

  expect((await back(two)).origin).toBe(KNOWLEDGE);
  await noKnowledgeSession(context, sessions);

  // Tab one's Back: Auth.js keeps one set of check cookies per browser, and tab two's later start replaced them, so
  // the older sign-in cannot finish: Knowledge's generic page (fail closed; P2d finding 2 in the R13 request).
  await one.getByTestId("denied-back").locator('button[type="submit"]').click();
  await one.waitForURL((u) => u.origin === KNOWLEDGE && u.pathname === "/auth/denied", { timeout: 30_000 });
  await noKnowledgeSession(context, sessions);
  // That page is a Knowledge page, and tab one's sign-in was started by the button, not the probe, so the probe has
  // not yet had its one attempt in this tab: it makes it, identity refuses again without a code (P2d finding 3).
  await one.waitForURL((u) => u.href.startsWith(ISSUER()), { timeout: 30_000 });
  await expect(one.getByTestId("denied-back")).toBeVisible();
  await expect(one.locator("#code")).toHaveCount(0);
  expect((await back(one)).origin).toBe(KNOWLEDGE);
  // Now the tab's one attempt is spent: it stays on Knowledge.
  await one.goto("/");
  await one.waitForTimeout(3_000);
  expect(new URL(one.url()).origin).toBe(KNOWLEDGE);
  await noKnowledgeSession(context, sessions);

  // Tab one's first interaction is finished: the same page's Back in tab three resumes nothing and stays on identity.
  await three.getByTestId("denied-back").locator('button[type="submit"]').click();
  await three.waitForLoadState("load");
  await three.waitForTimeout(1_000);
  expect(three.url().startsWith(ISSUER())).toBe(true);
  await expect(three.getByTestId("denied-back")).toHaveCount(0);
  await noKnowledgeSession(context, sessions);
});

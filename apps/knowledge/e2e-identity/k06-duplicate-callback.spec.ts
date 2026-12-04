/**
 * K6 (AUTH-P2-R01 § 5): a duplicate callback and parallel sign-ins.
 *  - The same authorization code twice: the replay is refused (Knowledge's generic page) and makes no session; the
 *    browser that finished first stays signed in as the right person.
 *  - Two independent browsers signing in as the same person: two separate Knowledge sessions, each working.
 *  - Concurrent starts of the same assessment by that person: at most one open attempt (the unique index).
 * Not claimed: one surviving session per tab when tabs share a cookie jar (they share the session).
 */
import { expect, test, type Page } from "@playwright/test";
import { COURSE } from "./content";
import {
  closePools,
  db,
  enterEmailAndCode,
  isSignedIn,
  KNOWLEDGE,
  knowledgeSessionKeys,
  person,
  sessionCookie,
  signInAtKnowledge,
  subjectOf,
} from "./harness";

test.afterAll(closePools);

test("K6 a replayed callback code is refused and makes no session; the first sign-in is unaffected", async ({
  browser,
}) => {
  const email = person("k6a");
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  let callback = "";
  page.on("request", (r) => {
    if (r.url().startsWith(`${KNOWLEDGE}/api/auth/callback/asafarim?`) && r.url().includes("code=")) callback = r.url();
  });
  await page.goto("/");
  await page.getByTestId("sign-in").click();
  await enterEmailAndCode(page, email);
  await page.waitForURL((u) => u.origin === KNOWLEDGE && !u.pathname.startsWith("/api/auth"));
  expect(await isSignedIn(page)).toBe(true);
  expect(callback).not.toBe("");
  const sessions = (await knowledgeSessionKeys()).sort();

  // The same code again, in the same browser (its transaction cookies are spent) …
  await page.goto(callback);
  await expect(page).toHaveURL(/\/auth\/denied/);
  // … and in a fresh browser (no transaction cookies at all).
  const other = await browser.newContext();
  const otherPage = await other.newPage();
  await otherPage.goto(callback);
  await expect(otherPage).toHaveURL(/\/auth\/denied/);
  expect(await sessionCookie(other)).toBeUndefined();
  await other.close();

  // No session was made from the replay, none was dropped; the first browser is still signed in. (The cookie's value
  // changes on every request, Auth.js re-encrypts it; the Redis session keys are the sessions.)
  expect((await knowledgeSessionKeys()).sort()).toEqual(sessions);
  await page.goto("/");
  expect(await isSignedIn(page)).toBe(true);
  expect((await knowledgeSessionKeys()).sort()).toEqual(sessions);
  await ctx.close();
});

test("K6 two independent browsers: two sessions for one subject; concurrent starts leave one open attempt", async ({
  browser,
}) => {
  const email = person("k6b");
  const [a, b] = [await browser.newContext(), await browser.newContext()];
  const [pa, pb] = [await a.newPage(), await b.newPage()];
  const keysBefore = (await knowledgeSessionKeys()).length;
  await signInAtKnowledge(pa, email);
  await signInAtKnowledge(pb, email);
  expect(await isSignedIn(pa)).toBe(true);
  expect(await isSignedIn(pb)).toBe(true);
  // Two new sessions in Knowledge's store, one per browser.
  expect((await knowledgeSessionKeys()).length).toBe(keysBefore + 2);
  const sub = (await subjectOf(email))!;

  // Both browsers start the assessment at the same moment.
  const start = async (p: Page) => {
    await p.goto(`/courses/${COURSE}/assessment`);
    await expect(p.getByTestId("start-attempt")).toBeVisible();
  };
  await Promise.all([start(pa), start(pb)]);
  await Promise.all([pa.getByTestId("start-attempt").click(), pb.getByTestId("start-attempt").click()]);
  // Each browser lands on an attempt page, or is told about the open one.
  await Promise.all([pa, pb].map((p) => p.waitForURL(/\/assessment(\/attempts\/[0-9a-f-]{36})?$/)));
  const openAttempts = () =>
    db("knowledge").query<{ id: string }>(
      "SELECT id FROM assessment_attempts WHERE subject = $1 AND submitted_at IS NULL",
      [sub],
    );
  await expect.poll(async () => (await openAttempts()).rowCount, { timeout: 15_000 }).toBeGreaterThan(0);
  const open = await openAttempts();
  expect(open.rowCount).toBe(1);
  // Whichever browser reached an attempt page is in that one attempt.
  for (const p of [pa, pb]) {
    const m = /\/attempts\/([0-9a-f-]{36})$/.exec(p.url());
    if (m) expect(m[1]).toBe(open.rows[0]!.id);
  }
  await a.close();
  await b.close();
});

/**
 * K4 (AUTH-P2-R01 § 5): suspended while signed in. The identity admin suspends the person through identity's admin
 * API (an ID token issued to the Admin console's client, as the console sends it). Knowledge's client has NO
 * back-channel logout registered in this harness (as in production today), so this is the "missed delivery" path:
 * the person's next request at Knowledge is revalidated with identity (revalidateMs 1) and signed out. A sign-in
 * attempt afterwards is refused by identity with its suspended outcome. Outage behaviour (fail closed, typed) is
 * covered by the auth-runtime tests, not here.
 */
import { expect, test } from "@playwright/test";
import {
  adminIdToken,
  closePools,
  enterEmailAndCode,
  ISSUER,
  isSignedIn,
  knowledgeSessionKeys,
  person,
  signInAtKnowledge,
  subjectOf,
} from "./harness";

test.afterAll(closePools);

test("K4 suspended while signed in: the next Knowledge request is signed out; a new sign-in is refused", async ({
  browser,
  request,
}) => {
  const email = person("k4");
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signInAtKnowledge(page, email);
  expect(await isSignedIn(page)).toBe(true);
  const sub = (await subjectOf(email))!;
  const sessions = (await knowledgeSessionKeys()).length;

  // The identity admin, in their own browser, suspends the person.
  const admin = await browser.newContext();
  const token = await adminIdToken(await admin.newPage(), request);
  const res = await request.post(`${ISSUER()}/admin/v1/users/${sub}/suspend`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status(), await res.text()).toBe(200);
  await admin.close();

  // No delivery: the next request at Knowledge revalidates and ends the session.
  await page.goto("/");
  await expect.poll(() => isSignedIn(page), { timeout: 15_000 }).toBe(false);
  expect((await page.goto("/studio"))?.status()).not.toBe(200);
  expect((await knowledgeSessionKeys()).length).toBeLessThan(sessions);

  // Signing in again: identity proves the code, then refuses with its suspended outcome; no Knowledge session.
  const keys = (await knowledgeSessionKeys()).length;
  await page.goto("/");
  await page.getByTestId("sign-in").click();
  // The suspension also ended identity's own session for this person, so identity asks for a code again.
  await page.waitForURL((u) => u.href.startsWith(`${ISSUER()}/login`));
  await enterEmailAndCode(page, email);
  await expect(page.locator("body")).toContainText(/suspended/i);
  expect(page.url().startsWith(ISSUER())).toBe(true);
  expect((await knowledgeSessionKeys()).length).toBe(keys);
  await ctx.close();
});

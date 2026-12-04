/**
 * K7 (AUTH-P2-R01 § 5): an email changed at identity does not re-key ownership, and no claim email is copied into
 * Knowledge's profile or authorization storage. Identity has no "change my email" page in local mode yet, so the
 * change is made on identity's own table (the address on the person's email identity; the principal, and so the
 * subject, stay). The whole-schema scan is a controlled-fixture check on these synthetic addresses, not a claim that
 * no email can ever appear in user-written text.
 */
import { expect, test } from "@playwright/test";
import { createArticle } from "../lib/content";
import { COURSE } from "./content";
import {
  closePools,
  db,
  grantRole,
  grantRows,
  isSignedIn,
  knowledgeRowsContaining,
  person,
  signInAtKnowledge,
  subjectOf,
  takeAssessment,
} from "./harness";

test.afterAll(closePools);

test("K7 an email changed at identity: same subject, data still attached, neither address stored in Knowledge", async ({
  browser,
}) => {
  const oldEmail = person("k7-old");
  const newEmail = person("k7-new");

  const first = await browser.newContext();
  const page = await first.newPage();
  await signInAtKnowledge(page, oldEmail);
  const sub = (await subjectOf(oldEmail))!;
  await takeAssessment(page, COURSE);
  await grantRole("knowledge.author", sub);
  const draft = await createArticle(
    db("knowledge"),
    { subject: sub, permissions: ["knowledge.content.create"] },
    { slug: `k7-${sub.slice(0, 8)}`, draft: { title: "K7 draft", summary: "", body: "Mine." } },
  );
  expect(draft.ok).toBe(true);
  await page.goto("/studio");
  await first.close();
  const before = await knowledgeRowsContaining(sub);

  // The change at identity: the same principal, a new address.
  const changed = await db("identity").query(
    "UPDATE identities SET identifier = $2 WHERE method = 'email' AND identifier = $1 AND principal_id = $3",
    [oldEmail, newEmail, sub],
  );
  expect(changed.rowCount).toBe(1);

  const second = await browser.newContext();
  const again = await second.newPage();
  await signInAtKnowledge(again, newEmail);
  expect(await isSignedIn(again)).toBe(true);
  expect(await subjectOf(newEmail)).toBe(sub);
  expect(await subjectOf(oldEmail)).toBeNull();

  // All their data is still attached to the same subject.
  await again.goto(`/courses/${COURSE}/assessment`);
  await expect(again.getByTestId("attempt-list").locator("li")).toHaveCount(1);
  expect((await again.goto("/studio"))?.status()).toBe(200);
  await expect(again.getByTestId("studio-item").filter({ hasText: "K7 draft" })).toBeVisible();
  expect(await knowledgeRowsContaining(sub)).toEqual(before);
  expect((await grantRows(sub)).map((g) => g.role_key)).toEqual(["knowledge.author"]);

  // Neither address is stored anywhere in Knowledge's database, nor in core-api's grants.
  for (const email of [oldEmail, newEmail]) {
    expect(await knowledgeRowsContaining(email), email).toEqual([]);
    const core = await db("core").query("SELECT 1 FROM role_grants WHERE subject ILIKE $1", [`%${email}%`]);
    expect(core.rowCount, `${email} in role_grants`).toBe(0);
  }
  await second.close();
});

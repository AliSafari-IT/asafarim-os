/**
 * K10 (AUTH-P2-R01 § 5): a person deleted at identity. Their old subject is denied (the Knowledge session they still
 * hold ends at its next request, and no new token is issued for it); their Knowledge rows stay, keyed by the old
 * subject (O6). Deleting an identity does not ban its address: a NEW principal may register with it later, and that
 * new subject inherits none of the old one's ownership or grants. Identity has no delete action in local mode yet,
 * so the deletion is made on identity's own tables (every row of the principal).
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
  knowledgeSessionKeys,
  person,
  signInAtKnowledge,
  subjectOf,
  takeAssessment,
} from "./harness";

test.afterAll(closePools);

test("K10 deleted at identity: the old subject is denied, its data stays; a new sign-up with the address inherits nothing", async ({
  browser,
}) => {
  const email = person("k10");
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signInAtKnowledge(page, email);
  const oldSub = (await subjectOf(email))!;
  await takeAssessment(page, COURSE);
  await grantRole("knowledge.author", oldSub);
  const draft = await createArticle(
    db("knowledge"),
    { subject: oldSub, permissions: ["knowledge.content.create"] },
    { slug: `k10-${oldSub.slice(0, 8)}`, draft: { title: "K10 draft", summary: "", body: "Old." } },
  );
  expect(draft.ok).toBe(true);
  await expect.poll(async () => (await page.goto("/studio"))?.status(), { timeout: 15_000 }).toBe(200);
  const rows = await knowledgeRowsContaining(oldSub);
  const sessions = (await knowledgeSessionKeys()).length;

  // Deleted at identity: every row of the principal.
  const identity = db("identity");
  for (const table of ["identities", "client_admissions", "connection_requests", "connections", "passkeys"])
    await identity.query(`DELETE FROM ${table} WHERE principal_id = $1`, [oldSub]);
  expect((await identity.query("DELETE FROM principals WHERE id = $1", [oldSub])).rowCount).toBe(1);

  // The session it still holds ends at its next request (revalidated with identity, revalidateMs 1).
  await page.goto("/");
  await expect.poll(() => isSignedIn(page), { timeout: 15_000 }).toBe(false);
  expect((await page.goto("/studio"))?.status()).not.toBe(200);
  expect((await knowledgeSessionKeys()).length).toBeLessThan(sessions);
  await ctx.close();

  // Its data stays, keyed by the old subject.
  expect(await knowledgeRowsContaining(oldSub)).toEqual(rows);

  // The same address signs up again: a NEW subject, with none of the old ownership or grants.
  const fresh = await browser.newContext();
  const again = await fresh.newPage();
  await signInAtKnowledge(again, email);
  expect(await isSignedIn(again)).toBe(true);
  const newSub = (await subjectOf(email))!;
  expect(newSub).not.toBe(oldSub);
  expect(await grantRows(newSub)).toEqual([]);
  expect((await again.goto("/studio"))?.status()).toBe(403);
  await again.goto(`/courses/${COURSE}/assessment`);
  await expect(again.getByTestId("attempt-list")).toHaveCount(0);
  expect(await knowledgeRowsContaining(newSub)).toEqual([]);
  // The old subject's grant is still on the old subject only (core-api is not told about identity deletions).
  expect((await grantRows(oldSub)).map((g) => g.role_key)).toEqual(["knowledge.author"]);
  await fresh.close();
});

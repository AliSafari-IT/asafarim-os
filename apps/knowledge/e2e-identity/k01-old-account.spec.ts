/**
 * K1 (AUTH-P2-R01 § 5): continuity for a pre-existing synthetic subject, its content and its grants. A person who
 * already has an attempt, an `authors` row, an owned draft and the author role signs in again in a NEW browser (a new
 * code, a new identity session, new tokens): the same subject; their history is shown; the studio still works and
 * lists their draft; nothing about them is rewritten (every Knowledge row naming the subject is byte-identical, and so
 * are their grants). It cannot reconcile production records; that is E6's job.
 */
import { expect, test } from "@playwright/test";
import { rememberAuthor } from "../lib/authors";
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

test("K1 an old account signs in again in a new browser: same subject, history and studio intact, nothing rewritten", async ({
  browser,
}) => {
  const email = person("k1");

  // The account's past: signed in once, took the assessment, became an author with a draft and a byline row.
  const first = await browser.newContext();
  const page = await first.newPage();
  await signInAtKnowledge(page, email);
  const sub = (await subjectOf(email))!;
  await takeAssessment(page, COURSE);
  await grantRole("knowledge.author", sub);
  const draft = await createArticle(
    db("knowledge"),
    { subject: sub, permissions: ["knowledge.content.create", "knowledge.content.edit.own"] },
    { slug: `k1-draft-${sub.slice(0, 8)}`, draft: { title: "K1 draft", summary: "", body: "Written before." } },
  );
  expect(draft.ok).toBe(true);
  // A byline name from before (this identity mode's `name` is the email address, which Knowledge never stores).
  await rememberAuthor(db("knowledge"), sub, "Kay Old");
  await first.close();

  const before = await knowledgeRowsContaining(sub);
  expect(before.some((r) => r.startsWith("public.authors:"))).toBe(true);
  expect(before.some((r) => r.startsWith("public.content_items:"))).toBe(true);
  expect(before.some((r) => r.startsWith("public.assessment_attempts:"))).toBe(true);
  const grantsBefore = await grantRows(sub);
  expect(grantsBefore.map((g) => g.role_key)).toEqual(["knowledge.author"]);

  // Signs in again, in a new browser.
  const second = await browser.newContext();
  const again = await second.newPage();
  await signInAtKnowledge(again, email);
  expect(await isSignedIn(again)).toBe(true);
  expect(await subjectOf(email)).toBe(sub);

  // History: the attempt is theirs and shown.
  await again.goto(`/courses/${COURSE}/assessment`);
  await expect(again.getByTestId("attempt-list").locator("li")).toHaveCount(1);
  // The studio works for the author and lists the draft.
  const studio = await again.goto("/studio");
  expect(studio?.status()).toBe(200);
  await expect(again.getByTestId("studio-item").filter({ hasText: "K1 draft" })).toBeVisible();

  // Nothing about them was rewritten by signing in again and using the studio.
  expect(await knowledgeRowsContaining(sub)).toEqual(before);
  expect(await grantRows(sub)).toEqual(grantsBefore);
  await second.close();
});

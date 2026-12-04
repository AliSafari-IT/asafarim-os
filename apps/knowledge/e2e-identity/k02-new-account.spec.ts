/**
 * K2 (AUTH-P2-R01 § 5): a new account through public admission is admitted, and authentication alone writes no
 * Knowledge profile, author, grant or business row (runtime sessions and identity's admission record are expected).
 * It can read and take an assessment, which legitimately creates app data; it holds no role in core-api; /studio is
 * 403; the comment action is absent.
 */
import { expect, test } from "@playwright/test";
import { COURSE, LESSON } from "./content";
import {
  closePools,
  coreAdmin,
  db,
  grantRows,
  isSignedIn,
  knowledgeTableCounts,
  person,
  signInAtKnowledge,
  subjectOf,
} from "./harness";

test.afterAll(closePools);

test("K2 a new account through public admission: admitted, nothing written by sign-in, no role, no studio, no comment", async ({
  page,
}) => {
  const email = person("k2");
  const before = await knowledgeTableCounts();
  const coreBefore = Number((await db("core").query("SELECT count(*)::int AS n FROM role_grants")).rows[0].n);

  await signInAtKnowledge(page, email);
  expect(await isSignedIn(page)).toBe(true);

  const sub = await subjectOf(email);
  expect(sub).toBeTruthy();
  // identity recorded the admission (expected); core-api holds nothing for this subject.
  const admission = await db("identity").query("SELECT client_id FROM client_admissions WHERE principal_id = $1", [
    sub,
  ]);
  expect(admission.rows.map((r) => r.client_id)).toEqual(["knowledge"]);
  expect(await grantRows(sub!)).toEqual([]);
  expect((await coreAdmin("GET", `/admin/v1/subjects/${encodeURIComponent(sub!)}/grants`)).body).toMatchObject({
    grants: [],
  });
  expect(Number((await db("core").query("SELECT count(*)::int AS n FROM role_grants")).rows[0].n)).toBe(coreBefore);

  // Authentication alone wrote nothing in Knowledge's schema (every table, counted).
  await page.goto("/");
  expect(await knowledgeTableCounts()).toEqual(before);

  // Reads a lesson; the comment action is absent (no knowledge.comment.write), the form is not offered.
  await page.goto(`/articles/${LESSON}`);
  await expect(page.getByTestId("article-body")).toBeVisible();
  await expect(page.getByTestId("comment-no-permission")).toBeVisible();
  await expect(page.getByTestId("comment-form")).toHaveCount(0);

  // /studio: signed in but without the permission → 403.
  expect((await page.goto("/studio"))?.status()).toBe(403);

  // Takes the assessment: that creates app data, for this subject only.
  await page.goto(`/courses/${COURSE}/assessment`);
  await page.getByTestId("start-attempt").click();
  await expect(page).toHaveURL(/\/assessment\/attempts\/[0-9a-f-]{36}$/);
  for (let i = 0; i < 3; i++) {
    await page.getByTestId("runner-option").first().click();
    if (i < 2) await page.getByTestId("next-question").click();
  }
  await page.getByTestId("review-attempt").click();
  await page.getByTestId("submit-attempt").click();
  await expect(page.getByTestId("attempt-result")).toBeVisible();
  const attempts = await db("knowledge").query(
    "SELECT subject, submitted_at IS NOT NULL AS submitted FROM assessment_attempts WHERE subject = $1",
    [sub],
  );
  expect(attempts.rows).toEqual([{ subject: sub, submitted: true }]);
  // Still no author row, no grant.
  expect((await db("knowledge").query("SELECT 1 FROM authors WHERE subject = $1", [sub])).rowCount).toBe(0);
  expect(await grantRows(sub!)).toEqual([]);
});

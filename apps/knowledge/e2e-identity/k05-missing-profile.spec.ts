/**
 * K5 (AUTH-P2-R01 § 5, conditional): an author with grants but no `authors` row.
 *  - Through this identity (local mode, email codes) the `name` claim is the person's email address, which
 *    rememberAuthor refuses to store: the author uses the studio, publishes, gets the site-name byline, and NO row is
 *    written. That is the end-to-end path.
 *  - A usable display name (what Hub or Google sign-in would present) yields the idempotent upsert: exercised on the
 *    same database through lib/authors.ts, concurrently, because local identity never presents such a name.
 */
import { expect, test } from "@playwright/test";
import { rememberAuthor } from "../lib/authors";
import { createArticle, publishRevision } from "../lib/content";
import { SITE_BYLINE } from "../components/ArticleByline";
import { closePools, db, grantRole, isSignedIn, person, signInAtKnowledge, subjectOf } from "./harness";

test.afterAll(closePools);

const authorRows = async (sub: string) =>
  (await db("knowledge").query("SELECT display_name, updated_at FROM authors WHERE subject = $1", [sub])).rows;

test("K5 an author with no usable name: studio works, site-name byline, no authors row; a usable name upserts once", async ({
  page,
}) => {
  const email = person("k5");
  await signInAtKnowledge(page, email);
  const sub = (await subjectOf(email))!;
  await grantRole("knowledge.author", sub);
  // The grant reaches Knowledge once its permission cache (1 s in the harness) lapses.
  await expect.poll(async () => (await page.goto("/studio"))?.status(), { timeout: 15_000 }).toBe(200);
  expect(await isSignedIn(page)).toBe(true);
  await expect(page.getByTestId("studio-empty").or(page.getByTestId("studio-items"))).toBeVisible();
  expect(await authorRows(sub)).toEqual([]);

  // Their article, published: the byline falls back to the site name.
  const actor = { subject: sub, permissions: ["knowledge.content.create", "knowledge.content.publish.own"] };
  const slug = `k5-${sub.slice(0, 8)}`;
  const a = await createArticle(db("knowledge"), actor, {
    slug,
    draft: { title: "K5 article", summary: "", body: "x" },
  });
  if (!a.ok) throw new Error(JSON.stringify(a));
  expect((await publishRevision(db("knowledge"), actor, { id: a.id, revisionId: a.revisionId })).ok).toBe(true);
  await page.goto(`/articles/${slug}`);
  await expect(page.getByTestId("byline-author")).toHaveText(SITE_BYLINE);
  // Studio use again: still no row, and the email is never stored as a name.
  await page.goto("/studio");
  expect(await authorRows(sub)).toEqual([]);
  expect(
    (await db("knowledge").query("SELECT 1 FROM authors WHERE display_name ILIKE $1", [`%${email}%`])).rowCount,
  ).toBe(0);

  // A usable name: two concurrent upserts make ONE row; the same name again writes nothing.
  await Promise.all([
    rememberAuthor(db("knowledge"), sub, "Kay Five"),
    rememberAuthor(db("knowledge"), sub, "Kay Five"),
  ]);
  const once = await authorRows(sub);
  expect(once.map((r) => r.display_name)).toEqual(["Kay Five"]);
  await rememberAuthor(db("knowledge"), sub, "Kay Five");
  expect(await authorRows(sub)).toEqual(once);
  await page.goto(`/articles/${slug}`);
  await expect(page.getByTestId("byline-author")).toContainText("Kay Five");
});

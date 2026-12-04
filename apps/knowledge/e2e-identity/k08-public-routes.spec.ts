/**
 * K8 (AUTH-P2-R01 § 5): public routes unchanged. A guest gets every page in a fixed list from the manifest's
 * publicPaths with 200 and no redirect, and no Knowledge session is made by reading; the one approved new entry page
 * (/auth/denied, P2c) answers 200 too. Protected pages and actions stay protected for a guest.
 */
import { expect, test } from "@playwright/test";
import { COURSE, LESSON } from "./content";
import { closePools, db, knowledgeSessionKeys, sessionCookie } from "./harness";

test.afterAll(closePools);

test("K8 every listed public route answers a guest 200 without a redirect or a session; protected ones stay closed", async ({
  page,
  context,
}) => {
  const articleId = (
    await db("knowledge").query<{ id: string }>("SELECT id::text FROM content_items WHERE slug = $1", [LESSON])
  ).rows[0]!.id;
  const sessions = (await knowledgeSessionKeys()).length;
  const PUBLIC = [
    "/",
    `/articles/${LESSON}`,
    "/courses",
    `/courses/${COURSE}`,
    `/courses/${COURSE}/assessment`,
    "/assessments",
    "/search?q=sign",
    "/api/public/search?q=sign",
    "/feed.xml",
    `/api/engagement/comments?entityType=article&entityId=${articleId}`,
    "/health/live",
    "/health/ready",
    // P2c's generic sign-in outcome page: the approved new entry page.
    "/auth/denied",
  ];
  for (const path of PUBLIC) {
    const res = await page.goto(path);
    expect(res?.status(), `GET ${path}`).toBe(200);
    expect(res?.request().redirectedFrom(), `GET ${path} redirected`).toBeNull();
  }
  expect(await sessionCookie(context)).toBeUndefined();
  expect((await knowledgeSessionKeys()).length).toBe(sessions);

  // Protected for a guest: the studio shows the sign-in panel, never its content; writing a comment is refused.
  await page.goto("/studio");
  await expect(page.getByTestId("signin")).toBeVisible();
  await expect(page.getByTestId("studio-items")).toHaveCount(0);
  const comment = await page.request.post("/api/engagement/comments", {
    headers: { origin: new URL(page.url()).origin, "content-type": "application/json" },
    data: { entityType: "article", entityId: articleId, body: "guest" },
  });
  expect(comment.status()).toBe(401);
  expect(await sessionCookie(context)).toBeUndefined();
});

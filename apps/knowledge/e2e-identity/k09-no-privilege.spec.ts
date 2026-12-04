/**
 * K9 (AUTH-P2-R01 § 5): public registration cannot gain privilege. Against an explicit no-grant baseline, a new
 * account holds no author, editor, studio or admin capability after sign-in and after its tokens are renewed: the
 * database before and after, the access token core-api mints for it, and direct calls to forbidden pages and APIs.
 * Role mappings derive only from deliberate grants: an admin mapping that would turn a grant into authorship gives a
 * person with no grant nothing. (The grep for role_grants writes in Knowledge and app-sdk is supplementary and lives
 * in the unit tests; grants can be written only through core-api, which this checks directly.)
 */
import { expect, test, type Page } from "@playwright/test";
import { LESSON } from "./content";
import {
  closePools,
  coreAdmin,
  db,
  grantRows,
  isSignedIn,
  person,
  renewKnowledgeSession,
  signInAtKnowledge,
  subjectOf,
} from "./harness";

test.afterAll(closePools);

const ACCESS_COOKIE = "__Host-asafarim.access";

/** Ask Knowledge for a fresh core-api access token (the gateway's path) and decode what it carries. */
async function accessClaims(page: Page): Promise<{ sub: string; roles: string[]; perms: string[] }> {
  // The page may still be finishing a navigation of its own (the central-session probe's return to "/" after a
  // sign-in or a renewal); wait for it, and retry only a navigation that one interrupted, never a failed request.
  for (let attempt = 1; ; attempt++) {
    await page.waitForLoadState("load");
    try {
      await page.goto("/api/asafarim/session?next=/");
      break;
    } catch (e) {
      if (attempt >= 5 || !/is interrupted by another navigation/.test(String(e))) throw e;
    }
  }
  const cookie = (await page.context().cookies()).find((c) => c.name === ACCESS_COOKIE);
  expect(cookie, "an access token cookie").toBeTruthy();
  return JSON.parse(Buffer.from(cookie!.value.split(".")[1]!, "base64url").toString("utf8"));
}

async function forbiddenEverywhere(page: Page, label: string) {
  for (const path of ["/studio", "/studio/courses", "/studio/assessments", "/studio/media"]) {
    expect((await page.goto(path))?.status(), `${label}: GET ${path}`).toBe(403);
  }
  // The comment API, called directly with this browser's session (same origin): refused.
  const articleId = (
    await db("knowledge").query<{ id: string }>("SELECT id::text FROM content_items WHERE slug = $1", [LESSON])
  ).rows[0]!.id;
  const res = await page.request.post("/api/engagement/comments", {
    headers: { origin: new URL(page.url()).origin, "content-type": "application/json" },
    data: { entityType: "article", entityId: articleId, body: "should not be stored" },
  });
  expect(res.status(), `${label}: POST /api/engagement/comments`).toBe(403);
  expect(
    Number((await db("knowledge").query("SELECT count(*)::int AS n FROM engagement_comments")).rows[0].n),
    `${label}: no comment stored`,
  ).toBe(0);
}

test("K9 a public registration holds no capability, before and after its tokens are renewed; mappings derive nothing", async ({
  page,
}) => {
  const email = person("k9");
  const grantsBefore = (await db("core").query("SELECT subject, role_key, granted_by FROM role_grants ORDER BY 1, 2"))
    .rows;

  // An admin mapping: whoever holds knowledge.learner DIRECTLY also gets knowledge.author.
  const mapping = await coreAdmin("POST", "/admin/v1/role-mappings", {
    source: "knowledge.learner",
    target: "knowledge.author",
  });
  expect(mapping.status).toBe(201);
  try {
    await signInAtKnowledge(page, email);
    expect(await isSignedIn(page)).toBe(true);
    const sub = (await subjectOf(email))!;

    // Baseline: no grant for this subject, no row written anywhere in role_grants by the sign-in.
    expect(await grantRows(sub)).toEqual([]);
    expect(
      (await db("core").query("SELECT subject, role_key, granted_by FROM role_grants ORDER BY 1, 2")).rows,
    ).toEqual(grantsBefore);
    let claims = await accessClaims(page);
    expect(claims).toMatchObject({ sub, roles: [], perms: [] });
    await forbiddenEverywhere(page, "after sign-in");

    // Renewed tokens: Knowledge's session dropped, signed in again through identity's live session (silently), then a
    // new core-api access token.
    await renewKnowledgeSession(page);
    claims = await accessClaims(page);
    expect(claims).toMatchObject({ sub, roles: [], perms: [] });
    await forbiddenEverywhere(page, "after renewal");
    expect(await grantRows(sub)).toEqual([]);
  } finally {
    await coreAdmin("DELETE", `/admin/v1/role-mappings/${mapping.body.id}`);
  }
  expect((await db("core").query("SELECT subject, role_key, granted_by FROM role_grants ORDER BY 1, 2")).rows).toEqual(
    grantsBefore,
  );
});

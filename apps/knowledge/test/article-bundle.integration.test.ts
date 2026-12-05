/**
 * K1 (#481): exporting Knowledge's articles to a bundle and seeding them into an app-auth account, against a real
 * PostgreSQL (KNOWLEDGE_TEST_DATABASE_URL, an admin connection; each run creates and drops its own databases).
 */
import { randomBytes } from "node:crypto";
import { migrate as migrateAppAuth } from "@asafarim/app-auth/migrations";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import manifest from "../platform.app";
import { BundleError, exportArticles, seedArticles, summarize, type Bundle } from "../lib/article-bundle";
import {
  createArticle,
  getPublishedArticle,
  getStudioItem,
  publishRevision,
  saveDraft,
  withdrawArticle,
} from "../lib/content";
import { migrate } from "../lib/migrations";
import type { Actor } from "../lib/policy";
import { classify, createTag, getClassification } from "../lib/taxonomy";

const ADMIN_URL = process.env.KNOWLEDGE_TEST_DATABASE_URL;
const ROLES = manifest.roles.map((r) => ({ key: r.key, grants: r.grants }));
const editor = (subject: string): Actor => ({
  subject,
  permissions: manifest.roles.find((r) => r.key === "knowledge.editor")!.grants,
});
const OLD = editor("old-identity-subject");
const ORIGINAL = "2026-06-01T08:00:00.000Z";

function ok<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

describe.skipIf(!ADMIN_URL)("Knowledge article bundle (K1) on PostgreSQL", () => {
  const names = [1, 2].map(() => `knowledge_bundle_${randomBytes(5).toString("hex")}`);
  let admin: pg.Client;
  let source: pg.Pool;
  let target: pg.Pool;
  let bundle: Bundle;

  async function database(name: string, appAuth: boolean) {
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
    pool.on("error", () => undefined); // DROP DATABASE … WITH (FORCE) in afterAll
    const c = await pool.connect();
    try {
      await migrate(c);
    } finally {
      c.release();
    }
    if (appAuth) await migrateAppAuth(pool);
    return pool;
  }

  const addUser = async (pool: pg.Pool, email: string) =>
    (
      await pool.query<{ id: string }>(
        "INSERT INTO app_auth_users (email, created_at) VALUES ($1, now()) RETURNING id",
        [email],
      )
    ).rows[0]!.id;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    admin.on("error", () => undefined);
    await admin.connect();
    source = await database(names[0]!, false);
    target = await database(names[1]!, true);

    // The source: three articles by an earlier (identity) account.
    ok(await createTag(source, OLD, { slug: "postgresql", name: "PostgreSQL", kind: "technology" }));
    const a = ok(
      await createArticle(source, OLD, {
        slug: "published-one",
        draft: { title: "Published", summary: "S", body: "Live text" },
      }),
    );
    ok(await publishRevision(source, OLD, { id: a.id, revisionId: a.revisionId }));
    await source.query("UPDATE content_items SET published_at = $2 WHERE id = $1", [a.id, ORIGINAL]);
    ok(
      await saveDraft(source, OLD, {
        id: a.id,
        expectedRevisionId: a.revisionId,
        draft: { title: "Published", summary: "S", body: "Pending edit" },
      }),
    );
    ok(
      await classify(source, OLD, {
        id: a.id,
        topicSlug: null,
        level: "beginner",
        tags: ["PostgreSQL", "Databases"],
        language: "en",
      }),
    );
    ok(
      await createArticle(source, OLD, {
        slug: "draft-only",
        draft: { title: "Draft only", summary: "", body: "Not yet" },
      }),
    );
    const c = ok(
      await createArticle(source, OLD, {
        slug: "withdrawn-one",
        draft: { title: "Withdrawn", summary: "", body: "Was public" },
      }),
    );
    ok(await publishRevision(source, OLD, { id: c.id, revisionId: c.revisionId }));
    ok(await withdrawArticle(source, OLD, { id: c.id }));
  });

  afterAll(async () => {
    await source?.end();
    await target?.end();
    for (const n of names) await admin?.query(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`);
    await admin?.end();
  });

  it("exports every article with its state, texts, tags and original publication time", async () => {
    bundle = await exportArticles(source);
    expect(summarize(bundle)).toEqual({
      exported: 3,
      published: 1,
      withdrawn: 1,
      draft: 1,
      withPendingDraft: 1,
      tags: 2,
    });
    const pub = bundle.articles.find((x) => x.slug === "published-one")!;
    expect(pub).toMatchObject({ state: "published", publishedAt: ORIGINAL, level: "beginner", language: "en" });
    expect(pub.published?.body).toBe("Live text");
    expect(pub.draft?.body).toBe("Pending edit");
    expect(pub.tags.map((t) => [t.name, t.kind])).toEqual([
      ["Databases", "subject"],
      ["PostgreSQL", "technology"],
    ]);
    expect(JSON.stringify(bundle)).not.toContain("old-identity-subject"); // no earlier account ids in the bundle
  });

  it("refuses an address that has no Knowledge account yet", async () => {
    await expect(seedArticles(target, bundle, "nobody@example.com", ROLES)).rejects.toBeInstanceOf(BundleError);
  });

  it("inserts the articles for the new account in a fresh database, then changes nothing on a second run", async () => {
    const owner = await addUser(target, "owner@example.com");
    expect(await seedArticles(target, bundle, " Owner@Example.com ", ROLES)).toEqual({
      inserted: 3,
      claimed: 0,
      alreadyOwned: 0,
      failed: 0,
      topicsMissing: 0,
    });
    const published = await getPublishedArticle(target, "published-one");
    expect(published?.body).toBe("Live text");
    const row = (
      await target.query<{ owner_subject: string; published_at: Date }>(
        "SELECT owner_subject, published_at FROM content_items WHERE slug = 'published-one'",
      )
    ).rows[0]!;
    expect(row.owner_subject).toBe(owner);
    expect(row.published_at.toISOString()).toBe(ORIGINAL);
    const id = (await target.query<{ id: string }>("SELECT id FROM content_items WHERE slug = 'published-one'"))
      .rows[0]!.id;
    const studio = await getStudioItem(target, editor(owner), id);
    // Newest first: the pending draft on top of the published revision.
    expect(studio?.revisions[0]?.body).toBe("Pending edit");
    expect(studio?.published?.body).toBe("Live text");
    const cls = await getClassification(target, id);
    expect(cls.level).toBe("beginner");
    expect(cls.tags.map((t) => [t.name, t.kind])).toEqual([
      ["Databases", "subject"],
      ["PostgreSQL", "technology"],
    ]);
    expect(await getPublishedArticle(target, "draft-only")).toBeNull();
    expect(await getPublishedArticle(target, "withdrawn-one")).toBeNull();
    const withdrawn = (
      await target.query<{ withdrawn_at: Date | null }>(
        "SELECT withdrawn_at FROM content_items WHERE slug = 'withdrawn-one'",
      )
    ).rows[0]!;
    expect(withdrawn.withdrawn_at).not.toBeNull();

    expect(await seedArticles(target, bundle, "owner@example.com", ROLES)).toEqual({
      inserted: 0,
      claimed: 0,
      alreadyOwned: 3,
      failed: 0,
      topicsMissing: 0,
    });
  });

  it("claims the existing articles where they already are (production), without duplicating them", async () => {
    await migrateAppAuth(source);
    const owner = await addUser(source, "owner@example.com");
    expect(await seedArticles(source, bundle, "owner@example.com", ROLES)).toMatchObject({
      inserted: 0,
      claimed: 3,
      alreadyOwned: 0,
    });
    const owners = await source.query<{ owner_subject: string; n: number }>(
      "SELECT owner_subject, count(*)::int AS n FROM content_items GROUP BY owner_subject",
    );
    expect(owners.rows).toEqual([{ owner_subject: owner, n: 3 }]);
    expect((await getPublishedArticle(source, "published-one"))?.body).toBe("Live text");
    expect(await seedArticles(source, bundle, "owner@example.com", ROLES)).toMatchObject({
      claimed: 0,
      alreadyOwned: 3,
    });
  });
});
